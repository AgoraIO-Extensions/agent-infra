import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	assertRecoveryCandidateClaim,
	candidateReceiptName,
	claimRecoveryCandidate,
	publishRecoveryCandidate,
	readRecoveryCandidate,
	readRecoveryCandidateEvidence,
	recoveryAdoptionAttemptKey,
	recoveryAdoptionPreparationKey,
	recoveryNamespace,
	recoveryPublication,
} from "../deploy/ack/isolated-recovery-candidate.ts";
import { paseoTemplateEvidence } from "../deploy/ack/paseo-template.mjs";
import {
	assertCodexPreflightPurpose,
	renderTemplatePreflightPod,
} from "../deploy/ack/template-model-preflight.mjs";

import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const repository = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
const activeImage = repository + "@sha256:" + "a".repeat(64);
const imageDigest = "sha256:" + "b".repeat(64);
const imageReference = `${repository}@${imageDigest}`;
const target = {
	sourceCommit: recoveryPublication.source,
	clusterUid: "cluster-1",
	namespace: recoveryNamespace,
	namespaceUid: "ns-1",
	installationId: "install-1",
};
const operation = { run: "11", attempt: "1" };
const placement = {
	nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
};
const job = {
	schemaVersion: 1,
	scope: "isolated-template-real-model",
	sourceCommit: target.sourceCommit,
	namespace: recoveryNamespace,
	templateId: "codex",
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
	operatorApprovalRef: "approval-1",
	imageReference,
	imageDigest,
	configurationRevision: "rev-1",
	modelId: "model-1",
	modelOptionId: "model-option",
	reasoningLevel: "high",
	runtimeConfigVersion: "config-1",
	worktree: "/fixture/source",
	kubeconfig: "/fixture/client",
	outputDirectory: "/fixture/output",
	grantPrivateKeyFile: "/fixture/grant",
	runtimeServiceTokenFile: "/fixture/token",
	relayKeyFile: "/fixture/relay",
	approvedRelayOrigin: "https://relay.example.test",
	expectedResourceLimits: { cpu: "1", memory: "2Gi" },
	resourceProfileRef: "small",
	storageSize: "1Gi",
	storageClassName: "storage",
	placement,
	validationContext: target,
	modelEgress: [{ destination: { ip: "198.51.100.10" }, port: 443 }],
	dnsEgress: [{ ip: "198.51.100.53" }],
};

test("only the explicit recovery measurement uses the candidate beside the original Worker", () => {
	assert.throws(
		() => assertCodexPreflightPurpose(job, activeImage),
		/PREFLIGHT_TRIAL_JOB_INVALID/,
	);
	assert.doesNotThrow(() =>
		assertCodexPreflightPurpose(job, activeImage, activeImage),
	);
	for (const change of [
		{ namespace: "agent-infra" },
		{
			placement: {
				nodeSelector: {
					type: "virtual-kubelet",
					"kubernetes.io/arch": "arm64",
				},
			},
		},
		{ imageReference: `hub.example.test/agent-runtime-codex@${imageDigest}` },
		{ transport: undefined },
		{ imageReference: activeImage },
	])
		assert.throws(() =>
			assertCodexPreflightPurpose(
				{ ...job, ...change },
				activeImage,
				activeImage,
			),
		);
	assert.throws(
		() => assertCodexPreflightPurpose(job, undefined, activeImage),
		/PREFLIGHT_TRIAL_WORKER_INVALID/,
	);
	const { pod, pvc } = renderTemplatePreflightPod({
		job,
		owner: "test-owner",
		publicKey: "test-key",
		modelConfig: "{}",
		serviceToken: "token",
		textOnly: true,
	});
	assert.equal(pod.spec.containers[0].image, imageReference);
	assert.deepEqual(
		pod.spec.volumes
			.filter((volume) => volume.persistentVolumeClaim)
			.map((volume) => volume.persistentVolumeClaim.claimName),
		[pvc.metadata.name],
	);
	assert.match(pvc.metadata.name, /^ack-preflight-codex-/);
});

