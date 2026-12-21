import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { eciPlacementFieldsV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { reusableLegacyCapacity } from "../deploy/ack/retained-capacity.ts";
import * as preflight from "../deploy/ack/template-model-preflight.mjs";
import { runPreparedRetainedPreflight } from "../deploy/ack/template-preflight-retained-preparation.ts";
import * as validation from "../deploy/ack/template-validation.mjs";
import { validateCapacityBindings } from "../deploy/ack/workload-capacity.ts";
import { templateValidationContextV1Schema } from "../packages/model-catalog/dist/index.mjs";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";

const worktree = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const sourceCommit = "a".repeat(40);
const context = {
	sourceCommit,
	namespace: "agent-infra",
	namespaceUid: "fixture-namespace",
	clusterUid: "fixture-cluster",
	installationId: "11111111-1111-4111-8111-111111111111",
};
const policy = {
	resourceProfileRef: "small",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "fixture-essd",
};
const network = {
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const timestamp = "2026-12-20T12:00:00.000Z";
const digest = (row) => `sha256:${row.toString(16).padStart(64, "0")}`;

function fixture(t) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "retained-preparation-")),
	);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const save = (name, value = "SYNTHETIC_NOT_FOR_OUTPUT") => {
		const file = join(root, name);
		writeFileSync(file, value, { mode: 0o600 });
		return file;
	};
	const model = {
		modelId: "fixture",
		modelOptionId: "fixture:model",
		reasoningLevel: "high",
		configurationRevision: "rev",
		runtimeConfigVersion: "v1",
	};
	const ids = ["codex", "claude", "opencode", "pi"];
	const publishedImages = Object.fromEntries(
		ids.map((id, index) => [
			id,
			{
				repository: `registry.example.test/runner-${id}`,
				digest: digest(index + 1),
			},
		]),
	);
	const settings = {
		attempts: 8,
		approvedRelayOrigin: "https://relay.example.test",
		placement: eciPlacementFieldsV1("amd64"),
		templates: Object.fromEntries(ids.map((id) => [id, model])),
	};
	const kubeconfig = save("kubeconfig");
	const relayKeyFile = save("relay");
	const trace = [];
	const starts = [];
	const receipts = [];
	const layout = { rendered: "" };
	const workerBindings = ids.map((id, index) => ({
		templateId: id,
		imageDigest: digest(index + 5),
		imageRepository: publishedImages[id].repository,
		driver: id === "opencode" ? "acp" : id,
		protocol: id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
	}));
	const options = {
		context,
		capacity: { schemaVersion: 1, ...policy, ...network },
		policy,
		templatesManifest: { commitSha: sourceCommit, images: publishedImages },
		kubeconfig,
		relayKeyFile,
		worktree,
		environment: "prod",
		stateRoot: join(root, "state"),
		readNamespace(name) {
			trace.push(name);
			return {
				kind: "Namespace",
				metadata:
					name === "kube-system"
						? { name, uid: context.clusterUid }
						: {
								name,
								uid: context.namespaceUid,
								labels: {
									"agent-infra.agora.io/bootstrap-id": context.installationId,
								},
							},
			};
		},
		verifySource(sha) {
			assert.equal(sha, sourceCommit);
			trace.push("source");
		},
		readCheckedSettings() {
			return settings;
		},
		renderedManifest: layout.rendered,
		readRenderedManifest: () => layout.rendered,
		selection: {
			targets: workerBindings.map((binding) => ({
				binding,
				policy,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			})),
			results: {
				profiles: [],
				measurements: [],
				readEvidence: () => undefined,
			},
			sameInstallation: true,
		},
		lane: {},
		workerBindings,
		pull: (_lane, _id, image) => ({ image }),
		app: {
			...preflight,
			...validation,
			validateCapacityBindings,
			workloadResourceConfigurationHashV1,
			parseTarget: (target) =>
				templateValidationContextV1Schema.safeParse(target),
		},
		caches: {
			readActivePolicy() {
				trace.push("cache");
				return "";
			},
			readCaches() {
				throw new Error("UNEXPECTED_CACHE_LIST");
			},
		},
		env: {
			AGENT_INFRA_SOURCE_WORKTREE: worktree,
			GITHUB_WORKSPACE: worktree,
			AGENT_INFRA_PRODUCTION_PHASE: "apply",
			AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
			AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: save("proof", "{}"),
			AGENT_INFRA_RELAY_KEY_FILE: relayKeyFile,
			KUBECONFIG: kubeconfig,
		},
		now: () => new Date(timestamp),
		store() {
			throw new Error("UNEXPECTED_STORE");
		},
		writeReceipt(output) {
			receipts.push(output);
		},
		start(_command, args, { env }) {
			assert.equal(args.at(-2), "--production-job");
			const { job } = JSON.parse(readFileSync(args.at(-1), "utf8"));
			for (const file of [
				job.grantPrivateKeyFile,
				job.runtimeServiceTokenFile,
			]) {
				assert.equal(statSync(file).mode & 0o777, 0o600);
			}
			const child = new EventEmitter();
			starts.push({ child, job, port: env.AGENT_INFRA_PREFLIGHT_PORT });
			return child;
		},
	};
	return { options, root, settings, trace, starts, receipts, layout };
}

