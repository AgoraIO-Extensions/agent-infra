import { createHash, type KeyObject, verify } from "node:crypto";
import { z } from "zod";

import { RuntimeSubmitTurnTransportV4Schema } from "./host-v4.ts";

/**
 * Engineering Spec §10.4.1 "本次预检 V1". Field order is the canonical order.
 * Only for the #5810 p3 initial installation; ordinary Runtime contracts are
 * unchanged.
 */
const S = z.string().min(1).max(1024);
const N = z.number().int().safe().positive();
const N0 = z.number().int().safe().nonnegative();
const T = z.number().int().safe().nonnegative();
const H = z.string().regex(/^[a-f0-9]{64}$/);
const Git = z.string().regex(/^[a-f0-9]{40}$/);
const Sig = z.string().regex(/^[A-Za-z0-9_-]{86}$/);

export const p3PreflightTemplateIdsV1 = [
	"claude",
	"codex",
	"opencode",
	"pi",
] as const;

export const P3PreflightTemplateV1Schema = z.strictObject({
	templateId: S,
	driver: S,
	transport: z.literal("paseo-sdk-pod").nullable(),
	protocol: S,
	configurationRevision: S,
	runtimeConfigVersion: S,
	modelId: S,
	modelOptionId: S,
	reasoningLevel: S,
});

export const P3PreflightAnswerV1Schema = z.strictObject({
	resolver: S,
	name: S,
	family: z.enum(["A", "AAAA"]),
	kind: z.enum(["CNAME", "address", "NODATA"]),
	value: S,
	startedAt: T,
	ttlSeconds: N0,
});

export const P3PreflightPeerV1Schema = z.strictObject({
	address: S,
	leafSha256: H,
	verifiedAt: T,
	expiresAt: T,
});

export const P3PreflightTargetV1Schema = z.strictObject({
	templateId: S,
	origin: S,
	trustSha256: H,
	answers: z.array(P3PreflightAnswerV1Schema).min(1),
	peers: z.array(P3PreflightPeerV1Schema).min(1),
});

const fourTemplates = <T extends z.ZodType<{ templateId: string }>>(item: T) =>
	z
		.array(item)
		.length(4)
		.refine((values) =>
			values.every(
				(value, index) => value.templateId === p3PreflightTemplateIdsV1[index],
			),
		);

export const P3PreflightScopeV1Schema = z.strictObject({
	slot: z.literal("p3"),
	stage: z.literal("install"),
	clusterUid: S,
	namespaceUid: S,
	installationId: S,
	appSha: Git,
	configurationVersion: S,
	materialVersion: S,
	templates: fourTemplates(P3PreflightTemplateV1Schema),
});

export const P3PreflightOriginalV1Schema = z.strictObject({
	v: z.literal(1),
	approvalRef: S,
	scope: P3PreflightScopeV1Schema,
	targets: fourTemplates(P3PreflightTargetV1Schema),
});

export const P3PreflightReferenceV1Schema = z.strictObject({
	v: z.literal(1),
	approvalRef: S,
	originalSha256: H,
});

export const P3PreflightApprovalRecordV1Schema = z.strictObject({
	v: z.literal(1),
	purpose: z.literal("p3-5810-approval"),
	action: z.enum(["approve", "revoke"]),
	seq: N,
	previous: H.nullable(),
	approvalRef: S,
	bindingSha256: H,
	originalSha256: H,
	inputsSha256: H,
	networkSha256: H,
	notBefore: T,
	expiresAt: T,
	decisionRef: S,
	witnessRef: S,
});

export const P3PreflightMaterialV1Schema = z.strictObject({
	v: z.literal(1),
	original: P3PreflightOriginalV1Schema,
	packageSha256: H,
});

export const P3PreflightBindingV1Schema = z.strictObject({
	approvalRef: S,
	approvalSha256: H,
	runId: S,
	runAttempt: N,
	executorSha: Git,
	appSha: Git,
	packageSha256: H,
	evidenceSha256: H,
	pendingAt: T,
	measureId: S,
	template: P3PreflightTemplateV1Schema,
	imageDigest: S,
	podUid: S,
	containerId: S,
	hostNonce: S,
	policyUid: S,
	rulesSha256: H,
	executionId: S,
	grantId: S,
	authorizationRecordId: S,
	requestDigest: H,
	deadline: T,
});

