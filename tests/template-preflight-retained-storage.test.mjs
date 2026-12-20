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
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { eciPlacementFieldsV1 } from "../deploy/ack/networkpolicy-enforcement.mjs";
import { paseoTemplateEvidence } from "../deploy/ack/paseo-template.mjs";
import { measurementTupleKey } from "../deploy/ack/preflight-attempts.ts";
import { profileKey } from "../deploy/ack/preflight-results.ts";
import {
	projectProductionMeasurement,
	protectedEvidenceFiles,
} from "../deploy/ack/production-template-measurement.ts";
import {
	readCapacityResults,
	selectRetainedCapacityMeasurements,
} from "../deploy/ack/retained-capacity.ts";
import {
	retainedSdkCandidateEvidencePath,
	retainedSdkValidationEvidencePath,
} from "../deploy/ack/retained-sdk-capacity.ts";
import * as modelPreflight from "../deploy/ack/template-model-preflight.mjs";
import { prepareProductionMeasurement } from "../deploy/ack/template-preflight-measurement.ts";
import { runStoredRetainedPreflight } from "../deploy/ack/template-preflight-retained-storage.ts";
import { withTemplatePreflightRun } from "../deploy/ack/template-preflight-run.ts";
import * as validation from "../deploy/ack/template-validation.mjs";
import { validateCapacityBindings } from "../deploy/ack/workload-capacity.ts";
import {
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationWindowCoversV1,
} from "../packages/model-catalog/dist/index.mjs";
import {
	piContainerResources,
	workloadResourceConfigurationHashV1,
} from "../packages/platform-core/src/workload-resource-configuration.ts";

test("empty retained selection skips archive and run access", async () => {
	const result = await runStoredRetainedPreflight({ measurements: [] });
	assert.deepEqual(result, {
		ok: true,
		code: null,
		receipts: [],
		writtenReceipts: [],
	});
});

const worktree = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const source = "a".repeat(40);
const former = "b".repeat(40);
const context = {
	sourceCommit: source,
	namespace: "agent-infra",
	namespaceUid: "fixture-namespace",
	clusterUid: "fixture-cluster",
	installationId: "11111111-1111-4111-8111-111111111111",
};
const tool = { sourceSha: source, treeSha: "c".repeat(40), protocolVersion: 1 };
const sdk = "paseo-sdk-pod";
const time = Date.now() - 60_000;
const app = {
	...modelPreflight,
	...validation,
	validateCapacityBindings,
	workloadResourceConfigurationHashV1,
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationWindowCoversV1,
	parseTarget: templateValidationContextV1Schema.safeParse,
};
const policy = {
	resourceProfileRef: "small",
	storageSize: "20Gi",
	storageClassName: "fixture-storage",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
};
const networkPolicy = {
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
};
const model = {
	modelId: "fixture-model",
	modelOptionId: "fixture:option",
	reasoningLevel: "high",
	configurationRevision: "fixture-revision",
	runtimeConfigVersion: "v1",
};
const image = (digit) => "sha256:" + String(digit).repeat(64);
const bytes = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const parsed = (file) => JSON.parse(readFileSync(file, "utf8"));

function write(path, value) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, value, { mode: 0o600, flag: "wx" });
}

