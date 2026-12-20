import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	pack,
	preflightCapacityInputSha256,
	profileKey,
} from "../deploy/ack/preflight-results.ts";
import {
	retainedSdkCandidateEvidencePath,
	retainedSdkCapacityPlan,
	retainedSdkValidationEvidencePath,
} from "../deploy/ack/retained-sdk-capacity.ts";
import { verifyTemplatePreflightLive } from "../deploy/ack/template-preflight-live.ts";
import { verifyTemplatePreflightMount } from "../deploy/ack/template-preflight-mount.ts";
import { piContainerResources } from "../packages/platform-core/src/workload-resource-configuration.ts";

const sourceSha = "a".repeat(40);
const namespace = "agent-infra";
const local = "PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID";
const missing = "RETAINED_SDK_CAPACITY_MISSING";

function fixture() {
	const target = { sourceSha };
	const profiles = Buffer.from(
		JSON.stringify({ schemaVersion: 1, sourceSha, profiles: [] }),
	);
	const counts = { sources: 0, capacity: 0, includes: 0, completed: 0 };
	const input = {
		kind: "sdk",
		plan: { current: target, retained: [{ ...target }, { ...target }] },
		sourceSha,
		manifest: "",
		results: {
			readProfiles() {
				counts.sources++;
				return profiles;
			},
			readCapacity() {
				counts.capacity++;
				assert.fail("formal validation should not read a capacity result");
			},
			authority: { kind: "same-source" },
		},
		protection: {
			kind: "protected-apply",
			sourceSha,
			ledger: {
				includes() {
					counts.includes++;
					return true;
				},
				completed(_target, results) {
					counts.completed++;
					assert.deepEqual(results.profiles, []);
					assert.deepEqual(results.measurements, []);
					return false;
				},
			},
		},
		mode: { kind: "live" },
	};
	return { input, counts };
}

function fixed(code) {
	return new RegExp(`^(?:Error: )?${code}$`);
}

test("an unselected SDK makes no reads even when invalid inputs are present", () => {
	const never = () => assert.fail("an SDK input was consulted");
	verifyTemplatePreflightMount({
		kind: "no-sdk",
		get mode() {
			return never();
		},
		get plan() {
			return never();
		},
		get results() {
			return never();
		},
		get protection() {
			return never();
		},
	});
});

test("protected Apply checks completion against one snapshot before other evidence", () => {
	const { input, counts } = fixture();
	assert.throws(() => verifyTemplatePreflightMount(input), fixed(missing));
	assert.deepEqual(counts, {
		sources: 1,
		capacity: 0,
		includes: 1,
		completed: 1,
	});
	input.protection.ledger.completed = () => true;
	input.protection.ledger.includes = () => true;
	input.results.readProfiles = () => {
		throw new Error("synthetic private profile path");
	};
	assert.throws(() => verifyTemplatePreflightMount(input), fixed(local));
});

test("an omitted proof state or incomplete or wrong-source protected ledger fails closed", () => {
	for (const [mutate, code] of [
		[
			(input) => {
				delete input.protection;
			},
			local,
		],
		[
			(input) => {
				delete input.protection.ledger;
			},
			missing,
		],
		[
			(input) => {
				delete input.protection.ledger.completed;
			},
			missing,
		],
		[
			(input) => {
				input.protection.sourceSha = "b".repeat(40);
			},
			local,
		],
		[
			(input) => {
				input.protection.ledger.includes = () => undefined;
			},
			local,
		],
		[
			(input) => {
				delete input.results.authority;
			},
			local,
		],
	]) {
		const { input, counts } = fixture();
		mutate(input);
		assert.throws(() => verifyTemplatePreflightMount(input), fixed(code));
		assert.equal(counts.capacity, 0);
	}
});