function slotFixture({ conflict = false, lostResponse = false } = {}) {
	const secret = {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			namespace: recoveryNamespace,
			name: candidateReceiptName,
			uid: "receipt-1",
			resourceVersion: "0",
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		},
		data: {},
	};
	return {
		secret,
		read: () => structuredClone(secret),
		patch(ops) {
			if (conflict) throw new Error("changed resourceVersion");
			assert.deepEqual(ops.slice(0, -1), [
				{ op: "test", path: "/metadata/uid", value: secret.metadata.uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: secret.metadata.resourceVersion,
				},
				{ op: "test", path: "/data", value: secret.data },
			]);
			const write = ops.at(-1);
			if (write.path === "/data") secret.data = structuredClone(write.value);
			else {
				assert.equal(write.op, "add");
				assert.match(
					write.path,
					/^\/data\/recovery-(?:intent(?:\.[1-9][0-9]*)?|follow-up)\.json$/u,
				);
				secret.data[write.path.slice("/data/".length)] = write.value;
			}
			secret.metadata.resourceVersion = String(
				Number(secret.metadata.resourceVersion) + 1,
			);
			if (lostResponse) throw new Error("response lost after commit");
		},
	};
}

const candidate = {
	target,
	operation,
	imageReference,
	imageDigest,
	activeImage,
};

const followUpKey = "recovery-follow-up.json";
const hashEncoded = (bytes) => createHash("sha256").update(bytes).digest("hex");

function followUpFixture() {
	const slot = slotFixture();
	const binding = {
		...candidate,
		qualificationScope: {
			owner: "c0d91f83-9f27-4a19-8191-ae73c60ddba0",
			sha256: "a".repeat(64),
		},
	};
	claimRecoveryCandidate({ ...slot, ...binding });
	const original = slot.secret.data["receipt.json"];
	const previousScope = {
		owner: "fd161c3a-6bfa-4967-aa18-7f176bc503e0",
		sha256: "b".repeat(64),
	};
	const originalIntent = {
		originalOperation: "11/1",
		originalReceiptSha256: hashEncoded(original),
		receiptUid: slot.secret.metadata.uid,
	};
	claimRecoveryCandidate({
		...slot,
		...binding,
		operation: { run: "12", attempt: "1" },
		qualificationScope: previousScope,
		intent: {
			...originalIntent,
			schemaVersion: 1,
			scopeOwner: previousScope.owner,
			scopeSha256: previousScope.sha256,
		},
	});
	const previous = structuredClone(slot.secret.data);
	const qualificationScope = {
		owner: "8da8f0e0-49de-45a5-9a4c-3ed73a1ee236",
		sha256: "c".repeat(64),
	};
	return {
		slot,
		previous,
		followUp: {
			...binding,
			operation: { run: "13", attempt: "1" },
			qualificationScope,
			expectedUid: slot.secret.metadata.uid,
			intent: {
				...originalIntent,
				schemaVersion: 2,
				scopeOwner: qualificationScope.owner,
				scopeSha256: qualificationScope.sha256,
				previousIntentOperation: "12/1",
				previousIntentSha256: hashEncoded(previous["recovery-intent.json"]),
			},
		},
	};
}

test("the follow-up claims only its fixed key and keeps both earlier operations claimed", () => {
	const { slot, previous, followUp } = followUpFixture();
	const prior = readRecoveryCandidateEvidence(slot.read, target, "12/1", {
		intent: followUp.intent,
	});
	assert.equal(prior.value.status, "claimed");
	assert.equal(prior.encoded, previous["recovery-intent.json"]);
	const claim = claimRecoveryCandidate({ ...slot, ...followUp });
	assert.equal(slot.secret.metadata.uid, followUp.expectedUid);
	assert.deepEqual(slot.secret.data, {
		...previous,
		[followUpKey]: claim.claimed,
	});
	for (const [operation, key] of [
		["11/1", "receipt.json"],
		["12/1", "recovery-intent.json"],
		["13/1", followUpKey],
	]) {
		const evidence = readRecoveryCandidateEvidence(
			slot.read,
			target,
			operation,
			{ intent: followUp.intent },
		);
		assert.equal(evidence.value.status, "claimed");
		assert.equal(evidence.encoded, slot.secret.data[key]);
	}
	assert.throws(
		() => readRecoveryCandidateEvidence(slot.read, target, "14/1"),
		/CANDIDATE_BINDING_INVALID/u,
	);
	assert.throws(
		() => claimRecoveryCandidate({ ...slot, ...followUp }),
		/CANDIDATE_OPERATION_EXISTS/u,
	);
});

