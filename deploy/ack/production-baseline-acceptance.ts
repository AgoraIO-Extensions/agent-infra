import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { receiverTime } from "./historical-ordinary-readback-records.ts";
import { auditResponseComplete, type AuditEvent } from "./production-baseline-audit.ts";
import type { BaselineSnapshot } from "./production-baseline-confirmation.ts";
import type { readBaselineHistory } from "../release/production-baseline-history.ts";

type Acceptance = ReturnType<typeof readBaselineHistory>["acceptanceHistory"][number];
const protectedLogs = ["agent-infra-deploy-logs", "agent-infra-deployer"];
const sources = ["task-api", "platform-db", "directory-db", "worker", "protected-logs"] as const;
type Source = typeof sources[number];
type Template = Acceptance["passedTemplates"][number];
type Operation = { id: string; parent: string; source: Source; installationId: string; namespaceUid: string;
	startedAt: string; completedAt: string; terminal: "rejected" | "rolled-back" | "cleaned"; children: string[];
	run: number; attempt: number; subjectRef?: string; template?: Template;
	sessionRef?: string; executionRef?: string; result?: "passed" | "failed"; resultObservedAt?: string;
	transactionRef?: string; committedAt?: string; readCompletedAt?: string };
type Request = Omit<Operation, "parent" | "source"> & { origin: "production-acceptance"; status: number };
type PrincipalBoundary = {
	command: { errorCode: string; failedRequest: string; completedAt: string };
	requests: { id: string; run: number; attempt: number; installationId: string; namespaceUid: string;
		method: string; route: string; status: number; startedAt: string; completedAt: string }[];
};
type RunRecords = {
	run: number; attempt: number; artifact: Acceptance["plan"]; executor: string;
	coverage: Array<{ source: Source; installationId: string; from: string; through: string }>;
	requests: Request[]; operations: Operation[];
	principalBoundary?: PrincipalBoundary;
	log: { save: string; lists: string[]; deletions: string[] };
};

const requestRuns = (event: AuditEvent) => event.user.extra?.["agent-infra.agora.io/github-run-id"];
const occurred = (event: AuditEvent, attempt: Acceptance) => {
	const start = receiverTime(event.requestReceivedTimestamp);
	const end = receiverTime(event.stageTimestamp);
	const from = receiverTime(attempt.startedAt);
	const to = receiverTime(attempt.completedAt);
	return start && end && from && to && from.end <= start.start && start.start <= end.start && end.end <= to.start;
};
const route = (event: AuditEvent) => new URL(event.requestURI, "https://kubernetes.default.svc");
const logCollection = (namespace: string) => `/api/v1/namespaces/${namespace}/secrets`;
const mutation = new Set(["create", "update", "patch", "delete", "deletecollection"]);
const logName = /^deploy-log-\d+-\d+-(?:apply|plan)$/u;
const keptLogs = 30;

export function affectsProtectedDeploymentLog(event: AuditEvent) {
	if (!mutation.has(event.verb)) return false;
	const ref = event.objectRef;
	if (ref?.resource === "secrets" && protectedLogs.includes(ref.namespace ?? "") &&
		(ref.namespace === protectedLogs[0] || logName.test(ref.name ?? ""))) return true;
	const path = decodeURIComponent(route(event).pathname).replace(/\/$/u, "");
	if (path === "/api/v1/secrets" && event.verb === "deletecollection") return true;
	return protectedLogs.some(namespace => {
		const collection = logCollection(namespace);
		if (path === collection) {
			return event.verb === "deletecollection" || (event.verb === "create" &&
				(namespace === protectedLogs[0] || ref?.namespace !== namespace || !ref.name));
		}
		return path.startsWith(collection + "/") &&
			(namespace === protectedLogs[0] || logName.test(path.slice(collection.length + 1).split("/")[0]!));
	});
}

function finishesBefore(completedAt: string | undefined, startsAt: string | undefined) {
	const completed = receiverTime(completedAt);
	const started = receiverTime(startsAt);
	return !!completed && !!started && completed.end <= started.start;
}

function couldHaveOccurred(at: string | undefined, completedAt: string, startedAt?: string) {
	const observation = receiverTime(at);
	const completion = receiverTime(completedAt);
	const start = receiverTime(startedAt);
	// Kubernetes creationTimestamp is usually second-precision. Overlapping
	// time buckets cannot establish that creation followed the response.
	return !!observation && !!completion && observation.start < completion.end &&
		(startedAt === undefined || !!start && start.start < observation.end);
}

