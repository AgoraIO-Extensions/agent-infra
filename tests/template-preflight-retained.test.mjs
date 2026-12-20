import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runRetainedPreflight } from "../deploy/ack/template-preflight-retained.ts";

const worktree = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const sha = "a".repeat(40);
const firstHash = "b".repeat(64);
const secondHash = "c".repeat(64);
const resourceProfileRef = "small";
const context = {
	sourceCommit: sha,
	namespace: "agent-infra",
	namespaceUid: "fixture-namespace",
	clusterUid: "fixture-cluster",
	installationId: "11111111-1111-4111-8111-111111111111",
};
const timestamp = "2026-12-20T12:00:00.000Z";
const digest = (digit) => `sha256:${digit.toString(16).padStart(64, "0")}`;
const sdk = "paseo-sdk-pod";
const networkPolicy = {
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [{ namespace: "fixture-dns", podLabels: { "k8s-app": "dns" } }],
	allowedPodTopologyLabelValues: {
		"topology.kubernetes.io/zone": ["fixture-zone"],
	},
};

function fixturePolicy({
	resourceProfileRef,
	fixtureHash,
	storageClassName,
	sessionRuntimePlacement,
	modelEgress,
	dnsEgress,
	allowedPodTopologyLabelValues,
}) {
	return {
		resourceProfileRef,
		fixtureHash,
		storageClassName,
		sessionRuntimePlacement,
		modelEgress,
		dnsEgress,
		allowedPodTopologyLabelValues,
	};
}

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "retained-batch-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const evidenceDirectory = join(root, "evidence");
	mkdirSync(evidenceDirectory, { mode: 0o700 });
	const env = {
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: join(root, "protection"),
		GITHUB_WORKSPACE: worktree,
		AGENT_INFRA_SOURCE_WORKTREE: worktree,
		KUBECONFIG: join(root, "kube"),
		AGENT_INFRA_RELAY_KEY_FILE: join(root, "relay"),
	};
	const traces = [];
	const receipts = [];
	const options = {
		context,
		resourceProfileRef,
		networkPolicy: structuredClone(networkPolicy),
		evidenceDirectory,
		env,
		now: () => new Date(timestamp),
		app: {
			validateTemplatePreflightJob: (job) => job,
			templatePreflightJobCapacityPolicy: fixturePolicy,
			projectTemplatePreflightWorkerPolicy: fixturePolicy,
			prepareDeployedTemplatePreflightJob: ({
				job,
				workerBindings,
				trustedPolicy,
			}) => ({
				job: {
					...job,
					transport: workerBindings.find(
						({ imageDigest }) => imageDigest === job.imageDigest,
					).transport,
				},
				resourceConfigurationHash: trustedPolicy.fixtureHash,
			}),
			workloadResourceConfigurationHashV1: (job) => job.fixtureHash,
			parseTarget: (target) => ({ success: true, data: target }),
			assertTemplateCapacityExecution: () => {},
			assertTemplateCapacityReceipt: () => {},
			validateCapacityBindings: () => {},
		},
		store: async ({ job }, result) => {
			traces.push(
				`store:${job.templateId}:${result.profile.resourceConfigurationHash}`,
			);
			assert.deepEqual(
				result.bytes,
				readFileSync(
					join(job.outputDirectory, "runtime-capacity.receipt.json"),
				),
			);
			return true;
		},
		writeReceipt: async (receipt) => {
			receipts.push(receipt);
		},
	};
	function measurement(
		templateId,
		id,
		hash = firstHash,
		name = `${templateId}-${id}-${hash[0]}`,
	) {
		const driver = templateId === "opencode" ? "acp" : templateId;
		const protocol =
			templateId === "codex" ? "openai-responses-v1" : "anthropic-messages-v1";
		const binding = { templateId, imageDigest: digest(id), driver, protocol };
		return {
			mode: "retained",
			target: {
				binding,
				policy: { resourceProfileRef, fixtureHash: hash },
				resourceConfigurationHash: hash,
			},
			job: {
				...binding,
				...structuredClone(networkPolicy),
				schemaVersion: 1,
				scope: "isolated-template-real-model",
				worktree,
				kubeconfig: env.KUBECONFIG,
				relayKeyFile: env.AGENT_INFRA_RELAY_KEY_FILE,
				grantPrivateKeyFile: join(root, "grant"),
				runtimeServiceTokenFile: join(root, "runtime"),
				namespace: context.namespace,
				sourceCommit: sha,
				validationContext: context,
				resourceProfileRef,
				fixtureHash: hash,
				modelId: "fixture-model",
				configurationRevision: "fixture-config",
				outputDirectory: join(evidenceDirectory, name),
				operatorApprovalRef: "fixture-approval",
			},
		};
	}
	return { options, measurement, traces, receipts };
}

