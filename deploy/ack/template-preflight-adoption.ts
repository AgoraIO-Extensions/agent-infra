import { createHash } from "node:crypto";
import {
	type BigIntStats, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync,
	renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { TemplateValidationContextV1, adoptTemplateValidationV2 } from "../../packages/model-catalog/src/template-readiness.ts";
import { privateBytesSync } from "./private-input.ts";
import { protectedEvidenceFiles } from "./production-template-measurement.ts";
import type { MeasurementJob, PreparedMeasurement, runProductionMeasurement } from "./template-preflight-measurement.ts";

const drivers = { codex: "codex", claude: "claude", opencode: "acp", pi: "pi" } as const;
type Template = keyof typeof drivers;
const templates = Object.keys(drivers) as Template[];
const malformed = "PREFLIGHT_TEMPLATE_BINDING_INVALID";
const rejected = "TEMPLATE_VALIDATION_REJECTED";
const expired = "TEMPLATE_VALIDATION_ADOPTION_EXPIRED";
const targetError = "PREFLIGHT_TARGET_INVALID";
const fileError = "PREFLIGHT_RESULT_FILE_INVALID";
const archiveError = "PREFLIGHT_ADOPTION_ARCHIVE_FAILED";
const evidenceError = "PREFLIGHT_ADOPTION_EVIDENCE_FAILED";
const evidenceCleanup = "PREFLIGHT_ADOPTION_EVIDENCE_CLEANUP_FAILED";
const archiveCleanup = "PREFLIGHT_ADOPTION_ARCHIVE_CLEANUP_FAILED";
const archiveRecovery = "PREFLIGHT_ADOPTION_ARCHIVE_RECOVERY_REQUIRED";
const handoffError = "PREFLIGHT_ADOPTION_HANDOFF_MISMATCH";
const hashPattern = /^[a-f0-9]{64}$/u;
const storeErrors = new Set([
	"DEPLOYMENT_JSON_INVALID", "CAPACITY_PROFILES_INVALID", "CAPACITY_EVIDENCE_HASH_INVALID",
	"CAPACITY_EVIDENCE_CONFLICT", fileError, "PREFLIGHT_PROFILE_STORE_CHANGED", "PREFLIGHT_PROFILE_BATCH_INVALID",
	"TEMPLATE_CAPACITY_RECEIPT_MISMATCH", rejected, expired, "RETAINED_SDK_CAPACITY_INPUT_DRIFT",
	"RETAINED_SDK_CAPACITY_AMBIGUOUS",
]);
const rejectionReasons = new Set([
	"VALIDATION_PATH_INVALID", "VALIDATION_FILE_INVALID", "VALIDATION_JSON_INVALID", "VALIDATION_SHAPE_INVALID",
	"VALIDATION_UNBOUNDED", "VALIDATION_TUPLE_INVALID", "VALIDATION_EXPIRED_OR_CLOCK_INVALID",
	"PREFLIGHT_PATH_INVALID", "PREFLIGHT_FILE_INVALID", "PREFLIGHT_JSON_INVALID", "PREFLIGHT_SHAPE_INVALID",
	"PREFLIGHT_UNBOUNDED", "PREFLIGHT_TUPLE_INVALID", "PREFLIGHT_TRANSPORT_INVALID", targetError,
]);

type Success = Extract<Awaited<ReturnType<typeof runProductionMeasurement>>, { ok: true }>;
type Measurement = { prepared: PreparedMeasurement; result: Success };
type Compute = { agent: "eci" | "acs"; session: "eci" | "acs" };
type Expectation = Pick<MeasurementJob, "templateId" | "driver" | "imageDigest" | "transport" |
	"companionCpuLimitPercent" | "configurationRevision" | "modelId"> & { validationFile: string; preflightFile: string };
type Expectations = { schemaVersion: 1; sourceSha: string; minValidityMs: number; templates: Expectation[] };
type AdoptionInput = Pick<Parameters<typeof adoptTemplateValidationV2>[0], "candidate" | "candidateFileSha256" | "preflightFileSha256"> & {
	templateId: string; candidateBytes: Uint8Array; preflightBytes: Uint8Array;
};
type ValidationRow = { templateId: string; status: string; reason?: string; imageDigestHash?: string;
	configurationRevisionHash?: string; modelIdHash?: string; validatedAt?: number; validUntil?: number };
type Report = { schemaVersion: number; kind: string; sourceSha: string; pass: boolean; results: ValidationRow[] };
type App = {
	renderedCodexAcsPlacementV1(rendered: string, namespace: string): Compute | undefined;
	validateTemplateValidationExpectations(input: Expectations, scope: { now: number; acs: boolean }): Promise<Report>;
	readTemplateValidationAdoptionInputs(input: Expectations, context: TemplateValidationContextV1,
		trial: false, acs: boolean): Promise<AdoptionInput[]>;
	adoptTemplateValidationV2: typeof adoptTemplateValidationV2;
};

type CapacityItem = {
	target: PreparedMeasurement["target"] & { binding: PreparedMeasurement["target"]["binding"] & { driver: string; protocol: string } };
	result: Success;
};
type CapacityRequest = {
	mode: "current"; root: string; releaseScoped: boolean; context: TemplateValidationContextV1;
	measurementRoot: string; sourceSha: string; entries: readonly CapacityItem[]; compute?: Compute;
};
type Handoff = { currentEvidence: readonly { templateId: string; candidate: Uint8Array; validation: Uint8Array }[] };
type Options = {
	measurements: readonly Measurement[]; rendered: string; context: TemplateValidationContextV1;
	archiveRoot: string; evidenceDirectory: string; releaseScoped: boolean; app: App; now?: () => number;
	/** Use the current capacity store under the existing production execution lease. */
	storeCapacity(batch: CapacityRequest): Promise<Handoff>;
};

function copyResult(result: Success): Success {
	return { ...structuredClone(result), bytes: Buffer.from(result.bytes), candidate: Buffer.from(result.candidate),
		validation: Buffer.from(result.validation) };
}

class AdoptionError extends Error {}
function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new AdoptionError(code);
}
const hasCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const parse = (data: Uint8Array) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
const normalize = (value: unknown) => JSON.parse(JSON.stringify(value));
const uid = () => BigInt(process.getuid?.() ?? -1);
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sameEntry = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const pathString = (value: string) => isAbsolute(value) && !/[\0\n\r]/u.test(value);
function requireDirectory(path: string) {
	const entry = stat(path);
	requireValue(entry !== undefined && pathString(path) && entry.isDirectory() && entry.uid === uid() && !(entry.mode & 0o077n) &&
		realpathSync(path) === path, fileError);
	return entry;
}