function covers(from: string, through: string, start: string, finish: string) {
	const lower = receiverTime(from);
	const upper = receiverTime(through);
	const first = receiverTime(start);
	const final = receiverTime(finish);
	return lower && upper && first && final && lower.start <= first.start && final.start <= upper.start;
}

function overlapsPlan(event: AuditEvent, attempt: Acceptance, terminal: AuditEvent | undefined) {
	const request = receiverTime(event.requestReceivedTimestamp);
	const response = receiverTime(terminal?.stageTimestamp);
	const start = receiverTime(attempt.startedAt);
	const end = receiverTime(attempt.completedAt);
	return !request || !start || !end || (request.start < end.end && (!response || response.end > start.start));
}
const actorIsProduction = (event: AuditEvent) =>
	event.user.username === "repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production" ||
	event.user.username === "system:serviceaccount:agent-infra-deployer:production-deployer";
const templates: readonly Template[] = ["claude", "codex", "opencode", "pi"];
const beforeProvision = 49443420597;
const fourAccepted = new Set([49478174823, 49699318331]);

function principalStoppedBeforeProvision(
	boundary: PrincipalBoundary | undefined, attempt: Acceptance, snapshot: BaselineSnapshot,
	recordIds: Set<string>, logSave: AuditEvent,
) {
	const probes = boundary?.requests;
	assert(boundary?.command?.errorCode === "TASK_ACCEPTANCE_PROVISION_PRINCIPAL_UNVERIFIED" &&
		Array.isArray(probes) && probes.length >= 1 && probes.length <= 2 &&
		boundary.command.failedRequest === probes.at(-1)?.id &&
		finishesBefore(boundary.command.completedAt, logSave.requestReceivedTimestamp),
		`historical acceptance ${attempt.run}/1 has no original principal stop`);
	for (const [index, request] of probes.entries()) {
		const prior = probes[index - 1];
		const earliest = receiverTime(prior?.completedAt ?? attempt.startedAt);
		const started = receiverTime(request.startedAt);
		const ended = receiverTime(request.completedAt);
		const command = receiverTime(boundary.command.completedAt);
		assert(typeof request.id === "string" && request.id && !recordIds.has(request.id) &&
			request.run === attempt.run && request.attempt === 1 && request.installationId === snapshot.installationId &&
			request.namespaceUid === snapshot.namespaceUid && request.method === "GET" &&
			request.route === (index === 0 ? "/api/v2/me/api-identity" : "/api/v1/audit") &&
			earliest && started && ended && command &&
			earliest.start < started.end && started.start < ended.end && ended.start < command.end &&
			(index < probes.length - 1 ? request.status === 200 : [401, 403].includes(request.status)),
			`historical acceptance ${attempt.run}/1 principal readback conflicts with its original stop`);
		recordIds.add(request.id);
	}
}

