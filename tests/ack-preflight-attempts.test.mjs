import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { paseoTemplateEvidence } from "../deploy/ack/paseo-template.mjs";
import {
	completedMeasurementReuseMarginMs,
	createPreflightAttemptStore,
	measurementTupleKey,
	preflightResultSecret,
} from "../deploy/ack/preflight-attempts.ts";
import { unpack } from "../deploy/ack/preflight-results.ts";
import { recordProtectedLegacyCutover } from "../deploy/ack/production-preflight-cutover.ts";
import { readLegacyOperationBindings } from "../deploy/ack/production-preflight-legacy-evidence.ts";
import {
	preflightRuntimePodHash,
	prepareProtectedMeasurement,
	projectProductionMeasurement,
	protectedRuntimeAuthorization,
} from "../deploy/ack/production-template-measurement.ts";
import {
	observeClosedOriginalSender,
	observeOriginalMeasurement,
	reconcileOriginalMeasurement,
	reconcileProductionPreflightBatch,
} from "../deploy/ack/production-template-readback.ts";
import {
	measurementTupleForPreflightJob,
	prepareDeployedTemplatePreflightJob,
	renderTemplatePreflightPod,
	validateTemplatePreflightJob,
} from "../deploy/ack/template-model-preflight.mjs";
import { readCapacityLayoutSha256 } from "../deploy/ack/template-preflight-capacity.ts";
import {
	persistProtectedTemplateFailure,
	runProtectedDeployedTemplate,
} from "../deploy/ack/template-preflight-production.ts";
import {
	createProtectedPreflightSubmit,
	requireForeignRuntimeGrantDenied,
	requireProtectedRuntimeV4,
} from "../deploy/ack/template-preflight-submit.ts";
import {
	templatePreflightValidationReceipt,
	validateTemplateValidationExpectations,
} from "../deploy/ack/template-validation.mjs";
import { closedSenderFixture } from "./support/closed-preflight-sender.mjs";
import {
	measurementAppSource,
	measurementBatch,
} from "./support/preflight-measurement-batch.mjs";
import { createProtectedPreflightApp } from "./support/protected-preflight-app.mjs";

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
	assert.equal(
		key({ ...job, expectedReply: "READY" }),
		key({ ...job, expectedReply: "OK" }),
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
		principalId: "original-application",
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
		sessionBindings: {
			[JSON.stringify([recovery.agentId, original.validationSessionId])]:
				hostSessionRef,
		},
		quarantinedSessions: {},
		sessions: {
			[hostSessionRef]: {
				hostSessionRef,
				nativeSessionRef: `paseo:${driverRef}`,
				agentId: recovery.agentId,
				conversationId: original.validationSessionId,
				sessionGeneration: 1,
				authority: {
					principal: { kind: "application", id: recovery.principalId },
					channelId: "isolated-template-validation",
				},
				highestFences: { [`execution:${operationId}`]: 1 },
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
						issuedAt: Date.now() - 1,
						expiresAt: Date.now() + 30_000,
					},
				},
			},
		},
	};
	const journal = join(root, "host.json");
	writeFileSync(journal, JSON.stringify(ledger), { mode: 0o600 });
	const driverDirectory = join(root, "codex-paseo-driver", driverRef);
	mkdirSync(driverDirectory, { recursive: true });
	const binding = {
		ref: driverRef,
		agentId: recovery.agentId,
		conversationId: original.validationSessionId,
		sessionGeneration: 1,
	};
	writeFileSync(
		join(root, "codex-paseo-driver", "index.json"),
		JSON.stringify({ sessions: [binding] }),
	);
	writeFileSync(
		join(driverDirectory, "state.json"),
		JSON.stringify({
			nativeId: `paseo:${driverRef}`,
			binding,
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
	const kubectl = (args, input) => {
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
				"--input-type=module-typescript",
				"-",
				JSON.stringify({ ...JSON.parse(args.at(-1)), directory: root }),
			],
			{ encoding: "utf8", input },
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
	permitted = true;
	const session = ledger.sessions[hostSessionRef];
	const verified = { ...session.executionAuthorities[operationId] };
	const rejected = [
		{ ...verified, expiresAt: Date.now() - 1 },
		{ ...verified, stopped: true },
		{ ...verified, control: { reason: "stop" } },
	];
	for (const authority of rejected) {
		session.executionAuthorities[operationId] = authority;
		writeFileSync(journal, JSON.stringify(ledger));
		assert.throws(() =>
			observeOriginalMeasurement(reader, kubectl, tuple, attempt),
		);
	}
	session.executionAuthorities[operationId] = verified;
	session.highestFences[`execution:${operationId}`] = 2;
	writeFileSync(journal, JSON.stringify(ledger));
	assert.throws(() =>
		observeOriginalMeasurement(reader, kubectl, tuple, attempt),
	);
});

// This adapter simulates a single Secret and Kubernetes optimistic concurrency.
// The command is run independently for both executor instances in each case.
function secret() {
	const name = "production-preflight-results";
	const object = {
		metadata: {
			name,
			uid: "secret-1",
			resourceVersion: "13",
			creationTimestamp: "2025-12-01T00:00:00Z",
		},
		data: {},
	};
	let conflictNextPatch = false;
	let patchCount = 0;
	let dropNextPatchResponse = false;
	const request = async (args) => {
		assert.equal(args[2], name);
		if (args[0] === "get") return JSON.stringify(object);
		assert.equal(args[0], "patch");
		patchCount++;
		await new Promise((resolve) => setImmediate(resolve));
		const patch = JSON.parse(
			readFileSync(args[args.indexOf("--patch-file") + 1], "utf8"),
		);
		if (conflictNextPatch) {
			conflictNextPatch = false;
			object.metadata.resourceVersion = String(
				Number(object.metadata.resourceVersion) + 1,
			);
		}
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
		patchCount: () => patchCount,
		replaceLedger: () => {
			object.metadata.uid = "new-ledger-uid";
		},
		archive() {
			return unpack(object.data["results.gz"]);
		},
		conflictOnNextPatch() {
			conflictNextPatch = true;
		},
		loseNextPatchResponse() {
			dropNextPatchResponse = true;
		},
	};
}

async function closureCase(scenario, sender, configureEvidence = () => {}) {
	const evidence = closedSenderFixture(
		{
			...tuple,
			templateId: "claude",
			driver: "claude",
		},
		undefined,
		sender,
	);
	configureEvidence(evidence);
	const { target, original, reader, readLog } = evidence;
	const ledger = secret();
	const old = createPreflightAttemptStore(ledger.request);
	await old.recordLegacyResolution(target, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await old.prepare(target, original);
	let hook;
	const store = createPreflightAttemptStore(async (args) => {
		if (args[0] === "patch" && hook) {
			const beforePatch = hook;
			hook = undefined;
			await beforePatch();
		}
		return ledger.request(args);
	});
	const probe = {
		podName: "fixture-pod",
		podUid: "fixture-pod-uid",
		validationSessionId: "fixture-session",
		operationId: "fixture-op",
		requestDigest: "4".repeat(64),
		recovery: {
			runtimeOperationDigest: "a".repeat(43),
			authorizationSha256: "5".repeat(64),
			principalId: "principal",
			agentId: "agent",
			turnId: "turn",
			authorizationRecordId: "authority",
			generation: 1,
		},
	};
	let approvedClosedSenderProofs;
	const read = (
		phase,
		{ reconcileOnly, authorization = evidence.authority } = {},
	) =>
		reconcileProductionPreflightBatch({
			phase,
			reconcileOnly,
			appDirectory: "unused",
			tuples: [target],
			store,
			read: () => ({}),
			approvedClosedSenderProofs,
			recordClosedSenderProofs: (proofs) => {
				approvedClosedSenderProofs = proofs;
			},
			readClosedSender: (tuple, saved, snapshot) => {
				try {
					const { proofSha256 } = observeClosedOriginalSender(
						reader,
						readLog,
						tuple,
						saved,
						authorization,
						snapshot,
					);
					if (scenario === "replaced ledger" && phase === "apply")
						ledger.replaceLedger();
					return proofSha256;
				} catch {
					return undefined;
				}
			},
			checkCutover: () =>
				assert.fail("an existing attempt does not use legacy cutover"),
		});
	return {
		evidence,
		target,
		original,
		ledger,
		old,
		store,
		attempt,
		probe,
		read,
		beforeNextPatch: (next) => {
			hook = next;
		},
	};
}

test("a reservation-only measurement with a proven original sender closure rechecks without Plan writes", async () => {
	const { ledger, store, attempt, target, read, original, old } =
		await closureCase();
	const patches = ledger.patchCount();
	assert.equal(await read("plan"), "recheck-original");
	assert.equal(ledger.patchCount(), patches);
	assert.deepEqual((await store.read(target)).attempt, attempt);

	ledger.loseNextPatchResponse();
	assert.equal(await read("apply"), "ready");
	assert.equal(ledger.patchCount(), patches + 1);
	const settled = (await store.read(target)).attempt;
	assert.deepEqual(
		{ ...settled, preSubmitFailure: undefined },
		{ ...attempt, preSubmitFailure: undefined },
	);
	assert.equal(
		settled.preSubmitFailure.authorityRef,
		"protected-sender-closed",
	);
	assert.match(settled.preSubmitFailure.evidenceSha256, /^[a-f0-9]{64}$/u);
	assert.equal(await read("plan"), "ready");
	assert.equal(await read("apply"), "ready");
	assert.equal(ledger.patchCount(), patches + 1);

	const retry = await store.prepare(target, {
		...original,
		run: "456",
		validationId: "retry-validation",
	});
	assert.equal(retry.status, "prepared");
	assert.deepEqual(retry.priorAttempt, settled);
	assert.equal(
		(
			await old.prepare(target, {
				...original,
				run: "789",
				validationId: "second-retry",
			})
		).status,
		"existing",
	);
	assert.deepEqual((await old.read(target)).priorAttempt, settled);
});

for (const [name, breakProof] of [
	[
		"active workflow",
		({ native }) => {
			native.status = "in_progress";
		},
	],
	[
		"active sender",
		({ job }) => {
			job.steps[1].status = "in_progress";
		},
	],
	[
		"another job attempt",
		({ job }) => {
			job.run_attempt = 2;
		},
	],
	[
		"wrong commit tree",
		({ commit }) => {
			commit.tree.sha = "a".repeat(40);
		},
	],
	[
		"unreviewed commit claiming the reviewed tree",
		({
			original,
			native,
			commit,
			planJob,
			approvalJob,
			job,
			planArtifact,
			applyArtifact,
		}) => {
			const sourceSha = "7".repeat(40);
			original.tool.sourceSha = sourceSha;
			commit.sha = sourceSha;
			for (const row of [
				native,
				planJob,
				approvalJob,
				job,
				planArtifact.run,
				applyArtifact.run,
			])
				row.head_sha = sourceSha;
		},
	],
	[
		"unknown wrapper",
		({ plan }) => {
			plan.helmCommit = "1".repeat(40);
		},
	],
	[
		"retrofit of the other sender's private source",
		({ plan, apply }) => {
			plan.helmCommit = apply.helmCommit =
				"308f5da104f4240bc0bcedad3ee5a579f18175e0";
		},
	],
	[
		"missing native approval",
		({ approvalJob }) => {
			approvalJob.conclusion = "skipped";
		},
	],
	[
		"foreign native approval attempt",
		({ approvalJob }) => {
			approvalJob.run_attempt = 2;
		},
	],
	[
		"approval completed after Apply started",
		({ approvalJob }) => {
			approvalJob.completed_at = "2026-01-01T10:00:01Z";
		},
	],
	[
		"different original Plan digest",
		({ planArtifact }) => {
			planArtifact.digest = `sha256:${"3".repeat(64)}`;
		},
	],
	[
		"wrong canonical key",
		({ plan }) => {
			plan.preflightMeasurementKeys = ["f".repeat(64)];
		},
	],
	[
		"different Apply keys",
		({ apply }) => {
			apply.preflightMeasurementKeys = ["f".repeat(64)];
		},
	],
	[
		"foreign Apply artifact",
		({ applyArtifact }) => {
			applyArtifact.run.repository_id = 2;
		},
	],
	[
		"missing protected output",
		({ log }) => {
			delete log.data["output.log.gz"];
		},
	],
	[
		"missing log resource version",
		({ log }) => {
			delete log.metadata.resourceVersion;
		},
	],
	[
		"noncanonical protected output bytes",
		({ log }) => {
			log.data["output.log.gz"] += "\n";
		},
	],
	[
		"later replacement output",
		({ log }) => {
			log.metadata.managedFields[0].time = "2026-01-01T10:01:00Z";
		},
	],
	[
		"only workflow termination",
		({ log }) => {
			log.data["output.log.gz"] = gzipSync(
				"\n$ deploy.sh prod preflight\n",
			).toString("base64");
		},
	],
	[
		"wrapper fallback",
		({ log }) => {
			log.data["output.log.gz"] = gzipSync(
				"\n$ deploy.sh prod preflight\nclaude bbbbbbbbbbbb attempt 1: failed (RETAINED_CAPACITY_PREFLIGHT_FAILED) in 1s\ntemplate-preflight: claude preflight failed; see /fixture\n",
			).toString("base64");
		},
	],
]) {
	test(`closed original sender remains unknown with ${name}`, async () => {
		const { ledger, store, attempt, target, read } = await closureCase(
			undefined,
			"current",
			breakProof,
		);
		const patches = ledger.patchCount();
		assert.equal(await read("plan"), "original-unknown");
		assert.equal(await read("apply"), "original-unknown");
		assert.equal(ledger.patchCount(), patches);
		assert.deepEqual((await store.read(target)).attempt, attempt);
	});
}

test("Apply rechecks original authorization and never writes after ledger UID or resourceVersion drift", async () => {
	for (const scenario of [
		"authorization",
		"replaced ledger",
		"resourceVersion",
	]) {
		const { ledger, store, attempt, target, read } =
			await closureCase(scenario);
		const patches = ledger.patchCount();
		assert.equal(await read("plan"), "recheck-original");
		if (scenario === "resourceVersion") ledger.conflictOnNextPatch();
		assert.equal(
			await read(
				"apply",
				scenario === "authorization" ? { authorization: "f".repeat(64) } : {},
			),
			"original-unknown",
		);
		assert.equal(
			ledger.patchCount(),
			patches + Number(scenario === "resourceVersion"),
		);
		assert.deepEqual((await store.read(target)).attempt, attempt);
	}
});

test("closed sender proof cannot supersede a receiver, accepted submission, terminal failure or scoped unknown", async () => {
	for (const scenario of [
		"receiver",
		"accepted",
		"failed",
		"legacy",
		"receiver raced",
	]) {
		const {
			ledger,
			store,
			old,
			attempt,
			target,
			probe,
			read,
			beforeNextPatch,
		} = await closureCase();
		if (scenario === "legacy") {
			await old.recordLegacyUnknownRange(
				{
					clusterUid: target.clusterUid,
					namespaceUid: target.namespaceUid,
					installationId: target.installationId,
				},
				cutover,
			);
		} else if (scenario === "receiver raced") {
			beforeNextPatch(() =>
				old.registerReceiverProbe(target, attempt.reservationRef, probe),
			);
		} else if (scenario === "receiver") {
			await old.registerReceiverProbe(target, attempt.reservationRef, probe);
		} else {
			const { submission } = await old.registerSubmission(
				target,
				attempt.reservationRef,
				probe,
			);
			await old.recordAcceptance(target, submission.ref, {
				hostSessionRef: "fixture-host",
				evidenceSha256: "7".repeat(64),
			});
			if (scenario === "failed")
				await old.recordFailureEvidence(
					target,
					submission.ref,
					Buffer.from("fixture failure").toString("base64"),
					"failed",
				);
		}
		const patches = ledger.patchCount();
		const outcome =
			scenario === "failed" ? "original-failed" : "original-unknown";
		assert.equal(
			await read("plan"),
			scenario === "receiver raced" ? "recheck-original" : outcome,
		);
		assert.equal(await read("apply"), outcome);
		assert.equal(
			ledger.patchCount(),
			patches + (scenario === "receiver raced" ? 2 : 0),
		);
		const saved = (await store.read(target)).attempt;
		assert.equal(saved.reservationRef, attempt.reservationRef);
		assert.equal(saved.preSubmitFailure, undefined);
		if (scenario === "receiver raced")
			assert.deepEqual(saved.receiverProbe.actual, probe);
	}
});

test("a recovery-only Plan may settle a proven closure but cannot approve new measurements", async () => {
	const { read, store, target } = await closureCase();
	assert.equal(await read("plan"), "recheck-original");
	assert.equal(
		await read("apply", { reconcileOnly: true }),
		"legacy-unconfirmed",
	);
	assert.equal(
		(await store.read(target)).attempt.preSubmitFailure.authorityRef,
		"protected-sender-closed",
	);
});

test("approved sender proofs reject mixed-batch drift and allow successive CAS versions", async () => {
	const ledger = secret();
	const store = createPreflightAttemptStore(ledger.request);
	const byKey = new Map();
	const tuples = [
		tuple,
		{
			...tuple,
			templateId: "claude",
			driver: "claude",
			imageDigest: `sha256:${"c".repeat(64)}`,
		},
	];
	for (const target of tuples) {
		const evidence = closedSenderFixture(target);
		const key = measurementTupleKey(target);
		byKey.set(key, evidence);
		await store.recordLegacyResolution(target, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		assert.equal(
			(await store.prepare(target, evidence.original)).status,
			"prepared",
		);
	}
	let approvedClosedSenderProofs;
	const run = (phase) =>
		reconcileProductionPreflightBatch({
			phase,
			appDirectory: "unused",
			tuples,
			store,
			read: () => ({}),
			approvedClosedSenderProofs,
			recordClosedSenderProofs(proofs) {
				approvedClosedSenderProofs = proofs;
			},
			readClosedSender(target, attempt, snapshot) {
				const { reader, readLog, authority } = byKey.get(
					measurementTupleKey(target),
				);
				return observeClosedOriginalSender(
					reader,
					readLog,
					target,
					attempt,
					authority,
					snapshot,
				).proofSha256;
			},
			checkCutover: () =>
				assert.fail("an existing attempt does not use legacy cutover"),
		});
	const patches = ledger.patchCount();
	assert.equal(await run("plan"), "recheck-original");
	assert.equal(Object.keys(approvedClosedSenderProofs).length, 2);
	assert.equal(ledger.patchCount(), patches);
	const { metadata } = byKey.get(measurementTupleKey(tuples[1])).log;
	const version = metadata.resourceVersion;
	metadata.resourceVersion = "changed-protected-log-version";
	assert.equal(await run("apply"), "original-unknown");
	assert.equal(ledger.patchCount(), patches);
	metadata.resourceVersion = version;
	assert.equal(await run("apply"), "ready");
	assert.equal(ledger.patchCount(), patches + 2);
	for (const target of tuples)
		assert.equal(
			(await store.read(target)).attempt.preSubmitFailure.authorityRef,
			"protected-sender-closed",
		);
});

test("Linux kubectl locally consumes the complete preflight CAS patch", {
	skip: process.platform !== "linux" && "requires Linux kubectl",
}, async (t) => {
	const kubectl = (args, input) =>
		spawnSync("kubectl", ["--kubeconfig=/dev/null", ...args], {
			encoding: "utf8",
			env: { PATH: process.env.PATH },
			input,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
	const client = kubectl(["version", "--client"]);
	if (client.error?.code === "ENOENT") {
		t.skip("kubectl client is unavailable");
		return;
	}
	assert.equal(client.status, 0, client.stderr);

	const directory = mkdtempSync(join(tmpdir(), "preflight-local-client-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = join(directory, "secret.json");
	const retained = Buffer.alloc(128 * 1024, 0x61).toString("base64");
	writeFileSync(
		file,
		JSON.stringify({
			apiVersion: "v1",
			kind: "Secret",
			metadata: {
				name: preflightResultSecret,
				uid: "synthetic",
				resourceVersion: "13",
			},
			data: { retained },
		}),
	);

	let patchResult;
	const store = createPreflightAttemptStore((args, input) => {
		if (args[0] === "get") return readFileSync(file, "utf8");
		patchResult = kubectl(
			["patch", "--local", "-f", file, ...args.slice(3, -2), "-o", "json"],
			input,
		);
		if (patchResult.status !== 0) throw new Error("local kubectl patch failed");
		writeFileSync(file, patchResult.stdout);
		return patchResult.stdout;
	});
	await store
		.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		})
		.catch((error) => {
			assert.equal(patchResult?.status, 0, patchResult?.stderr);
			throw error;
		});
	assert.equal((await store.read(tuple)).status, "available");
	const patched = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(patched.metadata.uid, "synthetic");
	assert.equal(patched.metadata.resourceVersion, "13");
	assert.ok(patched.data.retained === retained);
});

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

async function failAcceptedAttempt(
	store,
	attempt,
	reported,
	suffix = "1",
	outcome = "failed",
) {
	const actual = {
		podUid: `pod-${suffix}`,
		validationSessionId: `session-${suffix}`,
		operationId: `operation-${suffix}`,
		requestDigest: "2".repeat(64),
	};
	const { submission } = await store.registerSubmission(
		tuple,
		attempt.reservationRef,
		actual,
	);
	await store.recordAcceptance(tuple, submission.ref, {
		hostSessionRef: `host-session-${suffix}`,
		evidenceSha256: "3".repeat(64),
	});
	const failure = Buffer.from(
		JSON.stringify({
			podUid: actual.podUid,
			executionId: actual.operationId,
			hostSessionRef: `host-session-${suffix}`,
			...reported,
		}),
	).toString("base64");
	await store.recordFailureEvidence(tuple, submission.ref, failure, outcome);
}

test("a cancelled turn follows the same model dependency rule in the ledger and the Plan", async () => {
	for (const [reported, status, batch] of [
		[
			{
				submitStatus: "cancelled",
				modelFailureCode: "dependency_unavailable",
				overWindow: false,
			},
			"prepared",
			"ready",
		],
		[
			{ submitStatus: "cancelled", overWindow: false },
			"existing",
			"original-failed",
		],
	]) {
		const { request } = secret();
		const store = createPreflightAttemptStore(request);
		await store.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const { attempt } = await store.prepare(tuple, origin);
		await failAcceptedAttempt(store, attempt, reported, "1", "cancelled");
		assert.equal(
			(await store.read(tuple)).attempt.submission.terminal.outcome,
			"cancelled",
		);
		assert.equal(
			await reconcileProductionPreflightBatch({
				phase: "plan",
				tuples: [tuple],
				appDirectory: "unused",
				store,
				read: () => assert.fail("a recorded terminal needs no original read"),
				checkCutover: () =>
					assert.fail("the tuple has a verified legacy resolution"),
			}),
			batch,
		);
		const changed = await store.prepare(tuple, {
			...origin,
			run: "124",
			validationId: "changed-principal",
			principalRef: "other-principal",
		});
		assert.equal(changed.status, "existing");
		const next = await store.prepare(tuple, {
			...origin,
			run: "124",
			validationId: "validation-2",
		});
		assert.equal(next.status, status);
		if (status === "prepared") {
			await failAcceptedAttempt(
				store,
				next.attempt,
				reported,
				"2",
				"cancelled",
			);
			assert.equal(
				(
					await store.prepare(tuple, {
						...origin,
						run: "125",
						validationId: "validation-3",
					})
				).status,
				"existing",
			);
		}
	}
});

test("one model dependency failure reserves a single linked retry in the same tuple", async () => {
	const { request } = secret();
	const store = createPreflightAttemptStore(request);
	await store.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const { attempt } = await store.prepare(tuple, origin);
	await failAcceptedAttempt(store, attempt, {
		submitStatus: "unknown",
		modelFailureCode: "dependency_unavailable",
		overWindow: true,
	});
	const changed = await store.prepare(tuple, {
		...origin,
		run: "124",
		validationId: "changed-authorization",
		authorizationRevision: "changed",
	});
	assert.equal(changed.status, "existing");
	const otherPrincipal = await store.prepare(tuple, {
		...origin,
		run: "124",
		validationId: "changed-principal",
		principalRef: "other-principal",
	});
	assert.equal(otherPrincipal.status, "existing");
	assert.equal(otherPrincipal.attempt.reservationRef, attempt.reservationRef);
	const retryStore = createPreflightAttemptStore(request);
	const retry = await retryStore.prepare(tuple, {
		...origin,
		run: "124",
		validationId: "validation-2",
	});
	assert.equal(retry.status, "prepared");
	const linked = await store.read(tuple);
	assert.equal(linked.priorAttempt.reservationRef, attempt.reservationRef);
	assert.equal(linked.priorAttempt.submission.terminal.outcome, "failed");
	assert.equal(linked.priorRetryAttempt, undefined);
	await failAcceptedAttempt(
		retryStore,
		retry.attempt,
		{
			submitStatus: "failed",
			modelFailureCode: "dependency_unavailable",
			overWindow: false,
		},
		"2",
	);
	const exhausted = await store.prepare(tuple, {
		...origin,
		run: "125",
		validationId: "validation-3",
	});
	assert.equal(exhausted.status, "existing");
	assert.equal(exhausted.attempt.reservationRef, retry.attempt.reservationRef);
});

for (const [name, reported] of [
	[
		"a model request rejection",
		{
			submitStatus: "failed",
			modelFailureCode: "request_rejected",
			overWindow: false,
		},
	],
	[
		"a Runtime execution failure after the window",
		{
			submitStatus: "failed",
			runtimeErrorCode: "RUNTIME_EXECUTION_FAILED",
			overWindow: true,
		},
	],
	[
		"a failure inside the window without a model cause",
		{ submitStatus: "failed", overWindow: false },
	],
])
	test(`${name} keeps the accepted attempt without a retry`, async () => {
		const { request } = secret();
		const store = createPreflightAttemptStore(request);
		await store.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const { attempt } = await store.prepare(tuple, origin);
		await failAcceptedAttempt(store, attempt, reported);
		const next = await store.prepare(tuple, {
			...origin,
			run: "124",
			validationId: "validation-2",
		});
		assert.equal(next.status, "existing");
		assert.equal(next.attempt.reservationRef, attempt.reservationRef);
		assert.equal(next.priorAttempt, undefined);
	});

test("a late completion or an unknown model result is retried once; evidence for another operation is not", async () => {
	for (const [reported, status] of [
		[{ submitStatus: "completed", overWindow: true }, "prepared"],
		// An unknown model operation without a failure code, inside the window.
		[
			{ submitStatus: "unknown", modelUnknown: true, overWindow: false },
			"prepared",
		],
		// Over the window but with another model failure.
		[
			{
				submitStatus: "failed",
				modelFailureCode: "request_rejected",
				overWindow: true,
			},
			"existing",
		],
		[
			{
				submitStatus: "unknown",
				modelFailureCode: "dependency_unavailable",
				executionId: "other-operation",
			},
			"existing",
		],
	]) {
		const { request } = secret();
		const store = createPreflightAttemptStore(request);
		await store.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const { attempt } = await store.prepare(tuple, origin);
		await failAcceptedAttempt(store, attempt, reported);
		assert.equal(
			(
				await store.prepare(tuple, {
					...origin,
					run: "124",
					validationId: "validation-2",
				})
			).status,
			status,
		);
	}
});

test("the protected sender stores a Runtime unknown or a late completion as the failed terminal", async (t) => {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "protected-terminal-failure-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	for (const [index, [reported, stored]] of [
		[
			{
				submitStatus: "unknown",
				modelFailureCode: "dependency_unavailable",
				overWindow: true,
			},
			"failed",
		],
		[{ submitStatus: "completed", overWindow: true }, "failed"],
		[{ submitStatus: "cancelled", overWindow: false }, "cancelled"],
		[{ submitStatus: "completed", overWindow: false }, undefined],
	].entries()) {
		const { request } = secret();
		const store = createPreflightAttemptStore(request);
		await store.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const { attempt } = await store.prepare(tuple, origin);
		const actual = {
			podUid: "pod-1",
			validationSessionId: "session-1",
			operationId: "operation-1",
			requestDigest: "2".repeat(64),
		};
		const { submission } = await store.registerSubmission(
			tuple,
			attempt.reservationRef,
			actual,
		);
		await store.recordAcceptance(tuple, submission.ref, {
			hostSessionRef: "host-session-1",
			evidenceSha256: "3".repeat(64),
		});
		const outputDirectory = join(directory, String(index));
		mkdirSync(outputDirectory, { mode: 0o700 });
		writeFileSync(
			join(outputDirectory, "terminal-failure.json"),
			JSON.stringify({
				sourceCommit: tuple.appSource,
				imageDigest: tuple.imageDigest,
				executionId: "operation-1",
				podUid: "pod-1",
				hostSessionRef: "host-session-1",
				...reported,
			}) + "\n",
			{ mode: 0o600 },
		);
		const persisted = persistProtectedTemplateFailure(
			{
				store,
				tuple,
				reservationRef: attempt.reservationRef,
				validationId: "operation-1",
			},
			{
				outputDirectory,
				sourceCommit: tuple.appSource,
				imageDigest: tuple.imageDigest,
			},
		);
		if (!stored) {
			await assert.rejects(persisted, /PREFLIGHT_ATTEMPT_ORIGIN_MOVED/u);
			assert.equal(
				(await store.read(tuple)).attempt.submission.terminal,
				undefined,
			);
			continue;
		}
		await persisted;
		assert.equal(
			(await store.read(tuple)).attempt.submission.terminal.outcome,
			stored,
		);
	}
});

test("Plan and Apply pass a retryable model dependency failure to the new reservation", async () => {
	for (const [modelFailureCode, expected] of [
		["dependency_unavailable", "ready"],
		["request_rejected", "original-failed"],
	]) {
		const { request } = secret();
		const store = createPreflightAttemptStore(request);
		await store.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const { attempt } = await store.prepare(tuple, origin);
		await failAcceptedAttempt(store, attempt, {
			submitStatus: "unknown",
			modelFailureCode,
			overWindow: false,
		});
		const before = await store.read(tuple);
		for (const phase of ["plan", "apply"]) {
			assert.equal(
				await reconcileProductionPreflightBatch({
					phase,
					tuples: [tuple],
					appDirectory: "unused",
					store,
					read: () => assert.fail("a recorded terminal needs no original read"),
					checkCutover: () =>
						assert.fail("the tuple has a verified legacy resolution"),
				}),
				expected,
			);
		}
		assert.deepEqual(await store.read(tuple), before);
	}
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

for (const outcome of ["failed", "cancelled", "completed"])
	test(`original probe acceptance and ${outcome} survive a lost CAS response`, async () => {
		const fixture = secret();
		const first = createPreflightAttemptStore(fixture.request);
		await first.recordLegacyResolution(tuple, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const { attempt } = await first.prepare(tuple, origin);
		const actual = {
			podName: "ack-preflight-codex-original",
			podUid: "pod-uid",
			validationSessionId: "session",
			operationId: "original-probe",
			requestDigest: "4".repeat(64),
			recovery: {
				runtimeOperationDigest: "a".repeat(43),
				authorizationSha256: "5".repeat(64),
				principalId: "principal",
				agentId: "agent",
				turnId: "turn",
				authorizationRecordId: "authority",
				generation: 1,
			},
		};
		await first.registerReceiverProbe(tuple, attempt.reservationRef, actual);
		const workflow = createPreflightAttemptStore(fixture.request);
		const before = (await workflow.read(tuple)).attempt;
		const read = (status) => (original, retire) => {
			assert.equal(retire, false);
			assert.deepEqual(original.receiverProbe.actual, actual);
			return { observed: { hostSessionRef: "verified-original-host", status } };
		};
		const plan = (readback) =>
			reconcileProductionPreflightBatch({
				phase: "plan",
				tuples: [tuple],
				appDirectory: "unused",
				store: workflow,
				read: (_, attempt, retire) => readback(attempt, retire),
				checkCutover: () => assert.fail("cannot verify new sends here"),
			});
		assert.equal(await plan(read("running")), "reconcile-only");
		assert.deepEqual((await workflow.read(tuple)).attempt, before);
		assert.equal(
			await reconcileOriginalMeasurement(
				"unused",
				tuple,
				before,
				workflow,
				read("running"),
			),
			"unknown",
		);
		const accepted = (await workflow.read(tuple)).attempt;
		assert.equal(
			accepted.receiverProbe.accepted.hostSessionRef,
			"verified-original-host",
		);
		const outcomeResult = outcome === "completed" ? "unknown" : "failed";
		fixture.loseNextPatchResponse();
		assert.equal(
			await reconcileOriginalMeasurement(
				"unused",
				tuple,
				accepted,
				workflow,
				read(outcome),
			),
			outcomeResult,
		);
		const settled = (await workflow.read(tuple)).attempt;
		assert.equal(settled.receiverProbe.terminal.outcome, outcome);
		assert.deepEqual(
			settled.receiverProbe.accepted,
			accepted.receiverProbe.accepted,
		);
		assert.equal(settled.receiverProbe.denialSha256, undefined);
		assert.equal(settled.submission, undefined);
		assert.equal(
			await reconcileOriginalMeasurement(
				"unused",
				tuple,
				settled,
				workflow,
				() => assert.fail("known terminal needs no new authorization"),
			),
			outcomeResult,
		);
		assert.equal(
			await plan(() =>
				assert.fail("terminal fact does not require original authorization"),
			),
			outcome === "completed" ? "original-unknown" : "original-failed",
		);
		assert.deepEqual((await workflow.read(tuple)).attempt, settled);
		assert.equal(
			(
				await workflow.prepare(tuple, {
					...origin,
					run: "124",
					validationId: "new-run",
				})
			).status,
			"existing",
		);
		assert.equal(
			(
				await first.registerSubmission(
					tuple,
					attempt.reservationRef,
					{ ...actual, operationId: "new-send" },
					actual.operationId,
				)
			).status,
			"existing",
		);
	});

test("cutover verifies an older retirement Apply without declaring it as a legacy sender", async (t) => {
	const executorSha = "8".repeat(40);
	const retirementSha = "7".repeat(40);
	const legacySha = "6".repeat(40);
	const repository = { id: 1000, full_name: "AgoraIO-Extensions/agent-infra" };
	const workflowPath = ".github/workflows/deploy-production.yml";
	const nativeRun = {
		id: 121,
		workflow_id: 10,
		path: workflowPath,
		repository,
		head_repository: repository,
		head_branch: "main",
		head_sha: retirementSha,
		event: "workflow_dispatch",
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
		display_title: "deploy-production | retirement-apply",
	};
	const retirementReceipt = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		phase: "apply",
		command: "retirement-apply",
		passed: true,
		run: { id: "121", attempt: "1" },
		retirement: { executorSha: retirementSha },
	};
	const artifact = {
		id: 21,
		digest: `sha256:${"b".repeat(64)}`,
		run: {
			id: 121,
			head_sha: retirementSha,
			head_branch: "main",
			repository_id: repository.id,
			head_repository_id: repository.id,
		},
		text: JSON.stringify(retirementReceipt),
	};
	const scope = {
		clusterUid: tuple.clusterUid,
		namespaceUid: tuple.namespaceUid,
		installationId: tuple.installationId,
	};
	const unknownRanges = ["1", "2"].map((source) => ({
		...scope,
		appSource: source.repeat(40),
		templateId: "codex",
	}));
	const declared = {
		schemaVersion: 1,
		kind: "agent-infra-production-preflight-cutover",
		executorSha,
		...cutover,
		legacyRuns: [
			{
				run: 120,
				attempt: 1,
				executorSha: legacySha,
				receipt: { phase: "plan", id: 12, digest: `sha256:${"a".repeat(64)}` },
			},
		],
		measurements: { [measurementTupleKey(tuple)]: "no-prior-attempt" },
		unknownRanges,
	};
	const nativeLegacy = { ...nativeRun, id: 120, head_sha: legacySha };
	let retiredAttempt = nativeRun;
	let readRetirement = () => artifact;
	const reader = {
		json(path, paginate) {
			if (path === "actions/workflows/deploy-production.yml")
				return { id: 10, path: workflowPath };
			if (path.startsWith("actions/workflows/10/runs?")) {
				assert.equal(paginate, true);
				return [
					{ total_count: 2, workflow_runs: [nativeRun] },
					{ total_count: 2, workflow_runs: [nativeLegacy] },
				];
			}
			if (path === "actions/runs/121/attempts/1/jobs?per_page=100")
				return {
					total_count: 1,
					jobs: [
						{
							name: "Apply",
							status: "completed",
							conclusion: "success",
							run_id: 121,
							run_attempt: 1,
							head_sha: retirementSha,
						},
					],
				};
			if (path === "actions/runs/120/attempts/1/jobs")
				return {
					total_count: 1,
					jobs: [{ status: "completed", name: "Plan" }],
				};
			if (path === "actions/runs/120/attempts/1") return nativeLegacy;
			assert.equal(path, "actions/runs/121/attempts/1");
			return retiredAttempt;
		},
		readVerified(run, name, member) {
			assert.equal(member, "deploy-receipt.json");
			if (run === 120) {
				assert.equal(name, "deploy-plan-receipt-1");
				return {
					id: 12,
					digest: declared.legacyRuns[0].receipt.digest,
					run: { id: 120, head_sha: legacySha, head_branch: "main" },
					text: JSON.stringify({
						...retirementReceipt,
						phase: "plan",
						command: "deploy",
						run: { id: "120", attempt: "1" },
					}),
				};
			}
			assert.deepEqual([run, name], [121, "deploy-apply-receipt-1"]);
			return readRetirement();
		},
	};
	const store = createPreflightAttemptStore(secret().request);
	const verify = (check) =>
		recordProtectedLegacyCutover(
			declared,
			executorSha,
			[tuple],
			reader,
			store,
			() => JSON.stringify({ kind: "List", items: [] }),
			(sha) => sha === legacySha,
			{ sourcePublishedAt: "2026-12-01T00:00:00Z", currentRun: 200 },
			{ ...check, readReceiver: () => assert.fail("unexpected receiver") },
		);
	const originalPlanProof = await verify({ phase: "plan" });
	assert.equal((await store.read(tuple)).status, "legacy-unverified");

	const rejectHistory = () =>
		assert.rejects(
			verify({ phase: "plan" }),
			/PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED/u,
		);
	for (const [name, overrides] of [
		["wrong schema", { schemaVersion: 2 }],
		["wrong kind", { kind: "other" }],
		["wrong phase", { phase: "plan" }],
		["wrong receipt run", { run: { id: "122", attempt: "1" } }],
		["wrong receipt attempt", { run: { id: "121", attempt: "2" } }],
		["wrong receipt executor", { retirement: { executorSha: legacySha } }],
		["measurement Apply despite retirement title", { command: "deploy" }],
	]) {
		await t.test(name, () => {
			readRetirement = () => ({
				...artifact,
				text: JSON.stringify({ ...retirementReceipt, ...overrides }),
			});
			return rejectHistory();
		});
	}
	await t.test("cannot establish the verified artifact", async () => {
		readRetirement = () => undefined;
		await rejectHistory();
		readRetirement = () => {
			throw new Error("PREVIEW_ARTIFACT_DIGEST_INVALID");
		};
		await rejectHistory();
		readRetirement = () => ({ ...artifact, text: "{" });
		await rejectHistory();
		readRetirement = () => ({
			...artifact,
			run: { ...artifact.run, head_sha: legacySha },
		});
		await rejectHistory();
		readRetirement = () => ({
			...artifact,
			run: { ...artifact.run, head_repository_id: 2 },
		});
		await rejectHistory();
	});
	readRetirement = () => artifact;
	for (const overrides of [
		{ run_attempt: 2 },
		{ workflow_id: 11 },
		{ event: "push" },
		{ head_branch: "other" },
	]) {
		retiredAttempt = { ...nativeRun, ...overrides };
		await rejectHistory();
	}
	retiredAttempt = nativeRun;
	readRetirement = () => ({
		...artifact,
		id: 22,
		digest: `sha256:${"c".repeat(64)}`,
	});
	await assert.rejects(
		verify({ phase: "apply", originalPlanProof }),
		/PREFLIGHT_CUTOVER_PLAN_UNCONFIRMED/u,
	);
	readRetirement = () => artifact;
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	await verify({ phase: "apply", originalPlanProof });
	assert.equal((await store.read(tuple)).status, "available");
	for (const range of unknownRanges) {
		assert.equal(
			(await store.read({ ...tuple, appSource: range.appSource })).status,
			"legacy-unknown",
		);
	}
});

test("cutover reconciles a protected deploy refusal before new measurement authorization", async (t) => {
	const historyExecutor = "7".repeat(40);
	const currentExecutor = "8".repeat(40);
	const oldExecutor = "6".repeat(40);
	const tree = "9".repeat(40);
	const repo = { id: 1000, full_name: "AgoraIO-Extensions/agent-infra" };
	const workflow = { id: 10, path: ".github/workflows/deploy-production.yml" };
	const attempt = {
		id: 121,
		workflow_id: workflow.id,
		path: workflow.path,
		head_branch: "main",
		event: "workflow_dispatch",
		run_attempt: 1,
		status: "completed",
		conclusion: "failure",
		head_sha: historyExecutor,
		repository: repo,
		head_repository: repo,
	};
	const legacy = { ...attempt, id: 120, head_sha: oldExecutor };
	const protectedJob = {
		run_id: attempt.id,
		run_attempt: 1,
		head_sha: historyExecutor,
		status: "completed",
	};
	const gate = { name: "gate", exitCode: 0 };
	const common = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		command: "deploy",
		run: { id: "121", attempt: "1" },
		version: "v0.1.24",
		publication: { runId: 140, attempt: 1 },
		helmCommit: "4".repeat(40),
		sourceSha: tuple.appSource,
		revisionBefore: 170,
		preflight: "required",
		preflightTool: {
			sourceSha: historyExecutor,
			treeSha: tree,
			protocolVersion: 1,
		},
		preflightMeasurementKeys: Array.from({ length: 6 }, (_, i) =>
			String(i + 1).repeat(64),
		),
	};
	const plan = {
		...common,
		phase: "plan",
		passed: true,
		approval: { required: true, reasons: ["capacity"] },
	};
	const apply = {
		...common,
		phase: "apply",
		passed: false,
		revisionAfter: 170,
		steps: [gate],
		approval: { ...plan.approval, approved: true },
		error:
			"DEPLOY_PREFLIGHT_CUTOVER_UNCONFIRMED: legacy measurement eligibility is unknown for the planned target",
	};
	const step = (name, conclusion = "success") => ({ name, conclusion });
	const jobs = [
		{
			...protectedJob,
			name: "Plan",
			conclusion: "success",
			steps: [
				step("Download trusted executor code"),
				step("Plan"),
				step("Upload plan receipt"),
			],
		},
		{
			...protectedJob,
			name: "candidate / candidate",
			conclusion: "success",
			steps: [],
		},
		{
			...protectedJob,
			name: "Approve",
			conclusion: "success",
			steps: [step("Record approval")],
		},
		{
			...protectedJob,
			name: "Apply",
			conclusion: "failure",
			steps: [
				step("Download trusted executor code"),
				step("Apply", "failure"),
				step("Upload apply receipt"),
			],
		},
	];
	const artifact = (id, receipt, executor = historyExecutor) => ({
		id,
		digest: `sha256:${String(id).padStart(64, "0")}`,
		text: JSON.stringify(receipt),
		run: {
			id: Number(receipt.run?.id ?? attempt.id),
			head_sha: executor,
			head_branch: "main",
			repository_id: repo.id,
			head_repository_id: repo.id,
		},
	});
	const originalPlan = artifact(21, plan);
	const originalApply = artifact(22, apply);
	const legacyArtifact = artifact(
		12,
		{ ...plan, run: { id: "120", attempt: "1" } },
		oldExecutor,
	);
	const records = {
		"actions/workflows/deploy-production.yml": workflow,
		"actions/runs/120/attempts/1": legacy,
		"actions/runs/120/attempts/1/jobs": {
			total_count: 1,
			jobs: [{ name: "Plan", status: "completed" }],
		},
		"actions/runs/121/attempts/1": attempt,
		"actions/runs/121/attempts/1/jobs?per_page=100": {
			total_count: jobs.length,
			jobs,
		},
		[`git/commits/${historyExecutor}`]: {
			sha: historyExecutor,
			tree: { sha: tree },
		},
	};
	let historicalPlan = originalPlan;
	let historicalApply = originalApply;
	let codeSourceUnchanged = true;
	const reader = {
		json(path) {
			if (path.startsWith("actions/workflows/10/runs?"))
				return [{ total_count: 2, workflow_runs: [attempt, legacy] }];
			if (path.startsWith("contents/")) {
				const [file, ref] = path.slice("contents/".length).split("?ref=");
				assert.equal(ref, historyExecutor);
				const bytes = readFileSync(new URL(`../${file}`, import.meta.url));
				const sha = createHash("sha1")
					.update(`blob ${bytes.length}\0`)
					.update(bytes)
					.digest("hex");
				return {
					type: "file",
					path: file,
					sha: codeSourceUnchanged ? sha : oldExecutor,
				};
			}
			assert(Object.hasOwn(records, path), path);
			return records[path];
		},
		readVerified(run, name, member) {
			assert.equal(member, "deploy-receipt.json");
			if (run === 120 && name === "deploy-plan-receipt-1")
				return legacyArtifact;
			assert.equal(run, 121);
			if (name === "deploy-plan-receipt-1") return historicalPlan;
			assert.equal(name, "deploy-apply-receipt-1");
			return historicalApply;
		},
	};
	const { clusterUid, namespaceUid, installationId } = tuple;
	const unknownRanges = ["1", "2"].map((source) => ({
		clusterUid,
		namespaceUid,
		installationId,
		appSource: source.repeat(40),
		templateId: tuple.templateId,
	}));
	const store = createPreflightAttemptStore(secret().request);
	const input = {
		...cutover,
		schemaVersion: 1,
		kind: "agent-infra-production-preflight-cutover",
		executorSha: currentExecutor,
		legacyRuns: [
			{
				run: 120,
				attempt: 1,
				executorSha: oldExecutor,
				receipt: {
					phase: "plan",
					id: legacyArtifact.id,
					digest: legacyArtifact.digest,
				},
			},
		],
		measurements: { [measurementTupleKey(tuple)]: "no-prior-attempt" },
		unknownRanges,
	};
	const verify = (phase, originalPlanProof) =>
		recordProtectedLegacyCutover(
			input,
			currentExecutor,
			[tuple],
			reader,
			store,
			() => JSON.stringify({ kind: "List", items: [] }),
			(source) => source === oldExecutor,
			{ sourcePublishedAt: "2026-12-01T00:00:00Z", currentRun: 200 },
			{
				phase,
				originalPlanProof,
				readReceiver: () => assert.fail("unexpected receiver"),
			},
		);
	const originalPlanProof = await verify("plan");
	assert.equal((await store.read(tuple)).status, "legacy-unverified");

	const historyUnconfirmed = /PREFLIGHT_CUTOVER_HISTORY_UNCONFIRMED/u;
	await t.test(
		"rejects the wrong source or missing native evidence",
		async () => {
			historicalPlan = undefined;
			await assert.rejects(verify("plan"), historyUnconfirmed);
			historicalPlan = {
				...originalPlan,
				run: { ...originalPlan.run, head_sha: common.sourceSha },
			};
			await assert.rejects(verify("plan"), historyUnconfirmed);
			historicalPlan = originalPlan;
			codeSourceUnchanged = false;
			await assert.rejects(verify("plan"), historyUnconfirmed);
			codeSourceUnchanged = true;
		},
	);
	for (const [name, overrides] of [
		["different published App", { sourceSha: historyExecutor }],
		["different environment", { helmCommit: "5".repeat(40) }],
		["different version", { version: "v0.1.25" }],
		["wrong phase", { phase: "plan" }],
		[
			"wrong tool",
			{
				preflightTool: { ...common.preflightTool, sourceSha: common.sourceSha },
			},
		],
		[
			"wrong tool tree",
			{ preflightTool: { ...common.preflightTool, treeSha: common.sourceSha } },
		],
		[
			"wrong protocol",
			{ preflightTool: { ...common.preflightTool, protocolVersion: 2 } },
		],
		[
			"different measurement keys",
			{ preflightMeasurementKeys: [measurementTupleKey(tuple)] },
		],
		["different rejection", { error: "DEPLOY_FAILED" }],
		["a forward publication phase", { forwardPublication: {} }],
		["a possible earlier reservation", { preflightRecheckOriginal: true }],
		[
			"a possible send step",
			{ steps: [gate, { name: "template preflight", exitCode: 0 }] },
		],
	]) {
		await t.test(name, async () => {
			historicalApply = artifact(22, { ...apply, ...overrides });
			await assert.rejects(verify("plan"), historyUnconfirmed);
		});
	}

	await t.test(
		"counts a bound volume Apply without admitting an anonymous impostor",
		async () => {
			const detail = {
				approvedSha256:
					"0fcb1ae75d058c1ddede6f601a314eacd0bd5988844535c8673835e6b4764ed9",
				policySha256:
					"070abbd967c1805ab5ea31d72cd90422bf186bfdab16060e13ce4af273ab0bf3",
				planSha256: "a".repeat(64),
				counts: {
					pending: 0,
					retained: 0,
					changed: 0,
					unknown: 1,
					reconcilable: 0,
					completed: 83,
				},
			};
			const volumePlan = { stage: "apply-preflight-completed", ...detail };
			const volumeApply = { stage: "apply-incomplete", ...detail };
			historicalPlan = artifact(21, volumePlan);
			historicalApply = artifact(22, volumeApply);
			await assert.rejects(verify("plan"), historyUnconfirmed);
			attempt.display_title =
				"workflow_dispatch | deploy-production | agent-volume-apply";
			try {
				const binding = await verify("plan");
				assert.notEqual(binding, originalPlanProof);
				for (const invalid of [
					artifact(22, { ...volumeApply, planSha256: "b".repeat(64) }),
					artifact(22, { ...volumeApply, sourceSha: historyExecutor }),
					artifact(22, volumeApply, oldExecutor),
				]) {
					historicalApply = invalid;
					await assert.rejects(verify("plan"), historyUnconfirmed);
				}
				historicalApply = artifact(22, volumeApply);
				await assert.rejects(
					verify("apply", originalPlanProof),
					/PREFLIGHT_CUTOVER_PLAN_UNCONFIRMED/u,
				);
			} finally {
				delete attempt.display_title;
			}
		},
	);

	historicalApply = originalApply;
	historicalPlan = artifact(23, plan);
	await assert.rejects(
		verify("apply", originalPlanProof),
		/PREFLIGHT_CUTOVER_PLAN_UNCONFIRMED/u,
	);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	historicalPlan = originalPlan;
	await verify("apply", originalPlanProof);
	assert.equal((await store.read(tuple)).status, "available");
	for (const range of unknownRanges) {
		assert.equal(
			(await store.read({ ...tuple, appSource: range.appSource })).status,
			"legacy-unknown",
		);
	}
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
		legacyReceivers: [
			{ kind: "Pod", name: "ack-preflight-codex-original", uid: "original" },
		],
	};
	let status = "in_progress";
	let hasSender = true;
	let deniedOldEntry = true;
	let oldPreflight = "reuse";
	let omitted = false;
	let archived = false;
	let retained = false;
	const historyWindow = {
		sourcePublishedAt: "2026-12-01T00:00:00Z",
		currentRun: 200,
	};
	const native = {
		readVerified(run, name, file) {
			const phase = name === "deploy-plan-receipt-1" ? "plan" : "apply";
			assert.deepEqual(
				[run, name, file],
				[120, `deploy-${phase}-receipt-1`, "deploy-receipt.json"],
			);
			assert(phase === "apply" || archived);
			return {
				id: phase === "plan" ? 11 : 12,
				digest: `sha256:${(phase === "plan" ? "b" : "a").repeat(64)}`,
				run: { id: 120, head_sha: oldSha, head_branch: "main" },
				text: JSON.stringify({
					schemaVersion: 1,
					kind: "agent-infra-production-deploy",
					phase,
					command: "deploy",
					preflight: oldPreflight,
					sourceSha: tuple.appSource,
					steps: [],
					run: { id: "120", attempt: "1" },
					...(archived && {
						passed: true,
						helmCommit: "9".repeat(40),
						log: "deploy-log-120-1-apply",
						logNamespace: "agent-infra-deploy-logs",
						steps: [
							{ name: "template preflight", exitCode: 0 },
							...(retained
								? [{ name: "retained capacity preflight", exitCode: 0 }]
								: []),
						],
					}),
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
			items: [
				{
					kind: "Pod",
					metadata: {
						name: "original-business-session",
						namespace: "agent-infra",
						uid: "existing-business-uid",
						labels: { "app.kubernetes.io/component": "session-runtime" },
					},
					spec: {
						containers: [
							{ name: "runtime", image: `app@${tuple.imageDigest}` },
						],
					},
				},
				...(hasSender
					? [
							{
								kind: "Pod",
								metadata: {
									name: "ack-preflight-codex-original",
									namespace: "agent-infra",
									uid: "original",
									labels: {
										"agent-infra.validation-source": "2".repeat(40),
										"agent-infra.validation-owner": "original-owner",
									},
								},
								spec: {
									containers: [
										{
											name: "runtime",
											image: `app@sha256:${"3".repeat(64)}`,
											env: [
												{
													name: "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
													value: "original-key",
												},
												{
													name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
													valueFrom: {
														secretKeyRef: {
															name: "original-service",
															key: "service-token",
														},
													},
												},
											],
										},
									],
								},
								status: {
									containerStatuses: [
										{ name: "runtime", imageID: `sha256:${"3".repeat(64)}` },
									],
								},
							},
						]
					: []),
			],
		});
	let namedReadDenied = false;
	const readReceiver = (kind, name) => {
		assert.equal(name, "ack-preflight-codex-original");
		if (namedReadDenied) throw new Error("fixture receiver permission denied");
		return (
			JSON.stringify(
				JSON.parse(listResources()).items.find(
					(item) => item.kind === kind && item.metadata.name === name,
				),
			) ?? ""
		);
	};
	const reconcile = async () => {
		const execute = (check) =>
			recordProtectedLegacyCutover(
				proof,
				executorSha,
				[tuple],
				native,
				store,
				listResources,
				() => deniedOldEntry,
				historyWindow,
				{ ...check, readReceiver },
			);
		const originalPlanProof = await execute({ phase: "plan" });
		assert.equal((await store.read(tuple)).status, "legacy-unverified");
		return execute({ phase: "apply", originalPlanProof });
	};

	await assert.rejects(
		reconcile(),
		/PREFLIGHT_CUTOVER_ORIGINAL_RUN_UNCONFIRMED/u,
	);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	status = "completed";
	await assert.rejects(reconcile(), /PREFLIGHT_CUTOVER_LEGACY_SENDER_LIVE/u);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	hasSender = false;
	namedReadDenied = true;
	await assert.rejects(reconcile(), /fixture receiver permission denied/u);
	assert.equal((await store.read(tuple)).status, "legacy-unverified");
	namedReadDenied = false;
	await reconcile();
	assert.equal((await store.read(tuple)).status, "available");

	const uncertain = createPreflightAttemptStore(secret().request);
	deniedOldEntry = false;
	const repeat = async () => {
		const execute = (check) =>
			recordProtectedLegacyCutover(
				proof,
				executorSha,
				[tuple],
				native,
				uncertain,
				listResources,
				() => deniedOldEntry,
				historyWindow,
				{ ...check, readReceiver },
			);
		const originalPlanProof = await execute({ phase: "plan" });
		return execute({ phase: "apply", originalPlanProof });
	};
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

	archived = true;
	const adopted = "2026-12-05T02:52:21.039Z";
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const digest = (value) => createHash("sha256").update(value).digest("hex");
	const output = Buffer.from(
		`codex ${tuple.imageDigest.slice(7, 19)} attempt 1: passed in 184s\nadopted codex at ${adopted} for namespace agent-infra (${tuple.namespaceUid})\ncapacity profiles: 114 (1 new), resourceConfigurationHash ${tuple.resourceHash}\n`,
	);
	const files = {};
	const candidate = {
		templateId: "codex",
		status: "passed",
		sourceCommit: tuple.appSource,
		executionId: "old-execution",
		imageDigest: tuple.imageDigest,
	};
	const projection = {
		executionId: candidate.executionId,
		imageDigest: tuple.imageDigest,
	};
	files["evidence/template-validation/codex/candidate.json"] =
		encode(candidate);
	files["evidence/template-validation/codex/preflight.json"] =
		encode(projection);
	files["api/template-validation-codex.json"] = encode({
		candidate,
		adoption: {
			adoptedAt: Date.parse(adopted),
			target: {
				sourceCommit: tuple.appSource,
				namespace: "agent-infra",
				namespaceUid: tuple.namespaceUid,
				clusterUid: tuple.clusterUid,
				installationId: tuple.installationId,
			},
			provenance: {
				candidateFileSha256: digest(JSON.stringify(candidate)),
				preflightFileSha256: digest(JSON.stringify(projection)),
			},
		},
	});
	const capacity = {
		scope: "ack-runtime-capacity",
		sourceCommit: tuple.appSource,
		imageDigest: tuple.imageDigest,
		computeInstanceId: "eci-original",
		resourceConfigurationHash: tuple.resourceHash,
		terminalStatus: "completed",
		replyMatched: true,
	};
	files[`evidence/capacity/${digest(JSON.stringify(capacity))}.json`] =
		encode(capacity);
	const legacy = createPreflightAttemptStore(secret().request);
	const storeWithArchive = {
		...legacy,
		archivedMeasurements: async () => [{ source: tuple.appSource, files }],
	};
	proof.legacyRuns[0].archiveProof = {
		plan: { id: 11, digest: `sha256:${"b".repeat(64)}` },
		log: { uid: "protected-original-log", outputSha256: digest(output) },
	};
	let log = gzipSync(Buffer.from("mismatched original bytes"));
	const withArchive = (check, store = storeWithArchive) =>
		recordProtectedLegacyCutover(
			proof,
			executorSha,
			[tuple],
			native,
			store,
			listResources,
			() => deniedOldEntry,
			historyWindow,
			{
				...check,
				readReceiver,
				readLegacyLog: (namespace, name) =>
					JSON.stringify({
						metadata: { namespace, name, uid: "protected-original-log" },
						data: { "output.log.gz": log.toString("base64") },
					}),
			},
		);
	await assert.rejects(
		withArchive({ phase: "plan" }),
		/PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED/u,
	);
	log = gzipSync(output);
	const originalPlanProof = await withArchive({ phase: "plan" });
	assert.equal((await legacy.read(tuple)).status, "legacy-unverified");
	await withArchive({ phase: "apply", originalPlanProof });
	assert.equal((await legacy.read(tuple)).status, "available");
	assert.equal(
		(await legacy.read({ ...tuple, sessionCompute: "eci" })).status,
		"legacy-unknown",
	);
	retained = true;
	const withRetained = createPreflightAttemptStore(secret().request);
	const retainedStore = {
		...withRetained,
		archivedMeasurements: storeWithArchive.archivedMeasurements,
	};
	const retainedProof = await withArchive({ phase: "plan" }, retainedStore);
	await withArchive(
		{ phase: "apply", originalPlanProof: retainedProof },
		retainedStore,
	);
	assert.equal((await withRetained.read(tuple)).status, "legacy-unknown");
});

test("protected rendering verifies the selected native App contract and keeps SDK rendering exact", async (t) => {
	const tool = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
	const git = (...args) =>
		execFileSync("git", args, { cwd: tool, encoding: "utf8" }).trim();
	const toolSource = {
		sourceSha: git("rev-parse", "HEAD"),
		treeSha: git("write-tree"),
		protocolVersion: 1,
	};
	for (const contract of ["legacy", "modern", "sdk", "unsupported"]) {
		await t.test(contract, async (scenario) => {
			const directory = realpathSync(
				mkdtempSync(join(tmpdir(), "protected-app-render-")),
			);
			scenario.after(() => rmSync(directory, { recursive: true, force: true }));
			const worktree = join(directory, "source");
			const sourceCommit = createProtectedPreflightApp(
				worktree,
				tool,
				contract === "sdk" ? "modern" : contract,
			);
			const proof = join(directory, "proof.json");
			const job = {
				schemaVersion: 1,
				scope: "isolated-template-real-model",
				templateId: "claude",
				driver: "claude",
				protocol: "anthropic-messages-v1",
				imageReference: "registry.example.test/runtime@" + tuple.imageDigest,
				imageDigest: tuple.imageDigest,
				modelId: "fixture-model",
				modelOptionId: "fixture:model",
				reasoningLevel: "high",
				configurationRevision: "fixture-revision",
				runtimeConfigVersion: "fixture-v1",
				operatorApprovalRef: "synthetic",
				approvedRelayOrigin: "https://relay.example.test",
				expectedResourceLimits: { cpu: "1", memory: "2Gi" },
				placement: {
					nodeSelector: {
						type: "virtual-kubelet",
						"kubernetes.io/arch": "amd64",
					},
				},
				outputDirectory: directory,
				grantPrivateKeyFile: join(directory, "no-grant"),
				runtimeServiceTokenFile: join(directory, "no-token"),
				namespace: "agent-infra",
				sourceCommit,
				worktree,
				kubeconfig: join(directory, "no-cluster"),
				relayKeyFile: join(directory, "no-relay"),
				...(contract === "sdk" && {
					templateId: "codex",
					driver: "codex",
					protocol: "openai-responses-v1",
					transport: "paseo-sdk-pod",
					resourceProfileRef: "codex-fixture",
					storageSize: "1Gi",
					storageClassName: "disk",
					modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
					dnsEgress: [{ ip: "192.0.2.2" }],
					validationContext: {
						namespace: "agent-infra",
						sourceCommit,
						clusterUid: "cluster",
						namespaceUid: "namespace",
						installationId: "installation",
					},
				}),
			};
			const env = {
				AGENT_INFRA_PRODUCTION_PHASE: "apply",
				AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
				AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: proof,
				AGENT_INFRA_SOURCE_WORKTREE: worktree,
				AGENT_INFRA_RELAY_KEY_FILE: job.relayKeyFile,
				KUBECONFIG: job.kubeconfig,
				GITHUB_WORKSPACE: tool,
				GITHUB_SHA: toolSource.sourceSha,
				GITHUB_RUN_ID: "17",
				GITHUB_RUN_ATTEMPT: "1",
				AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: toolSource.treeSha,
				PROTECTED_PREFLIGHT_APP_DRIFT: "",
			};
			const before = Object.fromEntries(
				Object.keys(env).map((key) => [key, process.env[key]]),
			);
			Object.assign(process.env, env);
			scenario.after(() => {
				for (const [key, value] of Object.entries(before)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			});
			const writeProof = (source = sourceCommit, tool = toolSource) =>
				writeFileSync(
					proof,
					JSON.stringify({
						schemaVersion: 2,
						sourceCommit: source,
						tool,
						run: "17",
						attempt: "1",
						measurementKeys: [],
					}),
					{ mode: 0o600 },
				);
			writeProof();
			const render = (requestedJob = job) =>
				runProtectedDeployedTemplate(
					{ job: requestedJob },
					{
						validate: validateTemplatePreflightJob,
						prepare: prepareDeployedTemplatePreflightJob,
						render: renderTemplatePreflightPod,
						async execute(planned, _compute, app) {
							assert.equal(planned.sourceCommit, requestedJob.sourceCommit);
							assert.equal(planned.imageDigest, requestedJob.imageDigest);
							assert.equal(planned.protocol, requestedJob.protocol);
							return app.render({
								job: planned,
								owner: "source-fixture",
								publicKey: "synthetic-key",
								modelConfig: "{}",
								serviceToken: "synthetic-token",
							});
						},
					},
				);
			if (contract === "unsupported") {
				await assert.rejects(render(), {
					message: "PREFLIGHT_PROTECTED_APP_UNSUPPORTED",
				});
				return;
			}
			const output = await render();
			const envName =
				contract === "sdk" ? "SESSION_SCOPE" : "CONTAINER_BOUNDARY_SCOPE";
			const scope = output.pod.spec.containers[0].env.find(
				({ name }) => name === "AGENT_INFRA_RUNTIME_" + envName,
			).value;
			assert.equal(
				scope,
				contract === "legacy"
					? "ack-preflight-claude-source-f"
					: contract === "sdk"
						? "template-validation-agent-codex-source-f:ack-preflight-codex-source-f"
						: "template-validation-agent-claude-source-f:ack-preflight-claude-source-f",
			);
			for (const field of contract === "sdk"
				? ["attestation", "resources"]
				: [
						"name",
						"agent",
						"owner",
						"scope",
						"other-contract",
						"attestation",
						"key",
						"source",
						"config",
						"image",
						"resources",
					]) {
				process.env.PROTECTED_PREFLIGHT_APP_DRIFT = field;
				await assert.rejects(
					render(),
					{ message: "PREFLIGHT_PROTECTED_APP_DRIFT" },
					field,
				);
			}
			if (contract === "modern") {
				process.env.PROTECTED_PREFLIGHT_APP_DRIFT = "";
				const wrongSource = "e".repeat(40);
				writeProof(wrongSource);
				await assert.rejects(render({ ...job, sourceCommit: wrongSource }), {
					message: "PREFLIGHT_PROTECTED_APP_DRIFT",
				});
				const wrongTree = "e".repeat(40);
				writeProof(sourceCommit, { ...toolSource, treeSha: wrongTree });
				process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = wrongTree;
				await assert.rejects(render(), {
					message: "PREFLIGHT_PROTECTED_TOOL_DRIFT",
				});
			}
		});
	}
});

const kubeconfig = process.env.AGENT_INFRA_PREFLIGHT_CAS_KUBECONFIG;
const context = "kind-agent-infra-5192";
const recoveryImage = process.env.AGENT_INFRA_PREFLIGHT_RECOVERY_IMAGE;
const fixedRecoveryApp = process.env.AGENT_INFRA_PREFLIGHT_RECOVERY_APP;
for (const [failure, scenario] of [
	[
		undefined,
		"first measures and stores a strict result through the Runtime receiver",
	],
	["probe", "retains the original receiver when its probe response is lost"],
	["kubectl-stderr", "captures private stderr from a failed runner subprocess"],
	["journal", "identifies model-facts readback failure after event replay"],
	["render", "reports only the fixed code when the selected App render drifts"],
	[
		"retry-budget",
		"allocates the last authorized retry through protected preparation and refuses a fourth",
	],
	[
		"events",
		"retains the original submission when Runtime event readback fails",
	],
	[
		"cleanup",
		"reports the cleanup failure that overrides a Pod readback failure",
	],
])
	test(`the protected production CLI ${scenario}`, {
		skip:
			failure !== "render" &&
			failure !== "retry-budget" &&
			!fixedRecoveryApp &&
			"requires the independently checked-out and built App source",
		timeout: 90_000,
	}, async (t) => {
		const directory = realpathSync(
			mkdtempSync(join(tmpdir(), "production-preflight-cli-")),
		);
		t.after(() => rmSync(directory, { recursive: true, force: true }));
		const toolDirectory = fileURLToPath(new URL("..", import.meta.url));
		const git = (source, ...args) =>
			execFileSync("git", ["--no-replace-objects", "-C", source, ...args], {
				encoding: "utf8",
			}).trim();
		const tool = {
			sourceSha: git(toolDirectory, "rev-parse", "HEAD"),
			treeSha: git(toolDirectory, "write-tree"),
			protocolVersion: 1,
		};
		const appDirectory = join(directory, "source");
		const syntheticApp = failure === "render" || failure === "retry-budget";
		let sourceCommit;
		if (syntheticApp)
			sourceCommit = createProtectedPreflightApp(
				appDirectory,
				toolDirectory,
				"modern",
			);
		else {
			sourceCommit = git(fixedRecoveryApp, "rev-parse", "HEAD");
			symlinkSync(fixedRecoveryApp, appDirectory);
		}
		const bin = join(directory, "bin");
		mkdirSync(bin);
		const kubeFixture = fileURLToPath(
			new URL("./support/production-preflight-kubectl.mjs", import.meta.url),
		);
		writeFileSync(
			join(bin, "kubectl"),
			`#!/bin/sh\nexec "${process.execPath}" "${kubeFixture}" "$@"\n`,
			{ mode: 0o700 },
		);
		const target = {
			sourceCommit,
			namespace: "agent-infra",
			clusterUid: "cluster-1",
			namespaceUid: "namespace-1",
			installationId: "installation-1",
		};
		const kubeconfig = join(directory, "no-cluster-kubeconfig");
		const outputDirectory = join(directory, "output");
		const relayKeyFile = join(directory, "relay-input");
		const runtimeServiceTokenFile = join(directory, "service-input");
		writeFileSync(relayKeyFile, `isolated-model-fixture-${randomUUID()}`, {
			mode: 0o600,
		});
		writeFileSync(
			runtimeServiceTokenFile,
			`isolated-service-fixture-${randomUUID()}`,
			{ mode: 0o600 },
		);
		const job = validateTemplatePreflightJob({
			schemaVersion: 1,
			scope: "isolated-template-real-model",
			kubeconfig,
			namespace: target.namespace,
			sourceCommit,
			templateId: "codex",
			driver: "codex",
			protocol: "openai-responses-v1",
			operatorApprovalRef: "synthetic",
			worktree: appDirectory,
			outputDirectory,
			imageReference: `registry.example.test/runtime@${tuple.imageDigest}`,
			imageDigest: tuple.imageDigest,
			modelId: "fixture-model",
			modelOptionId: "fixture:model",
			reasoningLevel: "high",
			configurationRevision: "preflight-fixture-revision",
			runtimeConfigVersion: "fixture-runtime-v1",
			approvedRelayOrigin: "https://relay.example.test",
			grantPrivateKeyFile: join(directory, "unavailable-grant"),
			runtimeServiceTokenFile,
			relayKeyFile,
			transport: "paseo-sdk-pod",
			resourceProfileRef: "codex-fixture",
			storageSize: "1Gi",
			storageClassName: "disk",
			expectedResourceLimits: { cpu: "1", memory: "2Gi" },
			modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
			dnsEgress: [{ ip: "192.0.2.2" }],
			placement: {
				nodeSelector: {
					type: "virtual-kubelet",
					"kubernetes.io/arch": "amd64",
				},
			},
			validationContext: target,
		});
		const measured = measurementTupleForPreflightJob(job, target);
		const protection = join(directory, "preflight-protection.json");
		writeFileSync(
			protection,
			JSON.stringify({
				schemaVersion: 2,
				tool,
				sourceCommit,
				run: origin.run,
				attempt: origin.attempt,
				planSha256: origin.planSha256,
				approvalRef: null,
				authorizationRevision: origin.authorizationRevision,
				measurementKeys: [measurementTupleKey(measured)],
			}),
			{ mode: 0o400 },
		);
		const jobFile = join(directory, "job.json");
		writeFileSync(jobFile, JSON.stringify({ job }), { mode: 0o600 });
		const state = join(directory, "kube.json");
		writeFileSync(
			state,
			JSON.stringify({
				store: {
					metadata: {
						name: "production-preflight-results",
						uid: "preflight-fixture-secret",
						resourceVersion: "1",
					},
					data: {},
				},
				resources: {},
			}),
			{ mode: 0o600 },
		);
		const env = {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			KUBECONFIG: kubeconfig,
			GITHUB_WORKSPACE: toolDirectory,
			GITHUB_SHA: tool.sourceSha,
			GITHUB_RUN_ID: origin.run,
			GITHUB_RUN_ATTEMPT: origin.attempt,
			AGENT_INFRA_PRODUCTION_PHASE: "apply",
			AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
			AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tool.treeSha,
			AGENT_INFRA_SOURCE_WORKTREE: appDirectory,
			AGENT_INFRA_RELAY_KEY_FILE: relayKeyFile,
			AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: protection,
			PROTECTED_PREFLIGHT_APP_DRIFT: failure === "render" ? "attestation" : "",
			PROTECTED_PREFLIGHT_FIXTURE: JSON.stringify({
				directory,
				target,
				job,
				measured,
				failure,
			}),
		};
		const kube = (args, input) =>
			execFileSync(
				process.execPath,
				[
					kubeFixture,
					"--kubeconfig",
					kubeconfig,
					"-n",
					"agent-infra-deployer",
					...args,
				],
				{ env, input, encoding: "utf8" },
			);
		const store = createPreflightAttemptStore(kube);
		await store.recordLegacyResolution(measured, {
			...cutover,
			outcome: "no-prior-attempt",
		});
		const script = fileURLToPath(
			new URL("../deploy/ack/template-model-preflight.mjs", import.meta.url),
		);
		const execute = () =>
			promisify(execFile)(
				process.execPath,
				[script, "--production-job", jobFile],
				{ env, timeout: 65_000 },
			);
		const assertDiagnostic = (code) =>
			assert.rejects(execute(), (error) => {
				assert.equal(error.code, 1);
				assert.equal(error.stderr, `${code}\n`);
				assert.doesNotMatch(
					error.stdout,
					/synthetic private|SYNTHETIC_PRIVATE|"status":"passed"/u,
				);
				return true;
			});
		if (failure === "retry-budget") {
			const settled = {
				authorityRef: "protected-sender-closed",
				evidenceSha256: "c".repeat(64),
			};
			for (const [run, validationId] of [
				["91", "initial-validation"],
				["92", "retry-one-validation"],
			]) {
				const prepared = await store.prepare(measured, {
					...origin,
					run,
					validationId,
					principalRef: "production-direct-oidc",
				});
				assert.equal(prepared.status, "prepared");
				await store.recordPreSubmitFailure(
					measured,
					prepared.attempt.reservationRef,
					settled,
				);
			}
			const before = await store.read(measured);
			assert.equal(before.priorRetryAttempt, undefined);
			await assertDiagnostic("ACK_TEMPLATE_PREFLIGHT_POD_STARTUP_CHILD_EXIT");
			const closed = await store.read(measured);
			assert.equal(closed.attempt.origin.run, origin.run);
			assert.deepEqual(closed.priorAttempt, before.priorAttempt);
			assert.deepEqual(closed.priorRetryAttempt, before.attempt);
			assert.equal(closed.attempt.receiverProbe, undefined);
			assert.equal(closed.attempt.submission, undefined);
			// The tool itself closed its reservation as not sent.
			assert.ok(closed.attempt.preSubmitFailure);
			await assertDiagnostic("PREFLIGHT_ORIGINAL_MEASUREMENT_UNCONFIRMED");
			assert.deepEqual(await store.read(measured), closed);
			assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).resources, {});
			assert.equal(existsSync(join(directory, "requests.json")), false);
			return;
		}
		if (failure === "render") {
			await assertDiagnostic("PREFLIGHT_PROTECTED_APP_DRIFT");
			// The render comparison runs before the measurement intent is reserved (workflow Spec §10.3.4).
			const record = await store.read(measured);
			assert.equal(record.status, "available");
			assert.equal(record.attempt, undefined);
			assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).resources, {});
			assert.equal(existsSync(join(directory, "requests.json")), false);
			return;
		}
		if (failure === "cleanup" || failure === "kubectl-stderr") {
			await assertDiagnostic(
				failure === "cleanup"
					? "ACK_TEMPLATE_PREFLIGHT_CLEANUP_ALREADY_EXISTS"
					: "ACK_TEMPLATE_PREFLIGHT_ACK_POD_IMAGE_SOURCE_CHECK_CHILD_EXIT",
			);
			const { attempt } = await store.read(measured);
			assert.ok(attempt.preSubmitFailure);
			assert.equal(attempt.receiverProbe, undefined);
			assert.equal(attempt.submission, undefined);
			return;
		}
		if (failure === "events" || failure === "journal") {
			await assertDiagnostic(
				failure === "events"
					? "ACK_TEMPLATE_PREFLIGHT_ACTUAL_RUNTIME_EVENTS_SYNTAX_ERROR"
					: "ACK_TEMPLATE_PREFLIGHT_MODEL_FACTS_READBACK_SYNTAX_ERROR",
			);
			const { attempt } = await store.read(measured);
			assert.ok(attempt.submission.accepted);
			assert.equal(attempt.submission.evidence, undefined);
			assert.equal(attempt.preSubmitFailure, undefined);
			assert.equal(
				JSON.parse(
					kube(["get", "pod", attempt.submission.actual.podName, "-o", "json"]),
				).metadata.uid,
				attempt.submission.actual.podUid,
			);
			assert.deepEqual(
				JSON.parse(readFileSync(join(directory, "requests.json"), "utf8")),
				{
					accepted: 1,
					rejected: 1,
				},
			);
			return;
		}
		if (failure === "probe") {
			await assertDiagnostic(
				"ACK_TEMPLATE_PREFLIGHT_RUNTIME_RECEIVER_PROBE_CONNECTION_ERROR",
			);
			const { attempt } = await store.read(measured);
			const probe = attempt.receiverProbe;
			assert.match(probe.actual.operationId, /^preflight-foreign-/u);
			assert.equal(probe.denialSha256, undefined);
			assert.equal(attempt.submission, undefined);
			assert.equal(attempt.preSubmitFailure, undefined);
			assert.equal(
				JSON.parse(kube(["get", "pod", probe.actual.podName, "-o", "json"]))
					.metadata.uid,
				probe.actual.podUid,
			);
			assert.deepEqual(
				JSON.parse(readFileSync(join(directory, "requests.json"), "utf8")),
				{ accepted: 0, rejected: 1 },
			);
			assert.deepEqual(
				await store.prepare(measured, {
					...attempt.origin,
					run: "124",
					validationId: "restart",
				}),
				{ status: "existing", attempt },
			);
			return;
		}
		const completion = await execute();
		assert.equal(
			JSON.parse(completion.stdout.trim().split("\n").at(-1)).status,
			"passed",
		);
		const observed = JSON.parse(
			readFileSync(join(directory, "requests.json"), "utf8"),
		);
		assert.deepEqual(observed, { accepted: 1, rejected: 1 });
		const { attempt } = await store.read(measured);
		const artifact = (key) =>
			JSON.parse(Buffer.from(attempt.submission.evidence[key], "base64"));
		assert.equal(
			artifact("validation").executionId,
			attempt.submission.actual.operationId,
		);
		assert.equal(artifact("capacity").terminalStatus, "completed");
		assert.equal(artifact("capacity").computeInstanceId, "eci-fixture");
		assert.ok(attempt.submission.cleanup);
		assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).resources, {});

		const jobDigest = `sha256:${"7".repeat(64)}`;
		const receiptDigest = `sha256:${"8".repeat(64)}`;
		const archived = {
			templateId: measured.templateId,
			imageDigest: measured.imageDigest,
			sessionCompute: measured.sessionCompute,
			resourceHash: measured.resourceHash,
			clusterUid: target.clusterUid,
			namespaceUid: target.namespaceUid,
			installationId: target.installationId,
			executionId: attempt.submission.actual.operationId,
			capacitySha256: "1".repeat(64),
			adoptedAt: Date.now(),
		};
		const archivedBinding = {
			templateId: job.templateId,
			job: { id: 41, digest: jobDigest },
			receipt: { id: 42, digest: receiptDigest },
		};
		const legacySource = {
			run: 123,
			attempt: 1,
			executorSha: tool.sourceSha,
			source: sourceCommit,
			appDirectory,
			original: [archived],
			bindings: [archivedBinding],
		};
		const native = {
			readVerified(run, name, member) {
				assert.equal(run, legacySource.run);
				assert.match(name, /^deploy-preflight-(?:job|receipt)-1-codex$/u);
				const jobMember = member === "job.json";
				return {
					id: jobMember ? 41 : 42,
					digest: jobMember ? jobDigest : receiptDigest,
					text: JSON.stringify(jobMember ? job : artifact("model")),
					run: {
						id: run,
						head_sha: tool.sourceSha,
						head_branch: "main",
						repository_id: 1,
						head_repository_id: 1,
					},
				};
			},
		};
		assert.deepEqual(await readLegacyOperationBindings(native, legacySource), [
			{ key: measurementTupleKey(measured), ...archived },
		]);
		await assert.rejects(
			readLegacyOperationBindings(native, {
				...legacySource,
				original: [{ ...archived, executionId: "foreign-operation" }],
			}),
			/PREFLIGHT_CUTOVER_ORIGINAL_EVIDENCE_UNCONFIRMED/u,
		);

		// Native Plan has only the executor Git tree and the independently built App.
		const cold = join(directory, "cold-executor");
		mkdirSync(cold);
		const tar = join(directory, "executor.tar");
		git(toolDirectory, "archive", `--output=${tar}`, tool.treeSha);
		execFileSync("tar", ["-xf", tar, "-C", cold]);
		for (const name of ["model-catalog", "agent-runtime"])
			assert.equal(
				existsSync(join(cold, "packages", name, "dist", "index.mjs")),
				false,
			);
		const planSha = `sha256:${"a".repeat(64)}`;
		const applySha = `sha256:${"b".repeat(64)}`;
		const oldApply = {
			schemaVersion: 1,
			kind: "agent-infra-production-deploy",
			phase: "apply",
			passed: true,
			command: "deploy",
			run: { id: "123", attempt: "1" },
			helmCommit: "c".repeat(40),
			sourceSha: sourceCommit,
			preflight: "measured",
			log: "deploy-log-123-1-apply",
			logNamespace: "agent-infra-deploy-logs",
			steps: [{ name: "template preflight", exitCode: 0 }],
		};
		const adoption = new Date(archived.adoptedAt).toISOString();
		const bytes = (key) =>
			Buffer.from(attempt.submission.evidence[key], "base64");
		const hash = (data) => createHash("sha256").update(data).digest("hex");
		const rawLog = Buffer.from(
			`codex ${job.imageDigest.slice(7, 19)} attempt 1: passed in 1s\nadopted codex at ${adoption} for namespace agent-infra (${target.namespaceUid})\ncapacity profiles: 1 (1 new), resourceConfigurationHash ${measured.resourceHash}\n`,
		);
		const files = {
			"worker/execution-capacity-profiles.json":
				Buffer.from("{}").toString("base64"),
			"api/template-validation-codex.json": Buffer.from(
				JSON.stringify({
					candidate: artifact("candidate"),
					adoption: {
						adoptedAt: archived.adoptedAt,
						target,
						provenance: {
							candidateFileSha256: hash(bytes("candidate")),
							preflightFileSha256: hash(bytes("validation")),
						},
					},
				}),
			).toString("base64"),
			"evidence/template-validation/codex/candidate.json":
				attempt.submission.evidence.candidate,
			"evidence/template-validation/codex/preflight.json":
				attempt.submission.evidence.validation,
			[`evidence/capacity/${hash(bytes("capacity"))}.json`]:
				attempt.submission.evidence.capacity,
		};
		const candidateTool = "d".repeat(40);
		const cutoverInput = {
			schemaVersion: 1,
			kind: "agent-infra-production-preflight-cutover",
			...cutover,
			executorSha: candidateTool,
			legacyRuns: [
				{
					run: 123,
					attempt: 1,
					executorSha: tool.sourceSha,
					receipt: { phase: "apply", id: 12, digest: applySha },
					archiveProof: {
						plan: { id: 11, digest: planSha },
						log: { uid: "original-log", outputSha256: hash(rawLog) },
						bindings: [archivedBinding],
					},
				},
			],
			measurements: { [measurementTupleKey(measured)]: "no-prior-attempt" },
			unknownRanges: [],
		};
		const stored = {
			metadata: {
				name: "production-preflight-results",
				resourceVersion: "1",
				uid: "original-store",
			},
			data: {
				"results.gz": gzipSync(
					JSON.stringify([
						{
							source: sourceCommit,
							capacity: "1".repeat(64),
							codexOnly: true,
							files,
						},
					]),
				).toString("base64"),
			},
		};
		const artifacts = {
			"deploy-plan-receipt-1": {
				id: 11,
				digest: planSha,
				text: JSON.stringify({ ...oldApply, phase: "plan" }),
			},
			"deploy-apply-receipt-1": {
				id: 12,
				digest: applySha,
				text: JSON.stringify(oldApply),
			},
			"deploy-preflight-job-1-codex": {
				id: 41,
				digest: jobDigest,
				text: JSON.stringify(job),
			},
			"deploy-preflight-receipt-1-codex": {
				id: 42,
				digest: receiptDigest,
				text: JSON.stringify(artifact("model")),
			},
		};
		const coldFixture = join(directory, "cold-plan.json");
		writeFileSync(
			coldFixture,
			JSON.stringify({
				cutoverInput,
				artifacts,
				measured,
				stored,
				candidateTool,
				oldTool: tool.sourceSha,
				appDirectory,
				log: gzipSync(rawLog).toString("base64"),
			}),
			{ mode: 0o600 },
		);
		const coldPlan = await promisify(execFile)(
			process.execPath,
			[
				fileURLToPath(
					new URL("./support/cold-preflight-cutover-plan.mjs", import.meta.url),
				),
				cold,
				coldFixture,
			],
			{ timeout: 15_000 },
		);
		assert.match(coldPlan.stdout, /^[a-f0-9]{64}\n$/u);
	});

const kindRecoveryOptions = {
	skip:
		!(kubeconfig && recoveryImage) &&
		"requires the isolated kind cluster and a pinned Node 24 fixture image",
	timeout: 120_000,
};
test(
	"protected Plan and Apply recover A before enabling unverified B",
	kindRecoveryOptions,
	(t) => exerciseKindRecovery(t, "completed", false),
);
test(
	"a true old C blocks B but a recovery-only Plan still settles A",
	kindRecoveryOptions,
	(t) => exerciseKindRecovery(t, "completed", true),
);
test(
	"protected Apply saves an accepted probe failure after a lost CAS response",
	kindRecoveryOptions,
	(t) => exerciseKindRecovery(t, "failed", false),
);
test(
	"protected Apply saves an accepted probe cancellation after a lost CAS response",
	kindRecoveryOptions,
	(t) => exerciseKindRecovery(t, "cancelled", false),
);

test(
	"protected Apply saves original probe completion without authorizing adoption or another send",
	kindRecoveryOptions,
	(t) => exerciseKindRecovery(t, "completed", false, true),
);

async function exerciseKindRecovery(
	t,
	status,
	withOldReceiver,
	probeOnly = status !== "completed",
) {
	const proofDirectory = realpathSync(
		mkdtempSync(join(tmpdir(), "mixed-preflight-plan-")),
	);
	t.after(() => rmSync(proofDirectory, { recursive: true, force: true }));
	const proofFile = join(proofDirectory, "proof");
	assert.match(recoveryImage, /@sha256:[a-f0-9]{64}$/u);
	const kubeArgs = [
		"--kubeconfig",
		kubeconfig,
		"--context",
		context,
		"-n",
		"agent-infra",
	];
	const kube = (args, input) =>
		execFileSync("kubectl", [...kubeArgs, ...args], {
			encoding: "utf8",
			input,
		});
	assert.equal(kube(["config", "current-context"]).trim(), context);
	kube(["create", "namespace", "agent-infra"]);
	t.after(() => kube(["delete", "namespace", "agent-infra", "--timeout=45s"]));
	const create = (object) =>
		JSON.parse(
			kube(["create", "-f", "-", "-o", "json"], JSON.stringify(object)),
		);
	const storeSecret = "production-preflight-results";
	create({ apiVersion: "v1", kind: "Secret", metadata: { name: storeSecret } });
	const version = () =>
		kube([
			"get",
			"secret",
			storeSecret,
			"-o",
			"jsonpath={.metadata.resourceVersion}",
		]);
	const name = "ack-preflight-codex-original";
	const labels = {
		"agent-infra.validation-owner": name,
		"agent-infra.validation-source": tuple.appSource,
		"agent-infra.validation-scope": "isolated-template-real-model",
	};
	const serviceToken = randomUUID();
	const serviceAccount = create({
		apiVersion: "v1",
		kind: "ServiceAccount",
		metadata: { name, labels },
		automountServiceAccountToken: false,
	});
	const networkPolicy = create({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name, labels },
		spec: {
			podSelector: { matchLabels: labels },
			policyTypes: ["Egress"],
			egress: [],
		},
	});
	const pvc = create({
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: { name, labels },
		spec: {
			storageClassName: "standard",
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: "1Gi" } },
		},
	});
	const secret = create({
		apiVersion: "v1",
		kind: "Secret",
		metadata: { name, labels },
		stringData: { "service-token": serviceToken },
	});
	const publicKey = "synthetic-fixture-verifier";
	const configuration = JSON.stringify({
		configVersion: "fixture-runtime-config",
	});
	const directory = "/var/lib/agent-runtime";
	const resources = {
		requests: { cpu: "10m", memory: "32Mi" },
		limits: { cpu: "100m", memory: "64Mi" },
	};
	create({
		apiVersion: "v1",
		kind: "Pod",
		metadata: { name, labels },
		spec: {
			restartPolicy: "Never",
			terminationGracePeriodSeconds: 1,
			serviceAccountName: name,
			volumes: [{ name: "data", persistentVolumeClaim: { claimName: name } }],
			containers: [
				{
					name: "runtime",
					image: recoveryImage,
					imagePullPolicy: "Never",
					command: ["sleep", "600"],
					resources,
					volumeMounts: [{ name: "data", mountPath: directory }],
					env: [
						{ name: "AGENT_INFRA_RUNTIME_DATA_DIR", value: directory },
						{ name: "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY", value: publicKey },
						{ name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG", value: configuration },
						{
							name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
							valueFrom: { secretKeyRef: { name, key: "service-token" } },
						},
					],
				},
				{
					name: "pi-paseo",
					image: recoveryImage,
					imagePullPolicy: "Never",
					command: ["sleep", "600"],
					resources,
				},
			],
		},
	});
	kube(["wait", "--for=condition=Ready", `pod/${name}`, "--timeout=30s"]);
	const pod = JSON.parse(kube(["get", "pod", name, "-o", "json"]));
	const target = { ...tuple, imageDigest: recoveryImage.split("@").at(-1) };
	const fresh = !probeOnly && { ...target, configurationHash: "f".repeat(64) };
	const operationId = probeOnly
		? "original-foreign-probe"
		: "original-model-execution";
	const hostSessionRef = "original-host-session";
	const tool = {
		sourceSha: "1".repeat(40),
		treeSha: "2".repeat(40),
		protocolVersion: 1,
	};
	const original = {
		...origin,
		tool,
		validationId: operationId,
		approvalRef: `approval-${origin.run}-${origin.attempt}`,
	};
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	const submission = {
		principalId: "original-application",
		agentId: "original-agent",
		turnId: "original-turn",
		generation: 1,
		authorizationRecordId: "original-authorization",
		runtimeOperationDigest: "a".repeat(43),
		authorizationSha256: protectedRuntimeAuthorization({
			podUid: pod.metadata.uid,
			podName: name,
			secretUid: secret.metadata.uid,
			dataDirectory: directory,
			configuration,
			publicKey,
		}),
		success: {
			configurationRevision: "fixture-revision",
			modelId: "fixture-model",
			modelOptionId: "fixture:model",
			reasoningLevel: "high",
			runtimeConfigVersion: "fixture-runtime-config",
			submittedAt: Date.now(),
			podSha256: preflightRuntimePodHash(pod),
			capacityLayoutSha256: readCapacityLayoutSha256(kube, pod),
			runtimeModuleSha256: "0".repeat(64),
			capacity: encode({
				scope: "ack-runtime-capacity",
				schemaVersion: 1,
				sourceCommit: target.appSource,
				imageDigest: target.imageDigest,
				transport: target.transport,
				resourceConfigurationHash: target.resourceHash,
				sessionRuntimePlacement: { compute: "acs" },
				computeInstanceId: "acs-test",
				observedResources: resources,
				observedContainerResources: [
					{ name: "runtime", resources },
					{ name: "pi-paseo", resources },
				],
				storageClassName: "standard",
				storageSize: "1Gi",
				networkDataplaneVerified: false,
				resourceCosts: {
					cpuMillis: 100,
					memoryBytes: 67108864,
					storageBytes: 1073741824,
				},
				pvcUidSha256: "2".repeat(64),
				serviceAccountUidSha256: "3".repeat(64),
				networkPolicyUidSha256: "4".repeat(64),
				networkPolicySpecSha256: "5".repeat(64),
			}),
			ownership: encode({
				schemaVersion: 1,
				kind: "ack-template-owned-resources",
				namespace: "agent-infra",
				templateId: target.templateId,
				sourceCommit: target.appSource,
				imageDigest: target.imageDigest,
				owner: name,
				resources: [
					{ kind: "Pod", name, uid: pod.metadata.uid, state: "created" },
					{ kind: "Secret", name, uid: secret.metadata.uid, state: "created" },
					{
						kind: "PersistentVolumeClaim",
						name,
						uid: pvc.metadata.uid,
						state: "created",
					},
					{
						kind: "ServiceAccount",
						name,
						uid: serviceAccount.metadata.uid,
						state: "created",
					},
					{
						kind: "NetworkPolicy",
						name,
						uid: networkPolicy.metadata.uid,
						state: "created",
					},
				],
			}),
		},
	};
	const sessionId = "original-validation-session";
	const durable = createPreflightAttemptStore(kube);
	await durable.recordLegacyResolution(target, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	let requests = 0;
	let completedAt;
	let failure;
	const runtime = createServer(async (req, res) => {
		try {
			requests++;
			assert.equal(req.url, "/internal/runtime/v4/turns");
			let body = "";
			for await (const part of req) body += part;
			assert.deepEqual(JSON.parse(body), { operationId, sessionId });
			const { attempt } = await durable.read(target);
			const originalOperation = probeOnly
				? attempt.receiverProbe
				: attempt.submission;
			assert.equal(originalOperation.actual.operationId, operationId);
			assert.equal(originalOperation.accepted, undefined);
			const ref = randomUUID();
			const binding = {
				ref,
				agentId: submission.agentId,
				conversationId: sessionId,
				sessionGeneration: 1,
			};
			const authority = {
				workerId: "ack-template-validator",
				authorizationRecordId: submission.authorizationRecordId,
				executionDeliveryFence: 1,
				issuedAt: Date.now() - 1,
				expiresAt: Date.now() + 90_000,
			};
			const host = {
				schemaVersion: 1,
				quarantinedSessions: {},
				sessionBindings: {
					[JSON.stringify([binding.agentId, sessionId])]: hostSessionRef,
				},
				sessions: {
					[hostSessionRef]: {
						hostSessionRef,
						...binding,
						nativeSessionRef: `paseo:${ref}`,
						authority: {
							principal: { kind: "application", id: submission.principalId },
							channelId: "isolated-template-validation",
						},
						highestFences: { [`execution:${operationId}`]: 1 },
						executionAuthorities: { [operationId]: authority },
						operations: {
							[operationId]: {
								operationId,
								executionId: operationId,
								turnId: submission.turnId,
								kind: "submit-turn",
								deliveryFence: 1,
								requestDigest: submission.runtimeOperationDigest,
								state: "resolved",
								result: { outcome: "accepted", status: "running" },
							},
						},
					},
				},
			};
			completedAt = Date.now();
			const occurredAt = new Date(completedAt).toISOString();
			const journal = {
				nativeId: `paseo:${ref}`,
				binding,
				turns: [
					{
						executionId: operationId,
						turnId: submission.turnId,
						status,
						configVersion: submission.success.runtimeConfigVersion,
						events: [
							{
								executionId: operationId,
								occurredAt,
								type: "text",
								cursor: "1",
								payload: { delta: "READY" },
							},
							{
								executionId: operationId,
								occurredAt,
								type: "completed",
								cursor: "2",
								payload: { status: "completed" },
							},
						],
						operationFacts: [
							{
								kind: "model",
								phase: "completed",
								operationRef: "original-provider-operation",
								model: {
									modelId: submission.success.modelId,
									modelOptionId: submission.success.modelOptionId,
									configVersion: submission.success.runtimeConfigVersion,
									reasoningLevel: submission.success.reasoningLevel,
								},
							},
						],
					},
				],
			};
			kube(
				[
					"exec",
					"-i",
					name,
					"--",
					"node",
					"-e",
					`const fs = require('node:fs');
				const [root, ref, host, journal] = JSON.parse(fs.readFileSync(0,'utf8'));
				const sdk = root + '/codex-paseo-driver'; fs.mkdirSync(sdk + '/' + ref, {recursive:true});
				fs.writeFileSync(root + '/host.json', JSON.stringify(host));
				fs.writeFileSync(sdk + '/index.json', JSON.stringify({sessions:[journal.binding]}));
				fs.writeFileSync(sdk + '/' + ref + '/state.json', JSON.stringify(journal));`,
				],
				JSON.stringify([directory, ref, host, journal]),
			);
		} catch (error) {
			failure = error;
		}
		res.destroy();
	});
	await new Promise((resolve) => runtime.listen(0, "127.0.0.1", resolve));
	t.after(() => runtime.close());
	const entry = new URL(
		"./support/protected-preflight-recovery.mjs",
		import.meta.url,
	);
	const child = (phase, reconcileOnly = false) =>
		promisify(execFile)(process.execPath, [entry.pathname, phase], {
			timeout: 75_000,
			env: {
				...process.env,
				PREFLIGHT_TEST_INPUT: JSON.stringify({
					kubeArgs,
					target,
					original,
					name,
					podUid: pod.metadata.uid,
					operationId,
					sessionId,
					submission,
					fresh,
					proofFile,
					reconcileOnly,
					probeOnly,
					dropPatch: phase === "apply" && probeOnly,
					endpoint: `http://127.0.0.1:${runtime.address().port}/internal/runtime/v4/turns`,
				}),
			},
		});
	await assert.rejects(child("submit"), /fetch failed/u);
	if (failure) throw failure;
	assert.equal(requests, 1);
	const { attempt: pending } = await durable.read(target);
	assert.equal(
		(probeOnly ? pending.receiverProbe : pending.submission).accepted,
		undefined,
	);
	const beforePlan = version();
	if (probeOnly) {
		assert.equal((await child("plan")).stdout, "reconcile-only");
		assert.equal(version(), beforePlan);
		const blocked =
			status === "completed" ? "original-unknown" : "original-failed";
		assert.equal((await child("apply", true)).stdout, blocked);
		const after = (await durable.read(target)).attempt;
		assert.equal(after.receiverProbe.accepted.hostSessionRef, hostSessionRef);
		assert.equal(after.receiverProbe.terminal.outcome, status);
		assert.equal(after.submission, undefined);
		const afterApply = version();
		kube([
			"exec",
			name,
			"--",
			"node",
			"-e",
			`const fs = require('node:fs');
			const file = process.argv[1] + '/host.json';
			const host = JSON.parse(fs.readFileSync(file));
			const authority = host.sessions[process.argv[2]].executionAuthorities[process.argv[3]];
			authority.expiresAt = Date.now() - 1;
			fs.writeFileSync(file, JSON.stringify(host));`,
			directory,
			hostSessionRef,
			operationId,
		]);
		assert.equal((await child("plan")).stdout, blocked);
		assert.equal((await child("plan")).stdout, blocked);
		assert.equal(version(), afterApply);
		assert.deepEqual((await durable.read(target)).attempt, after);
		assert.equal(requests, 1);
		return;
	}
	const editNetwork = (egress) =>
		kube([
			"patch",
			"networkpolicy",
			name,
			"--type=merge",
			"-p",
			JSON.stringify({ spec: { egress } }),
		]);
	editNetwork([{}]);
	await assert.rejects(child("plan"), /PREFLIGHT_TERMINAL_CAPACITY_DRIFT/u);
	assert.equal(version(), beforePlan);
	editNetwork([]);
	assert.equal((await child("plan")).stdout, "recheck-original");
	assert.equal(version(), beforePlan);
	assert.equal((await durable.read(fresh)).status, "legacy-unverified");
	let old;
	if (withOldReceiver) {
		old = create({
			apiVersion: "v1",
			kind: "Pod",
			metadata: { name: "ack-preflight-pi-original", labels },
			spec: {
				terminationGracePeriodSeconds: 1,
				containers: [
					{
						name: "runtime",
						image: recoveryImage,
						imagePullPolicy: "Never",
						command: ["sleep", "600"],
					},
				],
			},
		});
		assert.equal((await child("plan")).stdout, "reconcile-only");
		assert.equal(version(), beforePlan);
	}
	assert.equal(
		(await child("apply", withOldReceiver)).stdout,
		withOldReceiver ? "legacy-unconfirmed" : "ready",
	);
	assert.equal(
		(await durable.read(fresh)).status,
		withOldReceiver ? "legacy-unverified" : "available",
	);
	if (old)
		assert.equal(
			JSON.parse(kube(["get", "pod", old.metadata.name, "-o", "json"])).metadata
				.uid,
			old.metadata.uid,
		);
	assert.equal(requests, 1);
	const saved = (await durable.read(target)).attempt.submission;
	assert.equal(saved.accepted.hostSessionRef, hostSessionRef);
	const decode = (value) =>
		JSON.parse(Buffer.from(value, "base64").toString("utf8"));
	assert.equal(decode(saved.evidence.candidate).validatedAt, completedAt);
	assert.equal(decode(saved.evidence.validation).executionId, operationId);
	assert.equal(decode(saved.evidence.capacity).completedAt, completedAt);
	assert.ok(
		decode(saved.cleanup).resources.every((item) => item.state === "absent"),
	);
	assert.equal(kube(["get", "pod", name, "--ignore-not-found"]).trim(), "");
}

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

test("verified failures allow two retries and preserve the entire legacy and new history", async () => {
	const { request, loseNextPatchResponse, patchCount } = secret();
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
	const previous = await next.read(tuple);
	const count = patchCount();
	assert.equal(
		(
			await first.prepare(tuple, {
				...origin,
				run: "125",
				validationId: "other-authorization",
				authorizationRevision: "changed",
			})
		).status,
		"existing",
	);
	assert.equal(patchCount(), count);
	const retryOrigin = { ...origin, run: "125", validationId: "validation-3" };
	loseNextPatchResponse();
	const race = await Promise.all([
		first.prepare(tuple, retryOrigin),
		next.prepare(tuple, {
			...retryOrigin,
			run: "126",
			validationId: "competing-validation",
		}),
	]);
	assert.deepEqual(race.map((result) => result.status).sort(), [
		"existing",
		"prepared",
	]);
	const third = await next.read(tuple);
	assert.deepEqual(third.priorAttempt, previous.priorAttempt);
	assert.deepEqual(third.priorRetryAttempt, previous.attempt);
	assert.equal(race[0].attempt.reservationRef, race[1].attempt.reservationRef);
	await next.recordPreSubmitFailure(
		tuple,
		third.attempt.reservationRef,
		failure,
	);
	const after = await next.read(tuple);
	assert.deepEqual(
		await first.prepare(tuple, {
			...origin,
			run: "127",
			validationId: "out-of-budget",
		}),
		after,
	);
	assert.equal(after.attempt.reservationRef, third.attempt.reservationRef);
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
	for (const phase of ["plan", "apply"])
		await assert.rejects(
			reconcileProductionPreflightBatch({
				phase,
				tuples: [tuple],
				appDirectory: "unused",
				store: unreadable,
				read: () =>
					assert.fail("cannot read originals without the protected ledger"),
				checkCutover: () =>
					assert.fail("cannot open eligibility without the protected ledger"),
			}),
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
	for (const [run, validationId] of [
		["120", "expired-initial"],
		["121", "expired-first-retry"],
	]) {
		const prior = await writer.prepare(tuple, { ...origin, run, validationId });
		assert.equal(prior.status, "prepared");
		await writer.recordPreSubmitFailure(tuple, prior.attempt.reservationRef, {
			authorityRef: "protected-sender-closed",
			evidenceSha256: "c".repeat(64),
		});
	}
	const { attempt } = await writer.prepare(tuple, origin);
	const history = await writer.read(tuple);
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
	const stored = JSON.parse(
		await fixture.request(["get", "secret", preflightResultSecret]),
	);
	const ledger = JSON.parse(
		gunzipSync(
			Buffer.from(stored.data["measurement-attempts.v1.gz"], "base64"),
		),
	);
	const [completed] =
		ledger.records[measurementTupleKey(tuple)].priorCompletions;
	assert.deepEqual(completed.priorAttempt, history.priorAttempt);
	assert.deepEqual(completed.priorRetryAttempt, history.priorRetryAttempt);
	assert.equal(completed.reservationRef, attempt.reservationRef);
});

async function storedRecord(fixture, measured) {
	const stored = JSON.parse(
		await fixture.request(["get", "secret", preflightResultSecret]),
	);
	const ledger = JSON.parse(
		gunzipSync(
			Buffer.from(stored.data["measurement-attempts.v1.gz"], "base64"),
		),
	);
	return ledger.records[measurementTupleKey(measured)];
}

async function completedMeasurement(validUntil, { cleanup = true } = {}) {
	const fixture = secret();
	const writer = createPreflightAttemptStore(fixture.request);
	await writer.recordLegacyResolution(tuple, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	const failed = await writer.prepare(tuple, {
		...origin,
		run: "120",
		validationId: "failed-before-send",
	});
	await writer.recordPreSubmitFailure(tuple, failed.attempt.reservationRef, {
		authorityRef: "protected-sender-closed",
		evidenceSha256: "c".repeat(64),
	});
	const { attempt } = await writer.prepare(tuple, origin);
	const { priorAttempt } = await writer.read(tuple);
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
			JSON.stringify({ executionId: "original-execution", validUntil }),
		).toString("base64"),
		model: bytes,
		validation: bytes,
		capacity: bytes,
		ownership: bytes,
	});
	if (cleanup) await writer.recordCleanupEvidence(tuple, submission.ref, bytes);
	return { fixture, writer, attempt, submission, priorAttempt };
}