function evidence({ job, target }, round = 0, sourceCommit = source) {
	const sdkMode = job.transport === sdk;
	const validationTarget = { ...context, sourceCommit };
	const completedAt = time + round;
	const base = {
		templateId: job.templateId,
		imageDigest: job.imageDigest,
		sourceCommit,
		...model,
		executionId: "synthetic-execution-" + round,
		validatedAt: completedAt,
	};
	const files = protectedEvidenceFiles(job.templateId);
	const candidate = bytes({
		schemaVersion: 1,
		templateId: job.templateId,
		imageDigest: job.imageDigest,
		sourceCommit,
		modelId: model.modelId,
		configurationRevision: model.configurationRevision,
		executionId: base.executionId,
		validatedAt: completedAt,
		driver: job.driver,
		status: "passed",
		evidenceKind: "real-runtime-model",
		validUntil: completedAt + 3600000,
	});
	const validation = bytes({
		schemaVersion: sdkMode ? 3 : 2,
		...base,
		scope: "isolated-template-real-model",
		terminalStatus: "completed",
		modelFactSource: "protected-driver-journal",
		modelOperationCount: 1,
		validationTarget,
		...(sdkMode && {
			transport: sdk,
			transportEvidence: paseoTemplateEvidence(job.templateId, sdk),
		}),
	});
	const capacity = bytes({
		schemaVersion: 1,
		scope: "ack-runtime-capacity",
		sourceCommit,
		imageDigest: job.imageDigest,
		maximumConcurrentExecutions: 1,
		terminalStatus: "completed",
		replyMatched: true,
		submittedAt: completedAt - 100,
		completedAt,
		modelOperationCount: 1,
		resourceConfigurationHash: target.resourceConfigurationHash,
		observedResources: job.resources,
		storageSize: job.storageSize,
		storageClassName: job.storageClassName,
		...(sdkMode && {
			transport: sdk,
			computeInstanceId: (target.sessionCompute ?? "eci") + "-fixture",
			...(job.sessionRuntimePlacement && {
				sessionRuntimePlacement: job.sessionRuntimePlacement,
			}),
			observedContainerResources: [
				{
					name: "runtime",
					resources: piContainerResources(job.resources, "host"),
				},
				{
					name: "pi-paseo",
					resources: piContainerResources(job.resources, "pi"),
				},
			],
		}),
	});
	const owner = "22222222-2222-4222-8222-222222222222";
	const ownership = bytes({
		schemaVersion: 1,
		kind: "ack-template-owned-resources",
		templateId: job.templateId,
		sourceCommit,
		imageDigest: job.imageDigest,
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
			uid: "fixture-" + kind,
			name: "ack-preflight-" + job.templateId + "-" + owner.slice(0, 8),
			state: "deleted",
		})),
	});
	return {
		candidate,
		validation,
		capacity,
		executionId: base.executionId,
		files,
		ownership,
		profile: {
			schemaVersion: 1,
			imageDigest: job.imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: target.resourceConfigurationHash,
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: sha(capacity),
		},
	};
}

