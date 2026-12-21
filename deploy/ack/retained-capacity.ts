import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { WorkloadExecutionCapacityV1, WorkloadResourceConfigurationV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { matchesTemplateDriverProtocol, paseoTemplateEvidence } from "./paseo-template.mjs";
import { profileKey, type ResultSnapshot } from "./preflight-results.ts";
import { hasRetainedSdkCapacity, parseRetainedSdkMeasurements, type RetainedSdkCapacityAuthority } from "./retained-sdk-evidence.ts";
import { productionTemplatePreflightFailureCodes } from "./template-preflight-failure-codes.mjs";
import { validateCapacityBindings } from "./workload-capacity.ts";

type TemplateBinding = {
	templateId: string;
	imageRepository: string;
	imageDigest: string;
	driver: string;
	protocol: string;
	transport?: "paseo-sdk-pod";
};

const digest = /^sha256:[a-f0-9]{64}$/u;
const bindingFields = ["driver", "imageDigest", "imageRepository", "protocol", "templateId"];
const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** The repository resolver supplies the selected environment's exact pull repositories. */
export function parseTemplateModelBindings(
	moduleText: string, repositories: Readonly<Record<string, string>>, selectedTemplate?: string,
): TemplateBinding[] {
	const unreadable = "RETAINED_BINDINGS_UNREADABLE";
	const literal = moduleText.match(/^const templateModelBindings=(\[.*\]);$/mu)?.[1];
	assert(literal, unreadable);
	let list: unknown;
	try {
		list = JSON.parse(literal);
	} catch {
		throw new Error(unreadable);
	}
	assert(Array.isArray(list) && list.length > 0, unreadable);
	const seen = new Set<string>();
	return list.filter((binding: unknown) => selectedTemplate === undefined ||
		(record(binding) && binding.templateId === selectedTemplate)).map((binding: unknown) => {
		const invalid = "RETAINED_BINDING_INVALID";
		assert(record(binding) &&
			Object.keys(binding).filter(key => key !== "transport").sort().join(",") === bindingFields.join(","), invalid);
		const { templateId, imageRepository, imageDigest, driver, protocol, transport } = binding;
		assert(typeof templateId === "string" && Object.hasOwn(repositories, templateId) &&
			typeof imageRepository === "string" && imageRepository === repositories[templateId] &&
			typeof driver === "string" && typeof protocol === "string" && matchesTemplateDriverProtocol(binding) &&
			(transport === undefined || transport === "paseo-sdk-pod") &&
			typeof imageDigest === "string" && digest.test(imageDigest) && !seen.has(imageDigest), invalid);
		seen.add(imageDigest);
		return { templateId, imageRepository, imageDigest, driver, protocol, ...(transport && { transport }) };
	});
}

/** Read the selected archive's profile document and its existing content-addressed evidence. */
export function readRetainedCapacityResults(snapshot?: ResultSnapshot) {
	const read = (key: string) => {
		const encoded = snapshot?.files[key];
		return encoded === undefined ? undefined : Buffer.from(encoded, "base64");
	};
	return readCapacityResults(read(profileKey), hash => read(`evidence/capacity/${hash}.json`));
}

export function readCapacityResults(
	input: Uint8Array | undefined, read: (hash: string) => Uint8Array | undefined,
	parseMeasurements = parseRetainedSdkMeasurements,
) {
	let profiles: WorkloadExecutionCapacityV1[] = [];
	let sdkMeasurements;
	if (input !== undefined) {
		let value: unknown;
		try {
			value = JSON.parse(Buffer.from(input).toString("utf8"));
		} catch {
			throw new SyntaxError("DEPLOYMENT_JSON_INVALID");
		}
		assert(record(value) && value.schemaVersion === 1 && Array.isArray(value.profiles), "CAPACITY_PROFILES_INVALID");
		profiles = value.profiles;
		sdkMeasurements = value.retainedSdkMeasurements;
	}
	return {
		profiles,
		measurements: parseMeasurements(sdkMeasurements, profiles),
		readEvidence(hash: string) {
			assert(/^[a-f0-9]{64}$/u.test(hash), "CAPACITY_PROFILES_INVALID");
			return read(hash);
		},
	};
}

type SdkTarget = Parameters<typeof hasRetainedSdkCapacity>[0];
type LegacyTarget = {
	sourceSha?: undefined;
	binding: { templateId: string; imageDigest: string; transport?: string };
	resourceConfigurationHash: string;
	sessionCompute?: "eci" | "acs";
	policy: WorkloadResourceConfigurationV1 & {
		storageSize?: string;
		storageClassName?: string;
		retainedNativeEci?: boolean;
	};
};
type CapacityResults = ReturnType<typeof readRetainedCapacityResults>;

export function reusableLegacyCapacity(
	target: LegacyTarget, selectedSource: string, { profiles, readEvidence }: CapacityResults,
	validate = validateCapacityBindings,
) {
	const { binding, resourceConfigurationHash, sessionCompute, policy } = target;
	const matches = profiles.filter(profile => profile?.imageDigest === binding.imageDigest &&
		profile.resourceProfileRef === policy.resourceProfileRef && profile.resourceConfigurationHash === resourceConfigurationHash);
	const [profile] = matches;
	if (matches.length !== 1 || !profile) return false;
	try {
		const bytes = readEvidence(profile.conformanceEvidenceHash);
		if (!bytes) return false;
		if (sessionCompute === "eci" && !/^eci-[a-z0-9]{1,64}$/u.test(JSON.parse(Buffer.from(bytes).toString("utf8")).computeInstanceId ?? "")) return false;
		validate([{ source: { kind: "standard", templateId: binding.templateId } }], [binding],
			{ ...policy, sourceSha: selectedSource }, profiles, new Map([[binding.imageDigest, bytes]]), sessionCompute);
		return true;
	} catch {
		return false;
	}
}

/** Select work for the existing scheduler. Installation and protected ledger authority belong to the caller. */
export function selectRetainedCapacityMeasurements<T extends LegacyTarget | SdkTarget>({
	targets, results, selectedSource, sameInstallation, forceLegacy = false, sdkAuthority, ledger,
}: {
	targets: readonly T[];
	results: CapacityResults;
	selectedSource: string;
	sameInstallation: boolean;
	forceLegacy?: boolean;
	sdkAuthority?: RetainedSdkCapacityAuthority;
	ledger?: {
		includes(target: SdkTarget): boolean;
		completed(target: SdkTarget, results: CapacityResults): boolean;
		protectedApply: boolean;
	};
}): T[] {
	assert(!results.measurements.length || sdkAuthority, "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	const sdkEvidence = sdkAuthority && { ...sdkAuthority, measurements: results.measurements };
	return targets.filter(target => {
		if (target.sourceSha === undefined)
			return !sameInstallation || forceLegacy || !reusableLegacyCapacity(target, selectedSource, results);
		const reusable = sameInstallation && hasRetainedSdkCapacity(target, results.profiles, results.readEvidence, sdkEvidence);
		if (ledger?.includes(target)) return !reusable || !ledger.completed(target, results);
		assert(reusable || !ledger?.protectedApply, "PREFLIGHT_PROTECTED_PLAN_DRIFT");
		return !reusable;
	});
}

const ownedKinds = ["Pod", "Secret", "PersistentVolumeClaim", "NetworkPolicy", "ServiceAccount"];
type Installation = { namespace: string; clusterUid: string; namespaceUid: string; installationId: string };

/** Check the paired receipts and the cleanup ledger from one retained measurement. */
export function verifyRetainedMeasurement({
	templateId, imageDigest, sourceSha, context, codexExecutor, transport, measured, preflight, owned, parseTarget,
}: {
	templateId: string;
	imageDigest: string;
	sourceSha: string;
	context: Installation;
	codexExecutor: boolean;
	transport?: string;
	measured: unknown;
	preflight: unknown;
	owned: unknown;
	parseTarget(value: unknown): { success: false } | { success: true; data: Installation & { sourceCommit: string } };
}) {
	const invalid = "RETAINED_CAPACITY_MEASUREMENT_INVALID";
	assert(record(measured) && record(preflight) && record(owned), invalid);
	const parsed = parseTarget(preflight.validationTarget);
	assert(parsed.success && isDeepStrictEqual(parsed.data, preflight.validationTarget), invalid);
	const target = parsed.data;
	if (transport === undefined) {
		assert(preflight.schemaVersion === 2 && preflight.transport === undefined && measured.transport === undefined, invalid);
	} else {
		assert(templateId === "codex" && transport === "paseo-sdk-pod" && preflight.schemaVersion === 3 &&
			preflight.transport === transport && measured.transport === transport &&
			preflight.transportEvidence === paseoTemplateEvidence(templateId, transport) &&
			typeof preflight.executionId === "string" && preflight.executionId, invalid);
	}
	assert(measured.scope === "ack-runtime-capacity" && measured.sourceCommit === sourceSha && measured.imageDigest === imageDigest &&
		preflight.scope === "isolated-template-real-model" && preflight.templateId === templateId &&
		preflight.sourceCommit === sourceSha && preflight.imageDigest === imageDigest && preflight.terminalStatus === "completed" &&
		measured.completedAt === preflight.validatedAt && measured.modelOperationCount === preflight.modelOperationCount &&
		target.sourceCommit === sourceSha && target.namespace === context.namespace && target.clusterUid === context.clusterUid &&
		target.installationId === context.installationId && target.namespaceUid === context.namespaceUid, invalid);
	const { owner, resources } = owned;
	assert(typeof owner === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(owner), invalid);
	const name = templateId === "codex" && !transport && codexExecutor
		? `sandbox-preflight-${owner}` : `ack-preflight-${templateId}-${owner.slice(0, 8)}`;
	assert(owned.schemaVersion === 1 && owned.kind === "ack-template-owned-resources" && owned.templateId === templateId &&
		owned.sourceCommit === sourceSha && owned.imageDigest === imageDigest && owned.namespace === context.namespace &&
		Array.isArray(resources) && resources.length === ownedKinds.length &&
		ownedKinds.every(kind => resources.filter((resource: unknown) => record(resource) && resource.kind === kind &&
			resource.name === name && typeof resource.uid === "string" && resource.uid.length > 0 &&
			(resource.state === "deleted" || resource.state === "absent")).length === 1), invalid);
}

export const unknownFailureCode = "RETAINED_CAPACITY_PREFLIGHT_FAILED";
export const unknownReleaseFailureCode = "RELEASE_TEMPLATE_PREFLIGHT_FAILED";
const fixedCode = (value: unknown): value is string => typeof value === "string" && /^[A-Z][A-Z0-9_]{2,63}$/u.test(value) &&
	(!value.startsWith("EXECUTOR_LAYOUT_") || productionTemplatePreflightFailureCodes.has(value));

/** The last line of private child output is an error code only if it matches the existing protocol. */
export function failureCode(log: string | Uint8Array | undefined, unknownCode = unknownFailureCode) {
	const last = (typeof log === "string" ? log : Buffer.from(log ?? []).toString("utf8")).trim().split("\n").at(-1)?.trim();
	return fixedCode(last) ? last : unknownCode;
}

type ReceiptTarget = { templateId: string; imageDigest: string };

export function measurementLabel(templateId: string, imageDigest: string, sessionCompute?: string) {
	const compute = sessionCompute === "eci" || sessionCompute === "acs" ? ` session=${sessionCompute}` : "";
	return `${templateId} ${imageDigest.slice(7, 19)}${compute}`;
}

export function retainedFailureLine({ templateId, imageDigest, code }: ReceiptTarget & { code: string }, sessionCompute?: string) {
	return `template-preflight: ${fixedCode(code) ? code : unknownFailureCode}: ${measurementLabel(templateId, imageDigest, sessionCompute)}`;
}

const templates = new Set(["codex", "claude", "opencode", "pi"]);

/** Keep the validator's template and fixed error code in step output. */
export function templateValidationRejections(stdout?: string) {
	let report: unknown;
	try {
		report = JSON.parse(stdout ?? "");
	} catch {
		return [];
	}
	if (!record(report) || report.kind !== "ack-template-validation" || !Array.isArray(report.results)) return [];
	return report.results.flatMap((row: unknown) => {
		if (!record(row) || row.status !== "failed" || typeof row.templateId !== "string" || !templates.has(row.templateId)) return [];
		const code = fixedCode(row.reason) ? row.reason : "VALIDATION_FAILED";
		return [`template-preflight: TEMPLATE_VALIDATION_REJECTED: ${row.templateId} ${code}`];
	});
}

type CapacityRun = {
	sourceSha: string;
	namespace: string;
	resourceProfileRef: string;
	resourceConfigurationHash: string;
	startedAt: string;
	finishedAt: string;
};

/** Project one outcome per digest, with the existing retained-capacity receipt format. */
export function retainedCapacityReceipt({ targets, outcomes, ...run }: CapacityRun & {
	targets: readonly ReceiptTarget[];
	outcomes: ReadonlyMap<string, unknown>;
}) {
	const missing = "RETAINED_CAPACITY_OUTCOME_MISSING";
	assert(outcomes.size === targets.length && new Set(targets.map(target => target.imageDigest)).size === targets.length, missing);
	const entries = targets.map(({ templateId, imageDigest }) => {
		const outcome = outcomes.get(imageDigest);
		assert(record(outcome), missing);
		const { status, attempts, conformanceEvidenceHash, code } = outcome;
		assert(typeof attempts === "number" && Number.isSafeInteger(attempts) && attempts >= 0, missing);
		if (status === "measured" && typeof conformanceEvidenceHash === "string" && /^[a-f0-9]{64}$/u.test(conformanceEvidenceHash))
			return { templateId, imageDigest, status, attempts, conformanceEvidenceHash };
		assert(status === "failed" && fixedCode(code), missing);
		return { templateId, imageDigest, status, attempts, code };
	});
	const failed = entries.filter(entry => entry.status === "failed").length;
	const { sourceSha, namespace, resourceProfileRef, resourceConfigurationHash, startedAt, finishedAt } = run;
	return {
		schemaVersion: 1, kind: "agent-infra-retained-capacity", sourceSha, namespace, resourceProfileRef, resourceConfigurationHash,
		startedAt, finishedAt, targets: entries.length, measured: entries.length - failed, failed,
		code: failed ? "RETAINED_CAPACITY_INCOMPLETE" : null, entries,
	};
}