export function observeAcceptanceAudit(attempts: Acceptance[], events: AuditEvent[]) {
	const completed = new Map<string, AuditEvent | undefined>();
	for (const event of events) {
		if (event.stage === "ResponseComplete")
			completed.set(event.auditID, completed.has(event.auditID) ? undefined : event);
	}
	return attempts.map(attempt => {
		const run = String(attempt.run);
		const attributable = events.filter(event => {
			const runs = requestRuns(event);
			return Array.isArray(runs) && runs.includes(run);
		});
		const extension = `historical acceptance ${attempt.run}/1`;
		assert(attributable.every(event => actorIsProduction(event) && !event.impersonatedUser &&
			isDeepStrictEqual(requestRuns(event), [run]) &&
			isDeepStrictEqual(event.user.extra?.["agent-infra.agora.io/github-run-attempt"], ["1"])),
			`${extension} audit identity conflicts with the Plan`);
		const ids = [...new Set(attributable.map(event => event.auditID))];
		const terminals = ids.map(id => {
			const group = events.filter(event => event.auditID === id);
			const completed = auditResponseComplete(group);
			assert(completed && occurred(completed, attempt),
				`${extension} has a request with incomplete or contradictory terminal state`);
			return completed;
		});
		const savePath = `${logCollection(attempt.logNamespace!)}/${attempt.log}`;
		assert(events.every(event => route(event).pathname !== savePath ||
			!mutation.has(event.verb) ||
			attributable.includes(event)), `${extension} original protected log changed outside its Plan`);
		assert(events.every(event => !affectsProtectedDeploymentLog(event) || !overlapsPlan(event, attempt, completed.get(event.auditID)) ||
			attributable.includes(event)), `${extension} has an unattributed protected log mutation`);
		const saves = terminals.filter(event => {
			const path = route(event);
			return event.verb === "patch" && path.pathname === savePath &&
				!path.searchParams.has("dryRun") &&
				isDeepStrictEqual(path.searchParams.getAll("fieldManager"), ["deploy-executor"]) &&
				[200, 201].includes(event.responseStatus?.code ?? 0) &&
				event.objectRef?.resource === "secrets" && event.objectRef.name === attempt.log &&
				event.objectRef.namespace === attempt.logNamespace &&
				event.objectResponse?.name === attempt.log && event.objectResponse?.namespace === attempt.logNamespace &&
				event.objectResponse?.uid && event.objectResponse.resourceVersion &&
				(!event.objectRef.uid || event.objectRef.uid === event.objectResponse.uid) &&
				(!event.objectRef.resourceVersion || event.objectRef.resourceVersion === event.objectResponse.resourceVersion);
		});
		const lists = terminals.filter(event => {
			const path = route(event);
			return event.verb === "list" && protectedLogs.some(namespace => path.pathname === logCollection(namespace)) &&
				event.logListExhausted === true && event.logListInventory &&
				[...path.searchParams.keys()].every(key => ["labelSelector", "limit", "timeout"].includes(key)) &&
				path.searchParams.getAll("limit").length <= 1 &&
				(!path.searchParams.has("limit") || /^[1-9][0-9]*$/u.test(path.searchParams.get("limit")!)) &&
				path.searchParams.getAll("timeout").length <= 1 &&
				(!path.searchParams.has("timeout") || path.searchParams.get("timeout") === "30s") &&
				isDeepStrictEqual(path.searchParams.getAll("labelSelector"), ["agent-infra.agora.io/deploy-log=true"]) &&
				event.objectRef?.resource === "secrets" && !event.objectRef.name &&
				path.pathname === logCollection(event.objectRef.namespace ?? "") &&
				event.responseStatus?.code === 200;
		});
		const deletions = terminals.filter(event => event.verb === "delete" && affectsProtectedDeploymentLog(event));
		const reads = terminals.filter(event => event.verb === "get");
		assert(terminals.length === saves.length + lists.length + reads.length + deletions.length,
			`${extension} has an unexplained protected mutation or log deletion`);
		return { attempt, saves, lists, reads, deletions };
	});
}