function fixture(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "retained-storage-")));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const archiveRoot = join(root, "archive");
	const stateRoot = join(root, "state");
	mkdirSync(archiveRoot, { mode: 0o700 });
	const evidenceDirectory = join(archiveRoot, "evidence", "retained-capacity");
	const env = {
		AGENT_INFRA_PRODUCTION_PHASE: "apply",
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
		AGENT_INFRA_PREFLIGHT_PROTECTION_FILE: join(root, "proof"),
		GITHUB_WORKSPACE: worktree,
		AGENT_INFRA_SOURCE_WORKTREE: worktree,
		KUBECONFIG: join(root, "kube"),
		AGENT_INFRA_RELAY_KEY_FILE: join(root, "relay"),
		GITHUB_RUN_ID: "123",
		GITHUB_RUN_ATTEMPT: "2",
	};
	for (const path of [
		env.KUBECONFIG,
		env.AGENT_INFRA_RELAY_KEY_FILE,
		env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE,
	])
		write(path, "synthetic");
	const launches = [];
	const key = join(archiveRoot, "config", profileKey);
	function run(offset, callback) {
		return withTemplatePreflightRun(
			{
				stateRoot,
				environment: "prod",
				mode: "retained",
				now: () => new Date(time + offset * 1000),
			},
			callback,
		);
	}
	function prepare(
		run,
		{ id = "claude", number = 2, size = "20Gi", compute, name = id } = {},
	) {
		const current = {
			repository: "registry.invalid/fixture/" + id,
			digest: image(9),
		};
		const binding = {
			templateId: id,
			imageDigest: image(number),
			imageRepository: current.repository,
			driver: id,
			protocol:
				id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
			...(compute && { transport: sdk }),
		};
		const effective = {
			...policy,
			...networkPolicy,
			storageSize: size,
			...(size !== policy.storageSize && {
				resources: {
					...policy.resources,
					requests: { ...policy.resources.requests, cpu: "200m" },
				},
			}),
			...(compute === "acs" && {
				sessionRuntimePlacement: { architecture: "amd64", compute },
			}),
		};
		const releaseBinding = { ...binding, imageDigest: current.digest };
		const target = {
			binding,
			policy: effective,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(effective),
			...(compute && {
				releaseBinding,
				sourceSha: source,
				sessionCompute: compute,
				compute: { agent: "eci", session: compute },
			}),
		};
		return prepareProductionMeasurement(
			{
				lane: {},
				target,
				context,
				policy: effective,
				publishedImages: { [id]: current },
				workerBindings: [binding, releaseBinding],
				mode: "retained",
				material: {
					stamp: run.stamp,
					worktree,
					kubeconfig: env.KUBECONFIG,
					relayKeyFile: env.AGENT_INFRA_RELAY_KEY_FILE,
					grantPrivateKeyFile: run.grantPrivateKeyFile,
					runtimeServiceTokenFile: run.runtimeServiceTokenFile,
				},
				settings: {
					approvedRelayOrigin: "https://relay.invalid",
					placement: eciPlacementFieldsV1("amd64"),
					templates: { [id]: model },
				},
				outputDirectory: join(run.evidenceDirectory, name),
			},
			app,
			(_lane, _id, selected) => ({ image: selected }),
		);
	}
	function options(
		run,
		measurements,
		{ round = 0, behavior = {}, ...overrides } = {},
	) {
		const findTuple = ({ job, target }) =>
			projectProductionMeasurement(
				job,
				context,
				app.templatePreflightJobCapacityPolicy(job),
				target.compute?.agent,
			);
		const proof = {
			schemaVersion: 2,
			sourceCommit: source,
			tool,
			run: env.GITHUB_RUN_ID,
			attempt: env.GITHUB_RUN_ATTEMPT,
			planSha256: "d".repeat(64),
			approvalRef: "fixture-approval",
			authorizationRevision: "fixture-authorization",
			measurementKeys: measurements.map((measurement) =>
				measurementTupleKey(findTuple(measurement)),
			),
		};
		const records = new Map();
		return {
			app,
			env,
			context,
			run,
			archiveRoot,
			measurements,
			proof,
			networkPolicy,
			resourceProfileRef: policy.resourceProfileRef,
			releaseScoped: false,
			sameInstallation: true,
			attempts: {
				async read(tuple) {
					return records.get(measurementTupleKey(tuple)) ?? [];
				},
			},
			now: () => new Date(time + round),
			start(program, args, spawn) {
				assert.equal(program, process.execPath);
				assert.deepEqual(args.slice(0, 3), [
					"--experimental-strip-types",
					join(worktree, "deploy/ack/template-model-preflight.mjs"),
					"--production-job",
				]);
				assert.equal(spawn.cwd, worktree);
				const measurement = measurements.find(
					({ job }) => args[3] === job.outputDirectory + ".protected-job.json",
				);
				assert.ok(measurement);
				const { job } = measurement;
				launches.push([job.templateId, job.imageDigest, job.outputDirectory]);
				const child = new EventEmitter();
				const variant = behavior[job.templateId];
				if (variant === "fail") {
					writeSync(
						spawn.stdio[1],
						"synthetic internal detail\nPREFLIGHT_CLEANUP_FAILED\n",
					);
					setImmediate(() => child.emit("close", 1));
					return child;
				}
				const files = evidence(measurement, round);
				for (const name of ["candidate", "validation", "capacity", "ownership"])
					write(join(job.outputDirectory, files.files[name]), files[name]);
				if (job.transport === sdk) {
					const tuple = findTuple(measurement);
					const key = measurementTupleKey(tuple);
					const attemptId = "33333333-3333-4333-8333-333333333333";
					write(
						join(root, "preflight-adoptions", key + ".json"),
						bytes({ tuple, attemptId }),
					);
					records.set(key, [
						{
							attemptId,
							origin: {
								run: proof.run,
								attempt: proof.attempt,
								planSha256: proof.planSha256,
								approvalRef: proof.approvalRef,
								authorizationRevision: proof.authorizationRevision,
								validationId: files.executionId,
								tool,
							},
							terminal: {
								outcome: "passed",
								capacitySha256: sha(files.capacity),
								candidateSha256:
									variant === "wrong-attempt"
										? "e".repeat(64)
										: sha(files.candidate),
							},
						},
					]);
				}
				setImmediate(() => child.emit("close", 0));
				return child;
			},
			...overrides,
		};
	}
	return {
		root,
		archiveRoot,
		evidenceDirectory,
		key,
		launches,
		run,
		prepare,
		options,
	};
}

