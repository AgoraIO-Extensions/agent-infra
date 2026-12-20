import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { pack, profileKey, unpack } from "../deploy/ack/preflight-results.ts";
import {
	failureCode,
	parseTemplateModelBindings,
	readRetainedCapacityResults,
	retainedCapacityReceipt,
	retainedFailureLine,
	selectRetainedCapacityMeasurements,
	templateValidationRejections,
	unknownFailureCode,
	unknownReleaseFailureCode,
	verifyRetainedMeasurement,
} from "../deploy/ack/retained-capacity.ts";
import { runRetainedTasks } from "../deploy/ack/retained-preflight-scheduler.ts";
import { stepErrorCodes } from "../deploy/ack/step-error-codes.ts";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const digest = (n: number) => `sha256:${String(n).padStart(2, "0").repeat(32)}`;
const published = "published.example/agent-runtime-codex";
const mirrored = "mirror.example/agent-runtime-codex";
const codex = {
	templateId: "codex",
	imageRepository: mirrored,
	imageDigest: digest(12),
	driver: "codex",
	protocol: "openai-responses-v1",
	transport: "paseo-sdk-pod",
};
const templateRepositories = { codex: mirrored };
const moduleText = (bindings: unknown[]) =>
	`const templateModelBindings=${JSON.stringify(bindings)};\n`;

test("reads the retained bindings for the exact selected pull repository", () => {
	assert.deepEqual(
		parseTemplateModelBindings(moduleText([codex]), templateRepositories),
		[codex],
	);
	assert.deepEqual(
		parseTemplateModelBindings(
			moduleText([codex, null]),
			templateRepositories,
			"codex",
		),
		[codex],
	);
	for (const invalid of [
		{ ...codex, imageRepository: published },
		{ ...codex, driver: "acp" },
		{ ...codex, protocol: "foreign" },
		{ ...codex, transport: "" },
		{ ...codex, imageDigest: "unbound" },
		{ ...codex, extra: true },
		null,
	]) {
		assert.throws(
			() =>
				parseTemplateModelBindings(moduleText([invalid]), templateRepositories),
			{
				message: "RETAINED_BINDING_INVALID",
			},
		);
	}
	assert.throws(
		() =>
			parseTemplateModelBindings(
				moduleText([codex, codex]),
				templateRepositories,
			),
		{
			message: "RETAINED_BINDING_INVALID",
		},
	);
	for (const malformed of [
		"const other=[];",
		"const templateModelBindings=[\n];",
		"const templateModelBindings=[private];",
		moduleText([]),
	]) {
		assert.throws(
			() => parseTemplateModelBindings(malformed, templateRepositories),
			{
				message: "RETAINED_BINDINGS_UNREADABLE",
			},
		);
	}
});

const source = "a".repeat(40);
const policy = {
	resourceProfileRef: "fixture-standard",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "512Mi" },
	},
};
const retained = {
	binding: { templateId: "claude", imageDigest: digest(20) },
	policy,
	resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
};
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const capacityEvidence = bytes({
	schemaVersion: 1,
	scope: "ack-runtime-capacity",
	imageDigest: retained.binding.imageDigest,
	maximumConcurrentExecutions: 1,
	terminalStatus: "completed",
	replyMatched: true,
	submittedAt: 20,
	completedAt: 30,
	modelOperationCount: 1,
	observedResources: policy.resources,
});
const evidenceHash = createHash("sha256")
	.update(capacityEvidence)
	.digest("hex");
const profile = {
	schemaVersion: 1,
	imageDigest: retained.binding.imageDigest,
	resourceProfileRef: policy.resourceProfileRef,
	resourceConfigurationHash: retained.resourceConfigurationHash,
	maximumConcurrentExecutions: 1,
	conformanceEvidenceHash: evidenceHash,
};
const evidenceKey = `evidence/capacity/${evidenceHash}.json`;

function legacyArchive(
	profiles: readonly unknown[] = [profile],
	evidence = capacityEvidence,
	extra: object = {},
) {
	const files: Record<string, string> = {
		[profileKey]: bytes({ schemaVersion: 1, profiles, ...extra }).toString(
			"base64",
		),
		[evidenceKey]: evidence.toString("base64"),
	};
	for (const id of ["codex", "claude", "opencode", "pi"])
		for (const path of [
			`api/template-validation-${id}.json`,
			`evidence/template-validation/${id}/preflight.json`,
			`evidence/template-validation/${id}/candidate.json`,
		])
			files[path] = bytes({}).toString("base64");
	const encoded = gzipSync(
		bytes([{ source, capacity: "b".repeat(64), files }]),
	).toString("base64");
	return unpack(encoded)[0];
}

