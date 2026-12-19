import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { receiverTime } from "./historical-ordinary-readback-records.ts";
import { auditResponseComplete, helmFactsMatch, stagingWorkloadAuditCovered, type AuditEvent, type HelmAuditRecord } from "./production-baseline-audit.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const namespace = "agent-infra-helm-history";
const authority = "agent-infra";
const releaseName = "sh.helm.release.v1.agent-infra.v";
const uidPattern = /^[0-9a-f-]{36}$/u;
type StagingWorkload = { resource: string; namespace?: string; name: string; activeManifest?: boolean };

export const stagingRefreshApproval = {
	plan: "1cf8ca0418ee4886b4edfdb1dde78d7a778acb6eb5fcf7ee4582aa3c2259d209",
	file: "196fe36caa2f79a0f52b35d14bf158ca6c898971f99817a99a5a3fe756a9c901",
	targetUid: "eabc3ffd-8bef-4848-915b-1b078c92eeae",
	// GitHub timestamps of the no-write plan check and the two completion reports.
	beforeWrites: "2026-12-15T04:32:43Z",
	retiredBy: "2026-12-15T04:43:20Z",
	refreshedBy: "2026-12-15T05:09:58Z",
};

type Stamp = { uid: string; resourceVersion: string; payloadSha256: string; labelsSha256: string; status: string };
type Action = { revision: number; status: string; action: "retire" | "keep" | "replace" | "create";
	previous?: Stamp; desired?: { sourceUid: string; sourceResourceVersion: string; sourcePayloadSha256: string; payloadSha256: string } };
type Readbacks = { revision: number; sourceBefore?: string; sourceAfter?: string; targetBefore?: string; targetAfter?: string };
type HistoryState = { since?: AuditEvent; record?: HelmAuditRecord };
type NativeWorkload = StagingWorkload & { readAt: string; absent?: boolean; metadata?: { uid: string; resourceVersion: string;
	deletionTimestamp?: string; labels: Record<string, string>; annotations: Record<string, string> } };
export type StagingHistoryRecords = {
	planFile: string;
	namespaces: { source: [string, string]; target: [string, string] };
	inventories: { source: [string, string]; target: [string, string] };
	readbacks: Readbacks[];
	workloadsBefore: NativeWorkload[];
	workloadsAfter: NativeWorkload[];
	authoritativeNamespace: { deploy: string; rollback: string };
};

const collection = `/api/v1/namespaces/${namespace}/secrets`;
const route = (event: AuditEvent) => new URL(event.requestURI, "https://kubernetes.default.svc");
const historyReadRoute = /^\/api\/v1\/namespaces\/(agent-infra|agent-infra-helm-history)\/secrets(?:\/(sh\.helm\.release\.v1\.agent-infra\.v(?:16[1-9]|17[0-6])))?$/u;

function earlier(left: AuditEvent, right: AuditEvent) {
	const ending = receiverTime(left.stageTimestamp);
	const starting = receiverTime(right.requestReceivedTimestamp);
	return !!ending && !!starting && ending.end <= starting.start;
}

function completesInventory(path: URL) {
	return [...path.searchParams.keys()].every(key => key === "limit") && path.searchParams.getAll("limit").length <= 1 &&
		(!path.searchParams.has("limit") || /^[1-9][0-9]*$/u.test(path.searchParams.get("limit")!));
}

const versionKey = ({ namespace, name, uid, resourceVersion }: Pick<HelmAuditRecord, "namespace" | "name" | "uid" | "resourceVersion">) =>
	JSON.stringify([namespace, name, uid, resourceVersion]);

