#!/usr/bin/env node

import { assertSdkCapacityContainers, assertTemplateCapacityComputeInstance, assertTemplateCapacityIdentity, assertTemplateCapacityResources, assertTemplateCapacityStorage } from "./template-capacity-policy.ts";
import { paseoTemplateBinding, paseoTemplateEvidence, validCompanionCpuLimit } from "./paseo-template.mjs";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
	standardTemplateDefinitionsV1,
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
	templateValidationWindowCoversV1,
} from "../../packages/model-catalog/dist/index.mjs";
export { readSdkSessionWriteApprovalsV1 } from "../../packages/model-catalog/dist/index.mjs";

import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";

const templates = standardTemplateDefinitionsV1.map(({ templateId }) => templateId);
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const sourcePattern = /^[a-f0-9]{40}$/u;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const preflightFields = [
	"schemaVersion",
	"scope",
	"templateId",
	"sourceCommit",
	"imageDigest",
	"configurationRevision",
	"modelId",
	"terminalStatus",
	"modelFactSource",
	"modelOperationCount",
	"validatedAt",
];

const paseoStdioEvidenceFields = ["driver", "provider", "paseoVersion", "sessionLayout", "stdioRelaySha256"];

function checkPaseoStdioEvidence(item, expected) {
	if (item.provider !== item.templateId || item.driver !== expected.driver ||
		item.paseoVersion !== "0.17.4" || item.sessionLayout !== "session-sandbox" ||
		!/^[a-f0-9]{64}$/u.test(item.stdioRelaySha256 ?? "") || item.transport !== "paseo-sdk-pod" ||
		item.validationTarget?.namespace !== "agent-infra-preview-p3") fail("PREFLIGHT_STDIO_CANDIDATE_INVALID");
}

export function templatePreflightValidationReceipt(measurement) {
	const projection = Object.fromEntries(preflightFields.map((field) => [field, measurement[field]]));
	const target = measurement.validationTarget === undefined ? undefined : templateValidationContextV1Schema.parse(measurement.validationTarget);
	if (measurement.transport !== undefined) {
		if (measurement.transportEvidence !== paseoTemplateEvidence(measurement.templateId,measurement.transport) || !measurement.executionId) fail("PREFLIGHT_TRANSPORT_INVALID");
		if (measurement.stdioRelaySha256 !== undefined) {
			checkPaseoStdioEvidence(measurement, { driver: paseoTemplateBinding(measurement.templateId, measurement.transport).driver });
			return { ...projection, schemaVersion: 4, executionId: measurement.executionId, transport: measurement.transport,
				transportEvidence: measurement.transportEvidence, validationTarget: target,
				...Object.fromEntries(paseoStdioEvidenceFields.map(field => [field, measurement[field]])) };
		}
		return { ...projection, schemaVersion: 3, executionId: measurement.executionId, transport: measurement.transport,
			transportEvidence: measurement.transportEvidence, ...(target ? {validationTarget: target} : {}) };
	}
	return target ? { ...projection, schemaVersion: 2, executionId: measurement.executionId, validationTarget: target } : projection;
}

function fail(message) {
	throw new Error(message);
}

async function privateFile(path, label) {
	if (!isAbsolute(path)) fail(`${label}_PATH_INVALID`);
	const stat = await lstat(path);
	if (
		!stat.isFile() ||
		stat.isSymbolicLink() ||
		(stat.mode & 0o077) !== 0 ||
		stat.uid !== process.getuid?.() ||
		stat.size > 1024 * 1024
	)
		fail(`${label}_FILE_INVALID`);
	return readFile(path);
}

async function privateJson(path, label) {
	try { return JSON.parse(await privateFile(path, label)); }
	catch (error) {
		if (error instanceof SyntaxError) fail(`${label}_JSON_INVALID`);
		throw error;
	}
}

function exactRecord(value, keys, label) {
	if (!value || typeof value !== "object" || Array.isArray(value))
		fail(`${label}_SHAPE_INVALID`);
	if (Object.keys(value).some((key) => !keys.includes(key)))
		fail(`${label}_UNBOUNDED`);
	return value;
}

