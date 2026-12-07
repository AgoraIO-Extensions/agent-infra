import { createHash } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
	sessionComputeRecoveryAudienceV1,
	sessionComputeRecoveryPathV1,
	sessionRecoveryArtifactNameV1,
	sessionRecoveryFinalPlanEntryV1,
	sessionRecoveryMaximumPlanBytesV1,
	sessionRecoveryMaximumRequestBytesV1,
	SessionRecoveryFinalPlanV1Schema,
	SessionRecoveryWriterReadbackV1Schema,
	type SessionRecoveryWriterReadbackV1,
	SessionRecoveryPlanV1Schema,
	SessionRecoveryProjectionV1Schema,
	type SessionRecoveryProjectionV1,
	SessionRecoveryRequestV1Schema,
	type SessionRecoveryRequestV1,
} from "../../packages/contracts/src/pilot/session-compute-recovery.ts";

const host = "agent-infra-template-publication.agent-infra.svc";
const unavailable = () => new Error("RECOVERY_PROJECTION_UNAVAILABLE");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function recoveryQueryPlanSha256(plan: SessionRecoveryRequestV1["plan"]) {
	return sha256(JSON.stringify(SessionRecoveryPlanV1Schema.parse(plan)));
}

/** The Plan job packages the returned entry as its single-file native artifact. */
export function sessionRecoveryPlanArtifactV1(
	request: SessionRecoveryRequestV1,
	projection?: SessionRecoveryProjectionV1,
) {
	const query = SessionRecoveryRequestV1Schema.parse(request);
	if (query.phase !== "plan" || recoveryQueryPlanSha256(query.plan) !== query.planSha256)
		throw unavailable();
	const queryBody = JSON.stringify(query);
	if (projection && projection.requestSha256 !== sha256(queryBody)) throw unavailable();
	const body = projection ? JSON.stringify(SessionRecoveryFinalPlanV1Schema.parse({
		schemaVersion: 1,
		query,
		projection,
	})) : queryBody;
	if (Buffer.byteLength(body) > sessionRecoveryMaximumPlanBytesV1) throw unavailable();
	return {
		name: sessionRecoveryArtifactNameV1(projection ? "plan" : "query", query.plan.attempt, query.planSha256),
		entry: projection ? sessionRecoveryFinalPlanEntryV1 : "session-compute-recovery-query.json",
		body,
	};
}

export function requireRecoveryProjectionAgreement(
	projections: readonly SessionRecoveryProjectionV1[],
	now = Date.now(),
) {
	const [first] = projections;
	if (!first) throw unavailable();
	const { observedAt: _, ...expected } = first;
	if (projections.some(({ observedAt, ...rest }) => {
		const observation = Date.parse(observedAt);
		return !Number.isFinite(observation) || observation < now - 15_000 ||
			observation > now + 1_000 || !isDeepStrictEqual(rest, expected);
	})) throw unavailable();
	return first;
}

/** Request an audience-bound JWT using the existing protected job OIDC permission. */
export async function getSessionRecoveryOidcToken(audience: string, signal: AbortSignal) {
	const endpoint = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "");
	const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	if (endpoint.protocol !== "https:" || !endpoint.hostname.endsWith(".actions.githubusercontent.com") ||
		endpoint.username || endpoint.password || endpoint.port || endpoint.hash || !token)
		throw unavailable();
	endpoint.searchParams.set("audience", audience);
	const response = await fetch(endpoint, {
		headers: { Authorization: `Bearer ${token}` },
		redirect: "error", signal,
	});
	if (!response.ok) throw unavailable();
	const content: unknown = await response.json();
	if (!content || typeof content !== "object" || !("value" in content) ||
		typeof content.value !== "string" || content.value.length > 8192) throw unavailable();
	return content.value;
}

type ReadyApi = { uid: string; podIP: string };