function checkHelmObservations(events: AuditEvent[], states: Map<string, HistoryState[]>, from: string) {
	const anchor = receiverTime(from);
	assert(anchor, "staging history native observation unavailable");
	const versions = new Map([...states.values()].flatMap(timeline => timeline.flatMap(({ record }) =>
		record ? [[versionKey(record), record] as const] : [])));
	const groups = new Map<string, AuditEvent[]>();
	const relevant = new Set<string>();
	for (const event of events) {
		const group = groups.get(event.auditID) ?? [];
		group.push(event);
		groups.set(event.auditID, group);
		if ((event.verb === "get" || event.verb === "list") && historyReadRoute.test(decodeURIComponent(route(event).pathname)))
			relevant.add(event.auditID);
	}
	for (const id of relevant) {
		const group = groups.get(id)!;
		if (!group.some(event => event.stage === "ResponseComplete")) continue;
		const started = receiverTime(group[0]?.requestReceivedTimestamp);
		if (started && started.end <= anchor.start) continue;
		const event = auditResponseComplete(group);
		assert(event && started, "staging history native observation unavailable");
		const path = route(event);
		const [, ns, name] = historyReadRoute.exec(decodeURIComponent(path.pathname))!;
		const current = ["resourceVersion", "resourceVersionMatch", "continue"].every(key =>
			path.searchParams.getAll(key).every(value => value === ""));
		const couldSee = (object: string, matches: (record: HelmAuditRecord | undefined) => boolean) => {
			const timeline = states.get(`${ns}/${object}`);
			return !timeline || timeline.some(({ since, record }, index) => {
				const next = timeline[index + 1]?.since;
				return (!since || !earlier(event, since)) && (!next || !earlier(next, event)) && matches(record);
			});
		};
		const response = event.stagingHistory?.response;
		const facts = event.stagingHistory?.responseFacts;
		for (const item of [...(event.helmListFacts ?? []), ...(facts ? [facts] : [])]) {
			const version = versions.get(versionKey(item));
			assert(item.namespace === ns && (!name || item.name === name) && (!version || helmFactsMatch(item, version)),
				"staging history native readback contradicts the same object version");
		}
		const version = response && versions.get(versionKey(response));
		assert(!version || isDeepStrictEqual(version, response), "staging history native readback contradicts the same object version");
		if (!current) continue;
		if (name && event.verb === "get") {
			const code = event.responseStatus?.code;
			if (code !== 200 && code !== 404) continue;
			const identity = [event.objectRef, event.objectResponse, response, facts];
			assert(couldSee(name, record => code === 404 ? !record && !response && !facts : !!record &&
				identity.every(entry => !entry || (!entry.name || entry.name === name) && (!entry.namespace || entry.namespace === ns) &&
					(entry.uid === undefined || entry.uid === record.uid) &&
					(entry.resourceVersion === undefined || entry.resourceVersion === record.resourceVersion)) &&
				(!facts || helmFactsMatch(facts, record)) && (!response || isDeepStrictEqual(response, record))),
				"staging history object conflicts with its native readback");
		} else if (event.verb === "list" && event.responseStatus?.code === 200) {
			const inventory = event.helmListInventory;
			const listed = new Map(inventory?.objects.map(([name, uid, rv]) => [name, { uid, rv }]));
			for (const item of event.helmListFacts ?? []) {
				assert(couldSee(item.name, record => !!record && (item.uid === undefined || item.uid === record.uid) &&
					(item.resourceVersion === undefined || item.resourceVersion === record.resourceVersion) && helmFactsMatch(item, record)),
					"staging history object conflicts with its native inventory");
			}
			for (const [object, { uid, rv }] of listed)
				assert(couldSee(object, record => record?.uid === uid && record.resourceVersion === rv),
					"staging history object conflicts with its native inventory");
			if (inventory && completesInventory(path)) {
				for (const key of states.keys()) {
					const [namespace, object] = key.split("/");
					assert(namespace !== ns || !object || listed.has(object) || couldSee(object, record => !record),
						"staging history native inventory conflicts with object presence");
				}
			}
		}
	}
}

function metadata(record: HelmAuditRecord | undefined, name: string, expectedNamespace: string): record is HelmAuditRecord {
	return !!record && record.name === name && record.namespace === expectedNamespace;
}

function objectReference(event: AuditEvent, name: string, expectedNamespace: string) {
	const ref = event.objectRef;
	return ref?.resource === "secrets" && ref.name === name && ref.namespace === expectedNamespace &&
		!ref.apiGroup && (!ref.apiVersion || ref.apiVersion === "v1") && !ref.subresource;
}

function stamp(record: HelmAuditRecord | undefined, name: string, expectedNamespace: string): Stamp {
	assert(metadata(record, name, expectedNamespace) && record.installable && record.releaseSha256 &&
		record.status && record.uid && uidPattern.test(record.uid) && record.resourceVersion,
		"staging history object identity unproven");
	return { uid: record.uid, resourceVersion: record.resourceVersion, payloadSha256: record.releaseSha256,
		labelsSha256: record.labelsSha256, status: record.status };
}

