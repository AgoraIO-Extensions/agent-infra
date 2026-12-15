import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ordinaryReadbackAudienceV1 } from "@agent-infra/contracts/pilot";
import {
	type WorkerNetworkMountV1,
	workerNetworkMountSetSha256V1,
} from "@agent-infra/platform-core";
import { Hono } from "hono";
import {
	createRemoteJWKSet,
	errors,
	type JWTVerifyGetKey,
	jwtVerify,
} from "jose";
import { z } from "zod";
import {
	type OrdinaryNativeBindingRejection,
	verifyOrdinaryNativeBinding,
} from "./ordinary-production-readback-github.js";
import {
	recoveryOwnerId,
	recoveryRepository,
	recoveryRepositoryId,
	recoveryWorkflowPath,
} from "./session-compute-recovery-github.js";

export const ordinaryProductionReadbackPath =
	"/internal/ops/ordinary-deployment-readback";
export const ordinaryProductionReadbackContentType =
	"application/vnd.agent-infra.ordinary-readback.v1+json";
const issuer = "https://token.actions.githubusercontent.com";
const main = "refs/heads/main";
const workflow = `${recoveryRepository}/${recoveryWorkflowPath}@${main}`;
const productionKeys = createRemoteJWKSet(
	new URL(`${issuer}/.well-known/jwks`),
	{ timeoutDuration: 3_000 },
);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const id = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const installedTarget = z.strictObject({
	namespace: z.literal("agent-infra"),
	release: z.literal("agent-infra"),
	namespaceUid: z.uuid(),
	revision: z.number().int().positive(),
	manifestRevision: z.number().int().positive(),
	sourceSha: sha,
});
const respondingTarget = installedTarget
	.omit({ revision: true, manifestRevision: true })
	.extend({
		apiPodUid: z.uuid(),
		workerReplicas: z.number().int().min(1).max(64),
		manifestRevision: z.number().int().positive().optional(),
	});
const requestBinding = {
	schemaVersion: z.literal(1),
	phase: z.enum(["plan", "apply"]),
	dispatchSha: sha,
	run: id,
	attempt: id,
	registration: z.uuid(),
	target: installedTarget,
	challenge: z
		.strictObject({ apiPodUid: z.uuid(), nonce: z.uuid() })
		.optional(),
};
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const candidateSchema = z.strictObject({
	sourceSha: sha,
	version: z
		.string()
		.regex(/^v\d+\.\d+\.\d+$/u)
		.optional(),
	renderSha256: digestSchema,
});
const historyManifest = z.strictObject({
	revision: z.number().int().positive(),
	sha256: digestSchema,
});
const networkBinding = {
	...requestBinding,
	purpose: z.literal("network-mounts"),
	deploymentCommit: sha,
	executorTree: sha,
	history: historyManifest,
	liveManifestSha256: digestSchema,
	workerSetSha256: digestSchema,
	inventorySha256: digestSchema,
	recovery: historyManifest,
};
const requestSchema = z.union([
	z.strictObject({
		...requestBinding,
		purpose: z.literal("gate"),
		candidate: candidateSchema,
	}),
	z.strictObject({
		...requestBinding,
		purpose: z.literal("verify"),
		workerUids: z
			.array(z.uuid())
			.min(1)
			.max(64)
			.refine((uids) => new Set(uids).size === uids.length),
	}),
	z.strictObject({
		...networkBinding,
		command: z.enum(["deploy", "diff"]),
		direction: z.enum(["upgrade", "atomic-recovery"]),
		candidate: candidateSchema,
	}),
	z.strictObject({
		...networkBinding,
		command: z.literal("rollback"),
		direction: z.literal("rollback"),
	}),
]);

type ReadbackRejection =
	| OrdinaryNativeBindingRejection
	| {
			reason:
				| "request_invalid"
				| "installation_invalid"
				| "installation_mismatch"
				| "jwt_verification"
				| "jwt_claims"
				| "jwt_replay"
				| "replay_capacity"
				| "challenge_invalid"
				| "workers_mismatch";
	  };

class InvalidReadbackRequest extends Error {}

const maximumBytes = 4_096;
async function readBody(request: Request) {
	const stream = request.body?.getReader();
	if (!stream) throw new InvalidReadbackRequest();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await stream.read();
		if (done) break;
		total += value.length;
		if (total > maximumBytes) {
			void stream.cancel().catch(() => {});
			throw new InvalidReadbackRequest();
		}
		chunks.push(value);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(chunks),
		);
	} catch (error) {
		if (error instanceof TypeError) throw new InvalidReadbackRequest();
		throw error;
	}
}

function parseReadbackQuery(body: string) {
	try {
		return requestSchema.parse(JSON.parse(body));
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof z.ZodError)
			throw new InvalidReadbackRequest();
		throw error;
	}
}

