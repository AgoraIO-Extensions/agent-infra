import assert from "node:assert/strict";
import test from "node:test";
import { selectMeasurementImage } from "../deploy/ack/template-preflight-measurement.ts";

const published = "ghcr.io/agoraio-extensions/agent-infra";
const mirror = "registry.example.test/team";
const current = `sha256:${"1".repeat(64)}`;
const retained = `sha256:${"2".repeat(64)}`;

test("a retained measurement resolves the selected digest through the existing pull mapper", () => {
	const lane = { images: { pullPrefix: mirror, pullSecret: "mirror-pull" } };
	const template = {
		repository: `${published}/agent-runtime-codex`,
		digest: current,
	};
	const result = selectMeasurementImage(
		{
			lane,
			target: { binding: { templateId: "codex", imageDigest: retained } },
			publishedImages: { codex: template },
			publishedPullSecret: "old-pull",
			codexExecutor: true,
		},
		(selected, id, image, fallback, executor) => {
			assert.deepEqual(
				[selected, id, image, fallback, executor],
				[lane, "codex", { ...template, digest: retained }, "old-pull", true],
			);
			return { image };
		},
	);
	assert.deepEqual(result, {
		imageReference: `${template.repository}@${retained}`,
		imagePullSecret: undefined,
	});
	assert.equal(template.digest, current);
});

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eciPlacementFieldsV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { prepareTemplatePreflight } from "../deploy/ack/prepare-template-preflight.ts";
import * as preflight from "../deploy/ack/template-model-preflight.mjs";
import {
	prepareProductionMeasurement,
	runProductionMeasurement,
	stageProductionMeasurements,
} from "../deploy/ack/template-preflight-measurement.ts";
import * as validation from "../deploy/ack/template-validation.mjs";
import { validateCapacityBindings } from "../deploy/ack/workload-capacity.ts";
import { templateValidationContextV1Schema } from "../packages/model-catalog/dist/index.mjs";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const checkout = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const templateIds = ["codex", "claude", "opencode", "pi"];
const hex = (index) => `sha256:${String(index).repeat(64)}`;
const manifest = Object.fromEntries(
	templateIds.map((id, i) => [
		id,
		{ repository: `${published}/agent-runtime-${id}`, digest: hex(i + 1) },
	]),
);
const source = "a".repeat(40);
const context = {
	sourceCommit: source,
	clusterUid: "fixture-cluster",
	namespace: "agent-infra",
	namespaceUid: "ns-uid",
	installationId: "11111111-1111-4111-8111-111111111111",
};
const app = {
	...preflight,
	...validation,
	validateCapacityBindings,
	workloadResourceConfigurationHashV1,
	parseTarget: (target) => templateValidationContextV1Schema.safeParse(target),
};
const bindings = (transport = false) =>
	templateIds.flatMap((id, index) =>
		[false, true].map((isRetained) => ({
			templateId: id,
			imageDigest: hex(index + (isRetained ? 5 : 1)),
			imageRepository: `${mirror}/agent-runtime-${id}`,
			driver: id === "opencode" ? "acp" : id,
			protocol:
				id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
			...(!isRetained && id !== "codex" && transport
				? { transport: "paseo-sdk-pod" }
				: {}),
		})),
	);
