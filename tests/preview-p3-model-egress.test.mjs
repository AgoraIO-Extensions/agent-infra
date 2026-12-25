import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initialMeasurement } from "../deploy/ack/preview-initial-measurement.ts";
import {
	checkInitialModelEgress,
	checkInitialRelayBinding,
	checkP3Measurement,
	previewMeasurementIntentLog,
} from "../deploy/ack/template-model-egress.ts";
import { initialTarget, origin, p3Run } from "./support/p3-model-egress.mjs";

const start = Date.parse("2026-12-23T23:59:59Z");
const deadline = start + 20_000;
const hash = (text) => createHash("sha256").update(text).digest("hex");
const drift = /PREFLIGHT_NETWORK_DRIFT/;

test("a missing p3 window is not an ordinary measurement or a named candidate", () => {
	const job = {
		...initialTarget(deadline),
		templateId: "codex",
		transport: "paseo-sdk-pod",
	};
	assert.equal(checkP3Measurement(job, true, true), false);
	assert.throws(() => checkP3Measurement(job, true, false), drift);
	assert.throws(() => checkP3Measurement(job, false, false), drift);
	for (const named of [
		{ ...job, templateId: "claude" },
		{ ...job, paseoStdioCandidate: {} },
	]) {
		assert.equal(checkP3Measurement(named, true, false), true);
		assert.throws(() => checkP3Measurement(named, true, true), drift);
		assert.throws(() => checkP3Measurement(named, false, false), drift);
	}
});

test("the sealed job cannot be moved to another target, installation, policy, run or window", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: start });
	const job = initialTarget(deadline);
	const check = (change = {}, env = {}, binding = {}, end = deadline) =>
		checkInitialRelayBinding(
			{ ...job, ...change },
			{ ...p3Run, ...env },
			{ ...job.initialRelay, ...binding },
			end,
		);
	check();
	for (const change of [
		{ approvedRelayOrigin: "https://other.example.test" },
		{ approvedRelayOrigin: `${origin}:8443` },
		{ modelEgress: job.modelEgress.slice(1) },
		{ dnsEgress: job.dnsEgress.slice(1) },
		...Object.keys(job.validationContext).map((key) => ({
			validationContext: { ...job.validationContext, [key]: "other" },
		})),
	])
		assert.throws(() => check(change), drift);
	for (const change of [
		{ GITHUB_SHA: "b".repeat(40) },
		{ GITHUB_RUN_ID: "422" },
		{ GITHUB_RUN_ATTEMPT: "2" },
	])
		assert.throws(() => check({}, change), drift);
	for (const change of [
		{ configurationSha256: hash("other") },
		{ networkSha256: hash("other") },
		{ pendingAt: start + 1 },
		{ pendingAt: undefined },
	])
		assert.throws(() => check({}, {}, change), drift);
	assert.throws(() => check({}, {}, {}, deadline + 1), drift);
	t.mock.timers.tick(deadline - start);
	assert.throws(() => check(), drift);
});

