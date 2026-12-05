import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	createPreflightAttemptStore,
	measurementTupleKey,
} from "../deploy/ack/preflight-attempts.ts";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { recordProtectedLegacyCutover } from "../deploy/ack/production-preflight-cutover.ts";
import {
	projectProductionMeasurement,
	protectedRuntimeAuthorization,
} from "../deploy/ack/production-template-measurement.ts";
import { observeOriginalMeasurement } from "../deploy/ack/production-template-readback.ts";
import {
	createProtectedPreflightSubmit,
	requireProtectedRuntimeV4,
} from "../deploy/ack/template-preflight-submit.ts";

const tuple = {
	schemaVersion: 1,
	clusterUid: "cluster-1",
	namespaceUid: "namespace-1",
	installationId: "installation-1",
	templateId: "codex",
	purpose: "capacity-and-model",
	appSource: "a".repeat(40),
	imageDigest: `sha256:${"b".repeat(64)}`,
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	agentCompute: "eci",
	sessionCompute: "acs",
	resourceHash: "c".repeat(64),
	budgetHash: "d".repeat(64),
	configurationHash: "e".repeat(64),
};

test("measurement eligibility follows effective Relay, placement and PVC settings", () => {
	const job = {
		namespace: "agent-infra",
		sourceCommit: tuple.appSource,
		imageDigest: tuple.imageDigest,
		templateId: tuple.templateId,
		driver: tuple.driver,
		protocol: tuple.protocol,
		transport: tuple.transport,
		configurationRevision: "test-revision",
		runtimeConfigVersion: "test-runtime",
		modelId: "test-model",
		modelOptionId: "test:model",
		reasoningLevel: "high",
		approvedRelayOrigin: "https://relay.example.test",
	};
	const policy = {
		resourceProfileRef: "tiny",
		resources: {
			requests: { cpu: "1", memory: "1Gi" },
			limits: { cpu: "1", memory: "1Gi" },
		},
		storageSize: "20Gi",
		storageClassName: "approved-class-a",
	};
	const key = (input, resourcePolicy = policy) =>
		measurementTupleKey(
			projectProductionMeasurement(input, tuple, resourcePolicy),
		);
	assert.equal(
		key(job),
		key({ ...job, approvedRelayOrigin: "https://relay.example.test/" }),
	);
	assert.equal(
		key(job),
		key({
			...job,
			expectedNodePrefix: "virtual-kubelet-",
			expectedReply: "READY",
		}),
	);
	assert.notEqual(
		key(job),
		key(job, { ...policy, storageClassName: "approved-class-b" }),
	);
});

const origin = {
	run: "123",
	attempt: "1",
	planSha256: "1".repeat(64),
	approvalRef: "application-approval-1",
	principalRef: "production-deployer",
	authorizationRevision: "production-auth-1",
	validationId: "validation-1",
	evidenceRef: "run-123-attempt-1",
};

const cutover = {
	boundaryRef: "preflight-authority-1",
	evidenceSha256: "f".repeat(64),
};