test("the checked target with no work does not read caches or create private material", async (t) => {
	const f = fixture(t);
	f.options.selection.targets = [];
	const result = await runPreparedRetainedPreflight(f.options);
	assert.equal(result.ok, true);
	assert.deepEqual(result.receipts, []);
	assert.deepEqual(f.trace, ["kube-system", context.namespace, "source"]);
	assert.equal(existsSync(f.options.stateRoot), false);
	assert.equal(f.starts.length, 0);
});

function capacityBytes(job, completedAt = Date.parse(timestamp)) {
	return Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: job.sourceCommit,
			imageDigest: job.imageDigest,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			submittedAt: Math.max(0, completedAt - 100),
			completedAt,
			modelOperationCount: 1,
			observedResources: job.resources,
			storageSize: job.storageSize,
			storageClassName: job.storageClassName,
		}),
	);
}

function writeEvidence(job) {
	mkdirSync(job.outputDirectory, { mode: 0o700 });
	const save = (name, body) =>
		writeFileSync(
			join(job.outputDirectory, name),
			Buffer.isBuffer(body) ? body : JSON.stringify(body),
			{ mode: 0o600 },
		);
	const base = {
		templateId: job.templateId,
		sourceCommit: job.sourceCommit,
		imageDigest: job.imageDigest,
		configurationRevision: job.configurationRevision,
		modelId: job.modelId,
		executionId: "synthetic-execution",
		validatedAt: Date.parse(timestamp),
	};
	save(`template-validation-${job.templateId}.candidate.json`, {
		schemaVersion: 1,
		...base,
		driver: job.driver,
		status: "passed",
		evidenceKind: "real-runtime-model",
	});
	save("template-model-validation.receipt.json", {
		schemaVersion: 2,
		...base,
		scope: "isolated-template-real-model",
		terminalStatus: "completed",
		modelFactSource: "protected-driver-journal",
		modelOperationCount: 1,
		validationTarget: job.validationContext,
	});
	save("runtime-capacity.receipt.json", capacityBytes(job));
	const owner = "22222222-2222-4222-8222-222222222222";
	save("owned-resource-identities.json", {
		schemaVersion: 1,
		kind: "ack-template-owned-resources",
		templateId: job.templateId,
		sourceCommit: job.sourceCommit,
		imageDigest: job.imageDigest,
		namespace: job.namespace,
		owner,
		resources: [
			"Pod",
			"Secret",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"ServiceAccount",
		].map((kind) => ({
			kind,
			uid: `fixture-${kind}`,
			name: `ack-preflight-${job.templateId}-22222222`,
			state: "deleted",
		})),
	});
}

function whenStarts(f, count) {
	const matches = () => f.starts.length === count;
	if (matches()) return Promise.resolve();
	return new Promise((resolve) => {
		const original = f.options.start;
		f.options.start = (...args) => {
			const child = original(...args);
			if (matches()) resolve();
			return child;
		};
	});
}

function checkReclaimed(starts) {
	for (const { job } of starts) {
		assert.equal(existsSync(job.grantPrivateKeyFile), false);
		assert.equal(existsSync(job.runtimeServiceTokenFile), false);
	}
}