function historicalSdk(measurement, session = "acs") {
	const retained = measurement("codex", 45, secondHash);
	const { target, job } = retained;
	const binding = { ...target.binding, transport: sdk };
	const releaseBinding = { ...binding, imageDigest: digest(46) };
	const compute = { agent: "eci", session };
	Object.assign(target, {
		binding,
		releaseBinding,
		compute,
		sessionCompute: session,
		sourceSha: sha,
	});
	if (session === "acs") {
		target.policy.sessionRuntimePlacement = {
			architecture: "amd64",
			compute: "acs",
		};
		job.sessionRuntimePlacement = target.policy.sessionRuntimePlacement;
	}
	retained.candidate = {
		job: { ...job },
		compute: { ...compute },
		releaseBinding: { ...releaseBinding },
		workerBindings: [{ ...binding }, { ...releaseBinding }],
		trustedPolicy: structuredClone({ ...target.policy, ...networkPolicy }),
	};
	retained.job.transport = sdk;
	return retained;
}

function evidence(job) {
	mkdirSync(job.outputDirectory, { mode: 0o700 });
	const save = (name, value) =>
		writeFileSync(join(job.outputDirectory, name), JSON.stringify(value), {
			mode: 0o600,
		});
	const time = Date.parse(timestamp);
	const base = {
		templateId: job.templateId,
		imageDigest: job.imageDigest,
		sourceCommit: job.sourceCommit,
		modelId: job.modelId,
		configurationRevision: job.configurationRevision,
		executionId: "fixture-execution",
		validatedAt: time,
	};
	save(`template-validation-${job.templateId}.candidate.json`, {
		...base,
		driver: job.driver,
		status: "passed",
		evidenceKind: "real-runtime-model",
	});
	save("template-model-validation.receipt.json", {
		...base,
		schemaVersion: job.transport ? 3 : 2,
		scope: "isolated-template-real-model",
		modelOperationCount: 1,
		terminalStatus: "completed",
		modelFactSource: "protected-driver-journal",
		validationTarget: context,
		...(job.transport && {
			transport: job.transport,
			transportEvidence: "original-codex-driver-session",
		}),
	});
	save("runtime-capacity.receipt.json", {
		scope: "ack-runtime-capacity",
		sourceCommit: sha,
		imageDigest: job.imageDigest,
		modelOperationCount: 1,
		submittedAt: time - 100,
		completedAt: time,
		...(job.transport && { transport: job.transport }),
	});
	const owner = "22222222-2222-4222-8222-222222222222";
	save("owned-resource-identities.json", {
		...base,
		schemaVersion: 1,
		kind: "ack-template-owned-resources",
		namespace: context.namespace,
		owner,
		resources: [
			"Pod",
			"Secret",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"ServiceAccount",
		].map((kind) => ({
			kind,
			name: `ack-preflight-${job.templateId}-${owner.slice(0, 8)}`,
			uid: `fixture-${kind}`,
			state: "deleted",
		})),
	});
}

function substitute(traces, onStart = () => {}) {
	return (_program, args, options) => {
		assert.equal(args[2], "--production-job");
		const { job, workerBindings } = JSON.parse(readFileSync(args[3], "utf8"));
		if (workerBindings) {
			job.transport = workerBindings.find(
				({ imageDigest }) => imageDigest === job.imageDigest,
			).transport;
		}
		traces.push(
			`start:${job.templateId}:${options.env.AGENT_INFRA_PREFLIGHT_PORT ?? "legacy"}`,
		);
		const child = new EventEmitter();
		const status = onStart(job, options);
		setImmediate(async () => {
			const completion = await status;
			if (completion === false) {
				child.emit("close", 1);
			} else {
				if (completion !== "no-receipt") evidence(job);
				child.emit("close", 0);
			}
		});
		return child;
	};
}

test("an empty selection does not open evidence or invoke any work", async () => {
	const result = await runRetainedPreflight({
		measurements: [],
		evidenceDirectory: "/absent",
		start: () => assert.fail("unexpected launch"),
		store: () => assert.fail("unexpected store"),
		writeReceipt: () => assert.fail("unexpected receipt"),
	});
	assert.deepEqual(result, {
		ok: true,
		code: null,
		receipts: [],
		writtenReceipts: [],
	});
});

