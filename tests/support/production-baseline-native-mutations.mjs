import { parseProductionBaselineAuditEvent } from "../../deploy/ack/production-baseline-audit.ts";

function record(events, id) {
	return events.find((event) => event.auditID === id);
}

function earlyStage(event, stage, overrides = {}) {
	return {
		auditID: event.auditID,
		verb: event.verb,
		user: event.user,
		requestURI: event.requestURI,
		requestReceivedTimestamp: event.requestReceivedTimestamp,
		stageTimestamp: event.requestReceivedTimestamp,
		stage,
		...overrides,
	};
}

export const nativeAuditVariants = [
	"stage-final-refresh-marker",
	"stage-inventory-before-write",
	"stage-source-conflicting-get",
	"stage-shared-source-uid",
	"stage-retire-dry-run",
	"stage-retire-conflicting-rv",
	"stage-get-reversed-time",
	"stage-unapproved-actor",
	"stage-cross-stage-get-ref",
	"stage-cross-stage-list-status",
	"log-cross-stage-list-ref",
	"log-cross-stage-fallback-status",
	"log-save-conflicting-body",
	"log-save-unbound-uid",
	"log-save-conflicting-response",
	"log-future-save",
	"log-future-primary",
	"log-future-fallback",
	"log-delete-dry-run",
	"log-delete-conflicting-ref",
	"log-delete-conflicting-response",
];

export function addEarlyLogStage(events) {
	const save = record(events, "event-acceptance-49956852088-save");
	if (save) events.push(earlyStage(save, "RequestReceived"));
	return events;
}