test("a complete retained batch uses the actual scheduler and stores exact evidence before private input cleanup", async (t) => {
	const f = fixture(t);
	const groups = f.options.workerBindings.map(
		({ imageRepository, imageDigest }, index) => [
			`imc-fixture${index}`,
			[`${imageRepository}@${imageDigest}`],
		],
	);
	const activePolicy = {
		kind: "ValidatingAdmissionPolicy",
		metadata: {
			name: "agent-infra-session-image-cache",
			labels: { "app.kubernetes.io/name": "agent-infra" },
		},
		spec: {
			matchConstraints: {
				namespaceSelector: {
					matchLabels: { "kubernetes.io/metadata.name": context.namespace },
				},
			},
			variables: [
				{
					name: "caches",
					expression: JSON.stringify(Object.fromEntries(groups)),
				},
			],
		},
	};
	let reads = 0;
	f.options.caches = {
		strictRequested: true,
		readActivePolicy(name) {
			assert.equal(name, activePolicy.metadata.name);
			return JSON.stringify(activePolicy);
		},
		readCaches() {
			reads += 1;
			return groups.map(([imageCacheId, images]) => ({
				metadata: {
					labels: {
						"agent-infra.agora.io/cache-owner": context.namespace,
						"app.kubernetes.io/name": "agent-infra",
					},
				},
				status: { imageCacheId, phase: "Ready" },
				spec: { images },
			}));
		},
	};
	const staged = [];
	const initialStart = f.options.start;
	f.options.start = (...args) => {
		const child = initialStart(...args);
		const { job } = f.starts.at(-1);
		setImmediate(() => {
			writeEvidence(job);
			child.emit("close", 0);
		});
		return child;
	};
	f.options.store = (measurement, result, run) => {
		assert.equal(existsSync(run.grantPrivateKeyFile), true);
		assert.equal(existsSync(run.runtimeServiceTokenFile), true);
		assert.equal(run.evidenceDirectory, dirname(result.outputDirectory));
		assert.deepEqual(
			result.bytes,
			readFileSync(
				join(result.outputDirectory, "runtime-capacity.receipt.json"),
			),
		);
		staged.push(measurement.target.binding.templateId);
		return true;
	};
	f.options.writeReceipt = (output, run) => {
		assert.equal(existsSync(run.grantPrivateKeyFile), true);
		f.receipts.push(output);
	};
	const result = await runPreparedRetainedPreflight(f.options);
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.deepEqual(staged.toSorted(), ["claude", "codex", "opencode", "pi"]);
	assert.deepEqual(
		f.starts.map(({ port }) => port),
		["35000", "35008", "35016", "35024"],
	);
	assert.equal(f.receipts.length, 1);
	assert.equal(f.receipts[0].receipt.measured, 4);
	assert.equal(reads, 1);
	assert.deepEqual(result.writtenReceipts, [""]);
	checkReclaimed(f.starts);
});

test("the originally planned jobs must all admit before cache reads or launches", async (t) => {
	for (const [name, change, code] of [
		[
			"bad binding",
			(f) => {
				f.options.selection.targets[3].binding = {
					...f.options.workerBindings[3],
					driver: "wrong",
				};
			},
			"PREFLIGHT_TEMPLATE_BINDING_INVALID",
		],
		[
			"historical non-Codex SDK",
			(f) => {
				f.options.workerBindings[3].transport = "paseo-sdk-pod";
			},
			"RETAINED_SDK_TRANSPORT_UNSUPPORTED",
		],
		[
			"wrong capacity hash",
			(f) => {
				f.options.selection.targets[3].resourceConfigurationHash = "f".repeat(
					64,
				);
			},
			"PREFLIGHT_CAPACITY_POLICY_DRIFT",
		],
		[
			"duplicate group identity",
			(f) => {
				f.options.selection.targets.push(f.options.selection.targets[0]);
			},
			"RETAINED_CAPACITY_BATCH_INVALID",
		],
		[
			"zero attempts",
			(f) => {
				f.settings.attempts = 0;
			},
			"RETAINED_CAPACITY_ATTEMPTS_INVALID",
		],
		[
			"too many attempts",
			(f) => {
				f.settings.attempts = 9;
			},
			"RETAINED_CAPACITY_ATTEMPTS_INVALID",
		],
		[
			"too much concurrency",
			(f) => {
				f.settings.retainedConcurrency = 5;
			},
			"RETAINED_CAPACITY_CONCURRENCY_INVALID",
		],
		[
			"concurrent port drain",
			(f) => {
				f.options.selection.targets = Array.from(
					{ length: 126 },
					() => f.options.selection.targets[0],
				);
			},
			"RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED",
		],
	]) {
		await t.test(name, async (sub) => {
			const f = fixture(sub);
			change(f);
			await assert.rejects(runPreparedRetainedPreflight(f.options), {
				message: code,
			});
			assert.equal(f.trace.includes("cache"), false);
			assert.equal(f.starts.length, 0);
			assert.equal(existsSync(f.options.stateRoot), false);
		});
	}
});