function nextQualification(binding, run, predecessor) {
	const qualificationScope = { owner: randomUUID(), sha256: hashEncoded(run) };
	return {
		...binding,
		operation: { run, attempt: "1" },
		qualificationScope,
		intent: {
			...binding.intent,
			scopeOwner: qualificationScope.owner,
			scopeSha256: qualificationScope.sha256,
			previousIntentOperation: `${binding.operation.run}/1`,
			previousIntentSha256: hashEncoded(predecessor),
		},
	};
}

test("the original three claimed operations retain their exact bytes as new independent qualifications append", () => {
	const { slot, followUp } = followUpFixture();
	claimRecoveryCandidate({ ...slot, ...followUp });
	const original = structuredClone(slot.secret);
	const recorded = [
		["11/1", original.data["receipt.json"]],
		["12/1", original.data["recovery-intent.json"]],
		["13/1", original.data[followUpKey]],
	];
	let binding = followUp;
	for (const run of ["21", "18", "34", "55"]) {
		binding = nextQualification(binding, run, recorded.at(-1)[1]);
		const claim = claimRecoveryCandidate({ ...slot, ...binding });
		assertRecoveryCandidateClaim(slot.read, claim);
		recorded.push([`${run}/1`, claim.claimed]);
	}
	assert.equal(slot.secret.metadata.uid, original.metadata.uid);
	for (const [operation, encoded] of recorded) {
		const evidence = readRecoveryCandidateEvidence(
			slot.read,
			target,
			operation,
		);
		assert.equal(evidence.value.status, "claimed");
		assert.equal(evidence.encoded, encoded);
		assert.equal(evidence.originalOnly, operation !== "55/1");
	}
});

test("new qualifications reject reused history and leave a passed or adopted slot intact", () => {
	const { slot, followUp } = followUpFixture();
	const third = claimRecoveryCandidate({ ...slot, ...followUp });
	const fourth = nextQualification(followUp, "14", third.claimed);
	const fourthClaim = claimRecoveryCandidate({ ...slot, ...fourth });
	const fifth = nextQualification(fourth, "15", fourthClaim.claimed);
	const cases = [
		[
			"historical run",
			slot,
			{ ...fifth, operation: { run: "11", attempt: "1" } },
		],
		[
			"historical scope",
			slot,
			{
				...fifth,
				qualificationScope: fourth.qualificationScope,
				intent: {
					...fifth.intent,
					scopeOwner: fourth.intent.scopeOwner,
					scopeSha256: fourth.intent.scopeSha256,
				},
			},
		],
		[
			"historical scope digest",
			slot,
			{
				...fifth,
				qualificationScope: {
					...fifth.qualificationScope,
					sha256: fourth.intent.scopeSha256,
				},
				intent: { ...fifth.intent, scopeSha256: fourth.intent.scopeSha256 },
			},
		],
		["historical intent", slot, { ...fifth, intent: fourth.intent }],
	];
	const withData = (data) => ({
		...slot,
		read: () => ({ ...slot.secret, data }),
	});
	const adopted = withData({
		...slot.secret.data,
		[recoveryAdoptionAttemptKey]: "marker",
	});
	cases.push(["active adoption", adopted, fifth]);
	const passed = Buffer.from(
		JSON.stringify({
			...JSON.parse(Buffer.from(fourthClaim.claimed, "base64")),
			status: "passed",
			architecture: "linux/amd64",
			validUntil: Date.now() + 60_000,
		}),
	).toString("base64");
	cases.push([
		"valid passed record",
		withData({ ...slot.secret.data, "recovery-intent.4.json": passed }),
		{
			...fifth,
			intent: { ...fifth.intent, previousIntentSha256: hashEncoded(passed) },
		},
	]);
	cases.push([
		"third record tampered",
		withData({
			...slot.secret.data,
			[followUpKey]: third.claimed + "=",
		}),
		fifth,
	]);
	for (const [name, fixture, binding] of cases) {
		assert.throws(
			() =>
				claimRecoveryCandidate({
					...fixture,
					...binding,
					patch: () => assert.fail("invalid claim reached CAS"),
				}),
			/CANDIDATE_(?:INTENT_INVALID|OPERATION_EXISTS)/u,
			name,
		);
	}
});