export const P3PreflightHandoffV1Schema = z.strictObject({
	v: z.literal(1),
	purpose: z.literal("p3-5810-submit"),
	submit: RuntimeSubmitTurnTransportV4Schema,
	binding: P3PreflightBindingV1Schema,
	baseline: P3PreflightTargetV1Schema,
	observed: P3PreflightTargetV1Schema,
	signature: Sig,
});

export const P3PreflightCheckRequestV1Schema = z.strictObject({
	v: z.literal(1),
	purpose: z.literal("p3-5810-check"),
	handoffSha256: H,
	operationRef: S,
	attemptRef: S,
	socketRef: S,
	writeSeq: N,
	nonce: S,
	deadline: T,
});

export const P3PreflightCheckResultV1Schema = z.strictObject({
	v: z.literal(1),
	purpose: z.literal("p3-5810-result"),
	checkSha256: H,
	headSha: Git,
	checkedAt: T,
	expiresAt: T,
	decision: z.enum(["allow", "deny"]),
	signature: Sig,
});

/**
 * Host operation record of one model attempt, read back by the executor
 * before cleanup (§10.4.1 "回读与验证"). Records only facts that happened:
 *
 * - `dns`: one resolution round, every legal answer already obtained
 *   (including zero TTLs) and, when the round failed, the failed queries.
 * - `check`: a write check was issued for this socket and sequence.
 * - `rejected`: refused before any HTTP byte reached the TLS layer; carries the
 *   issued check, if any. Authentication and body bytes sent are zero.
 * - `handed-off`: the one write was handed to the TLS layer. This is not
 *   receipt; `bytes` is what was handed off.
 * - `flushed`: the write callback succeeded; `acceptedBytes` left the process.
 *   Neither implies the peer received or accepted the request.
 * - `terminal`: the attempt's transport result. `unknown` is reconciled only
 *   against the original operation, never resent.
 *
 * An attempt is complete only with `rejected` or `terminal`. A `handed-off`
 * without `flushed` has an unknown accepted prefix. Missing records are never
 * zero writes. Records stay in this Host process; they do not survive restart.
 */
const RecordBase = {
	v: z.literal(1),
	handoffSha256: H,
	operationRef: S,
	attemptRef: S,
	seq: N,
	at: T,
};
const WriteRef = { socketRef: S, writeSeq: N, checkSha256: H };
export const P3PreflightRecordV1Schema = z.discriminatedUnion("stage", [
	z.strictObject({
		...RecordBase,
		stage: z.literal("dns"),
		answers: z.array(P3PreflightAnswerV1Schema),
		failure: z
			.strictObject({
				code: S,
				queries: z.array(
					z.strictObject({
						resolver: S,
						family: z.enum(["A", "AAAA"]),
						code: S,
					}),
				),
			})
			.nullable(),
	}),
	z.strictObject({ ...RecordBase, stage: z.literal("check"), ...WriteRef }),
	z.strictObject({
		...RecordBase,
		stage: z.literal("rejected"),
		code: S,
		check: z.strictObject(WriteRef).nullable(),
		authorizationBytes: z.literal(0),
		bodyBytes: z.literal(0),
	}),
	z.strictObject({
		...RecordBase,
		stage: z.literal("handed-off"),
		...WriteRef,
		bytes: N,
		authorizationBytes: N0,
		bodyBytes: N0,
	}),
	z.strictObject({
		...RecordBase,
		stage: z.literal("flushed"),
		...WriteRef,
		acceptedBytes: N0,
	}),
	z.strictObject({
		...RecordBase,
		stage: z.literal("terminal"),
		outcome: z.enum(["completed", "failed", "unknown"]),
		code: S.nullable(),
		status: z.number().int().min(100).max(599).nullable(),
	}),
]);
export type P3PreflightRecordV1 = z.infer<typeof P3PreflightRecordV1Schema>;
export const P3PreflightNonceRequestV1Schema = z.strictObject({});
export const P3PreflightRecordsResponseV1Schema = z.strictObject({
	v: z.literal(1),
	records: z.array(P3PreflightRecordV1Schema),
});