test("cache, pinned file, target, source and render drift stop before allocating a run", async (t) => {
	for (const [name, change, code] of [
		[
			"required cache missing",
			(f) => {
				f.options.caches.strictRequested = true;
			},
			"TEMPLATE_PREFLIGHT_CACHE_POLICY_MISSING",
		],
		[
			"kubeconfig",
			(f) => {
				f.options.caches.readActivePolicy = () => {
					writeFileSync(f.options.kubeconfig, "replacement");
					return "";
				};
			},
			"PREFLIGHT_KUBECONFIG_INVALID",
		],
		[
			"target",
			(f) => {
				const read = f.options.readNamespace;
				f.options.readNamespace = (name) =>
					f.trace.includes("cache")
						? { metadata: { name, uid: "wrong-target" } }
						: read(name);
			},
			"PREFLIGHT_CLUSTER_MISMATCH",
		],
		[
			"source",
			(f) => {
				f.options.verifySource = () => {
					if (f.trace.includes("cache"))
						throw new Error("SYNTHETIC_NOT_FOR_OUTPUT");
				};
			},
			"PREFLIGHT_SOURCE_INVALID",
		],
		[
			"render",
			(f) => {
				f.options.caches.readActivePolicy = () => {
					f.layout.rendered = "replacement";
					return "";
				};
			},
			"PREFLIGHT_RETAINED_LAYOUT_DRIFT",
		],
	]) {
		await t.test(name, async (sub) => {
			const f = fixture(sub);
			change(f);
			await assert.rejects(runPreparedRetainedPreflight(f.options), {
				message: code,
			});
			assert.equal(f.starts.length, 0);
			assert.equal(existsSync(f.options.stateRoot), false);
		});
	}
});

test("scheduler stops on failure or noticed drift and leaves admitted tasks alive until they settle", async (t) => {
	for (const mode of ["command", "layout", "proof", "source"]) {
		await t.test(mode, async (sub) => {
			const f = fixture(sub);
			const two = whenStarts(f, 2);
			let sourceChanged = false;
			f.options.verifySource = () => {
				if (sourceChanged) throw new Error("SYNTHETIC_NOT_FOR_OUTPUT");
			};
			const running = runPreparedRetainedPreflight(f.options);
			await Promise.race([
				two,
				running.then((value) => assert.fail(JSON.stringify(value))),
			]);
			const [first, second] = f.starts;
			if (mode === "layout") f.layout.rendered = "different-render";
			if (mode === "source") sourceChanged = true;
			if (mode === "proof")
				writeFileSync(
					f.options.env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE,
					"changed protected proof",
				);
			if (mode !== "command") writeEvidence(first.job);
			first.child.emit("close", mode === "command" ? 1 : 0);
			await new Promise((resolve) => setTimeout(resolve, 30));
			assert.equal(f.starts.length, 2);
			assert.equal(existsSync(second.job.grantPrivateKeyFile), true);
			second.child.emit("close", 1);
			const result = await running;
			assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
			assert.equal(f.starts.length, 2);
			assert.equal(
				result.receipts[0].receipt.entries.filter(
					(entry) => entry.attempts === 0,
				).length,
				2,
			);
			checkReclaimed(f.starts);
		});
	}
});