test("an expired unplanned pass can be followed without rewriting its known result", () => {
	const { slot, followUp } = followUpFixture();
	const third = claimRecoveryCandidate({ ...slot, ...followUp });
	const fourth = nextQualification(followUp, "14", third.claimed);
	const fourthClaim = claimRecoveryCandidate({ ...slot, ...fourth });
	const validUntil = Date.now() - 1_000;
	const expired = Buffer.from(
		JSON.stringify({
			...JSON.parse(Buffer.from(fourthClaim.claimed, "base64")),
			status: "passed",
			architecture: "linux/amd64",
			validUntil,
			files: [
				JSON.stringify({
					validUntil,
					imageDigest,
					sourceCommit: target.sourceCommit,
				}),
				"preflight",
				"capacity",
			].map((bytes) => ({
				bytes: Buffer.from(bytes).toString("base64"),
				sha256: hashEncoded(bytes),
			})),
		}),
	).toString("base64");
	slot.secret.data["recovery-intent.4.json"] = expired;
	slot.secret.data[recoveryAdoptionPreparationKey("14/1")] = Buffer.from(
		JSON.stringify({ operation: "14/1", validUntil }),
	).toString("base64");
	const earlier = structuredClone(slot.secret.data);
	const fifth = nextQualification(fourth, "15", expired);
	slot.secret.data[recoveryAdoptionAttemptKey] = "previous-plan";
	assert.throws(
		() => claimRecoveryCandidate({ ...slot, ...fifth }),
		/CANDIDATE_OPERATION_EXISTS/u,
	);
	delete slot.secret.data[recoveryAdoptionAttemptKey];
	slot.secret.data["recovery-intent.4.json"] += "=";
	assert.throws(
		() => claimRecoveryCandidate({ ...slot, ...fifth }),
		/CANDIDATE_INTENT_INVALID/u,
	);
	slot.secret.data["recovery-intent.4.json"] = expired;
	const claim = claimRecoveryCandidate({ ...slot, ...fifth });
	assertRecoveryCandidateClaim(slot.read, claim);
	for (const [key, bytes] of Object.entries(earlier)) {
		assert.equal(slot.secret.data[key], bytes);
	}
	const historical = readRecoveryCandidateEvidence(slot.read, target, "14/1", {
		intent: fifth.intent,
	});
	assert.equal(historical.value.status, "passed");
	assert.equal(historical.encoded, expired);
	assert.equal(historical.originalOnly, true);
	slot.secret.data["recovery-intent.5.json"] = "unreadable successor";
	assert.equal(
		readRecoveryCandidateEvidence(slot.read, target, "14/1").encoded,
		expired,
	);
	assert.throws(() => assertRecoveryCandidateClaim(slot.read, claim));
});

