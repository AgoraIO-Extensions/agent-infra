import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	readCodexWorkerTemplateBindings,
	workerConfigurationRecoveryBindings,
} from "../deploy/ack/configuration-source-preflight.ts";
import { measurementTupleKey } from "../deploy/ack/preflight-attempts.ts";
import {
	exportSnapshot,
	pack,
	parseStatus,
	preflightCapacityInputSha256,
	restore,
	unpack,
} from "../deploy/ack/preflight-results.ts";
import { projectProductionMeasurement } from "../deploy/ack/production-template-measurement.ts";
import {
	assertRetainedSdkCapacityMount,
	hasRetainedSdkCapacity,
	readRetainedSdkOriginals,
	retainedSdkCandidateEvidencePath,
	retainedSdkCapacityPlan,
	retainedSdkCapacityTargetKey,
	retainedSdkValidationEvidencePath,
} from "../deploy/ack/retained-sdk-capacity.ts";
import * as capacityEvidence from "../deploy/ack/retained-sdk-evidence.ts";
import { cacheResultReader } from "../deploy/ack/template-preflight-cache-inputs.ts";
import { cacheSdkAuthority } from "../deploy/ack/template-preflight-cache-ledger.ts";
import { groupRetainedCapacityOutcomes } from "../deploy/ack/workload-capacity.ts";
import {
	matchingWorkloadExecutionCapacityV1,
	piContainerResources,
} from "../packages/platform-core/src/workload-resource-configuration.ts";

const namespace = "agent-infra";