test("a completed measurement within the reuse margin renews through its original reservation and a fresher one cannot", async () => {
	const renewal = { ...origin, run: "124", validationId: "renewed-execution" };
	const fresh = await completedMeasurement(
		Date.now() + completedMeasurementReuseMarginMs + 60_000,
	);
	await assert.rejects(
		createPreflightAttemptStore(fresh.fixture.request).renewCompleted(
			tuple,
			renewal,
			fresh.submission.ref,
		),
		/PREFLIGHT_ATTEMPT_RENEWAL_UNCONFIRMED/u,
	);
	assert.equal(
		(await fresh.writer.read(tuple)).attempt.reservationRef,
		fresh.attempt.reservationRef,
	);

	const validUntil = Date.now() + completedMeasurementReuseMarginMs - 60_000;
	const open = await completedMeasurement(validUntil, { cleanup: false });
	await assert.rejects(
		createPreflightAttemptStore(open.fixture.request).renewCompleted(
			tuple,
			renewal,
			open.submission.ref,
		),
		/PREFLIGHT_ATTEMPT_RENEWAL_UNCONFIRMED/u,
	);

	const near = await completedMeasurement(validUntil);
	const renewer = createPreflightAttemptStore(near.fixture.request);
	const renewed = await renewer.renewCompleted(
		tuple,
		renewal,
		near.submission.ref,
	);
	assert.equal(renewed.status, "prepared");
	assert.notEqual(renewed.attempt.reservationRef, near.attempt.reservationRef);
	assert.equal(
		(
			await near.writer.renewCompleted(
				tuple,
				{ ...renewal, validationId: "second-renewal" },
				near.submission.ref,
			)
		).status,
		"existing",
	);
	const actual = {
		podUid: "renewed",
		validationSessionId: "renewed-session",
		operationId: "renewed-execution",
		requestDigest: "5".repeat(64),
	};
	assert.deepEqual(
		await near.writer.registerSubmission(
			tuple,
			renewed.attempt.reservationRef,
			actual,
		),
		{ status: "existing" },
	);
	assert.equal(
		(
			await renewer.registerSubmission(
				tuple,
				renewed.attempt.reservationRef,
				actual,
			)
		).status,
		"send",
	);
	const record = await storedRecord(near.fixture, tuple);
	assert.equal(record.priorAttempt, undefined);
	assert.deepEqual(
		record.priorCompletions.map(
			({ reservationRef, submissionRef, validUntil, priorAttempt }) => ({
				reservationRef,
				submissionRef,
				validUntil,
				priorAttempt,
			}),
		),
		[
			{
				reservationRef: near.attempt.reservationRef,
				submissionRef: near.submission.ref,
				validUntil,
				priorAttempt: near.priorAttempt,
			},
		],
	);
});