test("distinguishes malformed retained profile JSON from invalid profiles without exposing the input", () => {
	const canary = "SYNTHETIC_PRIVATE_PROFILE_TEXT";
	const archive = legacyArchive();
	assert.ok(archive);
	for (const { document, code, syntaxError } of [
		{
			document: `{"profiles":[${canary}`,
			code: "DEPLOYMENT_JSON_INVALID",
			syntaxError: true,
		},
		{
			document: JSON.stringify({ schemaVersion: 2, profiles: [], canary }),
			code: "CAPACITY_PROFILES_INVALID",
			syntaxError: false,
		},
		{
			document: JSON.stringify({ schemaVersion: 1, profiles: { canary } }),
			code: "CAPACITY_PROFILES_INVALID",
			syntaxError: false,
		},
	]) {
		const [snapshot] = unpack(
			pack(
				{
					...archive,
					files: {
						...archive.files,
						[profileKey]: Buffer.from(document).toString("base64"),
					},
				},
				[],
			),
		);
		assert.ok(snapshot);
		assert.throws(
			() => readRetainedCapacityResults(snapshot),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal(error.message, code);
				assert.equal(error instanceof SyntaxError, syntaxError);
				assert.equal(error.cause, undefined);
				assert.ok(!error.stack?.includes(canary));
				assert.deepEqual(
					stepErrorCodes(`template-preflight: ${error.message}`),
					[code],
				);
				return true;
			},
		);
	}
});

test("reuses a matching legacy profile and schedules only digests without valid capacity evidence", async () => {
	const missing = {
		...retained,
		binding: { ...retained.binding, imageDigest: digest(21) },
	};
	const results = readRetainedCapacityResults(legacyArchive());
	const base = { selectedSource: source, sameInstallation: true, results };
	const calls: string[] = [];
	const targets = selectRetainedCapacityMeasurements({
		...base,
		targets: [retained],
	});
	assert.deepEqual(targets, []);
	const run = (targets: (typeof retained)[]) =>
		runRetainedTasks(targets, 2, ({ binding }) => {
			calls.push(binding.imageDigest);
			return { stopAdmission: false };
		});
	await run(targets);
	assert.deepEqual(calls, []);
	await run(
		selectRetainedCapacityMeasurements({
			...base,
			targets: [retained, missing],
		}),
	);
	assert.deepEqual(calls, [missing.binding.imageDigest]);
});

test("requires fresh measurements for drifted, ambiguous, missing or foreign capacity evidence", () => {
	const select = (
		snapshot: ReturnType<typeof legacyArchive> | undefined,
		sameInstallation = true,
		forceLegacy = false,
	) =>
		selectRetainedCapacityMeasurements({
			targets: [retained],
			results: readRetainedCapacityResults(snapshot),
			selectedSource: source,
			sameInstallation,
			forceLegacy,
		});
	for (const archive of [
		legacyArchive([{ ...profile, resourceConfigurationHash: "f".repeat(64) }]),
		legacyArchive([{ ...profile, resourceProfileRef: "foreign" }]),
		legacyArchive([profile, profile]),
		legacyArchive([{ ...profile, conformanceEvidenceHash: "f".repeat(64) }]),
		legacyArchive([profile], bytes({ canary: "synthetic" })),
		undefined,
	])
		assert.deepEqual(select(archive), [retained]);
	assert.deepEqual(select(legacyArchive(), false), [retained]);
	assert.deepEqual(select(legacyArchive(), true, true), [retained]);
	assert.throws(
		() =>
			select(
				legacyArchive([profile], capacityEvidence, {
					retainedSdkMeasurements: [
						{
							originalEvidenceHash: evidenceHash,
							measurementEvidenceHash: "c".repeat(64),
							validationEvidenceHash: "d".repeat(64),
						},
					],
				}),
			),
		{ message: "RETAINED_SDK_CAPACITY_INPUT_DRIFT" },
	);
});

const context = {
	sourceCommit: source,
	namespace: "fixture",
	namespaceUid: "ns-uid",
	clusterUid: "cluster-uid",
	installationId: "installation-id",
};
const owner = "0123abcd-1111-2222-3333-444455556666";
const ownedKinds = [
	"Pod",
	"Secret",
	"PersistentVolumeClaim",
	"NetworkPolicy",
	"ServiceAccount",
];