test("the SDK planning entry keeps the same evidence readers for existing consumers", () => {
	assert.equal(hasRetainedSdkCapacity, capacityEvidence.hasRetainedSdkCapacity);
	assert.equal(
		readRetainedSdkOriginals,
		capacityEvidence.readRetainedSdkOriginals,
	);
	assert.equal(
		retainedSdkCapacityTargetKey,
		capacityEvidence.retainedSdkCapacityTargetKey,
	);
	assert.equal(
		retainedSdkCandidateEvidencePath,
		capacityEvidence.retainedSdkCandidateEvidencePath,
	);
	assert.equal(
		retainedSdkValidationEvidencePath,
		capacityEvidence.retainedSdkValidationEvidencePath,
	);
});
const sourceSha = "a".repeat(40);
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
const nativeBinding = { ...sdkBinding("4"), transport: undefined };
const otherBinding = {
	templateId: "pi",
	driver: "pi",
	protocol: "anthropic-messages-v1",
	imageRepository: "registry.example.test/platform/agent-runtime-pi",
	imageDigest: digest("5"),
};
const workerBindings = [
	releaseBinding,
	retainedBinding,
	nativeBinding,
	otherBinding,
];
const registry = {
	imagePullSecretName: "test-pull",
	currentTemplates: {
		codex: { repository: sdkRepository, digest: releaseBinding.imageDigest },
	},
	retainedTemplates: [retainedBinding, nativeBinding],
	requiredRetainedTemplates: [retainedBinding, nativeBinding],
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
const profileKey = "execution-capacity-profiles.json";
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

test("production and recovery read the same immutable Worker template identities", () => {
	const configuration = workerConfiguration(workerBindings);
	const production = readCodexWorkerTemplateBindings(configuration);
	const recovery = workerConfigurationRecoveryBindings(configuration);
	assert.deepEqual(
		production,
		JSON.parse(
			JSON.stringify(
				workerBindings.filter(({ templateId }) => templateId === "codex"),
			),
		),
	);
	assert.deepEqual(
		recovery.codexTransports,
		new Map(
			production.map(({ imageDigest, transport }) => [imageDigest, transport]),
		),
	);
	assert.deepEqual(
		recovery.templateImages.get("pi"),
		new Set([otherBinding.imageDigest]),
	);
});

test("historical transport-only bindings stay readable while production requires full bindings", () => {
	const historical = workerBindings.map(
		({ templateId, imageDigest, transport }) => ({
			templateId,
			imageDigest,
			transport,
		}),
	);
	const configuration = workerConfiguration(historical);
	assert.deepEqual(
		workerConfigurationRecoveryBindings(configuration).codexTransports,
		new Map(
			historical
				.filter(({ templateId }) => templateId === "codex")
				.map(({ imageDigest, transport }) => [imageDigest, transport]),
		),
	);
	assert.throws(
		() => readCodexWorkerTemplateBindings(configuration),
		/CONFIG_TEMPLATE_DIGEST_MISMATCH/u,
	);
	const duplicateTransport = workerConfiguration(workerBindings).replace(
		'"transport":"paseo-sdk-pod"',
		'"transport":"paseo-sdk-pod","transport":"paseo-sdk-pod"',
	);
	for (const read of [
		workerConfigurationRecoveryBindings,
		readCodexWorkerTemplateBindings,
	]) {
		assert.throws(
			() => read(duplicateTransport),
			/CONFIG_TEMPLATE_DIGEST_MISMATCH/u,
		);
	}
});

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
				[profileKey]: encode(profileArchive),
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

function archiveResults(plan, measurements) {
	const profiles = measurements.map(({ profile }) => profile);
	const files = {
		"worker/execution-capacity-profiles.json": encode(profilesFile(profiles)),
		"api/template-validation-codex.json": encode("{}"),
		"evidence/template-validation/codex/preflight.json": encode("{}"),
		"evidence/template-validation/codex/candidate.json": encode("{}"),
	};
	for (const { profile, bytes } of measurements)
		files[`evidence/capacity/${profile.conformanceEvidenceHash}.json`] =
			encode(bytes);
	const snapshot = {
		source: sourceSha,
		codexOnly: true,
		capacity: preflightCapacityInputSha256(declaration, plan.current.compute),
		files,
	};
	const [restored] = unpack(pack(snapshot, []));
	const readEvidence = (hash) => {
		const data = restored.files[`evidence/capacity/${hash}.json`];
		return data && Buffer.from(data, "base64");
	};
	return {
		profiles,
		bytes: Buffer.from(
			restored.files["worker/execution-capacity-profiles.json"],
			"base64",
		),
		readEvidence,
	};
}

for (const session of ["eci", "acs"]) {
	test(`dual admission with default ${session} plans missing retained SDK capacity through production preflight`, () => {
		const manifest = render(session);
		const opposite = session === "eci" ? "acs" : "eci";
		const plan = retainedSdkCapacityPlan({ ...targetInput, manifest });
		const expected = [
			[releaseBinding.imageDigest, session],
			[releaseBinding.imageDigest, opposite],
			[retainedBinding.imageDigest, "eci"],
			[retainedBinding.imageDigest, "acs"],
		];
		assert.deepEqual(
			targets(plan).map(({ binding, sessionCompute }) => [
				binding.imageDigest,
				sessionCompute,
			]),
			expected,
		);

		// The legacy selection has the current SDK on both computes and the retained only on the default.
		const missing = plan.retained.find(
			(target) =>
				target.binding.imageDigest === retainedBinding.imageDigest &&
				target.sessionCompute === opposite,
		);
		const cached = archiveResults(
			plan,
			targets(plan)
				.filter((target) => target !== missing)
				.map((target) => measurement(target)),
		);
		const outstanding = targets(plan).filter(
			(target) =>
				!hasRetainedSdkCapacity(target, cached.profiles, cached.readEvidence),
		);
		const identity = {
			clusterUid: "sample-cluster",
			namespaceUid: "sample-namespace",
			installationId: "sample-installation",
		};
		const projected = outstanding.map((target) =>
			projectProductionMeasurement(
				{
					...target.binding,
					sourceCommit: target.sourceSha,
					sessionRuntimePlacement: target.policy.sessionRuntimePlacement,
					configurationRevision: "sample-config",
					runtimeConfigVersion: "sample-runtime",
					modelId: "sample-model",
					modelOptionId: "sample-option",
					reasoningLevel: "medium",
					approvedRelayOrigin: "https://relay.example.test",
				},
				identity,
				target.policy,
				target.compute.agent,
			),
		);
		const status = parseStatus(
			JSON.stringify({
				current: true,
				retained: false,
				sameInstallation: true,
				releaseScoped: true,
				capacityInputSha256: preflightCapacityInputSha256(
					declaration,
					plan.current.compute,
				),
				files: {},
				protectedToolProtocolVersion: 1,
				measurementTuples: projected,
			}),
		);
		assert.equal(status.measurementTuples.length, 1);
		const [tuple] = status.measurementTuples;
		assert.deepEqual(
			[
				tuple.appSource,
				tuple.installationId,
				tuple.imageDigest,
				tuple.transport,
				tuple.sessionCompute,
			],
			[
				sourceSha,
				identity.installationId,
				retainedBinding.imageDigest,
				"paseo-sdk-pod",
				opposite,
			],
		);
		assert.match(measurementTupleKey(tuple), /^[a-f0-9]{64}$/u);
		assert.notEqual(
			measurementTupleKey(tuple),
			measurementTupleKey({ ...tuple, installationId: "another-installation" }),
		);

		const formal = archiveResults(plan, [
			...outstanding.map((target) => measurement(target)),
			...targets(plan)
				.filter((target) => target !== missing)
				.map((target) => measurement(target)),
		]);
		const retainedProfile = matchingWorkloadExecutionCapacityV1(
			{ policy: missing.policy, executionCapacityProfiles: formal.profiles },
			retainedBinding.imageDigest,
			[policy.resourceProfileRef],
		);
		assert.equal(
			retainedProfile.conformanceEvidenceHash,
			measurement(missing).profile.conformanceEvidenceHash,
		);
		assertRetainedSdkCapacityMount(
			plan,
			render(session, { profiles: formal.profiles }),
			formal.readEvidence,
			formal.bytes,
		);
		assert.throws(
			() =>
				assertRetainedSdkCapacityMount(
					plan,
					render(session, { profiles: cached.profiles }),
					cached.readEvidence,
					cached.bytes,
				),
			/RETAINED_SDK_CAPACITY_MISSING/u,
		);
		assert.throws(
			() =>
				assertRetainedSdkCapacityMount(
					plan,
					render(session, { profiles: cached.profiles }),
					formal.readEvidence,
					formal.bytes,
				),
			/RETAINED_SDK_CAPACITY_MOUNT_DRIFT/u,
		);
	});
}

test("only immutable, approved Codex SDK Worker bindings add dual targets", () => {
	const manifest = render("eci");
	for (const patch of [
		{ workerBindings: workerBindings.filter((row) => row !== retainedBinding) },
		{
			workerBindings: workerBindings.map((row) =>
				row === retainedBinding ? { ...row, transport: undefined } : row,
			),
		},
		{
			registry: {
				...registry,
				retainedTemplates: [nativeBinding],
				requiredRetainedTemplates: [nativeBinding],
			},
		},
		{
			declaration: Buffer.from(
				JSON.stringify({ ...policy, storageSize: "30Gi" }),
			),
		},
	])
		assert.throws(
			() => retainedSdkCapacityPlan({ ...targetInput, manifest, ...patch }),
			/RETAINED_SDK_CAPACITY_INPUT_DRIFT/u,
		);
	assert.equal(
		retainedSdkCapacityPlan({
			...targetInput,
			manifest: render("eci", { retainBothComputes: false }),
		}),
		undefined,
	);
	const plan = retainedSdkCapacityPlan({ ...targetInput, manifest });
	assert.throws(
		() =>
			assertRetainedSdkCapacityMount(
				plan,
				render("acs"),
				() => undefined,
				profilesFile([]),
			),
		/RETAINED_SDK_CAPACITY_INPUT_DRIFT/u,
	);
});

test("wrong App, compute, resource, transport, budget and changed evidence never qualify a retained profile", () => {
	const plan = retainedSdkCapacityPlan({
		...targetInput,
		manifest: render("eci"),
	});
	const target = plan.retained.at(-1);
	for (const patch of [
		{ sourceCommit: "b".repeat(40) },
		{ imageDigest: releaseBinding.imageDigest },
		{ transport: undefined },
		{ computeInstanceId: "eci-sample" },
		{ resourceConfigurationHash: "0".repeat(64) },
		{ maximumConcurrentExecutions: 2 },
		{ modelOperationCount: 0 },
		{
			observedResources: {
				...policy.resources,
				requests: { ...policy.resources.requests, memory: "32Mi" },
			},
		},
	]) {
		const { profile, bytes } = measurement(target, patch);
		assert.equal(
			hasRetainedSdkCapacity(target, [profile], () => bytes),
			false,
		);
	}
	const { profile, bytes } = measurement(target);
	assert.equal(
		hasRetainedSdkCapacity(target, [profile], () => bytes),
		true,
	);
	assert.equal(
		hasRetainedSdkCapacity(
			target,
			[{ ...profile, maximumConcurrentExecutions: 2 }],
			() => bytes,
		),
		false,
	);
	assert.equal(
		hasRetainedSdkCapacity(target, [profile], () =>
			Buffer.concat([bytes, Buffer.from(" ")]),
		),
		false,
	);
	assert.throws(
		() => hasRetainedSdkCapacity(target, [profile, profile], () => bytes),
		/RETAINED_SDK_CAPACITY_AMBIGUOUS/u,
	);
});

test("retained SDK mount keeps the original profile and verifies separate selected App evidence", (t) => {
	const plan = retainedSdkCapacityPlan({
		...targetInput,
		manifest: render("eci"),
	});
	const originalSource = "b".repeat(40);
	const installation = {
		clusterUid: "sample-cluster",
		namespace,
		namespaceUid: "sample-namespace",
		installationId: "sample-installation",
	};
	const retained = plan.retained.filter(
		({ binding }) => binding.imageDigest === retainedBinding.imageDigest,
	);
	const current = targets(plan)
		.filter((target) => !retained.includes(target))
		.map((target) => measurement(target));
	const originals = retained.map((target) =>
		measurement(target, { sourceCommit: originalSource }),
	);
	const selectedAppMeasurements = retained.map((target) =>
		measurement(target, { completedAt: 11 }),
	);
	const bytes = new Map(
		[...current, ...originals, ...selectedAppMeasurements].map(
			({ profile, bytes }) => [profile.conformanceEvidenceHash, bytes],
		),
	);
	const validationReceipts = retained.map((target) =>
		Buffer.from(
			JSON.stringify({
				schemaVersion: 3,
				scope: "isolated-template-real-model",
				templateId: "codex",
				imageDigest: retainedBinding.imageDigest,
				sourceCommit: sourceSha,
				executionId: `sample-${target.sessionCompute}`,
				validationTarget: { ...installation, sourceCommit: sourceSha },
				terminalStatus: "completed",
				validatedAt: 11,
				modelId: "fixture-model",
				configurationRevision: "fixture-config",
				modelFactSource: "protected-driver-journal",
				modelOperationCount: 1,
				transport: "paseo-sdk-pod",
				transportEvidence: "original-codex-driver-session",
			}),
		),
	);
	const candidates = validationReceipts.map((bytes) => {
		const receipt = JSON.parse(bytes);
		return Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				templateId: receipt.templateId,
				driver: "codex",
				imageDigest: receipt.imageDigest,
				sourceCommit: receipt.sourceCommit,
				executionId: receipt.executionId,
				modelId: receipt.modelId,
				configurationRevision: receipt.configurationRevision,
				validatedAt: receipt.validatedAt,
				evidenceKind: "real-runtime-model",
				status: "passed",
			}),
		);
	});
	const records = originals.map(({ profile }, i) => ({
		originalEvidenceHash: profile.conformanceEvidenceHash,
		measurementEvidenceHash:
			selectedAppMeasurements[i].profile.conformanceEvidenceHash,
		validationEvidenceHash: hash(validationReceipts[i]),
	}));
	const profiles = [...current, ...originals].map(({ profile }) => profile);
	const profileArchive = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			sourceSha,
			profiles,
			retainedSdkMeasurements: records,
		}),
	);
	const manifest = render("eci", { profileArchive });
	const files = {
		"worker/execution-capacity-profiles.json": encode(profileArchive),
		"api/template-validation-codex.json": encode("{}"),
		"evidence/template-validation/codex/candidate.json": encode("{}"),
		"evidence/template-validation/codex/preflight.json": encode("{}"),
		...Object.fromEntries(
			[...bytes].map(([hash, bytes]) => [
				`evidence/capacity/${hash}.json`,
				encode(bytes),
			]),
		),
		...Object.fromEntries(
			candidates.map((bytes) => [
				retainedSdkCandidateEvidencePath(hash(bytes)),
				encode(bytes),
			]),
		),
		...Object.fromEntries(
			validationReceipts.map((bytes) => [
				retainedSdkValidationEvidencePath(hash(bytes)),
				encode(bytes),
			]),
		),
	};
	const snapshot = {
		source: sourceSha,
		capacity: hash(declaration),
		codexOnly: true,
		files,
	};
	const temp = mkdtempSync(join(tmpdir(), "retained-sdk-archive-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	restore(temp, sourceSha, true, unpack(pack(snapshot, []))[0]);
	const status = {
		sameInstallation: true,
		current: true,
		retained: true,
		releaseScoped: true,
		codexOnly: true,
		capacityInputSha256: snapshot.capacity,
		files: Object.fromEntries(
			Object.keys(files).map((key) => [
				key,
				/^evidence\/(?:capacity|retained-sdk-validation|retained-sdk-candidate)\//u.test(
					key,
				)
					? key
					: `release-config/${sourceSha}/${key}`,
			]),
		),
	};
	assert.deepEqual(exportSnapshot(temp, sourceSha, status), snapshot);
	const authority = {
		installation,
		measurement: {
			modelId: "fixture-model",
			configurationRevision: "fixture-config",
			readCandidate: (hash) =>
				readFileSync(join(temp, retainedSdkCandidateEvidencePath(hash))),
			attempts: (target) => {
				const index = retained.findIndex(
					(row) => row.sessionCompute === target.sessionCompute,
				);
				const record = records[index];
				return [
					{
						origin: { validationId: `sample-${target.sessionCompute}` },
						terminal: {
							outcome: "passed",
							capacitySha256: record.measurementEvidenceHash,
							candidateSha256: hash(candidates[index]),
						},
					},
				];
			},
		},
		originals: originals.map(({ profile }) => ({
			sourceSha: originalSource,
			profile,
		})),
		readValidation: (hash) =>
			readFileSync(join(temp, retainedSdkValidationEvidencePath(hash))),
	};
	const readEvidence = (hash) =>
		readFileSync(join(temp, "evidence", "capacity", hash + ".json"));
	const originalsFile = join(temp, "originals.json");
	const originalInput = {
		schemaVersion: 1,
		selectedSource: sourceSha,
		revision: 1,
		archiveSha256: hash(profileArchive),
		installation,
		originals: originals.map(({ profile, bytes }) => ({
			sourceSha: originalSource,
			profile,
			receipt: encode(bytes),
		})),
	};
	writeFileSync(originalsFile, JSON.stringify(originalInput), { mode: 0o600 });
	const variable = "AGENT_INFRA_RETAINED_SDK_ORIGINALS_FILE";
	const previous = process.env[variable];
	process.env[variable] = originalsFile;
	t.after(() => {
		if (previous === undefined) delete process.env[variable];
		else process.env[variable] = previous;
	});
	const input = {
		context: { ...installation, sourceCommit: sourceSha },
		secrets: temp,
		sdkPlan: plan,
		sdk: {
			readRetainedSdkOriginals,
			retainedSdkValidationEvidencePath,
			retainedSdkCandidateEvidencePath,
		},
		settings: () => ({
			templates: {
				codex: {
					modelId: "fixture-model",
					configurationRevision: "fixture-config",
				},
			},
		}),
	};
	const candidatePaths = new Set();
	const resolved = cacheSdkAuthority(
		input,
		{ attempts: authority.measurement.attempts },
		cacheResultReader(temp),
		(path) => candidatePaths.add(path),
	);
	for (const target of retained) {
		assert.equal(
			hasRetainedSdkCapacity(target, profiles, readEvidence, {
				...resolved,
				measurements: records,
			}),
			true,
		);
	}
	assert.deepEqual(
		candidatePaths,
		new Set(
			candidates.map((bytes) => retainedSdkCandidateEvidencePath(hash(bytes))),
		),
	);
	writeFileSync(
		originalsFile,
		JSON.stringify({ ...originalInput, selectedSource: originalSource }),
	);
	assert.throws(
		() =>
			cacheSdkAuthority(
				input,
				{ attempts: authority.measurement.attempts },
				cacheResultReader(temp),
				() => {},
			),
		/RETAINED_SDK_CAPACITY_INPUT_DRIFT/u,
	);
	assertRetainedSdkCapacityMount(
		plan,
		manifest,
		readEvidence,
		profileArchive,
		authority,
	);
	assert.throws(
		() =>
			assertRetainedSdkCapacityMount(
				plan,
				manifest,
				readEvidence,
				profileArchive,
			),
		/RETAINED_SDK_CAPACITY_MISSING/u,
	);
	assert.throws(
		() =>
			assertRetainedSdkCapacityMount(
				plan,
				manifest,
				readEvidence,
				profileArchive,
				{
					...authority,
					installation: {
						...installation,
						installationId: "another-installation",
					},
				},
			),
		/RETAINED_SDK_CAPACITY_MISSING/u,
	);
	assert.throws(
		() =>
			assertRetainedSdkCapacityMount(
				plan,
				manifest,
				readEvidence,
				profileArchive,
				{
					...authority,
					originals: [],
				},
			),
		/RETAINED_SDK_CAPACITY_MISSING/u,
	);
	const withEvidence = (profiles, records) =>
		Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				sourceSha,
				profiles,
				retainedSdkMeasurements: records,
			}),
		);
	const oneOriginal = withEvidence(
		[...current, originals[0], selectedAppMeasurements[1]].map(
			({ profile }) => profile,
		),
		records.slice(0, 1),
	);
	assert.throws(
		() =>
			assertRetainedSdkCapacityMount(
				plan,
				render("eci", { profileArchive: oneOriginal }),
				readEvidence,
				oneOriginal,
				{ ...authority, originals: authority.originals.slice(0, 1) },
			),
		/RETAINED_SDK_CAPACITY_MISSING/u,
	);
	for (const patch of [
		{ modelId: "another-model" },
		{ configurationRevision: "old-config" },
		{ modelFactSource: "unverified-sample" },
	]) {
		const changed = Buffer.from(
			JSON.stringify({ ...JSON.parse(validationReceipts[0]), ...patch }),
		);
		const changedHash = hash(changed);
		const changedArchive = withEvidence(profiles, [
			{ ...records[0], validationEvidenceHash: changedHash },
			records[1],
		]);
		assert.throws(
			() =>
				assertRetainedSdkCapacityMount(
					plan,
					render("eci", { profileArchive: changedArchive }),
					readEvidence,
					changedArchive,
					{
						...authority,
						readValidation: (hash) =>
							hash === changedHash ? changed : authority.readValidation(hash),
					},
				),
			/RETAINED_SDK_CAPACITY_MISSING/u,
		);
	}
	const swapped = records.map((record, index) => ({
		...record,
		validationEvidenceHash: records[1 - index].validationEvidenceHash,
	}));
	const swappedArchive = withEvidence(profiles, swapped);
	assert.throws(
		() =>
			assertRetainedSdkCapacityMount(
				plan,
				render("eci", { profileArchive: swappedArchive }),
				readEvidence,
				swappedArchive,
				authority,
			),
		/RETAINED_SDK_CAPACITY_MISSING/u,
	);
	for (const target of retained) {
		assert.equal(
			hasRetainedSdkCapacity(target, profiles, readEvidence, {
				...authority,
				measurements: records,
			}),
			true,
		);
		assert.equal(
			hasRetainedSdkCapacity(target, profiles, readEvidence, {
				...authority,
				measurements: swapped,
			}),
			false,
		);
	}
	for (const original of originals) {
		const target = retained.find(
			(row) =>
				row.resourceConfigurationHash ===
				original.profile.resourceConfigurationHash,
		);
		assert.deepEqual(
			matchingWorkloadExecutionCapacityV1(
				{ policy: target.policy, executionCapacityProfiles: profiles },
				retainedBinding.imageDigest,
				[policy.resourceProfileRef],
			),
			original.profile,
		);
	}
});