function compareCopies(f, run, result) {
	for (const entry of result.receipts) {
		assert.ok(result.writtenReceipts.includes(entry.suffix));
		const local = join(run.runDirectory, entry.runFileName);
		const archive = join(
			f.evidenceDirectory,
			run.stamp + entry.suffix + ".json",
		);
		assert.deepEqual(readFileSync(local), entry.bytes);
		assert.deepEqual(readFileSync(archive), entry.bytes);
		assert.equal(statSync(local).mode & 0o777, 0o600);
		assert.equal(statSync(archive).mode & 0o777, 0o600);
	}
	assert.equal(statSync(f.evidenceDirectory).mode & 0o777, 0o700);
	assert.deepEqual(
		readdirSync(f.evidenceDirectory).sort(),
		result.receipts.map((entry) => run.stamp + entry.suffix + ".json").sort(),
	);
}

test("one batch saves exact actual profiles and both byte-identical copies with the full resource suffix", async (t) => {
	const f = fixture(t);
	let failure;
	const completed = await f.run(0, async (run) => {
		try {
			const small = f.prepare(run, { name: "small" });
			const large = f.prepare(run, { size: "30Gi", name: "large" });
			const result = await runStoredRetainedPreflight(
				f.options(run, [small, large]),
			);
			return { run, small, large, result };
		} catch (error) {
			failure = error;
		}
	});
	if (failure) throw failure;
	const { run, small, large, result } = completed;
	assert.equal(
		result.ok,
		true,
		JSON.stringify(result.receipts.map((row) => row.receipt)),
	);
	assert.deepEqual(
		result.writtenReceipts,
		[small, large].map((row) => "-" + row.target.resourceConfigurationHash),
	);
	assert.deepEqual(
		parsed(f.key).profiles,
		[small, large].map((row) => evidence(row).profile),
	);
	for (const row of [small, large]) {
		const receipt = evidence(row);
		assert.deepEqual(
			readFileSync(
				join(
					f.archiveRoot,
					"evidence/capacity",
					receipt.profile.conformanceEvidenceHash + ".json",
				),
			),
			receipt.capacity,
		);
	}
	compareCopies(f, run, result);
	assert.ok(
		[run.grantPrivateKeyFile, run.runtimeServiceTokenFile].every(
			(path) => !existsSync(path),
		),
	);
	assert.equal(f.launches.length, 2);
});

test("an admitted success remains archived when a failed child stops new work and reports its original code", async (t) => {
	const f = fixture(t);
	await f.run(0, async (run) => {
		const failed = f.prepare(run, { id: "claude" });
		const admitted = f.prepare(run, { id: "pi", number: 3 });
		const skipped = f.prepare(run, { id: "codex", number: 4 });
		const result = await runStoredRetainedPreflight(
			f.options(run, [failed, admitted, skipped], {
				requestedConcurrency: 2,
				preflightLocalPort: () => 35000,
				behavior: { claude: "fail" },
			}),
		);
		assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
		assert.deepEqual(result.writtenReceipts, [""]);
		const [receipt] = result.receipts;
		assert.deepEqual(
			receipt.receipt.entries.map((row) => [
				row.status,
				row.attempts,
				row.code,
			]),
			[
				["failed", 1, "PREFLIGHT_CLEANUP_FAILED"],
				["measured", 1, undefined],
				["failed", 0, "RETAINED_CAPACITY_NOT_RUN"],
			],
		);
		assert.equal(receipt.bytes.includes("synthetic internal detail"), false);
		assert.deepEqual(parsed(f.key).profiles, [evidence(admitted).profile]);
		compareCopies(f, run, result);
	});
	assert.deepEqual(
		f.launches.map(([id]) => id),
		["claude", "pi"],
	);
});