test("the fixed Pod projects an original cancelled operation without its submit key", (t) => {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "preflight-original-observation-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const tool = {
		sourceSha: "1".repeat(40),
		treeSha: "2".repeat(40),
		protocolVersion: 1,
	};
	const operationId = "original-execution";
	const original = {
		podName: "ack-preflight-codex-test",
		podUid: "pod-1",
		operationId,
		validationSessionId: "session-1",
		requestDigest: "4".repeat(64),
	};
	const podInputs = {
		podName: original.podName,
		podUid: original.podUid,
		secretUid: "input-secret-1",
		publicKey: "validation-public-key",
		configuration: JSON.stringify({ configVersion: "observed-runtime-config" }),
		dataDirectory: "/var/lib/agent-runtime",
	};
	const recovery = {
		agentId: "agent-1",
		turnId: "turn-1",
		generation: 1,
		authorizationRecordId: "original-record",
		runtimeOperationDigest: "a".repeat(43),
		authorizationSha256: protectedRuntimeAuthorization(podInputs),
	};
	const hostSessionRef = "original-host-ref";
	const driverRef = "bd8a3268-3280-47ce-aaea-4f6fd8ef2d4b";
	const ledger = {
		schemaVersion: 1,
		sessions: {
			[hostSessionRef]: {
				hostSessionRef,
				nativeSessionRef: `paseo:${driverRef}`,
				agentId: recovery.agentId,
				conversationId: original.validationSessionId,
				sessionGeneration: 1,
				operations: {
					[operationId]: {
						kind: "submit-turn",
						operationId,
						executionId: operationId,
						turnId: recovery.turnId,
						deliveryFence: 1,
						requestDigest: recovery.runtimeOperationDigest,
						state: "resolved",
						result: { outcome: "accepted", status: "running" },
						command: { input: "PRIVATE-SYNTHETIC-UNPROJECTED" },
					},
				},
				executionAuthorities: {
					[operationId]: {
						workerId: "ack-template-validator",
						authorizationRecordId: recovery.authorizationRecordId,
						executionDeliveryFence: 1,
					},
				},
			},
		},
	};
	const journal = join(root, "host.json");
	writeFileSync(journal, JSON.stringify(ledger), { mode: 0o600 });
	const driverDirectory = join(root, "codex-paseo-driver", driverRef);
	mkdirSync(driverDirectory, { recursive: true });
	writeFileSync(
		join(driverDirectory, "state.json"),
		JSON.stringify({
			nativeId: `paseo:${driverRef}`,
			binding: {
				ref: driverRef,
				agentId: recovery.agentId,
				conversationId: original.validationSessionId,
				sessionGeneration: 1,
			},
			turns: [
				{
					executionId: operationId,
					turnId: recovery.turnId,
					configVersion: "observed-runtime-config",
					status: "cancelled",
					text: "PRIVATE-SYNTHETIC-UNPROJECTED",
				},
			],
		}),
	);
	const attempt = {
		origin: { ...origin, tool },
		submission: { actual: { ...original, recovery } },
	};
	const reader = {
		readVerified(run) {
			return {
				digest: `sha256:${origin.planSha256}`,
				run: {
					id: run,
					head_sha: tool.sourceSha,
					head_branch: "main",
					repository_id: 1000,
					head_repository_id: 1000,
				},
				text: JSON.stringify({
					schemaVersion: 1,
					kind: "agent-infra-production-deploy",
					phase: "plan",
					command: "deploy",
					passed: true,
					run: { id: origin.run, attempt: origin.attempt },
					sourceSha: tuple.appSource,
					preflightTool: tool,
					preflightMeasurementKeys: [measurementTupleKey(tuple)],
					approval: { required: true },
				}),
			};
		},
		json(path) {
			if (path.startsWith("actions/workflows/"))
				return { id: 10, path: ".github/workflows/deploy-production.yml" };
			if (!path.endsWith("/jobs"))
				return {
					id: Number(origin.run),
					run_attempt: Number(origin.attempt),
					workflow_id: 10,
					head_sha: tool.sourceSha,
					head_branch: "main",
					event: "workflow_dispatch",
				};
			return {
				jobs: [{ name: "Approve", status: "completed", conclusion: "success" }],
			};
		},
	};
	attempt.origin.approvalRef = `approval-${origin.run}-${origin.attempt}`;
	const env = [
		{
			name: "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
			value: podInputs.publicKey,
		},
		{
			name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
			value: podInputs.configuration,
		},
		{ name: "AGENT_INFRA_RUNTIME_DATA_DIR", value: podInputs.dataDirectory },
		{
			name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
			valueFrom: {
				secretKeyRef: { name: original.podName, key: "service-token" },
			},
		},
	];
	let permitted = true;
	let executions = 0;
	const kubectl = (args) => {
		if (args[0] === "auth") return permitted ? "yes" : "no";
		if (args[0] === "get" && args[1] === "secret") return podInputs.secretUid;
		if (args[0] === "get" && args[1] === "pod")
			return JSON.stringify({
				metadata: {
					name: original.podName,
					uid: original.podUid,
					namespace: "agent-infra",
					labels: {
						"agent-infra.validation-source": tuple.appSource,
						"agent-infra.validation-scope": "isolated-template-real-model",
					},
				},
				spec: {
					containers: [
						{ name: "runtime", image: `app@${tuple.imageDigest}`, env },
					],
				},
				status: {
					containerStatuses: [
						{
							name: "runtime",
							ready: true,
							restartCount: 0,
							imageID: tuple.imageDigest,
						},
					],
				},
			});
		assert.equal(args[0], "exec");
		executions++;
		const observed = execFileSync(
			process.execPath,
			[
				"-e",
				args.at(-2),
				JSON.stringify({ ...JSON.parse(args.at(-1)), directory: root }),
			],
			{ encoding: "utf8" },
		);
		assert.doesNotMatch(observed, /PRIVATE-SYNTHETIC/u);
		return observed;
	};
	assert.deepEqual(
		observeOriginalMeasurement(reader, kubectl, tuple, attempt),
		{ hostSessionRef, status: "cancelled" },
	);
	permitted = false;
	assert.throws(
		() => observeOriginalMeasurement(reader, kubectl, tuple, attempt),
		/PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED/u,
	);
	assert.equal(executions, 1);
});

// This adapter simulates a single Secret and Kubernetes optimistic concurrency.
// The command is run independently for both executor instances in each case.
function secret() {
	const name = "production-preflight-results";
	const object = {
		metadata: { name, uid: "secret-1", resourceVersion: "13" },
		data: {},
	};
	let dropNextPatchResponse = false;
	const request = async (args, input) => {
		assert.equal(args[2], name);
		if (args[0] === "get") return JSON.stringify(object);
		assert.equal(args[0], "patch");
		await new Promise((resolve) => setImmediate(resolve));
		const patch = JSON.parse(input);
		for (const part of patch) {
			if (part.op === "test") {
				const key = part.path.split("/").at(-1);
				if (object.metadata[key] !== part.value) throw new Error("409");
			} else {
				assert.equal(part.path, "/data");
				object.data = part.value;
			}
		}
		object.metadata.resourceVersion = String(
			Number(object.metadata.resourceVersion) + 1,
		);
		if (dropNextPatchResponse) {
			dropNextPatchResponse = false;
			throw new Error("response dropped after commit");
		}
		return JSON.stringify(object);
	};
	return {
		request,
		archive() {
			return unpack(object.data["results.gz"]);
		},
		loseNextPatchResponse() {
			dropNextPatchResponse = true;
		},
	};
}

