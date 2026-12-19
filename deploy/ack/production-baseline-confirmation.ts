import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inClusterKubernetesServer, kubernetesOidcToken, kubernetesRunnerCaFile } from "./github-oidc-credential.ts";
import { confirmHistoricalOrdinaryReadbacks, receiverTime, type HistoricalGateBounds } from "./historical-ordinary-readback-records.ts";
import { measurementAdoptionIsFresh, productionMeasurementAuthorizationRevision, productionMeasurementPrincipal } from "./preflight-attempts.ts";
import type { AuditEvent, AuditTarget } from "./production-baseline-audit.ts";
import { affectsProtectedDeploymentLog, confirmAcceptanceEffects, observeAcceptanceAudit } from "./production-baseline-acceptance.ts";
import { stagingWorkloadMutation, verifyStagingHistoryChange, type StagingHistoryRecords } from "./production-baseline-staging-history.ts";
import type { ProductionAdoption } from "./production-adoption.ts";
import type { Receipt } from "./production-deploy.ts";
import type { previewArtifactReader } from "../release/preview-artifact.ts";
import { historicalActionsLists, historicalApplySteps, historicalBaselineApplyJobs, historicalBaselineClaimMarker, historicalBaselinePlanJob, historicalBaselineWindow, historicalProductionBaseline,
	readBaselineHistory, readHistoricalBaselineCandidate, readHistoricalBaselinePlan,
	readHistoricalBaselineVerify, readHistoricalPostPlanVerify } from "../release/production-baseline-history.ts";

const annotation = "agent-infra.agora.io/baseline-confirmation-5758";
const baselinePath = "/api/v1/namespaces/agent-infra-deployer/secrets/production-secret-baseline";
const actor = "repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production";
const dedicated = "system:serviceaccount:agent-infra-deployer:production-deployer";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export const baselineApproval = "production-baseline-confirmation";
export const baselineDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const baselineContent = (data: Record<string, unknown>) =>
	baselineDigest(Object.entries(data).sort(([a], [b]) => a.localeCompare(b)));
export const historicalBaselineApplies = [...historicalApplySteps].slice(1)
	.map(([run, [start, end]]) => [run, start, end] as const);
export type HistoricalLog = {
	uid: string;
	namespace: string;
	digest: string;
	results?: "failed-gate" | "failed-deploy";
	successfulCommands?: string[];
};

const fullGate = /^gate --output (\/[^\s]+\/deploy-executor\/gate\.json)$/u;
const pendingGate = /^gate --preflight-pending --output (\/[^\s]+\/deploy-executor\/gate\.json)$/u;
const protectedCommands = (output: string) => [...output.matchAll(/^\$ deploy\.sh prod(?:[ \t]([^\r\n]*))?\r?$/gmu)];

export function historicalSuccessfulApplyCommands(output: string) {
	const gateOutputs = new Set<string>();
	const commands = protectedCommands(output).map(([, command]) => {
		if (command === "diff" || command === "deploy" || command === "verify" ||
			command === "preflight" || command === "preflight-retained") return command;
		const regular = fullGate.exec(command ?? "");
		const gate = regular ?? pendingGate.exec(command ?? "");
		assert(gate, "original successful Deploy/Verify log unavailable");
		gateOutputs.add(gate[1]!);
		return regular ? "gate" : "pending-gate";
	});
	const sequence = commands.join(",");
	const reuse = /^(?:diff,gate,)?diff,gate,gate,deploy,verify$/u;
	const measured = /^(?:pending-gate,){1,2}(?:pending-gate,preflight,){0,3}(?:pending-gate,preflight-retained,){0,3}diff,pending-gate,gate,deploy,verify$/u;
	assert(gateOutputs.size === 1 && (reuse.test(sequence) ||
		measured.test(sequence) && commands.some(command => command === "preflight" || command === "preflight-retained")),
		"original successful Deploy/Verify log unavailable");
	return commands.map(command => command === "pending-gate" ? "gate" :
		command === "preflight" ? "template preflight" : command === "preflight-retained" ? "retained capacity preflight" : command);
}

export function historicalResultWriteBoundary(run: number, output: string): HistoricalLog["results"] {
	const operations = protectedCommands(output);
	const last = operations.at(-1);
	const tail = last ? output.slice(last.index! + last[0].length) : "";
	const commands = operations.map(operation => operation[1] ?? "");
	if (run === historicalProductionBaseline.run) {
		historicalSuccessfulApplyCommands(output);
		return;
	}
	// Reuse executes plain diff and a full gate. The pending forms do not
	// establish the before-publication approval boundary.
	const [diff, gate, terminal] = commands;
	assert(commands.length === 3 && diff === "diff" && fullGate.test(gate ?? ""),
		"original pre-deploy command order and terminal gate are unbound");
	if (fullGate.test(terminal ?? "") && gate === terminal && /\bDEPLOY_ORDINARY_READBACK_UNAVAILABLE\b/u.test(tail))
		return "failed-gate";
	const redemption = [...tail.matchAll(/\bORDINARY_READBACK_REDEEM_HTTP\b[^\r\n]*?\b([1-5][0-9]{2})\b/gu)];
	if (terminal === "deploy" && redemption.length && redemption.every(result => result[1] === "403"))
		return "failed-deploy";
	throw new Error("original pre-deploy command order and terminal gate are unbound");
}

export type BaselineObject = { uid: string; version: string; content: string; hasAnnotations: boolean; marker?: string };
export type BaselineSnapshot = {
	adoption: ProductionAdoption;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
	historyNamespace: string;
	historyNamespaceUid: string;
	helm: { uid: string; version: string; name: string };
	baseline: BaselineObject;
	results: BaselineObject;
	resultArchive: string;
	replicas: string;
};
export type BaselinePlan = {
	confirmation: string;
	verifyRun: string;
	cluster: string;
	region: string;
	sourceSha: string;
	correctedFailure: string;
	candidateImages: Record<string, string>;
	candidatePublication: string;
	failedPlan: NonNullable<ReturnType<typeof readBaselineHistory>["latestPlan"]>;
	ordinaryReadbacks: string;
	firstVerify: { job: number; artifact: { id: number; digest: string } };
	planJob: number;
	auditSource: { cluster: string; project: string };
	identity: "service-account" | "direct-oidc";
	snapshot: BaselineSnapshot;
};
type BaselineAudit = { events: AuditEvent[]; cluster: string; project: string };
type ClaimWindow = {
	start: string; end: string; frozenAt?: string;
	run?: string; attempt?: string; identity?: BaselinePlan["identity"];
};
const requestIdentity = (env: NodeJS.ProcessEnv) =>
	env.PRODUCTION_DEPLOY_IDENTITY === "service-account" ? "service-account" as const : "direct-oidc" as const;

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
	const dryRun = new URL(event.requestURI, inClusterKubernetesServer).searchParams.getAll("dryRun");
	return ["create", "delete", "deletecollection", "update", "patch"].includes(event.verb) &&
		!(dryRun.length === 1 && dryRun[0] === "All");
}

function completed(event: AuditEvent, code?: number) {
	return event.stage === "ResponseComplete" && Number.isInteger(event.responseStatus?.code) &&
		(code === undefined || event.responseStatus!.code === code);
}

function productionActor(event: AuditEvent) {
	return event.user.username === actor && (!event.impersonatedUser || event.impersonatedUser.username === dedicated);
}

function matchesProductionIdentity(event: AuditEvent, identity?: BaselinePlan["identity"]) {
	return productionActor(event) && (identity === undefined ||
		(identity === "service-account" ? event.impersonatedUser?.username === dedicated : !event.impersonatedUser));
}

