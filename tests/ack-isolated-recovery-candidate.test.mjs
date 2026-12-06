import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	candidateReceiptName,
	claimRecoveryCandidate,
	publishRecoveryCandidate,
	readRecoveryCandidate,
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
			assert.ok(
				ops.some(
					(item) =>
						item.op === "test" &&
						item.path === "/metadata/resourceVersion" &&
						item.value === secret.metadata.resourceVersion,
				),
			);
			assert.ok(
				ops.some(
					(item) =>
						item.op === "test" &&
						item.path === "/metadata/uid" &&
						item.value === secret.metadata.uid,
				),
			);
			const write = ops.at(-1);
			if (write.path === "/data") secret.data = structuredClone(write.value);
			else {
				assert.equal(write.path, "/data/recovery-intent.json");
				secret.data["recovery-intent.json"] = write.value;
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
