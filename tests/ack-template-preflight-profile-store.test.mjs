import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { paseoTemplateEvidence } from "../deploy/ack/paseo-template.mjs";
import { profileKey } from "../deploy/ack/preflight-results.ts";
import { protectedEvidenceFiles } from "../deploy/ack/production-template-measurement.ts";
import { readRetainedCapacityResults } from "../deploy/ack/retained-capacity.ts";
import {
	hasRetainedSdkCapacity,
	retainedSdkCandidateEvidencePath,
	retainedSdkValidationEvidencePath,
} from "../deploy/ack/retained-sdk-capacity.ts";
import { storeTemplatePreflightProfiles } from "../deploy/ack/template-preflight-profile-store.ts";
import {
	assertTemplateCapacityExecution,
	assertTemplateCapacityReceipt,
	readTemplateValidationAdoptionInputs,
} from "../deploy/ack/template-validation.mjs";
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

const app = {
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationWindowCoversV1,
	assertTemplateCapacityExecution,
	assertTemplateCapacityReceipt,
	readTemplateValidationAdoptionInputs,
	validateCapacityBindings,
};
const sourceSha = "a".repeat(40);
const priorSha = "b".repeat(40);
const context = {
	sourceCommit: sourceSha,
	clusterUid: "fixture-cluster",
	namespace: "fixture",
	namespaceUid: "fixture-namespace",
	installationId: "fixture-installation",
};
const now = Date.now() - 1000;
const ids = ["codex", "claude", "opencode", "pi"];
const drivers = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" };
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const capacityPath = (hash) => `evidence/capacity/${hash}.json`;
const policy = {
	resourceProfileRef: "fixture",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "fixture-storage",
};

