import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { parseAllDocuments } from "yaml";
import { atomicRolloutPeerV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	readProductionEvaluationInput,
	renderProductionEvaluationStorage,
	requireProductionEvaluationRender,
} from "../deploy/ack/production-evaluation-input.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";
import { renderAckChart } from "./support/ack-chart.ts";

const b64 = (text: string) => Buffer.from(text).toString("base64");
const namespace = "agent-infra";
const runtimeSecretName = "fixture-eval-storage";
const image = `registry.example.test/api@sha256:${"a".repeat(64)}`;

function values() {
	const base = productionChartValues();
	const bindingId = randomUUID();
	const material = JSON.stringify({
		schemaVersion: 1,
		namespace,
		bindingId,
		accessKeyId: `eval-${randomBytes(16).toString("hex")}`,
		secretAccessKey: randomBytes(32).toString("base64url"),
	});
	const staging = {
		...base,
		agentVersion: "1.0.0",
		images: { api: image },
		skillHub: {
			enabled: true,
			scannerImage: image,
			objectStorage: { enabled: true },
		},
		operations: { enabled: true, configurationSecret: "fixture-operations" },
		chartSecrets: {
			enabled: true,
			items: {
				[runtimeSecretName]: { data: { "runtime.json": b64(material) } },
			},
		},
		configuration: {
			...base.configuration,
			operations: { "configuration.json": b64("{}") },
		},
	};
	const consumer = {
		"evaluation-storage-binding": b64(`${bindingId}\n`),
		"evaluation-storage-runtime.json": b64(material),
	};
	const enabled = {
		...staging,
		evaluationStorage: { enabled: true, bindingId, runtimeSecretName },
		configuration: {
			...staging.configuration,
			api: { ...staging.configuration.api, ...consumer },
			worker: { ...staging.configuration.worker, ...consumer },
		},
	};
	return { staging, enabled, material };
}

function render(input: unknown) {
	const result = renderAckChart(input, namespace);
	assert.equal(result.status, 0, result.stderr);
	const documents = parseAllDocuments(result.stdout)
		.map((doc) => {
			assert.equal(doc.errors.length, 0);
			return doc.toJSON();
		})
		.filter(Boolean);
	return new Map(
		documents.map((doc) => [`${doc.kind}/${doc.metadata.name}`, doc]),
	);
}