function parseExpectations(value, requiredTemplates = templates, acs = false) {
	const input = exactRecord(
		value,
		["schemaVersion", "sourceSha", "minValidityMs", "templates"],
		"EXPECTATIONS",
	);
	if (
		input.schemaVersion !== 1 ||
		!sourcePattern.test(input.sourceSha) ||
		!Number.isSafeInteger(input.minValidityMs) ||
		input.minValidityMs < 60_000 ||
		input.minValidityMs > 86_400_000 ||
		!Array.isArray(input.templates) ||
		input.templates.length !== requiredTemplates.length
	)
		fail("EXPECTATIONS_INVALID");
	const seen = new Set();
	return {
		sourceSha: input.sourceSha,
		minValidityMs: input.minValidityMs,
		templates: input.templates.map((entry) => {
			const item = exactRecord(
				entry,
				[
					"templateId",
					"driver",
					"imageDigest",
					"configurationRevision",
					"modelId",
					"validationFile",
					"preflightFile",
					"transport",
					"companionCpuLimitPercent",
					"paseoStdio",
				],
				"TEMPLATE_EXPECTATION",
			);
			// The Claude SDK trial covers conversation and compaction. The default
			// four-template publication also requires the native tool surface.
			if (requiredTemplates.length > 1 && item.templateId === "claude" && item.transport === "paseo-sdk-pod")
				fail("CLAUDE_SDK_SINGLE_AGENT_ONLY");
			if (
				!requiredTemplates.includes(item.templateId) ||
				(item.paseoStdio !== undefined && (item.paseoStdio !== true || requiredTemplates.length !== 1 ||
					acs || item.transport !== "paseo-sdk-pod")) ||
				!validCompanionCpuLimit(item.templateId, item.transport, item.companionCpuLimitPercent) ||
				(item.transport !== undefined && item.driver !== paseoTemplateBinding(item.templateId,item.transport).driver) ||
				(requiredTemplates.length === 1 && !standardTemplateDefinitionsV1.some(
					(definition) => definition.templateId === item.templateId && definition.driver === item.driver,
				)) ||
				(acs && (item.templateId !== "codex" || item.transport !== "paseo-sdk-pod")) ||
				seen.has(item.templateId) ||
				!standardTemplateDefinitionsV1.some((definition) => definition.driver === item.driver) ||
				!digestPattern.test(item.imageDigest) ||
				typeof item.configurationRevision !== "string" ||
				!item.configurationRevision ||
				typeof item.modelId !== "string" ||
				!item.modelId ||
				typeof item.validationFile !== "string" ||
				typeof item.preflightFile !== "string"
			)
				fail("TEMPLATE_EXPECTATION_INVALID");
			seen.add(item.templateId);
			return { ...item };
		}),
	};
}

function parseValidation(value, expected, sourceSha) {
	const item = exactRecord(
		value,
		[
			"schemaVersion",
			"templateId",
			"sourceCommit",
			"imageDigest",
			"driver",
			"configurationRevision",
			"status",
			"evidenceKind",
			"executionId",
			"modelId",
			"validatedAt",
			"validUntil",
		],
		"VALIDATION",
	);
	if (
		item.schemaVersion !== 1 ||
		item.templateId !== expected.templateId ||
		item.sourceCommit !== sourceSha ||
		item.imageDigest !== expected.imageDigest ||
		item.driver !== expected.driver ||
		item.configurationRevision !== expected.configurationRevision ||
		item.status !== "passed" ||
		item.evidenceKind !== "real-runtime-model" ||
		typeof item.executionId !== "string" ||
		!item.executionId ||
		item.modelId !== expected.modelId ||
		!Number.isSafeInteger(item.validatedAt) ||
		!Number.isSafeInteger(item.validUntil)
	)
		fail("VALIDATION_TUPLE_INVALID");
	return item;
}

