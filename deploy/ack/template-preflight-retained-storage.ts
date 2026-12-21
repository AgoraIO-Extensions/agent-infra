import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { measurementTupleKey, type createPreflightAttemptStore } from "./preflight-attempts.ts";
import { privateJson } from "./private-input.ts";
import { projectProductionMeasurement, type readProductionPreflightProtection } from "./production-template-measurement.ts";
import { storeTemplatePreflightProfiles } from "./template-preflight-profile-store.ts";
import { runRetainedPreflight } from "./template-preflight-retained.ts";
import type { withTemplatePreflightRun } from "./template-preflight-run.ts";

type Batch = Parameters<typeof runRetainedPreflight>[0];
type Store = Extract<Parameters<typeof storeTemplatePreflightProfiles>[0], { mode: "retained" }>;
type StoredTarget = Store["entries"][0]["target"];
type SdkTarget = Extract<StoredTarget, { sourceSha: string }>;
type Run = Parameters<Parameters<typeof withTemplatePreflightRun>[1]>[0];
type Proof = Awaited<ReturnType<typeof readProductionPreflightProtection>>["proof"];
type Attempts = Pick<ReturnType<typeof createPreflightAttemptStore>, "read">;
type Receipt = Parameters<Batch["writeReceipt"]>[0];
type Storage = Pick<Batch, "measurements" | "env" | "context"> & {
	app: Batch["app"] & Store["app"];
	run: Run;
	archiveRoot: string;
	releaseScoped: boolean;
	sameInstallation: boolean;
	forceLegacy?: boolean;
	explicitCompute?: boolean;
	proof: Proof;
	attempts?: Attempts;
	authority?: Store["authority"];
	requiresHistoricalOriginal?(target: SdkTarget): boolean;
};
type Options = Omit<Batch, "app" | "evidenceDirectory" | "store" | "writeReceipt"> & Storage;

const invalidPath = "PREFLIGHT_OUTPUT_NOT_PRIVATE";
const planDrift = "PREFLIGHT_PROTECTED_PLAN_DRIFT";
const sdkDrift = "RETAINED_SDK_CAPACITY_INPUT_DRIFT";
const stampPattern = /^\d{8}T\d{6}Z$/u;
const suffixPattern = /^(?:-[a-f0-9]{64})?$/u;