const protectedCodexJob = (outputDirectory) => ({
	namespace: "agent-infra",
	outputDirectory,
	sourceCommit: tuple.appSource,
	imageDigest: tuple.imageDigest,
	templateId: "codex",
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	configurationRevision: "ack-5ee-codex-v1",
	runtimeConfigVersion: "ack-5ee-codex-v1",
	modelId: "gpt-5.6-sol",
	modelOptionId: "sub2api:gpt-5.6-sol",
	reasoningLevel: "medium",
	approvedRelayOrigin: "https://relay.example.test",
});

function protectedCodexReceipts(job, executionId, validatedAt) {
	const fields = {
		templateId: job.templateId,
		sourceCommit: job.sourceCommit,
		imageDigest: job.imageDigest,
		configurationRevision: job.configurationRevision,
		modelId: job.modelId,
		executionId,
		validatedAt,
	};
	return {
		candidate: {
			schemaVersion: 1,
			...fields,
			driver: job.driver,
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: validatedAt + 60 * 60 * 1000,
		},
		validation: templatePreflightValidationReceipt({
			...fields,
			scope: "isolated-template-real-model",
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
			transport: job.transport,
			transportEvidence: paseoTemplateEvidence(job.templateId, job.transport),
		}),
	};
}

const protectedReceiptBytes = (value) =>
	Buffer.from(`${JSON.stringify(value)}\n`).toString("base64");