test("a mount rejection ends live verification before profile readback, file write, or Worker access", async (t) => {
	const { input } = fixture();
	const root = mkdtempSync(join(tmpdir(), "preflight-mount-stop-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const noRead = () => assert.fail("live procedure ran after mount failure");
	for (const output of [join(root, "ordinary.json"), undefined]) {
		await assert.rejects(
			verifyTemplatePreflightLive({
				namespace,
				ordinaryReadback: { required: false, output },
				verifyMount: () => verifyTemplatePreflightMount(input),
				readProfiles: noRead,
				workerReadback: { kubectl: noRead },
			}),
			fixed(missing),
		);
		if (output) assert.equal(existsSync(output), false);
	}
});

const digest = (char) => `sha256:${char.repeat(64)}`;
const sdkRepository = "registry.example.test/platform/agent-runtime-codex";
const workerDigest = digest("1");
const release = {
	source: { sha: sourceSha },
	manifests: {
		"templates-amd64": { images: { codex: { digest: digest("2") } } },
		"platform-amd64": { images: { platformWorker: { digest: workerDigest } } },
	},
};
const sdkBinding = (char) => ({
	templateId: "codex",
	driver: "codex",
	protocol: "openai-responses-v1",
	imageRepository: sdkRepository,
	imageDigest: digest(char),
	transport: "paseo-sdk-pod",
});
const releaseBinding = sdkBinding("2");
const retainedBinding = sdkBinding("3");
const workerBindings = [releaseBinding, retainedBinding];
const registry = {
	imagePullSecretName: "test-pull",
	currentTemplates: {
		codex: { repository: sdkRepository, digest: releaseBinding.imageDigest },
	},
	retainedTemplates: [retainedBinding],
	requiredRetainedTemplates: [retainedBinding],
};
const policy = {
	schemaVersion: 1,
	resourceProfileRef: "standard",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "test-storage",
};
const declaration = Buffer.from(JSON.stringify(policy));
const mountedProfile = "execution-capacity-profiles.json";
const encode = (input) => Buffer.from(input).toString("base64");
const profilesFile = (profiles) =>
	Buffer.from(JSON.stringify({ schemaVersion: 1, sourceSha, profiles }));

function workerConfiguration(bindings) {
	return [
		"const registry={endpoint:'https://registry.example.test',imageReferencePrefix:'platform'};",
		"const policy={imagePullSecretName:'test-pull'};",
		`const templateModelBindings=${JSON.stringify(bindings)};`,
		"export const workloadInput={registry,policy,templateModelBindings};",
	].join("\n");
}

function render(
	session,
	{
		bindings = workerBindings,
		profiles = [],
		retainBothComputes = true,
		profileArchive = profilesFile(profiles),
	} = {},
) {
	const values = {
		images: {
			worker: `registry.example.test/platform/platform-worker@${workerDigest}`,
		},
		agentWorkloadScheduling: { enabled: true, compute: "eci" },
		sessionRuntimeScheduling: {
			enabled: true,
			compute: session,
			retainBothComputes,
			manageAdmissionPolicy: true,
		},
		configuration: {
			enabled: true,
			api: { "configuration.mjs": encode("export {};") },
			worker: {
				"configuration.mjs": encode(workerConfiguration(bindings)),
				"session-capacity.json": encode(declaration),
				[mountedProfile]: encode(profileArchive),
			},
		},
	};
	const chart = fileURLToPath(new URL("../deploy/ack/chart", import.meta.url));
	const result = spawnSync(
		"helm",
		[
			"template",
			namespace,
			chart,
			"-n",
			namespace,
			"--kube-version",
			"1.36.0",
			"-f",
			"-",
		],
		{ encoding: "utf8", input: JSON.stringify(values) },
	);
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

const legacyInput = { namespace, release, releaseBinding, workerBindings };
const targetInput = { ...legacyInput, registry, declaration };
const targets = (plan) => [plan.current, ...plan.retained];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function measurement(target, patch = {}) {
	const { binding, policy, resourceConfigurationHash, sessionCompute } = target;
	const bytes = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			scope: "ack-runtime-capacity",
			sourceCommit: sourceSha,
			imageDigest: binding.imageDigest,
			transport: binding.transport,
			resourceConfigurationHash,
			sessionRuntimePlacement: policy.sessionRuntimePlacement,
			computeInstanceId: `${sessionCompute}-sample`,
			storageSize: policy.storageSize,
			storageClassName: policy.storageClassName,
			submittedAt: 5,
			completedAt: 10,
			maximumConcurrentExecutions: 1,
			terminalStatus: "completed",
			replyMatched: true,
			modelOperationCount: 1,
			observedResources: policy.resources,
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
			...patch,
		}),
	);
	return {
		bytes,
		profile: {
			schemaVersion: 1,
			imageDigest: binding.imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash,
			maximumConcurrentExecutions: 1,
			conformanceEvidenceHash: hash(bytes),
		},
	};
}

const capacityPath = (digest) => `evidence/capacity/${digest}.json`;