function measurement(templateId = "claude", codexExecutor = false) {
	const imageDigest = digest(21);
	const name = codexExecutor
		? `sandbox-preflight-${owner}`
		: `ack-preflight-${templateId}-${owner.slice(0, 8)}`;
	return {
		templateId,
		imageDigest,
		sourceSha: source,
		context,
		codexExecutor,
		parseTarget: (value: unknown) =>
			value &&
			typeof value === "object" &&
			JSON.stringify(Object.keys(value).sort()) ===
				JSON.stringify(Object.keys(context).sort())
				? { success: true as const, data: value as typeof context }
				: { success: false as const },
		measured: {
			scope: "ack-runtime-capacity",
			sourceCommit: source,
			imageDigest,
			completedAt: 5,
			modelOperationCount: 2,
		},
		preflight: {
			schemaVersion: 2,
			scope: "isolated-template-real-model",
			templateId,
			sourceCommit: source,
			imageDigest,
			terminalStatus: "completed",
			validatedAt: 5,
			modelOperationCount: 2,
			validationTarget: { ...context },
		},
		owned: {
			schemaVersion: 1,
			kind: "ack-template-owned-resources",
			templateId,
			sourceCommit: source,
			imageDigest,
			namespace: context.namespace,
			owner,
			resources: ownedKinds.map((kind, index) => ({
				kind,
				name,
				uid: `uid-${index}`,
				state: index % 2 ? "absent" : "deleted",
			})),
		},
	};
}

test("accepts original V2 native, executor and V3 retained Codex SDK measurements", () => {
	verifyRetainedMeasurement(measurement());
	verifyRetainedMeasurement(measurement("codex", true));
	const sdk = measurement("codex");
	verifyRetainedMeasurement({
		...sdk,
		transport: "paseo-sdk-pod",
		measured: { ...sdk.measured, transport: "paseo-sdk-pod" },
		preflight: {
			...sdk.preflight,
			schemaVersion: 3,
			transport: "paseo-sdk-pod",
			transportEvidence: "original-codex-driver-session",
			executionId: "fixture-execution",
		},
	});
});

test("rejects mismatched identity, transport or incomplete temporary-resource cleanup with a fixed code", () => {
	const m = measurement();
	const sdk = measurement("codex");
	for (const changed of [
		{ ...m, measured: { ...m.measured, completedAt: 6 } },
		{ ...m, measured: { ...m.measured, imageDigest: digest(22) } },
		{ ...m, preflight: { ...m.preflight, modelOperationCount: 3 } },
		{ ...m, preflight: { ...m.preflight, terminalStatus: "failed" } },
		{
			...m,
			preflight: {
				...m.preflight,
				validationTarget: { ...context, namespaceUid: "another" },
			},
		},
		{
			...m,
			preflight: {
				...m.preflight,
				validationTarget: { ...context, templateId: "claude" },
			},
		},
		{
			...sdk,
			transport: "paseo-sdk-pod",
			measured: { ...sdk.measured, transport: "paseo-sdk-pod" },
			preflight: {
				...sdk.preflight,
				schemaVersion: 3,
				transport: "paseo-sdk-pod",
				transportEvidence: "original-pi-driver-session",
				executionId: "fixture-execution",
			},
		},
		{ ...m, owned: { ...m.owned, owner: "synthetic-private" } },
		{ ...m, owned: { ...m.owned, resources: m.owned.resources.slice(1) } },
		{
			...m,
			owned: {
				...m.owned,
				resources: m.owned.resources.map((resource) => ({
					...resource,
					uid: "",
				})),
			},
		},
		{
			...m,
			owned: {
				...m.owned,
				resources: m.owned.resources.map((resource) => ({
					...resource,
					state: "present",
				})),
			},
		},
		{ ...measurement("codex", true), codexExecutor: false },
	])
		assert.throws(() => verifyRetainedMeasurement(changed), {
			message: "RETAINED_CAPACITY_MEASUREMENT_INVALID",
		});
});

