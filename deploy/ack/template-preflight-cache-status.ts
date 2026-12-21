import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { AdoptedTemplateValidationV2, adoptTemplateValidationV2, parseAdoptedTemplateValidationV2 } from "../../packages/model-catalog/src/template-readiness.ts";
import type { WorkloadExecutionCapacityV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { maxPreflightMeasurementBatch, preflightCapacityInputSha256, profileKey, type ResultStatus } from "./preflight-results.ts";
import {
	cacheResultReader, drivers, fail, parseCacheJson, readCacheInputs, templateIds,
	type CacheInputs, type CapacityTarget, type TemplateId,
} from "./template-preflight-cache-inputs.ts";
import { cacheMeasurementTuples, cacheSdkAuthority, readCacheLedger } from "./template-preflight-cache-ledger.ts";

type Catalog = {
	parseAdoptedTemplateValidationV2: typeof parseAdoptedTemplateValidationV2;
	adoptTemplateValidationV2: typeof adoptTemplateValidationV2;
};
type AdoptionInput = Omit<Parameters<typeof adoptTemplateValidationV2>[0], "context" | "adoptedAt"> & {
	templateId: TemplateId;
	candidate: AdoptedTemplateValidationV2["candidate"];
	preflight: unknown;
};
type Capabilities = {
	readTemplateValidationAdoptionInputs(input: unknown, context: CacheInputs["context"], requireCurrent: boolean, codexOnly: boolean): Promise<AdoptionInput[]>;
	assertTemplateCapacityReceipt(capacity: unknown, preflight: unknown, binding: CapacityTarget["binding"], sourceSha: string,
		compute: "eci" | "acs", policy: CapacityTarget["policy"]): void;
};
type ReadResult = ReturnType<typeof cacheResultReader>;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const capacityPath = (hash: string) => {
	if (typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash)) fail("CAPACITY_EVIDENCE_HASH_INVALID");
	return `evidence/capacity/${hash}.json`;
};
const apiKey = (id: TemplateId) => `api/template-validation-${id}.json`;
const evidenceKey = (id: TemplateId, type: "candidate" | "preflight") => `evidence/template-validation/${id}/${type}.json`;
const evidenceTypes = ["candidate", "preflight"] as const;

function installationValidations(inputs: CacheInputs, catalog: Catalog, imageConfig: string, read: ReadResult) {
	const records = new Map<TemplateId, AdoptedTemplateValidationV2>();
	try {
		for (const id of inputs.ids) {
			const record = parseCacheJson(read(join(imageConfig, apiKey(id))));
			const parsed = catalog.parseAdoptedTemplateValidationV2(record, {
				...inputs.context, sourceCommit: record.candidate.sourceCommit,
			}, Date.now());
			if (parsed.candidate.templateId !== id) return;
			records.set(id, parsed);
		}
		return records;
	} catch { return undefined; }
}