function parsePreflight(value, expected, sourceSha) {
	const version2 = value?.schemaVersion === 2;
	const stdio = value?.schemaVersion === 4;
	const sdk = value?.schemaVersion === 3 || stdio;
	const fields = sdk ? [...preflightFields, "executionId", "transport", "transportEvidence",
		...(value.validationTarget === undefined ? [] : ["validationTarget"]), ...(stdio ? paseoStdioEvidenceFields : [])] : version2 ? [...preflightFields, "validationTarget", "executionId"] : preflightFields;
	const item = exactRecord(value, fields, "PREFLIGHT");
	if (item.transport !== expected.transport || stdio !== (expected.paseoStdio === true)) fail("PREFLIGHT_TRANSPORT_INVALID");
	if (stdio) checkPaseoStdioEvidence(item, expected);
	if (sdk && (item.transportEvidence !== paseoTemplateEvidence(item.templateId,item.transport) ||
		typeof item.executionId !== "string" || !item.executionId)) fail("PREFLIGHT_TRANSPORT_INVALID");
	if (
		(!version2 && !sdk && item.schemaVersion !== 1) ||
		item.scope !== "isolated-template-real-model" ||
		item.templateId !== expected.templateId ||
		item.sourceCommit !== sourceSha ||
		item.imageDigest !== expected.imageDigest ||
		item.configurationRevision !== expected.configurationRevision ||
		item.modelId !== expected.modelId ||
		item.terminalStatus !== "completed" ||
		item.modelFactSource !== "protected-driver-journal" ||
		!Number.isSafeInteger(item.modelOperationCount) ||
		item.modelOperationCount < 1 ||
		!Number.isSafeInteger(item.validatedAt)
	)
		fail("PREFLIGHT_TUPLE_INVALID");
	if (version2 || (sdk && item.validationTarget !== undefined)) {
		const target = templateValidationContextV1Schema.parse(item.validationTarget);
		if (target.sourceCommit !== sourceSha || typeof item.executionId !== "string" || !item.executionId) fail("PREFLIGHT_TARGET_INVALID");
	}
	return item;
}

async function readTargetedTemplateReceipts(expected, sourceSha, context) {
	if (context.sourceCommit !== sourceSha) fail("PREFLIGHT_TARGET_INVALID");
	const candidateBytes = await privateFile(expected.validationFile, "VALIDATION");
	const preflightBytes = await privateFile(expected.preflightFile, "PREFLIGHT");
	const candidate = templateValidationCandidateV1Schema.parse(parseValidation(JSON.parse(candidateBytes), expected, sourceSha));
	const preflight = parsePreflight(JSON.parse(preflightBytes), expected, sourceSha);
	if (
		![2, 3, 4].includes(preflight.schemaVersion) ||
		preflight.executionId !== candidate.executionId ||
		preflight.validatedAt !== candidate.validatedAt ||
		JSON.stringify(templateValidationContextV1Schema.parse(preflight.validationTarget)) !== JSON.stringify(context)
	) fail("PREFLIGHT_TARGET_INVALID");
	return {
		templateId: expected.templateId, candidate, preflight, candidateBytes, preflightBytes,
		candidateFileSha256: hash(candidateBytes), preflightFileSha256: hash(preflightBytes),
		validationFile: expected.validationFile, preflightFile: expected.preflightFile,
	};
}

/** Source bytes and target proof used by the existing formal publisher, never an adoption result. */
export async function readTemplateValidationAdoptionInputs(input, expectedContext, codexTrial = false, acs = false) {
	const expectations = parseExpectations(input, codexTrial || acs ? ["codex"] : templates, acs);
	const context = templateValidationContextV1Schema.parse(expectedContext);
	return Promise.all(expectations.templates.map((expected) =>
		readTargetedTemplateReceipts(expected, expectations.sourceSha, context)));
}