test("second copy conflicts keep the first pair and the next local copy without replaying", async (t) => {
	const f = fixture(t);
	const checked = await f.run(0, async (run) => {
		const first = f.prepare(run, { name: "first" });
		const second = f.prepare(run, { size: "30Gi", name: "second" });
		const suffix = "-" + second.target.resourceConfigurationHash;
		const occupied = join(f.evidenceDirectory, run.stamp + suffix + ".json");
		write(occupied, "previous unrelated archive");
		const result = await runStoredRetainedPreflight(
			f.options(run, [first, second]),
		);
		return { result, run, first, second, occupied, suffix };
	});
	const { result, run, first, second, occupied, suffix } = checked;
	const [complete, unpaired] = result.receipts;
	assert.equal(result.code, "RETAINED_CAPACITY_RECEIPT_WRITE_FAILED");
	assert.deepEqual(result.writtenReceipts, [complete.suffix]);
	assert.equal(unpaired.suffix, suffix);
	assert.deepEqual(
		readFileSync(join(run.runDirectory, complete.runFileName)),
		complete.bytes,
	);
	assert.deepEqual(
		readFileSync(
			join(f.evidenceDirectory, run.stamp + complete.suffix + ".json"),
		),
		complete.bytes,
	);
	assert.deepEqual(
		readFileSync(join(run.runDirectory, unpaired.runFileName)),
		unpaired.bytes,
	);
	assert.equal(readFileSync(occupied, "utf8"), "previous unrelated archive");
	assert.deepEqual(
		readdirSync(f.evidenceDirectory).sort(),
		[
			run.stamp + suffix + ".json",
			run.stamp + complete.suffix + ".json",
		].sort(),
	);
	assert.deepEqual(parsed(f.key).profiles, [
		evidence(first).profile,
		evidence(second).profile,
	]);
	assert.equal(f.launches.length, 2);
});

test("archive links, mismatched leases and unplanned tuples stop before any run starts", async (t) => {
	const f = fixture(t);
	await f.run(0, async (run) => {
		const row = f.prepare(run);
		const input = f.options(run, [row]);
		await assert.rejects(
			runStoredRetainedPreflight({
				...input,
				proof: { ...input.proof, measurementKeys: [] },
			}),
			{ message: "PREFLIGHT_PROTECTED_PLAN_DRIFT" },
		);
		await assert.rejects(
			runStoredRetainedPreflight({
				...input,
				measurements: [
					{
						...row,
						job: { ...row.job, grantPrivateKeyFile: input.env.KUBECONFIG },
					},
				],
			}),
			{ message: "PREFLIGHT_PROTECTED_PLAN_DRIFT" },
		);
		await assert.rejects(
			runStoredRetainedPreflight({
				...input,
				measurements: [
					{
						...row,
						job: { ...row.job, outputDirectory: join(f.root, "escape") },
					},
				],
			}),
			{ message: "PREFLIGHT_OUTPUT_NOT_PRIVATE" },
		);
		const outside = join(f.root, "unrelated");
		mkdirSync(outside, { mode: 0o700 });
		symlinkSync(outside, join(f.archiveRoot, "evidence"));
		await assert.rejects(runStoredRetainedPreflight(input), {
			message: "PREFLIGHT_OUTPUT_NOT_PRIVATE",
		});
		assert.deepEqual(readdirSync(outside), []);
	});
	assert.deepEqual(f.launches, []);
});

