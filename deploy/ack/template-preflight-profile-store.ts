import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { templateValidationCandidateV1Schema, templateValidationContextV1Schema,
	templateValidationWindowCoversV1, TemplateValidationContextV1 } from "../../packages/model-catalog/src/template-readiness.ts";
import { parseWorkloadExecutionCapacityV1, type WorkloadExecutionCapacityV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { matchesTemplateDriverProtocol } from "./paseo-template.mjs";
import { profileKey } from "./preflight-results.ts";
import { privateBytesSync } from "./private-input.ts";
import { protectedEvidenceFiles } from "./production-template-measurement.ts";
import { readRetainedCapacityResults, reusableLegacyCapacity, type selectRetainedCapacityMeasurements } from "./retained-capacity.ts";
import { hasRetainedSdkCapacity, parseRetainedSdkMeasurements, retainedSdkCandidateEvidencePath, retainedSdkValidationEvidencePath,
	type RetainedSdkCapacityAuthority, type RetainedSdkOriginals } from "./retained-sdk-capacity.ts";
import type { validateCapacityBindings } from "./workload-capacity.ts";

type Profile = WorkloadExecutionCapacityV1;
type Planned = Parameters<typeof selectRetainedCapacityMeasurements>[0]["targets"][number];
type Target = Planned & { binding: Planned["binding"] & { driver: string; protocol: string; companionCpuLimitPercent?: number } };
type SelectedJob = {
	templateId: string; imageDigest: string; driver: string; protocol: string; transport?: string;
	companionCpuLimitPercent?: number; configurationRevision: string; modelId: string;
	sourceCommit: string; validationContext: TemplateValidationContextV1; outputDirectory: string;
};
type Measurement = {
	ok: true; attempts: 1; job: SelectedJob; profile: Profile; bytes: Uint8Array;
	validation: Uint8Array; candidate: Uint8Array;
};
type Item = { target: Target; result: Measurement };
type Compute = { agent: "eci" | "acs"; session: "eci" | "acs" };
type Authority = Omit<RetainedSdkCapacityAuthority, "originals"> & Pick<RetainedSdkOriginals, "originals">;
type App = {
	templateValidationCandidateV1Schema: typeof templateValidationCandidateV1Schema;
	templateValidationContextV1Schema: typeof templateValidationContextV1Schema;
	templateValidationWindowCoversV1: typeof templateValidationWindowCoversV1;
	readTemplateValidationAdoptionInputs(input: { schemaVersion: 1; sourceSha: string; minValidityMs: number; templates: object[] },
		context: TemplateValidationContextV1, codexTrial?: boolean, acs?: boolean):
		Promise<{ templateId: string; candidateBytes: Uint8Array; preflightBytes: Uint8Array }[]>;
	assertTemplateCapacityExecution(measured: unknown, preflight: unknown, expected: ReturnType<typeof jobExpected>, source: string): void;
	assertTemplateCapacityReceipt(measured: unknown, preflight: unknown, expected: ReturnType<typeof jobExpected>, source: string,
		compute: "eci" | "acs", policy: Target["policy"]): void;
	validateCapacityBindings: typeof validateCapacityBindings;
};
type StoreInput = {
	root: string; sourceSha: string; releaseScoped: boolean; context: TemplateValidationContextV1;
	app: App; authority?: Authority; measurementRoot: string;
} & ({ mode: "current"; entries: readonly Item[]; compute?: Compute } |
	{ mode: "retained"; entries: readonly [Item]; sameInstallation: boolean; forceLegacy?: boolean;
		explicitCompute?: boolean; replacePlanned?: boolean; requiresHistoricalOriginal?: boolean });

const sourcePattern = /^[a-f0-9]{40}$/u;
const hashPattern = /^[a-f0-9]{64}$/u;
const templates = new Set(["codex", "claude", "opencode", "pi"]);
const sdk = "paseo-sdk-pod";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const json = (value: Uint8Array) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value));
const fixed = new Set(["DEPLOYMENT_JSON_INVALID", "CAPACITY_PROFILES_INVALID", "CAPACITY_EVIDENCE_HASH_INVALID", "CAPACITY_EVIDENCE_CONFLICT",
	"PREFLIGHT_RESULT_FILE_INVALID", "PREFLIGHT_PROFILE_STORE_CHANGED", "PREFLIGHT_PROFILE_BATCH_INVALID",
	"TEMPLATE_CAPACITY_RECEIPT_MISMATCH", "TEMPLATE_VALIDATION_REJECTED", "TEMPLATE_VALIDATION_ADOPTION_EXPIRED",
	"RETAINED_SDK_CAPACITY_INPUT_DRIFT", "RETAINED_SDK_CAPACITY_AMBIGUOUS"]);