/** Bind the source receipt to the SDK execution that produced it. */
export function assertTemplateCapacityExecution(measured, preflight, expected, sourceSha, sessionCompute) {
	if (measured.scope !== "ack-runtime-capacity" || measured.sourceCommit !== sourceSha ||
		measured.transport !== expected.transport || preflight.transport !== expected.transport ||
		measured.imageDigest !== expected.imageDigest || measured.completedAt !== preflight.validatedAt ||
		measured.modelOperationCount !== preflight.modelOperationCount ||
		measured.terminalStatus !== "completed" || measured.replyMatched !== true)
		fail("RUNTIME_INPUT_CAPACITY_TUPLE_INVALID");
	if (sessionCompute !== undefined)
		assertTemplateCapacityComputeInstance(measured.computeInstanceId, sessionCompute, "RUNTIME_INPUT_COMPUTE_DRIFT");
}

/** Bind the source execution and capacity to the selected deployment policy. */
export function assertTemplateCapacityReceipt(measured, preflight, expected, sourceSha, sessionCompute, policy) {
	assertTemplateCapacityExecution(measured, preflight, expected, sourceSha);
	if ((expected.templateId === "codex" && expected.transport === "paseo-sdk-pod") || sessionCompute !== undefined) {
		if (typeof policy?.resourceProfileRef !== "string" || !policy.resourceProfileRef)
			fail("RUNTIME_INPUT_CAPACITY_TUPLE_INVALID");
		const sessionRuntimePlacement = policy.sessionRuntimePlacement;
		if (sessionCompute !== undefined && sessionCompute !== (sessionRuntimePlacement?.compute ?? "eci"))
			fail("RUNTIME_INPUT_COMPUTE_DRIFT");
		assertTemplateCapacityIdentity(measured, {
			sourceSha, sessionCompute: sessionCompute ?? sessionRuntimePlacement?.compute, sessionRuntimePlacement,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
		}, "RUNTIME_INPUT_COMPUTE_DRIFT");
	}
	if (expected.templateId === "codex") {
		const required = Boolean(sessionCompute || expected.transport);
		assertTemplateCapacityStorage(measured, policy, required);
		if (required) {
			assertTemplateCapacityResources(measured, policy);
			if (expected.transport === "paseo-sdk-pod")
				assertSdkCapacityContainers(measured, policy, expected.templateId, expected.companionCpuLimitPercent);
		}
	}
}

/**
 * Read one fresh measurement against the expected release tuple and deployment target.
 * @param {object} input
 * @param {string} templateId
 * @param {object} expectedContext
 * @param {"acs"|"eci"} [sessionCompute] Session compute required by an ACS deployment.
 * @param {object} [policy] Deployment-owned resource profile, PVC configuration, and optional Session placement.
 */
export async function readSingleAgentTemplateValidationInput(input, templateId, expectedContext, sessionCompute = undefined, policy = undefined) {
	if (!templates.includes(templateId)) fail("TEMPLATE_EXPECTATION_INVALID");
	const expectations = parseExpectations(input, [templateId], Boolean(sessionCompute));
	const context = templateValidationContextV1Schema.parse(expectedContext);
	const expected = expectations.templates[0];
	const receipts = await readTargetedTemplateReceipts(expected, expectations.sourceSha, context);
	const { candidate } = receipts;
	const now = Date.now();
	if (!templateValidationWindowCoversV1(candidate, now) || candidate.validUntil <= now + expectations.minValidityMs)
		fail("VALIDATION_EXPIRED_OR_CLOCK_INVALID");
	if (!sessionCompute) return receipts;
	const bytes = await privateFile(join(dirname(expected.validationFile), "runtime-capacity.receipt.json"), "CAPACITY");
	assertTemplateCapacityReceipt(JSON.parse(bytes), receipts.preflight, expected, expectations.sourceSha, sessionCompute, policy);
	return { ...receipts, sessionCompute, capacityFileSha256: hash(bytes) };
}

