import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
	eciPlacementFieldsV1,
	renderedCodexAcsPlacementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import { profileKey } from "../deploy/ack/preflight-results.ts";
import { prepareTemplatePreflight } from "../deploy/ack/prepare-template-preflight.ts";
import { unknownReleaseFailureCode } from "../deploy/ack/retained-capacity.ts";
import { retainedSdkCapacityPlan as planRetainedSdk } from "../deploy/ack/retained-sdk-capacity.ts";
import * as preflight from "../deploy/ack/template-model-preflight.mjs";
import { runProductionCurrentPreflight } from "../deploy/ack/template-preflight-current-run.ts";
import * as validation from "../deploy/ack/template-validation.mjs";
import { validateCapacityBindings } from "../deploy/ack/workload-capacity.ts";
import {
	adoptTemplateValidationV2,
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationWindowCoversV1,
} from "../packages/model-catalog/dist/index.mjs";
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
	adoptTemplateValidationV2,
	prepareTemplatePreflight,
	renderedCodexAcsPlacementV1,
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationWindowCoversV1,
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
	evidenceKind: "real-runtime-model", validUntil: validatedAt + (process.argv[2] === "expires" ? 180_000 : 3_600_000),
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

test("the caller's existing skip decision opens no run and invokes no capability", async () => {
	const skip = {
		selected: false,
		get stateRoot() {
			throw new Error("run directory consulted");
		},
	};
	assert.deepEqual(await runProductionCurrentPreflight(skip), {
		status: "skipped",
	});
});

function rendered(compute) {
	return execFileSync(
		"helm",
		[
			"template",
			context.namespace,
			"deploy/ack/chart",
			"-n",
			context.namespace,
			"--kube-version",
			"1.36.0",
			...(compute
				? [
						"--set",
						"agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true,sessionRuntimeScheduling.compute=acs",
					]
				: []),
		],
		{ cwd: checkout, encoding: "utf8" },
	);
}

function fixture(
	t,
	{ layout = "ordinary", variants = {}, dryRunCache = false } = {},
) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "current-preflight-run-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = (name) => {
		const path = join(root, name);
		put(path, "synthetic-only");
		return path;
	};
	const archiveRoot = join(root, "archive");
	const stateRoot = join(root, "state");
	mkdirSync(archiveRoot, { mode: 0o700 });
	const kubeconfig = file("kubeconfig");
	const relayKeyFile = file("relay");
	const trace = [];
	const compute =
		layout === "acs" ? { agent: "eci", session: "acs" } : undefined;
	const dual = layout === "dual" ? dualEciPlan() : undefined;
	const sessionRuntimePlacement = compute && {
		architecture: "amd64",
		compute: "acs",
	};
	const selectedPolicy = {
		...policy,
		...(compute && { sessionRuntimePlacement }),
	};
	const workerBindings = dual
		? [dual.target.binding, ...bindings.slice(1)]
		: compute
			? [{ ...bindings[0], transport: "paseo-sdk-pod" }]
			: bindings;
	const current = workerBindings.map((binding) =>
		dual && binding === dual.target.binding
			? dual.target
			: {
					binding,
					policy: selectedPolicy,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(selectedPolicy),
					...(compute && {
						releaseBinding: binding,
						sessionCompute: compute.session,
					}),
				},
	);
	const snapshot = {
		selected: true,
		environment: "prod",
		stateRoot,
		now: () => new Date("2026-12-20T00:00:00Z"),
		worktree: checkout,
		archiveRoot,
		releaseScoped: layout === "dual",
		rendered: dual?.manifest ?? rendered(compute),
		context,
		kubeconfig,
		relayKeyFile,
		policy: selectedPolicy,
		capacity: { ...policy, schemaVersion: 1 },
		lane: {},
		templatesManifest: {
			commitSha: context.sourceCommit,
			images: publishedImages,
		},
		plan: { current, workerBindings, compute, sdkCapacity: Boolean(dual) },
		readCheckedSettings: () => {
			trace.push("settings");
			return settings;
		},
		readNamespace: (name) => {
			trace.push(name);
			return {
				metadata:
					name === "kube-system"
						? { uid: context.clusterUid }
						: {
								uid: context.namespaceUid,
								labels: {
									"agent-infra.agora.io/bootstrap-id": context.installationId,
								},
							},
			};
		},
		verifySource: (sha) => {
			assert.equal(sha, context.sourceCommit);
			trace.push("source");
		},
		caches: {
			strictRequested: dryRunCache,
			readActivePolicy: () => {
				trace.push("policy");
				return "";
			},
			readCaches: () =>
				assert.fail("an absent advisory policy must not fetch inventory"),
		},
		app: {
			...app,
			prepareTemplatePreflight: async (...args) => {
				trace.push("prepare");
				const files = await prepareTemplatePreflight(...args);
				return [...files].reverse();
			},
		},
		env: {
			PATH: process.env.PATH,
			GITHUB_WORKSPACE: checkout,
			AGENT_INFRA_SOURCE_WORKTREE: checkout,
			AGENT_INFRA_PRODUCTION_PHASE: "apply",
			AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
			AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: file("proof"),
			AGENT_INFRA_RELAY_KEY_FILE: relayKeyFile,
			KUBECONFIG: kubeconfig,
		},
		pull: (_lane, id, image) => ({
			image: { ...image, repository: `fixture.invalid/mirror/${id}` },
		}),
		start: startFixture(trace, variants),
	};
	const directory = join(stateRoot, "template-preflight/prod-20261220T000000Z");
	return { input: snapshot, trace, directory, archiveRoot, stateRoot };
}

