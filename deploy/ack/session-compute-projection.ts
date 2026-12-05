import { createHash } from "node:crypto";
import { request } from "node:https";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
	sessionComputeRecoveryAudienceV1,
	sessionComputeRecoveryPathV1,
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
	const content = await response.json();
	if (typeof content?.value !== "string" || content.value.length > 8192) throw unavailable();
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
		const hash = sha256(body);
		const signal = AbortSignal.timeout(15_000);
		const replicas = await ready();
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
		if (!isDeepStrictEqual(replicas, await ready())) throw unavailable();
		return requireRecoveryProjectionAgreement(projections);
	} catch {
		throw unavailable();
	}
}