type Snapshot = { entry: BigIntStats; bytes: Buffer };
function snapshot(file: string, stagedEvidence?: BigIntStats): Snapshot | undefined {
	const entry = stat(file);
	if (!entry) return undefined;
	const links = entry.nlink === 1n || (entry.nlink === 2n && stagedEvidence && sameEntry(entry, stagedEvidence));
	requireValue(entry.isFile() && entry.uid === uid() && links && !(entry.mode & 0o077n) &&
		realpathSync(file) === file, fileError);
	const bytes = privateBytesSync(file);
	const after = stat(file);
	requireValue(after && sameEntry(entry, after) && entry.size === after.size &&
		entry.mtimeNs === after.mtimeNs && entry.ctimeNs === after.ctimeNs, fileError);
	return { entry, bytes };
}

function archivePath(root: string, key: string, create = false) {
	const parts = key.split("/");
	let parent = root;
	requireDirectory(root);
	for (const part of parts.slice(0, -1)) {
		parent = join(parent, part);
		const entry = stat(parent);
		if (!entry && create) mkdirSync(parent, { mode: 0o700 });
		if (entry || create) requireDirectory(parent);
	}
	return join(parent, parts.at(-1)!);
}

function makeRows({ measurements, context, rendered, app, evidenceDirectory }: Options) {
	const compute = app.renderedCodexAcsPlacementV1(rendered, context.namespace);
	requireValue(!compute || ((compute.agent === "acs" || compute.session === "acs") &&
		["eci", "acs"].includes(compute.agent) && ["eci", "acs"].includes(compute.session)), malformed);
	const ids: Template[] = compute ? ["codex"] : templates;
	requireValue(measurements.length === ids.length, malformed);
	const folders = new Set<string>();
	const rows = ids.map(id => {
		const found = measurements.filter(item => item.prepared.job.templateId === id);
		requireValue(found.length === 1, malformed);
		const { prepared, result } = found[0]!;
		const { job } = result;
		const { target } = prepared;
		const binding = target.binding;
		requireValue(prepared.mode === "current" && result.ok === true && result.attempts === 1 &&
			job.templateId === id && binding.templateId === id && job.driver === drivers[id] &&
			job.imageDigest === binding.imageDigest && job.transport === binding.transport &&
			(binding.driver === undefined || job.driver === binding.driver) &&
			(binding.protocol === undefined || job.protocol === binding.protocol) &&
			job.companionCpuLimitPercent === binding.companionCpuLimitPercent &&
			job.outputDirectory === result.outputDirectory &&
			isDeepStrictEqual(normalize(job), normalize({ ...prepared.job, outputDirectory: job.outputDirectory })) &&
			isDeepStrictEqual(result.target, target), malformed);
		requireValue(job.sourceCommit === context.sourceCommit &&
			isDeepStrictEqual(job.validationContext, context), targetError);
		if (compute) requireValue(job.transport === "paseo-sdk-pod" && target.sessionCompute === compute.session &&
			(target.policy.sessionRuntimePlacement?.compute ?? "eci") === compute.session &&
			(!target.compute || isDeepStrictEqual(target.compute, compute)), malformed);
		else requireValue(target.sessionCompute !== "acs" && target.compute?.agent !== "acs" && target.compute?.session !== "acs", malformed);

		const path = job.outputDirectory;
		const child = relative(evidenceDirectory, path);
		requireValue(child && !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep) && !folders.has(path), fileError);
		requireDirectory(path);
		folders.add(path);
		const files = protectedEvidenceFiles(id);
		const expected: Expectation = {
			templateId: id, driver: job.driver, imageDigest: job.imageDigest, configurationRevision: job.configurationRevision,
			modelId: job.modelId, ...(job.transport === undefined ? {} : { transport: job.transport }),
			...(job.companionCpuLimitPercent === undefined ? {} : { companionCpuLimitPercent: job.companionCpuLimitPercent }),
			validationFile: join(path, files.candidate), preflightFile: join(path, files.validation),
		};
		const item: CapacityItem = {
			target: structuredClone({ ...target, binding: { ...binding, driver: job.driver, protocol: job.protocol } }),
			result: copyResult(result),
		};
		return { id, expected, item, capacityPath: join(path, files.capacity) };
	});
	return { rows, compute, ids };
}