function record(root, key, bytes) {
	const path = join(root, key);
	fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	fs.writeFileSync(path, bytes, { mode: 0o600 });
	return path;
}
function fixture(t, releaseScoped = false) {
	const root = fs.realpathSync(
		fs.mkdtempSync(join(tmpdir(), "profile-store-")),
	);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const measurementRoot = join(root, "measurements");
	const results = join(root, "store");
	fs.mkdirSync(measurementRoot, { mode: 0o700 });
	fs.mkdirSync(results, { mode: 0o700 });
	const key =
		(releaseScoped ? `release-config/${sourceSha}/` : "config/") + profileKey;
	return {
		root: results,
		key,
		measurementRoot,
		sourceSha,
		releaseScoped,
		context,
		app,
	};
}
function writeEvidence(_options, row) {
	const files = protectedEvidenceFiles(row.result.job.templateId);
	const folder = row.result.job.outputDirectory;
	for (const [name, bytes] of [
		[files.capacity, row.result.bytes],
		[files.candidate, row.result.candidate],
		[files.validation, row.result.validation],
	])
		record(folder, name, bytes);
	return row;
}
function measured(
	options,
	id,
	{
		round = 1,
		number = ids.indexOf(id) + 1,
		sdk = false,
		source = sourceSha,
		selectedDigest = "9",
		session = "eci",
		exposure = {},
	} = {},
) {
	const imageDigest = `sha256:${String(number).repeat(64)}`;
	const binding = {
		templateId: id,
		imageDigest,
		imageRepository: `test.invalid/${id}`,
		driver: drivers[id],
		protocol: id === "codex" ? "openai-responses-v1" : "anthropic-messages-v1",
		...(sdk && { transport: "paseo-sdk-pod" }),
	};
	const resourcePolicy =
		session === "acs"
			? {
					...policy,
					sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
				}
			: policy;
	const resourceConfigurationHash =
		workloadResourceConfigurationHashV1(resourcePolicy);
	const target = {
		binding,
		policy: resourcePolicy,
		resourceConfigurationHash,
		...(sdk && {
			sourceSha: source,
			sessionCompute: session,
			compute: { agent: "eci", session },
			releaseBinding: {
				...binding,
				imageDigest: `sha256:${selectedDigest.repeat(64)}`,
			},
		}),
	};
	const job = {
		...binding,
		sourceCommit: source,
		modelId: "fixture-model",
		configurationRevision: "fixture-revision",
		validationContext: { ...context, sourceCommit: source },
		outputDirectory: join(
			options.measurementRoot,
			`${id}-${number}-${session}-${round}-${source[0]}`,
		),
	};
	const completedAt = now + round;
	const executionId = `${id}-fixture-execution-${round}`;
	const provenance = {
		templateId: id,
		sourceCommit: source,
		imageDigest,
		configurationRevision: job.configurationRevision,
		modelId: job.modelId,
		executionId,
		validatedAt: completedAt,
	};
	const candidate = json({
		schemaVersion: 1,
		...provenance,
		driver: job.driver,
		status: "passed",
		evidenceKind: "real-runtime-model",
		validUntil: completedAt + 3_600_000,
	});
	const validation = json({
		schemaVersion: sdk ? 3 : 2,
		...provenance,
		scope: "isolated-template-real-model",
		modelFactSource: "protected-driver-journal",
		terminalStatus: "completed",
		modelOperationCount: 2,
		validationTarget: job.validationContext,
		...(sdk && {
			transport: binding.transport,
			transportEvidence: paseoTemplateEvidence(id, binding.transport),
		}),
	});
	const bytes = json({
		schemaVersion: 1,
		scope: "ack-runtime-capacity",
		imageDigest,
		sourceCommit: source,
		maximumConcurrentExecutions: 1,
		observedResources: policy.resources,
		resourceConfigurationHash,
		terminalStatus: "completed",
		replyMatched: true,
		modelOperationCount: 2,
		submittedAt: completedAt - 25,
		completedAt,
		storageSize: policy.storageSize,
		storageClassName: policy.storageClassName,
		...exposure,
		...(sdk && {
			transport: binding.transport,
			storageSize: policy.storageSize,
			storageClassName: policy.storageClassName,
			computeInstanceId: `${session}-fixture`,
			...(resourcePolicy.sessionRuntimePlacement && {
				sessionRuntimePlacement: resourcePolicy.sessionRuntimePlacement,
			}),
			observedContainerResources: [
				{
					name: "runtime",
					resources: piContainerResources(policy.resources, "host"),
				},
				{
					name: "pi-paseo",
					resources: piContainerResources(policy.resources, "pi"),
				},
			],
		}),
	});
	const profile = {
		schemaVersion: 1,
		imageDigest,
		resourceProfileRef: policy.resourceProfileRef,
		resourceConfigurationHash,
		maximumConcurrentExecutions: 1,
		conformanceEvidenceHash: digest(bytes),
	};
	return writeEvidence(options, {
		target,
		result: {
			ok: true,
			attempts: 1,
			job,
			profile,
			bytes,
			candidate,
			validation,
		},
	});
}
const document = (options) => fs.readFileSync(join(options.root, options.key));
const entries = (options) =>
	fs.readdirSync(options.root, { recursive: true }).sort();
const storeCurrent = (options, rows) =>
	storeTemplatePreflightProfiles({
		...options,
		mode: "current",
		entries: rows,
	});
const storeRetained = (options, entry, overrides = {}) =>
	storeTemplatePreflightProfiles({
		...options,
		mode: "retained",
		entries: [entry],
		sameInstallation: true,
		...overrides,
	});
const currentRows = (f, round = 1) =>
	ids.map((id) => measured(f, id, { round }));