export function createOrdinaryProductionReadbackApp(
	readInstallation: () => unknown,
	input: {
		readPlatform: (signal: AbortSignal) => Promise<{
			migrationTime: number | null;
			activeExecutions: number | null;
		}>;
		readDirectory: (signal: AbortSignal) => Promise<number | null>;
		readWorkers: (
			namespaceUid: string,
			revision: number,
			replicas: number,
			signal: AbortSignal,
		) => Promise<Array<{ uid: string; capacitySha256: string }>>;
		readNetworkMounts?: (
			namespaceUid: string,
			signal: AbortSignal,
		) => Promise<
			Array<{
				uid: string;
				processId: string;
				storeId: string;
				mount: WorkerNetworkMountV1;
				observedAt: number;
			}>
		>;
		keys?: JWTVerifyGetKey;
		verifyNativeBinding?: typeof verifyOrdinaryNativeBinding;
	},
) {
	const subject = `repo:AgoraIO-Extensions@${recoveryOwnerId}/agent-infra@${recoveryRepositoryId}:environment:production`;
	const consumed = new Map<string, number>();
	const challenges = new Map<string, { expires: number; binding: string }>();
	const app = new Hono();
	app.post(ordinaryProductionReadbackPath, async (context) => {
		context.header("Cache-Control", "no-store");
		const request = context.req.raw;
		const unavailable = {
			schemaVersion: 1,
			code: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
		} as const;
		const reject = (diagnostic: ReadbackRejection) => {
			const { reason } = diagnostic;
			const upstreamStatus =
				"httpStatus" in diagnostic &&
				Number.isInteger(diagnostic.httpStatus) &&
				diagnostic.httpStatus >= 100 &&
				diagnostic.httpStatus <= 599
					? diagnostic.httpStatus
					: undefined;
			console.warn(
				"ordinary-production-readback rejected",
				upstreamStatus === undefined
					? { reason }
					: { reason, httpStatus: upstreamStatus },
			);
			return context.json(unavailable, 403);
		};
		let requestSha256: string;
		let target: z.infer<typeof respondingTarget>;
		let query: z.infer<typeof requestSchema>;
		let nativeJob: string;
		try {
			const bearer = request.headers.get("authorization");
			if (
				!bearer ||
				bearer.length > 8192 ||
				!/^Bearer [A-Za-z0-9._-]+$/u.test(bearer) ||
				new URL(request.url).search ||
				request.headers.get("content-type") !==
					ordinaryProductionReadbackContentType
			)
				return reject({ reason: "request_invalid" });
			const body = await readBody(request);
			query = parseReadbackQuery(body);
			const installed = respondingTarget.safeParse(readInstallation());
			if (!installed.success) return reject({ reason: "installation_invalid" });
			target = installed.data;
			const { revision, manifestRevision, ...requested } = query.target;
			const {
				apiPodUid,
				workerReplicas: _workerReplicas,
				manifestRevision: installedManifestRevision,
				...installation
			} = target;
			if (
				manifestRevision > revision ||
				!isDeepStrictEqual(requested, installation) ||
				(query.purpose === "network-mounts" &&
					(!input.readNetworkMounts ||
						installedManifestRevision !== manifestRevision ||
						query.history.revision < revision ||
						query.recovery.revision > query.history.revision ||
						(query.command === "rollback" &&
							query.recovery.revision === query.history.revision)))
			)
				return reject({ reason: "installation_mismatch" });
			requestSha256 = createHash("sha256").update(body).digest("hex");
			const audience = ordinaryReadbackAudienceV1(query.purpose, requestSha256);
			const { payload } = await jwtVerify(
				bearer.slice(7),
				input.keys ?? productionKeys,
				{
					issuer,
					audience,
					subject,
					algorithms: ["RS256"],
					requiredClaims: ["iat", "nbf", "exp", "jti"],
					maxTokenAge: "5 minutes",
				},
			);
			const now = Date.now();
			nativeJob =
				typeof payload.check_run_id === "string"
					? payload.check_run_id
					: String(payload.check_run_id ?? "");
			if (
				payload.aud !== audience ||
				payload.repository !== recoveryRepository ||
				payload.repository_id !== String(recoveryRepositoryId) ||
				payload.repository_owner_id !== String(recoveryOwnerId) ||
				payload.environment !== "production" ||
				payload.ref !== main ||
				payload.ref_type !== "branch" ||
				payload.event_name !== "workflow_dispatch" ||
				payload.runner_environment !== "self-hosted" ||
				payload.workflow_ref !== workflow ||
				(payload.job_workflow_ref !== undefined &&
					payload.job_workflow_ref !== workflow) ||
				(payload.job_workflow_sha !== undefined &&
					payload.job_workflow_sha !== query.dispatchSha) ||
				payload.workflow_sha !== query.dispatchSha ||
				payload.sha !== query.dispatchSha ||
				payload.run_id !== query.run ||
				payload.run_attempt !== query.attempt ||
				!id.safeParse(nativeJob).success ||
				!payload.jti ||
				payload.jti.length > 128 ||
				!payload.exp ||
				!payload.iat ||
				payload.exp - payload.iat > 5 * 60
			)
				return reject({ reason: "jwt_claims" });
			for (const [id, expires] of consumed) {
				if (expires <= now) consumed.delete(id);
			}
			if (consumed.has(payload.jti)) return reject({ reason: "jwt_replay" });
			if (consumed.size >= 4_096) return reject({ reason: "replay_capacity" });
			if (query.challenge && query.challenge.apiPodUid !== apiPodUid)
				return context.json(unavailable, 421);
			consumed.set(payload.jti, payload.exp * 1_000);
			for (const [nonce, challenge] of challenges) {
				if (challenge.expires <= now) challenges.delete(nonce);
			}
			const { challenge, ...scope } = query;
			const binding = JSON.stringify(scope);
			if (!challenge) {
				if (challenges.size >= 4_096) return context.json(unavailable, 503);
				const nonce = randomUUID();
				challenges.set(nonce, { expires: now + 45_000, binding });
				return context.json({
					schemaVersion: 1,
					requestSha256,
					challenge: { apiPodUid, nonce },
				});
			}
			const issued = challenges.get(challenge.nonce);
			if (!issued || issued.binding !== binding || issued.expires <= now)
				return reject({ reason: "challenge_invalid" });
			challenges.delete(challenge.nonce);
		} catch (error) {
			if (error instanceof InvalidReadbackRequest)
				return reject({ reason: "request_invalid" });
			if (
				error instanceof errors.JWTClaimValidationFailed ||
				error instanceof errors.JWTExpired
			)
				return reject({ reason: "jwt_claims" });
			if (
				error instanceof errors.JWTInvalid ||
				error instanceof errors.JWSInvalid ||
				error instanceof errors.JWSSignatureVerificationFailed ||
				error instanceof errors.JOSEAlgNotAllowed
			)
				return reject({ reason: "jwt_verification" });
			return reject({ reason: "unknown" });
		}
		try {
			const signal = AbortSignal.any([
				request.signal,
				AbortSignal.timeout(8_000),
			]);
			const authorization = await (
				input.verifyNativeBinding ?? verifyOrdinaryNativeBinding
			)(query, nativeJob, signal);
			if (authorization !== true && "reason" in authorization)
				return reject(authorization);
			if (query.purpose === "network-mounts") {
				const mounts = await input.readNetworkMounts!(
					target.namespaceUid,
					signal,
				);
				const workerSetSha256 = workerNetworkMountSetSha256V1(mounts);
				if (
					workerSetSha256 !== query.workerSetSha256 ||
					mounts.length === 0 ||
					mounts.length > 64 ||
					new Set(mounts.map(({ uid }) => uid)).size !== mounts.length
				)
					return context.json(unavailable, 403);
				const observedAt = Math.min(...mounts.map((mount) => mount.observedAt));
				const now = Date.now();
				if (
					!Number.isSafeInteger(observedAt) ||
					observedAt > now + 1_000 ||
					observedAt < now - 6_000
				)
					return context.json(unavailable, 503);
				signal.throwIfAborted();
				if (
					!isDeepStrictEqual(target, respondingTarget.parse(readInstallation()))
				)
					return context.json(unavailable, 503);
				const processes = mounts.map(({ uid, processId, storeId }) => [
					uid,
					processId,
					storeId,
				]);
				processes.sort(([left], [right]) => left!.localeCompare(right!));
				const processesSha256 = createHash("sha256")
					.update(JSON.stringify(processes))
					.digest("hex");
				if (
					query.phase === "apply" &&
					(typeof authorization !== "object" ||
						authorization.processesSha256 !== processesSha256)
				)
					return context.json(unavailable, 403);
				return context.json({
					schemaVersion: 1,
					requestSha256,
					apiPodUid: target.apiPodUid,
					networkMounts: {
						workerSetSha256,
						processesSha256,
						observedAt,
					},
				});
			}
			let proof:
				| { workers: Array<{ uid: string; capacitySha256: string }> }
				| {
						gate: {
							platformMigrationTime: number | null;
							directoryMigrationTime: number | null;
							activeExecutions: number | null;
						};
				  };
			const workers = await input.readWorkers(
				target.namespaceUid,
				query.target.manifestRevision,
				target.workerReplicas,
				signal,
			);
			if (query.purpose === "verify") {
				if (
					!isDeepStrictEqual(
						workers.map((worker) => worker.uid).sort(),
						[...query.workerUids].sort(),
					)
				)
					return reject({ reason: "workers_mismatch" });
				proof = {
					workers,
				};
			} else {
				const [platform, directory] = await Promise.all([
					input.readPlatform(signal),
					input.readDirectory(signal),
				]);
				proof = {
					gate: {
						platformMigrationTime: platform.migrationTime,
						directoryMigrationTime: directory,
						activeExecutions: platform.activeExecutions,
					},
				};
			}
			signal.throwIfAborted();
			if (
				!isDeepStrictEqual(target, respondingTarget.parse(readInstallation()))
			)
				return context.json(unavailable, 503);
			return context.json({
				schemaVersion: 1,
				requestSha256,
				apiPodUid: target.apiPodUid,
				...proof,
			});
		} catch {
			return context.json(unavailable, 503);
		}
	});
	return {
		app,
		close: async () => {
			consumed.clear();
			challenges.clear();
		},
	};
}