export function proveStagingHistory(events: AuditEvent[], writes: AuditEvent[], records: StagingHistoryRecords,
	source: { namespace: string; uid: string; helm: { uid: string; version: string } },
	workloadMutations: AuditEvent[], from: string, through: string) {
	const approved = stagingRefreshApproval;
	assert(records && typeof records.planFile === "string" && records.namespaces && records.inventories &&
		Array.isArray(records.readbacks) &&
		Array.isArray(records.workloadsBefore) && Array.isArray(records.workloadsAfter) &&
		records.authoritativeNamespace, "staging history native batch and kept records unavailable");
	const plan = JSON.parse(records.planFile) as { target: { release: string; workloadNamespace: string; historyNamespace: string };
		targetUid: string; actions: Action[]; objects: StagingWorkload[] };
	assert(hash(records.planFile) === approved.file && hash(JSON.stringify(plan)) === approved.plan &&
		plan.target?.release === "agent-infra" && plan.target.workloadNamespace === authority &&
		plan.target.historyNamespace === namespace && plan.targetUid === approved.targetUid,
		"staging history approved plan unavailable");
	assert(source.namespace === authority && source.uid !== approved.targetUid &&
		records.authoritativeNamespace.deploy === authority && records.authoritativeNamespace.rollback === authority &&
		Array.isArray(plan.objects) && plan.objects.length > 0 && records.workloadsBefore.length === plan.objects.length &&
		plan.objects.every(entry => {
			const matches = records.workloadsBefore.filter(object => object.resource === entry.resource &&
				(object.namespace || "") === (entry.namespace || "") && object.name === entry.name);
			const facts = matches[0]?.metadata;
			if (matches.length !== 1) return false;
			if (!facts) return matches[0]?.absent === true;
			if (matches[0]?.absent) return false;
			const owner = facts.annotations["meta.helm.sh/release-namespace"];
			const release = facts.annotations["meta.helm.sh/release-name"];
			return uidPattern.test(facts.uid) && !!facts.resourceVersion && !facts.deletionTimestamp &&
				owner !== namespace && (!(entry.activeManifest || release === "agent-infra") ||
					owner === authority && release === "agent-infra" && facts.labels["app.kubernetes.io/managed-by"] === "Helm");
		}) &&
		isDeepStrictEqual(records.workloadsAfter.map(({ readAt, ...state }) => state),
			records.workloadsBefore.map(({ readAt, ...state }) => state)), "staging history adoption exclusion unproven");
	assert(plan.objects.every(object => stagingWorkloadAuditCovered(object.resource, object.namespace)),
		"staging history workload audit coverage unavailable");
	assert(!workloadMutations.some(event => plan.objects.some(object => stagingWorkloadMutation(event, object))),
		"staging workload ownership continuity is unproven");
	assert(Array.isArray(plan.actions) && plan.actions.length === 16 &&
		plan.actions.every((action, index) => action.revision === 161 + index && action.action ===
			(index < 6 ? "retire" : index < 9 ? "keep" : index === 9 ? "replace" : "create")) &&
		records.readbacks.length === plan.actions.length && writes.length === 19,
		"staging history operation set does not match the approved plan");
	const observed = new Set<string>();
	function native(id: string) {
		const terminal = auditResponseComplete(events.filter(event => event.auditID === id));
		const request = receiverTime(terminal?.requestReceivedTimestamp);
		const finish = receiverTime(terminal?.stageTimestamp);
		const anchor = receiverTime(from);
		const verify = receiverTime(through);
		assert(id && !observed.has(id) && terminal && !terminal.impersonatedUser && request && finish && anchor && verify &&
			anchor.start <= request.start && finish.end <= verify.start, "staging history native observation unavailable");
		observed.add(id);
		return terminal;
	}
	function inventory(id: string, ns: string, expected: number[]) {
		const event = native(id);
		const path = route(event);
		const data = event.helmListInventory;
		assert(event.verb === "list" && event.objectRef?.resource === "secrets" &&
			event.objectRef.namespace === ns && !event.objectRef.name &&
			path.pathname === `/api/v1/namespaces/${ns}/secrets` && event.responseStatus?.code === 200 &&
			completesInventory(path) && data &&
			isDeepStrictEqual(data.objects.map(([name]) => name).filter(name => ns === namespace ||
				/^sh\.helm\.release\.v1\.agent-infra\.v[0-9]+$/u.test(name)),
				expected.map(revision => releaseName + revision)),
			"staging history complete Secret inventory unavailable");
		return { event, data };
	}
	const retained = plan.actions.filter(action => action.action !== "retire").map(action => action.revision);
	const prior = plan.actions.filter(action => action.action !== "create").map(action => action.revision);
	const beforeSource = inventory(records.inventories.source[0], authority, retained);
	const afterSource = inventory(records.inventories.source[1], authority, retained);
	const beforeTarget = inventory(records.inventories.target[0], namespace, prior);
	const afterTarget = inventory(records.inventories.target[1], namespace, retained);
	const sourceUids = new Set([beforeSource, afterSource].flatMap(list => list.data.objects.map(([, uid]) => uid)));
	assert([beforeTarget, afterTarget].every(list => list.data.objects.every(([, uid]) => !sourceUids.has(uid))),
		"staging history target identity overlaps the authoritative namespace");
	function read(id: string | undefined, name: string, ns: string, listed: ReturnType<typeof inventory>) {
		const identity = listed.data.objects.find(([key]) => key === name);
		if (!identity) {
			assert(id === undefined, "staging history object conflicts with the complete inventory");
			return { event: listed.event, stamp: undefined };
		}
		assert(id, "staging history independent object readback unproven");
		const event = native(id);
		const path = route(event);
		assert(event.verb === "get" && objectReference(event, name, ns) && !path.search &&
			path.pathname === `/api/v1/namespaces/${ns}/secrets/${name}` &&
			event.responseStatus?.code === 200 && earlier(listed.event, event),
			"staging history independent object readback unproven");
		const observed = stamp(event.stagingHistory?.response, name, ns);
		assert(identity[1] === observed.uid && identity[2] === observed.resourceVersion &&
			(!event.objectRef?.uid || event.objectRef.uid === observed.uid) &&
			(!event.objectRef?.resourceVersion || event.objectRef.resourceVersion === observed.resourceVersion),
			"staging history native object identity conflicts with readback");
		return { event, stamp: observed, record: event.stagingHistory!.response! };
	}
	function namespaceReads(ids: [string, string], name: string, uid: string) {
		assert(ids.length === 2, "staging history namespace identity unproven");
		return ids.map(id => {
			const event = native(id);
			const path = route(event);
			assert(event.verb === "get" && event.responseStatus?.code === 200 && !path.search &&
				path.pathname === `/api/v1/namespaces/${name}` && event.objectRef?.resource === "namespaces" &&
				event.objectRef.name === name && event.objectResponse?.kind === "Namespace" &&
				event.objectResponse.name === name && event.objectResponse.uid === uid &&
				(!event.objectRef.uid || event.objectRef.uid === uid),
				"staging history namespace identity unproven");
			return event;
		});
	}
	const namespaceBounds = [namespaceReads(records.namespaces.source, authority, source.uid),
		namespaceReads(records.namespaces.target, namespace, approved.targetUid)];
	const requests = new Set<string>();
	function write(name: string, verb: string, code: number) {
		const candidates = writes.filter(event => event.verb === verb && objectReference(event, name, namespace));
		const [candidate] = candidates;
		assert(candidates.length === 1 && candidate && !requests.has(candidate.auditID),
			"staging history concrete operation unproven");
		const event = native(candidate.auditID);
		const path = route(event);
		const requested = receiverTime(event.requestReceivedTimestamp);
		const completed = receiverTime(event.stageTimestamp);
		const beforeWrites = receiverTime(approved.beforeWrites);
		const reportedBy = receiverTime(verb === "delete" ? approved.retiredBy : approved.refreshedBy);
		assert(event.responseStatus?.code === code && path.pathname === (verb === "create" ? collection : `${collection}/${name}`) &&
			!path.searchParams.has("dryRun") && event.user.username &&
			event.authorization?.decision === "allow" && requested && completed && beforeWrites && reportedBy &&
			beforeWrites.end <= requested.start && completed.end <= reportedBy.start,
			"staging history mutation authorization unproven");
		requests.add(event.auditID);
		return event;
	}
	const retired: AuditEvent[] = [];
	const refreshed: AuditEvent[] = [];
	const keepBounds: Array<(begin: AuditEvent, end: AuditEvent) => boolean> = [];
	const states = new Map<string, HistoryState[]>();
	for (const action of plan.actions) {
		const name = releaseName + action.revision;
		const matched = records.readbacks.filter(item => item.revision === action.revision);
		const [reads] = matched;
		assert(matched.length === 1 && reads, "staging history independent object readback unproven");
		const sourceExists = action.action !== "retire";
		const before = read(reads.sourceBefore, name, authority, beforeSource);
		const after = read(reads.sourceAfter, name, authority, afterSource);
		const old = read(reads.targetBefore, name, namespace, beforeTarget);
		const current = read(reads.targetAfter, name, namespace, afterTarget);
		const target: HistoryState[] = [{ record: old.record }];
		states.set(`${namespace}/${name}`, target);
		states.set(`${authority}/${name}`, [{ record: before.record }]);
		assert(isDeepStrictEqual(before.stamp, after.stamp) &&
			(sourceExists ? before.stamp?.uid === action.desired?.sourceUid &&
				before.stamp?.resourceVersion === action.desired?.sourceResourceVersion &&
				before.stamp?.payloadSha256 === action.desired?.sourcePayloadSha256 && before.stamp?.status === action.status :
				action.desired === undefined) && (action.action === "create" ? action.previous === undefined :
				isDeepStrictEqual(old.stamp, action.previous)), "staging history authoritative source or prior target continuity unproven");
		if (action.revision === 176)
			assert(before.stamp?.uid === source.helm.uid && before.stamp?.resourceVersion === source.helm.version,
				"staging history authoritative r176 is not the anchored Helm record");
		const surrounds = (begin: AuditEvent, end: AuditEvent) => [before.event, old.event].every(event => earlier(event, begin)) &&
			[after.event, current.event].every(event => earlier(end, event));
		if (action.action === "retire") {
			const deletion = write(name, "delete", 200);
			assert(!deletion.deleteDryRun && (!deletion.objectRef?.uid || deletion.objectRef.uid === old.stamp?.uid) &&
				(!deletion.objectRef?.resourceVersion || deletion.objectRef.resourceVersion === old.stamp?.resourceVersion) &&
				isDeepStrictEqual(deletion.stagingHistory?.preconditions, { uid: old.stamp?.uid, resourceVersion: old.stamp?.resourceVersion }) &&
				surrounds(deletion, deletion), "staging history deleted object identity unproven");
			target.push({ since: deletion });
			retired.push(deletion);
			continue;
		}
		assert(current.stamp?.payloadSha256 === action.desired?.payloadSha256 && current.stamp?.status === action.status &&
			current.stamp?.labelsSha256 === before.stamp?.labelsSha256, "staging history committed payload unproven");
		if (action.action === "keep") {
			assert(isDeepStrictEqual(old.event.stagingHistory?.response, current.event.stagingHistory?.response),
				"staging history kept object changed");
			keepBounds.push(surrounds);
			continue;
		}
		const update = write(name, "update", 200);
		const request = update.stagingHistory?.request;
		const response = update.stagingHistory?.response;
		const readback = current.event.stagingHistory?.response;
		const committed = stamp(response, name, namespace);
		let begin = update;
		let previous = old.stamp;
		if (action.action === "create") {
			const reserve = write(name, "create", 201);
			const reserved = reserve.stagingHistory?.response;
			const reservation = reserve.stagingHistory?.request;
			assert(metadata(reservation, name, namespace) && reservation.empty && !reservation.uid && !reservation.resourceVersion &&
				reservation.reservation === approved.plan && !reservation.refresh && metadata(reserved, name, namespace) &&
				reserved.empty && reserved.reservation === approved.plan && !reserved.refresh &&
				reserved.uid && uidPattern.test(reserved.uid) && reserved.resourceVersion &&
				(!reserve.objectRef?.uid || reserve.objectRef.uid === reserved.uid) &&
				(!reserve.objectRef?.resourceVersion || reserve.objectRef.resourceVersion === reserved.resourceVersion) &&
				earlier(reserve, update), "staging history reservation is not bound to its update");
			begin = reserve;
			target.push({ since: reserve, record: reserved });
			previous = { uid: reserved.uid, resourceVersion: reserved.resourceVersion, payloadSha256: "", labelsSha256: "", status: "" };
		}
		const requested = stamp(request, name, namespace);
		assert(previous && requested.uid === previous.uid && requested.resourceVersion === previous.resourceVersion &&
			request?.refresh === approved.plan && !request.reservation && response?.refresh === approved.plan && !response.reservation &&
			readback?.refresh === approved.plan && !readback.reservation &&
			isDeepStrictEqual(committed, { ...requested, resourceVersion: committed.resourceVersion }) &&
			committed.resourceVersion !== previous.resourceVersion && isDeepStrictEqual(committed, current.stamp) &&
			(!update.objectRef?.uid || update.objectRef.uid === committed.uid) &&
			(!update.objectRef?.resourceVersion || [previous.resourceVersion, committed.resourceVersion].includes(update.objectRef.resourceVersion)) &&
			surrounds(begin, update), "staging history replacement is not bound to the committed object");
		assert(!refreshed.length || earlier(refreshed.at(-1)!, begin), "staging history refresh order unproven");
		target.push({ since: update, record: current.record });
		refreshed.push(begin, ...(begin === update ? [] : [update]));
	}
	assert(requests.size === writes.length && retired.every(event => earlier(event, refreshed[0]!)) &&
		[retired, refreshed].every(batch => new Set(batch.map(event => event.user.username)).size === 1) &&
		[beforeSource, beforeTarget].every(list => retired.every(event => earlier(list.event, event))) &&
		[afterSource, afterTarget].every(list => earlier(refreshed.at(-1)!, list.event)) &&
		keepBounds.every(surrounds => retired.every(event => surrounds(event, refreshed.at(-1)!))) &&
		records.workloadsBefore.every(observation => Date.parse(observation.readAt) >= Date.parse(from) &&
			retired.every(event => Date.parse(observation.readAt) < Date.parse(event.requestReceivedTimestamp))) &&
		records.workloadsAfter.every(observation => Date.parse(observation.readAt) < Date.parse(through) &&
			Date.parse(observation.readAt) > Date.parse(refreshed.at(-1)!.stageTimestamp)) &&
		namespaceBounds.every(([before, after]) => [...retired, ...refreshed].every(event => earlier(before!, event) && earlier(event, after!))),
		"staging history batch order or namespace identity unproven");
	checkHelmObservations(events, states, from);
	const manifestArchives = plan.actions.flatMap(({ revision }) => {
		const archive = states.get(`${authority}/${releaseName}${revision}`)?.[0]?.record?.manifestArchive;
		return archive?.version === revision ? [archive] : [];
	});
	return { records, manifestArchives, observations: events.filter(event => observed.has(event.auditID) && event.stage === "ResponseComplete")
		.sort((a, b) => a.auditID.localeCompare(b.auditID)) };
}