class ProfileStoreError extends Error {}
function requireStore(value: unknown, code: string): asserts value {
	if (!value) throw new ProfileStoreError(code);
}

function canonicalRoot(root: string) {
	requireStore(isAbsolute(root) && !/[\r\0\n]/u.test(root) && realpathSync(root) === root &&
		ownedDirectory(root), "PREFLIGHT_RESULT_FILE_INVALID");
	return root;
}

function ownedDirectory(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	return Boolean(stat?.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0);
}

function checkedPath(root: string, key: string, directories = false) {
	const parts = key.split("/");
	requireStore(parts.every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(part)), "PREFLIGHT_RESULT_FILE_INVALID");
	let path = root;
	for (const [index, part] of parts.entries()) {
		path = join(path, part);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (index < parts.length - 1) {
			if (!stat && directories) mkdirSync(path, { mode: 0o700 });
			if (stat || directories) requireStore(ownedDirectory(path), "PREFLIGHT_RESULT_FILE_INVALID");
		} else if (stat) {
			requireStore(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1 &&
				(stat.mode & 0o077) === 0, "PREFLIGHT_RESULT_FILE_INVALID");
		}
	}
	return path;
}

function readResult(root: string, key: string) {
	const path = checkedPath(root, key);
	if (lstatSync(path, { throwIfNoEntry: false })) return privateBytesSync(path);
}

function capacityKey(hash: string) {
	requireStore(hashPattern.test(hash), "CAPACITY_EVIDENCE_HASH_INVALID");
	return `evidence/capacity/${hash}.json`;
}

function sameProfileKey(a: Profile, b: Profile) {
	return a.imageDigest === b.imageDigest && a.resourceProfileRef === b.resourceProfileRef &&
		a.resourceConfigurationHash === b.resourceConfigurationHash;
}
const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
	a === undefined || b === undefined ? a === b : Buffer.from(a).equals(b);