function matchesOptionalClaim(event: AuditEvent, name: string, expected?: string) {
	const supplied = event.user.extra?.[`agent-infra.agora.io/github-${name}`];
	return supplied === undefined || expected === undefined || isDeepStrictEqual(supplied, [expected]);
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
function coreV1Object(event: AuditEvent) {
	const ref = event.objectRef;
	const response = event.objectResponse;
	return (ref?.apiGroup === undefined || ref.apiGroup === "") &&
		(ref?.apiVersion === undefined || ref.apiVersion === "v1") &&
		(ref?.subresource === undefined || ref.subresource === "") &&
		(response?.apiVersion === undefined || response.apiVersion === "v1") &&
		(response?.kind === undefined || response.kind === "Secret");
}

function sameObject(event: AuditEvent, namespace: string | undefined, name: string, resource = "secrets") {
	const reference = event.objectRef;
	if (!coreV1Object(event) || reference?.resource !== resource || (reference.namespace || undefined) !== namespace || reference.name !== name) return false;
	const path = new URL(event.requestURI, inClusterKubernetesServer).pathname;
	const object = namespace ? `/api/v1/namespaces/${namespace}/${resource}` : `/api/v1/${resource}`;
	return path === `${object}/${name}` || (event.verb === "create" && path === object);
}

function mayAffectObject(event: AuditEvent, namespace: string | undefined, name: string, resource = "secrets") {
	const reference = event.objectRef;
	if (reference?.resource === resource && (reference.namespace || undefined) === namespace && reference.name === name)
		return true;
	const uri = new URL(event.requestURI, inClusterKubernetesServer);
	const path = decodeURIComponent(uri.pathname).replace(/\/+$/u, "");
	const collection = namespace ? `/api/v1/namespaces/${namespace}/${resource}` : `/api/v1/${resource}`;
	const object = `${collection}/${name}`;
	if (path === object || (resource === "namespaces"
		? [`${object}/status`, `${object}/finalize`].includes(path)
		: path.startsWith(`${object}/`))) return true;
	if (path === collection && event.verb === "create")
		return !reference?.name || reference.resource !== resource || (reference.namespace || undefined) !== namespace;
	if (event.verb !== "deletecollection" || (path !== collection && path !== `/api/v1/${resource}`)) return false;
	const selectors = uri.searchParams.getAll("fieldSelector");
	const selector = selectors.length === 1 && /^metadata\.name(==|!=|=)([a-z0-9.-]+)$/u.exec(selectors[0]!);
	return !selector || (selector[1] === "!=" ? selector[2] !== name : selector[2] === name);
}

// Kubernetes emits only the stages selected by the audit policy. Treat the
// fields omitted from an early stage as unknown and check every retained stage.
function mutationTerminal(group: AuditEvent[]) {
	const terminal = group.find(event => completed(event));
	if (!terminal || group.filter(event => completed(event)).length !== 1) return;
	const fields = ["resource", "namespace", "name", "uid", "apiGroup", "apiVersion", "subresource"] as const;
	const path = new URL(terminal.requestURI, inClusterKubernetesServer).pathname;
	const coreNamed = /^\/api\/v1\/namespaces\/[^/]+\/secrets\/[^/]+$/u.test(path);
	const stages = ["RequestReceived", "ResponseStarted", "ResponseComplete"];
	const seen = new Set<string>();
	for (const event of [...group].sort((left, right) => stages.indexOf(left.stage) - stages.indexOf(right.stage))) {
			const received = receiverTime(event.requestReceivedTimestamp);
		const time = receiverTime(event.stageTimestamp);
		const finish = receiverTime(terminal.stageTimestamp);
		const earlier = stages.slice(0, stages.indexOf(event.stage));
		if (!stages.includes(event.stage) || seen.has(event.stage) || (coreNamed && !coreV1Object(event)) ||
			!received || !time || !finish || received.start > time.start || time.start > finish.start ||
			!group.every(stage => !earlier.includes(stage.stage) || (receiverTime(stage.stageTimestamp)?.start ?? finish.end) <= time.start) ||
			event.requestReceivedTimestamp !== terminal.requestReceivedTimestamp ||
			event.requestURI !== terminal.requestURI || event.verb !== terminal.verb ||
			!isDeepStrictEqual(event.user, terminal.user) ||
			!isDeepStrictEqual(event.impersonatedUser, terminal.impersonatedUser) ||
			(event.responseStatus?.code !== undefined && event.responseStatus.code !== terminal.responseStatus!.code) ||
			(event.objectRef?.uid && terminal.objectResponse?.uid && event.objectRef.uid !== terminal.objectResponse.uid) ||
			(terminal.verb === "get" && event.objectRef?.resourceVersion && terminal.objectResponse?.resourceVersion &&
				event.objectRef.resourceVersion !== terminal.objectResponse.resourceVersion) ||
			fields.some(field => event.objectRef?.[field] && group.some(other =>
				other.objectRef?.[field] && event.objectRef?.[field] !== other.objectRef?.[field])))
			return;
		seen.add(event.stage);
	}
	return terminal;
}

function auditTerminals(events: AuditEvent[], relevant: AuditEvent[]) {
	const groups = new Map(relevant.map(event => [event.auditID, [] as AuditEvent[]]));
	for (const event of events) groups.get(event.auditID)?.push(event);
	return new Map([...groups].map(([id, group]) => [id, mutationTerminal(group)]));
}

function requestMayAffectObject(event: AuditEvent, terminal: AuditEvent | undefined,
	namespace: string | undefined, name: string, resource = "secrets") {
	// A create URI names the collection. A consistent terminal event can
	// establish the exact name that the initial stage did not carry.
	const target = event.verb === "create" && !event.objectRef?.name && terminal?.objectRef?.name ? terminal : event;
	return mayAffectObject(target, namespace, name, resource);
}

function touchesWriter(event: AuditEvent, resources: ReadonlySet<string>) {
	const reference = event.objectRef;
	if (reference?.namespace === "agent-infra" && resources.has(reference.resource)) return true;
	const path = decodeURIComponent(new URL(event.requestURI, inClusterKubernetesServer).pathname);
	const route = /^\/(?:api\/v1|apis\/[^/]+\/[^/]+)\/(?:namespaces\/agent-infra\/([^/]+)(?:\/.*)?|([^/]+)\/?)$/u.exec(path);
	return !!route && (resources.has(route[1] ?? "") ||
		event.verb === "deletecollection" && resources.has(route[2] ?? ""));
}

function unfencedStagingWrite(event: AuditEvent, snapshot: BaselineSnapshot) {
	const namespace = "agent-infra-helm-history";
	if (snapshot.historyNamespace === namespace) return;
	const name = event.objectRef?.name;
	if (!name || !sameObject(event, namespace, name)) return;
	const revision = Number(/^sh\.helm\.release\.v1\.agent-infra\.v([0-9]+)$/u.exec(name)?.[1]);
	const operation = revision >= 161 && revision <= 166 ? "delete" :
		revision === 170 ? "update" : revision >= 171 && revision <= 176 ? "create" : undefined;
	if (operation === event.verb)
		return `${name} ${operation}`;
}

function namedRunAudit(events: AuditEvent[], run: number, from: string, to: string, source?: HistoricalLog) {
	const name = `deploy-log-${run}-1-apply`;
	const candidates = events.filter(event => isMutation(event) && !!source &&
		mayAffectObject(event, source.namespace, name));
	const terminals = auditTerminals(events, candidates);
	const saves = [...terminals.values()].filter(event => {
		if (!event || !source || event.verb !== "patch" || !sameObject(event, source.namespace, name) ||
			!withinHistoricalStep(event, from, to) || !productionActor(event) ||
			!(completed(event, 200) || completed(event, 201))) return false;
		const query = new URL(event.requestURI, inClusterKubernetesServer).searchParams;
		return isDeepStrictEqual(query.getAll("fieldManager"), ["deploy-executor"]) &&
			event.objectResponse?.name === name && event.objectResponse.namespace === source.namespace &&
			event.objectResponse.uid === source.uid &&
			(!event.objectRef?.uid || event.objectRef.uid === source.uid);
	});
	const [save] = saves;
	const hasRunBinding = (event: AuditEvent) =>
		event.user.extra?.["agent-infra.agora.io/github-run-id"] !== undefined ||
		event.user.extra?.["agent-infra.agora.io/github-run-attempt"] !== undefined;
	assert(saves.length === 1 && save &&
		(hasRunBinding(save) ? authenticatedRun(save, run) : credentials(save)) &&
		[...terminals].every(([id, event]) => id === save.auditID || event && earlierRequest(event, save)),
		"original protected audit identity or log continuity unavailable");
	const credential = credentials(save);
	return { save, origin(event: AuditEvent) {
		return productionActor(event) &&
			(hasRunBinding(event) ? authenticatedRun(event, run) : !!credential && credentials(event) === credential);
	} };
}

const resultName = "production-preflight-results";
const resultNamespace = "agent-infra-deployer";
const resultObject = (event: AuditEvent) => sameObject(event, resultNamespace, resultName);
const observedResultVersion = (event: AuditEvent, results: BaselineObject) => {
	const response = event.objectResponse;
	return resultObject(event) && response?.name === resultName && response.namespace === resultNamespace &&
		response.uid === results.uid && response.resourceVersion === results.version &&
		(!event.objectRef?.uid || event.objectRef.uid === response.uid);
};
const earlierRequest = (first: AuditEvent, next: AuditEvent) => {
	const finished = receiverTime(first.stageTimestamp);
	const started = receiverTime(next.requestReceivedTimestamp);
	return !!finished && !!started && finished.end <= started.start;
};
type HistoricalPlanWindows = ReadonlyMap<number, readonly [string, string]>;
const resultPath = `/api/v1/namespaces/${resultNamespace}/secrets/${resultName}`;

function withinHistoricalStep(event: AuditEvent, from: string, to: string) {
	const stepStart = receiverTime(from);
	const stepEnd = receiverTime(to);
	const received = receiverTime(event.requestReceivedTimestamp);
	const finished = receiverTime(event.stageTimestamp);
	return !!stepStart && !!stepEnd && !!received && !!finished &&
		stepStart.end <= received.start && finished.end <= stepEnd.start;
}

function overlapsHistoricalStep(event: AuditEvent, from: string, to: string) {
	const stepStart = receiverTime(from);
	const stepEnd = receiverTime(to);
	const received = receiverTime(event.requestReceivedTimestamp);
	const finished = receiverTime(event.stageTimestamp);
	return !!stepStart && !!stepEnd && !!received && !!finished &&
		received.start < stepEnd.end && finished.end > stepStart.start;
}

function historicalResultReads(events: AuditEvent[], origin: (event: AuditEvent) => boolean, run: number,
	from: string, to: string, snapshot: BaselineSnapshot, gates: HistoricalGateBounds, plan?: readonly [string, string], planSave?: AuditEvent) {
	const targets = events.filter(event => event.verb === "get" && mayAffectObject(event, resultNamespace, resultName) &&
		(origin(event) || authenticatedRun(event, run) || productionActor(event) &&
			(overlapsHistoricalStep(event, from, to) || !!plan && overlapsHistoricalStep(event, ...plan))));
	const terminals = auditTerminals(events, targets);
	const results: AuditEvent[] = [];
	const planReads: AuditEvent[] = [];
	for (const [id, event] of terminals) {
		const related = events.filter(stage => stage.auditID === id);
		assert(event && event.requestURI === resultPath && completed(event, 200) &&
			observedResultVersion(event, snapshot.results) &&
			related.every(stage => (!stage.objectRef?.uid || stage.objectRef.uid === event.objectResponse?.uid) &&
				(!stage.objectRef?.resourceVersion || stage.objectRef.resourceVersion === event.objectResponse?.resourceVersion)),
			"historical preflight result read does not establish the anchored object and version");
		if (plan && withinHistoricalStep(event, ...plan) && productionActor(event) && authenticatedRun(event, run)) {
			assert(!planSave || earlierRequest(event, planSave), "historical Plan read continued after its diagnostic was saved");
			planReads.push(event);
		} else {
			assert(origin(event) && withinHistoricalStep(event, from, to),
				"historical preflight result read does not establish the anchored object and version");
			results.push(event);
		}
	}
	const preparation = results.find(event =>
		(receiverTime(event.stageTimestamp)?.end ?? gates.firstSent + 1n) <= gates.firstSent);
	const publication = results.find(event =>
		(receiverTime(event.requestReceivedTimestamp)?.start ?? gates.firstFinished - 1n) >= gates.firstFinished &&
		(receiverTime(event.stageTimestamp)?.end ?? gates.finalSent + 1n) <= gates.finalSent);
	assert(preparation && publication && results.length === 2 && preparation !== publication,
		"original preflight preparation and publication reads are not independently bound");
	return [...planReads, preparation, publication];
}

type HistoricalAnchorMeasurement = { keys: string[]; plan: string; approval: string | null | undefined;
	tool: NonNullable<Receipt["preflightTool"]> };

function confirmMeasuredPublication(events: AuditEvent[], mutations: AuditEvent[], publication: AuditEvent,
	snapshot: BaselineSnapshot, from: string, to: string, plan: HistoricalAnchorMeasurement, helm: AuditEvent[],
	retainedMeasured: boolean) {
	const terminal = publication.measurementLedger;
	assert(terminal?.adopted && terminal.resultBytes, "original measured adoption archive unavailable");
	const ordered = [...mutations, publication].sort((left, right) =>
		earlierRequest(left, right) ? -1 : earlierRequest(right, left) ? 1 : 0);
	const firstVersion = ordered[0]?.measurementLedger?.previousVersion;
	assert(firstVersion, "historical measured preparation version is absent");
	const readCandidates = events.filter(event => event.verb === "get" &&
		mayAffectObject(event, resultNamespace, resultName) &&
		(overlapsHistoricalStep(event, from, to) ||
			(authenticatedRun(event, historicalProductionBaseline.run) &&
				(!receiverTime(event.stageTimestamp) || !receiverTime(event.requestReceivedTimestamp)))));
	const readsByState = new Map<AuditEvent | undefined, AuditEvent[]>();
	for (const read of auditTerminals(events, readCandidates).values()) {
		assert(read && completed(read, 200) && matchesProductionIdentity(read, "direct-oidc") &&
			authenticatedRun(read, historicalProductionBaseline.run) && read.requestURI === resultPath &&
			withinHistoricalStep(read, from, to), "historical measured result read is unbound");
		const nextIndex = ordered.findIndex(write => earlierRequest(read, write));
		const preceding = nextIndex === -1 ? publication : ordered[nextIndex - 1];
		const version = preceding ? preceding.objectResponse?.resourceVersion : firstVersion;
		assert(version && observedResultVersion(read, { ...snapshot.results, version }) &&
			read.resultData && (!preceding || earlierRequest(preceding, read) &&
				read.resultData.content === preceding.resultData?.content),
			"historical measured result read contradicts the version or complete data");
		const interval = readsByState.get(preceding) ?? [];
		interval.push(read);
		readsByState.set(preceding, interval);
	}
	const preparation = readsByState.get(undefined) ?? [];
	const [initial] = preparation;
	assert(initial?.resultData?.ledger.cutover && initial.resultData.ledger.attempts.length === 0 &&
		preparation.every(read => read.resultData?.content === initial.resultData?.content),
		"historical measured preparation and cutover are unproven");
	let previous = initial;
	const versions = new Set([firstVersion]);
	const attempts = new Map<string, NonNullable<AuditEvent["measurementLedger"]>["attempts"][number]>();
	for (const [index, event] of ordered.entries()) {
		const ledger = event.measurementLedger;
		const response = event.objectResponse;
		const predecessor = ordered[index - 1];
		const interval = readsByState.get(predecessor) ?? [];
		const previousData = previous.resultData!;
		const data = event.resultData;
		assert(data?.ledger.cutover && data.ledger.other === previousData.ledger.other &&
			data.unrelated === previousData.unrelated &&
			(event === publication ? isDeepStrictEqual(data.archives, [terminal.adopted.ledgerArchive,
				...previousData.archives.filter(archive => archive !== terminal.adopted!.ledgerArchive)]) :
				event.resultBytes === previous.resultBytes),
			"historical measured write changed unrelated data or retained results");
		assert(ledger && response?.resourceVersion && ledger.uid === snapshot.results.uid &&
			matchesProductionIdentity(event, "direct-oidc") &&
			observedResultVersion(event, { ...snapshot.results, version: response.resourceVersion }) &&
			!versions.has(response.resourceVersion) && completed(event, 200) &&
			ledger.previousVersion === previous.objectResponse?.resourceVersion &&
			interval.length > 0 && (!predecessor || earlierRequest(predecessor, event) &&
				interval.some(after => interval.some(before => earlierRequest(after, before)))),
			"historical measured result versions do not form one chain");
		versions.add(response.resourceVersion);
		const next = new Map(ledger.attempts.map(entry => [entry.id, entry]));
		assert(next.size === ledger.attempts.length && [...attempts.keys()].every(id => next.has(id)),
			"historical measured attempts were replaced");
		let changed = 0;
		const expectedOrder = { ...previousData.ledger.order };
		for (const [id, entry] of next) {
			assert(plan.keys.includes(entry.key) && entry.plan === plan.plan && isDeepStrictEqual(entry.tool, plan.tool) &&
				Date.parse(from) <= entry.startedAt && entry.startedAt <= Date.parse(event.stageTimestamp),
				"historical measurement lies outside the original Plan");
			const prior = attempts.get(id);
			const binding = entry.binding;
			if (!prior) {
				expectedOrder[entry.key] = [...(expectedOrder[entry.key] ?? []), id];
				const groups = event.user.groups;
				const run = historicalProductionBaseline.run;
				assert(entry.withinCap && binding.principalRef === productionMeasurementPrincipal && plan.approval === null &&
					binding.approvalRef === plan.approval && Array.isArray(groups) && groups.every(group => typeof group === "string") &&
					binding.authorizationRevision === productionMeasurementAuthorizationRevision(event.user.username, groups) &&
					/^template-validation-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(binding.validationId) &&
					binding.evidenceRef.startsWith(`run-${run}-attempt-1:`) &&
					/^(?:ack-preflight-|sandbox-preflight-)[a-z0-9-]+$/u.test(binding.evidenceRef.split(":")[1] ?? "") &&
					binding.evidenceRef.split(":").length === 2,
					"historical measurement registration exceeds the cap or has a different authorization");
			}
			assert(prior ? prior.key === entry.key && prior.index === entry.index && prior.startedAt === entry.startedAt && prior.origin === entry.origin &&
				(!prior.terminal || isDeepStrictEqual(prior.terminal, entry.terminal)) &&
				(!prior.adoptedArchiveSha256 || prior.adoptedArchiveSha256 === entry.adoptedArchiveSha256) :
				!entry.terminal && !entry.adoptedArchiveSha256, "historical measurement attempt transition is unproven");
			if (!isDeepStrictEqual(prior, entry)) changed++;
			if (entry.adoptedArchiveSha256) {
				const outcome = prior?.terminal;
				const earliest = receiverTime(previous.stageTimestamp);
				const latest = receiverTime(event.stageTimestamp);
				const evidence = terminal.adopted.measurements;
				const candidate = outcome?.outcome === "passed" ? evidence.candidates[outcome.candidateSha256] : undefined;
				const capacity = outcome?.outcome === "passed" ? evidence.capacity[outcome.capacitySha256] : undefined;
				assert(event === publication && entry.adoptedArchiveSha256 === terminal.adopted.ledgerArchive && capacity &&
					(candidate ? candidate.executionId === binding.validationId && candidate.imageDigest === capacity.imageDigest &&
						candidate.times.length > 0 && earliest && latest &&
						measurementAdoptionIsFresh(candidate.times, Number(earliest.start / 1_000_000n),
							Number((latest.end + 999_999n) / 1_000_000n)) : retainedMeasured && capacity.retained),
					"historical measured attempt adoption is unproven or stale");
			}
			if (event === publication)
				assert(prior && isDeepStrictEqual(prior.terminal, entry.terminal),
					"historical measured adoption replaced a terminal result");
			attempts.set(id, entry);
		}
		assert(isDeepStrictEqual(data.ledger.order, expectedOrder),
			"historical measurement registration is not a tail append to the observed ledger");
		assert(event === publication ? changed > 0 : changed === 1,
			"historical measured write is not one registration or terminal transition");
		previous = event;
	}
	assert([...attempts.values()].every(entry => entry.terminal) && plan.keys.every(key =>
		[...attempts.values()].filter(entry => entry.key === key && entry.adoptedArchiveSha256).length === 1),
		"historical measurement terminal or adoption coverage is incomplete");
	const firstHelm = helm.find(event => helm.every(other => other === event || earlierRequest(event, other)));
	assert(firstHelm, "historical Helm writes do not establish the first operation");
	const finalReads = (readsByState.get(publication) ?? []).filter(read => earlierRequest(read, firstHelm));
	assert(finalReads.length === 2 &&
		(earlierRequest(finalReads[0]!, finalReads[1]!) || earlierRequest(finalReads[1]!, finalReads[0]!)),
		"historical measured adoption readback and archive comparison are unavailable");
	return [...readsByState.values()].flat();
}

export function proveHistoricalBaseline(events: AuditEvent[], snapshot: BaselineSnapshot, sources: Map<number, HistoricalLog>,
	gateBounds: ReadonlyMap<number, HistoricalGateBounds>, planWindows?: HistoricalPlanWindows, consumed?: string, measurement?: HistoricalAnchorMeasurement,
	stagingRecords?: Array<{ auditId: string; records: StagingHistoryRecords }>) {
	const successfulRunStart = historicalBaselineWindow.startedAt;
	const successfulRunEnd = historicalApplySteps.get(49325066018)![1];
	const { origin: anchor, save: anchorLog } = namedRunAudit(events, historicalProductionBaseline.run, successfulRunStart, successfulRunEnd, sources.get(historicalProductionBaseline.run));
	const relevant = events.filter(isMutation);
	const terminals = auditTerminals(events, relevant);
	const hasTerminal = (event: AuditEvent) => !!terminals.get(event.auditID);
	const unsettledOrAfterAnchor = (event: AuditEvent) => !hasTerminal(event) ||
		Date.parse(terminals.get(event.auditID)!.stageTimestamp) > Date.parse(successfulRunEnd);
	const liveWrites = relevant.filter(event => requestMayAffectObject(event, terminals.get(event.auditID), snapshot.historyNamespace, snapshot.helm.name) ||
		(event.objectRef?.resource === "secrets" && event.objectRef.name?.startsWith("sh.helm.release.v1.agent-infra.v")) ||
		/^\/api\/v1\/namespaces\/[^/]+\/secrets\/sh\.helm\.release\.v1\.agent-infra\.v[0-9]+$/u.test(
			new URL(event.requestURI, inClusterKubernetesServer).pathname));
	const helm = liveWrites.filter(event => sameObject(event, snapshot.historyNamespace, snapshot.helm.name));
	const successful = helm.filter(event => completed(event) && productionActor(event) &&
		anchor(event) && between(event, successfulRunStart, successfulRunEnd));
	assert(successful.filter(event => event.verb === "create" && completed(event, 201) &&
		event.objectRef?.uid === snapshot.helm.uid).length === 1 &&
		successful.some(event => event.objectRef?.uid === snapshot.helm.uid &&
			event.objectRef?.resourceVersion === snapshot.helm.version && event.responseStatus!.code >= 200 && event.responseStatus!.code < 300),
		"original successful Apply is not bound to the installed Helm object");
	const staged = new Map<string, StagingHistoryRecords>();
	for (const event of liveWrites.filter(unsettledOrAfterAnchor)) {
		if (staged.has(event.auditID)) continue;
		const staging = unfencedStagingWrite(terminals.get(event.auditID) ?? event, snapshot);
		if (!staging) throw new Error("Helm history changed after the original Apply");
		const native = terminals.get(event.auditID);
		const matches = stagingRecords?.filter(record => record.auditId === event.auditID);
		const records = matches?.[0]?.records;
		const observed = records?.audit;
		const authorization = records?.authorization;
		const nativePayload = observed?.responseObject?.data.release;
		assert(matches?.length === 1 && native && observed && native.verb === observed.verb &&
			native.stage === observed.stage && native.responseStatus?.code === observed.responseStatus.code &&
			native.requestURI === observed.requestURI && native.objectRef?.name === observed.objectRef.name &&
			native.objectRef?.namespace === observed.objectRef.namespace && native.objectRef?.uid === observed.objectRef.uid &&
			native.objectRef?.resourceVersion === observed.objectRef.resourceVersion &&
			!native.impersonatedUser && authorization && native.user.username === authorization.actor &&
			authorization.auditId === native.auditID && authorization.namespaceUid === records.targetNamespace.metadata.uid &&
			authorization.resourceName === native.objectRef.name && authorization.verb === native.verb &&
			native.authorization?.decision === "allow" && native.authorization.reason === authorization.reason &&
			!!authorization.reason && baselineDigest(JSON.parse(records.planFile)) === authorization.planSha256 &&
			Date.parse(authorization.approvedAt) < Date.parse(native.requestReceivedTimestamp) &&
			Date.parse(native.stageTimestamp) <= Date.parse(authorization.expiresAt) &&
			!new URL(native.requestURI, inClusterKubernetesServer).searchParams.has("dryRun") &&
			(observed.verb === "delete" ? !!observed.requestObject?.preconditions &&
				isDeepStrictEqual(native.stagingHistory?.preconditions, observed.requestObject.preconditions) :
				typeof nativePayload === "string" && native.stagingHistory?.releaseSha256 === createHash("sha256").update(nativePayload).digest("hex") &&
				native.objectResponse?.uid === observed.responseObject?.metadata.uid &&
				native.objectResponse?.resourceVersion === observed.responseObject?.metadata.resourceVersion),
			`staging history ${staging} approval, source continuity and adoption exclusion unproven`);
		if (native.objectRef.name === snapshot.helm.name)
			assert(records.sourceBefore?.metadata.uid === snapshot.helm.uid &&
				records.sourceBefore.metadata.resourceVersion === snapshot.helm.version,
				"staging history authoritative r176 is not the anchored Helm record");
		verifyStagingHistoryChange(records, snapshot.historyNamespaceUid);
		staged.set(event.auditID, records);
	}
	assert(!stagingRecords || staged.size === stagingRecords.length, "unattributed staging history evidence");
	if (staged.size) {
		const records = [...staged.values()];
		const plan = JSON.parse(records[0]!.planFile);
		const expected = plan.actions.filter((action: { action: string }) => action.action !== "keep")
			.map((action: { revision: number }) => action.revision).sort((a: number, b: number) => a - b);
		assert(records.every(record => record.planFile === records[0]!.planFile) &&
			isDeepStrictEqual(records.map(record => record.revision).sort((a, b) => a - b), expected),
			"staging history operation set does not match the approved plan");
		assert(!relevant.some(event => unsettledOrAfterAnchor(event) && plan.objects.some((object: Parameters<typeof stagingWorkloadMutation>[1]) =>
			stagingWorkloadMutation(event, object))), "staging workload ownership continuity is unproven");
	}
	assert(!relevant.some(event => event.verb === "deletecollection" &&
		new URL(event.requestURI, inClusterKubernetesServer).pathname === `/api/v1/namespaces/${snapshot.historyNamespace}/secrets` &&
		Date.parse(event.requestReceivedTimestamp) >= Date.parse(successfulRunStart)), "Helm history collections may have been removed");
	for (const [name, uid] of [["kube-system", snapshot.clusterUid], ["agent-infra", snapshot.namespaceUid],
		[snapshot.historyNamespace, snapshot.historyNamespaceUid]]) {
		assert(events.some(event => sameObject(event, undefined, name, "namespaces") && event.verb === "get" &&
			completed(event, 200) && event.objectRef?.uid === uid && anchor(event) &&
			(name !== "agent-infra" || event.installationId === snapshot.installationId) &&
			between(event, successfulRunStart, successfulRunEnd)), "original production namespace UID unbound");
		const changes = relevant.filter(event => requestMayAffectObject(event, terminals.get(event.auditID), undefined, name, "namespaces"));
		assert(changes.every(event => event.objectRef?.uid === uid && !["create", "delete", "deletecollection"].includes(event.verb) &&
			sameObject(event, undefined, name, "namespaces") &&
			(name !== "agent-infra" || event.installationId === snapshot.installationId)),
			"production namespace identity changed");
	}
	const migrationWriters = new Set(["jobs", "cronjobs"]);
	const ingressWriters = new Set([...migrationWriters, "deployments", "statefulsets", "configmaps", "pods"]);
	assert(!relevant.some(event => (anchor(event) || authenticatedRun(event, historicalProductionBaseline.run)) && !hasTerminal(event)),
		"successful anchor contains an unresolved request");
	assert(!relevant.some(event => touchesWriter(event, ingressWriters) &&
		Date.parse(event.requestReceivedTimestamp) >= Date.parse(successfulRunStart) &&
		!hasTerminal(event)), "historical writer or derived request has no terminal result");
	// Kubernetes accepting a Job is independent of the Job and database terminal outcomes.
	assert(!relevant.some(event => touchesWriter(event, migrationWriters) && event.verb === "create" &&
		Date.parse(event.stageTimestamp) > Date.parse(successfulRunEnd) && completed(event) &&
		event.responseStatus!.code >= 200 && event.responseStatus!.code < 300),
		"historical Job creation lacks independent attribution and database outcome");
	const oldResultReads = historicalBaselineApplies.flatMap(([run, from, to]) => {
		const logged = sources.get(run);
		const { origin, save } = namedRunAudit(events, run, from, to, logged);
		const planWindow = planWindows?.get(run);
		const planLogs = new Set(relevant.filter(event => {
			const terminal = terminals.get(event.auditID);
			return planWindow && origin(event) && terminal && terminal.verb === "patch" &&
				(completed(terminal, 200) || completed(terminal, 201)) &&
				withinHistoricalStep(terminal, ...planWindow) &&
				["agent-infra-deploy-logs", "agent-infra-deployer"].some(namespace =>
					sameObject(terminal, namespace, `deploy-log-${run}-1-plan`)) &&
				isDeepStrictEqual(new URL(terminal.requestURI, inClusterKubernetesServer).searchParams.getAll("fieldManager"), ["deploy-executor"]);
		}).map(event => event.auditID));
		assert(planLogs.size <= 1, "original Plan has additional log writes");
		assert(!relevant.some(event => authenticatedRun(event, run) && !origin(event)),
			"an original run has an unexplained downstream writer");
		assert(!relevant.some(event => origin(event) && !between(event, from, to) && !planLogs.has(event.auditID)),
			"historical Apply has a late or unclosed request");
		assert(!relevant.some(event => productionActor(event) && between(event, from, to) && !origin(event)),
			"historical production request lacks origin");
		const originalRequests = relevant.filter(event => between(event, from, to) && origin(event));
		assert(originalRequests.every(hasTerminal), "historical production request has no terminal result");
		const applies = originalRequests.filter(event => completed(event));
		const gates = gateBounds.get(run);
		assert(logged?.results && gates, "unknown original result-write boundary");
		assert(gates.finalFinished <= (receiverTime(save.requestReceivedTimestamp)?.start ?? -1n),
			"protected original Apply log object unbound");

		// Reuse never writes the measurement ledger. A failed publication PATCH
		// exits before another gate or deploy. A successful PATCH needs another
		// outer gate, and its adopted result would require independent proof.
		const resultMutations = applies.filter(resultObject);
		if (run === 49489674128 && logged.results === "failed-gate" && resultMutations.some(event => event.verb === "patch"))
			throw new Error("historical preflight result mutation remains ambiguous before the first failed history gate");
		assert(resultMutations.length === 0, "historical preflight result mutation contradicts the terminal command");
		assert(applies.every(event => event.auditID === save.auditID),
			"historical Apply reached an unclosed operation");
		// With the anchored version held from preparation through comparison,
		// a changed payload could not have committed unnoticed: the merge
		// PATCH checks that version and must write different bytes. A failed
		// PATCH exits before either reported terminal command. For the first
		// Apply the remaining path is the history verifier, whose create
		// call is after the extra gate that failed.
		return [save, ...[...planLogs].map(id => terminals.get(id)!),
			...historicalResultReads(events, origin, run, from, to, snapshot, gates, planWindow, terminals.get([...planLogs][0] ?? ""))];
	});
	const afterAnchor = (event: AuditEvent) => Date.parse(event.requestReceivedTimestamp) > Date.parse(successfulRunEnd);
	const ownDiagnostics = (event: AuditEvent) => ["agent-infra-deploy-logs", "agent-infra-deployer"].some(namespace => {
		const name = event.objectRef?.name;
		const [, run, attempt] = /^deploy-log-([1-9][0-9]*)-([1-9][0-9]*)-(?:apply|plan)$/u.exec(name ?? "") ?? [];
		return !!name && !!run && !!attempt &&
			event.verb === "patch" && isDeepStrictEqual(new URL(event.requestURI, inClusterKubernetesServer).searchParams.getAll("fieldManager"), ["deploy-executor"]) &&
			sameObject(event, namespace, name) && (oldResultReads.some(original => original.auditID === event.auditID) ||
				isDeepStrictEqual(event.user.extra?.["agent-infra.agora.io/github-run-id"], [run]) &&
				isDeepStrictEqual(event.user.extra?.["agent-infra.agora.io/github-run-attempt"], [attempt]));
	});
	assert(!relevant.some(event => unsettledOrAfterAnchor(event) && affectsProtectedDeploymentLog(event) &&
		(!productionActor(event) || !ownDiagnostics(terminals.get(event.auditID) ?? event))),
		"protected log changed outside its original write");
	assert(relevant.every(event => !afterAnchor(event) || !productionActor(event) ||
		event.auditID === consumed || ownDiagnostics(event)), "unexplained production-side mutation after the anchor");
	assert(!relevant.some(event => requestMayAffectObject(event, terminals.get(event.auditID), "agent-infra-deployer", "production-secret-baseline") &&
		unsettledOrAfterAnchor(event) && (event.auditID !== consumed || !hasTerminal(event))),
		"protected result or secret baseline has an additional write");
	const anchorResults = relevant.filter(event => resultObject(event) &&
		event.verb === "patch" && completed(event, 200) &&
		anchor(event) && withinHistoricalStep(event, successfulRunStart, successfulRunEnd));
	const matchingResults = anchorResults.filter(event => {
		const result = measurement ? event.measurementLedger : event.resultPublication;
		const archive = measurement ? event.measurementLedger?.adopted : event.resultPublication;
		return observedResultVersion(event, snapshot.results) && result?.content === snapshot.results.content &&
			archive?.source === snapshot.adoption.sourceSha && archive.firstArchive === snapshot.resultArchive &&
			result.previousVersion !== snapshot.results.version;
	});
	const [observedResult] = matchingResults;
	assert(matchingResults.length === 1 && observedResult && hasTerminal(observedResult) &&
		earlierRequest(observedResult, anchorLog) && successful.every(event =>
			earlierRequest(observedResult, event) && earlierRequest(event, anchorLog)),
		"current result store does not match the last confirmed terminal write");
	const resultRequests = [...new Set(relevant.filter(event =>
		requestMayAffectObject(event, terminals.get(event.auditID), resultNamespace, resultName))
		.map(event => event.auditID))];
	const earlierResults = resultRequests.filter(id => id !== observedResult.auditID).map(id => {
		const terminal = terminals.get(id);
		assert(terminal && earlierRequest(terminal, observedResult) && !observedResultVersion(terminal, snapshot.results) &&
			(!completed(terminal, 200) || !terminal.resultPublication || terminal.resultPublication.previousVersion !==
				(observedResult.resultPublication?.previousVersion ?? observedResult.measurementLedger?.previousVersion)),
			"protected result or secret baseline has an additional write");
		return terminal;
	});
	const originalWrites = earlierResults.filter(event => anchor(event) ||
		overlapsHistoricalStep(event, successfulRunStart, successfulRunEnd));
	let measuredReads: AuditEvent[] = [];
	if (measurement) {
		assert(originalWrites.every(event => anchor(event) && withinHistoricalStep(event, successfulRunStart, successfulRunEnd)),
			"historical measured result write has no original execution");
		measuredReads = confirmMeasuredPublication(events, originalWrites, observedResult, snapshot,
			successfulRunStart, successfulRunEnd, measurement, successful,
			sources.get(historicalProductionBaseline.run)?.successfulCommands?.includes("retained capacity preflight") === true);
	} else {
		assert(originalWrites.length === 0, "original result writes do not establish one publication from reused or imported evidence");
	}
	assert(!snapshot.baseline.marker, "a production baseline confirmation already exists");
	const terminalFacts = (events: AuditEvent[]) => events.map(event => [event.auditID, event.responseStatus!.code,
		event.requestURI, event.verb, event.objectRef?.uid, event.objectRef?.resourceVersion,
		event.requestReceivedTimestamp, event.stageTimestamp, event.user, event.impersonatedUser, event.objectResponse, event.resultPublication, event.measurementLedger, event.resultBytes, event.resultData])
		.sort(([left], [right]) => String(left).localeCompare(String(right)));
	return baselineDigest({ snapshot, audits: [terminalFacts(successful), terminalFacts([anchorLog, ...earlierResults, observedResult, ...measuredReads, ...oldResultReads])],
		logs: [...sources.entries()], staging: [...staged.entries()] });
}

function nativeClaim(env: NodeJS.ProcessEnv, original: BaselineObject, marker: string, manager: string) {
	const data = JSON.stringify([
		{ op: "test", path: "/metadata/uid", value: original.uid },
		{ op: "test", path: "/metadata/resourceVersion", value: original.version },
		original.hasAnnotations
			? { op: "add", path: "/metadata/annotations/agent-infra.agora.io~1baseline-confirmation-5758", value: marker }
			: { op: "add", path: "/metadata/annotations", value: { [annotation]: marker } },
	]);
	return requestBaselineObject(env, { data, manager });
}

function requestBaselineObject(env: NodeJS.ProcessEnv, write?: { data: string; manager: string }) {
	return (async () => {
		const token = await kubernetesOidcToken(env.KUBERNETES_OIDC_AUDIENCE ?? "", env);
		const url = new URL(baselinePath, inClusterKubernetesServer);
		if (write) url.searchParams.set("fieldManager", write.manager);
		return await new Promise<{ object: BaselineObject; auditId: string }>((resolve, reject) => {
			const connection = request(url, {
				ca: readFileSync(env.KUBERNETES_CA_FILE || kubernetesRunnerCaFile), method: write ? "PATCH" : "GET",
				signal: AbortSignal.timeout(30_000),
				headers: { authorization: `Bearer ${token}`,
					...(write && { "content-type": "application/json-patch+json", "content-length": Buffer.byteLength(write.data) }),
					...(env.PRODUCTION_DEPLOY_IDENTITY === "service-account" && {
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
			connection.end(write?.data);
		});
	})();
}

export async function confirmBaselineAuditRead(env: NodeJS.ProcessEnv,
	read: () => BaselineAudit): Promise<BaselineAudit> {
	const observed = await requestBaselineObject(env);
	const audit = read();
	const matching = audit.events.filter(event => event.auditID === observed.auditId && event.verb === "get" &&
		sameObject(event, "agent-infra-deployer", "production-secret-baseline") && matchesProductionIdentity(event, requestIdentity(env)) &&
		completed(event, 200) && event.objectRef?.uid === observed.object.uid &&
		event.objectRef?.resourceVersion === observed.object.version);
	assert(matching.length === 1, "ACK audit has not reached the authoritative baseline read");
	return audit;
}

export function readBaselineConsumption(events: AuditEvent[], original: BaselineObject, marker: string, managerHash: string,
	live?: BaselineObject, window?: ClaimWindow) {
	const manager = (event: AuditEvent) => {
		const values = new URL(event.requestURI, inClusterKubernetesServer).searchParams.getAll("fieldManager");
		return values.length === 1 ? values[0] : undefined;
	};
	const possible = events.filter(event => mayAffectObject(event, "agent-infra-deployer", "production-secret-baseline") &&
		isMutation(event));
	const terminals = auditTerminals(events, possible);
	const mutations = possible.filter(event => requestMayAffectObject(event, terminals.get(event.auditID),
		"agent-infra-deployer", "production-secret-baseline"));
	const affected = new Set(mutations.map(event => event.auditID));
	const claimIds = new Set(mutations.filter(event => event.verb === "patch" && productionActor(event) &&
		manager(event)?.startsWith("production-baseline-5758-") && baselineDigest(manager(event)) === managerHash)
		.map(event => event.auditID));
	const claim = claimIds.size === 1 ? terminals.get([...claimIds][0]!) : undefined;
	if (!claim || !sameObject(claim, "agent-infra-deployer", "production-secret-baseline") ||
		!matchesProductionIdentity(claim, window?.identity) ||
		!matchesOptionalClaim(claim, "run-id", window?.run) || !matchesOptionalClaim(claim, "run-attempt", window?.attempt) ||
		claim.objectRef?.uid !== original.uid) return { state: "unknown" as const, marker };
	if (window && !(Date.parse(window.start) <= Date.parse(claim.requestReceivedTimestamp) &&
		Date.parse(claim.requestReceivedTimestamp) <= Date.parse(window.end))) return { state: "unknown" as const, marker };
	const version = claim.objectRef?.resourceVersion ?? "";
	if (completed(claim, 200) && /^[1-9][0-9]*$/u.test(version) && version !== original.version &&
		!(live?.uid === original.uid && (live.version === original.version ||
			live.version === version && (live.marker !== marker || live.content !== original.content))))
		return { state: "consumed" as const, marker, auditId: claim.auditID };
	if ([409, 422].includes(claim.responseStatus!.code) && isDeepStrictEqual(live, original) &&
		[...affected].every(id => {
			const terminal = terminals.get(id);
			if (!terminal) return false;
			const code = terminal.responseStatus!.code;
			if ([403, 404, 409, 422].includes(code)) return true;
			if (code < 200 || code >= 300 || code === 202) return false;
			const finishedBefore = Date.parse(terminal.stageTimestamp) < Date.parse(claim.requestReceivedTimestamp);
			return finishedBefore && (
				(terminal.objectRef?.uid === original.uid && terminal.objectRef?.resourceVersion === original.version) ||
				(window?.frozenAt !== undefined && Date.parse(terminal.stageTimestamp) < Date.parse(window.frozenAt)));
		}))
		return { state: "rejected" as const, marker, auditId: claim.auditID };
	return { state: "unknown" as const, marker };
}

export async function reserveBaselineConfirmation(input: {
	env: NodeJS.ProcessEnv;
	job: number;
	snapshot: BaselineSnapshot;
	marker: string;
	recordRequest: (request: string) => void;
	recordConsumption?: (result: { state: "consumed"; marker: string; auditId: string }) => void;
	readObject: () => BaselineObject;
	readAudit: () => AuditEvent[] | Promise<AuditEvent[]>;
	window?: () => ClaimWindow;
}) {
	assert(!input.snapshot.baseline.marker && isDeepStrictEqual(input.readObject(), input.snapshot.baseline), "baseline consumption drift");
	const manager = `production-baseline-5758-${randomBytes(24).toString("hex")}`;
	const managerHash = baselineDigest(manager);
	// A native Actions job keeps one runner temporary directory for its lifetime.
	// Reserve locally before sending; network uncertainty cannot release it.
	const temp = input.env.RUNNER_TEMP;
	assert(temp && isAbsolute(temp) && Number.isSafeInteger(input.job) && input.job > 0,
		"native production job request directory unavailable");
	writeFileSync(join(temp, `production-baseline-5758-${input.job}.request`), managerHash, {
		flag: "wx", mode: 0o600, flush: true,
	});
	input.recordRequest(managerHash);
	// There is exactly one submission. A lost response can be investigated using
	// the native request reference, but no other execution can enter Apply.
	const claimed = await nativeClaim(input.env, input.snapshot.baseline, input.marker, manager);
	assert(claimed.object.marker === input.marker && claimed.object.uid === input.snapshot.baseline.uid &&
		claimed.object.version !== input.snapshot.baseline.version && claimed.object.content === input.snapshot.baseline.content,
		"the native baseline consumption response was unbound");
	const audits = await input.readAudit();
	const result = readBaselineConsumption(audits, input.snapshot.baseline, input.marker, managerHash, claimed.object, input.window?.());
	assert(result.state === "consumed" && result.auditId === claimed.auditId &&
		audits.some(event => event.auditID === claimed.auditId && completed(event, 200) &&
			event.objectRef?.resourceVersion === claimed.object.version),
		"baseline consumption audit unavailable");
	input.recordConsumption?.(result);
	assert(isDeepStrictEqual(claimed.object, input.readObject()), "the consumed baseline changed during its readback");
	return { result, object: claimed.object, managerHash };
}

export async function runProtectedBaselineConfirmation(input: {
	phase: "plan" | "apply";
	receipt: Receipt;
	plan?: Receipt;
	candidateImages: Record<string, string>;
	candidatePublication: string;
	env: NodeJS.ProcessEnv;
	target: AuditTarget & { verifyRun: string; sourceSha: string };
	api: (path: string, flags?: string[]) => any;
	reader: Pick<ReturnType<typeof previewArtifactReader>, "readVerified">;
	readSnapshot: () => Promise<BaselineSnapshot>;
	readAudit: () => BaselineAudit | Promise<BaselineAudit>;
	readLogs: () => Map<number, HistoricalLog>;
	readRedemptions: () => unknown;
	readObject: () => BaselineObject;
	confirmMain: () => void;
	log: (message: string) => void;
}) {
	const { api, reader, target, receipt, plan, env } = input;
	const runId = receipt.run?.id;
	if (!runId || receipt.run?.attempt !== "1") throw new Error("baseline confirmation requires the designated first attempt");
	assert(target.sourceSha === receipt.sourceSha, "baseline confirmation differs from the assigned Daily source");
	const { runs, maintenance } = historicalActionsLists(api);
	const history = readBaselineHistory(runs, maintenance, api, reader, runId);
	assert(history.latestPlan && history.readbackWindows, "the original failed Plan is unavailable");
	const self = runs.find(run => String(run.id) === runId);
	if (!self || self.head_sha !== receipt.executor?.sha || self.status !== "in_progress")
		throw new Error("the original designated Plan is unavailable");
	const verifyRuns = runs.filter(run => run.display_title === "workflow_dispatch | deploy-production | verify");
	const first = readHistoricalBaselineVerify(verifyRuns, target.verifyRun, api, reader, historicalBaselineWindow.endedAt, self.run_started_at);
	const planJob = historicalBaselinePlanJob(api, self, input.phase);
	const snapshot = await input.readSnapshot();
	if (!isDeepStrictEqual(first.snapshot, snapshot)) throw new Error("the first independent Verify did not observe the current baseline");
	const verifyHistory = async (events: AuditEvent[], logs: Map<number, HistoricalLog>, consumed?: string) => {
		const acceptance = observeAcceptanceAudit(history.acceptanceHistory, events);
		const records = input.readRedemptions();
		const supplemental = records as { acceptance?: unknown; staging?: Parameters<typeof proveHistoricalBaseline>[7] } | undefined;
		if (!supplemental?.acceptance) {
			for (const { attempt, saves, lists } of acceptance)
				input.log(`Historical acceptance ${attempt.run}/1: ACK save records ${saves.length}, retention list records ${lists.length}; business request and downstream originals unavailable`);
		}
		assert(isDeepStrictEqual(logs.get(historicalProductionBaseline.run)?.successfulCommands, history.anchorCommands),
			"original successful Apply receipt and protected commands disagree");
		const windows = history.readbackWindows!.map(window => {
			assert(logs.get(window.run)?.results === window.results,
				"the protected Apply log and original receipt disagree on the terminal command");
			return { ...window, requiresRedeemRejection: window.results === "failed-deploy" };
		});
		const readbacks = await confirmHistoricalOrdinaryReadbacks(records, windows, snapshot, first.startedAt);
		const acceptanceEffects = confirmAcceptanceEffects(acceptance, supplemental?.acceptance, snapshot, first.startedAt);
		const planWindows = new Map(history.readbackWindows!.map(window => [window.run, window.planWindow]));
		const baseline = proveHistoricalBaseline(events, snapshot, logs, readbacks.bounds, planWindows,
			consumed, history.anchorMeasurement, supplemental?.staging);
		return {
			confirmation: baselineDigest({ baseline, acceptanceEffects }),
			ordinaryReadbacks: baselineDigest(readbacks.originals),
		};
	};
	const audit = await input.readAudit();
	assert(audit.cluster === target.cluster, "ACK audit did not come from the assigned cluster");
	const auditSource = { cluster: audit.cluster, project: audit.project };
	const originalLogs = input.readLogs();
	const original = await verifyHistory(audit.events, originalLogs);
	const expected: BaselinePlan = { ...original, verifyRun: target.verifyRun, cluster: target.cluster, region: target.region,
		sourceSha: target.sourceSha, correctedFailure: history.latestPlanFailure, failedPlan: history.latestPlan, snapshot, auditSource,
		identity: requestIdentity(env),
		candidateImages: input.candidateImages, candidatePublication: input.candidatePublication,
		firstVerify: { artifact: first.artifact, job: first.job }, planJob };
	if (input.phase === "plan") {
		receipt.baselinePlan = expected;
		return;
	}
	if (!plan?.baselinePlan || !isDeepStrictEqual(plan.baselinePlan, expected) ||
		plan.sourceSha !== receipt.sourceSha || plan.version !== receipt.version || !isDeepStrictEqual(plan.publication, receipt.publication) ||
		!isDeepStrictEqual(plan.executor, receipt.executor) || !plan.approval?.required ||
		!plan.approval.reasons.includes(baselineApproval) || env.APPROVAL_RESULT !== "success")
		throw new Error("the baseline confirmation is not covered by the frozen Plan and approval");
	const jobs = historicalBaselineApplyJobs(api, runId);
	assert(jobs.plan.id === planJob, "native Plan job changed before Apply");
	const candidate = readHistoricalBaselineCandidate(jobs.run, target.sourceSha, expected.candidateImages, reader);
	const second = readHistoricalPostPlanVerify(verifyRuns, api, reader, jobs.plan.completed_at, jobs.applyStep.started_at);
	if (!isDeepStrictEqual(second.snapshot, snapshot) || second.run === first.run) throw new Error("production baseline changed between checks");
	const current = await input.readSnapshot();
	if (!isDeepStrictEqual(current, snapshot)) throw new Error("production baseline changed after verifying the new Plan");
	input.confirmMain();
	const planArtifactDigest = `sha256:${env.PLANNED_ARTIFACT_DIGEST?.replace(/^sha256:/u, "") ?? ""}`;
	assert(/^sha256:[a-f0-9]{64}$/u.test(planArtifactDigest) && /^[1-9][0-9]*$/u.test(env.PLANNED_ARTIFACT_ID ?? ""),
		"native production Plan artifact binding unavailable");
	const planArtifact = { id: Number(env.PLANNED_ARTIFACT_ID), digest: planArtifactDigest };
	const confirmPlan = (run: typeof jobs.run) => assert(isDeepStrictEqual(plan, readHistoricalBaselinePlan(run, reader, planArtifact)),
		"native production Plan changed after it was loaded");
	const readOriginalAudit = async () => {
		const observation = await input.readAudit();
		assert(observation.cluster === auditSource.cluster && observation.project === auditSource.project,
			"ACK audit source changed at consumption");
		return observation.events;
	};
	const confirmFrozenActions = () => {
		const latest = historicalActionsLists(api);
		assert(isDeepStrictEqual(readBaselineHistory(latest.runs, latest.maintenance, api, reader, runId), history),
			"the frozen original Actions history changed");
		const currentJobs = historicalBaselineApplyJobs(api, runId);
		confirmPlan(currentJobs.run);
		assert(isDeepStrictEqual(candidate, readHistoricalBaselineCandidate(currentJobs.run, target.sourceSha, expected.candidateImages, reader)),
			"native candidate artifact changed after initial confirmation");
		const jobBinding = ({ run, plan, candidate, approve, apply, applyStep, approval }: typeof jobs) =>
			[run.id, run.head_sha, run.run_started_at, approval, applyStep.started_at,
				...[plan, candidate, approve, apply].map(job => [job.id, job.started_at, job.completed_at])];
		assert(isDeepStrictEqual(jobBinding(jobs), jobBinding(currentJobs)),
			"native Plan, Apply or production approval changed after initial confirmation");
		const latestVerify = latest.runs.filter(run => run.display_title === "workflow_dispatch | deploy-production | verify");
		const reconfirmedFirst = readHistoricalBaselineVerify(latestVerify, target.verifyRun, api, reader,
			historicalBaselineWindow.endedAt, self.run_started_at);
		const reconfirmed = readHistoricalPostPlanVerify(latestVerify, api, reader,
			currentJobs.plan.completed_at, currentJobs.applyStep.started_at);
		if (!isDeepStrictEqual(first, reconfirmedFirst) || !isDeepStrictEqual(second, reconfirmed))
			throw new Error("the independent Verify changed after initial confirmation");
	};
	confirmFrozenActions();
	const preclaimAudit = await readOriginalAudit();
	const preclaimLogs = input.readLogs();
	assert(isDeepStrictEqual(await verifyHistory(preclaimAudit, preclaimLogs), original),
		"the original audit evidence changed before consumption");
	const claimWindow = () => ({ start: jobs.applyStep.started_at, end: new Date().toISOString(),
		run: runId, attempt: receipt.run!.attempt, identity: expected.identity });
	const marker = historicalBaselineClaimMarker(expected, planArtifact,
		jobs.apply.id, jobs.approval, candidate, { job: first.job, artifact: first.artifact }, { job: second.job, artifact: second.artifact });
	const consumed = await reserveBaselineConfirmation({
		env, job: jobs.apply.id, snapshot, marker,
		recordRequest: request => {
			receipt.baselineClaimRequest = request;
			input.log(`Baseline confirmation request ${request}, frozen version ${snapshot.baseline.version}, marker ${marker}, Plan ${env.PLANNED_ARTIFACT_ID} ${planArtifactDigest}`);
		},
		recordConsumption: result => { receipt.baselineConsumption = result; },
		readObject: input.readObject,
		readAudit: readOriginalAudit,
		window: claimWindow,
	});
	const final = await input.readSnapshot();
	const { baseline: _before, ...before } = snapshot;
	const { baseline: _after, ...after } = final;
	if (!isDeepStrictEqual(before, after) || !isDeepStrictEqual(final.baseline, consumed.object))
		throw new Error("production baseline drifted after consumption");
	input.confirmMain();
	const afterAudit = await readOriginalAudit();
	const confirmedClaim = readBaselineConsumption(afterAudit, snapshot.baseline, marker, consumed.managerHash,
		final.baseline, claimWindow());
	assert(isDeepStrictEqual(confirmedClaim, consumed.result) && afterAudit.some(event =>
		event.auditID === consumed.result.auditId && completed(event, 200) && event.objectRef?.resourceVersion === consumed.object.version),
		"baseline consumption audit unavailable at final observation");
	const laterLogs = input.readLogs();
	const afterConsume = await verifyHistory(afterAudit, laterLogs, consumed.result.auditId);
	if (!isDeepStrictEqual(afterConsume, original))
		throw new Error("the original audit evidence changed after consumption");
	confirmFrozenActions();
	if (!isDeepStrictEqual(input.readObject(), consumed.object)) throw new Error("the consumed object changed before Apply");
	return consumed.object;
}
