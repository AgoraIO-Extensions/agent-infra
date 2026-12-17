import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { isDeepStrictEqual } from "node:util";
import { inClusterKubernetesServer, kubernetesOidcToken, kubernetesRunnerCaFile } from "./github-oidc-credential.ts";
import type { AuditEvent, AuditTarget } from "./production-baseline-audit.ts";
import type { ProductionAdoption } from "./production-adoption.ts";
import type { Receipt } from "./production-deploy.ts";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import { historicalActionsLists, historicalBaselineApplyJobs, historicalBaselineWindow, historicalProductionBaseline,
	readBaselineHistory, readHistoricalBaselineVerify } from "../release/production-baseline-history.ts";

const annotation = "agent-infra.agora.io/baseline-confirmation-5758";
const baselinePath = "/api/v1/namespaces/agent-infra-deployer/secrets/production-secret-baseline";
const actor = "repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const dedicated = "system:serviceaccount:agent-infra-deployer:production-deployer";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export const baselineApproval = "production-baseline-confirmation";
export const baselineDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const baselineContent = (data: Record<string, unknown>) =>
	baselineDigest(Object.entries(data).sort(([a], [b]) => a.localeCompare(b)));
export const historicalBaselineApplies = [
	[49489674128, "2026-12-15T07:46:37Z", "2026-12-15T07:56:03Z"],
	[49535013176, "2026-12-15T12:11:06Z", "2026-12-15T12:20:31Z"],
	[49666752955, "2026-12-15T22:53:35Z", "2026-12-15T23:00:57Z"],
] as const;

export type BaselineObject = { uid: string; version: string; content: string; hasAnnotations: boolean; marker?: string };
export type BaselineSnapshot = {
	adoption: ProductionAdoption;
	clusterUid: string;
	namespaceUid: string;
	historyNamespace: string;
	historyNamespaceUid: string;
	helm: { uid: string; version: string; name: string };
	baseline: BaselineObject;
	results: BaselineObject;
	replicas: string;
};
export type BaselinePlan = {
	confirmation: string;
	verifyRun: string;
	cluster: string;
	region: string;
	snapshot: BaselineSnapshot;
};

export function baselineObject(value: any): BaselineObject {
	const { uid, resourceVersion, annotations, deletionTimestamp } = value?.metadata ?? {};
	assert(uuid.test(uid) && /^[1-9][0-9]*$/u.test(resourceVersion) && !deletionTimestamp &&
		value.data && typeof value.data === "object" && !Array.isArray(value.data), "baseline object identity unavailable");
	const marker = annotations?.[annotation];
	assert(marker === undefined || /^[a-f0-9]{64}$/u.test(marker), "baseline marker malformed");
	return { uid, version: resourceVersion, hasAnnotations: !!annotations,
		content: baselineContent(value.data),
		...(marker && { marker }) };
}

function isMutation(event: AuditEvent) {
	return ["create", "delete", "deletecollection", "update", "patch"].includes(event.verb) &&
		!new URL(event.requestURI, inClusterKubernetesServer).searchParams.has("dryRun");
}

function completed(event: AuditEvent, code?: number) {
	return event.stage === "ResponseComplete" && Number.isInteger(event.responseStatus?.code) &&
		(code === undefined || event.responseStatus!.code === code);
}

function productionActor(event: AuditEvent) {
	return event.user.username === actor && (!event.impersonatedUser || event.impersonatedUser.username === dedicated);
}

function credentials(event: AuditEvent) {
	const identifiers = event.user.extra?.["authentication.kubernetes.io/credential-id"];
	return Array.isArray(identifiers) && identifiers.length === 1 && identifiers[0]?.startsWith("JTI=")
		? identifiers[0] : undefined;
}

function authenticatedRun(event: AuditEvent, run: number) {
	const claims = event.user.extra;
	return isDeepStrictEqual(claims?.["agent-infra.agora.io/github-run-id"], [String(run)]) &&
		isDeepStrictEqual(claims?.["agent-infra.agora.io/github-run-attempt"], ["1"]);
}

const between = (event: AuditEvent, start: string, end: string) =>
	Date.parse(start) <= Date.parse(event.requestReceivedTimestamp) && Date.parse(event.stageTimestamp) <= Date.parse(end);