test("retains fixed diagnostic codes and drops private output or unknown layout tokens", () => {
	assert.equal(
		failureCode("private output\nPOD_READY_TIMEOUT\n"),
		"POD_READY_TIMEOUT",
	);
	assert.equal(
		failureCode("private output\nEXECUTOR_LAYOUT_DRIFT_VOLUMES"),
		"EXECUTOR_LAYOUT_DRIFT_VOLUMES",
	);
	assert.equal(
		failureCode("EXECUTOR_LAYOUT_DRIFT_PRIVATE_VALUE"),
		unknownFailureCode,
	);
	assert.equal(
		failureCode("error: synthetic private data", unknownReleaseFailureCode),
		"RELEASE_TEMPLATE_PREFLIGHT_FAILED",
	);
	const line = retainedFailureLine(
		{
			templateId: "claude",
			imageDigest: digest(21),
			code: "EXECUTOR_LAYOUT_DRIFT_PRIVATE_VALUE",
		},
		"eci",
	);
	assert.equal(
		line,
		"template-preflight: RETAINED_CAPACITY_PREFLIGHT_FAILED: claude 212121212121 session=eci",
	);
	const notices = templateValidationRejections(
		JSON.stringify({
			kind: "ack-template-validation",
			results: [
				{
					templateId: "claude",
					status: "failed",
					reason: "VALIDATION_REJECTED",
				},
				{
					templateId: "codex",
					status: "failed",
					reason: "EXECUTOR_LAYOUT_DRIFT_PRIVATE_VALUE",
				},
				{
					templateId: "spoof",
					status: "failed",
					reason: "VALIDATION_REJECTED",
				},
				{ templateId: "pi", status: "passed", reason: "VALIDATION_REJECTED" },
			],
		}),
	);
	assert.deepEqual(notices, [
		"template-preflight: TEMPLATE_VALIDATION_REJECTED: claude VALIDATION_REJECTED",
		"template-preflight: TEMPLATE_VALIDATION_REJECTED: codex VALIDATION_FAILED",
	]);
	assert.deepEqual(stepErrorCodes([line, ...notices].join("\n")), [
		unknownFailureCode,
		"TEMPLATE_VALIDATION_REJECTED",
	]);
});

test("reports each retained target once in input order and publishes no evidence hash for failures", () => {
	const targets = [
		{ templateId: "claude", imageDigest: digest(21) },
		{ templateId: "pi", imageDigest: digest(22) },
	];
	const base = {
		sourceSha: source,
		namespace: context.namespace,
		resourceProfileRef: policy.resourceProfileRef,
		resourceConfigurationHash: profile.resourceConfigurationHash,
		startedAt: "2026-01-01T00:00:00Z",
		finishedAt: "2026-01-01T00:01:00Z",
		targets,
	};
	const passed = {
		status: "measured",
		attempts: 1,
		conformanceEvidenceHash: evidenceHash,
	};
	const failed = { status: "failed", attempts: 2, code: "POD_READY_TIMEOUT" };
	assert.deepEqual(
		retainedCapacityReceipt({
			...base,
			outcomes: new Map<string, unknown>([
				[digest(22), failed],
				[digest(21), passed],
			]),
		}),
		{
			schemaVersion: 1,
			kind: "agent-infra-retained-capacity",
			sourceSha: base.sourceSha,
			namespace: base.namespace,
			resourceProfileRef: base.resourceProfileRef,
			resourceConfigurationHash: base.resourceConfigurationHash,
			startedAt: base.startedAt,
			finishedAt: base.finishedAt,
			targets: 2,
			measured: 1,
			failed: 1,
			code: "RETAINED_CAPACITY_INCOMPLETE",
			entries: [
				{ ...targets[0], ...passed },
				{ ...targets[1], ...failed },
			],
		},
	);
	assert.equal(
		retainedCapacityReceipt({
			...base,
			outcomes: new Map<string, unknown>([
				[digest(22), passed],
				[digest(21), passed],
			]),
		}).code,
		null,
	);
	for (const outcomes of [
		new Map<string, unknown>([[digest(21), passed]]),
		new Map<string, unknown>([
			[digest(21), passed],
			[digest(23), failed],
		]),
		new Map<string, unknown>([
			[digest(21), passed],
			[digest(22), { ...failed, code: "EXECUTOR_LAYOUT_DRIFT_PRIVATE_VALUE" }],
		]),
	])
		assert.throws(() => retainedCapacityReceipt({ ...base, outcomes }), {
			message: "RETAINED_CAPACITY_OUTCOME_MISSING",
		});
});

test("a protected SDK target may be measured only when bound by its ledger", () => {
	const target = {
		...retained,
		sourceSha: source,
		binding: { ...codex, transport: "paseo-sdk-pod" as const },
		releaseBinding: { ...codex, imageDigest: digest(1) },
		compute: { agent: "eci" as const, session: "eci" as const },
		sessionCompute: "eci" as const,
		policy: {
			...retained.policy,
			storageSize: "20Gi",
			storageClassName: "fixture",
		},
	};
	const base = {
		targets: [target],
		results: readRetainedCapacityResults(legacyArchive()),
		selectedSource: source,
		sameInstallation: true,
	};
	const protectedApply = {
		protectedApply: true,
		includes: () => false,
		completed: () => false,
	};
	assert.throws(
		() =>
			selectRetainedCapacityMeasurements({ ...base, ledger: protectedApply }),
		{
			message: "PREFLIGHT_PROTECTED_PLAN_DRIFT",
		},
	);
	assert.deepEqual(
		selectRetainedCapacityMeasurements({
			...base,
			ledger: { ...protectedApply, includes: () => true },
		}),
		[target],
	);
});