test("an empty Secret needs legacy reconciliation before either workflow can prepare a measurement", async () => {
	const { request } = secret();
	const workspace = createPreflightAttemptStore(request);
	assert.equal((await workspace.read(tuple)).status, "legacy-unverified");
	assert.equal(
		(await workspace.prepare(tuple, origin)).status,
		"legacy-unverified",
	);
	await workspace.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const next = createPreflightAttemptStore(request);
	const results = await Promise.all([
		workspace.prepare(tuple, origin),
		next.prepare(tuple, {
			...origin,
			run: "124",
			validationId: "validation-2",
		}),
	]);
	assert.deepEqual(results.map(({ status }) => status).sort(), [
		"existing",
		"prepared",
	]);
	const original = results.find(({ status }) => status === "prepared");
	assert.equal(
		(await next.read(tuple)).attempt.reservationRef,
		original.attempt.reservationRef,
	);
});

test("a CAS response loss recovers the committed intent within the same attempt", async () => {
	const fixture = secret();
	const first = createPreflightAttemptStore(fixture.request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	fixture.loseNextPatchResponse();
	const prepared = await first.prepare(tuple, origin);
	assert.equal(prepared.status, "prepared");
	const second = createPreflightAttemptStore(fixture.request);
	assert.equal((await second.prepare(tuple, origin)).status, "existing");
	assert.equal(
		(await second.read(tuple)).attempt.reservationRef,
		prepared.attempt.reservationRef,
	);
});

test("only the original process gets the persisted send transition for its exact Pod and operation", async () => {
	const fixture = secret();
	const first = createPreflightAttemptStore(fixture.request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await first.prepare(tuple, origin);
	const actual = {
		podUid: "pod-1",
		validationSessionId: "session-1",
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
	};
	const another = createPreflightAttemptStore(fixture.request);
	assert.equal(
		(await another.registerSubmission(tuple, attempt.reservationRef, actual))
			.status,
		"existing",
	);
	fixture.loseNextPatchResponse();
	const send = await first.registerSubmission(
		tuple,
		attempt.reservationRef,
		actual,
	);
	assert.equal(send.status, "send");
	assert.deepEqual(
		(await another.read(tuple)).attempt.submission.actual,
		actual,
	);
	assert.equal(
		(await another.registerSubmission(tuple, attempt.reservationRef, actual))
			.status,
		"existing",
	);
	assert.equal(
		(
			await another.registerSubmission(tuple, attempt.reservationRef, {
				...actual,
				podUid: "replacement-pod",
			})
		).status,
		"existing",
	);
});

test("a confirmed failed model attempt retains the original acceptance across workflows", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await first.prepare(tuple, origin);
	const actual = {
		podUid: "pod-1",
		validationSessionId: "session-1",
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
	};
	const { submission } = await first.registerSubmission(
		tuple,
		attempt.reservationRef,
		actual,
	);
	const accepted = {
		hostSessionRef: "original-host-session",
		evidenceSha256: "3".repeat(64),
	};
	await first.recordAcceptance(tuple, submission.ref, accepted);
	const failure = Buffer.from(
		JSON.stringify({
			podUid: "pod-1",
			executionId: "operation-1",
			submitStatus: "failed",
		}),
	);
	const terminal = {
		outcome: "failed",
		evidenceRef: "terminal-failure",
		evidenceSha256: createHash("sha256").update(failure).digest("hex"),
	};
	await first.recordFailureEvidence(
		tuple,
		submission.ref,
		failure.toString("base64"),
	);
	const restarted = createPreflightAttemptStore(request);
	assert.equal(
		(await restarted.prepare(tuple, { ...origin, run: "124" })).status,
		"existing",
	);
	const retained = (await restarted.read(tuple)).attempt.submission;
	assert.deepEqual(retained.accepted, accepted);
	assert.deepEqual(retained.terminal, terminal);
	assert.equal(retained.failure, failure.toString("base64"));
	await assert.rejects(
		restarted.recordAcceptance(tuple, submission.ref, {
			...accepted,
			hostSessionRef: "other",
		}),
		/PREFLIGHT_ATTEMPT_EVIDENCE_MOVED/u,
	);
});

test("a persisted legacy unknown range also blocks a different, overlapping tuple", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyUnknownRange(
		{
			clusterUid: tuple.clusterUid,
			namespaceUid: tuple.namespaceUid,
			installationId: tuple.installationId,
			appSource: tuple.appSource,
		},
		cutover,
	);
	const overlap = { ...tuple, imageDigest: `sha256:${"9".repeat(64)}` };
	const restarted = createPreflightAttemptStore(request);
	assert.equal((await restarted.read(overlap)).status, "legacy-unknown");
	assert.equal(
		(await restarted.prepare(overlap, origin)).status,
		"legacy-unknown",
	);
	assert.equal(
		(await restarted.read({ ...overlap, appSource: "9".repeat(40) })).status,
		"legacy-unverified",
	);
});