export function applyNativeAuditVariant(mode, events, staging) {
	if (!nativeAuditVariants.includes(mode)) return;
	const stageRead = record(events, "staging-176-target-after");
	const stageList = record(events, staging.inventories.target[1]);
	const authorityRead = record(events, "staging-176-source-after");
	const retire = record(events, "staging-161-delete");
	const save = record(events, "event-acceptance-49956852088-save");
	const primary = record(events, "event-acceptance-49956852088-list");
	const fallback = record(events, "event-acceptance-49956852088-list-fallback");
	if (mode === "stage-final-refresh-marker")
		stageRead.stagingHistory.response.refresh = "e".repeat(64);
	if (mode === "stage-inventory-before-write") {
		const create = record(events, "staging-176-create");
		stageList.requestReceivedTimestamp = new Date(
			Date.parse(create.requestReceivedTimestamp) - 2_000,
		).toISOString();
		stageList.stageTimestamp = new Date(
			Date.parse(create.requestReceivedTimestamp) - 1_950,
		).toISOString();
	}
	if (mode === "stage-source-conflicting-get") {
		const extra = structuredClone(authorityRead);
		extra.auditID = "synthetic-conflicting-source-read";
		extra.stagingHistory.response.releaseSha256 = "e".repeat(64);
		events.push(extra);
	}
	if (mode === "stage-shared-source-uid") {
		const original = authorityRead.stagingHistory.response.uid;
		const create = record(events, "staging-176-create");
		const update = record(events, "staging-176-update");
		for (const metadata of [
			create.stagingHistory.response,
			create.objectResponse,
			update.stagingHistory.request,
			update.stagingHistory.response,
			update.objectResponse,
			stageRead.stagingHistory.response,
			stageRead.objectResponse,
		])
			metadata.uid = original;
		stageList.helmListInventory.objects.at(-1)[1] = original;
	}
	if (mode === "stage-retire-dry-run") retire.deleteDryRun = true;
	if (mode === "stage-retire-conflicting-rv")
		retire.objectRef.resourceVersion = "stale";
	if (mode === "stage-get-reversed-time") {
		stageRead.requestReceivedTimestamp =
			stageRead.requestReceivedTimestamp.replace(".000Z", ".000900Z");
		stageRead.stageTimestamp = stageRead.requestReceivedTimestamp.replace(
			".000900Z",
			".000100Z",
		);
	}
	if (mode === "stage-unapproved-actor")
		record(events, "staging-176-update").user.username = "unexpected-writer";
	if (mode === "stage-cross-stage-get-ref")
		events.push(
			earlyStage(stageRead, "RequestReceived", {
				objectRef: {
					...stageRead.objectRef,
					name: stageRead.objectRef.name.replace("176", "175"),
				},
			}),
		);
	if (mode === "stage-cross-stage-list-status")
		events.push(
			earlyStage(stageList, "ResponseStarted", {
				responseStatus: { code: 403 },
			}),
		);
	if (mode === "log-cross-stage-list-ref")
		events.push(
			earlyStage(primary, "RequestReceived", {
				objectRef: { ...primary.objectRef, namespace: "agent-infra-deployer" },
			}),
		);
	if (mode === "log-cross-stage-fallback-status")
		events.push(
			earlyStage(fallback, "ResponseStarted", {
				responseStatus: { code: 403 },
			}),
		);
	if (mode === "log-save-conflicting-body")
		Object.assign(
			save,
			parseProductionBaselineAuditEvent({
				...save,
				requestObject: {
					apiVersion: "v1",
					kind: "Secret",
					type: "Opaque",
					metadata: {
						name: "deploy-log-49699318331-1-plan",
						namespace: save.objectRef.namespace,
					},
				},
				responseObject: {
					kind: "Secret",
					apiVersion: "v1",
					type: "Opaque",
					metadata: save.objectResponse,
				},
			}),
		);
	if (
		mode === "log-save-unbound-uid" ||
		mode === "log-save-conflicting-response"
	) {
		const raw = {
			...save,
			responseObject: {
				kind: "Secret",
				apiVersion: "v1",
				metadata: save.objectResponse,
			},
		};
		if (mode === "log-save-unbound-uid")
			raw.requestObject = {
				metadata: { uid: "04529d82-c94a-4725-82af-d569905d08af" },
			};
		else
			raw.responseObject.metadata.labels = {
				"agent-infra.agora.io/deploy-log": "false",
			};
		Object.assign(save, parseProductionBaselineAuditEvent(raw));
	}
	if (
		["log-future-save", "log-future-primary", "log-future-fallback"].includes(
			mode,
		)
	) {
		const list = mode === "log-future-fallback" ? fallback : primary;
		const raw = structuredClone(list);
		const future = new Date(
			Date.parse(raw.stageTimestamp) + 86_400_000,
		).toISOString();
		if (mode === "log-future-save") {
			save.objectResponse.creationTimestamp = future;
			raw.responseObject.items.find(
				(item) => item.metadata.name === save.objectRef.name,
			).metadata.creationTimestamp = future;
		} else {
			raw.responseObject.items.push({
				metadata: {
					name: "deploy-log-41000000000-1-plan",
					namespace: list.objectRef.namespace,
					uid: "dca67a45-4dea-4cd4-84af-7a3127743c61",
					resourceVersion: "103",
					creationTimestamp: future,
					labels: { "agent-infra.agora.io/deploy-log": "true" },
				},
			});
		}
		Object.assign(list, parseProductionBaselineAuditEvent(raw));
	}
	if (mode.startsWith("log-delete-")) {
		const deleted = record(events, "synthetic-retention-delete");
		if (mode === "log-delete-dry-run")
			Object.assign(
				deleted,
				parseProductionBaselineAuditEvent({
					...deleted,
					requestObject: {
						kind: "DeleteOptions",
						apiVersion: "v1",
						preconditions: deleted.logDeletion,
						dryRun: ["All"],
					},
				}),
			);
		else if (mode === "log-delete-conflicting-ref")
			deleted.objectRef.name = save.objectRef.name;
		else
			Object.assign(
				deleted,
				parseProductionBaselineAuditEvent({
					...deleted,
					requestObject: { preconditions: deleted.logDeletion },
					responseObject: {
						kind: "Status",
						status: "Success",
						code: 200,
						details: { uid: save.objectResponse.uid },
					},
				}),
			);
	}
}

export const nativeReadbackVariants = [
	"ordinary-reversed-result",
	"ordinary-reversed-send",
	"ordinary-403-with-gate",
	"ordinary-overlapping-discovery",
	"ordinary-second-redemption",
	"principal-reversed-microseconds",
	"acceptance-reversed-request",
	"acceptance-child-before-parent",
	"acceptance-coverage-start-late",
	"worker-failure-observed-before-start",
	"worker-failure-observed-after-cleanup",
	"worker-failure-reversed-cleanup",
	"worker-failure-rejected-terminal",
];