/** Host entry envelopes for the runner's pull of pending write checks. */
export const P3PreflightNonceResponseV1Schema = z.strictObject({
	v: z.literal(1),
	hostNonce: S,
});
export const P3PreflightCheckPullRequestV1Schema = z.strictObject({
	v: z.literal(1),
	handoffSha256: H,
});
export const P3PreflightCheckPullResponseV1Schema = z.strictObject({
	v: z.literal(1),
	request: P3PreflightCheckRequestV1Schema.nullable(),
});
export const P3PreflightCheckAcceptedV1Schema = z.strictObject({
	v: z.literal(1),
});

export const P3PreflightV1SchemaDefinitions = {
	P3PreflightTemplateV1: P3PreflightTemplateV1Schema,
	P3PreflightAnswerV1: P3PreflightAnswerV1Schema,
	P3PreflightPeerV1: P3PreflightPeerV1Schema,
	P3PreflightTargetV1: P3PreflightTargetV1Schema,
	P3PreflightScopeV1: P3PreflightScopeV1Schema,
	P3PreflightOriginalV1: P3PreflightOriginalV1Schema,
	P3PreflightReferenceV1: P3PreflightReferenceV1Schema,
	P3PreflightApprovalRecordV1: P3PreflightApprovalRecordV1Schema,
	P3PreflightMaterialV1: P3PreflightMaterialV1Schema,
	P3PreflightBindingV1: P3PreflightBindingV1Schema,
	P3PreflightHandoffV1: P3PreflightHandoffV1Schema,
	P3PreflightCheckRequestV1: P3PreflightCheckRequestV1Schema,
	P3PreflightCheckResultV1: P3PreflightCheckResultV1Schema,
	P3PreflightNonceResponseV1: P3PreflightNonceResponseV1Schema,
	P3PreflightCheckPullRequestV1: P3PreflightCheckPullRequestV1Schema,
	P3PreflightCheckPullResponseV1: P3PreflightCheckPullResponseV1Schema,
	P3PreflightCheckAcceptedV1: P3PreflightCheckAcceptedV1Schema,
	P3PreflightNonceRequestV1: P3PreflightNonceRequestV1Schema,
	P3PreflightRecordV1: P3PreflightRecordV1Schema,
	P3PreflightRecordsResponseV1: P3PreflightRecordsResponseV1Schema,
};

export type P3PreflightTemplateV1 = z.infer<typeof P3PreflightTemplateV1Schema>;
export type P3PreflightAnswerV1 = z.infer<typeof P3PreflightAnswerV1Schema>;
export type P3PreflightPeerV1 = z.infer<typeof P3PreflightPeerV1Schema>;
export type P3PreflightTargetV1 = z.infer<typeof P3PreflightTargetV1Schema>;
export type P3PreflightBindingV1 = z.infer<typeof P3PreflightBindingV1Schema>;
export type P3PreflightHandoffV1 = z.infer<typeof P3PreflightHandoffV1Schema>;
export type P3PreflightCheckRequestV1 = z.infer<
	typeof P3PreflightCheckRequestV1Schema
>;
export type P3PreflightCheckResultV1 = z.infer<
	typeof P3PreflightCheckResultV1Schema
>;

/**
 * Reject duplicate object keys before JSON.parse silently keeps the last one.
 * The input must otherwise be valid JSON; JSON.parse remains the value parser.
 */