function readReplica(podIP: string, ca: string, body: string, token: string, signal: AbortSignal) {
	return new Promise<unknown>((resolve, reject) => {
		const outgoing = request({
			hostname: podIP, port: 8444, servername: host, ca,
			rejectUnauthorized: true, method: "POST", path: sessionComputeRecoveryPathV1,
			agent: false, signal,
			headers: {
				Host: `${host}:4443`,
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				"Content-Length": Buffer.byteLength(body),
			},
		}, (incoming) => {
			if (incoming.statusCode !== 200) {
				incoming.destroy();
				reject(unavailable());
				return;
			}
			let result = "";
			incoming.setEncoding("utf8");
			incoming.on("data", (part: string) => {
				result += part;
				if (result.length > 16_384) {
					incoming.destroy(unavailable());
				}
			});
			incoming.once("error", reject);
			incoming.once("end", () => {
				try {
					resolve(JSON.parse(result));
				} catch {
					reject(unavailable());
				}
			});
		});
		outgoing.once("error", reject);
		outgoing.end(body);
	});
}

/**
 * The protected executor supplies the Ready inventory from its existing Pod read
 * and the CA from the adopted publication channel. Each replica gets its own
 * direct TLS connection, still verified against the publication DNS name.
 */
export async function readSessionComputeRecoveryV1(input: {
	query: SessionRecoveryRequestV1;
	ca: string;
	readReadyApis: () => readonly ReadyApi[] | Promise<readonly ReadyApi[]>;
	readWriterReadback?: (signal: AbortSignal) => Promise<SessionRecoveryWriterReadbackV1>;
	getOidcToken?: typeof getSessionRecoveryOidcToken;
}) {
	try {
		const query = SessionRecoveryRequestV1Schema.parse(input.query);
		if (recoveryQueryPlanSha256(query.plan) !== query.planSha256) throw unavailable();
		const ready = async () => {
			const pods = [...await input.readReadyApis()].sort((first, second) => first.uid.localeCompare(second.uid));
			if (!pods.length || pods.length > 64 ||
				new Set(pods.map(({ uid }) => uid)).size !== pods.length ||
				new Set(pods.map(({ podIP }) => podIP)).size !== pods.length ||
				pods.some(({ uid, podIP }) => !uid || !isIP(podIP))) throw unavailable();
			return pods;
		};
		const body = JSON.stringify(query);
		if (Buffer.byteLength(body) > sessionRecoveryMaximumRequestBytesV1) throw unavailable();
		const hash = sha256(body);
		const signal = AbortSignal.timeout(15_000);
		const confirmWriters = async () => {
			if (!query.writerReadback) return;
			if (!input.readWriterReadback) throw unavailable();
			const { observedAt: _, ...expected } = query.writerReadback;
			const { observedAt, ...observed } = SessionRecoveryWriterReadbackV1Schema.parse(
				await input.readWriterReadback(signal),
			);
			const at = Date.parse(observedAt);
			if (at < Date.now() - 15_000 || at > Date.now() + 1_000 || !isDeepStrictEqual(observed, expected))
				throw unavailable();
		};
		const replicas = await ready();
		await confirmWriters();
		const token = await (input.getOidcToken ?? getSessionRecoveryOidcToken)(
			sessionComputeRecoveryAudienceV1(hash), signal,
		);
		const projections = await Promise.all(replicas.map(async ({ podIP }) => {
			const response = SessionRecoveryProjectionV1Schema.parse(
				await readReplica(podIP, input.ca, body, token, signal),
			);
			const bindings = response.bindings.map(({ allocation: _, writer: __, ...binding }) => binding);
			if (response.requestSha256 !== hash || !isDeepStrictEqual(bindings, query.plan.bindings))
				throw unavailable();
			return response;
		}));
		const [after] = await Promise.all([ready(), confirmWriters()]);
		if (!isDeepStrictEqual(replicas, after)) throw unavailable();
		return requireRecoveryProjectionAgreement(projections);
	} catch {
		throw unavailable();
	}
}