function removeStage(path: string, original: BigIntStats) {
	requireValue(sameEntry(requireDirectory(path), original), fileError);
	rmSync(path, { recursive: true });
}

function evidenceSnapshot(file: string, prefix: string) {
	const entry = stat(file);
	if (entry?.nlink === 2n) {
		// A process can stop between publishing the complete hard link and removing its staging name.
		// Accept only a second name in a private staging directory for this exact evidence file.
		const parent = dirname(file);
		for (const name of readdirSync(parent, { withFileTypes: true })) {
			if (!name.isDirectory() || !name.name.startsWith(prefix)) continue;
			const staging = join(parent, name.name);
			requireDirectory(staging);
			const pending = stat(join(staging, basename(file)));
			if (pending?.isFile() && sameEntry(entry, pending)) return snapshot(file, pending);
		}
	}
	return snapshot(file);
}

function evidence(file: string, value: object) {
	const parent = dirname(file);
	const name = basename(file);
	const prefix = `.template-preflight-evidence-${name}-`;
	requireDirectory(parent);
	const next = jsonBytes(value);
	const previous = evidenceSnapshot(file, prefix);
	if (previous) {
		requireValue(previous.bytes.equals(next), fileError);
		return;
	}

	let staging;
	try { staging = mkdtempSync(join(parent, prefix)); }
	catch { throw new AdoptionError(evidenceError); }
	const original = requireDirectory(staging);
	let failure: AdoptionError | undefined;
	let cleanup: typeof evidenceCleanup | undefined;
	try {
		const pending = join(staging, name);
		writeFileSync(pending, next, { mode: 0o600, flag: "wx", flush: true });
		requireValue(snapshot(pending)?.bytes.equals(next), evidenceError);
		try {
			linkSync(pending, file);
		} catch (error) {
			if (!hasCode(error, "EEXIST")) throw error;
			requireValue(evidenceSnapshot(file, prefix)?.bytes.equals(next), fileError);
		}
	} catch (error) {
		failure = error instanceof AdoptionError ? error : new AdoptionError(evidenceError);
	} finally {
		try { removeStage(staging, original); }
		catch { cleanup = evidenceCleanup; }
	}
	if (failure) throw new AdoptionError(failure.message, cleanup ? { cause: new AdoptionError(cleanup) } : undefined);
	return cleanup;
}