function requireValue(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function within(parent: string, child: string) {
	const path = relative(parent, child);
	return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

function privateDirectory(path: string) {
	try {
		const dir = lstatSync(path);
		requireValue(isAbsolute(path) && !/[\r\n\0]/u.test(path) && realpathSync(path) === path &&
			dir.isDirectory() && dir.uid === process.getuid?.() && (dir.mode & 0o7777) === 0o700, invalidPath);
		return dir;
	} catch { throw new Error(invalidPath); }
}

function privateMaterial(path: string, directory: string) {
	try {
		const file = lstatSync(path);
		return dirname(path) === directory && realpathSync(path) === path &&
			file.isFile() && file.uid === process.getuid?.() && file.nlink === 1 && (file.mode & 0o7777) === 0o600;
	} catch { return false; }
}

function receiptWriter(run: Run, archiveRoot: string) {
	const archiveEntry = privateDirectory(archiveRoot);
	const runEntry = privateDirectory(run.runDirectory);
	requireValue(!within(run.runDirectory, archiveRoot) && !within(archiveRoot, run.runDirectory) &&
		stampPattern.test(run.stamp) && run.evidenceDirectory === join(run.runDirectory, "evidence") &&
		run.inputDirectory === join(run.runDirectory, "inputs"), invalidPath);
	privateDirectory(run.evidenceDirectory);
	privateDirectory(run.inputDirectory);
	requireValue(privateMaterial(run.grantPrivateKeyFile, run.inputDirectory) &&
		privateMaterial(run.runtimeServiceTokenFile, run.inputDirectory), invalidPath);
	const evidence = join(archiveRoot, "evidence");
	const retained = join(evidence, "retained-capacity");
	const pinned = new Map([[archiveRoot, archiveEntry], [run.runDirectory, runEntry]]);
	function confirm(path: string) {
		const current = privateDirectory(path);
		const prior = pinned.get(path);
		requireValue(!prior || (current.dev === prior.dev && current.ino === prior.ino), invalidPath);
		if (!prior) pinned.set(path, current);
	}
	for (const dir of [evidence, retained]) {
		if (lstatSync(dir, { throwIfNoEntry: false })) confirm(dir);
	}
	function create(path: string) {
		if (!pinned.has(path) && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
		confirm(path);
	}
	function writeReceipt({ suffix, runFileName, bytes }: Receipt) {
		requireValue(suffixPattern.test(suffix) && runFileName === `retained-capacity${suffix}.json`, invalidPath);
		confirm(archiveRoot);
		confirm(run.runDirectory);
		create(evidence);
		create(retained);
		run.write(join(run.runDirectory, runFileName), bytes);
		const stage = mkdtempSync(join(retained, ".retained-receipt-"));
		const stageEntry = privateDirectory(stage);
		const file = join(stage, "receipt.json");
		try {
			writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
			confirm(archiveRoot);
			confirm(evidence);
			confirm(retained);
			// Publish the complete second copy atomically without replacing any previous entry.
			linkSync(file, join(retained, `${run.stamp}${suffix}.json`));
		} finally {
			const current = privateDirectory(stage);
			requireValue(current.dev === stageEntry.dev && current.ino === stageEntry.ino, invalidPath);
			try { if (lstatSync(file, { throwIfNoEntry: false })) unlinkSync(file); }
			finally { rmdirSync(stage); }
		}
	}
	return { writeReceipt, confirmArchive: () => confirm(archiveRoot) };
}

function archiveTarget(target: Batch["measurements"][number]["target"]): StoredTarget {
	requireValue(typeof target.binding.driver === "string" && typeof target.binding.protocol === "string", planDrift);
	// The retained batch verifies the full SDK or ordinary target before admitting any job.
	return target as StoredTarget;
}

const tuple = ({ job, target }: Batch["measurements"][number], { app, context }: Storage) =>
	projectProductionMeasurement(job, context, app.templatePreflightJobCapacityPolicy(job), target.compute?.agent);

async function confirmedSdkAttempt(measurement: Batch["measurements"][number],
	result: Parameters<Batch["store"]>[1], options: Storage) {
	const { attempts, proof, env } = options;
	requireValue(attempts && env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE, planDrift);
	const measured = tuple(measurement, options);
	const key = measurementTupleKey(measured);
	const adoption = await privateJson(join(dirname(env.AGENT_INFRA_PREFLIGHT_PROTECTION_FILE), "preflight-adoptions", key + ".json"));
	requireValue(isDeepStrictEqual(adoption?.tuple, measured) && typeof adoption.attemptId === "string", planDrift);
	const validation = JSON.parse(Buffer.from(result.validation).toString("utf8"));
	const candidateHash = createHash("sha256").update(result.candidate).digest("hex");
	const matched = (await attempts.read(measured)).filter(({ attemptId, origin, terminal }) =>
		attemptId === adoption.attemptId && origin.run === proof.run && origin.attempt === proof.attempt &&
		origin.planSha256 === proof.planSha256 && origin.approvalRef === proof.approvalRef &&
		origin.authorizationRevision === proof.authorizationRevision && isDeepStrictEqual(origin.tool, proof.tool) &&
		origin.validationId === validation.executionId && terminal?.outcome === "passed" &&
		terminal.candidateSha256 === candidateHash && terminal.capacitySha256 === result.profile.conformanceEvidenceHash);
	requireValue(matched.length === 1, sdkDrift);
	return matched[0]!;
}

/** Verify archive authority for the whole batch before returning the scheduler's output handlers. */
export function prepareRetainedPreflightStorage(options: Storage): Pick<Batch, "store" | "writeReceipt"> {
	const { run, measurements, proof, env, context, app, archiveRoot, sameInstallation, releaseScoped, authority } = options;
	requireValue(typeof sameInstallation === "boolean" && typeof releaseScoped === "boolean" &&
		proof?.sourceCommit === context.sourceCommit && proof.schemaVersion === 2 &&
		typeof proof.run === "string" && proof.run === env.GITHUB_RUN_ID &&
		typeof proof.attempt === "string" && proof.attempt === env.GITHUB_RUN_ATTEMPT &&
		Array.isArray(proof.measurementKeys), planDrift);
	const { sourceCommit, ...installation } = context;
	if (authority) requireValue(isDeepStrictEqual(authority.installation, installation), sdkDrift);
	const { writeReceipt, confirmArchive } = receiptWriter(run, archiveRoot);
	const selected = new Set(proof.measurementKeys);
	const originals = new Set<string>();
	for (const measurement of measurements) {
		const { job, target } = measurement;
		requireValue(job.grantPrivateKeyFile === run.grantPrivateKeyFile && job.runtimeServiceTokenFile === run.runtimeServiceTokenFile, planDrift);
		const archived = archiveTarget(target);
		const key = measurementTupleKey(tuple(measurement, options));
		requireValue(selected.has(key) && (job.transport !== "paseo-sdk-pod" || options.attempts), planDrift);
		if (archived.sourceSha !== undefined && options.requiresHistoricalOriginal?.(archived)) {
			requireValue(authority?.originals.some(({ profile }) => profile.imageDigest === archived.binding.imageDigest &&
				profile.resourceConfigurationHash === archived.resourceConfigurationHash &&
				profile.resourceProfileRef === archived.policy.resourceProfileRef), sdkDrift);
			originals.add(key);
		}
	}
	return {
		writeReceipt,
		async store(measurement, result) {
			const target = archiveTarget(measurement.target);
			const attempt = result.job.transport === "paseo-sdk-pod" ? await confirmedSdkAttempt(measurement, result, options) : undefined;
			const currentAuthority = authority && attempt && target.sourceSha !== undefined ? {
				...authority, measurement: { ...authority.measurement,
					attempts: (asked: Parameters<NonNullable<Store["authority"]>["measurement"]["attempts"]>[0]) =>
						asked.binding.imageDigest === target.binding.imageDigest && asked.resourceConfigurationHash === target.resourceConfigurationHash
							? [attempt] : authority.measurement.attempts(asked),
				},
			} : authority;
			confirmArchive();
			const archived = await storeTemplatePreflightProfiles({
				mode: "retained", root: archiveRoot, measurementRoot: run.evidenceDirectory, context, app,
				sourceSha: sourceCommit, releaseScoped, sameInstallation, forceLegacy: options.forceLegacy,
				explicitCompute: options.explicitCompute, replacePlanned: target.sourceSha !== undefined,
				requiresHistoricalOriginal: target.sourceSha !== undefined && originals.has(measurementTupleKey(tuple(measurement, options))),
				authority: currentAuthority, entries: [{ target, result }],
			});
			const hash = result.profile.conformanceEvidenceHash;
			return archived.profiles.some(profile => profile.conformanceEvidenceHash === hash) ||
				archived.measurements.some(record => record.measurementEvidenceHash === hash);
		},
	};
}

/** Save each admitted retained result under the caller's existing lease and protected run. */
export async function runStoredRetainedPreflight(options: Options) {
	if (!options.measurements.length) return { ok: true, code: null, receipts: [], writtenReceipts: [] };
	return runRetainedPreflight({
		...options, evidenceDirectory: options.run.evidenceDirectory, ...prepareRetainedPreflightStorage(options),
	});
}
