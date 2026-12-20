import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorkloadExecutionCapacityV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { privateBytes } from "./private-input.ts";
import { protectedEvidenceFiles } from "./production-template-measurement.ts";
import { verifyRetainedMeasurement } from "./retained-capacity.ts";
import type { MeasurementJob, PreparedMeasurement } from "./template-preflight-measurement.ts";
import type { validateCapacityBindings } from "./workload-capacity.ts";

type Expected = Pick<MeasurementJob, "templateId" | "imageDigest" | "transport" | "driver" | "configurationRevision" | "modelId" | "companionCpuLimitPercent">;
type Context = MeasurementJob["validationContext"];
type Policy = PreparedMeasurement["target"]["policy"];
type ExpectedInput = { schemaVersion: 1; sourceSha: string; minValidityMs: number;
	templates: (Expected & { validationFile: string; preflightFile: string })[] };

export type MeasurementReceiptApp = {
	readSingleAgentTemplateValidationInput(input: ExpectedInput, templateId: string, context: Context):
		Promise<{ preflight: unknown; candidateBytes: Buffer; preflightBytes: Buffer }>;
	assertTemplateCapacityExecution(measured: unknown, preflight: unknown, job: Expected, source: string): void;
	assertTemplateCapacityReceipt(measured: unknown, preflight: unknown, job: Expected, source: string,
		compute: "eci" | "acs", policy: Policy): void;
	validateCapacityBindings: typeof validateCapacityBindings;
	parseTarget: Parameters<typeof verifyRetainedMeasurement>[0]["parseTarget"];
};

const json = (bytes: Buffer) => JSON.parse(bytes.toString("utf8"));
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Qualify one fresh profile against its own private evidence. The caller owns any archive changes. */
export async function measuredCapacityProfile(job: MeasurementJob, target: PreparedMeasurement["target"],
	mode: PreparedMeasurement["mode"], app: MeasurementReceiptApp) {
	const files = protectedEvidenceFiles(job.templateId);
	const path = (name: string) => join(job.outputDirectory, name);
	const { sourceCommit: source, templateId, imageDigest, outputDirectory, validationContext: context } = job;
	const invalid = "TEMPLATE_CAPACITY_RECEIPT_MISMATCH";
	assert(target.binding.templateId === templateId && target.binding.imageDigest === imageDigest && context.sourceCommit === source, invalid);
	const bytes = await privateBytes(path(files.capacity));
	const measured = json(bytes);
	const expected = {
		templateId, imageDigest, driver: job.driver, modelId: job.modelId, configurationRevision: job.configurationRevision,
		...(job.transport === undefined ? {} : { transport: job.transport }),
		...(job.companionCpuLimitPercent === undefined ? {} : { companionCpuLimitPercent: job.companionCpuLimitPercent }),
		validationFile: path(files.candidate), preflightFile: path(files.validation),
	};

	let candidate: Buffer;
	let validation: Buffer;
	if (mode === "current") {
		const result = await app.readSingleAgentTemplateValidationInput({
			schemaVersion: 1, sourceSha: source, minValidityMs: 300_000, templates: [expected],
		}, templateId, context);
		candidate = result.candidateBytes;
		validation = result.preflightBytes;
	} else {
		candidate = await privateBytes(path(files.candidate));
		validation = await privateBytes(path(files.validation));
		verifyRetainedMeasurement({
			templateId, imageDigest, sourceSha: source, context, transport: job.transport,
			codexExecutor: job.codexSessionExecutor !== undefined,
			measured, preflight: json(validation), owned: json(await privateBytes(path(files.ownership))),
			parseTarget: app.parseTarget,
		});
	}
	const adopted = json(candidate);
	const preflight = json(validation);
	assert(adopted?.templateId === templateId && adopted.imageDigest === imageDigest && adopted.sourceCommit === source &&
		adopted.configurationRevision === job.configurationRevision && adopted.modelId === job.modelId && adopted.driver === job.driver &&
		adopted.status === "passed" && adopted.evidenceKind === "real-runtime-model" && adopted.validatedAt === preflight.validatedAt &&
		typeof adopted.executionId === "string" && adopted.executionId && adopted.executionId === preflight.executionId &&
		preflight.templateId === templateId && preflight.imageDigest === imageDigest && preflight.sourceCommit === source &&
		preflight.configurationRevision === job.configurationRevision && preflight.modelId === job.modelId &&
		preflight.terminalStatus === "completed" && preflight.modelFactSource === "protected-driver-journal" &&
		isDeepStrictEqual(preflight.validationTarget, context) &&
		Number.isSafeInteger(measured?.submittedAt) && Number.isSafeInteger(measured.completedAt) && measured.completedAt >= measured.submittedAt &&
		Number.isSafeInteger(preflight.modelOperationCount) && preflight.modelOperationCount > 0, invalid);
	app.assertTemplateCapacityExecution(measured, preflight, expected, source);
	if (target.sessionCompute)
		app.assertTemplateCapacityReceipt(measured, preflight, expected, source, target.sessionCompute, target.policy);
	const profile: WorkloadExecutionCapacityV1 = {
		schemaVersion: 1, imageDigest, resourceProfileRef: target.policy.resourceProfileRef,
		resourceConfigurationHash: target.resourceConfigurationHash, maximumConcurrentExecutions: 1,
		conformanceEvidenceHash: hash(bytes),
	};
	app.validateCapacityBindings([{ source: { kind: "standard", templateId } }], [target.binding],
		{ ...target.policy, sourceSha: source }, [profile], new Map([[imageDigest, bytes]]), target.sessionCompute);
	return { profile, bytes, target, candidate, validation, outputDirectory };
}