test("legacy reuse follows the selected App in both directions with exact original evidence", async (t) => {
	for (const [name, defaultAccepts, appAccepts] of [
		["selected App accepts an older receipt", false, true],
		["selected App rejects a default-compatible receipt", true, false],
		["another installation does not reuse ordinary capacity", true, true],
		["selected force reruns legacy capacity only", true, true],
	]) {
		await t.test(name, async (sub) => {
			const f = fixture(sub);
			const target = f.options.selection.targets[1];
			f.options.selection.targets = [target];
			const prior = capacityBytes(
				{ ...policy, imageDigest: target.binding.imageDigest, sourceCommit },
				Date.parse(timestamp) - 1,
			);
			const bytes = defaultAccepts
				? prior
				: Buffer.from(
						JSON.stringify({
							...JSON.parse(prior),
							observedResources: undefined,
							oldObservedResources: policy.resources,
						}),
					);
			const profile = {
				schemaVersion: 1,
				imageDigest: target.binding.imageDigest,
				resourceProfileRef: policy.resourceProfileRef,
				resourceConfigurationHash: target.resourceConfigurationHash,
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: createHash("sha256")
					.update(bytes)
					.digest("hex"),
			};
			const results = {
				profiles: [profile],
				measurements: [],
				readEvidence: () => bytes,
			};
			f.options.selection.results = results;
			assert.equal(
				reusableLegacyCapacity(target, sourceCommit, results),
				defaultAccepts,
			);
			f.options.app.validateCapacityBindings = (...args) => {
				if (args[4].get(profile.imageDigest)?.equals(bytes)) {
					assert.equal(
						appAccepts,
						true,
						"selected App rejects the prior receipt",
					);
					return;
				}
				return validateCapacityBindings(...args);
			};
			if (name.startsWith("another"))
				f.options.selection.sameInstallation = false;
			if (name.startsWith("selected force"))
				f.options.selection.forceLegacy = true;
			const needsMeasurement =
				!appAccepts ||
				!f.options.selection.sameInstallation ||
				f.options.selection.forceLegacy === true;
			const start = f.options.start;
			f.options.start = (...args) => {
				const child = start(...args);
				const { job } = f.starts.at(-1);
				setImmediate(() => {
					writeEvidence(job);
					child.emit("close", 0);
				});
				return child;
			};
			f.options.store = (measurement, result) => {
				assert.equal(
					measurement.target.binding.imageDigest,
					profile.imageDigest,
				);
				assert.notEqual(
					result.profile.conformanceEvidenceHash,
					profile.conformanceEvidenceHash,
				);
				return true;
			};
			const result = await runPreparedRetainedPreflight(f.options);
			assert.equal(result.ok, true, JSON.stringify(result));
			assert.equal(f.starts.length, needsMeasurement ? 1 : 0);
			assert.equal(existsSync(f.options.stateRoot), needsMeasurement);
			checkReclaimed(f.starts);
		});
	}
});

function historicalSdk(f) {
	const binding = {
		...f.options.workerBindings[0],
		transport: "paseo-sdk-pod",
	};
	const releaseBinding = {
		...binding,
		imageDigest: f.options.templatesManifest.images.codex.digest,
	};
	f.options.workerBindings = [
		...f.options.workerBindings.slice(1),
		binding,
		releaseBinding,
	];
	f.options.selection.targets = ["eci", "acs"].map((session) => {
		const placed = {
			...policy,
			...(session === "acs" && {
				sessionRuntimePlacement: { architecture: "amd64", compute: session },
			}),
		};
		return {
			binding,
			releaseBinding,
			sourceSha: sourceCommit,
			sessionCompute: session,
			compute: { agent: "eci", session },
			policy: placed,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(placed),
		};
	});
	return { binding, releaseBinding };
}