for (const releaseScoped of [false, true]) {
	test(`the current batch writes legacy-compatible profiles and exact run evidence, scoped=${releaseScoped}`, async (t) => {
		const f = fixture(t, releaseScoped);
		const rows = currentRows(f);
		const result = await storeCurrent(f, rows);
		const expected = json({
			schemaVersion: 1,
			sourceSha,
			profiles: rows.map((row) => row.result.profile),
		});
		assert.deepEqual(document(f), expected);
		assert.deepEqual(
			result.currentEvidence,
			rows.map(({ result }) => ({
				templateId: result.job.templateId,
				candidate: result.candidate,
				validation: result.validation,
			})),
		);
		const legacy = readRetainedCapacityResults({
			source: sourceSha,
			capacity: "",
			files: { [profileKey]: expected.toString("base64") },
		});
		assert.deepEqual(
			legacy.profiles,
			rows.map((row) => row.result.profile),
		);
		for (const {
			result: { profile, bytes },
		} of rows) {
			const destination = join(
				f.root,
				capacityPath(profile.conformanceEvidenceHash),
			);
			assert.deepEqual(fs.readFileSync(destination), bytes);
			assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
		}
		assert.equal(fs.statSync(dirname(join(f.root, f.key))).mode & 0o777, 0o700);
		const newer = currentRows(f, 2);
		await storeCurrent(f, newer);
		assert.deepEqual(
			JSON.parse(document(f)).profiles,
			newer.map((row) => row.result.profile),
		);
		assert.equal(
			rows.every((row) =>
				fs.existsSync(
					join(
						f.root,
						capacityPath(row.result.profile.conformanceEvidenceHash),
					),
				),
			),
			true,
		);
	});
}

test("current compute proof selects the Codex SDK batch and the App's ACS adoption mode", async (t) => {
	const f = fixture(t, true);
	const row = measured(f, "codex", {
		sdk: true,
		selectedDigest: "1",
		session: "acs",
	});
	const compute = { agent: "eci", session: "acs" };
	const app = {
		...f.app,
		async readTemplateValidationAdoptionInputs(input, target, trial, acs) {
			assert.equal(trial, false);
			assert.equal(acs, true);
			return f.app.readTemplateValidationAdoptionInputs(
				input,
				target,
				trial,
				acs,
			);
		},
	};
	for (const [options, rows] of [
		[f, [row]],
		[{ ...f, compute: { agent: "acs", session: "eci" } }, [row]],
		[{ ...f, compute: { agent: "eci", session: "eci" } }, [row]],
		[{ ...f, compute }, currentRows(f)],
	]) {
		await assert.rejects(storeCurrent(options, rows), {
			message: "PREFLIGHT_PROFILE_BATCH_INVALID",
		});
		assert.deepEqual(entries(f), []);
	}
	const result = await storeCurrent({ ...f, app, compute }, [row]);
	assert.deepEqual(result.profiles, [row.result.profile]);
	assert.deepEqual(result.currentEvidence, [
		{
			templateId: "codex",
			candidate: row.result.candidate,
			validation: row.result.validation,
		},
	]);
});

test("incomplete, duplicate, unknown or drifted current rows perform no capacity writes", async (t) => {
	const f = fixture(t);
	const rows = currentRows(f);
	await assert.rejects(
		storeCurrent(f, rows.slice(0, 3)),
		/PREFLIGHT_PROFILE_BATCH_INVALID/u,
	);
	await assert.rejects(
		storeCurrent(f, [rows[0], rows[0], ...rows.slice(2)]),
		/PREFLIGHT_PROFILE_BATCH_INVALID/u,
	);
	const unknown = {
		...rows[3],
		target: {
			...rows[3].target,
			binding: { ...rows[3].target.binding, templateId: "unknown" },
		},
	};
	await assert.rejects(
		storeCurrent(f, [...rows.slice(0, 3), unknown]),
		/PREFLIGHT_PROFILE_BATCH_INVALID/u,
	);
	const drifted = measured(f, "pi", {
		round: 2,
		exposure: { sourceCommit: priorSha },
	});
	await assert.rejects(
		storeCurrent(f, [...rows.slice(0, 3), drifted]),
		/TEMPLATE_CAPACITY_RECEIPT_MISMATCH/u,
	);
	record(
		rows[3].result.job.outputDirectory,
		protectedEvidenceFiles("pi").candidate,
		rows[0].result.candidate,
	);
	await assert.rejects(
		storeCurrent(f, rows),
		/TEMPLATE_CAPACITY_RECEIPT_MISMATCH/u,
	);
	assert.deepEqual(entries(f), []);
});