function reportEvidence(report: Report, ids: readonly Template[], sourceSha: string) {
	requireValue(report.schemaVersion === 1 && report.kind === "ack-template-validation" && report.sourceSha === sourceSha &&
		typeof report.pass === "boolean" && Array.isArray(report.results) && report.results.length === ids.length, rejected);
	const results = ids.map(templateId => {
		const matches = report.results.filter(row => row.templateId === templateId);
		requireValue(matches.length === 1, rejected);
		const row = matches[0]!;
		if (row.status === "failed") return { templateId, status: "failed",
			reason: row.reason && rejectionReasons.has(row.reason) ? row.reason : "VALIDATION_FAILED" };
		requireValue(row.status === "passed" && [row.imageDigestHash, row.configurationRevisionHash, row.modelIdHash]
			.every(item => typeof item === "string" && hashPattern.test(item)) &&
			Number.isSafeInteger(row.validatedAt) && Number.isSafeInteger(row.validUntil), rejected);
		return { templateId, status: "passed", imageDigestHash: row.imageDigestHash,
			configurationRevisionHash: row.configurationRevisionHash, modelIdHash: row.modelIdHash,
			validatedAt: row.validatedAt, validUntil: row.validUntil };
	});
	requireValue(report.pass === results.every(row => row.status === "passed"), rejected);
	return { schemaVersion: 1, kind: "ack-template-validation", sourceSha, results, pass: report.pass };
}

function confirmReceipts(rows: ReturnType<typeof makeRows>["rows"]) {
	for (const { expected, item: { result }, capacityPath } of rows) {
		for (const [path, bytes] of [[expected.validationFile, result.candidate], [expected.preflightFile, result.validation],
			[capacityPath, result.bytes]] as const)
			requireValue(snapshot(path)?.bytes.equals(Buffer.from(bytes)), rejected);
	}
}