for (const layout of ["ordinary", "dual", "acs"]) {
	test(
		"protected ordinary run adopts original receipt bytes for " + layout,
		async (t) => {
			const f = fixture(t, { layout });
			if (layout === "dual")
				f.input.readRetainedSdkAuthority = () => {
					f.trace.push("SDK authority");
				};
			const result = await runProductionCurrentPreflight(f.input);
			const selected = layout === "acs" ? ["codex"] : ids;
			assert.equal(result.status, "adopted");
			assert.deepEqual(result.templates, selected);
			assert.equal(f.trace.filter((event) => event === "policy").length, 1);
			assert.deepEqual(f.trace.slice(0, 5), [
				"settings",
				"kube-system",
				"agent-infra",
				"source",
				"policy",
			]);
			assert.deepEqual(
				f.trace.filter((event) => ids.includes(event)),
				[...selected].reverse(),
			);
			assert.equal(f.trace.includes("SDK authority"), layout === "dual");
			assert.deepEqual(
				readdirSync(join(f.directory, "inputs")).sort(),
				[
					...selected.map((id) => id + ".job.json"),
					"jobs.json",
					"target.json",
					"templates-amd64.json",
				].sort(),
			);
			const archive = f.input.releaseScoped
				? join(f.archiveRoot, "release-config", context.sourceCommit)
				: f.archiveRoot;
			const profile = JSON.parse(
				readFileSync(
					join(
						f.input.releaseScoped ? archive : join(archive, "config"),
						profileKey,
					),
				),
			);
			assert.equal(profile.profiles.length, selected.length);
			assert.equal(profile.sourceSha, context.sourceCommit);
			for (const id of selected) {
				const location = join(archive, "evidence", "template-validation", id);
				const evidence = join(f.directory, "evidence");
				const expectations = JSON.parse(
					readFileSync(join(evidence, "template-validations.json")),
				);
				const row = expectations.templates.find(
					(value) => value.templateId === id,
				);
				assert.deepEqual(
					readFileSync(join(location, "candidate.json")),
					readFileSync(row.validationFile),
				);
				assert.deepEqual(
					readFileSync(join(location, "preflight.json")),
					readFileSync(row.preflightFile),
				);
				assert.equal(
					JSON.parse(
						readFileSync(
							join(
								f.input.releaseScoped ? archive : join(archive, "config"),
								"api",
								`template-validation-${id}.json`,
							),
						),
					).kind,
					"adopted-template-validation",
				);
			}
		},
	);
}