test("retained reuse keeps the prior bytes and updates only the measured missing or forced target", async (t) => {
	const f = fixture(t);
	const first = measured(f, "codex");
	const next = measured(f, "codex", { round: 2 });
	const other = measured(f, "claude");
	await storeRetained(f, first);
	const previous = document(f);
	await storeRetained(f, next);
	assert.deepEqual(document(f), previous);
	assert.equal(
		fs.existsSync(
			join(f.root, capacityPath(next.result.profile.conformanceEvidenceHash)),
		),
		false,
	);
	await storeRetained(f, other);
	await storeRetained(f, next, { forceLegacy: true });
	assert.deepEqual(JSON.parse(document(f)).profiles, [
		next.result.profile,
		other.result.profile,
	]);
	assert.deepEqual(
		fs.readFileSync(
			join(f.root, capacityPath(first.result.profile.conformanceEvidenceHash)),
		),
		first.result.bytes,
	);
});

test("retained reuse uses the selected App's verdict on the stored receipt", async (t) => {
	const f = fixture(t);
	const old = measured(f, "codex");
	const replacement = measured(f, "codex", { round: 2 });
	const later = measured(f, "codex", { round: 3 });
	await storeRetained(f, old);
	const checked = [];
	const selectedApp = {
		...f.app,
		validateCapacityBindings(...args) {
			const receipt = args[4].get(old.result.profile.imageDigest);
			checked.push(digest(receipt));
			const result = f.app.validateCapacityBindings(...args);
			if (receipt.equals(old.result.bytes))
				throw Error("SELECTED_APP_CAPACITY_REJECTED");
			return result;
		},
	};
	const oldHash = old.result.profile.conformanceEvidenceHash;
	const replacementHash = replacement.result.profile.conformanceEvidenceHash;
	const laterHash = later.result.profile.conformanceEvidenceHash;
	await storeRetained({ ...f, app: selectedApp }, replacement);
	assert.deepEqual(
		[checked, JSON.parse(document(f)).profiles],
		[[replacementHash, oldHash], [replacement.result.profile]],
	);
	assert.deepEqual(
		fs.readFileSync(join(f.root, capacityPath(replacementHash))),
		replacement.result.bytes,
	);
	assert.deepEqual(
		fs.readFileSync(join(f.root, capacityPath(oldHash))),
		old.result.bytes,
	);
	const stored = document(f);

	checked.length = 0;
	await storeRetained({ ...f, app: selectedApp }, later);
	assert.deepEqual(checked, [laterHash, replacementHash]);
	assert.deepEqual(document(f), stored);
	assert.equal(fs.existsSync(join(f.root, capacityPath(laterHash))), false);
});

test("retained reuse accepts a stored encoding supported by the selected App", async (t) => {
	const f = fixture(t);
	const stored = measured(f, "codex", {
		exposure: { storageSize: 20 * 1024 ** 3 },
	});
	const fresh = measured(f, "codex", { round: 2 });
	const { imageDigest, conformanceEvidenceHash } = stored.result.profile;
	const previous = json({
		schemaVersion: 1,
		sourceSha,
		profiles: [stored.result.profile],
	});
	record(f.root, f.key, previous);
	record(f.root, capacityPath(conformanceEvidenceHash), stored.result.bytes);
	const selectedApp = {
		...f.app,
		validateCapacityBindings(...args) {
			const storedBytes = args[4].get(imageDigest);
			if (digest(storedBytes) !== conformanceEvidenceHash)
				return f.app.validateCapacityBindings(...args);
			assert.throws(
				() => f.app.validateCapacityBindings(...args),
				/CAPACITY_STORAGE_SIZE_DRIFT/u,
			);
			const receipt = JSON.parse(storedBytes);
			const normalized = json({
				...receipt,
				storageSize: String(receipt.storageSize),
			});
			args[3] = [
				{
					...stored.result.profile,
					conformanceEvidenceHash: digest(normalized),
				},
			];
			args[4] = new Map([[imageDigest, normalized]]);
			return f.app.validateCapacityBindings(...args);
		},
	};
	await storeRetained({ ...f, app: selectedApp }, fresh);
	assert.deepEqual(document(f), previous);
	assert.equal(
		fs.existsSync(
			join(f.root, capacityPath(fresh.result.profile.conformanceEvidenceHash)),
		),
		false,
	);
});