function sameObject(event: AuditEvent, namespace: string | undefined, name: string, resource = "secrets") {
	const reference = event.objectRef;
	if (reference?.resource !== resource || (reference.namespace || undefined) !== namespace || reference.name !== name) return false;
	const path = new URL(event.requestURI, inClusterKubernetesServer).pathname;
	const object = namespace ? `/api/v1/namespaces/${namespace}/${resource}` : `/api/v1/${resource}`;
	return path === `${object}/${name}` || (event.verb === "create" && path === object);
}

function namedRunAudit(events: AuditEvent[], run: number, from: string, to: string, source?: { uid: string; namespace: string }) {
	const logName = `deploy-log-${run}-1-apply`;
	const log = events.filter(event => ["agent-infra-deploy-logs", "agent-infra-deployer"].some(ns => sameObject(event, ns, logName)) &&
		between(event, from, to) && productionActor(event) && completed(event) && isMutation(event) &&
		event.responseStatus!.code >= 200 && event.responseStatus!.code < 300);
	assert(log.length === 1 && source && sameObject(log[0], source.namespace, logName) &&
		log[0].objectRef?.uid === source.uid &&
		(authenticatedRun(log[0], run) || credentials(log[0])), "original protected audit identity unavailable");
	const credential = credentials(log[0]);
	return (event: AuditEvent) => productionActor(event) &&
		(authenticatedRun(event, run) || (!!credential && credentials(event) === credential));
}

/**
 * The three original receivers only performed scoped reads. Their frozen workflows
 * can get as far as a synchronous result-store PATCH, and the final gate is before
 * Helm, hooks, migrations, cache prewarm and publication. Require a positive audit
 * result for every such PATCH, and prove its effects against the current store.
 * Absence from SLS alone never proves an original operation did not submit.
 */