export function applyNativeReadbackVariant(mode, records) {
	if (!nativeReadbackVariants.includes(mode)) return;
	if (mode.startsWith("ordinary-")) {
		const terminal = records.decisions.find(
			(row) => row.run === 49535013176 && row.status === 403,
		);
		if (mode === "ordinary-reversed-result") {
			terminal.receivedAt = terminal.receivedAt.replace(".000Z", ".000900Z");
			terminal.finishedAt = terminal.receivedAt.replace(".000900Z", ".000100Z");
		} else if (mode === "ordinary-reversed-send") {
			const submit = records.submissions.find(
				(row) => row.request === terminal.request,
			);
			terminal.receivedAt = submit.sentAt.replace(".000Z", ".000100Z");
			submit.sentAt = submit.sentAt.replace(".000Z", ".000900Z");
		} else if (mode === "ordinary-403-with-gate")
			terminal.gate = {
				platformMigrationTime: 5,
				directoryMigrationTime: 7,
				activeExecutions: 0,
			};
		else {
			const scope = records.submissions[0].scopeId;
			const pair = records.submissions.filter(
				(row) =>
					row.scopeId === scope &&
					!row.request.startsWith("wrong-replica-") &&
					(mode !== "ordinary-overlapping-discovery" ||
						row.kind === "discover"),
			);
			const requests = new Set(pair.map((row) => row.request));
			const decisions = records.decisions.filter((row) =>
				requests.has(row.request),
			);
			const operations = records.operations.filter((row) =>
				requests.has(row.request),
			);
			const copy = (row) =>
				Object.fromEntries(
					Object.entries(row).map(([key, value]) => [
						key,
						["id", "request", "challenge"].includes(key)
							? value + "-duplicate"
							: mode === "ordinary-second-redemption" &&
									typeof value === "string" &&
									/^(?:sent|received|started|finished|expires)At$/u.test(key)
								? new Date(Date.parse(value) + 12_000).toISOString()
								: value,
					]),
				);
			records.submissions.push(...pair.map(copy));
			records.decisions.push(...decisions.map(copy));
			records.operations.push(...operations.map(copy));
		}
		return;
	}
	if (mode === "principal-reversed-microseconds") {
		const boundary = records.acceptance[0].principalBoundary;
		const probe = boundary.requests[0];
		probe.startedAt = probe.startedAt.replace(".000Z", ".000900Z");
		probe.completedAt = probe.startedAt.replace(".000900Z", ".000100Z");
		return;
	}
	const worker = records.acceptance[3].operations.find(
		(op) => op.source === "worker" && op.template === "codex",
	);
	const row = records.acceptance[3];
	const request = row.requests.find((item) => item.id === worker.parent);
	if (mode === "acceptance-reversed-request") {
		request.startedAt = request.startedAt.replace(".000Z", ".000900Z");
		request.completedAt = request.startedAt.replace(".000900Z", ".000100Z");
	}
	if (mode === "acceptance-child-before-parent") {
		request.startedAt = request.startedAt.replace(".000Z", ".000900Z");
		worker.startedAt = request.startedAt.replace(".000900Z", ".000100Z");
	}
	if (mode === "acceptance-coverage-start-late")
		row.coverage[0].from = row.coverage[0].from.replace(
			/(?:\.000)?Z$/u,
			".000900Z",
		);
	if (mode === "worker-failure-reversed-cleanup") {
		delete worker.resultObservedAt;
		worker.startedAt = worker.completedAt.replace(".000Z", ".000900Z");
		worker.completedAt = worker.completedAt.replace(".000Z", ".000100Z");
	}
	if (mode === "worker-failure-observed-before-start")
		worker.resultObservedAt = new Date(
			Date.parse(worker.startedAt) - 1_000,
		).toISOString();
	if (mode === "worker-failure-observed-after-cleanup")
		worker.resultObservedAt = new Date(
			Date.parse(worker.completedAt) + 86_400_000,
		).toISOString();
	if (mode === "worker-failure-rejected-terminal") worker.terminal = "rejected";
}
