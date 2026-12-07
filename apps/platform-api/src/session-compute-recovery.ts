import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	type SessionRecoveryInstallationV1,
	SessionRecoveryInstallationV1Schema,
	type SessionRecoveryRequestV1,
	SessionRecoveryRequestV1Schema,
	sameSessionRecoveryBindingV1,
	sessionComputeRecoveryAudienceV1,
	sessionComputeRecoveryPathV1,
	sessionRecoveryMaximumRequestBytesV1,
} from "@agent-infra/contracts/pilot";
import type { TaskUserDirectoryV1 } from "@agent-infra/platform-core";
import { createPostgresSessionComputeRecoveryReaderV1 } from "@agent-infra/platform-store";
import { Hono } from "hono";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import {
	RecoveryDenied,
	recoveryOwnerId,
	recoveryRepository,
	recoveryRepositoryId,
	recoveryWorkflowPath,
	verifyNativeRecoveryPlan,
} from "./session-compute-recovery-github.js";

const issuer = "https://token.actions.githubusercontent.com";
const main = "refs/heads/main";
const workflow = `${recoveryRepository}/${recoveryWorkflowPath}@${main}`;
const productionKeys = createRemoteJWKSet(
	new URL(`${issuer}/.well-known/jwks`),
	{
		timeoutDuration: 3_000,
	},
);
const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");
const bindingDigest = (value: SessionRecoveryRequestV1["plan"]) =>
	digest(JSON.stringify(value));
const jobId = /^[1-9][0-9]{0,19}$/;

export type SessionComputeRecoveryDeploymentV1 = {
	// Resolve installed Helm/release, original measured capacities, effective
	// API/Worker writer configuration and fence from trusted readback.
	readInstallation: (
		signal: AbortSignal,
	) => Promise<SessionRecoveryInstallationV1>;
	userDirectory?: TaskUserDirectoryV1;
};

async function readBody(request: Request) {
	const stream = request.body?.getReader();
	if (!stream) throw new RecoveryDenied();
	const parts: Uint8Array[] = [];
	let length = 0;
	for (;;) {
		const part = await stream.read();
		if (part.done) break;
		length += part.value.length;
		if (length > sessionRecoveryMaximumRequestBytesV1) {
			void stream.cancel().catch(() => {});
			throw new RecoveryDenied();
		}
		parts.push(part.value);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(parts),
		);
	} catch {
		throw new RecoveryDenied();
	}
}

function verifyWriterReadback(
	query: SessionRecoveryRequestV1,
	expected: SessionRecoveryInstallationV1["scopes"][number]["writers"],
) {
	const observed = query.writerReadback;
	const unresolved = { pods: [], future: [], fenced: [] };
	if (!observed) return unresolved;
	const now = Date.now();
	const at = Date.parse(observed.observedAt);
	if (
		observed.clusterUid !== query.plan.clusterUid ||
		observed.namespaceUid !== query.plan.namespaceUid ||
		!isDeepStrictEqual(observed.deployed, query.plan.deployed) ||
		at > now + 1_000 ||
		at < now - 30_000
	)
		throw new RecoveryDenied();
	if (!expected) return unresolved;

	const hasBoth = (values: typeof observed.live) =>
		new Set(values.map(({ component }) => component)).size === 2;
	if (
		!hasBoth(observed.live) ||
		!hasBoth(observed.target) ||
		!hasBoth(observed.atomicPeer) ||
		!isDeepStrictEqual(observed.target, expected.target) ||
		!isDeepStrictEqual(observed.atomicPeer, expected.atomicPeer)
	)
		throw new RecoveryDenied();

	const resolve = (configuration: (typeof observed.live)[number]) => {
		if (configuration.complete === false) return undefined;
		const matches = expected.configurations.filter(
			(row) =>
				row.component === configuration.component &&
				row.sha256 === configuration.sha256 &&
				row.complete !== false,
		);
		return matches.length === 1 ? matches[0] : undefined;
	};
	const live = observed.live.map(resolve);
	const future = [...observed.target, ...observed.atomicPeer].map(resolve);
	if (!observed.pods || !observed.adoption || !expected.adoption)
		return unresolved;
	if (
		!isDeepStrictEqual(observed.adoption, expected.adoption) ||
		new Set(observed.pods.map(({ uid }) => uid)).size !== observed.pods.length
	)
		throw new RecoveryDenied();
	const pods = observed.pods.flatMap((pod) => {
		const entry = resolve(pod);
		const configurationSha256 = entry?.processConfigurationSha256;
		if (
			!entry ||
			!configurationSha256 ||
			!pod.adoptedReplicaSetUid ||
			!expected.adoption?.replicaSets.some(
				({ component, uid }) =>
					component === pod.component && uid === pod.adoptedReplicaSetUid,
			)
		)
			return [];
		return [{ ...entry, podUid: pod.uid, configurationSha256 }];
	});
	const fullyAdopted =
		pods.length === observed.pods.length &&
		hasBoth(pods) &&
		[...live, ...future].every(
			(entry) =>
				entry?.processConfigurationSha256 !== undefined &&
				entry.possibleAdmissions !== undefined,
		);
	const couldWrite = [...live, ...future].flatMap(
		(entry) => entry?.possibleAdmissions ?? entry?.admissions ?? [],
	);
	const fenced = fullyAdopted
		? query.plan.bindings.filter(
				(binding) =>
					!couldWrite.some(
						(writer) =>
							writer.resourceConfigurationHash ===
								binding.resourceConfigurationHash &&
							writer.imageDigest === binding.imageDigest,
					),
			)
		: [];
	return { pods, future: [...observed.target, ...observed.atomicPeer], fenced };
}