export function proveHistoricalBaseline(events: AuditEvent[], snapshot: BaselineSnapshot, sources: Map<number, { uid: string; namespace: string }>) {
	const successfulRunStart = historicalBaselineWindow.startedAt;
	const successfulRunEnd = "2026-12-14T17:25:55Z";
	const anchor = namedRunAudit(events, historicalProductionBaseline.run, successfulRunStart, successfulRunEnd, sources.get(historicalProductionBaseline.run));
	const relevant = events.filter(isMutation);
	const liveWrites = relevant.filter(event => event.objectRef?.resource === "secrets" &&
		event.objectRef.name?.startsWith("sh.helm.release.v1.agent-infra.v") &&
		event.requestURI.startsWith("/api/v1/namespaces/"));
	const helm = liveWrites.filter(event => sameObject(event, snapshot.historyNamespace, snapshot.helm.name));
	const successful = helm.filter(event => completed(event) && productionActor(event) &&
		anchor(event) && between(event, successfulRunStart, successfulRunEnd));
	assert(successful.filter(event => event.verb === "create" && completed(event, 201) &&
		event.objectRef?.uid === snapshot.helm.uid).length === 1 &&
		successful.some(event => event.objectRef?.uid === snapshot.helm.uid &&
			event.objectRef?.resourceVersion === snapshot.helm.version && event.responseStatus!.code >= 200 && event.responseStatus!.code < 300),
		"original successful Apply is not bound to the installed Helm object");
	assert(liveWrites.every(event => Date.parse(event.stageTimestamp) <= Date.parse(successfulRunEnd)),
		"Helm history changed after the original Apply");
	for (const [name, uid] of [["kube-system", snapshot.clusterUid], ["agent-infra", snapshot.namespaceUid],
		[snapshot.historyNamespace, snapshot.historyNamespaceUid]]) {
		assert(events.some(event => sameObject(event, undefined, name, "namespaces") && event.verb === "get" &&
			completed(event, 200) && event.objectRef?.uid === uid && anchor(event) &&
			between(event, successfulRunStart, successfulRunEnd)), "original production namespace UID unbound");
		const changes = relevant.filter(event => sameObject(event, undefined, name, "namespaces"));
		assert(changes.every(event => event.objectRef?.uid === uid && !["create", "delete", "deletecollection"].includes(event.verb)),
			"production namespace identity changed");
	}
	const ingressWriters = new Set(["jobs", "cronjobs", "deployments", "statefulsets", "configmaps", "pods"]);
	const lastResult = historicalBaselineApplies.map(([run, from, to]) => {
		const origin = namedRunAudit(events, run, from, to, sources.get(run));
		assert(!relevant.some(event => origin(event) && !between(event, from, to)), "historical Apply has a late or unclosed request");
		assert(!relevant.some(event => productionActor(event) && between(event, from, to) && !origin(event)),
			"historical production request lacks origin");
		const applies = relevant.filter(event => between(event, from, to) && origin(event));
		const logged = sources.get(run);
		assert(logged && applies.filter(event => sameObject(event, logged.namespace, `deploy-log-${run}-1-apply`) &&
			event.objectRef?.uid === logged.uid && completed(event) && event.responseStatus!.code >= 200 &&
			event.responseStatus!.code < 300).length === 1, "protected original Apply log object unbound");
		assert(applies.every(event => completed(event) && productionActor(event) &&
			!ingressWriters.has(event.objectRef?.resource ?? "") &&
			(event.objectRef?.name?.startsWith(`deploy-log-${run}-1-`) ||
			sameObject(event, "agent-infra-deployer", "production-preflight-results"))),
			"historical Apply reached an unclosed operation");
		const patches = applies.filter(event => sameObject(event, "agent-infra-deployer", "production-preflight-results"));
		assert(patches.length === 1 && patches[0].verb === "patch" && patches[0].objectRef?.uid === snapshot.results.uid &&
			[200, 409, 422].includes(patches[0].responseStatus!.code), "historical preflight result write outcome unavailable");
		return patches[0];
	});
	const seen = new Set(lastResult.map(event => event.auditID));
	assert(seen.size === historicalBaselineApplies.length, "historical result attempts overlap");
	const afterAnchor = (event: AuditEvent) => Date.parse(event.requestReceivedTimestamp) > Date.parse(successfulRunEnd);
	const ownDiagnostics = (event: AuditEvent) => ["agent-infra-deploy-logs", "agent-infra-deployer"].some(namespace => {
		const name = event.objectRef?.name;
		return !!name && /^deploy-log-[1-9][0-9]*-[1-9][0-9]*-(?:apply|plan)$/u.test(name) &&
			sameObject(event, namespace, name);
	});
	assert(relevant.every(event => !afterAnchor(event) || !productionActor(event) ||
		seen.has(event.auditID) || ownDiagnostics(event)), "unexplained production-side mutation after the anchor");
	const resultWrites = relevant.filter(event => sameObject(event, "agent-infra-deployer", "production-preflight-results") &&
		afterAnchor(event));
	assert(resultWrites.every(event => seen.has(event.auditID) && lastResult.some(terminal => terminal.auditID === event.auditID)) &&
		!relevant.some(event => sameObject(event, "agent-infra-deployer", "production-secret-baseline") &&
			afterAnchor(event)),
		"protected result or secret baseline has an additional write");
	const latestSuccessfulResult = lastResult.findLast(event => completed(event, 200)) ??
		relevant.filter(event => sameObject(event, "agent-infra-deployer", "production-preflight-results") &&
			event.objectRef?.uid === snapshot.results.uid && event.verb === "patch" && completed(event, 200) && anchor(event) &&
			between(event, successfulRunStart, successfulRunEnd))
			.sort((left, right) => Date.parse(right.stageTimestamp) - Date.parse(left.stageTimestamp))[0];
	assert(latestSuccessfulResult?.objectRef?.resourceVersion === snapshot.results.version,
		"current result store does not match the last confirmed terminal write");
	assert(!snapshot.baseline.marker, "a production baseline confirmation already exists");
	return baselineDigest({ snapshot, audits: [successful.filter(event => completed(event)).map(event => event.auditID).sort(),
		lastResult.map(event => event.auditID)], logs: [...sources.entries()] });
}