export function parseP3PreflightJsonV1(text: string): unknown {
	let index = 0;
	const whitespace = () => {
		while (/[\t\n\r ]/.test(text[index] ?? "")) index++;
	};
	const string = () => {
		const start = index;
		index++;
		while (index < text.length && text[index] !== '"')
			index += text[index] === "\\" ? 2 : 1;
		if (text[index] !== '"') throw new Error("P3_PREFLIGHT_JSON_INVALID");
		index++;
		return JSON.parse(text.slice(start, index)) as string;
	};
	const value = (): void => {
		whitespace();
		const char = text[index];
		if (char === "{") {
			index++;
			const keys = new Set<string>();
			whitespace();
			if (text[index] === "}") {
				index++;
				return;
			}
			for (;;) {
				whitespace();
				if (text[index] !== '"') throw new Error("P3_PREFLIGHT_JSON_INVALID");
				const key = string();
				if (keys.has(key)) throw new Error("P3_PREFLIGHT_JSON_DUPLICATE_KEY");
				keys.add(key);
				whitespace();
				if (text[index++] !== ":") throw new Error("P3_PREFLIGHT_JSON_INVALID");
				value();
				whitespace();
				const next = text[index++];
				if (next === "}") return;
				if (next !== ",") throw new Error("P3_PREFLIGHT_JSON_INVALID");
			}
		}
		if (char === "[") {
			index++;
			whitespace();
			if (text[index] === "]") {
				index++;
				return;
			}
			for (;;) {
				value();
				whitespace();
				const next = text[index++];
				if (next === "]") return;
				if (next !== ",") throw new Error("P3_PREFLIGHT_JSON_INVALID");
			}
		}
		if (char === '"') {
			string();
			return;
		}
		const scalar =
			/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
				text.slice(index),
			);
		if (!scalar) throw new Error("P3_PREFLIGHT_JSON_INVALID");
		index += scalar[0].length;
	};
	value();
	whitespace();
	if (index !== text.length) throw new Error("P3_PREFLIGHT_JSON_INVALID");
	return JSON.parse(text);
}

/** Canonical bytes: JSON.stringify of a parsed value, whose keys follow the schema order. */
export function p3PreflightCanonicalV1<T>(
	schema: z.ZodType<T>,
	value: unknown,
) {
	return Buffer.from(JSON.stringify(schema.parse(value)), "utf8");
}

export const p3PreflightSha256V1 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

const HandoffSignedSchema = P3PreflightHandoffV1Schema.omit({
	submit: true,
	signature: true,
});
const HandoffDigestSchema = P3PreflightHandoffV1Schema.omit({ submit: true });
const CheckResultSignedSchema = P3PreflightCheckResultV1Schema.omit({
	signature: true,
});

const without = <T extends object, K extends keyof T>(value: T, keys: K[]) =>
	Object.fromEntries(
		Object.entries(value).filter(([key]) => !keys.includes(key as K)),
	) as Omit<T, K>;

export function p3PreflightHandoffSigningBytesV1(
	handoff: P3PreflightHandoffV1,
) {
	return p3PreflightCanonicalV1(
		HandoffSignedSchema,
		without(handoff, ["submit", "signature"]),
	);
}

/** `handoffSha256`: the signed handoff without `submit`. */
export function p3PreflightHandoffSha256V1(handoff: P3PreflightHandoffV1) {
	return p3PreflightSha256V1(
		p3PreflightCanonicalV1(HandoffDigestSchema, without(handoff, ["submit"])),
	);
}

/** `checkSha256`: the complete write check request. */
export function p3PreflightCheckSha256V1(request: P3PreflightCheckRequestV1) {
	return p3PreflightSha256V1(
		p3PreflightCanonicalV1(P3PreflightCheckRequestV1Schema, request),
	);
}

export function p3PreflightResultSigningBytesV1(
	result: P3PreflightCheckResultV1,
) {
	return p3PreflightCanonicalV1(
		CheckResultSignedSchema,
		without(result, ["signature"]),
	);
}

function verifySignature(bytes: Uint8Array, signature: string, key: KeyObject) {
	if (key.asymmetricKeyType !== "ed25519") return false;
	try {
		return verify(null, bytes, key, Buffer.from(signature, "base64url"));
	} catch {
		return false;
	}
}

/** Each object verifies only its own fixed purpose; neither is a Runtime Grant. */
export function verifyP3PreflightHandoffV1(
	handoff: P3PreflightHandoffV1,
	key: KeyObject,
) {
	return verifySignature(
		p3PreflightHandoffSigningBytesV1(handoff),
		handoff.signature,
		key,
	);
}

export function verifyP3PreflightCheckResultV1(
	result: P3PreflightCheckResultV1,
	key: KeyObject,
) {
	return verifySignature(
		p3PreflightResultSigningBytesV1(result),
		result.signature,
		key,
	);
}

/** `trustSha256`: canonical digest of the sorted, de-duplicated trust-root DER digests. */
export function p3PreflightTrustSha256V1(rootDerSha256: readonly string[]) {
	return p3PreflightSha256V1(
		Buffer.from(JSON.stringify([...new Set(rootDerSha256)].sort()), "utf8"),
	);
}