function writeAtomic(root: string, key: string, bytes: Uint8Array) {
	const destination = checkedPath(root, key, true);
	const folder = mkdtempSync(join(dirname(destination), ".preflight-profile-"));
	try {
		const temporary = join(folder, "pending");
		const fd = openSync(temporary, "wx", 0o600);
		try {
			writeFileSync(fd, bytes);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temporary, destination);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

const jobExpected = ({ templateId, imageDigest, driver, transport, companionCpuLimitPercent, modelId, configurationRevision }: SelectedJob) =>
	({ templateId, imageDigest, driver, transport, companionCpuLimitPercent, modelId, configurationRevision });

function verifyRow(item: Item, input: StoreInput, measurementRoot: string, at: number) {
	const { target, result } = item;
	const { binding, policy, resourceConfigurationHash, sessionCompute } = target;
	const { job } = result;
	const bad = "TEMPLATE_CAPACITY_RECEIPT_MISMATCH";
	requireStore(result.ok === true && result.attempts === 1 && templates.has(binding.templateId) &&
		job.templateId === binding.templateId && job.imageDigest === binding.imageDigest && job.transport === binding.transport &&
		job.driver === binding.driver && job.protocol === binding.protocol &&
		job.companionCpuLimitPercent === binding.companionCpuLimitPercent &&
		job.sourceCommit === input.sourceSha && isDeepStrictEqual(job.validationContext, input.context) &&
		(target.sourceSha === undefined || target.sourceSha === input.sourceSha), bad);
	const folder = relative(measurementRoot, job.outputDirectory);
	requireStore(isAbsolute(job.outputDirectory) && folder && !folder.startsWith(".." + sep) && folder !== ".." &&
		canonicalRoot(job.outputDirectory) === join(measurementRoot, folder), "PREFLIGHT_RESULT_FILE_INVALID");

	const profile = parseWorkloadExecutionCapacityV1(result.profile);
	const bytes = Buffer.from(result.bytes);
	const candidate = Buffer.from(result.candidate);
	const validation = Buffer.from(result.validation);
	// Check the passed buffers against the exact receipts admitted by the selected protected run.
	const files = protectedEvidenceFiles(job.templateId);
	const fromDisk = (file: string) => readResult(measurementRoot, folder.split(sep).join("/") + "/" + file);
	requireStore(sameBytes(bytes, fromDisk(files.capacity)) && sameBytes(validation, fromDisk(files.validation)) &&
		sameBytes(candidate, fromDisk(files.candidate)), bad);
	requireStore(profile.imageDigest === binding.imageDigest && profile.resourceConfigurationHash === resourceConfigurationHash &&
		digest(bytes) === profile.conformanceEvidenceHash, bad);

	const accepted = input.app.templateValidationCandidateV1Schema.parse(json(candidate));
	const receipt = json(validation);
	const measured = json(bytes);
	const expected = jobExpected(job);
	requireStore(accepted.sourceCommit === input.sourceSha && accepted.templateId === job.templateId &&
		accepted.imageDigest === job.imageDigest && accepted.driver === job.driver &&
		accepted.configurationRevision === job.configurationRevision && accepted.modelId === job.modelId &&
		accepted.status === "passed" && accepted.evidenceKind === "real-runtime-model" &&
		accepted.executionId === receipt.executionId && accepted.validatedAt === receipt.validatedAt &&
		receipt.templateId === job.templateId && receipt.sourceCommit === job.sourceCommit && receipt.imageDigest === job.imageDigest &&
		receipt.configurationRevision === job.configurationRevision && receipt.modelId === job.modelId &&
		receipt.terminalStatus === "completed" && receipt.modelFactSource === "protected-driver-journal" &&
		Number.isSafeInteger(measured.completedAt) && measured.completedAt <= at &&
		isDeepStrictEqual(input.context, receipt.validationTarget), bad);
	if (input.mode === "current") {
		requireStore(input.app.templateValidationWindowCoversV1(accepted, at) && accepted.validUntil > at + 60_000,
			"TEMPLATE_VALIDATION_ADOPTION_EXPIRED");
	}
	if (sessionCompute === undefined) input.app.assertTemplateCapacityExecution(measured, receipt, expected, input.sourceSha);
	else input.app.assertTemplateCapacityReceipt(measured, receipt, expected, input.sourceSha, sessionCompute, policy);
	input.app.validateCapacityBindings([{ source: { kind: "standard", templateId: job.templateId } }], [binding],
		{ ...policy, sourceSha: input.sourceSha }, [profile], new Map([[job.imageDigest, bytes]]), sessionCompute);
	return { target, profile, bytes, candidate, validation,
		expected: { ...expected, validationFile: join(job.outputDirectory, files.candidate), preflightFile: join(job.outputDirectory, files.validation) } };
}

type Verified = ReturnType<typeof verifyRow>;
async function qualify(input: StoreInput, root: string, at: number) {
	const batch = "PREFLIGHT_PROFILE_BATCH_INVALID";
	const compute = input.mode === "current" ? input.compute : undefined;
	if (input.mode === "retained") {
		requireStore(input.entries.length === 1 && typeof input.sameInstallation === "boolean" &&
			(input.requiresHistoricalOriginal === undefined || typeof input.requiresHistoricalOriginal === "boolean") &&
			(!("compute" in input) || input.compute === undefined), batch);
	} else if (compute !== undefined) {
		const target = input.entries[0]?.target;
		requireStore(compute && (compute.agent === "eci" || compute.agent === "acs") &&
			(compute.session === "eci" || compute.session === "acs") && (compute.agent === "acs" || compute.session === "acs") &&
			input.entries.length === 1 && target?.binding.templateId === "codex" && target.binding.transport === sdk &&
			target.sessionCompute === compute.session && (target.policy.sessionRuntimePlacement?.compute ?? "eci") === compute.session &&
			(!target.compute || isDeepStrictEqual(target.compute, compute)) &&
			(target.sourceSha === undefined || target.binding.imageDigest === target.releaseBinding?.imageDigest), batch);
	} else {
		const ids = input.entries.map(item => item.target.binding.templateId);
		requireStore(ids.length === templates.size && new Set(ids).size === templates.size && ids.every(id => templates.has(id)), batch);
	}
	let rows: Verified[];
	try {
		rows = input.entries.map(item => verifyRow(item, input, root, at));
	} catch (error) {
		if (error instanceof ProfileStoreError) throw error;
		throw new ProfileStoreError("TEMPLATE_CAPACITY_RECEIPT_MISMATCH");
	}
	if (input.mode === "current") {
		let files: Awaited<ReturnType<App["readTemplateValidationAdoptionInputs"]>>;
		try {
			files = await input.app.readTemplateValidationAdoptionInputs({
				schemaVersion: 1, sourceSha: input.sourceSha, minValidityMs: 300_000, templates: rows.map(row =>
					Object.fromEntries(Object.entries(row.expected).filter(([, value]) => value !== undefined))),
			}, input.context, false, compute !== undefined);
		} catch {
			throw new ProfileStoreError("TEMPLATE_VALIDATION_REJECTED");
		}
		requireStore(files.length === rows.length && rows.every(row => {
			const origin = files.find(file => file.templateId === row.target.binding.templateId);
			return origin && sameBytes(origin.candidateBytes, row.candidate) && sameBytes(origin.preflightBytes, row.validation);
		}), "TEMPLATE_VALIDATION_REJECTED");
	}
	return rows;
}

function writeProfiles(input: StoreInput, rows: Verified[], root: string, at: number) {
	const { sourceSha, authority } = input;
	const profilePath = (input.releaseScoped ? `release-config/${sourceSha}/` : "config/") + profileKey;
	const previous = readResult(root, profilePath);
	const current = readRetainedCapacityResults(previous && {
		source: sourceSha, capacity: "", files: { [profileKey]: previous.toString("base64") },
	});
	const profiles = current.profiles;
	try {
		for (const profile of profiles) parseWorkloadExecutionCapacityV1(profile);
	} catch {
		throw new ProfileStoreError("CAPACITY_PROFILES_INVALID");
	}
	requireStore(profiles.every((profile, i) => profiles.findIndex(row => sameProfileKey(profile, row)) === i),
		"CAPACITY_PROFILES_INVALID");
	const records = current.measurements;
	requireStore(!records.length || authority, "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	if (authority) {
		const { sourceCommit: _source, ...installation } = input.context;
		requireStore(isDeepStrictEqual(authority.installation, installation), "RETAINED_SDK_CAPACITY_INPUT_DRIFT");
	}
	const content = new Map<string, Buffer>();
	const add = (key: string, hash: string, bytes: Buffer) => {
		requireStore(digest(bytes) === hash, "CAPACITY_EVIDENCE_HASH_INVALID");
		const prior = content.get(key);
		requireStore(!prior || sameBytes(prior, bytes), "CAPACITY_EVIDENCE_CONFLICT");
		content.set(key, bytes);
	};
	const capacity = (hash: string) => content.get(capacityKey(hash)) ?? readResult(root, capacityKey(hash));
	const results = { profiles, measurements: records, readEvidence(hash: string) {
		const bytes = capacity(hash);
		return bytes && Buffer.from(bytes);
	} };
	const sdkEvidence = authority && { ...authority, measurements: records };
	const writtenTargets: Profile[] = [];
	const handoff: { templateId: string; candidate: Buffer; validation: Buffer }[] = [];
	for (const fresh of rows) {
		const { target, profile, bytes, candidate, validation } = fresh;
		requireStore(!writtenTargets.some(prior => sameProfileKey(prior, profile)), "PREFLIGHT_PROFILE_BATCH_INVALID");
		writtenTargets.push(profile);
		const index = profiles.findIndex(row => sameProfileKey(row, profile));
		const original = authority?.originals.find(row => sameProfileKey(row.profile, profile));
		const drift = "RETAINED_SDK_CAPACITY_INPUT_DRIFT";
		if (input.mode === "retained" && input.requiresHistoricalOriginal) requireStore(original, drift);
		if (target.sourceSha !== undefined) requireStore(target.binding.templateId === "codex" &&
			target.binding.transport === sdk && matchesTemplateDriverProtocol(target.binding) &&
			target.releaseBinding?.templateId === "codex" && target.releaseBinding.transport === sdk &&
			matchesTemplateDriverProtocol(target.releaseBinding) && target.compute?.agent === "eci" &&
			target.compute.session === target.sessionCompute &&
			(target.policy.sessionRuntimePlacement?.compute ?? "eci") === target.sessionCompute, drift);
		if (original) {
			requireStore(input.mode === "retained" && authority && target.sourceSha !== undefined &&
				target.binding.imageDigest !== target.releaseBinding.imageDigest, drift);
			const candidateHash = digest(candidate);
			const validationHash = digest(validation);
			const oldHash = original.profile.conformanceEvidenceHash;
			const previousIndex = records.findIndex(row => row.originalEvidenceHash === oldHash);
			requireStore(index === -1 || isDeepStrictEqual(profiles[index], original.profile), drift);
			const originalBytes = Buffer.from(original.receipt, "base64");
			requireStore(originalBytes.toString("base64") === original.receipt, drift);
			add(capacityKey(oldHash), oldHash, originalBytes);
			add(capacityKey(profile.conformanceEvidenceHash), profile.conformanceEvidenceHash, bytes);
			add(retainedSdkValidationEvidencePath(validationHash), validationHash, validation);
			add(retainedSdkCandidateEvidencePath(candidateHash), candidateHash, candidate);
			const record = { originalEvidenceHash: oldHash, measurementEvidenceHash: profile.conformanceEvidenceHash, validationEvidenceHash: validationHash };
			if (previousIndex === -1) records.push(record);
			else records[previousIndex] = record;
			if (index === -1) profiles.push(original.profile);
			requireStore(hasRetainedSdkCapacity(target, profiles, capacity, {
				...authority, measurements: records,
				readValidation: hash => hash === validationHash ? validation : undefined,
				measurement: { ...authority.measurement, readCandidate: hash => hash === candidateHash ? candidate : undefined },
			}), drift);
			continue;
		}
		const forced = input.mode === "current" || input.explicitCompute || input.replacePlanned ||
			(input.forceLegacy && target.sourceSha === undefined);
		if (index !== -1 && !forced && input.mode === "retained" && input.sameInstallation) {
			const reusable = target.sourceSha === undefined
				? reusableLegacyCapacity(target, sourceSha, results, input.app.validateCapacityBindings)
				: hasRetainedSdkCapacity(target, profiles, capacity, sdkEvidence);
			if (reusable) continue;
		}
		if (index === -1) profiles.push(profile);
		else {
			requireStore(!records.some(record => record.originalEvidenceHash === profiles[index]!.conformanceEvidenceHash),
				"RETAINED_SDK_CAPACITY_INPUT_DRIFT");
			profiles[index] = profile;
		}
		add(capacityKey(profile.conformanceEvidenceHash), profile.conformanceEvidenceHash, bytes);
		if (input.mode === "retained" && target.sourceSha !== undefined)
			requireStore(hasRetainedSdkCapacity(target, profiles, capacity, sdkEvidence), drift);
		if (input.mode === "current") {
			const accepted = json(candidate);
			requireStore(input.app.templateValidationWindowCoversV1(accepted, at) && accepted.validUntil > at + 60_000,
				"TEMPLATE_VALIDATION_ADOPTION_EXPIRED");
			handoff.push({ templateId: target.binding.templateId, candidate, validation });
		}
	}
	parseRetainedSdkMeasurements(records, profiles);

	// Check the full batch before creating any output. Addressed evidence is immutable and lands before the profile pointer.
	for (const [key, bytes] of content) {
		const existing = readResult(root, key);
		requireStore(!existing || sameBytes(existing, bytes), "CAPACITY_EVIDENCE_CONFLICT");
	}
	for (const [key, bytes] of content) {
		const existing = readResult(root, key);
		if (!existing) writeAtomic(root, key, bytes);
		else requireStore(sameBytes(existing, bytes), "CAPACITY_EVIDENCE_CONFLICT");
	}
	const next = jsonBytes({ schemaVersion: 1, sourceSha, profiles, ...(records.length && { retainedSdkMeasurements: records }) });
	requireStore(sameBytes(readResult(root, profilePath), previous), "PREFLIGHT_PROFILE_STORE_CHANGED");
	if (!sameBytes(previous, next)) writeAtomic(root, profilePath, next);
	return { profiles, measurements: records, currentEvidence: handoff };
}

/** Called under the existing production execution lease, once per successful retained result or once for the current batch. */
export async function storeTemplatePreflightProfiles(input: StoreInput) {
	try {
		requireStore(input.mode === "current" || input.mode === "retained", "PREFLIGHT_PROFILE_BATCH_INVALID");
		requireStore(sourcePattern.test(input.sourceSha) && input.app.templateValidationContextV1Schema.safeParse(input.context).success &&
			input.context.sourceCommit === input.sourceSha && typeof input.releaseScoped === "boolean", "PREFLIGHT_PROFILE_BATCH_INVALID");
		const root = canonicalRoot(input.root);
		const rows = await qualify(input, canonicalRoot(input.measurementRoot), Date.now());
		return writeProfiles(input, rows, canonicalRoot(root), Date.now());
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		throw new Error(fixed.has(code) ? code : "PREFLIGHT_PROFILE_STORE_FAILED");
	}
}