test("a legacy attempt with a known origin keeps its pointer for read-only reconciliation", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "unknown",
		original: origin,
	});
	const second = createPreflightAttemptStore(request);
	assert.deepEqual(await second.read(tuple), {
		status: "legacy-unknown",
		original: origin,
	});
	assert.deepEqual(await second.prepare(tuple, { ...origin, run: "124" }), {
		status: "legacy-unknown",
		original: origin,
	});
});

test("cutover requires native history and waits for the original sender Pod to retire", async () => {
	const { request } = secret();
	const store = createPreflightAttemptStore(request);
	const oldSha = "7".repeat(40);
	const executorSha = "8".repeat(40);
	const proof = {
		schemaVersion: 1,
		kind: "agent-infra-production-preflight-cutover",
		executorSha,
		...cutover,
		legacyRuns: [
			{
				run: 120,
				attempt: 1,
				executorSha: oldSha,
				receipt: { phase: "apply", id: 12, digest: `sha256:${"a".repeat(64)}` },
			},
		],
		measurements: { [measurementTupleKey(tuple)]: "no-prior-attempt" },
		unknownRanges: [],
	};
	let status = "in_progress";
	let hasSender = true;
	let deniedOldEntry = true;
	let oldPreflight = "reuse";
	let omitted = false;
	const historyWindow = {
		sourcePublishedAt: "2026-12-01T00:00:00Z",
		currentRun: 200,
	};
	const native = {
		readVerified(run, name, file) {
			assert.deepEqual(
				[run, name, file],
				[120, "deploy-apply-receipt-1", "deploy-receipt.json"],
			);
			return {
				id: 12,
				digest: `sha256:${"a".repeat(64)}`,
				run: { id: 120, head_sha: oldSha, head_branch: "main" },
				text: JSON.stringify({
					schemaVersion: 1,
					kind: "agent-infra-production-deploy",
					phase: "apply",
					command: "deploy",
					preflight: oldPreflight,
					sourceSha: tuple.appSource,
					steps: [],
					run: { id: "120", attempt: "1" },
				}),
			};
		},
		json(path) {
			if (path.includes("/runs?")) {
				const base = {
					id: 120,
					workflow_id: 10,
					head_branch: "main",
					event: "workflow_dispatch",
					run_attempt: 1,
					head_sha: oldSha,
					status: "completed",
				};
				const workflow_runs = omitted ? [base, { ...base, id: 119 }] : [base];
				return [{ total_count: workflow_runs.length, workflow_runs }];
			}
			if (path === "actions/runs/119/attempts/1/jobs?per_page=100")
				return {
					total_count: 1,
					jobs: [
						{ name: "Apply", status: "completed", conclusion: "cancelled" },
					],
				};
			if (path.startsWith("actions/workflows/"))
				return { id: 10, path: ".github/workflows/deploy-production.yml" };
			if (path === "actions/runs/120/attempts/1/jobs")
				return { jobs: [{ status }], total_count: 1 };
			assert.equal(path, "actions/runs/120/attempts/1");
			return {
				id: 120,
				run_attempt: 1,
				head_sha: oldSha,
				workflow_id: 10,
				head_branch: "main",
				event: "workflow_dispatch",
				status: "completed",
			};
		},
	};
	const listResources = () =>
		JSON.stringify({
			kind: "List",
			items: hasSender
				? [
						{
							kind: "Pod",
							metadata: {
								name: "ack-preflight-codex-original",
								namespace: "agent-infra",
								uid: "original",
							},
						},
					]
				: [],
		});
	const reconcile = () =>
		recordProtectedLegacyCutover(
			proof,
			executorSha,
			[tuple],
			native,
			store,
			listResources,
			() => deniedOldEntry,
			historyWindow,
		);
	await assert.rejects(
		reconcile(),
		/PREFLIGHT_CUTOVER_ORIGINAL_RUN_UNCONFIRMED/u,
	);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	status = "completed";
	await assert.rejects(reconcile(), /PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE/u);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	hasSender = false;
	await reconcile();
	assert.equal((await store.read(tuple)).status, "available");

	const uncertain = createPreflightAttemptStore(secret().request);
	deniedOldEntry = false;
	const repeat = () =>
		recordProtectedLegacyCutover(
			proof,
			executorSha,
			[tuple],
			native,
			uncertain,
			listResources,
			() => deniedOldEntry,
			historyWindow,
		);
	await assert.rejects(repeat(), /PREFLIGHT_CUTOVER_LEGACY_ENTRY_UNCONFIRMED/u);
	assert.equal((await uncertain.read(tuple)).status, "legacy-unverified");
	deniedOldEntry = true;
	omitted = true;
	await assert.rejects(repeat(), /PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED/u);
	assert.equal((await uncertain.read(tuple)).status, "legacy-unverified");
	omitted = false;
	oldPreflight = "measured";
	await repeat();
	assert.equal((await uncertain.read(tuple)).status, "legacy-unknown");
	assert.equal(
		(await uncertain.read({ ...tuple, configurationHash: "d".repeat(64) }))
			.status,
		"legacy-unknown",
	);
});