export function confirmAcceptanceEffects(
	observations: ReturnType<typeof observeAcceptanceAudit>, records: unknown, snapshot: BaselineSnapshot,
	verifyStartedAt: string, originalLogNames: ReadonlySet<string>,
) {
	const rows = records as RunRecords[];
	assert(Array.isArray(rows) && rows.length === observations.length,
		"historical acceptance request, database and retention records unavailable");
	const recordIds = new Set<string>();
	const sessions = new Set<string>();
	const executions = new Set<string>();
	const transactions = new Set<string>();
	const previous = new Map<string, { namespace: string; identity: [string, string, string, string] }>();
	const protectedNames = new Set([...originalLogNames, ...observations.map(({ attempt }) => attempt.log)]);
	return observations.map(({ attempt, saves, lists, reads, deletions }) => {
		const extension = `historical acceptance ${attempt.run}/1`;
		const candidates = rows.filter(row => row.run === attempt.run);
		const row = candidates[0];
		assert(candidates.length === 1 && row && row.attempt === 1 && row.executor === attempt.executor &&
			isDeepStrictEqual(row.artifact, attempt.plan), `${extension} records do not match the original Plan`);
		const save = saves[0];
		const namespaces = attempt.logNamespace === protectedLogs[0] &&
			save?.user.username !== "system:serviceaccount:agent-infra-deployer:production-deployer"
			? protectedLogs : [attempt.logNamespace!];
		const ordered = namespaces.map(namespace => lists.find(event => route(event).pathname === logCollection(namespace)));
		assert(saves.length === 1 && save && row.log?.save === save.auditID &&
			lists.length === namespaces.length && ordered.every((event, index) => event &&
				finishesBefore((index === 0 ? save : ordered[index - 1])?.stageTimestamp, event.requestReceivedTimestamp)) &&
			isDeepStrictEqual(row.log.lists, ordered.map(event => event?.auditID)),
			`${extension} protected log and retention coverage or enumeration order unproven`);
		assert(couldHaveOccurred(save.objectResponse?.creationTimestamp, save.stageTimestamp,
			save.responseStatus?.code === 201 ? save.requestReceivedTimestamp : undefined) &&
			ordered.every(event => event!.logListInventory!.objects.every(([, , , created]) =>
				couldHaveOccurred(created, event!.stageTimestamp))),
			`${extension} protected log creation time conflicts with its native response`);
		const inventory = ordered.flatMap(event => event!.logListInventory!.objects
			.filter(([name]) => logName.test(name))
			.map(identity => ({ namespace: event!.objectRef!.namespace!, identity })));
		const key = ({ namespace, identity: [name] }: typeof inventory[number]) => `${namespace}/${name}`;
		const index = new Map(inventory.map(entry => [key(entry), entry]));
		const saved = [attempt.log, save.objectResponse?.uid, save.objectResponse?.resourceVersion, save.objectResponse?.creationTimestamp];
		assert(index.size === inventory.length && new Set(inventory.map(entry => entry.identity[1])).size === inventory.length &&
			isDeepStrictEqual(index.get(`${attempt.logNamespace}/${attempt.log}`)?.identity, saved) &&
			[...previous.values()].every(item => !namespaces.includes(item.namespace) ||
				isDeepStrictEqual(index.get(key(item))?.identity, item.identity)),
			`${extension} protected log and retention coverage or saved object continuity unproven`);
		const ordinary = inventory.filter(entry => key(entry) !== `${attempt.logNamespace}/${attempt.log}`);
		ordinary.sort((a, b) => b.identity[3].localeCompare(a.identity[3]) || b.identity[0].localeCompare(a.identity[0]));
		const toPrune = ordinary.slice(keptLogs - 1);
		const removed: AuditEvent[] = [];
		assert(deletions.length === toPrune.length && toPrune.every(({ namespace, identity }, position) => {
			const [name, uid, resourceVersion] = identity;
			const event = deletions.find(candidate => route(candidate).pathname === `${logCollection(namespace)}/${name}`);
			const ref = event?.objectRef;
			if (!event || protectedNames.has(name) || route(event).search || event.responseStatus?.code !== 200 ||
				event.deleteDryRun || ref?.resource !== "secrets" || ref.name !== name || ref.namespace !== namespace ||
				ref.apiGroup || (ref.apiVersion && ref.apiVersion !== "v1") || ref.subresource ||
				(ref.uid && ref.uid !== uid) || (ref.resourceVersion && ref.resourceVersion !== resourceVersion) ||
				!isDeepStrictEqual(event.logDeletion, { uid, resourceVersion }) ||
				!finishesBefore((position === 0 ? ordered.at(-1) : removed.at(-1))?.stageTimestamp, event.requestReceivedTimestamp)) return false;
			removed.push(event);
			return true;
		}) && isDeepStrictEqual(row.log.deletions, removed.map(event => event.auditID)),
			`${extension} protected log and retention coverage or deletion unproven`);
		for (const entry of inventory) {
			const identity = key(entry);
			previous.set(identity, entry);
		}
		for (const entry of toPrune) previous.delete(key(entry));
		assert(Array.isArray(row.coverage) && row.coverage.length === sources.length &&
			sources.every(source => row.coverage.filter(stream => stream.source === source &&
				stream.installationId === snapshot.installationId &&
				covers(stream.from, stream.through, attempt.startedAt, verifyStartedAt)).length === 1),
			`${extension} independent database or worker coverage unproven`);
		assert(Array.isArray(row.requests) && Array.isArray(row.operations),
			`${extension} original accepted and rejected requests unavailable`);
		if (attempt.run === beforeProvision || row.principalBoundary) {
			assert(attempt.subjectCount === 0 && attempt.passedTemplates.length === 0 &&
				row.requests.length === 0 && row.operations.length === 0, `${extension} conflicts with a pre-provision stop`);
			principalStoppedBeforeProvision(row.principalBoundary, attempt, snapshot, recordIds, save);
			return { row, saves, lists, reads, deletions: removed };
		}
		const ops = new Map(row.operations.map(op => [op.id, op]));
		assert(ops.size === row.operations.length, `${extension} duplicates a downstream terminal record`);
		const visited = new Set<string>();
		const subjects = new Set<string>();
		const passedTemplates = new Set<Template>();
		const acceptedTemplates = new Set<Template>();
		const observedTemplates = new Set<Template>();
		const bound = (op: Operation | Request) =>
			op.run === attempt.run && op.attempt === 1 &&
			op.installationId === snapshot.installationId && op.namespaceUid === snapshot.namespaceUid &&
			couldHaveOccurred(op.startedAt, op.completedAt, attempt.startedAt) &&
			finishesBefore(op.completedAt, verifyStartedAt) &&
			Array.isArray(op.children) && new Set(op.children).size === op.children.length;
		const visit = (id: string, parent: Request | Operation, derived: Operation[]) => {
			const op = ops.get(id);
			assert(op && typeof id === "string" && id && !recordIds.has(id) && op.parent === parent.id &&
				op.source !== "protected-logs" && op.source !== "task-api" && sources.includes(op.source) &&
				["rejected", "rolled-back", "cleaned"].includes(op.terminal) && bound(op) &&
				op.subjectRef === parent.subjectRef && op.template === parent.template &&
				op.sessionRef === parent.sessionRef && op.executionRef === parent.executionRef &&
				couldHaveOccurred(op.startedAt, op.completedAt, parent.startedAt),
				`${extension} has a late, replaced or unfinished downstream operation`);
			visited.add(id);
			recordIds.add(id);
			derived.push(op);
			op.children.forEach(child => visit(child, op, derived));
		};
		for (const request of row.requests) {
			assert(typeof request.id === "string" && request.id && !recordIds.has(request.id) && !ops.has(request.id) &&
				request.origin === "production-acceptance" && bound(request) &&
				finishesBefore(request.completedAt, save.requestReceivedTimestamp) &&
				request.template && templates.includes(request.template) &&
				(request.status === 202 ? request.children.length && request.terminal === "cleaned" &&
					typeof request.subjectRef === "string" && request.subjectRef &&
					typeof request.sessionRef === "string" && request.sessionRef && !sessions.has(request.sessionRef) &&
					typeof request.executionRef === "string" && request.executionRef && !executions.has(request.executionRef) :
					request.status >= 400 && request.status < 500 && request.terminal === "rejected" && !request.children.length),
				`${extension} has an accepted request without a closed terminal outcome`);
			recordIds.add(request.id);
			observedTemplates.add(request.template);
			if (request.status === 202) {
				subjects.add(request.subjectRef!);
				acceptedTemplates.add(request.template);
				sessions.add(request.sessionRef!);
				executions.add(request.executionRef!);
			}
			const derived: Operation[] = [];
			request.children.forEach(child => visit(child, request, derived));
			if (request.status !== 202) continue;
			const platform = derived.filter(op => op.source === "platform-db");
			const directory = derived.filter(op => op.source === "directory-db");
			const results = derived.filter(op => op.source === "worker" && op.result !== undefined);
			const [worker] = results;
			assert(platform.length && directory.length && results.length === 1 && worker &&
				(worker.result === "passed" || worker.result === "failed") && worker.terminal !== "rejected" &&
				(worker.resultObservedAt === undefined || couldHaveOccurred(worker.resultObservedAt, worker.completedAt, worker.startedAt)),
				`${extension} accepted request has absent or contradictory downstream operation results`);
			for (const op of [...platform, ...directory]) {
				const transaction = `${op.source}:${op.transactionRef}`;
				assert(typeof op.transactionRef === "string" && op.transactionRef && !transactions.has(transaction) &&
					(!op.committedAt || op.terminal === "cleaned" && !op.readCompletedAt &&
						finishesBefore(op.startedAt, op.committedAt) && finishesBefore(op.committedAt, op.completedAt)) &&
					(!op.readCompletedAt || finishesBefore(op.startedAt, op.readCompletedAt) &&
						finishesBefore(op.readCompletedAt, op.completedAt)),
					`${extension} original database transaction and cleanup are unproven`);
				transactions.add(transaction);
			}
			if (worker.result === "passed") {
				assert(worker.terminal === "cleaned" && finishesBefore(worker.startedAt, worker.resultObservedAt) &&
					finishesBefore(worker.resultObservedAt, worker.completedAt) &&
					finishesBefore(worker.resultObservedAt, save.requestReceivedTimestamp) &&
					platform.some(op => finishesBefore(op.committedAt, worker.resultObservedAt)) &&
					directory.some(op => finishesBefore(op.committedAt ?? op.readCompletedAt, worker.resultObservedAt)),
					`${extension} successful downstream operation or its original database transaction is unproven before the Plan result`);
				passedTemplates.add(request.template!);
			}
		}
		assert(visited.size === ops.size, `${extension} has unattributed downstream records`);
		assert(acceptedTemplates.size > 0 && templates.every(template =>
			(fourAccepted.has(attempt.run) ? acceptedTemplates : observedTemplates).has(template)),
			`${extension} has incomplete original template request coverage`);
		assert(subjects.size >= attempt.subjectCount && attempt.passedTemplates.every(template => passedTemplates.has(template)),
			`${extension} downstream evidence conflicts with the Plan's observed subjects or templates`);
		return { row, saves, lists, reads, deletions: removed };
	});
}