async function currentValidations(inputs: CacheInputs, catalog: Catalog, validation: Capabilities,
	records: Map<TemplateId, AdoptedTemplateValidationV2>, profiles: WorkloadExecutionCapacityV1[], root: string, read: ReadResult,
) {
	const settings = inputs.settings();
	const staging = mkdtempSync(join(tmpdir(), "template-validation-"));
	try {
		const templates = inputs.ids.map(templateId => {
			const paths = evidenceTypes.map(type => {
				const destination = join(staging, templateId + "-" + type + ".json");
				writeFileSync(destination, read(join(root, evidenceKey(templateId, type))), { mode: 0o600 });
				return destination;
			});
			const { configurationRevision, modelId } = settings.templates[templateId];
			const imageDigest = inputs.templatesManifest.images[templateId].digest;
			const binding = inputs.workerBindings.find(row => row.templateId === templateId && row.imageDigest === imageDigest);
			if (!binding) return fail("PREFLIGHT_TEMPLATE_BINDING_INVALID");
			return { ...(binding.transport && { transport: binding.transport }), templateId, driver: drivers[templateId], configurationRevision,
				modelId, imageDigest, validationFile: paths[0], preflightFile: paths[1] };
		});
		const adopted = await validation.readTemplateValidationAdoptionInputs({
			schemaVersion: 1, sourceSha: inputs.sourceSha, minValidityMs: 300_000, templates,
		}, inputs.context, false, Boolean(inputs.compute));
		if (!Array.isArray(adopted) || adopted.length !== inputs.ids.length ||
			new Set(adopted.map(input => input.templateId)).size !== inputs.ids.length) return false;
		return adopted.every(input => {
			const target = inputs.current.find(({ binding }) => binding.templateId === input.templateId && binding.imageDigest === input.candidate.imageDigest);
			if (!target) return false;
			if (target.sessionCompute) {
				const profile = profiles.find(item => item.imageDigest === target.binding.imageDigest &&
					item.resourceConfigurationHash === target.resourceConfigurationHash && item.resourceProfileRef === target.policy.resourceProfileRef);
				if (!profile) return false;
				validation.assertTemplateCapacityReceipt(parseCacheJson(read(join(inputs.secrets, capacityPath(profile.conformanceEvidenceHash)))),
					input.preflight, target.binding, inputs.sourceSha, target.sessionCompute, target.policy);
			}
			const record = records.get(input.templateId);
			if (!record) return false;
			const adoptedAt = record.adoption.adoptedAt;
			return adoptedAt <= Date.now() && isDeepStrictEqual(record, catalog.adoptTemplateValidationV2({ ...input, context: inputs.context, adoptedAt }));
		});
	} catch { return false; }
	finally { rmSync(staging, { recursive: true, force: true }); }
}