type PlannedFile = { key: string; next: Buffer; before: Snapshot | undefined };
function publishArchive(root: string, planned: readonly PlannedFile[]) {
	const changes = planned.filter(({ key, before, next }) => {
		const live = snapshot(archivePath(root, key));
		requireValue(live && before ? sameEntry(live.entry, before.entry) && live.bytes.equals(before.bytes) : !live && !before, archiveError);
		return !before?.bytes.equals(next);
	});
	if (!changes.length) return;
	const staging = mkdtempSync(join(root, ".template-preflight-adoption-"));
	const original = requireDirectory(staging);
	const published: Array<{ file: string; written: Snapshot; backup?: string }> = [];
	let preserve = false;
	let failed = false;
	try {
		const pending = changes.map(({ key, next, before }, index) => {
			const file = archivePath(root, key, true);
			const live = snapshot(file);
			requireValue(live && before ? sameEntry(live.entry, before.entry) && live.bytes.equals(before.bytes) : !live && !before, archiveError);
			const staged = join(staging, `${index}.next`);
			writeFileSync(staged, next, { mode: 0o600, flag: "wx", flush: true });
			const backup = before && join(staging, `${index}.previous`);
			if (backup && before) writeFileSync(backup, before.bytes, { mode: 0o600, flag: "wx", flush: true });
			return { key, before, file, staged, backup, written: snapshot(staged)! };
		});
		for (const { key, before, file, staged, backup, written } of pending) {
			const live = snapshot(archivePath(root, key));
			requireValue(live && before ? sameEntry(live.entry, before.entry) && live.bytes.equals(before.bytes) : !live && !before, archiveError);
			renameSync(staged, file);
			published.push({ file, written, backup });
		}
	} catch {
		failed = true;
		for (const { file, written, backup } of published.reverse()) {
			try {
				const live = snapshot(file);
				requireValue(live && sameEntry(live.entry, written.entry) && live.bytes.equals(written.bytes), archiveError);
				if (backup) renameSync(backup, file);
				else unlinkSync(file);
			} catch { preserve = true; }
		}
	}

	let cleanup: typeof archiveCleanup | typeof archiveRecovery | undefined;
	if (preserve) cleanup = archiveRecovery;
	else {
		try { removeStage(staging, original); }
		catch { cleanup = archiveCleanup; }
	}
	if (failed) throw new AdoptionError(archiveError, cleanup ? { cause: new AdoptionError(cleanup) } : undefined);
	return cleanup;
}