function sdkFixture(t, session, crossSource) {
	const plan = retainedSdkCapacityPlan({
		...targetInput,
		manifest: render(session),
	});
	const installation = {
		clusterUid: "synthetic-cluster",
		namespace,
		namespaceUid: "synthetic-namespace",
		installationId: "synthetic-installation",
	};
	const previousSource = "b".repeat(40);
	const all = new Map();
	const approved = new Map();
	const originals = [];
	const retainedSdkMeasurements = [];
	const profiles = targets(plan).map((target) => {
		const fresh = measurement(target);
		all.set(capacityPath(fresh.profile.conformanceEvidenceHash), fresh.bytes);
		if (
			!crossSource ||
			target.binding.imageDigest !== retainedBinding.imageDigest
		)
			return fresh.profile;
		const { profile, bytes } = measurement(target, {
			sourceCommit: previousSource,
		});
		originals.push({ sourceSha: previousSource, profile });
		all.set(capacityPath(profile.conformanceEvidenceHash), bytes);
		const executionId = `synthetic-${target.sessionCompute}`;
		const candidate = Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				sourceCommit: sourceSha,
				templateId: "codex",
				driver: "codex",
				status: "passed",
				imageDigest: retainedBinding.imageDigest,
				evidenceKind: "real-runtime-model",
				executionId,
				modelId: "fixture-model",
				configurationRevision: "fixture-config",
				validatedAt: 10,
			}),
		);
		const validation = Buffer.from(
			JSON.stringify({
				schemaVersion: 3,
				scope: "isolated-template-real-model",
				sourceCommit: sourceSha,
				validationTarget: { ...installation, sourceCommit: sourceSha },
				templateId: "codex",
				imageDigest: retainedBinding.imageDigest,
				terminalStatus: "completed",
				modelOperationCount: 1,
				transport: "paseo-sdk-pod",
				transportEvidence: "original-codex-driver-session",
				modelFactSource: "protected-driver-journal",
				executionId,
				modelId: "fixture-model",
				configurationRevision: "fixture-config",
				validatedAt: 10,
			}),
		);
		all.set(retainedSdkCandidateEvidencePath(hash(candidate)), candidate);
		all.set(retainedSdkValidationEvidencePath(hash(validation)), validation);
		retainedSdkMeasurements.push({
			originalEvidenceHash: profile.conformanceEvidenceHash,
			measurementEvidenceHash: fresh.profile.conformanceEvidenceHash,
			validationEvidenceHash: hash(validation),
		});
		approved.set(target.sessionCompute, {
			origin: { validationId: executionId },
			terminal: {
				outcome: "passed",
				capacitySha256: fresh.profile.conformanceEvidenceHash,
				candidateSha256: hash(candidate),
			},
		});
		return profile;
	});
	const profileArchive = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			sourceSha,
			profiles,
			retainedSdkMeasurements,
		}),
	);
	const manifest = render(session, { profileArchive });
	const events = [];
	const read = (key) => {
		events.push(key.split("/")[1]);
		return all.get(key);
	};
	const authority = {
		installation,
		originals,
		readValidation: (digest) => read(retainedSdkValidationEvidencePath(digest)),
		measurement: {
			modelId: "fixture-model",
			configurationRevision: "fixture-config",
			attempts: (target) => [approved.get(target.sessionCompute)],
			readCandidate: (digest) => read(retainedSdkCandidateEvidencePath(digest)),
		},
	};
	const directory = mkdtempSync(join(tmpdir(), "preflight-mount-snapshot-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const archiveFile = join(directory, "archive");
	const snapshot = {
		source: sourceSha,
		capacity: preflightCapacityInputSha256(declaration, plan.current.compute),
		codexOnly: true,
		files: {
			[profileKey]: encode(profileArchive),
			"api/template-validation-codex.json": encode("{}"),
			"evidence/template-validation/codex/preflight.json": encode("{}"),
			"evidence/template-validation/codex/candidate.json": encode("{}"),
			...Object.fromEntries(
				[...all].map(([key, bytes]) => [key, encode(bytes)]),
			),
		},
	};
	const save = (edited = snapshot) =>
		writeFileSync(archiveFile, pack(edited, []), { mode: 0o600 });
	save();
	const input = {
		kind: "sdk",
		plan,
		sourceSha,
		manifest,
		mode: {
			kind: "archive",
			archiveFile,
			capacityInputSha256: snapshot.capacity,
		},
		protection: { kind: "unprotected" },
		results: {
			readProfiles: () => {
				events.push("profiles");
				return profileArchive;
			},
			readCapacity: (digest) => read(capacityPath(digest)),
			authority: crossSource
				? { kind: "originals", read: () => authority }
				: { kind: "same-source" },
		},
	};
	return {
		input,
		authority,
		snapshot,
		save,
		events,
		directory,
		profileArchive,
		profiles,
	};
}

for (const session of ["eci", "acs"]) {
	test(`matches real ${session.toUpperCase()} mounted profiles and their protected original archive evidence`, (t) => {
		const { input, snapshot, save, events, profileArchive, profiles } =
			sdkFixture(t, session, true);
		const checked = [];
		input.protection = {
			kind: "protected-apply",
			sourceSha,
			ledger: {
				includes: (target) =>
					target.binding.imageDigest === retainedBinding.imageDigest,
				completed: (target, results) => {
					assert.deepEqual(results.profiles, profiles);
					assert.equal(results.measurements.length, 2);
					checked.push(target.sessionCompute);
					return true;
				},
			},
		};
		verifyTemplatePreflightMount(input);
		assert.deepEqual(checked.sort(), ["acs", "eci"]);
		assert.equal(events.filter((event) => event === "profiles").length, 1);
		const proof = input.protection;
		delete input.protection;
		assert.throws(() => verifyTemplatePreflightMount(input), fixed(local));
		input.protection = proof;
		assert(
			events.includes("capacity") &&
				events.includes("retained-sdk-validation") &&
				events.includes("retained-sdk-candidate"),
		);
		for (const category of [
			"capacity",
			"retained-sdk-validation",
			"retained-sdk-candidate",
		]) {
			const entry = Object.keys(snapshot.files).find((key) =>
				key.startsWith(`evidence/${category}/`),
			);
			save({
				...snapshot,
				files: { ...snapshot.files, [entry]: encode("{}") },
			});
			assert.throws(() => verifyTemplatePreflightMount(input), fixed(missing));
		}
		save({
			...snapshot,
			files: {
				...snapshot.files,
				[profileKey]: encode(
					Buffer.concat([profileArchive, Buffer.from("\n")]),
				),
			},
		});
		assert.throws(() => verifyTemplatePreflightMount(input), fixed(local));
		save();
		input.results.authority = { kind: "same-source" };
		assert.throws(() => verifyTemplatePreflightMount(input), fixed(missing));
	});
}

test("archive refuses wrong source, capacity digest, multiple snapshots and relative path", (t) => {
	const { input, save, snapshot } = sdkFixture(t, "eci", false);
	verifyTemplatePreflightMount(input);
	for (const variation of [
		{ source: "b".repeat(40) },
		{ capacity: "f".repeat(64) },
	]) {
		save({ ...snapshot, ...variation });
		assert.throws(() => verifyTemplatePreflightMount(input), fixed(local));
	}
	writeFileSync(
		input.mode.archiveFile,
		pack(snapshot, [], { ...snapshot, source: "b".repeat(40) }),
	);
	assert.throws(() => verifyTemplatePreflightMount(input), fixed(local));
	input.mode.archiveFile = "synthetic-relative";
	assert.throws(() => verifyTemplatePreflightMount(input), fixed(local));
});

test("live verification uses local evidence without requiring an archive", async (t) => {
	const { input, snapshot, directory, profiles } = sdkFixture(t, "acs", false);
	const output = join(directory, "ordinary.json");
	rmSync(input.mode.archiveFile);
	input.mode = { kind: "live" };
	const ingress =
		"apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: agent-infra-web\nspec:\n  ingressClassName: fixture\n";
	const result = await verifyTemplatePreflightLive({
		namespace,
		plan: {
			current: [input.plan.current],
			retained: input.plan.retained,
			resourceConfigurationHash: snapshot.capacity,
		},
		capacity: policy,
		sessionRuntimePlacement: input.plan.current.policy.sessionRuntimePlacement,
		ordinaryReadback: { required: true, output, manifest: ingress },
		verifyMount: () => verifyTemplatePreflightMount(input),
		readProfiles: () => profiles,
	});
	assert.deepEqual(result, { verifiedWorkers: [], missingRetained: [] });
	assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).profiles, profiles);
	assert(existsSync(output));
});

test("a changed formal compute, mounted profile bytes and ambiguous profiles retain original diagnostics", (t) => {
	const { input, profileArchive, profiles } = sdkFixture(t, "eci", false);
	input.mode = { kind: "live" };
	assert.throws(
		() =>
			verifyTemplatePreflightMount({
				...input,
				manifest: render("acs", { profileArchive }),
			}),
		fixed("RETAINED_SDK_CAPACITY_INPUT_DRIFT"),
	);
	assert.throws(
		() =>
			verifyTemplatePreflightMount({
				...input,
				manifest: render("eci", { profiles }),
			}),
		fixed("RETAINED_SDK_CAPACITY_MOUNT_DRIFT"),
	);
	const duplicate = profilesFile([...profiles, profiles[0]]);
	input.manifest = render("eci", { profileArchive: duplicate });
	input.results.readProfiles = () => duplicate;
	assert.throws(
		() => verifyTemplatePreflightMount(input),
		fixed("RETAINED_SDK_CAPACITY_AMBIGUOUS"),
	);
});