const kubeconfig = process.env.AGENT_INFRA_PREFLIGHT_CAS_KUBECONFIG;
const context = "kind-agent-infra-5192";
test("independent workflows contend on one persisted Kubernetes Secret", {
	skip: !kubeconfig && "requires the isolated agent-infra-5192 kind cluster",
}, async (t) => {
	const namespace = `preflight-cas-${randomUUID().slice(0, 8)}`;
	const kubeArgs = [
		"--kubeconfig",
		kubeconfig,
		"--context",
		context,
		"-n",
		namespace,
	];
	const kubectl = (args, input) =>
		execFileSync("kubectl", [...kubeArgs, ...args], {
			encoding: "utf8",
			input,
		});
	assert.equal(kubectl(["config", "current-context"]).trim(), context);
	kubectl(["create", "namespace", namespace]);
	t.after(() =>
		kubectl([
			"delete",
			"namespace",
			namespace,
			"--ignore-not-found",
			"--wait=false",
		]),
	);
	const archive = Buffer.from("existing-cache").toString("base64");
	kubectl(
		["create", "-f", "-"],
		JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			metadata: { name: "production-preflight-results", namespace },
			data: { "results.gz": archive },
		}),
	);
	const first = createPreflightAttemptStore(kubectl);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const run = promisify(execFile);
	const module = new URL("../deploy/ack/preflight-attempts.ts", import.meta.url)
		.href;
	const child = async (runId) =>
		JSON.parse(
			(
				await run(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`
		import { execFileSync } from "node:child_process";
		import { createPreflightAttemptStore } from ${JSON.stringify(module)};
		const [kubeArgs, tuple, origin] = JSON.parse(process.argv[1]);
		const kubectl = (args, input) => execFileSync("kubectl", [...kubeArgs, ...args], {encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"]});
		const store = createPreflightAttemptStore(kubectl);
		process.stdout.write(JSON.stringify(await store.prepare(tuple, origin)));
	`,
						JSON.stringify([kubeArgs, tuple, { ...origin, run: runId }]),
					],
					{ timeout: 15_000 },
				)
			).stdout,
		);
	const results = await Promise.all([child("401"), child("402")]);
	assert.deepEqual(results.map(({ status }) => status).sort(), [
		"existing",
		"prepared",
	]);
	assert.equal(
		results[0].attempt.reservationRef,
		results[1].attempt.reservationRef,
	);
	const stored = JSON.parse(
		kubectl(["get", "secret", "production-preflight-results", "-o", "json"]),
	);
	assert.equal(stored.data["results.gz"], archive);
});

test("a verified failure before sending allows one new attempt and preserves the original", async () => {
	const { request } = secret();
	const first = createPreflightAttemptStore(request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const initial = await first.prepare(tuple, origin);
	const failure = {
		authorityRef: "original-writer-retired",
		evidenceSha256: "5".repeat(64),
	};
	await first.recordPreSubmitFailure(
		tuple,
		initial.attempt.reservationRef,
		failure,
	);
	const next = createPreflightAttemptStore(request);
	const second = await next.prepare(tuple, {
		...origin,
		run: "124",
		validationId: "validation-2",
	});
	assert.equal(second.status, "prepared");
	assert.equal(
		(await next.read(tuple)).priorAttempt.reservationRef,
		initial.attempt.reservationRef,
	);
	assert.deepEqual(
		(await next.read(tuple)).priorAttempt.preSubmitFailure,
		failure,
	);
	await next.recordPreSubmitFailure(
		tuple,
		second.attempt.reservationRef,
		failure,
	);
	assert.equal(
		(await first.prepare(tuple, { ...origin, run: "125" })).status,
		"existing",
	);
	assert.equal(
		(await next.read(tuple)).attempt.reservationRef,
		second.attempt.reservationRef,
	);
});

test("the semantic key is canonical and distinguishes an ECI measurement from ACS", () => {
	const reordered = Object.fromEntries(Object.entries(tuple).reverse());
	assert.equal(measurementTupleKey(tuple), measurementTupleKey(reordered));
	assert.notEqual(
		measurementTupleKey(tuple),
		measurementTupleKey({ ...tuple, sessionCompute: "eci" }),
	);
	assert.throws(
		() => measurementTupleKey({ ...tuple, workflowAttempt: 2 }),
		/PREFLIGHT_MEASUREMENT_TUPLE_INVALID/u,
	);
});

test("a full or unreadable Secret yields no new intent or send authority", async () => {
	let patchCount = 0;
	const full = createPreflightAttemptStore(async (args) => {
		if (args[0] === "patch") patchCount++;
		return JSON.stringify({
			metadata: {
				name: "production-preflight-results",
				uid: "secret-1",
				resourceVersion: "13",
			},
			data: { "results.gz": Buffer.alloc(1024 * 1024).toString("base64") },
		});
	});
	await assert.rejects(
		full.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		}),
		/PREFLIGHT_ATTEMPT_STORE_FULL/u,
	);
	assert.equal(patchCount, 0);
	const unreadable = createPreflightAttemptStore(() => {
		throw new Error("credentials unavailable");
	});
	await assert.rejects(
		unreadable.prepare(tuple, origin),
		/credentials unavailable/u,
	);
});