/** Adopt one selected ordinary batch after the existing protected measurement and before any result is consumable. */
export async function adoptCurrentTemplatePreflight(options: Options) {
	const cleanupWarnings: Array<typeof evidenceCleanup | typeof archiveCleanup> = [];
	try {
		const { archiveRoot, evidenceDirectory, releaseScoped, app, now = Date.now } = options;
		const context = structuredClone(options.context);
		requireDirectory(archiveRoot);
		requireDirectory(evidenceDirectory);
		requireValue(/^[a-f0-9]{40}$/u.test(context.sourceCommit) && typeof releaseScoped === "boolean", targetError);
		const sourceSha = context.sourceCommit;
		const { rows, compute, ids } = makeRows({ ...options, context });
		const expectations: Expectations = { schemaVersion: 1, sourceSha, minValidityMs: 300_000, templates: rows.map(row => row.expected) };
		const expectationsCleanup = evidence(join(evidenceDirectory, "template-validations.json"), expectations);
		if (expectationsCleanup) cleanupWarnings.push(expectationsCleanup);
		// Refuse linked files before handing paths to the selected App. Missing receipts are reported by its validator.
		for (const { expected } of rows) {
			snapshot(expected.validationFile);
			snapshot(expected.preflightFile);
		}
		let report: ReturnType<typeof reportEvidence>;
		try {
			report = reportEvidence(await app.validateTemplateValidationExpectations(expectations, { now: now(), acs: Boolean(compute) }), ids, sourceSha);
		} catch { throw new AdoptionError(rejected); }
		const reportCleanup = evidence(join(evidenceDirectory, "template-validation.json"), report);
		if (reportCleanup) cleanupWarnings.push(reportCleanup);
		requireValue(report.pass, rejected);

		let inputs: AdoptionInput[];
		try { inputs = await app.readTemplateValidationAdoptionInputs(expectations, context, false, Boolean(compute)); }
		catch (error) { throw new AdoptionError(error instanceof Error && error.message === targetError ? targetError : rejected); }
		requireValue(inputs.length === rows.length, rejected);
		confirmReceipts(rows);
		const adoptedAt = now();
		requireValue(Number.isSafeInteger(adoptedAt) && adoptedAt >= 0, expired);
		const prefix = releaseScoped ? `release-config/${sourceSha}/` : "";
		const executionIds = new Set<string>();
		const planned: PlannedFile[] = [];
		const records: PlannedFile[] = [];
		const timeLimits: number[] = [];
		const plan = (files: PlannedFile[], key: string, next: Buffer) =>
			files.push({ key, next, before: snapshot(archivePath(archiveRoot, key)) });
		for (const { id, item: { result } } of rows) {
			const found = inputs.filter(input => input.templateId === id);
			requireValue(found.length === 1, rejected);
			const input = found[0]!;
			const candidate = parse(result.candidate);
			requireValue(isDeepStrictEqual(candidate, input.candidate) &&
				Buffer.from(input.candidateBytes).equals(Buffer.from(result.candidate)) &&
				Buffer.from(input.preflightBytes).equals(Buffer.from(result.validation)) &&
				input.candidateFileSha256 === digest(result.candidate) && input.preflightFileSha256 === digest(result.validation) &&
				typeof candidate.executionId === "string" && !executionIds.has(candidate.executionId), rejected);
			requireValue(candidate.validatedAt <= adoptedAt && candidate.validUntil > adoptedAt + 60_000, expired);
			executionIds.add(candidate.executionId);
			timeLimits.push(candidate.validUntil);
			let adopted;
			try { adopted = app.adoptTemplateValidationV2({ ...input, context, adoptedAt }); }
			catch { throw new AdoptionError(rejected); }
			requireValue(adopted.schemaVersion === 2 && adopted.kind === "adopted-template-validation" &&
				isDeepStrictEqual(adopted.candidate, candidate) && adopted.adoption.adoptedAt === adoptedAt &&
				isDeepStrictEqual(adopted.adoption.target, context) &&
				adopted.adoption.provenance.candidateFileSha256 === input.candidateFileSha256 &&
				adopted.adoption.provenance.preflightFileSha256 === input.preflightFileSha256, rejected);
			plan(planned, `${prefix}evidence/template-validation/${id}/candidate.json`, Buffer.from(result.candidate));
			plan(planned, `${prefix}evidence/template-validation/${id}/preflight.json`, Buffer.from(result.validation));
			plan(records, `${prefix || "config/"}api/template-validation-${id}.json`, jsonBytes(adopted));
		}

		let capacity: Handoff;
		try { capacity = await options.storeCapacity({ mode: "current", root: archiveRoot, sourceSha, releaseScoped,
			context: structuredClone(context), measurementRoot: evidenceDirectory,
			entries: rows.map(({ item: { target, result } }) => ({ target: structuredClone(target), result: copyResult(result) })),
			...(compute && { compute: { ...compute } }) }); }
		catch (error) {
			const code = error instanceof Error ? error.message : "";
			throw new AdoptionError(storeErrors.has(code) ? code : "PREFLIGHT_PROFILE_STORE_FAILED");
		}
		requireValue(Array.isArray(capacity?.currentEvidence) && capacity.currentEvidence.length === rows.length, handoffError);
		for (const { id, item: { result } } of rows) {
			const matches = capacity.currentEvidence.filter(item => item?.templateId === id);
			requireValue(matches.length === 1 && matches[0]!.candidate instanceof Uint8Array &&
				matches[0]!.validation instanceof Uint8Array && Buffer.from(matches[0]!.candidate).equals(Buffer.from(result.candidate)) &&
				Buffer.from(matches[0]!.validation).equals(Buffer.from(result.validation)), handoffError);
		}
		// Do not adopt from bytes that moved after the store's own validation.
		confirmReceipts(rows);
		const finishedAt = now();
		requireValue(Number.isSafeInteger(finishedAt) && finishedAt >= adoptedAt &&
			timeLimits.every(limit => limit > finishedAt + 60_000), expired);
		const cleanup = publishArchive(archiveRoot, [...planned, ...records]);
		if (cleanup === archiveCleanup) cleanupWarnings.push(cleanup);
		return { adoptedAt, templates: ids, ...(cleanupWarnings.length && { cleanupWarnings }) };
	} catch (error) {
		const failure = error instanceof AdoptionError ? error : new AdoptionError(archiveError);
		if (!cleanupWarnings.length) throw failure;
		const cleanup = cleanupWarnings.map(code => new AdoptionError(code));
		if (failure.cause instanceof AdoptionError) cleanup.push(failure.cause);
		throw new AdoptionError(failure.message, { cause: new AggregateError(cleanup) });
	}
}