const workPolicy = {
	resourceProfileRef: "small",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "test-essd",
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const codexSessionExecutor = {
	resources: {
		requests: { cpu: "250m", memory: "256Mi" },
		limits: { cpu: "1", memory: "512Mi" },
	},
	tmpSizeLimit: "128Mi",
	placement: { architecture: "amd64" },
};
const settings = {
	imagePullSecret: "published-pull",
	approvedRelayOrigin: "https://relay.example.test",
	placement: eciPlacementFieldsV1("amd64"),
	templates: Object.fromEntries(
		templateIds.map((id) => [
			id,
			{
				modelId: "fixture",
				modelOptionId: "fixture:model",
				configurationRevision: "rev",
				runtimeConfigVersion: "v1",
				reasoningLevel: "high",
			},
		]),
	),
};
const lane = { images: { pullPrefix: mirror, pullSecret: "mirror-pull" } };
const fixturePull = (selected, id, image, secret, executor) =>
	id === "codex" && executor
		? { image }
		: {
				image: {
					...image,
					repository: `${selected.images.pullPrefix}/agent-runtime-${id}`,
				},
				imagePullSecret: selected.images.pullSecret ?? secret,
			};
const originalMapper = process.env.MEASUREMENT_LEGACY_IMAGE_MAPPER;
const pull = originalMapper
	? (await import(pathToFileURL(originalMapper))).templatePreflightPull
	: fixturePull;

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "measurement-run-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const save = (name, value) => {
		const file = join(root, name);
		writeFileSync(
			file,
			typeof value === "string" ? value : JSON.stringify(value),
			{ mode: 0o600 },
		);
		return file;
	};
	const material = {
		stamp: "test",
		worktree: checkout,
		kubeconfig: save("kube", "synthetic"),
		relayKeyFile: save("relay", "synthetic"),
		grantPrivateKeyFile: save("grant", "synthetic"),
		runtimeServiceTokenFile: save("token", "synthetic-service-token"),
	};
	const env = {
		PATH: process.env.PATH,
		NODE_OPTIONS: "--require=/fixture/candidate-preload.cjs",
		AGENT_INFRA_SOURCE_WORKTREE: checkout,
		GITHUB_WORKSPACE: checkout,
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: save("proof", "{}"),
		AGENT_INFRA_RELAY_KEY_FILE: material.relayKeyFile,
		KUBECONFIG: material.kubeconfig,
	};
	const inputDirectory = join(root, "inputs");
	const evidenceDirectory = join(root, "evidence");
	mkdirSync(inputDirectory, { mode: 0o700 });
	mkdirSync(evidenceDirectory, { mode: 0o700 });
	function input(
		id,
		{
			retained: retainedMode = false,
			executor = false,
			transport = false,
			output = id,
		} = {},
	) {
		const policy = { ...workPolicy, ...(executor && { codexSessionExecutor }) };
		const workerBindings = bindings(transport);
		const binding = workerBindings.find(
			(row) =>
				row.templateId === id &&
				(row.imageDigest !== manifest[id].digest) === retainedMode,
		);
		return {
			lane,
			target: {
				binding,
				policy,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			},
			publishedImages: manifest,
			settings,
			context,
			policy,
			material,
			outputDirectory: join(evidenceDirectory, output),
			workerBindings,
			mode: retainedMode ? "retained" : "current",
		};
	}
	return { root, input, save, env, inputDirectory, evidenceDirectory };
}

test("the original four normal and four retained inputs render their exact image, transport and node pull Secret", async (t) => {
	const f = fixture(t);
	const jobs = templateIds.map((id) =>
		prepareProductionMeasurement(
			f.input(id, { executor: true, transport: true }),
			app,
			pull,
		),
	);
	const staged = await stageProductionMeasurements(jobs, {
		...f,
		prepare: prepareTemplatePreflight,
	});
	assert.equal(staged.length, 4);
	for (const retainedMode of [false, true]) {
		const prepared = retainedMode
			? templateIds.map(
					(id) =>
						prepareProductionMeasurement(
							f.input(id, { retained: true, executor: true, transport: true }),
							app,
							pull,
						).job,
				)
			: staged.map((file) => {
					assert.equal(statSync(file).mode & 0o777, 0o600);
					return JSON.parse(readFileSync(file, "utf8"));
				});
		assert.deepEqual(
			prepared.map((job) => job.templateId),
			templateIds,
		);
		for (const job of prepared) {
			const id = job.templateId;
			const index = templateIds.indexOf(id) + (retainedMode ? 5 : 1);
			const ref = `${id === "codex" ? published : mirror}/agent-runtime-${id}@${hex(index)}`;
			const { pod } = preflight.renderTemplatePreflightPod({
				job,
				owner: "fixture",
				publicKey: "synthetic",
				modelConfig: "{}",
				serviceToken: "synthetic-service-token",
			});
			assert.equal(job.imageReference, ref);
			assert.equal(
				job.transport,
				retainedMode || id === "codex" ? undefined : "paseo-sdk-pod",
			);
			assert.deepEqual(
				pod.spec.imagePullSecrets,
				id === "codex" ? [] : [{ name: "mirror-pull" }],
			);
			assert.ok(
				[...pod.spec.containers, ...(pod.spec.initContainers ?? [])].every(
					(container) => container.image === ref,
				),
			);
		}
	}
});