test("formal mounts require flat receipts with valid measurement timestamps", async (t) => {
	const plan = retainedSdkCapacityPlan({
		...targetInput,
		manifest: render("eci"),
	});
	const target = plan.retained.find(
		({ binding, sessionCompute }) =>
			binding.imageDigest === retainedBinding.imageDigest &&
			sessionCompute === "acs",
	);
	const original = measurement(target);
	const receipt = JSON.parse(original.bytes);
	const future = { ...receipt, completedAt: Date.now() + 600_000 };
	const measurements = targets(plan)
		.filter((item) => item !== target)
		.map((item) => measurement(item));

	for (const [name, evidence] of Object.entries({
		"future completion": future,
		"future nested completion with an earlier outer timestamp": {
			receipt: future,
			completedAt: 10,
		},
		"future nested completion with a null outer timestamp": {
			receipt: future,
			completedAt: null,
		},
		"valid nested completion": { receipt, completedAt: 10 },
		"null receipt property": { ...receipt, receipt: null },
		"string completion": { ...receipt, completedAt: "10" },
		"null completion": { ...receipt, completedAt: null },
		"missing completion": { ...receipt, completedAt: undefined },
		"string submission": { ...receipt, submittedAt: "5" },
		"negative submission": { ...receipt, submittedAt: -1 },
		"submission after completion": { ...receipt, submittedAt: 20 },
		"non-object receipt": [receipt],
	})) {
		await t.test(name, () => {
			const bytes = Buffer.from(JSON.stringify(evidence));
			const profile = {
				...original.profile,
				conformanceEvidenceHash: hash(bytes),
			};
			const archive = archiveResults(plan, [
				...measurements,
				{ bytes, profile },
			]);
			assert.throws(
				() =>
					assertRetainedSdkCapacityMount(
						plan,
						render("eci", { profiles: archive.profiles }),
						archive.readEvidence,
						archive.bytes,
					),
				/RETAINED_SDK_CAPACITY_MISSING/u,
			);
			assert.equal(
				hasRetainedSdkCapacity(target, archive.profiles, archive.readEvidence),
				false,
			);
		});
	}
});

test("retained measurement reports keep outcomes for a shared digest on separate computes", () => {
	const plan = retainedSdkCapacityPlan({
		...targetInput,
		manifest: render("eci"),
	});
	const outcomes = new Map(
		plan.retained.map((target) => [
			retainedSdkCapacityTargetKey(target),
			target.sessionCompute,
		]),
	);
	const groups = groupRetainedCapacityOutcomes(
		plan.retained,
		outcomes,
		retainedSdkCapacityTargetKey,
	);
	assert.equal(groups.length, 2);
	assert.deepEqual(
		groups
			.map((group) => group.outcomes.get(retainedBinding.imageDigest))
			.sort(),
		["acs", "eci"],
	);
});