function nativeClaim(env: NodeJS.ProcessEnv, original: BaselineObject, marker: string, manager: string) {
	const patch = [
		{ op: "test", path: "/metadata/uid", value: original.uid },
		{ op: "test", path: "/metadata/resourceVersion", value: original.version },
		original.hasAnnotations
			? { op: "add", path: "/metadata/annotations/agent-infra.agora.io~1baseline-confirmation-5758", value: marker }
			: { op: "add", path: "/metadata/annotations", value: { [annotation]: marker } },
	];
	return (async () => {
		const token = await kubernetesOidcToken(env.KUBERNETES_OIDC_AUDIENCE ?? "", env);
		const url = new URL(baselinePath, inClusterKubernetesServer);
		url.searchParams.set("fieldManager", manager);
		const data = JSON.stringify(patch);
		return await new Promise<{ object: BaselineObject; auditId: string }>((resolve, reject) => {
			const connection = request(url, {
				ca: readFileSync(env.KUBERNETES_CA_FILE || kubernetesRunnerCaFile), method: "PATCH",
				signal: AbortSignal.timeout(30_000),
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json-patch+json",
					"content-length": Buffer.byteLength(data), ...(env.PRODUCTION_DEPLOY_IDENTITY === "service-account" && {
						"Impersonate-User": dedicated,
					}) },
			}, response => {
				const chunks: Buffer[] = [];
				let length = 0;
				response.on("data", (chunk: Buffer) => {
					length += chunk.length;
					if (length > 2 * 1024 * 1024) connection.destroy(new Error("baseline claim response too large"));
					else chunks.push(chunk);
				});
				response.on("error", reject);
				response.on("end", () => {
					try {
						const auditId = response.headers["audit-id"];
						assert(response.statusCode === 200 && typeof auditId === "string" && uuid.test(auditId), "baseline claim has no successful response");
						resolve({ object: baselineObject(JSON.parse(Buffer.concat(chunks).toString())), auditId });
					} catch (error) {
						reject(error);
					}
				});
			});
			connection.on("error", reject);
			connection.end(data);
		});
	})();
}

export function readBaselineConsumption(events: AuditEvent[], original: BaselineObject, marker: string, managerHash?: string) {
	const claims = events.filter(event => sameObject(event, "agent-infra-deployer", "production-secret-baseline") &&
		event.verb === "patch" && isMutation(event) && productionActor(event) && event.objectRef?.uid === original.uid &&
		completed(event) && baselineDigest(new URL(event.requestURI, inClusterKubernetesServer).searchParams.get("fieldManager")) === managerHash);
	if (claims.length !== 1) return { state: "unknown" as const, marker };
	if (completed(claims[0], 200)) return { state: "consumed" as const, marker, auditId: claims[0].auditID };
	if ([409, 422].includes(claims[0].responseStatus!.code)) return { state: "rejected" as const, marker, auditId: claims[0].auditID };
	return { state: "unknown" as const, marker };
}

export async function reserveBaselineConfirmation(input: {
	env: NodeJS.ProcessEnv;
	snapshot: BaselineSnapshot;
	marker: string;
	recordRequest: (request: string) => void;
	readObject: () => BaselineObject;
	readAudit: () => AuditEvent[];
}) {
	assert(!input.snapshot.baseline.marker && isDeepStrictEqual(input.readObject(), input.snapshot.baseline), "baseline consumption drift");
	const manager = `production-baseline-5758-${randomBytes(24).toString("hex")}`;
	const managerHash = baselineDigest(manager);
	input.recordRequest(managerHash);
	// There is exactly one submission. A lost response can be investigated using
	// the native request reference, but no other execution can enter Apply.
	const claimed = await nativeClaim(input.env, input.snapshot.baseline, input.marker, manager);
	assert(claimed.object.marker === input.marker && claimed.object.uid === input.snapshot.baseline.uid &&
		claimed.object.version !== input.snapshot.baseline.version && claimed.object.content === input.snapshot.baseline.content &&
		isDeepStrictEqual(claimed.object, input.readObject()), "baseline consumption was not confirmed");
	const audits = input.readAudit();
	const result = readBaselineConsumption(audits, input.snapshot.baseline, input.marker, managerHash);
	assert(result.state === "consumed" && result.auditId === claimed.auditId &&
		audits.some(event => event.auditID === claimed.auditId && event.objectRef?.resourceVersion === claimed.object.version),
		"baseline consumption audit unavailable");
	return { result, object: claimed.object };
}