const fakeProtected = String.raw`
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [file, variant] = process.argv.slice(1);
const { job } = JSON.parse(readFileSync(file, "utf8"));
if (variant === "failure") {
	process.stderr.write("SYNTHETIC_CANARY with private details\nPREFLIGHT_CLEANUP_FAILED\n");
	process.exit(1);
}
if (variant === "private") {
	process.stderr.write("SYNTHETIC_PRIVATE_CANARY\n");
	process.exit(1);
}
if (variant === "no-receipt") process.exit(0);
mkdirSync(job.outputDirectory, { mode: 0o700 });
const now = Date.now() - 1000;
const base = { templateId: job.templateId, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest,
	configurationRevision: job.configurationRevision, modelId: job.modelId, executionId: "synthetic-execution", validatedAt: now };
function save(name, value) { writeFileSync(join(job.outputDirectory, name), JSON.stringify(value) + "\n", { mode: 0o600 }); }
save("template-validation-" + job.templateId + ".candidate.json", {
	schemaVersion: 1, ...base, driver: job.driver, status: "passed",
	evidenceKind: "real-runtime-model", validUntil: now + 3600000,
});
save("template-model-validation.receipt.json", {
	schemaVersion: 2, ...base, scope: "isolated-template-real-model", terminalStatus: "completed",
	modelFactSource: "protected-driver-journal", modelOperationCount: 1, validationTarget: job.validationContext,
});
save("runtime-capacity.receipt.json", {
	schemaVersion: 1, scope: "ack-runtime-capacity", sourceCommit: job.sourceCommit,
	imageDigest: variant === "wrong-image" ? "sha256:" + "f".repeat(64) : job.imageDigest,
	maximumConcurrentExecutions: 1, terminalStatus: "completed", replyMatched: true,
	submittedAt: now - 100, completedAt: variant === "clock" ? now - 1 : now,
	modelOperationCount: variant === "facts" ? 2 : 1,
	observedResources: job.resources, storageSize: job.storageSize, storageClassName: job.storageClassName,
});
const owner = "b".repeat(8) + "-1111-4111-8111-111111111111";
save("owned-resource-identities.json", { schemaVersion: 1, kind: "ack-template-owned-resources",
	templateId: job.templateId, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest, namespace: job.namespace, owner,
	resources: ["Pod", "Secret", "PersistentVolumeClaim", "NetworkPolicy", "ServiceAccount"].map(kind => ({
		kind, uid: "fixture-" + kind, name: "ack-preflight-" + job.templateId + "-" + owner.slice(0, 8),
		state: variant === "owned" ? "running" : "deleted",
	})),
});
`;

function startFixture(variant, calls) {
	return (program, args, options) => {
		calls.push({
			args,
			port: options.env.AGENT_INFRA_PREFLIGHT_PORT,
			fd: options.stdio[1],
		});
		assert.equal(program, process.execPath);
		assert.equal(args[0], "--experimental-strip-types");
		assert.equal(
			args[1],
			join(checkout, "deploy/ack/template-model-preflight.mjs"),
		);
		assert.equal(args[2], "--production-job");
		assert.equal(options.cwd, checkout);
		assert.equal(options.env.NODE_OPTIONS, undefined);
		assert.equal(options.env.ACK_SOURCE_SHA, source);
		assert.equal(statSync(args[3]).mode & 0o777, 0o600);
		return spawn(
			program,
			["--input-type=module", "-e", fakeProtected, args[3], variant],
			options,
		);
	};
}