test("an eligible target reserves final evidence space before starting its worker", async () => {
	const fixture = secret();
	const current = createPreflightAttemptStore(fixture.request);
	await current.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const large = createPreflightAttemptStore(async (args, input) => {
		assert.equal(
			args[0],
			"get",
			"an unreservable measurement must not mutate Kubernetes",
		);
		const object = JSON.parse(await fixture.request(args, input));
		object.data["other-data"] = Buffer.alloc(960 * 1024).toString("base64");
		return JSON.stringify(object);
	});
	await assert.rejects(
		large.prepare(tuple, origin),
		/PREFLIGHT_ATTEMPT_STORE_FULL/u,
	);
	assert.equal((await current.read(tuple)).status, "available");
});

test("an expired verified measurement can renew even when adoption was interrupted before any archive", async () => {
	const fixture = secret();
	const writer = createPreflightAttemptStore(fixture.request);
	await writer.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await writer.prepare(tuple, origin);
	const { submission } = await writer.registerSubmission(
		tuple,
		attempt.reservationRef,
		{
			podUid: "original",
			validationSessionId: "original-session",
			operationId: "original-execution",
			requestDigest: "3".repeat(64),
		},
	);
	await writer.recordAcceptance(tuple, submission.ref, {
		hostSessionRef: "original-host",
		evidenceSha256: "4".repeat(64),
	});
	const bytes = Buffer.from("{}").toString("base64");
	await writer.recordEvidence(tuple, submission.ref, {
		candidate: Buffer.from(
			JSON.stringify({
				executionId: "original-execution",
				validUntil: Date.now() - 1,
			}),
		).toString("base64"),
		model: bytes,
		validation: bytes,
		capacity: bytes,
		ownership: bytes,
	});
	const restarted = createPreflightAttemptStore(fixture.request);
	const next = { ...origin, run: "124", validationId: "renewed-execution" };
	await assert.rejects(
		restarted.renewCompleted(tuple, next, submission.ref),
		/PREFLIGHT_ATTEMPT_RENEWAL_UNCONFIRMED/u,
	);
	await writer.recordCleanupEvidence(tuple, submission.ref, bytes);
	assert.deepEqual(fixture.archive(), []);
	assert.equal(
		(await restarted.renewCompleted(tuple, next, submission.ref)).status,
		"prepared",
	);
	assert.deepEqual(fixture.archive(), []);
});

