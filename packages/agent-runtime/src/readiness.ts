import { type KeyObject, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	type WorkloadReadinessBindingV1,
	WorkloadReadinessBindingV1Schema,
	WorkloadReadinessGrantClaimsV1Schema,
	WorkloadReadinessGrantClaimsV2Schema,
	type WorkloadReadinessRequestV1,
	WorkloadReadinessRequestV1Schema,
	type WorkloadReadinessRequestV2,
	WorkloadReadinessRequestV2Schema,
} from "@agent-infra/contracts/runtime";
import { RuntimeHostError } from "./errors.js";

type ReadinessGrantDenial = "signature" | "grant" | "validity" | "binding";

function denied(reason?: ReadinessGrantDenial): never {
	throw new RuntimeHostError(
		"RUNTIME_READINESS_GRANT_INVALID",
		"Workload readiness authorization is invalid",
		403,
		false,
		undefined,
		reason,
	);
}
const utf8 = new TextDecoder("utf-8", { fatal: true });
function decode(value: string) {
	if (!value) denied();
	const bytes = Buffer.from(value, "base64url");
	if (bytes.toString("base64url") !== value) denied();
	return bytes;
}

type ReadinessVerifierOptions = {
	readonly publicKeys: ReadonlyMap<string, KeyObject>;
	readonly expectedIssuer: string;
	readonly binding: WorkloadReadinessBindingV1;
	readonly now?: () => number;
};

/** Deployment binding and authenticated Worker identity are never taken from the request. */
function createReadinessVerifier<
	Request extends WorkloadReadinessRequestV1 | WorkloadReadinessRequestV2,
	Claims extends WorkloadReadinessBindingV1 & {
		issuer: string;
		issuedAt: number;
		expiresAt: number;
		requestId: string;
		traceId: string;
	},
>(
	options: ReadinessVerifierOptions,
	requestSchema: { parse(input: unknown): Request },
	claimsSchema: { parse(input: unknown): Claims },
	extensionMatches?: (request: Request, claims: Claims) => boolean,
) {
	const binding = WorkloadReadinessBindingV1Schema.parse(options.binding);
	const publicKeys = new Map(options.publicKeys);
	const issuer = options.expectedIssuer;
	return (value: Request, authenticatedWorkerId: string) => {
		let reason: ReadinessGrantDenial = "signature";
		try {
			const request = requestSchema.parse(value);
			const parts = request.grant.token.split(".");
			if (parts.length !== 3) denied();
			const [headerPart, payloadPart, signaturePart] = parts;
			if (!headerPart || !payloadPart || !signaturePart) denied();
			const header = JSON.parse(utf8.decode(decode(headerPart)));
			if (
				!header ||
				typeof header !== "object" ||
				Array.isArray(header) ||
				Object.keys(header).sort().join(",") !== "alg,kid,typ" ||
				header.alg !== "EdDSA" ||
				header.typ !== "workload-readiness+jws" ||
				typeof header.kid !== "string"
			)
				denied();
			const key = publicKeys.get(header.kid);
			if (
				key?.type !== "public" ||
				key.asymmetricKeyType !== "ed25519" ||
				!verify(
					null,
					Buffer.from(`${headerPart}.${payloadPart}`, "ascii"),
					key,
					decode(signaturePart),
				)
			)
				denied();
			reason = "grant";
			const claims = claimsSchema.parse(
				JSON.parse(utf8.decode(decode(payloadPart))),
			);
			const now = (options.now ?? Date.now)();
			if (claims.issuer !== issuer) denied();
			reason = "validity";
			if (
				!Number.isSafeInteger(now) ||
				claims.issuedAt > now ||
				now >= claims.expiresAt ||
				claims.expiresAt <= claims.issuedAt ||
				claims.expiresAt - claims.issuedAt > 30_000
			)
				denied();
			reason = "binding";
			if (authenticatedWorkerId !== binding.workerId) denied();
			for (const field of [
				"workerId",
				"agentId",
				"workloadRevision",
				"fence",
				"imageDigest",
			] as const)
				if (
					claims[field] !== binding[field] ||
					request[field] !== binding[field]
				)
					denied();
			if (
				claims.requestId !== request.requestId ||
				claims.traceId !== request.traceId ||
				(extensionMatches && !extensionMatches(request, claims))
			)
				denied();
			return claims;
		} catch {
			denied(reason);
		}
	};
}

export function createWorkloadReadinessVerifierV1(
	options: ReadinessVerifierOptions,
) {
	return createReadinessVerifier(
		options,
		WorkloadReadinessRequestV1Schema,
		WorkloadReadinessGrantClaimsV1Schema,
		(request, claims) =>
			isDeepStrictEqual(
				claims.browserDeclaration,
				request.browserDeclaration,
			) &&
			isDeepStrictEqual(claims.browserBinding, request.browserBinding) &&
			isDeepStrictEqual(claims.browserRelease, request.browserRelease),
	);
}

export function createWorkloadReadinessVerifierV2(
	options: ReadinessVerifierOptions,
) {
	return createReadinessVerifier(
		options,
		WorkloadReadinessRequestV2Schema,
		WorkloadReadinessGrantClaimsV2Schema,
	);
}