test("an unknown write mode cannot bypass the full-batch adoption gates", async (t) => {
	const f = fixture(t);
	const rows = currentRows(f, -3_599_999);
	await assert.rejects(
		storeTemplatePreflightProfiles({ ...f, mode: "unexpected", entries: rows }),
		{ message: "PREFLIGHT_PROFILE_BATCH_INVALID" },
	);
	assert.deepEqual(entries(f), []);
});

test("retained reuse requires the selected installation and preserves independently completed rows", async (t) => {
	const f = fixture(t);
	const first = measured(f, "codex");
	const replacement = measured(f, "codex", { round: 2 });
	const other = measured(f, "claude");
	await Promise.all([storeRetained(f, first), storeRetained(f, other)]);
	await storeRetained(f, replacement, { sameInstallation: false });
	assert.deepEqual(JSON.parse(document(f)).profiles, [
		replacement.result.profile,
		other.result.profile,
	]);
	fs.unlinkSync(
		join(f.root, capacityPath(other.result.profile.conformanceEvidenceHash)),
	);
	const measuredAgain = measured(f, "claude", { round: 2 });
	await storeRetained(f, measuredAgain);
	assert.deepEqual(JSON.parse(document(f)).profiles, [
		replacement.result.profile,
		measuredAgain.result.profile,
	]);
});

test("immutable evidence, paths and legacy duplicate inputs cannot be overwritten", async (t) => {
	const f = fixture(t);
	const row = measured(f, "codex");
	const key = capacityPath(row.result.profile.conformanceEvidenceHash);
	const conflict = Buffer.from("synthetic conflicting bytes");
	const destination = record(f.root, key, conflict);
	await assert.rejects(storeRetained(f, row), /CAPACITY_EVIDENCE_CONFLICT/u);
	assert.deepEqual(fs.readFileSync(destination), conflict);
	assert.equal(fs.existsSync(join(f.root, f.key)), false);
	fs.unlinkSync(destination);
	const outside = join(f.measurementRoot, "unrelated");
	fs.writeFileSync(outside, conflict);
	fs.symlinkSync(outside, destination);
	await assert.rejects(storeRetained(f, row), /PREFLIGHT_RESULT_FILE_INVALID/u);
	assert.deepEqual(fs.readFileSync(outside), conflict);
	fs.unlinkSync(destination);
	const duplicate = json({
		schemaVersion: 1,
		sourceSha,
		profiles: [row.result.profile, row.result.profile],
	});
	record(f.root, f.key, duplicate);
	await assert.rejects(storeRetained(f, row), /CAPACITY_PROFILES_INVALID/u);
	assert.deepEqual(document(f), duplicate);
	const malformed = Buffer.from("synthetic invalid JSON");
	record(f.root, f.key, malformed);
	await assert.rejects(storeRetained(f, row), {
		message: "DEPLOYMENT_JSON_INVALID",
	});
	assert.deepEqual(document(f), malformed);
});

test("a current batch rejects a changed adoption handoff and an expired candidate before writing", async (t) => {
	const f = fixture(t);
	const rows = currentRows(f);
	const alteredApp = {
		...f.app,
		async readTemplateValidationAdoptionInputs(...args) {
			const verified = await f.app.readTemplateValidationAdoptionInputs(
				...args,
			);
			return verified.map((row, index) =>
				index === 2
					? {
							...row,
							candidateBytes: Buffer.concat([
								row.candidateBytes,
								Buffer.from(" "),
							]),
						}
					: row,
			);
		},
	};
	await assert.rejects(
		storeCurrent({ ...f, app: alteredApp }, rows),
		/TEMPLATE_VALIDATION_REJECTED/u,
	);
	const expired = measured(f, "pi", { round: -3_599_999 });
	await assert.rejects(
		storeCurrent(f, [...rows.slice(0, 3), expired]),
		/TEMPLATE_VALIDATION_ADOPTION_EXPIRED/u,
	);
	assert.deepEqual(entries(f), []);
});

