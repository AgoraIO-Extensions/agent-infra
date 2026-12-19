import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseProductionBaselineAuditEvent } from "../../deploy/ack/production-baseline-audit.ts";
import {
	baselineDigest,
	baselineObject,
	historicalResultWriteBoundary,
	historicalSuccessfulApplyCommands,
	runProtectedBaselineConfirmation,
} from "../../deploy/ack/production-baseline-confirmation.ts";
import { originalApplyScopes } from "../../deploy/release/production-baseline-published-artifacts.ts";
import {
	actionsFixture,
	addIndependentVerification,
} from "./production-baseline-actions.mjs";
import {
	evidence,
	gateTimes,
	snapshot as initialSnapshot,
	measuredHistoricalEvidence,
	originalLogs,
	resultData,
	resultRequest,
	sources,
	uid,
} from "./production-baseline-evidence.mjs";
import {
	addEarlyLogStage,
	applyNativeAuditVariant,
	applyNativeReadbackVariant,
	nativeAuditVariants,
	nativeReadbackVariants,
} from "./production-baseline-native-mutations.mjs";
import {
	historicalRedemptionFixture,
	syntheticHistoricalScopes,
} from "./production-baseline-redemptions.mjs";
import {
	pinStagingFixture,
	stagingFixture,
} from "./production-baseline-staging-fixture.mjs";

const fixture = actionsFixture();
const measured = process.env.BASELINE_TEST_MEASURED_ANCHOR === "1";
const measurementCase = process.env.BASELINE_TEST_HISTORICAL_MEASUREMENT;
const mismatchedMode =
	measurementCase === "reuse" || measurementCase === "import";
const rejectMeasurement = measurementCase && measurementCase !== "below-limit";
const nativeArchive = (run, name) =>
	Array.from(fixture.archives.values()).find(
		(entry) => entry.run.id === run && entry.name === name,
	);
const oldPlan = nativeArchive(49325066018, "deploy-plan-receipt-1");
const measurement =
	(measured || mismatchedMode) &&
	(await measuredHistoricalEvidence(
		resultData["results.gz"],
		oldPlan.digest.slice(7),
		undefined,
		measurementCase,
	));
if (measurement) {
	const oldApply = nativeArchive(49325066018, "deploy-apply-receipt-1");
	const preflightMeasurementKeys = measurement.keys;
	const preflightTool = measurement.tool;
	oldPlan.text = JSON.stringify({
		...JSON.parse(oldPlan.text),
		preflight: "required",
		approval: { required: false, reasons: [] },
		preflightMeasurementKeys,
		preflightTool,
	});
	oldApply.text = JSON.stringify({
		...JSON.parse(oldApply.text),
		preflight: mismatchedMode ? measurementCase : "measured",
		preflightMeasurementKeys,
		preflightTool,
		steps: measurement.commands.map((name) => ({ name, exitCode: 0 })),
	});
}
const root = process.env.BASELINE_TEST_APIS;
process.env.BASELINE_TEST_CLAIM_TIMESTAMP = "2026-12-17T06:18:15Z";
const object = () =>
	baselineObject(JSON.parse(readFileSync(join(root, "object.json"), "utf8")));