test("required cache or target failure precedes all run material and job starts", async (t) => {
	const f = fixture(t, { dryRunCache: true });
	await assert.rejects(runProductionCurrentPreflight(f.input), {
		message: "TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING",
	});
	assert.deepEqual(f.trace, [
		"settings",
		"kube-system",
		"agent-infra",
		"source",
		"policy",
	]);
	assert.throws(() => readdirSync(f.stateRoot), { code: "ENOENT" });
	f.input.readNamespace = (name) => {
		assert.equal(name, "kube-system");
		return { metadata: { uid: "foreign" } };
	};
	await assert.rejects(runProductionCurrentPreflight(f.input), {
		message: "PREFLIGHT_CLUSTER_MISMATCH",
	});
	assert.throws(() => readdirSync(f.stateRoot), { code: "ENOENT" });
});

for (const [variant, code, measured] of [
	["failed", "PREFLIGHT_CLEANUP_FAILED", ["pi", "opencode"]],
	["unknown", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH", ["pi", "opencode"]],
	["expires", "TEMPLATE_CAPACITY_RECEIPT_MISMATCH", ["pi", "opencode"]],
]) {
	test(
		"a " +
			variant +
			" protected child preserves the first failure and prevents adoption",
		async (t) => {
			const f = fixture(t, { variants: { opencode: variant } });
			await assert.rejects(runProductionCurrentPreflight(f.input), {
				message: code,
			});
			assert.deepEqual(
				f.trace.filter((event) => ids.includes(event)),
				measured,
			);
			assert.deepEqual(readdirSync(f.archiveRoot), []);
			assert.ok(
				!readdirSync(join(f.directory, "inputs")).some(
					(file) => file === "grant.pem" || file === "service-token",
				),
			);
		},
	);
}

test("a moved source stops before selected App preparation or adoption", async (t) => {
	const f = fixture(t);
	let checks = 0;
	f.input.verifySource = () => {
		if (++checks === 2) throw new Error("synthetic private source detail");
	};
	await assert.rejects(runProductionCurrentPreflight(f.input), {
		message: "PREFLIGHT_SOURCE_INVALID",
	});
	assert.ok(!f.trace.includes("prepare"));
	assert.deepEqual(readdirSync(f.archiveRoot), []);
});

// biome-ignore lint/suspicious/noUndeclaredEnvVars: The optional fixed-source comparison uses a local test command outside Turbo.
const legacyFile = process.env.AGENT_INFRA_CURRENT_RUN_LEGACY;
test("the fixed deployment entry agrees on cache gating, order, adoption and private cleanup", {
	skip: !legacyFile,
}, async (t) => {
	const source = readFileSync(legacyFile);
	assert.equal(
		createHash("sha256").update(source).digest("hex"),
		"d496fe8326d4a7155c889c879550b3448040eb8b630ee9286235c24d4853faef",
	);
	const text = source.toString("utf8");
	const begin = text.indexOf("async function preflight() {");
	const finish = text.indexOf("// Capacity profiles for the retained", begin);
	assert.ok(begin !== -1 && finish > begin);
	const callable = text.slice(begin, finish);
	for (const scenario of ["ordinary", "failed", "cache"]) {
		await t.test(scenario, async (st) => {
			const f = fixture(st, {
				variants: scenario === "failed" ? { opencode: "failed" } : {},
				dryRunCache: scenario === "cache",
			});
			const legacyTrace = [];
			const legacyWrites = [];
			const oldJobs = new Map(
				ids.map((id) => [
					id,
					{
						...settings.templates[id],
						templateId: id,
						imageDigest: publishedImages[id].digest,
					},
				]),
			);
			const reversed = [...ids].reverse();
			const old = () =>
				runInNewContext(callable + "\npreflight()", {
					preflightSettings: () => ({ settings, context }),
					capacityPlan: () => ({
						current: ids.map((templateId) => ({
							binding: {
								templateId,
								imageDigest: publishedImages[templateId].digest,
							},
						})),
						workerBindings: bindings,
						resourceConfigurationHash: "synthetic",
					}),
					templateIds: ids,
					templatesManifest: f.input.templatesManifest,
					pullFor: (_settings, id, digest) => ({
						image: { repository: `fixture.invalid/mirror/${id}`, digest },
					}),
					checkImageCaches: (images) => {
						legacyTrace.push("policy");
						assert.deepEqual(
							Array.from(images),
							ids.map(
								(id) =>
									`fixture.invalid/mirror/${id}@${publishedImages[id].digest}`,
							),
						);
						if (scenario === "cache")
							throw new Error("TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING");
					},
					createRun: () => ({
						run: "/run",
						inputs: "/run/inputs",
						evidence: "/run/evidence",
						write: (path) => path,
						grantKeyFile: "/run/inputs/grant.pem",
						serviceTokenFile: "/run/inputs/service-token",
					}),
					preflightJob: (_inputs, _run, target) => ({
						job: oldJobs.get(target.binding.templateId),
					}),
					process: { env: {}, execPath: "node" },
					join,
					jsonBytes: JSON.stringify,
					args: {},
					namespace: context.namespace,
					sourceSha: context.sourceCommit,
					kubeconfig: "/kube",
					worktree: "/app",
					drivers: Object.fromEntries(
						bindings.map((row) => [row.templateId, row.driver]),
					),
					spawnSync: (_program, args) =>
						args.includes("--experimental-strip-types")
							? { status: 0, stdout: reversed.join("\n") }
							: { status: 0, stdout: "{}" },
					stop: (error) => {
						throw new Error(error.split(":")[0]);
					},
					json: (id) => oldJobs.get(id),
					runAttempts: (_settings, _run, id) => {
						legacyTrace.push(id);
						return scenario === "failed" && id === "opencode"
							? {
									ok: false,
									code: "PREFLIGHT_CLEANUP_FAILED",
									job: oldJobs.get(id),
								}
							: {
									ok: true,
									job: oldJobs.get(id),
									outputDirectory: "/run/evidence/" + id,
								};
					},
					unknownReleaseFailureCode,
					upstream: async () => ({
						readTemplateValidationAdoptionInputs: async () =>
							ids.map((templateId) => ({
								templateId,
								candidate: {
									validatedAt: Date.now() - 1000,
									validUntil: Date.now() + 3_600_000,
								},
								candidateBytes: "x",
								preflightBytes: "y",
							})),
						adoptTemplateValidationV2: (value) => value,
						validateCapacityBindings: () => {},
					}),
					compute: undefined,
					installation: { namespaceUid: context.namespaceUid },
					mergeProfiles: () => ({ profiles: ids, added: ids }),
					measuredProfile: () => ({}),
					imageConfig: "/archive/config",
					templateEvidence: "/archive/evidence",
					mkdirSync: () => {},
					writeFileSync: (path) => legacyWrites.push(path),
					writeProfiles: () => legacyWrites.push(profileKey),
					measurementProgress: () => {},
					rmSync: (path) => legacyTrace.push(basename(path)),
				});
			if (scenario === "ordinary") {
				await old();
				assert.equal(
					(await runProductionCurrentPreflight(f.input)).status,
					"adopted",
				);
				assert.equal(
					legacyWrites.filter((path) => path.includes("template-validation-"))
						.length,
					4,
				);
				assert.ok(legacyWrites.includes(profileKey));
			} else {
				const message =
					scenario === "cache"
						? "TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING"
						: "PREFLIGHT_CLEANUP_FAILED";
				await assert.rejects(old, { message });
				await assert.rejects(runProductionCurrentPreflight(f.input), {
					message,
				});
				assert.deepEqual(legacyWrites, []);
			}
			assert.deepEqual(
				legacyTrace.filter((event) => ids.includes(event)),
				f.trace.filter((event) => ids.includes(event)),
			);
			assert.equal(legacyTrace.includes("grant.pem"), scenario !== "cache");
			if (scenario !== "cache")
				assert.ok(
					!readdirSync(join(f.directory, "inputs")).includes("grant.pem"),
				);
		});
	}
});

test("a validation that expires during adoption leaves an empty archive", async (t) => {
	const f = fixture(t, { layout: "acs" });
	f.input.app.readTemplateValidationAdoptionInputs = async (...args) => {
		const result = await app.readTemplateValidationAdoptionInputs(...args);
		const expired = Date.now() + 3_700_000;
		t.mock.method(Date, "now", () => expired);
		return result;
	};
	await assert.rejects(runProductionCurrentPreflight(f.input), {
		message: "TEMPLATE_VALIDATION_ADOPTION_EXPIRED",
	});
	assert.deepEqual(
		f.trace.filter((event) => ids.includes(event)),
		["codex"],
	);
	assert.deepEqual(readdirSync(f.archiveRoot), []);
});

test("capacity evidence conflict leaves the original record and publishes no adoption", async (t) => {
	const f = fixture(t, { layout: "acs" });
	let conflict;
	f.input.app.readTemplateValidationAdoptionInputs = async (
		expectation,
		...args
	) => {
		const inputs = await app.readTemplateValidationAdoptionInputs(
			expectation,
			...args,
		);
		if (!conflict) {
			const bytes = readFileSync(
				join(
					dirname(expectation.templates[0].preflightFile),
					"runtime-capacity.receipt.json",
				),
			);
			const capacity = join(f.archiveRoot, "evidence/capacity");
			mkdirSync(capacity, { recursive: true, mode: 0o700 });
			conflict = join(
				capacity,
				createHash("sha256").update(bytes).digest("hex") + ".json",
			);
			put(conflict, "original synthetic evidence");
		}
		return inputs;
	};
	await assert.rejects(runProductionCurrentPreflight(f.input), {
		message: "CAPACITY_EVIDENCE_CONFLICT",
	});
	assert.deepEqual(
		f.trace.filter((event) => ids.includes(event)),
		["codex"],
	);
	assert.equal(readFileSync(conflict, "utf8"), "original synthetic evidence");
	assert.throws(() => readdirSync(join(f.archiveRoot, "config")), {
		code: "ENOENT",
	});
	assert.throws(
		() => readdirSync(join(f.archiveRoot, "evidence/template-validation")),
		{ code: "ENOENT" },
	);
});

for (const failed of [true, false]) {
	test(
		"run cleanup preserves the " +
			(failed ? "first child error" : "committed adoption"),
		async (t) => {
			const f = fixture(t, {
				layout: "acs",
				variants: failed ? { codex: "failed" } : {},
			});
			const unlink = fs.unlinkSync;
			t.mock.method(fs, "unlinkSync", (path) => {
				if (path === join(f.directory, "inputs/grant.pem"))
					throw new Error("synthetic cleanup failure");
				return unlink(path);
			});
			syncBuiltinESMExports();
			t.after(() => {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			});
			if (failed) {
				await assert.rejects(
					runProductionCurrentPreflight(f.input),
					(error) => {
						assert.equal(error.message, "PREFLIGHT_CLEANUP_FAILED");
						assert.equal(error.cause.message, "PREFLIGHT_RUN_CLEANUP_FAILED");
						return true;
					},
				);
				assert.deepEqual(readdirSync(f.archiveRoot), []);
			} else {
				const result = await runProductionCurrentPreflight(f.input);
				assert.equal(result.status, "adopted");
				assert.deepEqual(result.cleanupWarnings, [
					"PREFLIGHT_RUN_CLEANUP_FAILED",
				]);
				assert.ok(
					readFileSync(
						join(f.archiveRoot, "config/api/template-validation-codex.json"),
					).length,
				);
			}
			assert.deepEqual(
				f.trace.filter((event) => ids.includes(event)),
				["codex"],
			);
			assert.ok(
				!readdirSync(join(f.directory, "inputs")).includes("service-token"),
			);
		},
	);
}

function splitCapacityInputs(input) {
	const {
		modelEgress,
		dnsEgress,
		allowedPodTopologyLabelValues,
		...capacityPolicy
	} = input.policy;
	input.policy = structuredClone(capacityPolicy);
	input.capacity = structuredClone(input.capacity);
	input.plan = structuredClone(input.plan);
	for (const target of input.plan.current) {
		delete target.policy.modelEgress;
		delete target.policy.dnsEgress;
		delete target.policy.allowedPodTopologyLabelValues;
	}
}

for (const [name, change] of [
	[
		"declared storage",
		(input) => {
			input.capacity.storageSize = "30Gi";
		},
	],
	[
		"declared CPU",
		(input) => {
			input.capacity.resources.requests.cpu = "300m";
		},
	],
	[
		"selected policy",
		(input) => {
			input.policy.storageClassName = "stale";
		},
	],
	[
		"planned target",
		(input) => {
			input.plan.current[0].policy.resources.limits.memory = "3Gi";
		},
	],
	[
		"selected compute",
		(input) => {
			input.plan.compute.session = "eci";
		},
	],
]) {
	test(`the current run rejects drift in ${name} before creating materials`, async (t) => {
		const f = fixture(t, { layout: "acs" });
		splitCapacityInputs(f.input);
		change(f.input);
		await assert.rejects(runProductionCurrentPreflight(f.input), {
			message: "PREFLIGHT_CAPACITY_POLICY_DRIFT",
		});
		assert.deepEqual(
			f.trace.filter((name) => ids.includes(name)),
			[],
		);
		assert.deepEqual(readdirSync(f.archiveRoot), []);
		assert.throws(() => readdirSync(f.stateRoot), { code: "ENOENT" });
	});
}

test("an ACS run accepts equivalent declaration quantities and separate network declarations", async (t) => {
	const f = fixture(t, { layout: "acs" });
	splitCapacityInputs(f.input);
	f.input.capacity.resources.requests.cpu = "0.1";
	f.input.capacity.resources.requests.memory = "131072Ki";
	f.input.capacity.storageSize = "20480Mi";
	assert.equal(
		(await runProductionCurrentPreflight(f.input)).status,
		"adopted",
	);
	assert.deepEqual(
		f.trace.filter((name) => ids.includes(name)),
		["codex"],
	);
	assert.ok(
		readFileSync(
			join(f.archiveRoot, "config/api/template-validation-codex.json"),
		).length,
	);
});

test("drift while the App prepares a target still prevents the first launch and adoption", async (t) => {
	const f = fixture(t, { layout: "acs" });
	splitCapacityInputs(f.input);
	const prepare = f.input.app.prepareTemplatePreflight;
	f.input.app.prepareTemplatePreflight = async (...args) => {
		const files = await prepare(...args);
		f.input.plan.current[0].policy.storageSize = "30Gi";
		return files;
	};
	await assert.rejects(runProductionCurrentPreflight(f.input), {
		message: "PREFLIGHT_CAPACITY_POLICY_DRIFT",
	});
	assert.ok(f.trace.includes("prepare"));
	assert.deepEqual(
		f.trace.filter((name) => ids.includes(name)),
		[],
	);
	assert.deepEqual(readdirSync(f.archiveRoot), []);
	assert.ok(!readdirSync(join(f.directory, "inputs")).includes("grant.pem"));
});

for (const [scenario, output, code] of [
	["an empty nonzero exit", "", unknownReleaseFailureCode],
	["a launch exception", undefined, unknownReleaseFailureCode],
	[
		"private output on a nonzero exit",
		"SYNTHETIC_PRIVATE_CANARY",
		unknownReleaseFailureCode,
	],
	[
		"a known protected exit",
		"ACK_TEMPLATE_PREFLIGHT_FAILED",
		"ACK_TEMPLATE_PREFLIGHT_FAILED",
	],
]) {
	test(`the current run retains the first error after ${scenario}`, async (t) => {
		const f = fixture(t);
		const launched = [];
		f.input.start = (program, args, options) => {
			const { job } = JSON.parse(readFileSync(args[3], "utf8"));
			launched.push(job.templateId);
			if (output === undefined) throw new Error("SYNTHETIC_PRIVATE_CANARY");
			return spawn(
				program,
				["-e", "process.stderr.write(process.argv[1]);process.exit(1)", output],
				options,
			);
		};
		await assert.rejects(runProductionCurrentPreflight(f.input), (error) => {
			assert.equal(error.message, code);
			assert.doesNotMatch(error.stack, /SYNTHETIC_PRIVATE_CANARY/u);
			return true;
		});
		assert.deepEqual(launched, ["pi"]);
		assert.deepEqual(readdirSync(f.archiveRoot), []);
		assert.ok(
			!readdirSync(join(f.directory, "inputs")).some(
				(file) => file === "grant.pem" || file === "service-token",
			),
		);
	});
}
