import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { receiverTime } from "./historical-ordinary-readback-records.ts";
import type { AuditEvent } from "./production-baseline-audit.ts";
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
	sessionRef?: string; executionRef?: string; result?: "passed" | "failed"; resultObservedAt?: string };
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
const logName = /^deploy-log-[1-9][0-9]*-[1-9][0-9]*-(?:apply|plan)$/u;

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
		assert(typeof request.id === "string" && request.id && !recordIds.has(request.id) &&
			request.run === attempt.run && request.attempt === 1 && request.installationId === snapshot.installationId &&
			request.namespaceUid === snapshot.namespaceUid && request.method === "GET" &&
			request.route === (index === 0 ? "/api/v2/me/api-identity" : "/api/v1/audit") &&
			Date.parse(request.startedAt) >= Date.parse(prior?.completedAt ?? attempt.startedAt) &&
			Date.parse(request.startedAt) <= Date.parse(request.completedAt) &&
			Date.parse(request.completedAt) <= Date.parse(boundary.command.completedAt) &&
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
			const completed = group.filter(event => event.stage === "ResponseComplete");
			assert(completed.length === 1 && completed[0] && occurred(completed[0], attempt) &&
				group.every(event => event.verb === completed[0]!.verb && event.requestURI === completed[0]!.requestURI &&
					event.requestReceivedTimestamp === completed[0]!.requestReceivedTimestamp &&
					isDeepStrictEqual(event.user, completed[0]!.user)),
				`${extension} has a request with incomplete or contradictory terminal state`);
			return completed[0];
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
		const deletions = terminals.filter(event => event.verb === "delete");
		const reads = terminals.filter(event => event.verb === "get");
		// A protected log delete would require independent proof of its atomic
		// condition, retention and coverage of every original needed after it.
		assert(!deletions.length && terminals.length === saves.length + lists.length + reads.length,
			`${extension} has an unexplained protected mutation or log deletion`);
		return { attempt, saves, lists, reads };
	});
}