for (const mode of [
	"bound",
	"selector-only",
	"dns-override",
	"pod",
	"labels",
	"container",
	"image",
	"policy",
	"grant",
	"issuer",
	"key-id",
	"model-changed",
	"duplicate-model",
	"timeout",
	"intent-swap",
	"checkpoint",
	"cutoff",
]) {
	test(`the original intent, Pod and policy are checked without a second network client: ${mode}`, (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: start });
		const env = process.env;
		process.env = { ...env, ...p3Run };
		t.after(() => {
			process.env = env;
		});
		const outputDirectory = mkdtempSync(join(tmpdir(), "p3-egress-"));
		t.after(() => rmSync(outputDirectory, { recursive: true, force: true }));
		const target = initialTarget(
			deadline,
			mode === "selector-only"
				? [{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } }]
				: undefined,
		);
		const meta = {
			namespace: target.namespace,
			name: "ack-preflight-fixture",
		};
		const labels = { owner: "original" };
		const runtime = {
			name: "runtime",
			ready: true,
			restartCount: 0,
			containerID: "test-runtime",
		};
		const { publicKey } = generateKeyPairSync("ed25519");
		const grantEnv = [
			["GRANT_PUBLIC_KEY", publicKey.export({ type: "spki", format: "pem" })],
			["GRANT_ISSUER", "ack-template-validation"],
			["GRANT_KEY_ID", "ack-validation-v1"],
			["WORKER_ID", "ack-template-validator"],
		].map(([name, value]) => ({ name: "AGENT_INFRA_RUNTIME_" + name, value }));
		const modelConfig = JSON.stringify({ configVersion: "example-config" });
		const model = {
			name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
			value: modelConfig,
		};
		grantEnv.push(model);
		const imageReference =
			"registry.example.test/codex@sha256:" + hash("image");
		const running = {
			metadata: { ...meta, uid: "test-pod", labels: { ...labels } },
			spec: {
				dnsPolicy: "ClusterFirst",
				containers: [{ name: "runtime", env: grantEnv, image: imageReference }],
			},
			status: { containerStatuses: [runtime] },
		};
		if (mode === "dns-override")
			running.spec.dnsConfig = { nameservers: ["192.0.2.9"] };
		const policy = {
			metadata: { ...meta, uid: "test-policy" },
			spec: { podSelector: { matchLabels: labels }, ingress: [] },
		};
		const job = {
			...target,
			initialMeasurement: initialMeasurement(publicKey),
			configurationRevision: "fixture-revision",
			outputDirectory,
			templateId: "codex",
			imageDigest: `sha256:${hash("image")}`,
			imageReference,
			containerName: meta.name,
			initialPodUid: running.metadata.uid,
			initialContainerId: runtime.containerID,
			networkPolicyUidSha256: hash(policy.metadata.uid),
			networkPolicySpecSha256: hash(JSON.stringify(policy.spec)),
		};
		const intentFile = join(outputDirectory, "submit-intent.json");
		const executionId =
			"template-validation-" + job.initialMeasurement.measureId;
		const owner = "11111111-1111-4111-8111-111111111111";
		const agentId = "template-validation-agent-codex-11111111";
		const intent = {
			frozen: {
				executionId,
				agentId,
				operation: {
					kind: "execution",
					id: executionId,
					deliveryFence: 1,
					executionDeliveryFence: 1,
				},
				executionSource: "eval",
				channelId: "isolated-template-validation",
				requestId: "test-request",
				traceId: "test-trace",
				turnId: "test-turn",
				conversationId: meta.name,
				sessionGeneration: 1,
				hostSessionRef: null,
				principal: { kind: "application", id: "isolated-test" },
				keyBinding: {
					purpose: "agent-default",
					subjectId: agentId,
					ciphertextRef: "test",
					version: 1,
				},
			},
			templateId: job.templateId,
			containerSha256: hash(job.initialContainerId),
			networkPolicyUidSha256: job.networkPolicyUidSha256,
			networkPolicySpecSha256: job.networkPolicySpecSha256,
			sourceCommit: job.sourceCommit,
			podUid: job.initialPodUid,
			imageDigest: job.imageDigest,
			namespace: job.namespace,
			configurationRevision: job.configurationRevision,
			initialRelay: job.initialRelay,
			initialMeasurement: job.initialMeasurement,
			requestDigest: hash("original request"),
			grantId: "test-grant",
			authorizationRecordId: "test-authorization",
			submittedAt: start,
		};
		const intentBytes = JSON.stringify(intent) + "\n";
		writeFileSync(intentFile, intentBytes, { mode: 0o600, flag: "wx" });
		const reads = [];
		const checkpoint = join(outputDirectory, "in-flight.json");
		const verify = () =>
			checkInitialModelEgress(
				job,
				hash(intentBytes),
				modelConfig,
				deadline,
				(args, timeout) => {
					assert(timeout > 0 && timeout <= 10_000);
					assert.deepEqual(args, [
						"get",
						reads.length ? "networkpolicy" : "pod",
						meta.name,
						"-o",
						"json",
					]);
					reads.push(args[1]);
					if (mode === "timeout") throw Error("lost read");
					if (mode === "pod") running.metadata.uid = "other";
					if (mode === "labels") running.metadata.labels.owner = "other";
					if (mode === "container") runtime.containerID = "other";
					if (mode === "image") running.spec.containers[0].image = "other";
					if (mode === "policy") policy.spec.egress = [{}];
					if (mode === "grant") grantEnv[0].value = "swapped";
					if (mode === "issuer") grantEnv[1].value = "swapped";
					if (mode === "model-changed") model.value = "{}";
					if (mode === "duplicate-model") grantEnv.push(model);
					if (mode === "key-id") grantEnv[2].value = "swapped";
					if (args[1] === "networkpolicy") {
						if (mode === "cutoff") t.mock.timers.tick(deadline - start);
						if (mode === "intent-swap")
							writeFileSync(
								intentFile,
								JSON.stringify({ ...intent, requestDigest: hash("other") }) +
									"\n",
							);
						if (mode === "checkpoint")
							writeFileSync(checkpoint, "{}", { mode: 0o600 });
					}
					return JSON.stringify(args[1] === "pod" ? running : policy);
				},
			);
		if (mode === "bound" || mode === "selector-only") {
			assert.equal(verify(), undefined);
			assert.deepEqual(reads, ["pod", "networkpolicy"]);
			assert.deepEqual(readdirSync(outputDirectory), ["submit-intent.json"]);
		} else assert.throws(verify, mode === "timeout" ? /lost read/ : drift);
		if (mode !== "bound") return;
		const result = () =>
			previewMeasurementIntentLog(job, job.initialRelay, outputDirectory);
		const unknown = result();
		assert.doesNotMatch(
			unknown,
			/example\.test|192\.0\.2|test-(pod|runtime|execution|policy)|lost read/,
		);
		const record = JSON.parse(unknown.slice("initial-model-egress ".length));
		assert.equal(record.scope.executionSha256, hash(executionId));
		assert.equal(record.submitted, "unknown");
		assert.equal(record.cleanup, "unavailable");
		const file = join(outputDirectory, "owned-resource-identities.json");
		const ids = {
			Secret: "test-secret",
			ServiceAccount: "test-sa",
			NetworkPolicy: policy.metadata.uid,
			PersistentVolumeClaim: "test-pvc",
			Pod: job.initialPodUid,
		};
		const resources = Object.entries(ids).map(([kind, uid]) => ({
			kind,
			uid,
			name: "ack-preflight-codex-11111111",
			state: kind === "Pod" ? "cleanup-unverified" : "deleted",
		}));
		const evidence = {
			schemaVersion: 1,
			kind: "ack-template-owned-resources",
			templateId: job.templateId,
			sourceCommit: job.sourceCommit,
			namespace: job.namespace,
			imageDigest: job.imageDigest,
			owner,
			resources,
		};
		const bytes = JSON.stringify(evidence) + "\n";
		writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
		assert.deepEqual(
			JSON.parse(result().slice("initial-model-egress ".length)),
			{
				...record,
				cleanup: {
					sha256: hash(bytes),
					states: Object.fromEntries(resources.map((r) => [r.kind, r.state])),
				},
			},
		);
		chmodSync(file, 0o644);
		assert.equal(result(), unknown);
		chmodSync(file, 0o600);
		for (const change of [
			{ owner: "2" + owner.slice(1) },
			{ sourceCommit: "b".repeat(40) },
			{ resources: resources.slice(1) },
			{ resources: resources.toReversed() },
			{ resources: resources.with(1, resources[0]) },
			...["NetworkPolicy", "Pod"].map((kind) => ({
				resources: resources.map((r) =>
					r.kind === kind ? { ...r, uid: "replaced" } : r,
				),
			})),
		]) {
			writeFileSync(file, JSON.stringify({ ...evidence, ...change }) + "\n");
			assert.equal(result(), unknown);
		}
		rmSync(file);
		reads.length = 0;
		writeFileSync(checkpoint, "{}", { mode: 0o600 });
		assert.throws(verify, drift);
		assert.deepEqual(result(), unknown);
		rmSync(checkpoint);
		for (const change of [
			{ initialMeasurement: initialMeasurement(publicKey) },
			{ initialMeasurement: undefined },
			{ frozen: { ...intent.frozen, executionId: "other" } },
			// A matching pair supplied by the child cannot select another Execution.
			{
				frozen: {
					...intent.frozen,
					executionId: "other",
					operation: { ...intent.frozen.operation, id: "other" },
				},
			},
			{ frozen: { ...intent.frozen, executionSource: "user" } },
			{
				frozen: {
					...intent.frozen,
					keyBinding: { purpose: "other", subjectId: agentId },
				},
			},
			{ accepted: true },
			{ operationRef: "invented" },
			{ submittedAt: start + 1 },
		]) {
			writeFileSync(
				intentFile,
				JSON.stringify({ ...intent, ...change }) + "\n",
			);
			assert.throws(verify, drift);
			assert.equal(result(), "initial-model-egress unavailable\n");
		}
		assert.equal(reads.length, 0);
		writeFileSync(intentFile, intentBytes);
		t.mock.timers.tick(deadline - start);
		assert.throws(verify, drift);
		assert.deepEqual(result(), unknown);
		rmSync(intentFile);
		writeFileSync(
			checkpoint,
			JSON.stringify({ accepted: { hostSessionRef: "other" } }),
			{ mode: 0o600 },
		);
		assert.equal(result(), "initial-model-egress unavailable\n");
	});
}