test("protected SDK tasks keep the ledger boundary and two compute targets share the original digest safely", async (t) => {
	for (const mode of [
		"no ledger",
		"outside plan",
		"invalid history source",
		"planned",
	]) {
		await t.test(mode, async (sub) => {
			const f = fixture(sub);
			const { binding } = historicalSdk(f);
			f.options.selection.forceLegacy = true;
			const included = [];
			if (mode !== "no ledger") {
				f.options.selection.ledger = {
					protectedApply: true,
					includes(target) {
						included.push(target.sessionCompute);
						return mode !== "outside plan";
					},
					completed() {
						assert.fail("no existing SDK evidence can already be completed");
					},
				};
			}
			if (mode === "invalid history source")
				f.options.selection.targets[1].sourceSha = "b".repeat(40);
			if (mode !== "planned") {
				const message =
					mode === "invalid history source"
						? "RETAINED_CAPACITY_BATCH_INVALID"
						: "PREFLIGHT_PROTECTED_PLAN_DRIFT";
				await assert.rejects(runPreparedRetainedPreflight(f.options), {
					message,
				});
				assert.equal(f.starts.length, 0);
				return;
			}
			const pending = whenStarts(f, 2);
			const run = runPreparedRetainedPreflight(f.options);
			await Promise.race([
				pending,
				run.then((value) => assert.fail(JSON.stringify(value))),
			]);
			assert.deepEqual(included, ["eci", "acs"]);
			assert.deepEqual(
				f.starts.map(({ job }) => job.imageDigest),
				[binding.imageDigest, binding.imageDigest],
			);
			assert.deepEqual(
				f.starts.map(
					({ job }) => job.sessionRuntimePlacement?.compute ?? "eci",
				),
				["eci", "acs"],
			);
			assert.notEqual(
				f.starts[0].job.outputDirectory,
				f.starts[1].job.outputDirectory,
			);
			for (const { child } of f.starts) child.emit("close", 1);
			const results = await run;
			assert.equal(results.code, "RETAINED_CAPACITY_INCOMPLETE");
			assert.equal(results.receipts.length, 2);
			assert.notEqual(results.receipts[0].suffix, results.receipts[1].suffix);
			checkReclaimed(f.starts);
		});
	}
});

test("the whole group uses the independently selected network policy before its first invocation", async (t) => {
	const f = fixture(t);
	f.options.selection.targets[3].policy = {
		...policy,
		modelEgress: [{ destination: { ip: "192.0.2.2" }, port: 443 }],
	};
	await assert.rejects(runPreparedRetainedPreflight(f.options), {
		message: "RETAINED_CAPACITY_BATCH_INVALID",
	});
	assert.equal(f.starts.length, 0);
	assert.deepEqual(
		readdirSync(
			join(
				f.options.stateRoot,
				"template-preflight",
				"prod-20261220T120000Z-retained",
				"inputs",
			),
		),
		[],
	);
	assert.deepEqual(f.receipts, []);
});

test("an App without an explicit local port contract retains serial scheduling", async (t) => {
	const f = fixture(t);
	f.options.app.preflightLocalPort = undefined;
	f.settings.retainedConcurrency = 4;
	const pending = whenStarts(f, 1);
	const run = runPreparedRetainedPreflight(f.options);
	await Promise.race([
		pending,
		run.then((value) => assert.fail(JSON.stringify(value))),
	]);
	assert.equal(f.starts.length, 1);
	assert.equal(f.starts[0].port, undefined);
	f.starts[0].child.emit("close", 1);
	const result = await run;
	assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
	assert.equal(f.starts.length, 1);
	checkReclaimed(f.starts);
});

test("already adopted SDK evidence is reused even when ordinary force is set", async (t) => {
	const f = fixture(t);
	historicalSdk(f);
	const targets = f.options.selection.targets;
	const evidence = new Map();
	const profiles = targets.map((target) => {
		const { sessionRuntimePlacement, resources } = target.policy;
		const bytes = Buffer.from(
			JSON.stringify({
				...JSON.parse(
					capacityBytes(
						{
							...target.policy,
							sourceCommit,
							imageDigest: target.binding.imageDigest,
						},
						10,
					),
				),
				transport: "paseo-sdk-pod",
				resourceConfigurationHash: target.resourceConfigurationHash,
				sessionRuntimePlacement,
				computeInstanceId: `${target.sessionCompute}-sample`,
				observedContainerResources: [
					{
						name: "runtime",
						resources: piContainerResources(resources, "host"),
					},
					{
						name: "pi-paseo",
						resources: piContainerResources(resources, "pi"),
					},
				],
			}),
		);
		const conformanceEvidenceHash = createHash("sha256")
			.update(bytes)
			.digest("hex");
		evidence.set(conformanceEvidenceHash, bytes);
		return {
			schemaVersion: 1,
			imageDigest: target.binding.imageDigest,
			maximumConcurrentExecutions: 1,
			resourceProfileRef: target.policy.resourceProfileRef,
			resourceConfigurationHash: target.resourceConfigurationHash,
			conformanceEvidenceHash,
		};
	});
	const completed = [];
	f.options.selection.results = {
		profiles,
		measurements: [],
		readEvidence: (hash) => evidence.get(hash),
	};
	f.options.selection.ledger = {
		protectedApply: true,
		includes: () => true,
		completed(target, results) {
			assert.equal(results.profiles.length, 2);
			completed.push(target.sessionCompute);
			return true;
		},
	};
	f.options.selection.forceLegacy = true;
	const result = await runPreparedRetainedPreflight(f.options);
	assert.equal(result.ok, true);
	assert.deepEqual(completed, ["eci", "acs"]);
	assert.deepEqual(f.starts, []);
	assert.equal(existsSync(f.options.stateRoot), false);
});