export function confirmAcceptanceEffects(
	observations: ReturnType<typeof observeAcceptanceAudit>, records: unknown, snapshot: BaselineSnapshot,
	verifyStartedAt: string,
) {
	const rows = records as RunRecords[];
	assert(Array.isArray(rows) && rows.length === observations.length,
		"historical acceptance request, database and retention records unavailable");
	const recordIds = new Set<string>();
	const sessions = new Set<string>();
	const executions = new Set<string>();
	return observations.map(({ attempt, saves, lists, reads }) => {
		const extension = `historical acceptance ${attempt.run}/1`;
		const candidates = rows.filter(row => row.run === attempt.run);
		const row = candidates[0];
		assert(candidates.length === 1 && row && row.attempt === 1 && row.executor === attempt.executor &&
			isDeepStrictEqual(row.artifact, attempt.plan), `${extension} records do not match the original Plan`);
		const save = saves[0];
		const namespaces = save?.user.username === "system:serviceaccount:agent-infra-deployer:production-deployer"
			? [attempt.logNamespace] : protectedLogs;
		assert(saves.length === 1 && save && row.log?.save === save.auditID &&
			lists.length === namespaces.length && namespaces.every(namespace =>
				lists.filter(event => route(event).pathname === logCollection(namespace!)).length === 1) &&
			lists.every(event => finishesBefore(save.stageTimestamp, event.requestReceivedTimestamp)) &&
			lists.find(event => event.objectRef?.namespace === attempt.logNamespace)?.logListInventory?.objects.some(object =>
				isDeepStrictEqual(object, [attempt.log, save.objectResponse?.uid, save.objectResponse?.resourceVersion])) &&
			isDeepStrictEqual(row.log.lists, lists.map(event => event.auditID)) &&
			isDeepStrictEqual(row.log.deletions, []), `${extension} protected log and retention coverage unproven`);
		assert(Array.isArray(row.coverage) && row.coverage.length === sources.length &&
			sources.every(source => row.coverage.filter(stream => stream.source === source &&
				stream.installationId === snapshot.installationId && Date.parse(stream.from) <= Date.parse(attempt.startedAt) &&
				Date.parse(stream.through) >= Date.parse(verifyStartedAt)).length === 1),
			`${extension} independent database or worker coverage unproven`);
		assert(Array.isArray(row.requests) && Array.isArray(row.operations),
			`${extension} original accepted and rejected requests unavailable`);
		if (attempt.run === beforeProvision || row.principalBoundary) {
			assert(attempt.subjectCount === 0 && attempt.passedTemplates.length === 0 &&
				row.requests.length === 0 && row.operations.length === 0, `${extension} conflicts with a pre-provision stop`);
			principalStoppedBeforeProvision(row.principalBoundary, attempt, snapshot, recordIds, save);
			return { row, saves, lists, reads };
		}
		const ops = new Map(row.operations.map(op => [op.id, op]));
		assert(ops.size === row.operations.length, `${extension} duplicates a downstream terminal record`);
		const visited = new Set<string>();
		const subjects = new Set<string>();
		const passedTemplates = new Set<Template>();
		const acceptedTemplates = new Set<Template>();
		const observedTemplates = new Set<Template>();
		const cleanup = new Set<string>();
		const bound = (op: Operation | Request) =>
			op.run === attempt.run && op.attempt === 1 &&
			op.installationId === snapshot.installationId && op.namespaceUid === snapshot.namespaceUid &&
			Date.parse(op.startedAt) >= Date.parse(attempt.startedAt) &&
			Date.parse(op.startedAt) <= Date.parse(op.completedAt) && Date.parse(op.completedAt) < Date.parse(verifyStartedAt) &&
			Array.isArray(op.children) && new Set(op.children).size === op.children.length;
		const visit = (id: string, parent: Request | Operation, domains: Set<Source>) => {
			const op = ops.get(id);
			assert(op && typeof id === "string" && id && !recordIds.has(id) && op.parent === parent.id &&
				op.source !== "protected-logs" && op.source !== "task-api" && sources.includes(op.source) &&
				["rejected", "rolled-back", "cleaned"].includes(op.terminal) && bound(op) &&
				op.subjectRef === parent.subjectRef && op.template === parent.template &&
				op.sessionRef === parent.sessionRef && op.executionRef === parent.executionRef &&
				Date.parse(op.startedAt) >= Date.parse(parent.startedAt),
				`${extension} has a late, replaced or unfinished downstream operation`);
			visited.add(id);
			recordIds.add(id);
			if (op.source === "platform-db" && op.terminal === "cleaned" && op.executionRef)
				cleanup.add(op.executionRef);
			if (op.source === "worker" && op.result === "passed" && op.template && op.terminal === "cleaned") {
				assert(finishesBefore(op.startedAt, op.resultObservedAt) &&
					finishesBefore(op.resultObservedAt, op.completedAt) &&
					finishesBefore(op.resultObservedAt, save.requestReceivedTimestamp),
					`${extension} successful downstream operation is unobserved before the original Plan result`);
				passedTemplates.add(op.template);
			}
			domains.add(op.source);
			op.children.forEach(child => visit(child, op, domains));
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
			const domains = new Set<Source>();
			request.children.forEach(child => visit(child, request, domains));
			assert(!request.children.length || (domains.has("platform-db") && domains.has("directory-db") && domains.has("worker")),
				`${extension} accepted request lacks independent downstream terminal coverage`);
		}
		assert(visited.size === ops.size, `${extension} has unattributed downstream records`);
		assert(row.operations.every(op => op.source !== "worker" || op.result !== "passed" ||
			(op.executionRef && cleanup.has(op.executionRef))),
			`${extension} successful downstream operation lacks the Platform transaction and cleanup`);
		assert(acceptedTemplates.size > 0 && templates.every(template =>
			(fourAccepted.has(attempt.run) ? acceptedTemplates : observedTemplates).has(template)),
			`${extension} has incomplete original template request coverage`);
		assert(subjects.size >= attempt.subjectCount && attempt.passedTemplates.every(template => passedTemplates.has(template)),
			`${extension} downstream evidence conflicts with the Plan's observed subjects or templates`);
		return { row, saves, lists, reads };
	});
}