/** Report cache reuse and the protected measurement projection. Only temporary private copies are written. */
export async function readTemplatePreflightCacheStatus({ root, environment, rendered, force = false }: {
	root: string; environment: string; rendered?: string; force?: boolean;
}): Promise<ResultStatus> {
	const inputs = await readCacheInputs(root, environment, rendered);
	const { readCapacityResults, reusableLegacyCapacity } = await import("./retained-capacity.ts");
	const { sourceSha, secrets, imageDirectory, context, compute, sdk, sdkPlan, tool } = inputs;
	const read = cacheResultReader(secrets);
	const imageConfig = imageDirectory ?? join(secrets, "config");
	const evidence = imageDirectory ?? secrets;
	const profilesFile = join(imageConfig, profileKey);
	const results = readCapacityResults(existsSync(profilesFile) ? read(profilesFile) : undefined, hash => read(join(secrets, capacityPath(hash))),
		(value, profiles) => {
			if (value === undefined) return [];
			if (!sdk) return fail("RETAINED_SDK_CAPACITY_INPUT_DRIFT");
			return sdk.parseRetainedSdkMeasurements(value, profiles);
		});
	const ledger = await readCacheLedger(inputs);
	const files: Record<string, string> = {};
	const authority = cacheSdkAuthority(inputs, ledger, read, path => { files[path] = path; });
	if (results.measurements.length && !authority) fail("RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	const sdkEvidence = authority && { ...authority, measurements: results.measurements };
	const addTemplate = (id: TemplateId) => {
		files[apiKey(id)] = relative(secrets, join(imageConfig, apiKey(id)));
		for (const type of evidenceTypes) files[evidenceKey(id, type)] = relative(secrets, join(evidence, evidenceKey(id, type)));
	};
	for (const id of inputs.ids) addTemplate(id);
	files[profileKey] = relative(secrets, profilesFile);
	for (const profile of results.profiles) {
		const path = capacityPath(profile.conformanceEvidenceHash);
		files[path] = path;
	}
	for (const measurement of results.measurements) {
		const path = capacityPath(measurement.measurementEvidenceHash);
		const validation = sdk!.retainedSdkValidationEvidencePath(measurement.validationEvidenceHash);
		files[path] = path;
		files[validation] = validation;
	}
	const sdkMatches = new Map<CapacityTarget, boolean>();
	if (sdkEvidence) for (const target of sdkPlan!.retained)
		sdkMatches.set(target, sdk!.hasRetainedSdkCapacity(target, results.profiles, results.readEvidence, sdkEvidence));
	const matches = (target: CapacityTarget) => target.sourceSha === undefined
		? reusableLegacyCapacity(target, sourceSha, results, inputs.validateCapacityBindings)
		: sdkMatches.get(target) ?? sdk!.hasRetainedSdkCapacity(target, results.profiles, results.readEvidence, sdkEvidence);
	const catalog = await inputs.upstream<Catalog>("packages/model-catalog/dist/index.mjs");
	const validation = await inputs.upstream<Capabilities>("deploy/ack/template-validation.mjs");
	if ((compute || sdk) && typeof validation.assertTemplateCapacityReceipt !== "function") fail();
	if (compute) {
		// Preserve eligible sibling files on cold restore without using them to qualify Codex.
		for (const id of templateIds.filter(id => id !== "codex")) {
			try {
				const record = catalog.parseAdoptedTemplateValidationV2(parseCacheJson(read(join(imageConfig, apiKey(id)))), context, Date.now());
				if (record.candidate.templateId !== id || record.candidate.imageDigest !== inputs.templatesManifest.images[id].digest) continue;
				if (evidenceTypes.some(type => sha(read(join(evidence, evidenceKey(id, type)))) !== record.adoption.provenance[`${type}FileSha256`])) continue;
				addTemplate(id);
			} catch { /* Unavailable sibling evidence does not qualify this release. */ }
		}
	}
	const records = installationValidations(inputs, catalog, imageConfig, read);
	inputs.verifyCapacitySource?.();
	const sameInstallation = Boolean(records);
	const current = Boolean(records && await currentValidations(inputs, catalog, validation, records, results.profiles, evidence, read)
		&& inputs.current.every(matches));
	const satisfied = (target: CapacityTarget) => matches(target) &&
		(target.sourceSha === undefined || !ledger?.includes(target) || ledger.completed(target, results));
	const retained = sameInstallation && inputs.retained.every(satisfied);
	const forceCurrent = process.env.AGENT_INFRA_PREFLIGHT_FORCE_CURRENT === "1";
	const forceRetained = force || process.env.AGENT_INFRA_PREFLIGHT_FORCE_RETAINED === "1";
	const projection = tool && {
		protectedToolProtocolVersion: tool.productionPreflightProtocolVersion,
		measurementTuples: cacheMeasurementTuples(inputs, [
			...(current && !forceCurrent ? [] : inputs.current),
			...inputs.retained.filter(target => !sameInstallation || (forceRetained && target.sourceSha === undefined) || !satisfied(target)),
		]),
	};
	if (projection && projection.measurementTuples.length > maxPreflightMeasurementBatch) fail();
	inputs.verifyCapacitySource?.();
	return { current, retained, sameInstallation, ...(compute && { codexOnly: true }), releaseScoped: Boolean(imageDirectory),
		files, capacityInputSha256: preflightCapacityInputSha256(inputs.capacityBytes, compute), ...projection };
}

export async function cacheStatusCommand(argv: string[], selectedRoot?: string) {
	try {
		const { values } = parseArgs({ args: argv, options: {
			"deployment-root": { type: "string" }, env: { type: "string" }, rendered: { type: "string" },
			"cache-status": { type: "boolean" }, force: { type: "boolean" },
		} });
		const root = values["deployment-root"] ?? selectedRoot;
		if (!root || !values.env || values["cache-status"] !== true) return fail();
		console.log(JSON.stringify(await readTemplatePreflightCacheStatus({
			root, environment: values.env, rendered: values.rendered, force: values.force,
		})));
		return 0;
	} catch {
		process.stderr.write("TEMPLATE_PREFLIGHT_STATUS_UNAVAILABLE\n");
		return 2;
	}
}

if (import.meta.main) process.exitCode = await cacheStatusCommand(process.argv.slice(2));