writeFileSync(
	join(root, "object.json"),
	JSON.stringify({
		metadata: { uid, resourceVersion: "500", annotations: {} },
		data: { "files.gz": "fixture" },
	}),
);
const placeholder = {
	...(measurement && !mismatchedMode ? measurement.snapshot : initialSnapshot),
	baseline: object(),
};
const firstVerify = addIndependentVerification(fixture, {
	baselineSnapshot: placeholder,
});
const snapshot = JSON.parse(
	fixture.archives.get(firstVerify + 1234).text,
).baselineSnapshot;
const staged = stagingFixture(snapshot);
pinStagingFixture(staged.approval);
const stagingEvents = staged.events.map(parseProductionBaselineAuditEvent);
const retentionControl = process.env.BASELINE_TEST_RETENTION_CONTROL === "1";
function withRetention(observation) {
	if (!retentionControl) return observation;
	const list = observation.find(
		(event) => event.auditID === "event-acceptance-49956852088-list",
	);
	const save = observation.find(
		(event) => event.auditID === "event-acceptance-49956852088-save",
	);
	const raw = structuredClone(list);
	const old = Array.from({ length: 26 }, (_, index) => ({
		name: `deploy-log-${49000000000 + index}-1-plan`,
		namespace: "agent-infra-deploy-logs",
		uid: `f19ee33c-293d-4d63-91b4-${String(index).padStart(12, "0")}`,
		resourceVersion: String(100 + index),
		creationTimestamp: "2026-12-12T00:10:01Z",
		labels: { "agent-infra.agora.io/deploy-log": "true" },
	}));
	raw.responseObject.items.push(...old.map((metadata) => ({ metadata })));
	Object.assign(list, parseProductionBaselineAuditEvent(raw));
	const [removed] = old;
	observation.push(
		parseProductionBaselineAuditEvent({
			...save,
			auditID: "synthetic-retention-delete",
			verb: "delete",
			objectResponse: undefined,
			objectRef: {
				resource: "secrets",
				namespace: removed.namespace,
				name: removed.name,
			},
			requestURI: `/api/v1/namespaces/${removed.namespace}/secrets/${removed.name}`,
			requestReceivedTimestamp: "2026-12-17T02:10:20.000Z",
			stageTimestamp: "2026-12-17T02:10:20.050Z",
			requestObject: {
				apiVersion: "v1",
				kind: "DeleteOptions",
				preconditions: {
					uid: removed.uid,
					resourceVersion: removed.resourceVersion,
				},
			},
			responseStatus: { code: 200 },
		}),
	);
	return observation;
}
const testNames = await syntheticHistoricalScopes(
	fixture.archives.values(),
	snapshot,
);
for (const entries of originalApplyScopes.values()) {
	for (const entry of entries) entry[0] = testNames[entry[0]];
}
const runId = 49732000000;
const dispatch = "e".repeat(40);
const started = "2026-12-17T06:10:00Z";
const planFinished = "2026-12-17T06:13:00Z";
fixture.runs.set(runId, {
	...fixture.runs.get(49325066018),
	id: runId,
	head_sha: dispatch,
	status: "in_progress",
	conclusion: null,
	run_started_at: started,
	created_at: started,
	updated_at: started,
});
const receipt = (phase) => ({
	schemaVersion: 1,
	kind: "agent-infra-production-deploy",
	command: "deploy",
	phase,
	run: { id: String(runId), attempt: "1" },
	executor: { sha: dispatch, dispatchSha: dispatch, relation: "dispatch" },
	sourceSha: "b".repeat(40),
	version: "v0.1.29",
	publication: { runId: 49920000, attempt: 1 },
	steps: [],
});
const env = {
	...process.env,
	APPROVAL_RESULT: "success",
	PLANNED_ARTIFACT_ID: "1234567",
	PLANNED_ARTIFACT_DIGEST: `sha256:${"c".repeat(64)}`,
};
const readAudit = () => {
	try {
		return [
			...(measurement && !mismatchedMode
				? structuredClone(measurement.events)
				: evidence()),
			...structuredClone(stagingEvents),
			...readFileSync(join(root, "audit.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map(JSON.parse),
		];
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return [
			...(measurement && !mismatchedMode
				? structuredClone(measurement.events)
				: evidence()),
			...structuredClone(stagingEvents),
		];
	}
};
const candidateImages = {
	"ghcr.io/agoraio-extensions/agent-infra/platform-worker": `sha256:${"6".repeat(64)}`,
};
const candidateArchive = {
	id: runId + 3100,
	digest: `sha256:${"9".repeat(64)}`,
	run: factoryRun(),
	text: JSON.stringify({
		target: "production",
		sourceSha: "b".repeat(40),
		images: candidateImages,
		writerRun: runId,
		writerAttempt: 1,
		status: "queued",
		prGate: { state: "success" },
		dailyGate: { run: 88, attempt: 1, artifact: 99, validatorSha: dispatch },
	}),
};
function factoryRun() {
	return {
		id: runId,
		repository_id: 1316991471,
		head_repository_id: 1316991471,
		head_branch: "main",
		head_sha: dispatch,
	};
}
const reader = {
	readVerified(run, name, member) {
		if (run === runId && name === "release-candidate-production-1")
			return candidateArchive;
		if (run === runId && name === "deploy-plan-receipt-1")
			return {
				...factoryRun(),
				run: factoryRun(),
				id: 1234567,
				digest: env.PLANNED_ARTIFACT_DIGEST,
				text: JSON.stringify(plan),
			};
		return fixture.artifacts.readVerified(run, name, member);
	},
};
const common = {
	env,
	candidateImages,
	candidatePublication: "a".repeat(64),
	target: {
		verifyRun: String(firstVerify),
		cluster: `c${"a".repeat(32)}`,
		region: "cn-hangzhou",
		sourceSha: "b".repeat(40),
	},
	api: fixture.api,
	reader,
	readSnapshot: async () => ({ ...snapshot, baseline: object() }),
	readAudit: () => ({
		events: addEarlyLogStage(withRetention(readAudit())),
		cluster: `c${"a".repeat(32)}`,
		project: "test-ack-audit",
	}),
	readLogs: () => (measurement ? measurement.sources : sources),
	readRedemptions: () => {
		const records = historicalRedemptionFixture(
			fixture.archives.values(),
			snapshot.installationId,
			true,
		);
		if (retentionControl)
			records.acceptance
				.at(-1)
				.log.deletions.push("synthetic-retention-delete");
		return { ...records, staging: structuredClone(staged.records) };
	},
	readObject: object,
	confirmMain: () => undefined,
	log: () => undefined,
};
const plan = receipt("plan");
fixture.jobs.set(runId, [
	{
		id: 9999,
		name: "Plan",
		status: "in_progress",
		run_id: runId,
		run_attempt: 1,
		head_sha: dispatch,
	},
]);
const withChangedFirstGate = (change) => ({
	...common,
	readRedemptions: () => {
		const records = common.readRedemptions();
		const first = records.decisions.find(
			(decision) => decision.run === 49489674128 && decision.stage === "gate",
		);
		const at = (ms) =>
			new Date(Date.parse(first.receivedAt) + ms).toISOString();
		const child = (domain) =>
			records.operations.find(
				(operation) =>
					operation.request === first.request && operation.domain === domain,
			);
		change(child, at);
		first.receiverTimeline = {
			workerReturnedAt: child("workers").finishedAt,
			platformStartedAt: child("platform").startedAt,
			directoryStartedAt: child("directory").startedAt,
		};
		return records;
	},
});
const badOrder = withChangedFirstGate((child, at) => {
	Object.assign(child("workers"), {
		startedAt: at(500),
		finishedAt: at(1500),
	});
	Object.assign(child("directory"), {
		startedAt: at(1),
		finishedAt: at(250),
	});
});
const reversedChild = withChangedFirstGate((child, at) => {
	const stamp = (part) => at(3_400).replace(".400Z", "." + part + "Z");
	Object.assign(child("directory"), {
		startedAt: stamp("400901"),
		finishedAt: stamp("400899"),
	});
});
const confirmPlan = (input, draft) =>
	runProtectedBaselineConfirmation({
		...input,
		phase: "plan",
		receipt: draft,
	});
if (rejectMeasurement) {
	const reason = mismatchedMode
		? /original successful Apply receipt/u
		: measurementCase === "expired" || measurementCase.startsWith("adoption-")
			? /attempt adoption is unproven or stale/u
			: measurementCase.startsWith("read-")
				? /result read is unbound|result read contradicts|result versions do not form one chain/u
				: /registration exceeds the cap or has a different authorization|registration is not a tail append/u;
	await assert.rejects(confirmPlan(common, plan), reason);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	assert.equal(object().marker, undefined);
	process.exit(0);
}
if (!measured) {
	await assert.rejects(
		confirmPlan(badOrder, receipt("plan")),
		/ordinary gate phase order/u,
	);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	for (const run of gateTimes.keys()) {
		for (const operation of ["diff", "gate"]) {
			const original = originalLogs[run];
			const tampered = original.replace(
				`$ deploy.sh prod ${operation}`,
				`$ deploy.sh prod ${operation} --preflight-pending`,
			);
			const input = {
				...common,
				readLogs() {
					const altered = new Map(sources);
					altered.set(run, {
						...altered.get(run),
						digest: baselineDigest(tampered),
						results: historicalResultWriteBoundary(run, tampered),
					});
					return altered;
				},
			};
			await assert.rejects(
				confirmPlan(input, receipt("plan")),
				/pre-deploy command order/u,
			);
			assert.equal(existsSync(join(root, "patch-submissions")), false);
		}
	}
	for (const suffix of [
		"shell\n$ deploy.sh prod verify",
		"deploy\n$ deploy.sh prod verify",
		"verify --preflight-pending",
	]) {
		const run = 49325066018;
		const output = originalLogs[run].replace("prod verify", "prod " + suffix);
		await assert.rejects(
			confirmPlan(
				{
					...common,
					readLogs() {
						const altered = new Map(sources);
						altered.set(run, {
							...altered.get(run),
							digest: baselineDigest(output),
							successfulCommands: historicalSuccessfulApplyCommands(output),
						});
						return altered;
					},
				},
				receipt("plan"),
			),
			/original successful Deploy\/Verify log/u,
		);
		assert.equal(existsSync(join(root, "patch-submissions")), false);
	}
	for (const gateIndex of [1, 2]) {
		const run = 49325066018;
		const lines = originalLogs[run].split("\n");
		lines[gateIndex] = "$ deploy.sh prod gate";
		const output = lines.join("\n");
		await assert.rejects(
			confirmPlan(
				{
					...common,
					readLogs() {
						return new Map(sources).set(run, {
							...sources.get(run),
							digest: baselineDigest(output),
							successfulCommands: historicalSuccessfulApplyCommands(output),
						});
					},
				},
				receipt("plan"),
			),
			/original successful Deploy\/Verify log/u,
		);
		assert.equal(existsSync(join(root, "patch-submissions")), false);
	}
	const firstResult = (events) =>
		events.find((event) => event.auditID === "event-111");
	for (const auditID of ["event-111", "event-4", "event-3"]) {
		for (const [field, contradiction] of Object.entries({
			apiGroup: "apps",
			apiVersion: "v2",
			subresource: "status",
		})) {
			for (const stage of ["RequestReceived", "ResponseComplete"]) {
				await assert.rejects(
					confirmPlan(
						{
							...common,
							readAudit() {
								const evidence = common.readAudit();
								const event = evidence.events.find(
									(row) => row.auditID === auditID,
								);
								if (stage === "ResponseComplete") {
									event.objectRef[field] = contradiction;
								} else {
									evidence.events.push({
										...event,
										stage,
										responseStatus: undefined,
										objectResponse: undefined,
										resultPublication: undefined,
										objectRef: { ...event.objectRef, [field]: contradiction },
									});
								}
								return evidence;
							},
						},
						receipt("plan"),
					),
					undefined,
					auditID + "/" + field + "/" + stage,
				);
				assert.equal(existsSync(join(root, "patch-submissions")), false);
			}
		}
	}
	const move = (event, timestamp) => {
		event.requestReceivedTimestamp = timestamp;
		event.stageTimestamp = timestamp;
	};
	for (const [label, mutate] of [
		[
			"early UID conflicts with the response",
			(events) => {
				const read = firstResult(events);
				events.push({
					...read,
					stage: "RequestReceived",
					responseStatus: undefined,
					objectResponse: undefined,
					objectRef: { ...read.objectRef, uid: "substituted-uid" },
				});
			},
		],
		[
			"the anchor PATCH's early UID conflicts with its response",
			(events) => {
				const patch = events.find((event) => event.auditID === "event-4");
				events.push({
					...patch,
					stage: "RequestReceived",
					responseStatus: undefined,
					objectResponse: undefined,
					resultPublication: undefined,
					objectRef: { ...patch.objectRef, uid: "wrong" },
				});
			},
		],
		[
			"normal Plan GET after its own final diagnostic",
			(events) => {
				const planLog = events.find((event) => event.auditID === "event-311");
				move(planLog, "2026-12-15T07:38:33.000Z");
				move(
					events.find((event) => event.auditID === "event-310"),
					"2026-12-15T07:38:34Z",
				);
			},
		],
		[
			"Apply writes a Plan diagnostic in its own window",
			(events) => {
				const planLog = events.find((event) => event.auditID === "event-311");
				events.push({
					...planLog,
					auditID: "extra-plan-save",
					requestReceivedTimestamp: "2026-12-15T07:49:01Z",
					stageTimestamp: "2026-12-15T07:49:01Z",
				});
			},
		],
		[
			"two successful result mutations reuse one CAS predecessor",
			(events) => {
				const earlier = resultRequest(
					49325066018,
					908,
					"2026-12-14T16:39:00Z",
					{
						version: "399",
					},
				);
				events.push(earlier);
			},
		],
		[
			"early version conflicts with the response",
			(events) => {
				const read = firstResult(events);
				events.push({
					...read,
					stage: "RequestReceived",
					responseStatus: undefined,
					objectResponse: undefined,
					objectRef: { ...read.objectRef, resourceVersion: "401" },
				});
			},
		],
		[
			"the response precedes receipt within the same millisecond",
			(events) => {
				const read = firstResult(events);
				read.requestReceivedTimestamp = "2026-12-15T07:48:13.000900Z";
				read.stageTimestamp = "2026-12-15T07:48:13.000100Z";
			},
		],
		[
			"credential ID cannot repair a conflicting explicit run binding",
			(events) => {
				const save = events.find((event) => event.auditID === "event-0");
				save.user.extra["authentication.kubernetes.io/credential-id"] = [
					"JTI=fixture",
				];
				save.user.extra["agent-infra.agora.io/github-run-id"] = ["49489674128"];
			},
		],
		[
			"credential ID cannot repair a conflicting explicit attempt binding",
			(events) => {
				const save = events.find((event) => event.auditID === "event-0");
				save.user.extra["authentication.kubernetes.io/credential-id"] = [
					"JTI=fixture",
				];
				save.user.extra["agent-infra.agora.io/github-run-attempt"] = ["2"];
			},
		],
		[
			"Apply log save is not within its exact frozen step",
			(events) =>
				move(
					events.find((event) => event.auditID === "event-3"),
					"2026-12-15T07:55:49.000001Z",
				),
		],
		[
			"anchor log save is not within its exact frozen step",
			(events) =>
				move(
					events.find((event) => event.auditID === "event-0"),
					"2026-12-14T17:25:46.000999Z",
				),
		],
		[
			"the Apply log's early UID conflicts with its response",
			(events) => {
				const save = events.find((event) => event.auditID === "event-3");
				delete save.objectRef.uid;
				events.push({
					...save,
					stage: "RequestReceived",
					responseStatus: undefined,
					objectResponse: undefined,
					objectRef: { ...save.objectRef, uid: "different" },
				});
			},
		],
		[
			"the Plan log is relocated to the Apply window",
			(events) =>
				move(
					events.find((event) => event.auditID === "event-311"),
					"2026-12-15T07:48:12Z",
				),
		],
		[
			"the successful anchor published after Helm creation",
			(events) =>
				move(
					events.find((event) => event.auditID === "event-4"),
					"2026-12-14T16:43:00Z",
				),
		],
		[
			"the successful anchor published after saving the log",
			(events) =>
				move(
					events.find((event) => event.auditID === "event-4"),
					"2026-12-14T17:24:01Z",
				),
		],
		[
			"an earlier writer claims the same result version",
			(events) => {
				events.push({
					...resultRequest(49325066018, 903, "2026-12-14T16:39:00Z"),
					user: { username: "other-result-writer" },
				});
			},
		],
		[
			"the anchor record lacks a merge PATCH result binding",
			(events) => {
				delete events.find((event) => event.auditID === "event-4")
					.resultPublication;
			},
		],
		[
			"the original log operation is a delete",
			(events) => {
				events.find((event) => event.auditID === "event-3").verb = "delete";
			},
		],
		[
			"a different writer modifies the same log",
			(events) => {
				const saved = events.find((event) => event.auditID === "event-3");
				events.push({
					...saved,
					auditID: "other-log-writer",
					user: { username: "other-log-writer" },
					requestReceivedTimestamp: "2026-12-15T07:49:01Z",
					stageTimestamp: "2026-12-15T07:49:01Z",
				});
			},
		],
		[
			"the normal Plan read and its terminal cross the Apply step",
			(events) => {
				events.find((event) => event.auditID === "event-310").stageTimestamp =
					"2026-12-15T07:46:40Z";
			},
		],
		[
			"the Plan request lacks native run identity",
			(events) => {
				delete events.find((event) => event.auditID === "event-310").user.extra;
			},
		],
	]) {
		await assert.rejects(
			confirmPlan(
				{
					...common,
					readAudit() {
						const evidence = common.readAudit();
						mutate(evidence.events);
						return evidence;
					},
				},
				receipt("plan"),
			),
			undefined,
			label,
		);
		assert.equal(existsSync(join(root, "patch-submissions")), false, label);
	}
	const overlappingRead = {
		...common,
		readAudit() {
			const evidence = common.readAudit();
			move(firstResult(evidence.events), "2026-12-15T07:48:10.001Z");
			return evidence;
		},
		readRedemptions() {
			const evidence = common.readRedemptions();
			const redeemed = evidence.decisions.find(
				(row) =>
					row.run === 49489674128 &&
					row.request.startsWith("redeem-") &&
					row.status === 200,
			);
			redeemed.finishedAt = "2026-12-15T07:48:10Z";
			return evidence;
		},
	};
	await assert.rejects(
		confirmPlan(overlappingRead, receipt("plan")),
		/preparation and publication reads/u,
	);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	const unexpectedStep = {
		...common,
		reader: {
			readVerified(run, name, member) {
				const artifact = common.reader.readVerified(run, name, member);
				if (run !== 49489674128 || name !== "deploy-apply-receipt-1")
					return artifact;
				const payload = JSON.parse(artifact.text);
				payload.steps.splice(1, 0, { name: "accept", exitCode: 0 });
				return { ...artifact, text: JSON.stringify(payload) };
			},
		},
	};
	await assert.rejects(
		confirmPlan(unexpectedStep, receipt("plan")),
		/original Apply commands/u,
	);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	const incompleteMeasurement = {
		...common,
		reader: {
			readVerified(run, name, member) {
				const artifact = common.reader.readVerified(run, name, member);
				if (run !== 49325066018 || name !== "deploy-apply-receipt-1")
					return artifact;
				const payload = JSON.parse(artifact.text);
				payload.preflight = "measured";
				payload.steps = [
					"gate",
					"gate",
					"template preflight",
					"diff",
					"gate",
					"gate",
					"deploy",
					"verify",
				].map((name) => ({ name, exitCode: 0 }));
				return { ...artifact, text: JSON.stringify(payload) };
			},
		},
	};
	await assert.rejects(
		confirmPlan(incompleteMeasurement, receipt("plan")),
		/successful Apply receipt/u,
	);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
}
await confirmPlan(common, plan);
assert.ok(
	plan.baselinePlan,
	"the real Plan path must freeze the verified baseline",
);
plan.passed = true;
plan.approval = {
	required: true,
	reasons: ["production-baseline-confirmation"],
};
fixture.runs.get(runId).updated_at = "2026-12-17T06:18:01Z";
fixture.approvals.set(runId, [
	{
		state: "approved",
		user: { id: 1 },
		environments: [{ id: 19, name: "production-approval" }],
		comment: "",
	},
]);

fixture.jobs.set(
	runId,
	[
		["Plan", planFinished],
		["candidate / candidate", "2026-12-17T06:16:00Z"],
		["Approve", "2026-12-17T06:17:00Z"],
		["Apply", null],
	].map(([name, ended], index) => ({
		id: 9999 + index,
		name,
		run_id: runId,
		head_sha: dispatch,
		run_attempt: 1,
		status: ended ? "completed" : "in_progress",
		conclusion: ended ? "success" : null,
		completed_at: ended,
		started_at: ended || "2026-12-17T06:18:00Z",
		steps:
			name === "Plan"
				? ["Plan", "Upload plan receipt"].map((step) => ({
						name: step,
						status: "completed",
						conclusion: "success",
						started_at: ended,
						completed_at: ended,
					}))
				: name === "candidate / candidate"
					? [
							"Admit release from its verified manifests",
							"Upload Release Candidate",
						].map((step) => ({
							name: step,
							status: "completed",
							conclusion: "success",
							started_at: ended,
							completed_at: ended,
						}))
					: name === "Approve"
						? [
								{
									name: "Record approval",
									status: "completed",
									conclusion: "success",
									started_at: ended,
									completed_at: ended,
								},
							]
						: name === "Apply"
							? [
									{
										name,
										status: "in_progress",
										started_at: "2026-12-17T06:18:00Z",
									},
								]
							: [],
	})),
);
const second = addIndependentVerification(fixture, {
	id: firstVerify + 101,
	started: "2026-12-17T06:14:00Z",
	ended: "2026-12-17T06:15:00Z",
	baselineSnapshot: snapshot,
});
assert.notEqual(second, firstVerify);
let afterMain = false;
const nativeJobChange = (selectedRun, jobName, transform) => ({
	...common,
	api(path, flags) {
		const original = fixture.api(path, flags);
		return path === `actions/runs/${selectedRun}/attempts/1/jobs?per_page=100`
			? original.map((page) => ({
					...page,
					jobs: page.jobs.map((job) =>
						job.name === jobName ? transform(job) : job,
					),
				}))
			: original;
	},
});
if (measurement) {
	for (const mutate of [
		(events) =>
			events.splice(
				events.findIndex((event) => event.auditID === "event-600"),
				1,
			),
		(events) =>
			events
				.find((event) => event.auditID === "event-604")
				.measurementLedger.attempts.pop(),
		(events) => {
			events.find(
				(event) => event.auditID === "event-604",
			).measurementLedger.previousVersion = "389";
		},
		(events) => {
			events.find((event) => event.auditID === "event-609").resultBytes =
				"f".repeat(64);
		},
	]) {
		await assert.rejects(
			runProtectedBaselineConfirmation({
				...common,
				phase: "apply",
				plan,
				receipt: receipt("apply"),
				readAudit() {
					const observed = common.readAudit();
					mutate(observed.events);
					return observed;
				},
			}),
		);
		assert.equal(existsSync(join(root, "patch-submissions")), false);
	}
	const measuredApply = receipt("apply");
	await runProtectedBaselineConfirmation({
		...common,
		phase: "apply",
		plan,
		receipt: measuredApply,
	});
	assert.equal(measuredApply.baselineConsumption.state, "consumed");
	assert.equal(
		readFileSync(join(root, "patch-submissions"), "utf8"),
		"PATCH\n",
	);
	process.exit(0);
}
for (const [invalid, message] of [
	[badOrder, /ordinary gate phase order/u],
	[reversedChild, /no terminal record/u],
	[
		nativeJobChange(runId, "Approve", (job) => ({ ...job, id: undefined })),
		/Apply approval unbound/u,
	],
	[
		nativeJobChange(second, "Plan", (job) => ({ ...job, id: undefined })),
		/Verify Jobs unbound/u,
	],
	[
		nativeJobChange(runId, "Approve", (job) => ({
			...job,
			steps: job.steps.map((step) => ({ ...step, conclusion: "skipped" })),
		})),
		/execution step unbound/u,
	],
	[
		{
			...common,
			confirmMain() {
				afterMain = true;
			},
			reader: {
				readVerified(id, name, member) {
					const source = reader.readVerified(id, name, member);
					return afterMain && id === runId && name === "deploy-plan-receipt-1"
						? { ...source, id: source.id + 20 }
						: source;
				},
			},
		},
		/production original artifact unbound/u,
	],
	[{ ...common, env: { ...env, APPROVAL_RESULT: "skipped" } }, /approval/u],
	[
		{
			...common,
			readSnapshot: async () => ({ ...snapshot, clusterUid: "replacement" }),
		},
		/current baseline/u,
	],
	[
		{ ...common, target: { ...common.target, cluster: `c${"b".repeat(32)}` } },
		/assigned cluster/u,
	],
	[
		{
			...common,
			readAudit: () => ({
				...common.readAudit(),
				project: "replaced-audit-project",
			}),
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			readAudit: () => {
				const observation = common.readAudit();
				const resultRead = observation.events.find(
					(event) =>
						event.verb === "get" &&
						event.objectRef.name === "production-preflight-results",
				);
				resultRead.requestReceivedTimestamp = "2026-12-15T07:47:49Z";
				return observation;
			},
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			reader: {
				readVerified: (run, name, member) => {
					const artifact = fixture.artifacts.readVerified(run, name, member);
					return run === firstVerify
						? { ...artifact, id: artifact.id + 1 }
						: artifact;
				},
			},
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			reader: {
				readVerified: (run, name, member) => {
					const artifact = fixture.artifacts.readVerified(run, name, member);
					return run === firstVerify
						? { ...artifact, digest: `sha256:${"8".repeat(64)}` }
						: artifact;
				},
			},
		},
		/frozen Plan/u,
	],
	[
		{
			...common,
			api: (path, flags) => {
				const response = fixture.api(path, flags);
				return path === `actions/runs/${runId}/attempts/1/jobs?per_page=100`
					? response.map((page) => ({
							...page,
							jobs: page.jobs.map((job) =>
								job.name === "Plan" ? { ...job, id: job.id + 77 } : job,
							),
						}))
					: response;
			},
		},
		/frozen Plan/u,
	],
]) {
	await assert.rejects(
		runProtectedBaselineConfirmation({
			...invalid,
			phase: "apply",
			plan,
			receipt: receipt("apply"),
		}),
		message,
	);
	assert.equal(object().marker, undefined);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	assert.equal(
		readAudit().filter((event) =>
			event.requestURI.includes("fieldManager=production-baseline"),
		).length,
		0,
	);
}
const historicalRuns = [...gateTimes.keys()];
const resultCases = [
	...Array.from({ length: 7 }, (_, index) =>
		[2, 1, 0].map((bit) => ((index + 1) & (1 << bit) ? 200 : 0)),
	),
	...[200, 409, 422].flatMap((left) =>
		[200, 409, 422].map((right) => [0, left, right]),
	),
];
for (const cases of resultCases) {
	await assert.rejects(
		runProtectedBaselineConfirmation({
			...common,
			phase: "apply",
			plan,
			receipt: receipt("apply"),
			readAudit: () => {
				const observation = common.readAudit();
				for (const [index, code] of cases.entries()) {
					if (code)
						observation.events.push(
							resultRequest(
								historicalRuns[index],
								200 + index,
								new Date(
									gateTimes.get(historicalRuns[index]) + 14_000,
								).toISOString(),
								{ code },
							),
						);
				}
				return observation;
			},
		}),
		/historical preflight result mutation|additional write/u,
	);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	assert.equal(object().marker, undefined);
}
for (const mutate of [
	(events) =>
		events.splice(
			events.findIndex((event) => event.auditID === "event-111"),
			1,
		),
	(events) => {
		events.find((event) => event.auditID === "event-111").requestURI +=
			"?resourceVersion=0";
	},
	(events) => {
		delete events.find((event) => event.auditID === "event-111").objectResponse;
	},
	(events) => {
		events.find(
			(event) => event.auditID === "event-111",
		).objectResponse.resourceVersion = "401";
	},
	(events) => {
		events.find((event) => event.auditID === "event-111").objectResponse.uid =
			"another-uid";
	},
	(events) => {
		events.find((event) => event.auditID === "event-111").stage =
			"RequestReceived";
	},
	(events) => {
		const later = events.find((event) => event.auditID === "event-111");
		later.requestReceivedTimestamp = later.stageTimestamp =
			"2026-12-15T07:47:52Z";
	},
	(events) => {
		const later = events.find((event) => event.auditID === "event-111");
		later.user.extra["agent-infra.agora.io/github-run-id"] = ["49666752955"];
	},
]) {
	await assert.rejects(
		runProtectedBaselineConfirmation({
			...common,
			phase: "apply",
			plan,
			receipt: receipt("apply"),
			readAudit: () => {
				const observation = common.readAudit();
				mutate(observation.events);
				return observation;
			},
		}),
		/historical receipt lookup|historical preflight result read|preflight preparation and publication/u,
	);
	assert.equal(existsSync(join(root, "patch-submissions")), false);
	assert.equal(object().marker, undefined);
}
const apply = receipt("apply");
const postClaimDrift = process.env.BASELINE_TEST_POST_CLAIM_DRIFT;
const claimed = () => !!object().marker;
if (postClaimDrift) {
	let acceptanceReads = 0;
	let postClaimAuditReads = 0;
	let applyAuditReads = 0;
	const applyAction = runProtectedBaselineConfirmation({
		...common,
		phase: "apply",
		plan,
		receipt: apply,
		api: (path, flags) => {
			const result = fixture.api(path, flags);
			if (!claimed()) return result;
			if (
				postClaimDrift === "extra-verify" &&
				path === "actions/workflows/deploy-production.yml/runs?per_page=100"
			) {
				if (!fixture.runs.has(second + 1))
					addIndependentVerification(fixture, {
						id: second + 1,
						started: "2026-12-17T06:13:20Z",
						ended: "2026-12-17T06:13:45Z",
						baselineSnapshot: snapshot,
					});
				return fixture.api(path, flags);
			}
			if (
				postClaimDrift === "apply-job" &&
				path === `actions/runs/${runId}/attempts/1/jobs?per_page=100`
			)
				return result.map((page) => ({
					...page,
					jobs: page.jobs.map((job) =>
						job.name === "Apply" ? { ...job, id: job.id + 500 } : job,
					),
				}));
			if (
				postClaimDrift === "approver" &&
				path === `actions/runs/${runId}/approvals`
			)
				return result.map((review) => ({ ...review, user: { id: 2 } }));
			return result;
		},
		reader: {
			readVerified(run, name, member) {
				const result = reader.readVerified(run, name, member);
				if (!claimed()) return result;
				if (run === runId && name === "deploy-plan-receipt-1") {
					if (postClaimDrift === "plan-zip")
						return {
							...result,
							id: result.id + 20,
							digest: `sha256:${"a".repeat(64)}`,
						};
					if (postClaimDrift === "plan-missing") return undefined;
				}
				if (postClaimDrift === "first-verify-id" && run === firstVerify)
					return { ...result, id: result.id + 20 };
				if (postClaimDrift === "first-verify-zip" && run === firstVerify)
					return { ...result, digest: `sha256:${"b".repeat(64)}` };
				if (postClaimDrift === "second-verify-id" && run === second)
					return { ...result, id: result.id + 20 };
				return result;
			},
		},
		readAudit() {
			const observation = common.readAudit();
			applyAuditReads++;
			if (claimed()) postClaimAuditReads += 1;
			if (
				(postClaimDrift === "staging-read-before-claim" &&
					applyAuditReads === 2) ||
				(postClaimDrift === "staging-read-at-claim" &&
					postClaimAuditReads === 1)
			) {
				const id = "staging-176-source-after";
				const original = structuredClone(
					staged.events.find((event) => event.auditID === id),
				);
				if (postClaimDrift === "staging-read-before-claim") {
					original.auditID += "-additional";
					original.objectRef = undefined;
					original.requestReceivedTimestamp = "2026-12-17T06:17:12.000Z";
					original.stageTimestamp = "2026-12-17T06:17:12.050Z";
					original.responseObject.metadata.uid =
						"71e513ae-6108-4d9a-ab8f-fdeca16f5ad5";
					observation.events.push(parseProductionBaselineAuditEvent(original));
				} else {
					original.responseObject.data.release = Buffer.from(
						"other retained payload",
					).toString("base64");
					const index = observation.events.findIndex(
						(event) => event.auditID === id,
					);
					observation.events[index] =
						parseProductionBaselineAuditEvent(original);
				}
			}
			if (postClaimDrift === "audit-split" && postClaimAuditReads === 1)
				observation.project = "another-audit-project";
			if (
				["audit-split", "audit-vanished"].includes(postClaimDrift) &&
				postClaimAuditReads >= 2
			)
				observation.events = observation.events.filter(
					(event) => event.auditID !== "9eeff7b7-0860-465f-ad78-4ffbb9791e03",
				);
			if (postClaimDrift === "late-migration" && claimed()) {
				observation.events.push({
					auditID: "late-directory-migration",
					stage: "ResponseComplete",
					verb: "create",
					requestURI: "/apis/batch/v1/namespaces/agent-infra/jobs",
					user: {
						username: "system:serviceaccount:agent-infra:another-executor",
					},
					requestReceivedTimestamp: "2026-12-17T05:30:00Z",
					stageTimestamp: "2026-12-17T05:30:01Z",
					responseStatus: { code: 201 },
					objectRef: {
						resource: "jobs",
						namespace: "agent-infra",
						name: "agent-infra-directory-migration",
					},
				});
			}
			if (postClaimDrift === "acceptance-log-deletion" && claimed()) {
				const save = observation.events.find(
					(event) => event.auditID === "event-acceptance-49956852088-save",
				);
				observation.events.push({
					...save,
					auditID: "synthetic-late-log-delete",
					verb: "delete",
					user: { username: "another-writer" },
				});
			}
			if (postClaimDrift === "acceptance-audit-multivalue") {
				observation.events
					.find(
						(event) => event.auditID === "event-acceptance-49956852088-save",
					)
					.user.extra["agent-infra.agora.io/github-run-id"].unshift(
						"49956777777",
					);
			}
			if (postClaimDrift === "acceptance-log-dry-run")
				observation.events.find(
					(event) => event.auditID === "event-acceptance-49956852088-save",
				).requestURI += "&dryRun=All";
			if (postClaimDrift === "acceptance-log-page")
				observation.events.find(
					(event) => event.auditID === "event-acceptance-49956852088-list",
				).requestURI += "&limit=1&continue=previous";
			const save = observation.events.find(
				(event) => event.auditID === "event-acceptance-49956852088-save",
			);
			const list = observation.events.find(
				(event) => event.auditID === "event-acceptance-49956852088-list",
			);
			if (postClaimDrift === "staging-entire-batch-missing")
				observation.events = observation.events.filter(
					(event) => !event.auditID.startsWith("staging-"),
				);
			if (postClaimDrift === "staging-reservation-missing")
				observation.events = observation.events.filter(
					(event) => event.auditID !== "staging-176-create",
				);
			if (postClaimDrift === "staging-kept-read-missing")
				observation.events = observation.events.filter(
					(event) => event.auditID !== "staging-169-target-after",
				);
			if (postClaimDrift === "staging-kept-after-claim" && claimed())
				observation.events.find(
					(event) => event.auditID === "staging-168-target-after",
				).stagingHistory.response.resourceVersion = "after-consumption";
			if (postClaimDrift === "staging-replacement-wrong-rv")
				observation.events.find(
					(event) => event.auditID === "staging-176-update",
				).stagingHistory.request.resourceVersion = "stale-reservation";
			if (postClaimDrift === "staging-out-of-approval") {
				const accepted = observation.events.find(
					(event) => event.auditID === "staging-176-update",
				);
				observation.events.push({
					...accepted,
					auditID: "unapproved-repeat-staged-update",
				});
			}
			if (postClaimDrift === "acceptance-filtered-log-list")
				list.requestURI += "&fieldSelector=metadata.name%3Dunrelated";
			if (postClaimDrift === "acceptance-untagged-protected-delete")
				observation.events.push({
					...save,
					auditID: "unattributed-protected-delete",
					verb: "delete",
					requestURI: save.requestURI
						.split("?")[0]
						.replace("49956852088", "49956852087"),
					objectRef: undefined,
					objectResponse: undefined,
					user: { username: save.user.username },
				});
			const historicalLogMeta = (number) => ({
				name: `deploy-log-${49000000000 + number}-1-plan`,
				namespace: "agent-infra-deploy-logs",
				uid: `aaac0000-0000-4000-8000-${String(number).padStart(12, "0")}`,
				resourceVersion: String(200 + number),
				creationTimestamp: "2026-12-12T00:10:01Z",
				labels: { "agent-infra.agora.io/deploy-log": "true" },
			});
			if (postClaimDrift === "acceptance-previous-log-replaced") {
				const raw = structuredClone(list);
				raw.responseObject.items[0].metadata.uid =
					"aaac0000-0000-4000-8000-000000000009";
				raw.responseObject.items[0].metadata.resourceVersion = "219";
				Object.assign(list, parseProductionBaselineAuditEvent(raw));
			}
			if (postClaimDrift === "acceptance-fallback-before-primary") {
				list.requestReceivedTimestamp = "2026-12-17T02:10:20.000Z";
				list.stageTimestamp = "2026-12-17T02:10:20.050Z";
			}
			if (
				[
					"acceptance-retention-above-limit",
					"acceptance-retention-leading-zero",
				].includes(postClaimDrift)
			) {
				const raw = structuredClone(list);
				const additional = Array.from({ length: 26 }, (_, i) => ({
					metadata: historicalLogMeta(i),
				}));
				if (postClaimDrift === "acceptance-retention-leading-zero")
					additional[0].metadata.name = "deploy-log-01-0-plan";
				raw.responseObject.items.push(...additional);
				Object.assign(list, parseProductionBaselineAuditEvent(raw));
			}
			if (
				postClaimDrift === "acceptance-log-inventory-after-claim" &&
				claimed()
			) {
				const raw = structuredClone(list);
				raw.responseObject.items.push({
					metadata: historicalLogMeta(35),
				});
				Object.assign(list, parseProductionBaselineAuditEvent(raw));
			}
			applyNativeAuditVariant(
				postClaimDrift,
				observation.events,
				staged.records,
			);
			return observation;
		},
		readRedemptions() {
			const records = common.readRedemptions();
			applyNativeReadbackVariant(postClaimDrift, records);
			acceptanceReads++;
			if (postClaimDrift === "staging-entire-batch-missing")
				records.staging = [];
			if (postClaimDrift === "acceptance-before-claim" && acceptanceReads === 2)
				records.acceptance.at(-1).operations = records.acceptance
					.at(-1)
					.operations.slice(1);
			if (postClaimDrift === "acceptance-after-claim" && claimed())
				records.acceptance.at(-1).operations[0].completedAt =
					"2026-12-17T07:00:00Z";
			if (postClaimDrift === "acceptance-template-missing")
				records.acceptance
					.at(-1)
					.operations.find(
						(operation) =>
							operation.source === "worker" && operation.template === "claude",
					).result = "failed";
			const row = records.acceptance.at(-1);
			const previous = records.acceptance.at(-2);
			if (postClaimDrift === "acceptance-fallback-before-primary")
				row.log.lists.reverse();
			if (
				postClaimDrift === "acceptance-contradictory-worker" ||
				postClaimDrift === "acceptance-late-platform"
			) {
				const worker = previous.operations.find(
					(operation) =>
						operation.source === "worker" && operation.result === "passed",
				);
				if (postClaimDrift === "acceptance-contradictory-worker") {
					const conflict = {
						...worker,
						id: "synthetic-conflicting-worker",
						result: "failed",
					};
					previous.operations.push(conflict);
					previous.requests
						.find((request) => request.id === worker.parent)
						.children.push(conflict.id);
				} else {
					const platform = previous.operations.find(
						(operation) =>
							operation.source === "platform-db" &&
							operation.executionRef === worker.executionRef,
					);
					Object.assign(platform, {
						startedAt: "2026-12-17T05:00:00.000Z",
						committedAt: "2026-12-17T05:00:00.500Z",
						completedAt: "2026-12-17T05:00:01.000Z",
					});
				}
			}
			if (postClaimDrift === "acceptance-principal-stop-unknown") {
				const unopened = records.acceptance[1];
				delete unopened.principalBoundary;
				unopened.requests = [
					{
						...row.requests[0],
						run: unopened.run,
						status: 403,
						terminal: "rejected",
						startedAt: "2026-12-15T04:24:17Z",
						completedAt: "2026-12-15T04:24:18Z",
						children: [],
					},
				];
			}
			if (postClaimDrift === "acceptance-four-202") {
				previous.requests = previous.requests.filter((request) =>
					["claude", "pi"].includes(request.template),
				);
				previous.operations = previous.operations.filter((operation) =>
					["claude", "pi"].includes(operation.template),
				);
			}
			if (postClaimDrift === "acceptance-cross-run-request")
				row.requests[0].id = previous.requests[0].id;
			if (postClaimDrift === "acceptance-cross-run-operation") {
				row.operations[0].id = previous.operations[0].id;
				row.requests[0].children[0] = row.operations[0].id;
			}
			if (postClaimDrift === "acceptance-claim-after-plan")
				row.requests[0].completedAt = "2026-12-17T02:23:52Z";
			if (postClaimDrift === "acceptance-success-after-plan") {
				const worker = previous.operations.find(
					(operation) =>
						operation.source === "worker" && operation.result === "passed",
				);
				Object.assign(worker, {
					startedAt: "2026-12-17T05:00:00.000Z",
					resultObservedAt: "2026-12-17T05:00:00.500Z",
					completedAt: "2026-12-17T05:00:01.000Z",
				});
			}
			if (postClaimDrift === "acceptance-missing-worker-observation")
				delete previous.operations.find(
					(operation) =>
						operation.source === "worker" && operation.result === "passed",
				).resultObservedAt;
			if (postClaimDrift === "acceptance-success-without-transaction")
				row.operations.find(
					(operation) =>
						operation.source === "platform-db" &&
						operation.template === "claude",
				).terminal = "rejected";
			if (postClaimDrift === "acceptance-principal-stop-after-save") {
				const boundary = records.acceptance[1].principalBoundary;
				Object.assign(boundary.requests[0], {
					startedAt: "2026-12-15T04:24:24Z",
					completedAt: "2026-12-15T04:24:25Z",
				});
				boundary.command.completedAt = "2026-12-15T04:24:26Z";
			}
			return records;
		},
	});
	await assert.rejects(
		applyAction,
		postClaimDrift === "late-migration"
			? /Job creation/u
			: /changed (?:at consumption|after (?:consumption|initial confirmation))|native production Plan|production original artifact|independent post-Plan production Verify|audit source changed|consumption audit unavailable|downstream operation|protected log changed|protected log and retention coverage|protected log creation time|audit identity conflicts|observed subjects or templates|template request coverage|closed terminal outcome|unexplained protected mutation|principal (stop|readback)|unattributed protected log|database transaction|staging history|receiver (decision|status) conflicts|redemption is not bound|contradictory terminal state|original replica (discovery|readback)|independent database or worker coverage/u,
	);
	const stoppedBeforeClaim = [
		"acceptance-before-claim",
		"acceptance-audit-multivalue",
		"acceptance-template-missing",
		"acceptance-principal-stop-unknown",
		"acceptance-four-202",
		"acceptance-cross-run-request",
		"acceptance-cross-run-operation",
		"acceptance-claim-after-plan",
		"acceptance-log-dry-run",
		"acceptance-log-page",
		"acceptance-success-after-plan",
		"acceptance-missing-worker-observation",
		"acceptance-success-without-transaction",
		"acceptance-principal-stop-after-save",
		"acceptance-filtered-log-list",
		"acceptance-untagged-protected-delete",
		"acceptance-previous-log-replaced",
		"acceptance-fallback-before-primary",
		"acceptance-retention-above-limit",
		"acceptance-retention-leading-zero",
		"acceptance-contradictory-worker",
		"acceptance-late-platform",
		"staging-entire-batch-missing",
		"staging-reservation-missing",
		"staging-kept-read-missing",
		"staging-replacement-wrong-rv",
		"staging-out-of-approval",
		"staging-read-before-claim",
		...nativeAuditVariants,
		...nativeReadbackVariants,
	].includes(postClaimDrift);
	assert.equal(
		apply.baselineConsumption?.state,
		postClaimDrift === "audit-split" || stoppedBeforeClaim
			? undefined
			: "consumed",
	);
	assert.equal(
		readAudit().filter(
			(event) =>
				event.verb === "patch" &&
				event.requestURI.includes("fieldManager=production-baseline"),
		).length,
		stoppedBeforeClaim ? 0 : 1,
	);
	if (postClaimDrift === "staging-read-at-claim") {
		assert.equal(postClaimAuditReads, 1);
		assert.equal(acceptanceReads, 2);
	}
	process.exit(0);
}
const consumed = await runProtectedBaselineConfirmation({
	...common,
	phase: "apply",
	plan,
	receipt: apply,
});
assert.equal(apply.baselineConsumption.state, "consumed");
assert.deepEqual(consumed, object());
assert.equal(readFileSync(join(root, "patch-submissions"), "utf8"), "PATCH\n");
await assert.rejects(
	runProtectedBaselineConfirmation({
		...common,
		phase: "apply",
		plan,
		receipt: receipt("apply"),
	}),
	/current baseline/u,
);
assert.equal(
	readAudit().filter((event) =>
		event.requestURI.includes("fieldManager=production-baseline"),
	).length,
	1,
);