test("uses the legacy serial admission and groups a shared digest across resource hashes", async (t) => {
	const { options, measurement, traces, receipts } = fixture(t);
	const result = await runRetainedPreflight({
		...options,
		measurements: [measurement("claude", 3), measurement("pi", 3, secondHash)],
		requestedConcurrency: 3,
		start: substitute(traces),
	});
	assert.equal(result.ok, true);
	assert.deepEqual(traces, [
		"start:claude:legacy",
		`store:claude:${firstHash}`,
		"start:pi:legacy",
		`store:pi:${secondHash}`,
	]);
	assert.deepEqual(
		receipts.map(({ suffix }) => suffix),
		[`-${firstHash}`, `-${secondHash}`],
	);
	for (const { suffix, runFileName, receipt, bytes } of receipts) {
		assert.equal(runFileName, `retained-capacity${suffix}.json`);
		assert.deepEqual(
			bytes,
			Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`),
		);
		assert.equal(receipt.startedAt, timestamp);
		assert.equal(receipt.finishedAt, timestamp);
		assert.equal(receipt.entries[0].attempts, 1);
	}
});

test("stops admission on an actual protected failure and waits for an admitted success", async (t) => {
	const { options, measurement, traces, receipts } = fixture(t);
	const allowSuccess = Promise.withResolvers();
	const failing = Promise.withResolvers();
	const batch = runRetainedPreflight({
		...options,
		measurements: [
			measurement("claude", 3),
			measurement("pi", 4),
			measurement("codex", 5),
		],
		preflightLocalPort: () => 35000,
		requestedConcurrency: 2,
		start: substitute(traces, (job, { stdio }) => {
			if (job.templateId === "pi") return allowSuccess.promise;
			writeSync(
				stdio[1],
				"SYNTHETIC-PRIVATE-DETAIL\nPREFLIGHT_CLEANUP_FAILED\n",
			);
			failing.resolve();
			return false;
		}),
	});
	await failing.promise;
	await new Promise((done) => setImmediate(() => setImmediate(done)));
	assert.deepEqual(receipts, []);
	allowSuccess.resolve(true);
	const result = await batch;
	assert.equal(result.ok, false);
	assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
	assert.deepEqual(traces, [
		"start:claude:35000",
		"start:pi:35008",
		`store:pi:${firstHash}`,
	]);
	assert.deepEqual(
		receipts[0].receipt.entries.map(({ attempts, code, status }) => [
			attempts,
			code,
			status,
		]),
		[
			[1, "PREFLIGHT_CLEANUP_FAILED", "failed"],
			[1, undefined, "measured"],
			[0, "RETAINED_CAPACITY_NOT_RUN", "failed"],
		],
	);
	assert(!receipts[0].bytes.includes("SYNTHETIC-PRIVATE-DETAIL"));
});

test("invalid batches stop before any protected invocation, archive save or receipt", async (t) => {
	for (const variant of [
		"ordinary",
		"source",
		"installation",
		"template",
		"duplicate",
		"same-group",
		"same-output",
		"reserved-log",
		"outside",
		"existing",
		"invalid-concurrency",
		"port-range",
	]) {
		await t.test(variant, async (t) => {
			const { options, measurement, traces, receipts } = fixture(t);
			const first = measurement("claude", 30);
			const next = measurement("pi", 31);
			let batch = [first, next];
			let requestedConcurrency = 2;
			let expected = "RETAINED_CAPACITY_BATCH_INVALID";
			switch (variant) {
				case "ordinary":
					next.mode = "current";
					break;
				case "source":
					next.job.sourceCommit = "d".repeat(40);
					break;
				case "installation":
					next.job.validationContext = {
						...context,
						namespaceUid: "synthetic-other",
					};
					break;
				case "template":
					next.job.templateId = "codex";
					break;
				case "duplicate":
					batch = [first, measurement("claude", 30, firstHash, "duplicate")];
					break;
				case "same-group":
					batch = [first, measurement("pi", 30)];
					break;
				case "same-output":
					next.job.outputDirectory = first.job.outputDirectory;
					expected = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
					break;
				case "reserved-log":
					next.job.outputDirectory = `${first.job.outputDirectory}.log`;
					expected = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
					break;
				case "outside":
					next.job.outputDirectory = join(
						options.evidenceDirectory,
						"..",
						"outside",
					);
					expected = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
					break;
				case "existing":
					writeFileSync(`${next.job.outputDirectory}.log`, "prior evidence", {
						mode: 0o600,
					});
					expected = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
					break;
				case "invalid-concurrency":
					requestedConcurrency = 5;
					expected = "RETAINED_CAPACITY_CONCURRENCY_INVALID";
					break;
				case "port-range":
					batch = Array.from({ length: 126 }, (_, index) =>
						measurement("claude", index + 1),
					);
					expected = "RETAINED_CAPACITY_PORT_RANGE_EXHAUSTED";
					break;
			}
			await assert.rejects(
				runRetainedPreflight({
					...options,
					measurements: batch,
					requestedConcurrency,
					preflightLocalPort: () => 35000,
					start: substitute(traces),
				}),
				new RegExp(`^(?:Error: )?${expected}$`),
			);
			assert.deepEqual(traces, []);
			assert.deepEqual(receipts, []);
		});
	}
});

test("successful measurements enter serial storage in completion order without losing admitted work", async (t) => {
	const { options, measurement, traces, receipts } = fixture(t);
	const waitClaude = Promise.withResolvers();
	const enteredStorage = Promise.withResolvers();
	const allowStorage = Promise.withResolvers();
	const batch = runRetainedPreflight({
		...options,
		measurements: [
			measurement("claude", 3),
			measurement("pi", 4),
			measurement("codex", 5),
		],
		preflightLocalPort: () => 35000,
		start: substitute(traces, (job) =>
			job.templateId === "claude" ? waitClaude.promise : true,
		),
		store: async ({ job }) => {
			traces.push(`save:${job.templateId}`);
			if (job.templateId === "pi") {
				enteredStorage.resolve();
				await allowStorage.promise;
				throw new Error("SYNTHETIC archive write unknown");
			}
			return true;
		},
	});
	await enteredStorage.promise;
	waitClaude.resolve(true);
	await new Promise((done) => setImmediate(() => setImmediate(done)));
	assert.deepEqual(traces, ["start:claude:35000", "start:pi:35008", "save:pi"]);
	assert.deepEqual(receipts, []);
	allowStorage.resolve();
	const result = await batch;
	assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
	assert.deepEqual(traces, [
		"start:claude:35000",
		"start:pi:35008",
		"save:pi",
		"save:claude",
	]);
	assert.deepEqual(
		receipts[0].receipt.entries.map(
			({ templateId, status, code, attempts }) => [
				templateId,
				status,
				code,
				attempts,
			],
		),
		[
			["claude", "measured", undefined, 1],
			["pi", "failed", "PREFLIGHT_PROFILE_STORE_FAILED", 1],
			["codex", "failed", "RETAINED_CAPACITY_NOT_RUN", 0],
		],
	);
	assert.equal(receipts[0].suffix, "");
	assert.equal(receipts[0].runFileName, "retained-capacity.json");
	assert(!receipts[0].bytes.includes("SYNTHETIC archive write unknown"));
});

test("a zero exit without protected evidence stops the remaining batch", async (t) => {
	const { options, measurement, traces, receipts } = fixture(t);
	const result = await runRetainedPreflight({
		...options,
		measurements: [measurement("claude", 3), measurement("pi", 4)],
		start: substitute(traces, () => "no-receipt"),
	});
	assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
	assert.deepEqual(traces, ["start:claude:legacy"]);
	assert.deepEqual(
		receipts[0].receipt.entries.map(({ code, attempts }) => [code, attempts]),
		[
			["RETAINED_CAPACITY_MEASUREMENT_INVALID", 1],
			["RETAINED_CAPACITY_NOT_RUN", 0],
		],
	);
});

test("a receipt write interruption preserves stored entries without passing the batch", async (t) => {
	const { options, measurement, traces, receipts } = fixture(t);
	const result = await runRetainedPreflight({
		...options,
		measurements: [measurement("claude", 3), measurement("pi", 3, secondHash)],
		start: substitute(traces),
		writeReceipt: async (receipt) => {
			receipts.push(receipt);
			if (receipts.length === 2) throw new Error("SYNTHETIC private path");
		},
	});
	assert.equal(result.ok, false);
	assert.equal(result.code, "RETAINED_CAPACITY_RECEIPT_WRITE_FAILED");
	assert.deepEqual(result.writtenReceipts, [`-${firstHash}`]);
	assert.equal(result.receipts.length, 2);
	assert(result.receipts.every(({ receipt }) => receipt.measured === 1));
	assert(!JSON.stringify(result).includes("SYNTHETIC private path"));
});

test("ordinary and historical SDK drift are rejected before the first otherwise valid target starts", async (t) => {
	const native = {
		source: (row) => {
			row.target.sourceSha = "d".repeat(40);
		},
		"policy-source": (row) => {
			row.target.policy.sourceSha = "d".repeat(40);
		},
		driver: (row) => {
			row.target.binding.driver = "claude";
		},
		protocol: (row) => {
			row.target.binding.protocol = "openai-responses-v1";
		},
		"target-policy": (row) => {
			row.target.policy.storageClassName = "wrong-storage";
		},
		"model-egress": (row) => {
			row.job.modelEgress = [];
		},
		"dns-egress": (row) => {
			row.job.dnsEgress = [];
		},
		topology: (row) => {
			row.job.allowedPodTopologyLabelValues = {};
		},
		"declared-network": (row) => {
			row.target.policy.dnsEgress = [];
		},
		"policy-hash": (row) => {
			row.target.resourceConfigurationHash = "d".repeat(64);
		},
		transport: (row) => {
			row.target.binding.transport = sdk;
		},
	};
	const historical = {
		source: (row) => {
			row.target.sourceSha = "d".repeat(40);
		},
		"missing-source": (row) => {
			delete row.target.sourceSha;
		},
		"session-compute": (row) => {
			row.target.sessionCompute = "eci";
		},
		"target-compute": (row) => {
			row.target.compute.session = "eci";
		},
		"invalid-compute": (row) => {
			row.target.compute.agent = row.candidate.compute.agent = "wrong";
		},
		"candidate-source": (row) => {
			row.candidate.job.sourceCommit = "d".repeat(40);
		},
		"candidate-job": (row) => {
			row.candidate.job.modelId = "wrong-model";
		},
		"candidate-policy": (row) => {
			row.candidate.trustedPolicy.storageClassName = "wrong-storage";
		},
		"candidate-network": (row) => {
			row.candidate.trustedPolicy.dnsEgress = [];
		},
		"coordinated-network": (row) => {
			row.job.modelEgress = [];
			row.candidate.job.modelEgress = [];
			row.candidate.trustedPolicy.modelEgress = [];
			row.target.policy.modelEgress = [];
		},
		"candidate-worker-binding": (row) => {
			row.candidate.workerBindings[0].transport = undefined;
		},
		"target-release": (row) => {
			row.target.releaseBinding.imageDigest = digest(101);
		},
		"candidate-hash": (row) => {
			row.target.resourceConfigurationHash = "d".repeat(64);
		},
	};
	for (const [mode, mutations] of [
		["ordinary", native],
		["historical-sdk", historical],
	]) {
		for (const [name, mutate] of Object.entries(mutations)) {
			await t.test(`${mode} ${name}`, async (t) => {
				const { options, measurement, traces, receipts } = fixture(t);
				const prepared =
					mode === "ordinary"
						? measurement("pi", 31)
						: historicalSdk(measurement);
				mutate(prepared);
				await assert.rejects(
					runRetainedPreflight({
						...options,
						measurements: [measurement("claude", 30), prepared],
						start: substitute(traces),
					}),
					/^(?:Error: )?RETAINED_CAPACITY_BATCH_INVALID$/,
				);
				assert.deepEqual(traces, []);
				assert.deepEqual(receipts, []);
			});
		}
	}
});

test("a nonempty batch requires an independently supplied network policy", async (t) => {
	const { options, measurement, traces, receipts } = fixture(t);
	delete options.networkPolicy;
	await assert.rejects(
		runRetainedPreflight({
			...options,
			measurements: [measurement("claude", 30)],
			start: substitute(traces),
		}),
		/^(?:Error: )?RETAINED_CAPACITY_BATCH_INVALID$/,
	);
	assert.deepEqual(traces, []);
	assert.deepEqual(receipts, []);
});

for (const route of ["eci", "acs", "legacy-eci"]) {
	test(`valid Codex SDK ${route} starts and stores under the selected resource hash`, async (t) => {
		const { options, measurement, traces, receipts } = fixture(t);
		const prepared = historicalSdk(
			measurement,
			route === "acs" ? "acs" : "eci",
		);
		if (route === "legacy-eci") {
			delete prepared.target.sourceSha;
			delete prepared.target.compute;
			Object.assign(prepared.target.policy, structuredClone(networkPolicy));
		}
		const result = await runRetainedPreflight({
			...options,
			measurements: [measurement("claude", 30), prepared],
			start: substitute(traces),
		});
		assert.equal(result.ok, true);
		assert.deepEqual(traces, [
			"start:claude:legacy",
			`store:claude:${firstHash}`,
			"start:codex:legacy",
			`store:codex:${secondHash}`,
		]);
		assert.equal(receipts[1].receipt.entries[0].attempts, 1);
		assert.equal(receipts[1].receipt.entries[0].status, "measured");
	});
}