test("a measurement symlink and a destination hard link are rejected without touching their targets", async (t) => {
	const f = fixture(t);
	const row = measured(f, "codex");
	const alias = join(f.measurementRoot, "symlinked-measurement");
	fs.symlinkSync(row.result.job.outputDirectory, alias);
	const aliased = {
		...row,
		result: {
			...row.result,
			job: { ...row.result.job, outputDirectory: alias },
		},
	};
	await assert.rejects(
		storeRetained(f, aliased),
		/PREFLIGHT_RESULT_FILE_INVALID/u,
	);
	assert.deepEqual(entries(f), []);
	const shared = record(f.measurementRoot, "unchanged", row.result.bytes);
	const key = capacityPath(row.result.profile.conformanceEvidenceHash);
	fs.mkdirSync(dirname(join(f.root, key)), { recursive: true, mode: 0o700 });
	fs.linkSync(shared, join(f.root, key));
	await assert.rejects(storeRetained(f, row), /PREFLIGHT_RESULT_FILE_INVALID/u);
	assert.deepEqual(fs.readFileSync(shared), row.result.bytes);
	assert.equal(fs.existsSync(join(f.root, f.key)), false);
});

test("an interruption at the profile rename preserves previously completed results and resumes (real file writes)", async (t) => {
	const f = fixture(t);
	const first = measured(f, "codex");
	await storeRetained(f, first);
	const saved = document(f);
	const second = measured(f, "claude");
	const originalRename = fs.renameSync;
	const mock = t.mock.method(fs, "renameSync", (from, to) => {
		if (to === join(f.root, f.key))
			throw Error("synthetic private write exception");
		return originalRename(from, to);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(storeRetained(f, second), {
			message: "PREFLIGHT_PROFILE_STORE_FAILED",
		});
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(document(f), saved);
	assert.deepEqual(
		fs.readFileSync(
			join(f.root, capacityPath(second.result.profile.conformanceEvidenceHash)),
		),
		second.result.bytes,
	);
	assert.ok(entries(f).every((name) => !name.includes(".preflight-profile-")));
	await storeRetained(f, second);
	assert.deepEqual(JSON.parse(document(f)).profiles, [
		first.result.profile,
		second.result.profile,
	]);
});

function sdkAuthority(
	original,
	row,
	candidateHash = digest(row.result.candidate),
) {
	const { sourceCommit, ...installation } = context;
	return {
		installation,
		originals: [
			{
				sourceSha: priorSha,
				profile: original.result.profile,
				receipt: original.result.bytes.toString("base64"),
			},
		],
		readValidation: () => row.result.validation,
		measurement: {
			modelId: row.result.job.modelId,
			configurationRevision: row.result.job.configurationRevision,
			attempts: () => [
				{
					origin: {
						validationId: JSON.parse(row.result.candidate).executionId,
					},
					terminal: {
						outcome: "passed",
						candidateSha256: candidateHash,
						capacitySha256: row.result.profile.conformanceEvidenceHash,
					},
				},
			],
			readCandidate: () => row.result.candidate,
		},
	};
}

test("same-source retained SDK accepts a different digest and reuses its qualified bytes", async (t) => {
	const f = fixture(t, true);
	const fresh = measured(f, "codex", { sdk: true });
	const later = measured(f, "codex", { round: 2, sdk: true });
	const oldSource = measured(f, "codex", { sdk: true, source: priorSha });
	const conflictingOriginal = measured(f, "codex", {
		sdk: true,
		source: priorSha,
		session: "acs",
	});
	const invalidInstallation = sdkAuthority(conflictingOriginal, fresh);
	invalidInstallation.originals = [];
	invalidInstallation.installation.namespace = "different-namespace";
	for (const [entry, overrides, message] of [
		[
			fresh,
			{ requiresHistoricalOriginal: true },
			"RETAINED_SDK_CAPACITY_INPUT_DRIFT",
		],
		[
			fresh,
			{ authority: sdkAuthority(conflictingOriginal, fresh) },
			"RETAINED_SDK_CAPACITY_INPUT_DRIFT",
		],
		[
			fresh,
			{ authority: invalidInstallation },
			"RETAINED_SDK_CAPACITY_INPUT_DRIFT",
		],
		[oldSource, {}, "TEMPLATE_CAPACITY_RECEIPT_MISMATCH"],
	]) {
		await assert.rejects(storeRetained(f, entry, overrides), { message });
		assert.deepEqual(entries(f), []);
	}
	const first = await storeRetained(f, fresh, {
		explicitCompute: true,
		replacePlanned: true,
	});
	assert.deepEqual(first.profiles, [fresh.result.profile]);
	assert.deepEqual(first.measurements, []);
	const readEvidence = (hash) =>
		fs.readFileSync(join(f.root, capacityPath(hash)));
	assert.ok(hasRetainedSdkCapacity(fresh.target, first.profiles, readEvidence));
	assert.deepEqual(
		readEvidence(fresh.result.profile.conformanceEvidenceHash),
		fresh.result.bytes,
	);
	const second = await storeRetained(f, later);
	assert.deepEqual(second.profiles, first.profiles);
	assert.equal(
		fs.existsSync(
			join(f.root, capacityPath(later.result.profile.conformanceEvidenceHash)),
		),
		false,
	);
});

test("retained SDK binds the trusted original, approved attempt and all three new receipts", async (t) => {
	const f = fixture(t, true);
	const original = measured(f, "codex", { source: priorSha, sdk: true });
	const first = measured(f, "codex", { round: 2, sdk: true });
	const second = measured(f, "codex", { round: 3, sdk: true });
	await assert.rejects(
		storeRetained(f, first, { requiresHistoricalOriginal: true }),
		/RETAINED_SDK_CAPACITY_INPUT_DRIFT/u,
	);
	const bad = sdkAuthority(original, first, "f".repeat(64));
	await assert.rejects(
		storeRetained(f, first, { authority: bad }),
		/RETAINED_SDK_CAPACITY_INPUT_DRIFT/u,
	);
	assert.deepEqual(entries(f), []);
	const authority = sdkAuthority(original, first);
	const adopted = await storeRetained(f, first, {
		authority,
		requiresHistoricalOriginal: true,
	});
	assert.deepEqual(adopted.profiles, [original.result.profile]);
	assert.ok(
		hasRetainedSdkCapacity(
			first.target,
			adopted.profiles,
			(hash) => fs.readFileSync(join(f.root, capacityPath(hash))),
			{ ...authority, measurements: adopted.measurements },
		),
	);
	const complete = await storeRetained(f, second, {
		authority: sdkAuthority(original, second),
	});
	assert.equal(complete.measurements.length, 1);
	assert.deepEqual(complete.profiles, [original.result.profile]);
	assert.equal(
		complete.measurements[0].measurementEvidenceHash,
		second.result.profile.conformanceEvidenceHash,
	);
	for (const row of [first, second]) {
		assert.deepEqual(
			fs.readFileSync(
				join(
					f.root,
					retainedSdkCandidateEvidencePath(digest(row.result.candidate)),
				),
			),
			row.result.candidate,
		);
		assert.deepEqual(
			fs.readFileSync(
				join(
					f.root,
					retainedSdkValidationEvidencePath(digest(row.result.validation)),
				),
			),
			row.result.validation,
		);
	}
	assert.deepEqual(
		fs.readFileSync(
			join(
				f.root,
				capacityPath(original.result.profile.conformanceEvidenceHash),
			),
		),
		original.result.bytes,
	);
});