export function stagingWorkloadMutation(event: { verb: string; requestURI: string; objectRef?: {
	resource: string; namespace?: string; name?: string; apiGroup?: string; subresource?: string;
} }, workload: StagingWorkload) {
	const pathname = decodeURIComponent(new URL(event.requestURI, "https://kubernetes.default.svc").pathname);
	const route = /^\/(?:api\/v1|apis\/([^/]+)\/[^/]+)\/(?:namespaces\/([^/]+)\/)?([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/u.exec(pathname);
	const reference = event.objectRef;
	const [resource, ...group] = workload.resource.split(".");
	const namespace = workload.namespace || undefined;
	const apiGroup = group.join(".");
	const exactRef = reference?.resource === resource && (reference.namespace || undefined) === namespace &&
		(!reference.apiGroup || reference.apiGroup === apiGroup);
	const exactRoute = route?.[3] === resource && (route[1] ?? "") === apiGroup && route[2] === namespace;
	// A status subresource with a consistent URI cannot change Helm ownership.
	if (exactRoute && route[4] === workload.name && route[5] === "status" &&
		(!exactRef || !reference?.subresource || reference.subresource === "status")) return false;
	if (exactRef && reference?.name === workload.name) return true;
	if (exactRoute && route[4] === workload.name) return route[5] !== "status";
	if (event.verb === "create" && exactRoute && !route[4])
		return !exactRef || !reference?.name || reference.name === workload.name;
	return event.verb === "deletecollection" && route?.[3] === resource && (route[1] ?? "") === apiGroup &&
		(!route[2] || route[2] === namespace) && !route[4];
}