test("the same installation can reuse stored bytes and a protected force run replaces them once", async (t) => {
	const f = fixture(t);
	await f.run(0, async (run) => {
		const row = f.prepare(run);
		assert.equal(
			(await runStoredRetainedPreflight(f.options(run, [row]))).ok,
			true,
		);
	});
	await f.run(1, async (run) => {
		const row = f.prepare(run);
		const results = readCapacityResults(readFileSync(f.key), (hash) =>
			readFileSync(join(f.archiveRoot, "evidence/capacity", hash + ".json")),
		);
		const selection = {
			targets: [row.target],
			results,
			selectedSource: source,
			sameInstallation: true,
		};
		assert.deepEqual(selectRetainedCapacityMeasurements(selection), []);
		assert.deepEqual(
			selectRetainedCapacityMeasurements({ ...selection, forceLegacy: true }),
			[row.target],
		);
		const result = await runStoredRetainedPreflight(
			f.options(run, [row], { round: 1, forceLegacy: true }),
		);
		assert.equal(result.ok, true);
		assert.deepEqual(parsed(f.key).profiles, [evidence(row, 1).profile]);
	});
	assert.equal(f.launches.length, 2);
});

function originalAuthority(row) {
	const original = evidence(row, 0, former);
	const { sourceCommit: _sourceCommit, ...installation } = context;
	return {
		installation,
		originals: [
			{
				sourceSha: former,
				profile: original.profile,
				receipt: original.capacity.toString("base64"),
			},
		],
		readValidation: () => undefined,
		measurement: {
			modelId: model.modelId,
			configurationRevision: model.configurationRevision,
			attempts: () => [],
			readCandidate: () => undefined,
		},
	};
}

for (const compute of ["eci", "acs"]) {
	test(
		"trusted SDK original and fresh protected attempt archive together on " +
			compute,
		async (t) => {
			const f = fixture(t);
			await f.run(0, async (run) => {
				const row = f.prepare(run, { id: "codex", compute });
				const original = originalAuthority(row);
				const result = await runStoredRetainedPreflight(
					f.options(run, [row], {
						round: 2,
						authority: original,
						requiresHistoricalOriginal: () => true,
						releaseScoped: true,
					}),
				);
				assert.equal(
					result.ok,
					true,
					JSON.stringify(result.receipts.map((row) => row.receipt)),
				);
				const archive = parsed(
					join(f.archiveRoot, "release-config", source, profileKey),
				);
				const next = evidence(row, 2);
				assert.deepEqual(archive.profiles, [original.originals[0].profile]);
				assert.deepEqual(archive.retainedSdkMeasurements, [
					{
						originalEvidenceHash:
							original.originals[0].profile.conformanceEvidenceHash,
						measurementEvidenceHash: next.profile.conformanceEvidenceHash,
						validationEvidenceHash: sha(next.validation),
					},
				]);
				assert.deepEqual(
					readFileSync(
						join(
							f.archiveRoot,
							retainedSdkCandidateEvidencePath(sha(next.candidate)),
						),
					),
					next.candidate,
				);
				assert.deepEqual(
					readFileSync(
						join(
							f.archiveRoot,
							retainedSdkValidationEvidencePath(sha(next.validation)),
						),
					),
					next.validation,
				);
				compareCopies(f, run, result);
			});
		},
	);
}

test("historical originals and the newly admitted SDK proof cannot be omitted or replaced", async (t) => {
	const f = fixture(t);
	await f.run(0, async (run) => {
		const row = f.prepare(run, { id: "codex", compute: "eci" });
		await assert.rejects(
			runStoredRetainedPreflight(
				f.options(run, [row], { requiresHistoricalOriginal: () => true }),
			),
			{ message: "RETAINED_SDK_CAPACITY_INPUT_DRIFT" },
		);
		assert.deepEqual(f.launches, []);
		const result = await runStoredRetainedPreflight(
			f.options(run, [row], {
				round: 2,
				authority: originalAuthority(row),
				requiresHistoricalOriginal: () => true,
				behavior: { codex: "wrong-attempt" },
			}),
		);
		assert.equal(result.code, "RETAINED_CAPACITY_INCOMPLETE");
		assert.equal(
			result.receipts[0].receipt.entries[0].code,
			"PREFLIGHT_PROFILE_STORE_FAILED",
		);
		assert.equal(existsSync(f.key), false);
		assert.equal(f.launches.length, 1);
	});
});