export async function runProtectedBaselineConfirmation(input: {
	phase: "plan" | "apply";
	receipt: Receipt;
	plan?: Receipt;
	env: NodeJS.ProcessEnv;
	target: AuditTarget & { verifyRun: string };
	api: (path: string, flags?: string[]) => any;
	reader: Pick<ReturnType<typeof previewArtifactReader>, "readVerified">;
	readSnapshot: () => Promise<BaselineSnapshot>;
	readAudit: () => AuditEvent[];
	readLogs: () => Map<number, { uid: string; namespace: string }>;
	readObject: () => BaselineObject;
	confirmMain: () => void;
	log: (message: string) => void;
}) {
	const { api, reader, target, receipt, plan, env } = input;
	const runId = receipt.run?.id;
	if (!runId || receipt.run?.attempt !== "1") throw new Error("baseline confirmation requires the designated first attempt");
	const { runs, maintenance } = historicalActionsLists(api);
	readBaselineHistory(runs, maintenance, api, reader, runId);
	const self = runs.find(run => String(run.id) === runId);
	if (!self || self.head_sha !== receipt.executor?.sha || self.status !== "in_progress")
		throw new Error("the original designated Plan is unavailable");
	const verifyRuns = runs.filter(run => run.display_title === "workflow_dispatch | deploy-production | verify");
	const first = readHistoricalBaselineVerify(verifyRuns, target.verifyRun, api, reader, historicalBaselineWindow.endedAt, self.run_started_at);
	const snapshot = await input.readSnapshot();
	if (!isDeepStrictEqual(first.snapshot, snapshot)) throw new Error("the first independent Verify did not observe the current baseline");
	const confirmation = proveHistoricalBaseline(input.readAudit(), snapshot, input.readLogs());
	const expected: BaselinePlan = { confirmation, verifyRun: target.verifyRun, cluster: target.cluster, region: target.region, snapshot };
	if (input.phase === "plan") {
		receipt.baselinePlan = expected;
		return;
	}
	if (!plan?.baselinePlan || !isDeepStrictEqual(plan.baselinePlan, expected) ||
		plan.sourceSha !== receipt.sourceSha || !isDeepStrictEqual(plan.publication, receipt.publication) ||
		!isDeepStrictEqual(plan.executor, receipt.executor) || !plan.approval?.required ||
		!plan.approval.reasons.includes(baselineApproval) || env.APPROVAL_RESULT !== "success")
		throw new Error("the baseline confirmation is not covered by the frozen Plan and approval");
	const jobs = historicalBaselineApplyJobs(api, runId);
	const later = verifyRuns.filter(run => Date.parse(run.run_started_at) > Date.parse(jobs.plan.completed_at))
		.sort((left, right) => Date.parse(right.run_started_at) - Date.parse(left.run_started_at));
	if (later.length !== 1) throw new Error("one independent post-Plan production Verify is required");
	const second = readHistoricalBaselineVerify(verifyRuns, String(later[0].id), api, reader, jobs.plan.completed_at);
	if (!isDeepStrictEqual(second.snapshot, snapshot) || second.run === first.run) throw new Error("production baseline changed between checks");
	const current = await input.readSnapshot();
	if (!isDeepStrictEqual(current, snapshot)) throw new Error("production baseline changed after verifying the new Plan");
	input.confirmMain();
	const marker = baselineDigest([expected.confirmation, env.PLANNED_ARTIFACT_ID,
		env.PLANNED_ARTIFACT_DIGEST, jobs.apply.id, first.artifact, second.artifact]);
	const consumed = await reserveBaselineConfirmation({
		env: env, snapshot, marker,
		recordRequest: request => {
			receipt.baselineClaimRequest = request;
			input.log(`Baseline confirmation request ${request}, frozen version ${snapshot.baseline.version}, marker ${marker}`);
		},
		readObject: input.readObject,
		readAudit: input.readAudit,
	});
	receipt.baselineConsumption = consumed.result;
	const final = await input.readSnapshot();
	const { baseline: _before, ...before } = snapshot;
	const { baseline: _after, ...after } = final;
	if (!isDeepStrictEqual(before, after) || !isDeepStrictEqual(final.baseline, consumed.object))
		throw new Error("production baseline drifted after consumption");
	const latest = historicalActionsLists(api);
	readBaselineHistory(latest.runs, latest.maintenance, api, reader, runId);
	historicalBaselineApplyJobs(api, runId);
	const latestVerify = latest.runs.filter(run => run.display_title === "workflow_dispatch | deploy-production | verify");
	const reconfirmed = readHistoricalBaselineVerify(latestVerify, String(second.run), api, reader, jobs.plan.completed_at);
	if (!isDeepStrictEqual(second, reconfirmed)) throw new Error("the independent Verify changed after consumption");
	input.confirmMain();
	if (!isDeepStrictEqual(input.readObject(), consumed.object)) throw new Error("the consumed object changed before Apply");
	return consumed.object;
}