test("exactly one protected invocation preserves private output and accepts the original capacity bytes", async (t) => {
	const f = fixture(t);
	const calls = [];
	const measurements = ["first", "second"].map((output) =>
		prepareProductionMeasurement(
			f.input("claude", { retained: true, output }),
			app,
			pull,
		),
	);
	const results = await Promise.all(
		measurements.map((measurement, portSlot) =>
			runProductionMeasurement({
				...f,
				measurement,
				app,
				portSlot,
				start: startFixture("valid", calls),
			}),
		),
	);
	assert.deepEqual(
		calls.map((row) => row.port),
		["35000", "35008"],
	);
	for (const [index, result] of results.entries()) {
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.attempts, 1);
		const output = measurements[index].job.outputDirectory;
		assert.equal(statSync(`${output}.log`).mode & 0o777, 0o600);
		const original = readFileSync(
			join(output, "runtime-capacity.receipt.json"),
		);
		assert.deepEqual(result.bytes, original);
		assert.equal(
			result.profile.conformanceEvidenceHash,
			createHash("sha256").update(original).digest("hex"),
		);
		assert.equal(
			result.profile.resourceConfigurationHash,
			measurements[index].target.resourceConfigurationHash,
		);
	}

	const ordinary = templateIds.map((id) =>
		prepareProductionMeasurement(f.input(id), app, pull),
	);
	const staged = await stageProductionMeasurements(ordinary, {
		...f,
		prepare: prepareTemplatePreflight,
	});
	const result = await runProductionMeasurement({
		...f,
		measurement: ordinary[1],
		jobFile: staged[1],
		app,
		start: startFixture("valid", calls),
	});
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.profile.imageDigest, manifest.claude.digest);
	assert.equal(calls.length, 3);
});

test("failure closes admission and a zero exit cannot authorize absent, drifted or unowned receipts", async (t) => {
	const f = fixture(t);
	const cases = {
		failure: "PREFLIGHT_CLEANUP_FAILED",
		private: "RETAINED_CAPACITY_PREFLIGHT_FAILED",
		"no-receipt": "RETAINED_CAPACITY_MEASUREMENT_INVALID",
		"wrong-image": "RETAINED_CAPACITY_MEASUREMENT_INVALID",
		clock: "RETAINED_CAPACITY_MEASUREMENT_INVALID",
		facts: "RETAINED_CAPACITY_MEASUREMENT_INVALID",
		owned: "RETAINED_CAPACITY_MEASUREMENT_INVALID",
	};
	for (const [variant, code] of Object.entries(cases)) {
		const measurement = prepareProductionMeasurement(
			f.input("claude", { retained: true, output: variant }),
			app,
			pull,
		);
		const calls = [];
		const result = await runProductionMeasurement({
			...f,
			app,
			measurement,
			start: startFixture(variant, calls),
		});
		assert.deepEqual(result, {
			ok: false,
			attempts: 1,
			stopAdmission: true,
			code,
		});
		assert.equal(calls.length, 1);
	}
});

function sdkBinding(input) {
	const original = input.target.binding;
	const binding = { ...original, transport: "paseo-sdk-pod" };
	input.workerBindings = input.workerBindings.map((row) =>
		row === original ? binding : row,
	);
	input.target = { ...input.target, binding };
	return input;
}