test("the follow-up rejects changed predecessors, slot, scope, target or operation before any write", () => {
	const rejects = [
		[
			"missing predecessor",
			(slot) => delete slot.secret.data["recovery-intent.json"],
		],
		[
			"encoded predecessor drift",
			(slot) => {
				slot.secret.data["recovery-intent.json"] += "=";
			},
		],
		[
			"encoded original drift",
			(slot) => {
				slot.secret.data["receipt.json"] += "=";
			},
		],
		[
			"extra slot key",
			(slot) => {
				slot.secret.data["arbitrary-intent.json"] = "fixture";
			},
		],
		[
			"changed slot UID",
			(slot) => {
				slot.secret.metadata.uid = "receipt-2";
			},
		],
		[
			"extra predecessor field",
			(_slot, binding) => {
				binding.intent.extra = "fixture";
			},
		],
		[
			"missing predecessor digest",
			(_slot, binding) => {
				delete binding.intent.previousIntentSha256;
			},
		],
		[
			"wrong predecessor operation",
			(_slot, binding) => {
				binding.intent.previousIntentOperation = "12/2";
			},
		],
		[
			"wrong original operation",
			(_slot, binding) => {
				binding.intent.originalOperation = "11/2";
			},
		],
		[
			"wrong scope hash",
			(_slot, binding) => {
				binding.intent.scopeSha256 = "d".repeat(64);
			},
		],
		[
			"reused scope owner",
			(_slot, binding) => {
				binding.qualificationScope.owner = binding.intent.scopeOwner =
					"fd161c3a-6bfa-4967-aa18-7f176bc503e0";
			},
		],
		[
			"reused predecessor run",
			(_slot, binding) => {
				binding.operation.run = "12";
			},
		],
		[
			"reused original run",
			(_slot, binding) => {
				binding.operation.run = "11";
			},
		],
		[
			"second attempt",
			(_slot, binding) => {
				binding.operation.attempt = "2";
			},
		],
		[
			"different namespace UID",
			(_slot, binding) => {
				binding.target.namespaceUid = "ns-2";
			},
		],
		[
			"different active image",
			(_slot, binding) => {
				binding.activeImage = repository + "@sha256:" + "d".repeat(64);
			},
		],
		[
			"different candidate",
			(_slot, binding) => {
				binding.imageDigest = "sha256:" + "e".repeat(64);
				binding.imageReference = `${repository}@${binding.imageDigest}`;
			},
		],
	];
	for (const [name, change] of rejects) {
		const { slot, followUp } = followUpFixture();
		const binding = structuredClone(followUp);
		change(slot, binding);
		let writes = 0;
		assert.throws(
			() =>
				claimRecoveryCandidate({
					...slot,
					...binding,
					patch: () => {
						writes++;
					},
				}),
			/ACK_4405_CANDIDATE_/u,
			name,
		);
		assert.equal(writes, 0, name);
	}
});

test("two follow-up callers with the same snapshot cannot both confirm a claim", () => {
	const { slot, previous, followUp } = followUpFixture();
	let winner;
	assert.throws(
		() =>
			claimRecoveryCandidate({
				...slot,
				...followUp,
				beforePatch() {
					winner = claimRecoveryCandidate({ ...slot, ...followUp });
				},
			}),
		/CANDIDATE_DELIVERY_UNCONFIRMED/u,
	);
	assert.equal(winner.binding.operation.run, "13");
	assert.doesNotThrow(() => assertRecoveryCandidateClaim(slot.read, winner));
	assert.deepEqual(slot.secret.data, {
		...previous,
		[followUpKey]: winner.claimed,
	});
	const previousEvidence = readRecoveryCandidateEvidence(
		slot.read,
		target,
		"12/1",
	);
	assert.throws(
		() =>
			assertRecoveryCandidateClaim(slot.read, {
				...winner,
				binding: previousEvidence.binding,
				claimed: previousEvidence.encoded,
			}),
		/CANDIDATE_SLOT_CHANGED/u,
	);
	const newOwner = "3d7068b3-35f9-48cf-8c7f-e8982d68df00";
	assert.throws(
		() =>
			claimRecoveryCandidate({
				...slot,
				...followUp,
				operation: { run: "14", attempt: "1" },
				qualificationScope: { ...followUp.qualificationScope, owner: newOwner },
				intent: { ...followUp.intent, scopeOwner: newOwner },
			}),
		/CANDIDATE_OPERATION_EXISTS/u,
	);
});

