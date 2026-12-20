import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { eciPlacementFieldsV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { prepareTemplatePreflight } from "../deploy/ack/prepare-template-preflight.ts";
import { retainedSdkCapacityPlan as planRetainedSdk } from "../deploy/ack/retained-sdk-capacity.ts";
import * as preflight from "../deploy/ack/template-model-preflight.mjs";
import { runCurrentTemplatePreflight } from "../deploy/ack/template-preflight-current.ts";
import { prepareProductionMeasurement } from "../deploy/ack/template-preflight-measurement.ts";
import * as validation from "../deploy/ack/template-validation.mjs";
import { validateCapacityBindings } from "../deploy/ack/workload-capacity.ts";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const checkout = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const ids = ["codex", "claude", "opencode", "pi"];
const context = {
	sourceCommit: "a".repeat(40),
	namespace: "agent-infra",
	namespaceUid: "fixture-ns",
	clusterUid: "fixture-cluster",
	installationId: "11111111-1111-4111-8111-111111111111",
};
const publishedImages = Object.fromEntries(
	ids.map((id, index) => [
		id,
		{
			repository: `fixture.invalid/published/${id}`,
			digest: `sha256:${String(index + 1).repeat(64)}`,
		},
	]),
);
const policy = {
	resourceProfileRef: "small",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "fixture-essd",
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const settings = {
	approvedRelayOrigin: "https://relay.example.test",
	placement: eciPlacementFieldsV1("amd64"),
	templates: Object.fromEntries(
		ids.map((id) => [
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
const bindings = ids.map((templateId) => ({
	templateId,
	imageDigest: publishedImages[templateId].digest,
	imageRepository: `fixture.invalid/mirror/${templateId}`,
	driver: templateId === "opencode" ? "acp" : templateId,
	protocol:
		templateId === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
}));
const app = {
	...preflight,
	...validation,
	validateCapacityBindings,
	workloadResourceConfigurationHashV1,
};
const put = (file, value) =>
	writeFileSync(
		file,
		typeof value === "string" ? value : JSON.stringify(value),
		{ mode: 0o600 },
	);

function dualEciPlan() {
	const namespace = context.namespace;
	const sdk = { ...bindings[0], transport: "paseo-sdk-pod" };
	const worker = publishedImages.pi.digest;
	const image = { repository: sdk.imageRepository, digest: sdk.imageDigest };
	const base64 = (value) => Buffer.from(value).toString("base64");
	const { modelEgress, dnsEgress, allowedPodTopologyLabelValues, ...capacity } =
		policy;
	const declaration = Buffer.from(
		JSON.stringify({ schemaVersion: 1, ...capacity }),
	);
	const values = {
		images: { worker: `fixture.invalid/platform-worker@${worker}` },
		agentWorkloadScheduling: { enabled: true, compute: "eci" },
		sessionRuntimeScheduling: {
			enabled: true,
			compute: "eci",
			retainBothComputes: true,
			manageAdmissionPolicy: true,
		},
		configuration: {
			enabled: true,
			api: { "configuration.mjs": base64("export {};") },
			worker: {
				"configuration.mjs":
					base64(`const templateModelBindings=${JSON.stringify([sdk])};
export const workloadInput={templateModelBindings};`),
				"session-capacity.json": base64(declaration),
				"execution-capacity-profiles.json": base64(
					JSON.stringify({
						schemaVersion: 1,
						sourceSha: context.sourceCommit,
						profiles: [],
					}),
				),
			},
		},
	};
	const manifest = execFileSync(
		"helm",
		[
			"template",
			namespace,
			"deploy/ack/chart",
			"-n",
			namespace,
			"--kube-version",
			"1.36.0",
			"-f",
			"-",
		],
		{ cwd: checkout, encoding: "utf8", input: JSON.stringify(values) },
	);
	const plan = planRetainedSdk({
		manifest,
		namespace,
		declaration,
		releaseBinding: sdk,
		workerBindings: [sdk],
		registry: {
			currentTemplates: { codex: image },
			retainedTemplates: [],
			requiredRetainedTemplates: [],
		},
		release: {
			source: { sha: context.sourceCommit },
			manifests: {
				"templates-amd64": { images: { codex: image } },
				"platform-amd64": { images: { platformWorker: { digest: worker } } },
			},
		},
	});
	assert.ok(plan);
	return { manifest, target: plan.current };
}

function fixture(
	t,
	compute,
	{ splitPolicy = false, dualDefaultEci = false, networkOverride = {} } = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "current-preflight-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const save = (name, value = "synthetic-local-fixture") => {
		const file = join(root, name);
		put(file, value);
		return file;
	};
	const material = {
		stamp: "fixture",
		worktree: checkout,
		kubeconfig: save("kube"),
		relayKeyFile: save("relay"),
		grantPrivateKeyFile: save("grant"),
		runtimeServiceTokenFile: save("token"),
	};
	const inputDirectory = join(root, "inputs");
	const evidenceDirectory = join(root, "evidence");
	mkdirSync(inputDirectory, { mode: 0o700 });
	mkdirSync(evidenceDirectory, { mode: 0o700 });
	const sessionRuntimePlacement =
		compute?.session === "acs"
			? { architecture: "amd64", compute: "acs" }
			: undefined;
	const selectedPolicy = {
		...policy,
		...networkOverride,
		...(compute && { sessionRuntimePlacement }),
	};
	const { modelEgress, dnsEgress, allowedPodTopologyLabelValues, ...capacity } =
		selectedPolicy;
	const dual = dualDefaultEci ? dualEciPlan() : undefined;
	const workerBindings = dual
		? [dual.target.binding, ...bindings.slice(1)]
		: compute
			? [{ ...bindings[0], transport: "paseo-sdk-pod" }]
			: bindings;
	const measurements = workerBindings.map((binding) =>
		prepareProductionMeasurement(
			{
				mode: "current",
				material,
				context,
				policy: selectedPolicy,
				settings,
				lane: {},
				publishedImages,
				workerBindings,
				compute,
				target:
					dual && binding === dual.target.binding
						? dual.target
						: {
								binding,
								policy: splitPolicy ? capacity : selectedPolicy,
								resourceConfigurationHash:
									workloadResourceConfigurationHashV1(selectedPolicy),
								...(compute && {
									releaseBinding: binding,
									sessionCompute: compute.session,
								}),
							},
				outputDirectory: join(evidenceDirectory, binding.templateId),
			},
			app,
			(_lane, id, image) => ({
				image: { ...image, repository: `fixture.invalid/mirror/${id}` },
			}),
		),
	);
	const env = {
		PATH: process.env.PATH,
		AGENT_INFRA_SOURCE_WORKTREE: checkout,
		GITHUB_WORKSPACE: checkout,
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: save("proof", "{}"),
		AGENT_INFRA_RELAY_KEY_FILE: material.relayKeyFile,
		KUBECONFIG: material.kubeconfig,
	};
	const trace = [];
	const options = {
		measurements,
		context,
		networkPolicy: policy,
		...(dual && { renderedManifest: dual.manifest }),
		inputDirectory,
		evidenceDirectory,
		app,
		env,
		prepare: prepareTemplatePreflight,
		caches: {
			readActivePolicy: () => {
				trace.push("policy");
				return "";
			},
			readCaches: () => assert.fail("advisory list"),
		},
	};
	return { options, trace, root };
}

const protectedFixture = String.raw`
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareDeployedTemplatePreflightJob, renderTemplatePreflightPod } from "./deploy/ack/template-model-preflight.mjs";
import { paseoTemplateEvidence } from "./deploy/ack/paseo-template.mjs";
import { workloadResourceConfigurationHashV1 } from "./packages/platform-core/src/workload-resource-configuration.ts";
const request = JSON.parse(readFileSync(process.argv[1], "utf8"));
const { job } = request.compute ? prepareDeployedTemplatePreflightJob(request) : request;
if (process.argv[2] === "failed") {
	process.stderr.write("SYNTHETIC_PRIVATE_CANARY\nPREFLIGHT_CLEANUP_FAILED\n");
	process.exit(1);
}
if (process.argv[2] === "unknown") process.exit(0);
mkdirSync(job.outputDirectory, { mode: 0o700 });
const validatedAt = Date.now() - 1000;
const base = { templateId: job.templateId, sourceCommit: job.sourceCommit, imageDigest: job.imageDigest,
	configurationRevision: job.configurationRevision, modelId: job.modelId, executionId: "fixture-" + job.templateId, validatedAt };
function save(name, value) {
	writeFileSync(join(job.outputDirectory, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}
save("template-validation-" + job.templateId + ".candidate.json", {
	schemaVersion: 1, ...base, driver: job.driver, status: "passed",
	evidenceKind: "real-runtime-model", validUntil: validatedAt + 3_600_000,
});
const transport = job.transport && { transport: job.transport, transportEvidence: paseoTemplateEvidence(job.templateId, job.transport) };
save("template-model-validation.receipt.json", {
	schemaVersion: transport ? 3 : 2, ...transport, ...base, scope: "isolated-template-real-model", terminalStatus: "completed",
	modelFactSource: "protected-driver-journal", modelOperationCount: 1, validationTarget: job.validationContext,
});
const simulatedPod = transport && renderTemplatePreflightPod({
	job, owner: "fixture", publicKey: "synthetic", modelConfig: "{}", serviceToken: "synthetic-service-token",
}).pod;
save("runtime-capacity.receipt.json", {
	...(transport && {
		...transport, sessionRuntimePlacement: job.sessionRuntimePlacement,
		computeInstanceId: (job.sessionRuntimePlacement?.compute ?? "eci") + "-fixture",
		resourceConfigurationHash: workloadResourceConfigurationHashV1(job),
		observedContainerResources: simulatedPod.spec.containers.map(({ name, resources }) => ({ name, resources })),
	}),
	schemaVersion: 1, scope: "ack-runtime-capacity", sourceCommit: job.sourceCommit, imageDigest: job.imageDigest,
	maximumConcurrentExecutions: 1, terminalStatus: "completed", replyMatched: true,
	submittedAt: validatedAt - 100, completedAt: validatedAt, modelOperationCount: 1,
	observedResources: job.resources, storageSize: job.storageSize, storageClassName: job.storageClassName,
});
`;

function startFixture(trace, variants = {}) {
	let inFlight = false;
	return (program, args, options) => {
		assert.equal(inFlight, false);
		assert.equal(program, process.execPath);
		assert.deepEqual(args.slice(0, 3), [
			"--experimental-strip-types",
			join(checkout, "deploy/ack/template-model-preflight.mjs"),
			"--production-job",
		]);
		const { job } = JSON.parse(readFileSync(args[3], "utf8"));
		trace.push(job.templateId);
		inFlight = true;
		const child = spawn(
			program,
			[
				"--input-type=module",
				"-e",
				protectedFixture,
				args[3],
				variants[job.templateId] ?? "ok",
			],
			options,
		);
		child.once("close", () => {
			inFlight = false;
		});
		return child;
	};
}

test("runs the complete real prepared batch once in returned order and passes through the original evidence bytes", async (t) => {
	const { options, trace } = fixture(t);
	const measurements = await runCurrentTemplatePreflight({
		...options,
		prepare: async (...args) => {
			trace.push("prepare");
			const files = await prepareTemplatePreflight(...args);
			return [files[3], files[1], files[0], files[2]];
		},
		start: startFixture(trace),
	});
	assert.deepEqual(trace, [
		"policy",
		"prepare",
		"pi",
		"claude",
		"codex",
		"opencode",
	]);
	assert.deepEqual(
		measurements.map(({ prepared }) => prepared.job.templateId),
		trace.slice(2),
	);
	for (const { prepared, result } of measurements) {
		const id = prepared.job.templateId;
		assert.equal(result.attempts, 1);
		assert.equal(result.job.imageReference, prepared.job.imageReference);
		assert.deepEqual(
			result.candidate,
			readFileSync(
				join(
					result.outputDirectory,
					`template-validation-${id}.candidate.json`,
				),
			),
		);
		assert.deepEqual(
			result.validation,
			readFileSync(
				join(result.outputDirectory, "template-model-validation.receipt.json"),
			),
		);
		assert.deepEqual(
			result.bytes,
			readFileSync(
				join(result.outputDirectory, "runtime-capacity.receipt.json"),
			),
		);
	}
});

const targetDrifts = {
	source: (item) => {
		item.target.sourceSha = "e".repeat(40);
	},
	"policy source": (item) => {
		item.target.policy.sourceSha = "e".repeat(40);
	},
	driver: (item) => {
		item.target.binding.driver = "other-driver";
	},
	protocol: (item) => {
		item.target.binding.protocol = "other-protocol";
	},
	transport: (item) => {
		item.target.binding.transport = "paseo-sdk-pod";
	},
	policy: (item) => {
		item.target.policy = {
			...item.target.policy,
			storageClassName: "other-storage",
		};
	},
	hash: (item) => {
		item.target.resourceConfigurationHash = "f".repeat(64);
	},
};
for (const [name, change] of Object.entries(targetDrifts)) {
	test(
		"the second target changing " +
			name +
			" rejects the entire batch before a launch",
		async (t) => {
			const { options, trace } = fixture(t);
			const measurements = structuredClone(options.measurements);
			change(measurements[1]);
			await assert.rejects(
				runCurrentTemplatePreflight({
					...options,
					measurements,
					start: startFixture(trace),
				}),
				/PREFLIGHT_TEMPLATE_BINDING_INVALID|PREFLIGHT_CAPACITY_POLICY_DRIFT/u,
			);
			assert.deepEqual(
				trace.filter((event) => ids.includes(event)),
				[],
			);
		},
	);
}

const reversedPrepare = async (...args) =>
	(await prepareTemplatePreflight(...args)).reverse();

for (const [variant, code] of [
	["failed", "PREFLIGHT_CLEANUP_FAILED"],
	["unknown", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH"],
]) {
	test(`the second ${variant} execution prevents later starts and adoption`, async (t) => {
		const { options, trace } = fixture(t);
		let adopted = false;
		await assert.rejects(
			runCurrentTemplatePreflight({
				...options,
				prepare: reversedPrepare,
				start: startFixture(trace, { opencode: variant }),
			}).then(() => {
				adopted = true;
			}),
			{ message: code },
		);
		assert.equal(adopted, false);
		assert.deepEqual(trace, ["policy", "pi", "opencode"]);
	});
}

const stagedDrifts = {
	missing: (files) => files.slice(1),
	duplicate: (files) => [files[0], ...files.slice(0, -1)],
	"foreign source": (files) => {
		put(files[3], {
			...JSON.parse(readFileSync(files[3])),
			sourceCommit: "e".repeat(40),
		});
		return files;
	},
	"foreign target": (files) => {
		const job = JSON.parse(readFileSync(files[3]));
		put(files[3], {
			...job,
			validationContext: {
				...job.validationContext,
				installationId: "foreign",
			},
		});
		return files;
	},
	"aliased output": (files) => {
		put(files[3], {
			...JSON.parse(readFileSync(files[3])),
			outputDirectory: JSON.parse(readFileSync(files[2])).outputDirectory,
		});
		return files;
	},
	"aliased template": (files) => {
		put(files[3], JSON.parse(readFileSync(files[2])));
		return files;
	},
	"outside file": (files, root) => {
		const copy = join(root, basename(files[3]));
		put(copy, readFileSync(files[3], "utf8"));
		return [...files.slice(0, 3), copy];
	},
	"linked file": (files) => {
		const link = join(dirname(files[3]), "linked.job.json");
		symlinkSync(files[3], link);
		return [...files.slice(0, 3), link];
	},
};
for (const [name, change] of Object.entries(stagedDrifts)) {
	test(
		"rejects all staged results before launch when preparation returns a " +
			name,
		async (t) => {
			const { options, trace, root } = fixture(t);
			await assert.rejects(
				runCurrentTemplatePreflight({
					...options,
					prepare: async (...args) =>
						change(await prepareTemplatePreflight(...args), root),
					start: startFixture(trace),
				}),
				{ message: "TEMPLATE_PREPARATION_REJECTED" },
			);
			assert.deepEqual(trace, ["policy"]);
		},
	);
}

test("a remaining staged job changed by a prior child cannot start", async (t) => {
	const { options, trace } = fixture(t);
	let files;
	const start = startFixture(trace);
	await assert.rejects(
		runCurrentTemplatePreflight({
			...options,
			prepare: async (...args) => {
				files = await prepareTemplatePreflight(...args);
				return files;
			},
			start: (...args) => {
				put(files[1], {
					...JSON.parse(readFileSync(files[1])),
					modelId: "drift",
				});
				return start(...args);
			},
		}),
		{ message: "TEMPLATE_PREPARATION_REJECTED" },
	);
	assert.deepEqual(trace, ["policy", "codex"]);
});

test("required cache rejection and invalid batch shape leave preparation and execution untouched", async (t) => {
	const { options, trace } = fixture(t);
	const start = startFixture(trace);
	const prepare = () => assert.fail("prepare must not be called");
	await assert.rejects(
		runCurrentTemplatePreflight({
			...options,
			prepare,
			start,
			caches: { ...options.caches, strictRequested: true },
		}),
		{ message: "TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING" },
	);
	assert.deepEqual(trace, ["policy"]);
	assert.deepEqual(readdirSync(options.inputDirectory), []);
	for (const measurements of [
		options.measurements.slice(1),
		options.measurements.slice(0, 1),
		[
			...options.measurements.slice(0, 3),
			{ ...options.measurements[3], mode: "retained" },
		],
		[...options.measurements.slice(0, 3), options.measurements[2]],
	])
		await assert.rejects(
			runCurrentTemplatePreflight({
				...options,
				measurements,
				prepare,
				start,
			}),
			{ message: "PREFLIGHT_TEMPLATE_BINDING_INVALID" },
		);
	assert.deepEqual(
		trace.filter((event) => event !== "policy"),
		[],
	);
});

const render = (agent = "eci", session = "eci") =>
	execFileSync(
		"helm",
		[
			"template",
			"fixture",
			"deploy/ack/chart",
			"--namespace",
			context.namespace,
			"--kube-version",
			"1.36.0",
			"--set",
			"agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true",
			"--set",
			`agentWorkloadScheduling.compute=${agent}`,
			"--set",
			`sessionRuntimeScheduling.compute=${session}`,
		],
		{ cwd: checkout, encoding: "utf8" },
	);

test("a real ACS render selects only Codex, preserving the SDK capacity receipt", async (t) => {
	const { options, trace } = fixture(t, { agent: "eci", session: "acs" });
	const [measurement] = await runCurrentTemplatePreflight({
		...options,
		renderedManifest: render("eci", "acs"),
		start: startFixture(trace),
	});
	assert.deepEqual(trace, ["policy", "codex"]);
	assert.equal(measurement.result.attempts, 1);
	assert.equal(measurement.result.job.transport, "paseo-sdk-pod");
	assert.equal(
		JSON.parse(measurement.result.bytes).computeInstanceId,
		"acs-fixture",
	);
	assert.deepEqual(measurement.prepared.candidate.compute, {
		agent: "eci",
		session: "acs",
	});
});

test("changed prepared ACS candidate is rejected before staging", async (t) => {
	const { options, trace } = fixture(t, { agent: "eci", session: "acs" });
	options.measurements[0].candidate.job.modelId = "foreign-model";
	await assert.rejects(
		runCurrentTemplatePreflight({
			...options,
			renderedManifest: render("eci", "acs"),
			prepare: () => assert.fail("prepare must not be called"),
			start: startFixture(trace),
		}),
		{ message: "PREFLIGHT_CAPACITY_POLICY_DRIFT" },
	);
	assert.deepEqual(trace, ["policy"]);
});

test("cache admission requires the actual pulled reference for the final template before any staging", async (t) => {
	const { options, trace } = fixture(t);
	const policyName = `${context.namespace}-session-image-cache`;
	const groups = Object.fromEntries(
		ids.map((id, i) => [
			`imc-${id}`,
			[
				i === 3
					? `${publishedImages[id].repository}@${publishedImages[id].digest}`
					: options.measurements[i].job.imageReference,
			],
		]),
	);
	const active = {
		kind: "ValidatingAdmissionPolicy",
		metadata: {
			name: policyName,
			labels: { "app.kubernetes.io/name": "agent-infra" },
		},
		spec: {
			matchConstraints: {
				namespaceSelector: {
					matchLabels: { "kubernetes.io/metadata.name": context.namespace },
				},
			},
			variables: [{ name: "caches", expression: JSON.stringify(groups) }],
		},
	};
	await assert.rejects(
		runCurrentTemplatePreflight({
			...options,
			prepare: () => assert.fail("prepare must not be called"),
			start: startFixture(trace),
			caches: {
				strictRequested: true,
				readActivePolicy: (name) => {
					assert.equal(name, policyName);
					trace.push("policy");
					return JSON.stringify(active);
				},
				readCaches: () => {
					trace.push("inventory");
					return Object.entries(groups).map(([imageCacheId, images]) => ({
						metadata: {
							labels: {
								"agent-infra.agora.io/cache-owner":
									"agent-infra-release-cache-v1",
							},
						},
						status: { imageCacheId, phase: "Ready" },
						spec: { images },
					}));
				},
			},
		}),
		{ message: "TEMPLATE_PREFLIGHT_CACHE_GROUP_MISSING" },
	);
	assert.deepEqual(trace, ["policy", "inventory"]);
});

test("dual admission with default ECI preserves four templates and the planner's explicit SDK Codex", async (t) => {
	const { options, trace } = fixture(t, undefined, { dualDefaultEci: true });
	const rows = await runCurrentTemplatePreflight({
		...options,
		prepare: reversedPrepare,
		start: startFixture(trace),
	});
	assert.deepEqual(trace, ["policy", "pi", "opencode", "claude", "codex"]);
	assert.deepEqual(
		rows.map(({ result }) => JSON.parse(result.validation).schemaVersion),
		[2, 2, 2, 3],
	);
	assert.equal(rows.at(-1).prepared.target.sessionCompute, "eci");
	assert.equal(
		JSON.parse(rows.at(-1).result.bytes).computeInstanceId,
		"eci-fixture",
	);
});

for (const compute of [undefined, { agent: "eci", session: "acs" }]) {
	const label = compute ? "ACS" : "ordinary";
	test(`original ${label} plan separates capacity target fields from task network policy`, async (t) => {
		const { options, trace } = fixture(t, compute, { splitPolicy: true });
		const rows = await runCurrentTemplatePreflight({
			...options,
			renderedManifest: render("eci", compute?.session ?? "eci"),
			start: startFixture(trace),
		});
		assert.deepEqual(
			rows.map((row) => row.result.job.templateId),
			compute ? ["codex"] : ids,
		);
		assert.equal(trace.length, rows.length + 1);
	});
	for (const [field, value] of Object.entries({
		modelEgress: [{ destination: { ip: "192.0.2.2" }, port: 443 }],
		dnsEgress: [
			{ namespace: "fixture-dns", podLabels: { "k8s-app": "kube-dns" } },
		],
		allowedPodTopologyLabelValues: {
			"topology.kubernetes.io/zone": ["fixture-zone"],
		},
	})) {
		test(`changed task ${field} for ${label} stops before any staging`, async (t) => {
			const { options, trace } = fixture(t, compute, {
				splitPolicy: true,
				networkOverride: { [field]: value },
			});
			await assert.rejects(
				runCurrentTemplatePreflight({
					...options,
					renderedManifest: render("eci", compute?.session ?? "eci"),
					start: startFixture(trace),
				}),
				{ message: "PREFLIGHT_CAPACITY_POLICY_DRIFT" },
			);
			assert.deepEqual(trace, ["policy"]);
			assert.deepEqual(readdirSync(options.inputDirectory), []);
		});
	}
}

for (const mode of [
	"missing dual admission",
	"ACS target under default ECI",
	"explicit ECI outside Codex",
]) {
	test(`${mode} cannot authorize any current execution`, async (t) => {
		const { options, trace } = fixture(t, undefined, { dualDefaultEci: true });
		if (mode === "missing dual admission") options.renderedManifest = render();
		if (mode === "ACS target under default ECI")
			options.measurements[0].target.sessionCompute = "acs";
		if (mode === "explicit ECI outside Codex")
			options.measurements[1].target.sessionCompute = "eci";
		await assert.rejects(
			runCurrentTemplatePreflight({
				...options,
				start: startFixture(trace),
			}),
			{ message: "PREFLIGHT_TEMPLATE_BINDING_INVALID" },
		);
		assert.deepEqual(trace, ["policy"]);
		assert.deepEqual(readdirSync(options.inputDirectory), []);
	});
}

test("a conflicting network declaration in the selected target cannot be ignored", async (t) => {
	const { options, trace } = fixture(t);
	const row = options.measurements[1];
	row.target.policy = { ...row.target.policy, dnsEgress: [] };
	await assert.rejects(
		runCurrentTemplatePreflight({ ...options, start: startFixture(trace) }),
		{
			message: "PREFLIGHT_CAPACITY_POLICY_DRIFT",
		},
	);
	assert.deepEqual(trace, ["policy"]);
	assert.deepEqual(readdirSync(options.inputDirectory), []);
});