test("both terminal tuples and their shared archive survive an interrupted adoption together", async () => {
	const fixture = secret();
	const first = createPreflightAttemptStore(fixture.request);
	await first.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await first.prepare(tuple, origin);
	const { submission } = await first.registerSubmission(
		tuple,
		attempt.reservationRef,
		{
			podUid: "pod-1",
			validationSessionId: "session-1",
			operationId: "operation-1",
			requestDigest: "2".repeat(64),
		},
	);
	await first.recordAcceptance(tuple, submission.ref, {
		hostSessionRef: "original-host-session",
		evidenceSha256: "3".repeat(64),
	});
	const capacity = Buffer.from("{}").toString("base64");
	const capacityDigest = createHash("sha256").update("{}").digest("hex");
	const capacityPath = `evidence/capacity/${capacityDigest}.json`;
	const candidate = Buffer.from(
		JSON.stringify({ executionId: "operation-1", validUntil: Date.now() - 1 }),
	).toString("base64");
	await first.recordEvidence(tuple, submission.ref, {
		candidate,
		model: capacity,
		validation: capacity,
		capacity,
		ownership: capacity,
	});
	await first.recordCleanupEvidence(tuple, submission.ref, capacity);
	const files = [
		"api/template-validation-codex.json",
		"worker/execution-capacity-profiles.json",
		"evidence/template-validation/codex/preflight.json",
		"evidence/template-validation/codex/candidate.json",
	];
	const snapshot = {
		source: tuple.appSource,
		capacity: "2".repeat(64),
		codexOnly: true,
		files: {
			...Object.fromEntries(
				files.map((file) => [file, Buffer.from(file).toString("base64")]),
			),
			[capacityPath]: capacity,
		},
	};
	const other = { ...tuple, sessionCompute: "eci" };
	await first.recordLegacyResolution(other, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const otherOrigin = { ...origin, validationId: "validation-2" };
	const { attempt: otherAttempt } = await first.prepare(other, otherOrigin);
	const { submission: otherSubmission } = await first.registerSubmission(
		other,
		otherAttempt.reservationRef,
		{
			podUid: "pod-2",
			validationSessionId: "session-2",
			operationId: "operation-2",
			requestDigest: "4".repeat(64),
		},
	);
	await first.recordAcceptance(other, otherSubmission.ref, {
		hostSessionRef: "other-host-session",
		evidenceSha256: "5".repeat(64),
	});
	const bindings = [
		{ tuple, submissionRef: submission.ref },
		{ tuple: other, submissionRef: otherSubmission.ref },
	];
	await assert.rejects(
		first.completeMeasurements(bindings, snapshot),
		/PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED/u,
	);
	assert.deepEqual(fixture.archive(), []);
	assert.equal(
		(await first.read(tuple)).attempt.submission.terminal,
		undefined,
	);

	const otherCandidate = Buffer.from(
		JSON.stringify({ executionId: "operation-2", validUntil: Date.now() - 1 }),
	).toString("base64");
	await first.recordEvidence(other, otherSubmission.ref, {
		candidate: otherCandidate,
		model: capacity,
		validation: capacity,
		capacity,
		ownership: capacity,
	});
	await first.recordCleanupEvidence(other, otherSubmission.ref, capacity);
	fixture.loseNextPatchResponse();
	await first.completeMeasurements(bindings, snapshot);
	const restarted = createPreflightAttemptStore(fixture.request);
	assert.deepEqual(fixture.archive(), [snapshot]);
	assert.equal(
		(await restarted.read(other)).attempt.submission.terminal.outcome,
		"completed",
	);
	assert.equal(
		(await restarted.read(tuple)).attempt.submission.terminal.outcome,
		"completed",
	);
	assert.equal(
		(await restarted.prepare(tuple, { ...origin, run: "124" })).status,
		"existing",
	);
	const newOrigin = {
		...origin,
		run: "124",
		validationId: "renewed-validation",
	};
	const renewed = await restarted.renewCompleted(
		tuple,
		newOrigin,
		submission.ref,
	);
	assert.equal(renewed.status, "prepared");
	assert.notEqual(renewed.attempt.reservationRef, attempt.reservationRef);
	assert.equal(
		(await first.renewCompleted(tuple, newOrigin, submission.ref)).status,
		"existing",
	);
});

test("the bound Runtime recognizes V4 submit and original-result reads without acquiring a send slot", async (t) => {
	const routes = [];
	let routeFailure = false;
	const runtime = createServer(async (request, response) => {
		assert.equal(request.method, "POST");
		let body = "";
		for await (const data of request) body += data;
		assert.equal(body, "null");
		routes.push(request.url);
		const supported = !(routeFailure && request.url.endsWith("/events/read"));
		response.writeHead(supported ? 400 : 404, {
			"content-type": "application/json",
		});
		response.end(
			JSON.stringify({
				schemaVersion: 1,
				code: supported ? "RUNTIME_REQUEST_INVALID" : "NOT_FOUND",
			}),
		);
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const origin = `http://127.0.0.1:${runtime.address().port}`;
	await requireProtectedRuntimeV4(origin, "synthetic-runtime-probe");
	assert.deepEqual(routes, [
		"/internal/runtime/v4/turns",
		"/internal/runtime/v4/events/read",
	]);
	routeFailure = true;
	await assert.rejects(
		requireProtectedRuntimeV4(origin, "synthetic-runtime-probe"),
		/PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED/u,
	);
});

test("the actual Runtime verifier rejects a stale writer even when its service token still works", async (t) => {
	const { createProductionPreflightSigningKey } = await import(
		"../deploy/ack/template-preflight-production.ts"
	);
	const { createRuntimeExecutionKeyDeliveryValidatorV4 } = await import(
		"../packages/agent-runtime/dist/index.mjs"
	);
	const { createWorkerRuntimeGrantSignerV4 } = await import(
		"../apps/platform-worker/src/runtime-grant-signer-v4.ts"
	);
	const trustedKey = createProductionPreflightSigningKey();
	const staleKey = createProductionPreflightSigningKey();
	const claimsIdentity = {
		issuer: "ack-template-validation",
		workerId: "ack-template-validator",
		keyId: "ack-validation-v1",
	};
	const validator = createRuntimeExecutionKeyDeliveryValidatorV4(
		new Map([[claimsIdentity.keyId, createPublicKey(trustedKey)]]),
		{
			expectedIssuer: claimsIdentity.issuer,
			expectedWorkerId: claimsIdentity.workerId,
		},
	);
	const operationId = "protected-local-execution";
	const frozen = {
		requestId: randomUUID(),
		traceId: randomUUID(),
		principal: { kind: "application", id: "validation-application" },
		executionSource: "eval",
		channelId: "isolated-template-validation",
		agentId: "validation-agent",
		conversationId: "validation-session",
		executionId: operationId,
		turnId: "validation-turn",
		sessionGeneration: 1,
		hostSessionRef: null,
		operation: {
			kind: "execution",
			id: operationId,
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		keyBinding: {
			purpose: "agent-default",
			subjectId: "validation-agent",
			ciphertextRef: "synthetic-readback-ref",
			version: 1,
		},
	};
	const unsigned = {
		schemaVersion: 4,
		...frozen,
		input: { text: "READY", attachments: [] },
		selection: {
			schemaVersion: 1,
			modelOptionId: "check:model",
			reasoningLevel: "high",
		},
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "unsigned.unsigned.unsigned",
		},
	};
	const request = (privateKey) => {
		const signer = createWorkerRuntimeGrantSignerV4({
			...claimsIdentity,
			privateKey,
		});
		const grant = signer.sign(unsigned, "original-validation-authorization");
		const claims = signer.verify(grant);
		return {
			businessRequest: { ...unsigned, grant },
			privateKeyField: {
				schemaVersion: 1,
				context: {
					...frozen,
					grantId: claims.grantId,
					requestDigest: claims.requestDigest,
				},
				keyDelivery: { relayKey: "synthetic-local-relay-value" },
			},
		};
	};
	const serviceToken = randomUUID();
	let authorizedSubmissions = 0;
	const runtime = createServer(async (incoming, response) => {
		assert.equal(incoming.url, "/internal/runtime/v4/turns");
		if (incoming.headers.authorization !== `Bearer ${serviceToken}`) {
			response.writeHead(401).end();
			return;
		}
		let raw = "";
		for await (const data of incoming) raw += data;
		try {
			const verified = await validator(JSON.parse(raw));
			assert.equal(verified.request.operation.id, operationId);
			authorizedSubmissions++;
			response.writeHead(200).end();
		} catch {
			response.writeHead(403).end();
		}
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const submit = (body) =>
		fetch(
			`http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${serviceToken}`,
				},
				body: JSON.stringify(body),
			},
		);
	assert.equal((await submit(request(staleKey))).status, 403);
	assert.equal((await submit(unsigned)).status, 403);
	assert.equal(authorizedSubmissions, 0);
	assert.equal((await submit(request(trustedKey))).status, 200);
	assert.equal(authorizedSubmissions, 1);
});

test("a lost Runtime response leaves the original submission and forbids a second model POST", async (t) => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	await store.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await store.prepare(tuple, origin);
	let posts = 0;
	const runtime = createServer((request, response) => {
		assert.equal(request.method, "POST");
		assert.equal(request.url, "/internal/runtime/v4/turns");
		posts++;
		request.socket.destroy();
		response.destroy();
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const send = (body) =>
		fetch(
			`http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
			{
				method: "POST",
				body: JSON.stringify(body),
			},
		);
	const bind = (store) =>
		createProtectedPreflightSubmit({
			store,
			tuple,
			reservationRef: attempt.reservationRef,
			podUid: "original-pod",
			validationSessionId: "original-session",
			send,
			readAcceptance: () =>
				assert.fail("a lost response cannot prove acceptance"),
		});
	const request = {
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
		body: { operationId: "operation-1" },
	};
	await assert.rejects(bind(store)(request), /fetch failed/u);
	await assert.rejects(
		bind(createPreflightAttemptStore(fixture.request))(request),
		/PREFLIGHT_ATTEMPT_SEND_UNCONFIRMED/u,
	);
	assert.equal(posts, 1);
	assert.equal(
		(await store.read(tuple)).attempt.submission.actual.podUid,
		"original-pod",
	);
});

test("the execution loop receives HTTP acceptance only after the tool has stored it", async (t) => {
	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	await store.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await store.prepare(tuple, origin);
	const accepted = {
		operationId: "operation-1",
		hostSessionRef: "original-host-session",
	};
	let posts = 0;
	const runtime = createServer(async (request, response) => {
		assert.equal(request.url, "/internal/runtime/v4/turns");
		posts++;
		const submitted = (await store.read(tuple)).attempt.submission;
		assert.equal(submitted.actual.operationId, accepted.operationId);
		assert.equal(submitted.accepted, undefined);
		response.setHeader("Content-Type", "application/json");
		response.end(JSON.stringify(accepted));
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const submit = createProtectedPreflightSubmit({
		store,
		tuple,
		reservationRef: attempt.reservationRef,
		podUid: "original-pod",
		validationSessionId: "original-session",
		send: async (body) => {
			const response = await fetch(
				`http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
				{
					method: "POST",
					body: JSON.stringify(body),
				},
			);
			return response.json();
		},
		readAcceptance: (value, operationId) => {
			assert.equal(value.operationId, operationId);
			return {
				hostSessionRef: value.hostSessionRef,
				evidence: JSON.stringify(value),
			};
		},
	});
	const seen = await submit({
		operationId: "operation-1",
		requestDigest: "2".repeat(64),
		body: { operationId: "operation-1" },
	});
	assert.equal(posts, 1);
	assert.deepEqual(seen, accepted);
	assert.equal(
		(await store.read(tuple)).attempt.submission.accepted.hostSessionRef,
		accepted.hostSessionRef,
	);
});