export function createSessionComputeRecoveryAppV1(
	databaseUrl: string,
	deployment: SessionComputeRecoveryDeploymentV1,
	keys: JWTVerifyGetKey = productionKeys,
	fetchMetadata: typeof fetch = fetch,
) {
	if (typeof deployment?.readInstallation !== "function")
		throw new Error("PLATFORM_SESSION_RECOVERY_CONFIGURATION_INVALID");
	const subject = `repo:AgoraIO-Extensions@${recoveryOwnerId}/agent-infra@${recoveryRepositoryId}:environment:production`;
	const store = createPostgresSessionComputeRecoveryReaderV1(
		databaseUrl,
		deployment.userDirectory,
	);
	const app = new Hono();
	app.post(sessionComputeRecoveryPathV1, async (context) => {
		context.header("Cache-Control", "no-store");
		try {
			const request = context.req.raw;
			const bearer = request.headers.get("authorization");
			if (
				!bearer ||
				bearer.length > 8192 ||
				!/^Bearer [A-Za-z0-9._-]+$/.test(bearer) ||
				new URL(request.url).search ||
				request.headers.get("content-type") !== "application/json"
			)
				throw new RecoveryDenied();

			const body = await readBody(request);
			const requestSha256 = digest(body);
			let query: SessionRecoveryRequestV1;
			let checkRunId: string;
			let expiresAt: number;
			try {
				query = SessionRecoveryRequestV1Schema.parse(JSON.parse(body));
				const audience = sessionComputeRecoveryAudienceV1(requestSha256);
				const { payload } = await jwtVerify(bearer.slice(7), keys, {
					issuer,
					audience,
					subject,
					algorithms: ["RS256"],
					requiredClaims: ["iat", "exp", "nbf"],
					maxTokenAge: "5 minutes",
				});
				checkRunId = String(payload.check_run_id ?? "");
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
						payload.job_workflow_sha !== query.plan.executorSha) ||
					payload.workflow_sha !== query.plan.executorSha ||
					payload.sha !== query.plan.executorSha ||
					payload.run_id !== query.plan.run ||
					payload.run_attempt !== query.plan.attempt ||
					!jobId.test(checkRunId) ||
					!payload.exp
				)
					throw new RecoveryDenied();
				expiresAt = payload.exp * 1000;
			} catch {
				throw new RecoveryDenied();
			}

			const signal = AbortSignal.any([
				request.signal,
				AbortSignal.timeout(10_000),
			]);
			const plan = query.plan;
			if (
				bindingDigest(plan) !== query.planSha256 ||
				new Set(plan.approvalReasons).size !== plan.approvalReasons.length ||
				(plan.command === "rollback" &&
					!plan.approvalReasons.includes("rollback"))
			)
				throw new RecoveryDenied();
			const read = async () => {
				const installation = SessionRecoveryInstallationV1Schema.parse(
					await deployment.readInstallation(signal),
				);
				const now = Date.now();
				const seen = Date.parse(installation.observedAt);
				if (seen > now + 1_000 || seen < now - 15_000)
					throw new Error("RECOVERY_READBACK_STALE");
				const [scope, ...duplicateScopes] = installation.scopes.filter(
					(scope) =>
						scope.command === plan.command &&
						isDeepStrictEqual(scope.target, plan.target) &&
						isDeepStrictEqual(scope.approvalReasons, plan.approvalReasons) &&
						isDeepStrictEqual(scope.bindings, plan.bindings),
				);
				if (
					now >= expiresAt ||
					installation.deploymentIdentity !== plan.deploymentIdentity ||
					installation.clusterUid !== plan.clusterUid ||
					installation.namespaceUid !== plan.namespaceUid ||
					!isDeepStrictEqual(installation.deployed, plan.deployed) ||
					!scope ||
					duplicateScopes.length > 0 ||
					plan.bindings.some(
						(binding, index, bindings) =>
							bindings
								.slice(0, index)
								.some((prior) =>
									sameSessionRecoveryBindingV1(prior, binding),
								) ||
							!installation.history.some((historical) =>
								sameSessionRecoveryBindingV1(historical, binding),
							),
					)
				)
					throw new RecoveryDenied();
				signal.throwIfAborted();
				return {
					installation,
					writers: verifyWriterReadback(query, scope.writers),
				};
			};
			const [before, finalPlan] = await Promise.all([
				read(),
				verifyNativeRecoveryPlan(query, checkRunId, signal, fetchMetadata),
			]);
			const snapshot = await store.read(
				plan.bindings,
				before.installation,
				before.writers,
				signal,
			);
			const after = await read();
			if (
				!isDeepStrictEqual(
					{ ...before.installation, observedAt: undefined },
					{ ...after.installation, observedAt: undefined },
				)
			)
				throw new Error("RECOVERY_READBACK_DRIFTED");

			const projection = {
				schemaVersion: 1,
				requestSha256,
				configurationSha256: digest(
					JSON.stringify({
						...after.installation,
						observedAt: undefined,
						writerReadback: query.writerReadback && {
							...query.writerReadback,
							observedAt: undefined,
						},
					}),
				),
				...snapshot,
			};
			if (
				finalPlan &&
				(finalPlan.projection.configurationSha256 !==
					projection.configurationSha256 ||
					finalPlan.projection.observationSha256 !==
						projection.observationSha256 ||
					!isDeepStrictEqual(
						finalPlan.projection.bindings,
						projection.bindings,
					))
			)
				throw new Error("RECOVERY_PLAN_DRIFTED");
			return context.json(projection);
		} catch (error) {
			return context.json(
				{ schemaVersion: 1, code: "SESSION_COMPUTE_RECOVERY_UNAVAILABLE" },
				error instanceof RecoveryDenied ? 403 : 503,
			);
		}
	});
	return { app, close: store.close };
}