test("the explicit recovery intent appends one claim without rewriting the original receipt", () => {
	const slot = slotFixture();
	const oldScope = {
		owner: "c0d91f83-9f27-4a19-8191-ae73c60ddba0",
		sha256: "a".repeat(64),
	};
	claimRecoveryCandidate({
		...slot,
		...candidate,
		qualificationScope: oldScope,
	});
	const original = slot.secret.data["receipt.json"];
	const qualificationScope = {
		owner: "fd161c3a-6bfa-4967-aa18-7f176bc503e0",
		sha256: "b".repeat(64),
	};
	const newRun = {
		...slot,
		...candidate,
		operation: { run: "12", attempt: "1" },
		expectedUid: slot.secret.metadata.uid,
		qualificationScope,
		intent: {
			schemaVersion: 1,
			originalOperation: "11/1",
			originalReceiptSha256: createHash("sha256")
				.update(original)
				.digest("hex"),
			receiptUid: slot.secret.metadata.uid,
			scopeOwner: qualificationScope.owner,
			scopeSha256: qualificationScope.sha256,
		},
	};
	const added = claimRecoveryCandidate(newRun);
	assert.equal(slot.secret.data["receipt.json"], original);
	assert.equal(slot.secret.data["recovery-intent.json"], added.claimed);
	assert.equal(added.uid, slot.secret.metadata.uid);
	assert.equal(added.resourceVersion, "2");
	assert.throws(() => claimRecoveryCandidate(newRun), /OPERATION_EXISTS/);
});
test("wrong source or install and an unconfirmed claim cannot start model work", async (t) => {
	const unused = await mkdtemp(join(tmpdir(), "ack-recovery-unavailable-"));
	t.after(() => rm(unused, { recursive: true, force: true }));
	const slot = slotFixture();
	for (const change of [
		{ sourceCommit: "f".repeat(40) },
		{ installationId: "other" },
	])
		assert.throws(() =>
			claimRecoveryCandidate({
				...slot,
				...candidate,
				target: { ...target, ...change },
			}),
		);
	const drift = slotFixture({ conflict: true });
	assert.throws(
		() => claimRecoveryCandidate({ ...drift, ...candidate }),
		/DELIVERY_UNCONFIRMED/,
	);
	assert.deepEqual(drift.secret.data, {});
	claimRecoveryCandidate({ ...slot, ...candidate });
	assert.throws(
		() => claimRecoveryCandidate({ ...slot, ...candidate }),
		/OPERATION_EXISTS/,
	);
	await assert.rejects(
		readRecoveryCandidate(slot.read, target, "11/1", imageDigest, unused),
		/CANDIDATE_UNAVAILABLE/,
	);
});