async function checkSingleAgentPreflight(input, templateId, expectedContext, placement) {
	const policy = placement
		? await privateJson(process.env.ACK_WORKLOAD_CAPACITY_FILE, "CAPACITY")
		: undefined;
	if (policy && policy.sourceSha !== expectedContext.sourceCommit) fail("PREFLIGHT_TARGET_INVALID");
	const { candidate, candidateFileSha256, preflightFileSha256, sessionCompute, capacityFileSha256 } =
		await readSingleAgentTemplateValidationInput(input, templateId, expectedContext, placement?.session, policy);
	return {
		schemaVersion: 1, kind: "single-agent-template-preflight-check", templateId,
		sourceCommit: candidate.sourceCommit, imageDigest: candidate.imageDigest,
		configurationRevision: candidate.configurationRevision, candidateFileSha256, preflightFileSha256,
		validatedAt: candidate.validatedAt, validUntil: candidate.validUntil,
		...(sessionCompute ? { sessionCompute, capacityFileSha256 } : {}),
	};
}

export async function validateTemplateValidationExpectations(
	input,
	{ now = Date.now(), codexTrial = false, acs = false } = {},
) {
	const expectations = parseExpectations(input, codexTrial || acs ? ["codex"] : templates, acs);
	const results = [];
	for (const expected of expectations.templates) {
		try {
			const validation = parseValidation(
				await privateJson(expected.validationFile, "VALIDATION"),
				expected,
				expectations.sourceSha,
			);
			const preflight = parsePreflight(
				await privateJson(expected.preflightFile, "PREFLIGHT"),
				expected,
				expectations.sourceSha,
			);
			if (
				validation.validatedAt > now ||
				validation.validUntil <= now + expectations.minValidityMs ||
				validation.validUntil <= validation.validatedAt ||
				preflight.validatedAt > now ||
				Math.abs(validation.validatedAt - preflight.validatedAt) > 5 * 60_000
			)
				fail("VALIDATION_EXPIRED_OR_CLOCK_INVALID");
			results.push({
					templateId: expected.templateId,
					status: "passed",
					imageDigestHash: hash(expected.imageDigest),
					configurationRevisionHash: hash(expected.configurationRevision),
					modelIdHash: hash(expected.modelId),
					validatedAt: validation.validatedAt,
					validUntil: validation.validUntil,
				});
		} catch (error) {
			results.push({
					templateId: expected.templateId,
					status: "failed",
					reason:
						error instanceof Error &&
						/^[A-Z0-9_]+$/u.test(error.message)
							? error.message
							: "VALIDATION_FAILED",
			});
		}
	}
	return {
		schemaVersion: 1,
		kind: "ack-template-validation",
		sourceSha: expectations.sourceSha,
		results,
		pass: results.every((result) => result.status === "passed"),
	};
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href) {
	try {
		const [file, scope, ...extra] = process.argv.slice(2);
		if (!file) fail("EXPECTATIONS_REQUIRED");
		const rendered = process.env.ACK_RENDERED_MANIFEST_FILE;
		const namespace = process.env.ACK_NAMESPACE;
		const placement = rendered && (await import("./networkpolicy-enforcement.mjs")).renderedCodexAcsPlacementV1(await readFile(rendered, "utf8"), namespace);
		if (scope === "--single-agent") {
			if (extra.length !== 2) fail("INVALID_SCOPE");
			const target = await privateJson(extra[1], "TARGET");
			if (placement && target.namespace !== namespace) fail("PREFLIGHT_TARGET_MISMATCH");
			const result = await checkSingleAgentPreflight(await privateJson(file, "EXPECTATIONS"), extra[0], target, placement);
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} else {
			if (extra.length || (scope !== undefined && (scope !== "--codex-trial" || placement))) fail("INVALID_SCOPE");
			const result = await validateTemplateValidationExpectations(await privateJson(file, "EXPECTATIONS"), { codexTrial: scope === "--codex-trial", acs: Boolean(placement) });
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			if (!result.pass) process.exitCode = 1;
		}
	} catch {
		process.stderr.write("ACK_TEMPLATE_VALIDATION_FAILED\n");
		process.exitCode = 1;
	}
}