// The private deploy script checks restored receipts with this validator and minValidityMs 300_000.
async function validateRestoredCodex(directory, job, receipts, now) {
	const validationFile = join(directory, "candidate.json");
	const preflightFile = join(directory, "preflight.json");
	writeFileSync(validationFile, `${JSON.stringify(receipts.candidate)}\n`, {
		mode: 0o600,
	});
	writeFileSync(preflightFile, `${JSON.stringify(receipts.validation)}\n`, {
		mode: 0o600,
	});
	const { results } = await validateTemplateValidationExpectations(
		{
			schemaVersion: 1,
			sourceSha: job.sourceCommit,
			minValidityMs: 300_000,
			templates: [
				{
					templateId: job.templateId,
					driver: job.driver,
					transport: job.transport,
					imageDigest: job.imageDigest,
					configurationRevision: job.configurationRevision,
					modelId: job.modelId,
					validationFile,
					preflightFile,
				},
			],
		},
		{ now, codexTrial: true },
	);
	return results[0].reason ?? results[0].status;
}

// One protected Apply that finds the Codex measurement an earlier Apply completed and adopted.
async function protectedMeasurementApply(
	t,
	validatedAt,
	{ original: completed = true, prepareNow = true } = {},
) {
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "protected-measurement-reuse-")),
	);
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const outputDirectory = join(directory, "output");
	mkdirSync(outputDirectory, { mode: 0o700 });
	const job = protectedCodexJob(outputDirectory);
	const target = {
		clusterUid: tuple.clusterUid,
		namespaceUid: tuple.namespaceUid,
		installationId: tuple.installationId,
	};
	const policy = {
		resourceProfileRef: "codex-fixture",
		resources: {
			requests: { cpu: "1", memory: "2Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		storageSize: "20Gi",
		storageClassName: "disk",
	};
	const measured = projectProductionMeasurement(job, target, policy, "eci");
	const key = measurementTupleKey(measured);
	const tool = {
		sourceSha: "1".repeat(40),
		treeSha: "2".repeat(40),
		protocolVersion: 1,
	};
	const planZip = Buffer.from("fixture deploy-plan-receipt archive");
	const original = {
		run: "48252643806",
		attempt: "1",
		planSha256: createHash("sha256").update(planZip).digest("hex"),
		approvalRef: null,
		principalRef: "production-direct-oidc",
		authorizationRevision: origin.authorizationRevision,
		validationId: "template-validation-original",
		evidenceRef: "run-48252643806-attempt-1:ack-preflight-codex-original",
		tool,
	};
	const plan = {
		schemaVersion: 1,
		kind: "agent-infra-production-deploy",
		command: "deploy",
		phase: "plan",
		passed: true,
		run: { id: original.run, attempt: original.attempt },
		sourceSha: measured.appSource,
		preflightTool: tool,
		preflightMeasurementKeys: [key],
		approval: { required: false },
	};
	const run = {
		id: Number(original.run),
		head_sha: tool.sourceSha,
		head_branch: "main",
		repository_id: 1,
		head_repository_id: 1,
	};
	const responses = {
		"actions/runs/48252643806/artifacts?name=deploy-plan-receipt-1&per_page=2":
			{
				total_count: 1,
				artifacts: [
					{
						id: 20,
						name: "deploy-plan-receipt-1",
						expired: false,
						size_in_bytes: planZip.length,
						digest: `sha256:${original.planSha256}`,
						workflow_run: run,
					},
				],
			},
		"actions/workflows/deploy-production.yml": {
			id: 2,
			path: ".github/workflows/deploy-production.yml",
		},
		"actions/runs/48252643806/attempts/1": {
			...run,
			run_attempt: 1,
			workflow_id: 2,
			event: "workflow_dispatch",
		},
	};
	// previewArtifactReader passes these tools only PATH and HOME, so they stay plain shell.
	const github = join(directory, "github");
	mkdirSync(github);
	const served = { "actions/artifacts/20/zip": planZip };
	for (const [path, value] of Object.entries(responses))
		served[path] = JSON.stringify(value);
	const routes = Object.entries(served).map(([path, bytes], index) => {
		writeFileSync(join(github, `${index}.response`), bytes);
		return `"repos/AgoraIO-Extensions/agent-infra/${path}") exec cat "${join(github, `${index}.response`)}" ;;`;
	});
	writeFileSync(join(github, "deploy-receipt.json"), JSON.stringify(plan));
	const bin = join(directory, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "gh"),
		`#!/bin/sh\nfor path; do :; done\ncase "$path" in\n${routes.join("\n")}\nesac\nexit 1\n`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(bin, "unzip"),
		`#!/bin/sh\nif [ "$1" = -Z1 ]; then echo deploy-receipt.json; else exec cat "${join(github, "deploy-receipt.json")}"; fi\n`,
		{ mode: 0o700 },
	);
	const proof = join(directory, "preflight-protection.json");
	writeFileSync(
		proof,
		JSON.stringify({
			schemaVersion: 2,
			sourceCommit: job.sourceCommit,
			tool,
			run: "48261603603",
			attempt: "1",
			planSha256: "9".repeat(64),
			approvalRef: null,
			authorizationRevision: origin.authorizationRevision,
			measurementKeys: [key],
		}),
		{ mode: 0o600 },
	);
	const env = {
		PATH: `${bin}:${process.env.PATH}`,
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: proof,
		AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tool.treeSha,
		GITHUB_SHA: tool.sourceSha,
		GITHUB_RUN_ID: "48261603603",
		GITHUB_RUN_ATTEMPT: "1",
	};
	const before = Object.fromEntries(
		Object.keys(env).map((name) => [name, process.env[name]]),
	);
	Object.assign(process.env, env);
	t.after(() => {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const fixture = secret();
	const store = createPreflightAttemptStore(fixture.request);
	await store.recordLegacyResolution(measured, {
		...cutover,
		outcome: "no-prior-attempt",
	});
	if (!completed)
		return {
			fixture,
			measured,
			prepare: (beforeReservation) =>
				prepareProtectedMeasurement(
					job,
					target,
					policy,
					"eci",
					"ack-preflight-codex-48261603603",
					fixture.request,
					beforeReservation,
				),
		};
	const { attempt } = await store.prepare(measured, original);
	const operationId = "original-codex-execution";
	const { submission } = await store.registerSubmission(
		measured,
		attempt.reservationRef,
		{
			podUid: "original-pod",
			validationSessionId: "original-session",
			operationId,
			requestDigest: "3".repeat(64),
		},
	);
	await store.recordAcceptance(measured, submission.ref, {
		hostSessionRef: "original-host",
		evidenceSha256: "4".repeat(64),
	});
	const receipts = protectedCodexReceipts(job, operationId, validatedAt);
	const capacity = protectedReceiptBytes({ scope: "ack-runtime-capacity" });
	await store.recordEvidence(measured, submission.ref, {
		candidate: protectedReceiptBytes(receipts.candidate),
		model: protectedReceiptBytes({ scope: "isolated-template-real-model" }),
		validation: protectedReceiptBytes(receipts.validation),
		capacity,
		ownership: capacity,
	});
	await store.recordCleanupEvidence(
		measured,
		submission.ref,
		protectedReceiptBytes({ kind: "ack-template-owned-resources" }),
	);
	const capacityDigest = createHash("sha256")
		.update(Buffer.from(capacity, "base64"))
		.digest("hex");
	await store.completeMeasurements(
		[{ tuple: measured, submissionRef: submission.ref }],
		{
			source: measured.appSource,
			capacity: "2".repeat(64),
			codexOnly: true,
			files: {
				...Object.fromEntries(
					[
						"api/template-validation-codex.json",
						"worker/execution-capacity-profiles.json",
						"evidence/template-validation/codex/preflight.json",
						"evidence/template-validation/codex/candidate.json",
					].map((file) => [file, Buffer.from(file).toString("base64")]),
				),
				[`evidence/capacity/${capacityDigest}.json`]: capacity,
			},
		},
	);
	const prepare = (beforeReservation) =>
		prepareProtectedMeasurement(
			job,
			target,
			policy,
			"eci",
			"ack-preflight-codex-48261603603",
			fixture.request,
			beforeReservation,
		);
	let reservationChecks = 0;
	const prepared = prepareNow
		? await prepare(async () => {
				reservationChecks += 1;
			})
		: undefined;
	return {
		directory,
		fixture,
		job,
		measured,
		attempt,
		submission,
		receipts,
		prepare,
		prepared,
		reservationChecks,
		candidateFile: join(
			outputDirectory,
			"template-validation-codex.candidate.json",
		),
	};
}

test("protected Apply restores a completed measurement only while it outlives template validation and adoption", async (t) => {
	const hour = 60 * 60 * 1000;
	for (const [name, remaining, restored] of [
		["ten minutes after measurement", hour - 10 * 60_000, true],
		[
			"just above the reuse margin",
			completedMeasurementReuseMarginMs + 60_000,
			true,
		],
		[
			"just below the reuse margin",
			completedMeasurementReuseMarginMs - 60_000,
			false,
		],
	])
		await t.test(name, async (scenario) => {
			const apply = await protectedMeasurementApply(
				scenario,
				Date.now() + remaining - hour,
			);
			assert.equal(apply.prepared.restored, restored);
			// Only a renewal compares the protected render first (workflow Spec §10.3.4).
			assert.equal(apply.reservationChecks, restored ? 0 : 1);
			const record = await storedRecord(apply.fixture, apply.measured);
			if (restored) {
				assert.deepEqual(
					JSON.parse(readFileSync(apply.candidateFile, "utf8")),
					apply.receipts.candidate,
				);
				assert.equal(
					record.attempt.reservationRef,
					apply.attempt.reservationRef,
				);
				assert.equal(record.priorCompletions, undefined);
			} else {
				assert.equal(existsSync(apply.candidateFile), false);
				assert.equal(
					record.attempt.reservationRef,
					apply.prepared.reservationRef,
				);
				assert.equal(
					record.priorCompletions[0].submissionRef,
					apply.submission.ref,
				);
			}
		});
});

test("#5443 a protected render drift stops before the measurement is reserved or renewed", async (t) => {
	const drift = async () => {
		throw new Error("PREFLIGHT_PROTECTED_APP_DRIFT");
	};
	const available = await protectedMeasurementApply(t, Date.now(), {
		original: false,
	});
	const before = await storedRecord(available.fixture, available.measured);
	await assert.rejects(available.prepare(drift), {
		message: "PREFLIGHT_PROTECTED_APP_DRIFT",
	});
	const record = await storedRecord(available.fixture, available.measured);
	assert.deepEqual(record, before);
	assert.equal(record.attempt, undefined);
	assert.equal(
		(
			await createPreflightAttemptStore(available.fixture.request).read(
				available.measured,
			)
		).status,
		"available",
	);
	// The completed original expires within the reuse margin, so this Apply would renew it.
	const hour = 60 * 60 * 1000;
	const expiring = await protectedMeasurementApply(
		t,
		Date.now() + completedMeasurementReuseMarginMs - 60_000 - hour,
		{ prepareNow: false },
	);
	const original = await storedRecord(expiring.fixture, expiring.measured);
	assert.ok(original.attempt.submission.evidence);
	await assert.rejects(expiring.prepare(drift), {
		message: "PREFLIGHT_PROTECTED_APP_DRIFT",
	});
	assert.deepEqual(
		await storedRecord(expiring.fixture, expiring.measured),
		original,
	);
	assert.equal(existsSync(expiring.candidateFile), false);
});

test("the 48261603603 timeline renews the Codex measurement that template validation would reject", async (t) => {
	// 48252643806/1 measured Codex about 55 minutes before 48261603603/1 found it, so about 5 minutes were left.
	const restoredAt = Date.now();
	const validatedAt = restoredAt - 55 * 60_000;
	const apply = await protectedMeasurementApply(t, validatedAt);
	// Restoring all four templates took 14+13+13+13 s, so validation ran 53 s later and required 300 s left.
	assert.equal(
		await validateRestoredCodex(
			apply.directory,
			apply.job,
			apply.receipts,
			restoredAt + 53_000,
		),
		"VALIDATION_EXPIRED_OR_CLOCK_INVALID",
	);
	assert.equal(
		await validateRestoredCodex(
			apply.directory,
			apply.job,
			apply.receipts,
			validatedAt + 60_000,
		),
		"passed",
	);
	assert.equal(
		apply.prepared.restored,
		false,
		"the Apply restored receipts that template validation rejects",
	);
	assert.equal(existsSync(apply.candidateFile), false);
	const record = await storedRecord(apply.fixture, apply.measured);
	assert.equal(record.attempt.reservationRef, apply.prepared.reservationRef);
	assert.equal(record.attempt.origin.run, "48261603603");
	assert.equal(record.attempt.submission, undefined);
	assert.deepEqual(
		record.priorCompletions.map(
			({ reservationRef, submissionRef, validUntil, terminal }) => ({
				reservationRef,
				submissionRef,
				validUntil,
				outcome: terminal.outcome,
			}),
		),
		[
			{
				reservationRef: apply.attempt.reservationRef,
				submissionRef: apply.submission.ref,
				validUntil: validatedAt + 60 * 60 * 1000,
				outcome: "completed",
			},
		],
	);
});

test("protected archive admission reads the original record for supported batch sizes", async (t) => {
	for (const count of [27, 64, 65, 102, 103, 128, 129]) {
		await t.test(`${count} distinct bindings`, async () => {
			const commands = [];
			const fixture = secret();
			const store = createPreflightAttemptStore((args, input) => {
				commands.push(args[0]);
				return fixture.request(args, input);
			});
			const bindings = measurementBatch(
				count,
				count === 27 ? "acs" : "eci",
			).map((tuple, index) => ({
				tuple,
				submissionRef: `original-${index + 1}`,
			}));
			assert.equal(
				new Set(bindings.map(({ tuple }) => measurementTupleKey(tuple))).size,
				count,
			);
			await assert.rejects(
				store.completeMeasurements(bindings, {
					source: measurementAppSource,
					capacity: "2".repeat(64),
					files: {},
				}),
				(error) => {
					assert.deepEqual(
						{ message: error.message, commands },
						count === 129
							? {
									message: "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED",
									commands: [],
								}
							: {
									message: "PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED",
									commands: ["get"],
								},
					);
					return true;
				},
			);
		});
	}
});

test("complete capacity batches archive atomically and replay the original measurements", async (t) => {
	const encode = (value) =>
		Buffer.from(JSON.stringify(value)).toString("base64");
	for (const count of [102, 103, 128]) {
		await t.test(`${count} complete bindings`, async () => {
			const fixture = secret();
			const commands = [];
			const request = (args, input) => {
				commands.push(args[0]);
				return fixture.request(args, input);
			};
			const store = createPreflightAttemptStore(request);
			const batch = measurementBatch(count);
			const legacy = { ...cutover, outcome: "no-prior-attempt" };
			await store.recordLegacyCutover(
				batch.map((tuple) => ({ tuple, evidence: legacy })),
				[],
			);
			const snapshot = {
				source: measurementAppSource,
				capacity: "2".repeat(64),
				files: {
					"worker/execution-capacity-profiles.json": encode(
						batch.map(({ templateId, resourceHash, sessionCompute }) => ({
							templateId,
							resourceHash,
							sessionCompute,
						})),
					),
				},
			};
			const bindings = [];
			const capacityDigests = [];
			const rejectArchive = async (adoptions, result, error, expectedCalls) => {
				commands.length = 0;
				await assert.rejects(
					store.completeMeasurements(adoptions, result),
					error,
				);
				assert.deepEqual(commands, expectedCalls);
				assert.deepEqual(fixture.archive(), []);
			};
			for (const [index, measured] of batch.entries()) {
				const id = index + 1;
				const lastOfCompatibilityBatch = count === 103 && id === count;
				const rejectIncomplete = (submissionRef) =>
					rejectArchive(
						[...bindings, { tuple: measured, submissionRef }],
						snapshot,
						/PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED/u,
						["get"],
					);
				const operationId = `original-operation-${id}`;
				const original = {
					...origin,
					validationId: operationId,
					evidenceRef: `run-123-attempt-1:pod-${id}`,
					tool: {
						sourceSha: "b".repeat(40),
						treeSha: "c".repeat(40),
						protocolVersion: 1,
					},
				};
				const prepared = await store.prepare(measured, original);
				assert.equal(prepared.status, "prepared");
				if (lastOfCompatibilityBatch)
					await rejectIncomplete("missing-submission");
				const actual = {
					podName: `batch-pod-${id}`,
					podUid: `pod-${id}`,
					validationSessionId: `session-${id}`,
					operationId,
					requestDigest: createHash("sha256").update(operationId).digest("hex"),
				};
				const registered = await store.registerSubmission(
					measured,
					prepared.attempt.reservationRef,
					actual,
				);
				assert.equal(registered.status, "send");
				const ref = registered.submission.ref;
				if (lastOfCompatibilityBatch) await rejectIncomplete(ref);
				const hostSessionRef = `host-${id}`;
				const outcome = {
					...measured,
					executionId: operationId,
					podUid: actual.podUid,
					hostSessionRef,
					status: "completed",
				};
				await store.recordAcceptance(measured, ref, {
					hostSessionRef,
					evidenceSha256: createHash("sha256")
						.update(hostSessionRef)
						.digest("hex"),
				});
				if (lastOfCompatibilityBatch) await rejectIncomplete(ref);
				const evidence = {
					candidate: encode({
						...outcome,
						sourceCommit: measured.appSource,
						validUntil: 2_000_000_000_000,
					}),
					model: encode({ ...outcome, modelId: "batch-model" }),
					validation: encode({ ...outcome, passed: true }),
					capacity: encode({ ...outcome, capacityObserved: true }),
					ownership: encode({ podName: actual.podName, podUid: actual.podUid }),
				};
				const digest = createHash("sha256")
					.update(Buffer.from(evidence.capacity, "base64"))
					.digest("hex");
				await store.recordEvidence(measured, ref, evidence);
				const capacityPath = `evidence/capacity/${digest}.json`;
				snapshot.files[capacityPath] = evidence.capacity;
				if (lastOfCompatibilityBatch) await rejectIncomplete(ref);
				await store.recordCleanupEvidence(
					measured,
					ref,
					encode({ podUid: actual.podUid, cleanup: "confirmed" }),
				);
				if (index < 4) {
					const templateId = measured.templateId;
					snapshot.files[`api/template-validation-${templateId}.json`] =
						evidence.validation;
					snapshot.files[
						`evidence/template-validation/${templateId}/candidate.json`
					] = evidence.candidate;
					snapshot.files[
						`evidence/template-validation/${templateId}/preflight.json`
					] = evidence.model;
				}
				bindings.push({ tuple: measured, submissionRef: ref });
				capacityDigests.push(digest);
			}
			const originals = await store.readBatch(batch);
			assert.equal(new Set(capacityDigests).size, count);
			assert(
				originals.every(
					({ record }) =>
						record.status === "existing" && !record.attempt.submission.terminal,
				),
			);
			if (count === 103) {
				const last = bindings.at(-1);
				const earlier = bindings.slice(0, -1);
				const archiveUnconfirmed = /PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED/u;
				await rejectArchive(
					[...earlier, bindings[0]],
					snapshot,
					archiveUnconfirmed,
					[],
				);
				await rejectArchive(
					[
						...earlier,
						{ ...last, tuple: { ...last.tuple, appSource: "f".repeat(40) } },
					],
					snapshot,
					/PREFLIGHT_ATTEMPT_ARCHIVE_SOURCE_MISMATCH/u,
					[],
				);
				await rejectArchive(
					[...earlier, { ...last, submissionRef: "foreign-submission" }],
					snapshot,
					/PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED/u,
					["get"],
				);
				const incomplete = structuredClone(snapshot);
				delete incomplete.files[
					`evidence/capacity/${capacityDigests.at(-1)}.json`
				];
				await rejectArchive(bindings, incomplete, archiveUnconfirmed, ["get"]);
				assert.deepEqual(await store.readBatch(batch), originals);

				const unknown = measurementBatch(104).at(-1);
				await store.recordLegacyResolution(unknown, {
					...cutover,
					outcome: "unknown",
					original: origin,
				});
				assert.deepEqual(await store.prepare(unknown, origin), {
					status: "legacy-unknown",
					original: origin,
				});
				fixture.conflictOnNextPatch();
				fixture.loseNextPatchResponse();
			}

			commands.length = 0;
			await store.completeMeasurements(bindings, snapshot);
			assert.deepEqual(
				commands,
				count === 103
					? ["get", "patch", "get", "patch", "get"]
					: ["get", "patch", "get"],
			);

			const restarted = createPreflightAttemptStore(request);
			assert.deepEqual(await restarted.archivedMeasurements(), [snapshot]);
			const completed = await restarted.readBatch(batch);
			const archivePointers = new Set();
			for (const [index, { tuple: measured, record }] of completed.entries()) {
				const original = originals[index].record.attempt;
				const {
					submission: { terminal, ...submission },
					...attempt
				} = record.attempt;
				const digest = capacityDigests[index];
				assert.equal(record.status, "existing");
				assert.deepEqual(measured, bindings[index].tuple);
				assert.deepEqual({ ...attempt, submission }, original);
				assert.equal(submission.ref, bindings[index].submissionRef);
				const { archiveSha256, ...terminalEvidence } = terminal;
				assert.deepEqual(terminalEvidence, {
					outcome: "completed",
					evidenceRef: `capacity-${digest}`,
					evidenceSha256: digest,
				});
				assert.match(archiveSha256, /^[a-f0-9]{64}$/u);
				archivePointers.add(archiveSha256);
			}
			assert.equal(archivePointers.size, 1);

			commands.length = 0;
			await restarted.completeMeasurements(bindings, snapshot);
			assert.deepEqual(commands, ["get"]);
			assert.deepEqual(await restarted.readBatch(batch), completed);
			const lastAttempt = completed.at(-1).record.attempt;
			assert.deepEqual(
				await restarted.prepare(batch.at(-1), { ...origin, run: "124" }),
				{ status: "existing", attempt: lastAttempt },
			);
			assert.deepEqual(
				await restarted.registerSubmission(
					batch.at(-1),
					lastAttempt.reservationRef,
					lastAttempt.submission.actual,
				),
				{ status: "existing" },
			);
			if (count === 103) {
				const unknown = measurementBatch(104).at(-1);
				assert.deepEqual(await restarted.read(unknown), {
					status: "legacy-unknown",
					original: origin,
				});
			}
		});
	}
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
	let rejectedAtVerifier = 0;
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
			rejectedAtVerifier++;
			response
				.writeHead(403, { "content-type": "application/json" })
				.end(
					JSON.stringify({ schemaVersion: 1, code: "RUNTIME_GRANT_INVALID" }),
				);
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
	const endpoint = `http://127.0.0.1:${runtime.address().port}`;
	await requireForeignRuntimeGrantDenied(
		endpoint,
		serviceToken,
		request(staleKey),
	);
	await assert.rejects(
		requireForeignRuntimeGrantDenied(
			endpoint,
			"unrecognized-service",
			request(staleKey),
		),
		/PREFLIGHT_RUNTIME_FOREIGN_GRANT_NOT_DENIED/u,
	);
	assert.equal(rejectedAtVerifier, 1);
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