test("historical SDK bindings for Claude, Pi and OpenCode stop before starting the protected runner", async (t) => {
	const f = fixture(t);
	const calls = [];
	const results = [];
	for (const id of ["claude", "pi", "opencode"]) {
		const input = sdkBinding(
			f.input(id, { retained: true, output: `sdk-${id}` }),
		);
		let measurement;
		try {
			measurement = prepareProductionMeasurement(input, app, pull);
		} catch (error) {
			results.push([id, error.message]);
			continue;
		}
		const result = await runProductionMeasurement({
			...f,
			app,
			measurement,
			start: startFixture("no-receipt", calls),
		});
		results.push([id, result.code]);
	}
	assert.deepEqual(
		{ starts: calls.length, results },
		{
			starts: 0,
			results: ["claude", "pi", "opencode"].map((id) => [
				id,
				"RETAINED_SDK_TRANSPORT_UNSUPPORTED",
			]),
		},
	);
});

test("the historical Codex SDK binding still admits one protected job", async (t) => {
	const f = fixture(t);
	const input = sdkBinding(
		f.input("codex", { retained: true, output: "sdk-codex" }),
	);
	const measurement = prepareProductionMeasurement(input, app, pull);
	assert.equal(measurement.job.transport, "paseo-sdk-pod");
	const calls = [];
	const result = await runProductionMeasurement({
		...f,
		app,
		measurement,
		start: startFixture("no-receipt", calls),
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(result, {
		ok: false,
		attempts: 1,
		stopAdmission: true,
		code: "RETAINED_CAPACITY_MEASUREMENT_INVALID",
	});
});

test("a prepared historical job from an older caller is rejected before protected startup", async (t) => {
	const f = fixture(t);
	const valid = prepareProductionMeasurement(
		f.input("claude", { retained: true }),
		app,
		pull,
	);
	const measurement = {
		...valid,
		job: { ...valid.job, transport: "paseo-sdk-pod" },
	};
	const calls = [];
	const result = await runProductionMeasurement({
		...f,
		app,
		measurement,
		start: startFixture("no-receipt", calls),
	});
	assert.deepEqual(result, {
		ok: false,
		attempts: 0,
		stopAdmission: true,
		code: "RETAINED_SDK_TRANSPORT_UNSUPPORTED",
	});
	assert.equal(calls.length, 0);
});

test("the selected App prepares the Codex SDK compute and rejects a changed candidate before launch", async (t) => {
	const f = fixture(t);
	const input = f.input("codex");
	const compute = { agent: "eci", session: "acs" };
	const policy = {
		...input.policy,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	};
	const binding = { ...input.target.binding, transport: "paseo-sdk-pod" };
	input.compute = compute;
	input.policy = policy;
	input.workerBindings = input.workerBindings.map((row) =>
		row === input.target.binding ? binding : row,
	);
	input.target = {
		binding,
		policy,
		releaseBinding: binding,
		sessionCompute: "acs",
		resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
	};
	const measurement = prepareProductionMeasurement(input, app, pull);
	assert.deepEqual(measurement.candidate.compute, compute);
	assert.equal(measurement.job.transport, "paseo-sdk-pod");
	assert.deepEqual(
		measurement.job.sessionRuntimePlacement,
		policy.sessionRuntimePlacement,
	);
	const jobFile = join(f.evidenceDirectory, "changed.job.json");
	writeFileSync(
		jobFile,
		JSON.stringify({ ...measurement.job, modelId: "other-model" }),
		{ mode: 0o600 },
	);
	const calls = [];
	const result = await runProductionMeasurement({
		...f,
		app,
		measurement,
		jobFile,
		start: startFixture("valid", calls),
	});
	assert.deepEqual(result, {
		ok: false,
		attempts: 0,
		stopAdmission: true,
		code: "PREFLIGHT_CANDIDATE_JOB_DRIFT",
	});
	assert.equal(calls.length, 0);

	const drift = {
		...input,
		target: { ...input.target, resourceConfigurationHash: "f".repeat(64) },
	};
	assert.throws(
		() => prepareProductionMeasurement(drift, app, pull),
		/PREFLIGHT_CAPACITY_POLICY_DRIFT/u,
	);
});