test("the protected renderer's two phases produce valid Helm resources from one raw input", () => {
	const { staging, enabled, material } = values();
	delete (staging.chartSecrets.items as Record<string, unknown>)[
		runtimeSecretName
	];
	const renderer = new URL(
		"../deploy/ack/production-evaluation-input.ts",
		import.meta.url,
	).href;
	for (const phase of [false, true]) {
		const reference = {
			namespace,
			runtimeSecretName: "agent-infra-evaluation-storage",
			bindingId: enabled.evaluationStorage.bindingId,
			sha256: createHash("sha256").update(material).digest("hex"),
			enabled: phase,
		} as const;
		const checked = readProductionEvaluationInput(
			reference,
			() => `12345678-1234-4234-8234-123456789010\n${b64(material)}`,
		);
		const rendered = execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
const { renderProductionEvaluationStorage } = await import(process.argv[1]);
const [values, evaluationStorageInput] = process.argv.slice(2).map(JSON.parse);
renderProductionEvaluationStorage(values, { items: {}, evaluationStorageInput }, "agent-infra", { executorStdin: true });
process.stdout.write(JSON.stringify(values));
`,
				renderer,
				JSON.stringify(staging),
				JSON.stringify(reference),
			],
			{ input: b64(material), encoding: "utf8" },
		);
		const result = renderAckChart(JSON.parse(rendered), namespace);
		assert.equal(result.status, 0, result.stderr);
		requireProductionEvaluationRender(checked, result.stdout, namespace);
	}
});

test("the production workload renderer rejects both legacy inputs without a declaration", () => {
	const { staging, enabled } = values();
	const source = { kubeconfig: "unused-fixture" };
	const manifest = { items: {} };
	assert.throws(
		() =>
			renderProductionEvaluationStorage(staging, manifest, namespace, source),
		/EVALUATION_LEGACY_MATERIAL/u,
	);
	const ordinary = { ...staging, chartSecrets: { items: {} } };
	assert.throws(
		() =>
			renderProductionEvaluationStorage(
				{ ...ordinary, configuration: enabled.configuration },
				manifest,
				namespace,
				source,
			),
		/EVALUATION_LEGACY_MATERIAL/u,
	);
	const retained = structuredClone(ordinary);
	renderProductionEvaluationStorage(ordinary, manifest, namespace, source);
	assert.deepEqual(ordinary, retained);
});

test("Eval reuses the existing MinIO workload and prepares storage ahead of the consumers", () => {
	const { staging, enabled, material } = values();
	const before = render(staging);
	assert.deepEqual(
		before,
		render({ ...staging, evaluationStorage: { enabled: false } }),
	);
	const after = render(enabled);
	for (const kind of ["Deployment", "PersistentVolumeClaim", "Service"]) {
		const id = `${kind}/agent-infra-minio`;
		assert.ok(before.has(id), id);
		assert.deepEqual(after.get(id), before.get(id), id);
	}

	const hook = after.get("Job/agent-infra-minio-bucket");
	assert.equal(
		before.get("Job/agent-infra-minio-bucket").metadata.annotations[
			"helm.sh/hook"
		],
		"post-install,post-upgrade",
	);
	assert.equal(
		hook.metadata.annotations["helm.sh/hook"],
		"pre-install,pre-upgrade",
	);
	assert.equal(hook.spec.backoffLimit, 0);
	assert.equal(hook.spec.activeDeadlineSeconds, 120);
	const { labels } = hook.spec.template.metadata;
	assert.equal(
		labels["app.kubernetes.io/component"],
		"skill-object-storage-init",
	);
	assert.equal(
		labels["agent-infra.agora.io/evaluation-storage-binding"],
		enabled.evaluationStorage.bindingId,
	);
	assert.equal(
		labels["agent-infra.agora.io/evaluation-storage-material"],
		createHash("sha256").update(material).digest("hex").slice(0, 48),
	);
	const pod = hook.spec.template.spec;
	assert.equal(pod.automountServiceAccountToken, false);
	assert.equal(pod.containers.length, 1);
	assert.equal(pod.containers[0].image, image);
	assert.match(
		pod.containers[0].args[0],
		/provisionAckEvaluationObjectStorageV1/,
	);
	assert.deepEqual(pod.containers[0].env, [
		{ name: "MINIO_BUCKET", value: "agent-infra-skill-packages" },
	]);
	assert.deepEqual(
		pod.volumes.flatMap((volume) =>
			volume.projected.sources.flatMap(({ secret }) =>
				secret ? [secret] : [],
			),
		),
		[
			{
				name: runtimeSecretName,
				items: [{ key: "runtime.json", path: "runtime.json" }],
			},
			{
				name: "agent-infra-skill-store",
				items: [
					{ key: "accessKeyId", path: "access-key" },
					{ key: "secretAccessKey", path: "secret-key" },
				],
			},
		],
	);

	const fieldRefs = pod.volumes[0].projected.sources[1].downwardAPI.items;
	assert.deepEqual(
		fieldRefs.map(({ path, fieldRef }) => [path, fieldRef.apiVersion]),
		[
			["namespace", "v1"],
			["binding-id", "v1"],
			["material-digest", "v1"],
		],
	);

	for (const component of ["api", "worker"]) {
		const id = `Deployment/agent-infra-${component}`;
		const original = before.get(id);
		const current = after.get(id);
		assert.ok(original);
		const oldVolume = original.spec.template.spec.volumes.find(
			({ name }) => name === `${component}-configuration`,
		);
		const newVolume = current.spec.template.spec.volumes.find(
			({ name }) => name === `${component}-configuration`,
		);
		const newName = newVolume.secret.secretName;
		assert.notEqual(newName, oldVolume.secret.secretName);
		assert.ok(
			after.get(`Secret/${newName}`).data["evaluation-storage-runtime.json"] ===
				b64(material),
			"consumer material matches staging",
		);
		newVolume.secret.secretName = oldVolume.secret.secretName;
		assert.deepEqual(current, original);
	}
});

test("Eval rejects incomplete, inconsistent, or unpinned protected inputs before writing", () => {
	for (const mutate of [
		(input) => {
			input.chartSecrets.items = {};
		},
		(input) => {
			input.chartSecrets.items[runtimeSecretName].data.extra = b64("unrelated");
		},
		(input) => {
			input.configuration.worker["evaluation-storage-runtime.json"] =
				b64("wrong source");
		},
		(input) => {
			input.configuration.api["evaluation-storage-binding"] = b64(randomUUID());
		},
		(input) => {
			input.operations.enabled = false;
		},
		(input) => {
			input.images.api = "registry.example.test/api:latest";
		},
		(input) => {
			input.skillHub.objectStorage.bucket = "agent-infra-eval";
		},
	]) {
		const { enabled, material } = values();
		mutate(enabled);
		const result = renderAckChart(enabled, namespace);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /evaluationStorage/);
		assert.ok(!result.stderr.includes(material));
		assert.ok(!result.stderr.includes(b64(material)));
		assert.equal(result.stdout, "");
	}
});

test("Eval initialization cannot consume the Platform API's dedicated file credentials", () => {
	const { enabled } = values();
	const name = "fixture-file-storage";
	const input = {
		...enabled,
		files: { enabled: true, storageCredentialsSecretRef: { name } },
	};
	const dedicated = renderAckChart(input, namespace);
	assert.equal(dedicated.status, 0, dedicated.stderr);
	assert.doesNotThrow(() => atomicRolloutPeerV1(dedicated.stdout, namespace));

	const aliased = renderAckChart(
		{
			...input,
			skillHub: {
				...input.skillHub,
				objectStorage: { ...input.skillHub.objectStorage, secretName: name },
			},
		},
		namespace,
	);
	assert.equal(aliased.status, 0, aliased.stderr);
	assert.throws(() => atomicRolloutPeerV1(aliased.stdout, namespace), {
		code: "FILE_STORAGE_CREDENTIALS_ALIAS",
	});
});