test("recovered CAS response hands off the exact model and capacity bytes only to the original release", async (t) => {
	const produced = await mkdtemp(join(tmpdir(), "ack-recovery-produced-"));
	const adopted = await mkdtemp(join(tmpdir(), "ack-recovery-adopted-"));
	t.after(() =>
		Promise.all(
			[produced, adopted].map((path) =>
				rm(path, { recursive: true, force: true }),
			),
		),
	);
	const slot = slotFixture({ lostResponse: true });
	const claim = claimRecoveryCandidate({ ...slot, ...candidate });
	const identity = {
		templateId: "codex",
		sourceCommit: target.sourceCommit,
		imageDigest,
		executionId: "measure-1",
		modelId: job.modelId,
		configurationRevision: job.configurationRevision,
		validatedAt: Date.now(),
	};
	const names = [
		"template-validation-codex.candidate.json",
		"template-model-validation.receipt.json",
		"runtime-capacity.receipt.json",
	];
	const resources = {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: job.expectedResourceLimits,
	};
	const half = {
		requests: { cpu: "50m", memory: "64Mi" },
		limits: { cpu: "500m", memory: "1Gi" },
	};
	const evidence = [
		{
			...identity,
			schemaVersion: 1,
			driver: "codex",
			status: "passed",
			evidenceKind: "real-runtime-model",
			validUntil: identity.validatedAt + 3_600_000,
		},
		{
			...identity,
			schemaVersion: 3,
			scope: job.scope,
			transport: job.transport,
			transportEvidence: paseoTemplateEvidence("codex", job.transport),
			validationTarget: target,
			terminalStatus: "completed",
			modelFactSource: "protected-driver-journal",
			modelOperationCount: 1,
		},
		{
			scope: "ack-runtime-capacity",
			sourceCommit: identity.sourceCommit,
			imageDigest,
			terminalStatus: "completed",
			completedAt: identity.validatedAt,
			modelOperationCount: 1,
			transport: job.transport,
			replyMatched: true,
			computeInstanceId: "eci-test",
			resourceConfigurationHash: workloadResourceConfigurationHashV1({
				...job,
				resources,
			}),
			storageSize: job.storageSize,
			storageClassName: job.storageClassName,
			observedResources: resources,
			observedContainerResources: ["runtime", "pi-paseo"].map((name) => ({
				name,
				resources: half,
			})),
		},
	];
	for (const [index, name] of names.entries())
		await writeFile(
			join(produced, name),
			JSON.stringify(evidence[index]) + "\n",
			{ mode: 0o600 },
		);
	const publish = () =>
		publishRecoveryCandidate({
			...slot,
			claim,
			job: { ...job, outputDirectory: produced },
		});
	const capacityFile = join(produced, names[2]);
	await writeFile(
		capacityFile,
		JSON.stringify({
			...evidence[2],
			resourceConfigurationHash: "f".repeat(64),
		}),
	);
	await assert.rejects(publish(), /CAPACITY_RESOURCE_HASH_MISMATCH/u);
	await writeFile(capacityFile, JSON.stringify(evidence[2]) + "\n");
	await publish();
	await assert.rejects(
		readRecoveryCandidate(
			slot.read,
			{ ...target, namespaceUid: "different" },
			"11/1",
			imageDigest,
			adopted,
		),
		/CANDIDATE_BINDING_INVALID/,
	);
	await assert.rejects(
		readRecoveryCandidate(slot.read, target, "11/2", imageDigest, adopted),
		/CANDIDATE_BINDING_INVALID/,
	);
	await assert.rejects(
		readRecoveryCandidate(
			slot.read,
			target,
			"11/1",
			"sha256:" + "c".repeat(64),
			adopted,
		),
		/CANDIDATE_BINDING_INVALID/,
	);
	const validReceipt = slot.secret.data["receipt.json"];
	const damagedReceipt = JSON.parse(Buffer.from(validReceipt, "base64"));
	for (const activeImage of [
		`${candidate.activeImage}@extra`,
		`${candidate.activeImage}\n`,
	]) {
		damagedReceipt.binding.activeImage = activeImage;
		slot.secret.data["receipt.json"] = Buffer.from(
			JSON.stringify(damagedReceipt),
		).toString("base64");
		await assert.rejects(
			readRecoveryCandidate(slot.read, target, "11/1", imageDigest, adopted),
			/CANDIDATE_BINDING_INVALID/,
		);
	}
	slot.secret.data["receipt.json"] = validReceipt;
	const readback = await readRecoveryCandidate(
		slot.read,
		target,
		"11/1",
		imageDigest,
		adopted,
	);
	for (const name of names)
		assert.deepEqual(
			await readFile(join(produced, name)),
			await readFile(join(adopted, name)),
		);
	assert.doesNotThrow(readback.assertCurrent);
	slot.secret.metadata.resourceVersion = "3";
	assert.throws(readback.assertCurrent, /CANDIDATE_SLOT_CHANGED/);
	const expired = JSON.parse(
		Buffer.from(slot.secret.data["receipt.json"], "base64"),
	);
	expired.validUntil = Date.now() - 1;
	slot.secret.data["receipt.json"] = Buffer.from(
		JSON.stringify(expired),
	).toString("base64");
	await assert.rejects(
		readRecoveryCandidate(slot.read, target, "11/1", imageDigest, adopted),
		/CANDIDATE_BINDING_INVALID/,
	);
});