test("replacement of the private evidence directory blocks storage and receipt writes", async (t) => {
	const f = fixture(t);
	f.settings.retainedConcurrency = 1;
	const pending = whenStarts(f, 1);
	const run = runPreparedRetainedPreflight(f.options);
	await Promise.race([
		pending,
		run.then((value) => assert.fail(JSON.stringify(value))),
	]);
	const { child, job } = f.starts[0];
	const root = dirname(job.outputDirectory);
	renameSync(root, `${root}-replaced`);
	mkdirSync(root, { mode: 0o700 });
	writeEvidence(job);
	child.emit("close", 0);
	const result = await run;
	assert.equal(result.code, "RETAINED_CAPACITY_RECEIPT_WRITE_FAILED");
	assert.equal(f.starts.length, 1);
	assert.deepEqual(f.receipts, []);
	assert.deepEqual(result.writtenReceipts, []);
	checkReclaimed(f.starts);
});

test("the final prepared batch and each admission after storage recheck source and installation", async (t) => {
	for (const stage of ["prepare", "save"]) {
		for (const boundary of ["source", "installation"]) {
			await t.test(`${stage} ${boundary}`, async (sub) => {
				const f = fixture(sub);
				f.settings.retainedConcurrency = 1;
				let drifted = false;
				let pulls = 0;
				const stored = [];
				const expected =
					boundary === "source"
						? "PREFLIGHT_SOURCE_INVALID"
						: "PREFLIGHT_NAMESPACE_MISMATCH";
				const { pull, start, readNamespace, verifySource } = f.options;
				f.options.verifySource = async (source) => {
					await verifySource(source);
					if (drifted && boundary === "source")
						throw new Error("SYNTHETIC_SOURCE_NOT_FOR_OUTPUT");
				};
				f.options.readNamespace = async (name) => {
					const namespace = await readNamespace(name);
					if (
						drifted &&
						boundary === "installation" &&
						name === context.namespace
					) {
						namespace.metadata.uid = "changed-uid";
					}
					return namespace;
				};
				f.options.pull = (...args) => {
					const image = pull(...args);
					if (
						++pulls === f.options.workerBindings.length * 2 &&
						stage === "prepare"
					)
						drifted = true;
					return image;
				};
				f.options.store = async (measurement) => {
					stored.push(measurement.target.binding.templateId);
					await new Promise((resolve) => setImmediate(resolve));
					if (stage === "save") drifted = true;
					return true;
				};
				f.options.start = (...args) => {
					const child = start(...args);
					const { job } = f.starts.at(-1);
					setImmediate(() => {
						writeEvidence(job);
						child.emit("close", 0);
					});
					return child;
				};

				const result = await runPreparedRetainedPreflight(f.options);
				assert.equal(drifted, true);
				assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
				const launched = stage === "save" ? 1 : 0;
				assert.equal(f.starts.length, launched);
				assert.deepEqual(stored, launched ? ["codex"] : []);
				const entries = result.receipts[0].receipt.entries;
				assert.equal(
					entries.filter((entry) => entry.status === "measured").length,
					launched,
				);
				assert.deepEqual(
					entries.slice(launched).map((entry) => [entry.attempts, entry.code]),
					[
						[0, expected],
						...Array.from({ length: 3 - launched }, () => [
							0,
							"RETAINED_CAPACITY_NOT_RUN",
						]),
					],
				);
				const inputs = join(
					f.options.stateRoot,
					"template-preflight",
					"prod-20261220T120000Z-retained",
					"inputs",
				);
				assert.deepEqual(readdirSync(inputs), []);
				checkReclaimed(f.starts);
			});
		}
	}
});
