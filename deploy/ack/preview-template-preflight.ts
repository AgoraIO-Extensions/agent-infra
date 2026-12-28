import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { activeArchive, checkArchiveProjection, type PreviewInstallationSlot } from "./preview-installation.ts";
import { pack, paseoStdioBindingFile, preflightCapacityInputSha256, restore, type ResultSnapshot } from "./preflight-results.ts";
import { checkInitialPreflightJob, initialPreflightWindow, type InitialWindow } from "./preview-initial-evidence.ts";
import { initialExecutionId, initialMeasurement, initialTrialBatch, type InitialTrialJob, readInitialAccount, runInitialMeasurement } from "./preview-initial-measurement.ts";
import type { P3Input } from "./preview-deployment-inputs.ts";
import { modelPrefixDigest } from "./preview-p3-model-prefix.ts";
import { hasModelShares } from "./preview-p3-scope.ts";
import { verifyPreviewOrdinaryDiffReadback } from "./preview-ordinary-diff.ts";
import { p3Application, p3Deadline, p3SequenceError } from "./preview-p3-sequence.ts";
import { privateBytesSync } from "./private-input.ts";
import { checkInitialRelayBinding, checkInitialTurn, namedWithdrawalCheck, namedWriterWindow, previewMeasurementIntentLog, readInitialResultFiles, type InitialRelay } from "./template-model-egress.ts";
import { previewImagePullContext, readPreviewInput } from "./preview-render-values.ts";
import { previewClaudePaseoBinding, previewTemplateBindings } from "./preview-template-inputs.ts";
import { loadAppSourceModule } from "./app-executor.ts";
import type { renderPreviewChart } from "./preview-chart.ts";
import { formatPreviewPreflightFailure, readPreviewPreflightFailure } from "./template-preflight-failure-codes.mjs";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (bytes: Buffer) => JSON.parse(bytes.toString("utf8"));
const encodedJson = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const save = (file: string, bytes: Buffer | string) => {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
	return file;
};

type Client = (args: string[], input?: string) => string;
type InitialFiles = NonNullable<Awaited<ReturnType<typeof initialFiles>>>;
type Measurement = { job: any; directory: string; initial?: InitialFiles["hashes"] & { resourcesSha256: string };
	named?: Pick<InitialFiles, "item" | "capacity"> };
const templates = ["codex", "claude", "opencode", "pi"] as const;
const minValidityMs = 300_000;
type Validity = { validatedAt: number; validUntil: number };
const reuseLimit = (candidate: Validity) =>
	Math.min(candidate.validUntil, candidate.validatedAt + 3_600_000) - minValidityMs;

// Only the protected install -> ordinary transition can select this archive.
// The deployment has already checked sourceRun, configuration version and the
// live namespace. A descriptor on a later candidate is not this transition.
export function pinOrdinaryPreflight(slot: PreviewInstallationSlot, env: NodeJS.ProcessEnv,
	input: Extract<P3Input, { stage: "ordinary" }>, revision: number, checkDeployment: () => void) {
	const bound = structuredClone(input);
	const { stage, previousRun, previousAttempt, previousVersion, version, ordinary, sourceIdentity } = bound;
	const { snapshot, run, attempt } = ordinary.previousApply;
	assert(stage === "ordinary" && slot.id === "p3" && run === previousRun && previousAttempt === 1 && attempt === 1 &&
		env.GITHUB_RUN_ATTEMPT === "1" && Number(env.GITHUB_RUN_ID) > run && previousVersion !== version &&
		version === env.PREVIEW_CONFIGURATION_VERSION && snapshot.revision === revision &&
		snapshot.applicationSha === env.PREVIEW_PRIVATE_SHA && snapshot.namespace === "agent-infra-preview-p3", p3SequenceError);
	const capacity = join(slot.laneRoot, ".secrets/p3/config/worker/session-capacity.json");
	function checkInput() {
		assert(isDeepStrictEqual(input, bound) && env.PREVIEW_CONFIGURATION_VERSION === version &&
			env.PREVIEW_PRIVATE_SHA === snapshot.applicationSha && Date.now() < p3Deadline, p3SequenceError);
		verifyPreviewOrdinaryDiffReadback({ descriptor: ordinary, phase: "apply", source: sourceIdentity });
	}
	const read = (beforeRead?: () => void) => {
		checkInput();
		const prior = activeArchive(slot, beforeRead);
		beforeRead?.();
		assert(prior && prior.revision === String(revision) && !prior.snapshot.codexOnly &&
			prior.snapshot.source === p3Application && prior.origin.branch === "main" &&
			prior.origin.runId === String(run) && prior.origin.attempt === "1" &&
			prior.installationId === snapshot.installationId &&
			prior.snapshot.capacity === preflightCapacityInputSha256(privateBytesSync(capacity)) &&
			!Object.keys(prior.snapshot.files).some(name => name.includes("paseo-stdio") || name.includes("claude-paseo")),
		"PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH");
		return prior;
	};
	const original = read();
	const reuseBefore = Math.min(...templates.map(id => {
		const candidate = json(Buffer.from(original.snapshot.files["evidence/template-validation/" + id + "/candidate.json"]!, "base64"));
		assert(candidate.templateId === id && Number.isSafeInteger(candidate.validatedAt) && candidate.validatedAt <= Date.now() &&
			Number.isSafeInteger(candidate.validUntil), p3SequenceError);
		return reuseLimit(candidate);
	}));
	function checkTime() {
		checkInput();
		assert(Date.now() < reuseBefore, "VALIDATION_EXPIRED_OR_CLOCK_INVALID");
	}
	checkTime();
	function verifyArchive() {
		const current = read(checkTime);
		assert(current.encoded === original.encoded, "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH");
		checkTime();
		return current;
	}
	return {
		stage, namespaceUid: snapshot.namespaceUid, installationId: snapshot.installationId, encoded: original.encoded,
		checkDeployment,
		readCurrent() {
			checkDeployment();
			return verifyArchive();
		},
		// The status marker changes to "changing" before Helm consumes the file.
		// The installed Helm revision and its bytes must still be the original.
		beforeHelm(file: string, configuration: Parameters<typeof checkArchiveProjection>[1]) {
			assert(privateBytesSync(file).equals(Buffer.from(original.encoded)), "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH");
			checkArchiveProjection(original.snapshot, configuration);
			verifyArchive();
		},
	};
}

type Input = {
	slot: PreviewInstallationSlot;
	release: Parameters<typeof previewImagePullContext>[1];
	chart: Awaited<ReturnType<typeof renderPreviewChart>>;
	work: string;
	env: NodeJS.ProcessEnv;
	kube: Client;
	log?: number;
	assertMaterialsCurrent?: (initialRelayFile?: string) => { readonly keySha256: string } | void;
	useMaterialWindow?: (current: InitialWindow) => void;
	initialDeadline?: number;
	initialRelay?: InitialRelay;
	ordinary?: ReturnType<typeof pinOrdinaryPreflight>;
	assertCandidateCurrent?: () => void;
	installedWithdrawalArchive?: string;
	paseoStdioWriter?: { runId: string; attempt: string };
};

function verifyPreflightCaches(namespace: string, images: string[], documents: Record<string, any>[], kube: Client, strict: boolean) {
	const name = namespace + "-session-image-cache";
	const raw = kube(["get", "validatingadmissionpolicy", name, "--ignore-not-found", "-o", "json"]);
	const policies = [
		...(raw ? [JSON.parse(raw)] : []),
		...documents.filter(doc => doc.kind === "ValidatingAdmissionPolicy" && doc.metadata?.name === name),
	];
	assert(policies.length || !strict, "PREVIEW_PREFLIGHT_CACHE_POLICY_MISSING");
	if (!policies.length) return;
	const caches = JSON.parse(kube(["get", "imagecaches.eci.alibabacloud.com", "-o", "json"])).items;
	const invalid = "PREVIEW_PREFLIGHT_CACHE_NOT_READY";
	const groups = policies.map(policy => {
		assert(policy.kind === "ValidatingAdmissionPolicy" && policy.metadata?.name === name && !policy.metadata.deletionTimestamp &&
			policy.metadata.labels?.["app.kubernetes.io/name"] === "agent-infra" &&
			policy.spec?.matchConstraints?.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] === namespace, invalid);
		const entries = JSON.parse(policy.spec.variables.find((variable: any) => variable.name === "caches")?.expression);
		assert(entries && typeof entries === "object" && !Array.isArray(entries) && Object.keys(entries).length, invalid);
		const seen = new Set<string>();
		for (const [id, group] of Object.entries(entries)) {
			assert(/^imc-[a-z0-9]+$/u.test(id) && Array.isArray(group) && group.length && new Set(group).size === group.length &&
				group.every(image => typeof image === "string"), invalid);
			const key = JSON.stringify([...group].sort());
			assert(!seen.has(key), invalid);
			seen.add(key);
			const matches = caches.filter((cache: any) => cache.status?.imageCacheId === id);
			const [cache] = matches;
			const labels = cache?.metadata?.labels;
			const owner = labels?.["agent-infra.agora.io/cache-owner"];
			assert(matches.length === 1 && (owner === "agent-infra-release-cache-v1" ||
				(owner === namespace && labels["app.kubernetes.io/name"] === "agent-infra")) &&
				!cache.metadata.deletionTimestamp && cache.status.phase === "Ready" &&
				(!cache.status.expireDateTime || Date.parse(cache.status.expireDateTime) > Date.now() + 300_000) &&
				Array.isArray(cache.spec?.images) && cache.spec.images.length === group.length &&
				group.every(image => cache.spec.images.includes(image)), invalid);
		}
		return Object.values(entries) as string[][];
	});
	assert(images.every(image => groups.at(-1)!.some(group => group.length === 1 && group[0] === image)), invalid);
}

type Prepared = {
	prepared: string[];
	stage: string;
	workspace: string;
	env: NodeJS.ProcessEnv;
	log?: number;
	attempts: number;
	check(): void;
	assertMaterialsCurrent?: Input["assertMaterialsCurrent"];
	initialDeadline?: number;
	initialRelay?: InitialRelay;
	initialBatch?: { publicKey: KeyObject; jobs: ReadonlyMap<string, object>; window?: ReturnType<typeof initialPreflightWindow>;
		useMaterialWindow?: Input["useMaterialWindow"];
		checkTrial?: Awaited<ReturnType<typeof initialTrialBatch>>;
		policy: object; checkCapacity?(id: string, directory: string, bytes: Buffer): void };
	sessionCompute?: "eci" | "acs";
};

// Neither a local file nor a zero exit can advance the batch or the Claude
// pair. Other slots keep their normal result handling.
function stopUnconfirmedMeasurement(log: number, result: Awaited<ReturnType<typeof runInitialMeasurement>>): never {
	const { status, stderr, timedOut, signal } = result;
	const diagnostic = readPreviewPreflightFailure(status, stderr) ??
		(status === 0 ? { stage: "terminal-evidence", code: "TEMPLATE_PREFLIGHT_BINDING_INVALID" } :
			{ stage: "unknown", code: timedOut ? "TIMEOUT" : signal ? "ABORTED" : "CHILD_EXIT" });
	writeFileSync(log, formatPreviewPreflightFailure(diagnostic.stage, diagnostic.code) + "\n");
	throw new Error("PREVIEW_PREFLIGHT_MEASUREMENT_FAILED", { cause: { stderr: diagnostic.code + "\nTEMPLATE_PREFLIGHT_FAILED\n" } });
}

// The deploy writer owns the release policy and the original nonce. Keep
// the exact files it checked while the temporary directory still exists,
// including when a child lost its answer during cleanup. These hashes are
// for reconciliation only, never a substitute for an authorised read.
async function initialFiles(job: Parameters<typeof readInitialResultFiles>[0] & { driver: string; worktree: string },
	app: string | undefined, policy: object, log: number, compute?: "acs" | "eci") {
	const directory = job.outputDirectory;
	const prefix = "initial-local executionSha256=" + hash(Buffer.from(initialExecutionId(job.initialMeasurement))) + " ";
	try {
		if (!lstatSync(join(directory, "in-flight.json"), { throwIfNoEntry: false })) return;
		const files = await readInitialResultFiles(job);
		const { raw } = files;
		assert(app && app === job.worktree && policy);
		const validator = await loadAppSourceModule(app, "deploy/ack/template-validation.mjs", [
			"readSingleAgentTemplateValidationInput", "assertTemplateCapacityReceipt", "templatePreflightValidationReceipt",
		], "PREVIEW_APP_SOURCE_UNSUPPORTED");
		const { templateId, driver, imageDigest, configurationRevision, modelId, transport, sourceCommit: sourceSha } = job;
		const expected = { templateId, driver, imageDigest, configurationRevision, modelId, transport,
			...(job.paseoStdioCandidate && { paseoStdio: true }),
			validationFile: join(directory, "template-validation-" + templateId + ".candidate.json"),
			preflightFile: join(directory, "template-model-validation.receipt.json") };
		const item = await validator.readSingleAgentTemplateValidationInput(
			{ schemaVersion: 1, sourceSha, minValidityMs, templates: [expected] }, templateId, job.validationContext, compute, policy);
		const projected = validator.templatePreflightValidationReceipt({ ...raw, validationTarget: job.validationContext });
		assert(item.candidate.executionId === raw.executionId && isDeepStrictEqual(item.preflight, projected));
		const capacity = privateBytesSync(join(directory, "runtime-capacity.receipt.json"));
		const receipt = json(capacity);
		assert(receipt.submittedAt === raw.submittedAt && (!compute || item.capacityFileSha256 === hash(capacity)));
		validator.assertTemplateCapacityReceipt(receipt, projected, expected, sourceSha, compute, policy);
		const hashes = { ...files.hashes, candidateSha256: item.candidateFileSha256 as string,
			preflightSha256: item.preflightFileSha256 as string, capacitySha256: hash(capacity) };
		writeFileSync(log, prefix + JSON.stringify(hashes) + "\n");
		return { files, hashes, capacity, item };
	} catch {
		writeFileSync(log, prefix + "unavailable\n");
	}
}

function confirmInitialResult(value: unknown, local: InitialFiles) {
	const { files, hashes } = local;
	const { cleanup } = files;
	const { candidateSha256, preflightSha256, capacitySha256 } = hashes;
	const turn = checkInitialTurn((value as { turn: unknown }).turn, files, candidateSha256);
	assert(cleanup !== "unavailable" && Object.values(cleanup.states).every(state => state === "absent" || state === "deleted") &&
		isDeepStrictEqual(value, { turn, cleanup, preflightSha256, capacitySha256 }));
	return { turn, cleanup };
}

function confirmInitialAccounts(turn: ReturnType<typeof checkInitialTurn>, { raw }: InitialFiles["files"], log: number, label = "initial") {
	const { intentSha256 } = turn;
	for (const [index, operation] of turn.operations.entries()) {
		try {
			const account = readInitialAccount(turn, index, raw);
			writeFileSync(log, label + "-account " + JSON.stringify({ intentSha256, ...account }) + "\n");
		} catch {
			writeFileSync(log, label + "-account " + JSON.stringify({ intentSha256, ...operation, account: "unknown" }) + "\n");
			throw new Error("PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
		}
	}
}

function checkInitialOriginals({ job, directory, initial }: Measurement, beforeRead?: () => void) {
	function matches(name: string, digest: string) {
		beforeRead?.();
		return hash(privateBytesSync(join(directory, name))) === digest;
	}
	assert(initial && matches("submit-intent.json", initial.intentSha256) &&
		matches("owned-resource-identities.json", initial.resourcesSha256) &&
		matches("in-flight.json", initial.checkpointSha256) &&
		matches("template-model-preflight.receipt.json", initial.rawSha256) &&
		matches("template-validation-" + job.templateId + ".candidate.json", initial.candidateSha256) &&
		matches("template-model-validation.receipt.json", initial.preflightSha256) &&
		matches("runtime-capacity.receipt.json", initial.capacitySha256),
	"PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
}

async function measureInitial({ prepared, stage, workspace, env, log, check, assertMaterialsCurrent, sessionCompute }: Prepared,
	approval: InitialRelay, batch: NonNullable<Prepared["initialBatch"]>): Promise<Measurement[]> {
	const failure = "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED";
	assert(log !== undefined && assertMaterialsCurrent && prepared.length === templates.length &&
		isDeepStrictEqual([...batch.jobs.keys()], templates), failure);
	const batchDirectory = dirname(prepared[0]!);
	const until = String(approval.deadline);
	// Validate all four originals before the first launch. Without a
	// confirmed first operation there is no next authorised template.
	const jobs = templates.map((id, index) => {
		const file = prepared[index];
		assert(file === join(batchDirectory, id + ".job.json"), failure);
		const bytes = privateBytesSync(file);
		assert(bytes.equals(encodedJson({ ...batch.jobs.get(id), outputDirectory: join(batchDirectory, id) })), failure);
		const job = json(bytes);
		assert(job.templateId === id, failure);
		// All four files are static inputs to one batch, not four activations.
		let window = batch.window;
		if (window?.reviewed) checkInitialPreflightJob(job);
		else window = initialPreflightWindow(job, until);
		checkInitialRelayBinding(job, env, approval, window.deadline, window.reviewed);
		const directory = job.outputDirectory + "-r1";
		assert(!lstatSync(directory, { throwIfNoEntry: false }), failure);
		return { file, bytes, job, directory, window };
	});
	const confirmed: Measurement[] = [];
	for (const { file, bytes, job, directory, window: checked } of jobs) {
		// Open this template's own window only when it can actually start.
		const initialPrefix = checked.reviewed && hasModelShares(checked.reviewed) && confirmed.length
			? modelPrefixDigest(confirmed.map(item => item.initial!)) : undefined;
		const window = checked.reviewed ? initialPreflightWindow(job, until, approval, env,
			{ point: "writer", completed: confirmed.map(item => item.job.templateId) }, initialPrefix,
			confirmed[0]?.job.initialMeasurement.grantPublicKeySha256) : checked;
		check();
		if (window.reviewed) {
			checkInitialRelayBinding(job, env, approval, window.deadline, window.reviewed);
			batch.useMaterialWindow?.(window);
		}
		const current = assertMaterialsCurrent(job.relayKeyFile);
		if (window.reviewed) {
			assert(batch.checkTrial, failure);
			batch.checkTrial(job, current);
		}
		window.check();
		checkInitialRelayBinding(job, env, approval, window.deadline, window.reviewed);
		for (const previous of confirmed) checkInitialOriginals(previous);
		assert(privateBytesSync(file).equals(bytes) && !lstatSync(directory, { throwIfNoEntry: false }), failure);
		const measurement = initialMeasurement(batch.publicKey);
		assert(!confirmed.some(item => item.job.initialMeasurement.measureId === measurement.measureId), failure);
		const input = encodedJson({ ...job, outputDirectory: directory, initialRelay: approval, initialPrefix });
		const run = save(join(stage, job.templateId + "-r1.json"), input);
		writeFileSync(log, "model preflight " + job.templateId + " attempt 1 run=" + approval.runId +
			"/" + approval.attempt + " measure=" + measurement.measureId + "\n");
		window.check();
		const result = await runInitialMeasurement(workspace, run, input, measurement,
			{ ...env, AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: until });
		const original = { ...job, outputDirectory: directory, initialMeasurement: measurement, initialRelay: approval };
		const local = await initialFiles(original, env.AGENT_INFRA_SOURCE_WORKTREE, batch.policy, log, sessionCompute);
		let accepted = false;
		try {
			assert(result.status === 0 && !result.signal && !result.timedOut && result.result && local && batch.checkCapacity);
			const { turn, cleanup } = confirmInitialResult(result.result, local);
			const { scope } = local.files;
			writeFileSync(log, "initial-model-egress " + JSON.stringify({ scope, submitted: "accepted", cleanup }) + "\n");
			accepted = true;
			confirmInitialAccounts(turn, local.files, log);
			batch.checkCapacity(job.templateId, directory, local.capacity);
			confirmed.push({ job: original, directory, initial: { ...local.hashes, resourcesSha256: cleanup.sha256 } });
		} catch {
			if (!accepted) writeFileSync(log, previewMeasurementIntentLog(original, approval, directory));
			return stopUnconfirmedMeasurement(log, result);
		}
	}
	return confirmed;
}

// A named window stays local to its writer. It is never supplied by a
// caller of measurePreparedPreviewJobs or serialized as an authorization.
type NamedMeasurement = { job: object; window: ReturnType<typeof namedWriterWindow>; publicKey: KeyObject; policy: object };

// The companion and stdio each have one writer nonce and one launch.
// Never advance the pair on an exit code, a checkpoint or local files.
async function measureNamed({ prepared, stage, workspace, env, log, attempts, check, assertMaterialsCurrent }: Prepared,
	named: NamedMeasurement): Promise<Measurement[]> {
	const failure = "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED";
	const [file] = prepared;
	assert(file && prepared.length === 1 && attempts === 1 && log !== undefined && assertMaterialsCurrent, failure);
	const bytes = privateBytesSync(file);
	const job = json(bytes);
	assert(bytes.equals(encodedJson({ ...named.job, outputDirectory: join(dirname(file), job.templateId) })), failure);
	const { window } = named;
	window.check();
	check();
	const directory = job.outputDirectory + "-r1";
	const { relay: approval } = window;
	const { runId, attempt } = approval;
	const measurement = initialMeasurement(named.publicKey);
	const input = encodedJson({ ...job, outputDirectory: directory, initialRelay: approval });
	const run = save(join(stage, job.templateId + "-r1.json"), input);
	window.check();
	assertMaterialsCurrent(job.relayKeyFile);
	assert(privateBytesSync(run).equals(input) && !lstatSync(directory, { throwIfNoEntry: false }), failure);
	writeFileSync(log, "model preflight " + job.templateId + " attempt 1 run=" + runId + "/" + attempt +
		" measure=" + measurement.measureId + "\n");
	window.check();
	const result = await runInitialMeasurement(workspace, run, input, measurement,
		{ ...env, AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: undefined });
	const original = { ...job, outputDirectory: directory, initialMeasurement: measurement, initialRelay: approval };
	const local = await initialFiles(original, env.AGENT_INFRA_SOURCE_WORKTREE, named.policy, log);
	let accepted = false;
	try {
		assert(result.status === 0 && !result.signal && !result.timedOut && result.result && local);
		const { turn, cleanup } = confirmInitialResult(result.result, local);
		const label = job.paseoStdioCandidate ? "paseo-stdio" : "claude-paseo";
		writeFileSync(log, label + " " + JSON.stringify({ scope: local.files.scope, submitted: "accepted", cleanup }) + "\n");
		accepted = true;
		confirmInitialAccounts(turn, local.files, log, label);
		return [{ job: original, directory, initial: { ...local.hashes, resourcesSha256: cleanup.sha256 },
			named: { item: local.item, capacity: local.capacity } }];
	} catch {
		if (!accepted) writeFileSync(log, previewMeasurementIntentLog(original, approval, directory));
		return stopUnconfirmedMeasurement(log, result);
	}
}

export function measurePreparedPreviewJobs(input: Prepared) {
	const { prepared, stage, workspace, env, log, attempts, check, assertMaterialsCurrent, initialDeadline, initialRelay, initialBatch, sessionCompute } = input;
	if (initialDeadline !== undefined || initialRelay !== undefined || initialBatch !== undefined) {
		assert(initialRelay && initialBatch && initialRelay.deadline === initialDeadline && attempts >= 1, "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED");
		return measureInitial(input, initialRelay, initialBatch);
	}
	const measurements: Measurement[] = [];
	for (const file of prepared) {
		const job = json(readFileSync(file));
		for (let attempt = 1; attempt <= attempts; attempt++) {
			check();
			const directory = job.outputDirectory + "-r" + attempt;
			const launch = encodedJson({ ...job, outputDirectory: directory });
			const run = save(join(stage, job.templateId + "-r" + attempt + ".json"), launch);
			assertMaterialsCurrent?.();
			const result = spawnSync(process.execPath, [join(workspace, "deploy/ack/template-model-preflight.mjs"), run, "--preview-diagnostics"], {
				cwd: workspace, env: { ...env, AGENT_INFRA_P3_INITIAL_WRITE_UNTIL: undefined }, timeout: 20 * 60_000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "pipe"],
			});
			const timedOut = Boolean(result.error && "code" in result.error && result.error.code === "ETIMEDOUT");
			if (log !== undefined) writeFileSync(log, "model preflight " + job.templateId + (sessionCompute ? " session=" + sessionCompute : "") + " attempt " + attempt + " " + (result.status === 0 ? "passed" : "failed") + "\n");
			if (result.status === 0) {
				measurements.push({ job, directory });
				break;
			}
			const stderr = result.stderr?.toString() ?? "";
			const diagnostic = (!result.error && !result.signal ? readPreviewPreflightFailure(result.status, stderr) : undefined) ??
				{ stage: "unknown", code: timedOut ? "TIMEOUT" : result.signal ? "ABORTED" : "CHILD_EXIT" };
			if (log !== undefined) writeFileSync(log, formatPreviewPreflightFailure(diagnostic.stage, diagnostic.code) + "\n");
			if (!(result.status !== null && !result.error && !stderr.includes("PREFLIGHT_CLEANUP_FAILED") &&
				!result.stdout?.toString().includes("PREFLIGHT_CLEANUP_FAILED") && attempt < attempts))
				throw new Error("PREVIEW_PREFLIGHT_MEASUREMENT_FAILED", {
					cause: { stderr: diagnostic.code + "\nTEMPLATE_PREFLIGHT_FAILED\n" },
				});
		}
	}
	return measurements;
}

// Withdrawal checks the installed receipt and its own time bounds. The
// original four results need not still be usable for a new adoption.
function withdrawalWindow(installedWithdrawalArchive: string, snapshot: ResultSnapshot, env: NodeJS.ProcessEnv) {
	const encoded = snapshot.files["api/" + paseoStdioBindingFile];
	assert(encoded && encoded === snapshot.files["worker/" + paseoStdioBindingFile], p3SequenceError);
	const { installedRun, installedAttempt, ...target } = json(Buffer.from(encoded, "base64")).target;
	assert(target.provider === target.templateId && templates.includes(target.provider) &&
		Number.isSafeInteger(installedRun) && installedRun > 0 && installedAttempt === 1, p3SequenceError);
	return namedWithdrawalCheck(installedWithdrawalArchive, env, target.provider, hash(encodedJson(target)));
}

export async function measurePreviewTemplatePreflight({ slot, release, chart, work, env, kube, log, assertMaterialsCurrent, useMaterialWindow, initialDeadline, initialRelay, ordinary, assertCandidateCurrent, installedWithdrawalArchive, paseoStdioWriter }: Input) {
	const failure = "PREVIEW_PREFLIGHT_MEASUREMENT_FAILED";
	assert(initialDeadline === undefined ? initialRelay === undefined : initialRelay?.deadline === initialDeadline, failure);
	const { root, selected, sourceSha, lane, prefix, environment, digests } = await previewImagePullContext(slot, release);
	const { namespace, cluster } = lane;
	const secrets = join(root, ".secrets", selected);
	const setting = json(await readPreviewInput(environment, "template-preflight.json"));
	const installed = json(await readPreviewInput(secrets, "material/installation.json"));
	const capacityBytes = await readPreviewInput(secrets, "config/worker/session-capacity.json");
	const capacity = json(capacityBytes);
	const context = { sourceCommit: sourceSha, clusterUid: cluster.kubeSystemUid, namespace,
		namespaceUid: installed.namespaceUid, installationId: installed.installationId };
	const check = () => {
		assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === context.clusterUid, failure);
		const current = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
		assert(current.name === namespace && current.uid === context.namespaceUid && !current.deletionTimestamp &&
			current.labels?.["agent-infra.agora.io/environment"] === selected &&
			current.labels["agent-infra.agora.io/bootstrap-id"] === context.installationId, failure);
	};
	check();
	const workspace = env.GITHUB_WORKSPACE;
	assert(workspace, failure);
	// Spec §10.2: the selected source validates its own measurements; the runner stays the dispatch commit's.
	const app = env.AGENT_INFRA_SOURCE_WORKTREE;
	assert(app, failure);
	const [
		{ renderedCodexAcsPlacementV1 },
		{ prepareTemplatePreflight },
		{ assertTemplateCapacityReceipt, readTemplateValidationAdoptionInputs, validateTemplateValidationExpectations },
		{ validateCapacityBindings },
		{ adoptTemplateValidationV2, parseAdoptedTemplateValidationV2 },
	] = await Promise.all([
		import("./networkpolicy-enforcement.mjs"),
		import("./prepare-template-preflight.ts"),
		loadAppSourceModule(app, "deploy/ack/template-validation.mjs",
			["assertTemplateCapacityReceipt", "readTemplateValidationAdoptionInputs", "validateTemplateValidationExpectations"],
			"PREVIEW_APP_SOURCE_UNSUPPORTED"),
		import("./workload-capacity.ts"),
		import(pathToFileURL(join(workspace, "packages/model-catalog/dist/index.mjs")).href),
	]);
	const claudePaseo = chart.values.claudePaseoCandidate;
	const stdio = chart.values.paseoStdioSelection;
	const singleValidator = claudePaseo || stdio ? await loadAppSourceModule(app, "deploy/ack/template-validation.mjs",
		["readSingleAgentTemplateValidationInput"], "PREVIEW_APP_SOURCE_UNSUPPORTED") : undefined;
	const compute = renderedCodexAcsPlacementV1(chart.manifest, namespace);
	const sessionRuntimePlacement = compute?.session === "acs" ? { compute: "acs" as const, architecture: "amd64" as const } : undefined;
	const policy = { ...capacity, ...(sessionRuntimePlacement ? { sessionRuntimePlacement } : {}) };
	const resourceHash = workloadResourceConfigurationHashV1(policy);
	const inputHash = preflightCapacityInputSha256(capacityBytes, compute);
	const images = Object.fromEntries(templates.map(id => [id, {
		repository: prefix + "/agent-runtime-" + id, digest: digests.get("agent-runtime-" + id)!,
	}])) as Parameters<typeof previewTemplateBindings>[0]["images"];
	const config = chart.values.values.configuration;
	const decode = (value: string) => Buffer.from(value, "base64").toString("utf8");
	const binding = previewTemplateBindings({
		api: decode(config.api!["configuration.mjs"]!), worker: decode(config.worker!["configuration.mjs"]!),
		images, settings: setting, compute, capacity,
	});
	const paseo = previewClaudePaseoBinding(binding, claudePaseo?.claudePaseo);
	const stdioBase = stdio && binding.find(row => row.id === stdio.target.templateId);
	assert(!stdio || (stdioBase && paseoStdioWriter && assertCandidateCurrent && !compute &&
		stdioBase.image.digest === stdio.target.imageDigest), failure);
	const stdioRow = stdioBase && { ...stdioBase, transport: "paseo-sdk-pod" };
	const fixedP3 = selected === "p3" && sourceSha === p3Application;
	const namedP3 = fixedP3 && Boolean(claudePaseo || stdio);
	// A missing transition is not permission to start the ordinary refresh path.
	if (fixedP3 && !initialRelay && !namedP3 && installedWithdrawalArchive === undefined) assert(ordinary, p3SequenceError);
	if (ordinary) {
		assert(ordinary.stage === "ordinary" && fixedP3 && !initialRelay && !compute && !namedP3 &&
			installedWithdrawalArchive === undefined && !paseoStdioWriter && !assertCandidateCurrent &&
			ordinary.namespaceUid === installed.namespaceUid && ordinary.installationId === installed.installationId, p3SequenceError);
	}
	const reuseOnly = Boolean(ordinary || namedP3);
	if (selected === "p3" && (stdio?.scope.source === p3Application || claudePaseo?.source === p3Application))
		assert(fixedP3, failure);
	if (fixedP3 && installedWithdrawalArchive !== undefined) assert(installedWithdrawalArchive, failure);
	const batchWindow = initialRelay && initialPreflightWindow(context, String(initialDeadline), initialRelay, env, { point: "batch" });
	if (initialRelay) {
		assert(selected === "p3" && !compute && !stdio && !claudePaseo && !installedWithdrawalArchive, failure);
		if (batchWindow?.reviewed) checkInitialRelayBinding({ validationContext: context, approvedRelayOrigin: setting.approvedRelayOrigin,
			modelEgress: capacity.modelEgress, dnsEgress: capacity.dnsEgress }, env, initialRelay, batchWindow.deadline, batchWindow.reviewed);
	}
	if (namedP3) {
		assert(log !== undefined && assertMaterialsCurrent && stdio && stdio.scope.source === sourceSha && stdio.scope.namespace === namespace &&
			/^[1-9]\d{0,15}$/u.test(paseoStdioWriter?.runId ?? "") &&
			!installedWithdrawalArchive && (stdio.target.templateId === "claude") === Boolean(claudePaseo) &&
			paseoStdioWriter?.runId === env.GITHUB_RUN_ID && paseoStdioWriter?.attempt === "1" &&
			env.GITHUB_RUN_ATTEMPT === "1", failure);
	}
	const jobImages: Record<string, { repository: string; digest: string }> = Object.fromEntries(binding.map(row => {
		const publishedCodex = row.id === "codex" && row.transport === undefined && capacity.codexSessionExecutor !== undefined;
		return [row.id, publishedCodex ? { ...row.image, repository: "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex" } : row.image];
	}));
	const imagesToMeasure = new Set(Object.values(jobImages).map(image => image.repository + "@" + image.digest));
	if (stdioRow) imagesToMeasure.add(stdioRow.image.repository + "@" + stdioRow.image.digest);
	verifyPreflightCaches(namespace, [...imagesToMeasure], chart.documents, kube, env.ACK_IMAGE_CACHE_REQUIRED === "true");
	if (initialRelay || reuseOnly) {
		// A matching digest or an optional cache cannot make a published
		// Native executor image an image from the installation's Registry.
		assert(!prefix.startsWith("ghcr.io/") && jobImages.codex?.repository === images.codex.repository,
			"PREVIEW_RENDER_REGISTRY_INVALID");
	}
	if (initialRelay) {
		// The fixed App's parseExpectations rejects this in a four-template
		// batch. Do not pay for a turn that cannot be adopted.
		assert(!binding.some(row => row.id === "claude" && row.transport === "paseo-sdk-pod"), "CLAUDE_SDK_SINGLE_AGENT_ONLY");
	}
	// Re-entering this deployment cannot allocate a second empty attempt.
	// The deployment's private work area does not survive a restart.
	const stage = initialRelay || namedP3 ? join(work, "preview-template-preflight-p3") :
		mkdtempSync(join(work, "preview-template-preflight-"));
	if (initialRelay || namedP3) mkdirSync(stage, { mode: 0o700 });
	const evidence = join(stage, "evidence");
	mkdirSync(evidence, { mode: 0o700 });
	// A cached validation cannot attest the first use after this pending render.
	const prior = initialRelay ? undefined : ordinary ? ordinary.readCurrent() : activeArchive(slot);
	let checkWithdrawal: (() => void) | undefined;
	if (installedWithdrawalArchive) {
		assert(!claudePaseo && !stdio && prior?.encoded === installedWithdrawalArchive, failure);
		if (fixedP3) {
			checkWithdrawal = withdrawalWindow(installedWithdrawalArchive, prior.snapshot, env);
			checkWithdrawal();
		}
	}
	let reusable: ResultSnapshot | undefined;
	let reuseBefore = 0;
	const expected = (record: typeof binding[number], directory: string) => {
		const id = record.id;
		return {
			templateId: id, driver: record.driver, imageDigest: record.image.digest,
			...(record.transport && { transport: record.transport }),
			configurationRevision: record.settings.configurationRevision, modelId: record.settings.modelId,
			validationFile: join(directory, "template-validation-" + id + ".candidate.json"),
			preflightFile: join(directory, "template-model-validation.receipt.json"),
		};
	};
	const approval = (templates: ReturnType<typeof expected>[]) => ({ schemaVersion: 1, sourceSha, minValidityMs, templates });
	function profileFor(record: ReturnType<typeof expected>, bytes: Buffer) {
		return {
			schemaVersion: 1, imageDigest: record.imageDigest, resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: resourceHash, maximumConcurrentExecutions: 1, conformanceEvidenceHash: hash(bytes),
		};
	}
	function checkCapacity(record: typeof binding[number], profile: ReturnType<typeof profileFor>, bytes: Buffer) {
		const id = record.id;
		validateCapacityBindings([{ source: { kind: "standard", templateId: id } }],
			[{ templateId: id, imageDigest: record.image.digest, ...(record.transport && { transport: record.transport }) }],
			policy, [profile], new Map([[record.image.digest, bytes]]));
	}
	// The original four results are independent of Prepare and Mirror. A
	// later deployment or a shorter remaining lifetime invalidates reuse.
	const confirmedNamed: Measurement[] = [];
	let activeNamed: ReturnType<typeof namedWriterWindow> | undefined;
	function checkTime() {
		if (reuseOnly) assert(Date.now() < reuseBefore, "VALIDATION_EXPIRED_OR_CLOCK_INVALID");
		activeNamed?.check();
		checkWithdrawal?.();
	}
	function checkReuse() {
		if (!reuseOnly) return checkWithdrawal?.();
		// Every new read for reuse needs time left, including after a slow
		// prior file or Helm command. Keep the final check after the last read.
		checkTime();
		for (const previous of confirmedNamed) checkInitialOriginals(previous, checkTime);
		const current = ordinary ? ordinary.readCurrent() : activeArchive(slot, checkTime);
		assert(prior && current && current.revision === prior.revision && current.encoded === prior.encoded, failure);
		checkTime();
		assert(privateBytesSync(join(secrets, "config/worker/session-capacity.json")).equals(capacityBytes), failure);
		checkTime();
	}
	async function archive(snapshot: ResultSnapshot) {
		const files = Object.fromEntries(Object.entries(snapshot.files).filter(([key]) => !key.includes("claude-paseo") && !key.includes("paseo-stdio")));
		if (paseo && claudePaseo && singleValidator) Object.assign(files, await measurePaseo(paseo, "claude-paseo"));
		if (stdioRow && stdio && singleValidator) Object.assign(files, await measurePaseo(stdioRow, "paseo-stdio"));
		snapshot = { ...snapshot, files };
		check();
		checkReuse();
		// Finish validation and compression before changing any mounted input.
		const encoded = pack(snapshot, []);
		checkTime();
		restore(secrets, sourceSha, true, snapshot);
		return save(join(stage, "preflight-results"), encoded);
	}
	if (prior?.snapshot.source === sourceSha && prior.snapshot.capacity === inputHash && Boolean(prior.snapshot.codexOnly) === Boolean(compute)) {
		try {
			const snapshot = prior.snapshot;
			const read = (file: string) => Buffer.from(snapshot.files[file] ?? "", "base64");
			const expectations = approval(binding.map(row => {
				const record = expected(row, join(stage, "cached", row.id));
				const folder = "evidence/template-validation/" + row.id;
				save(record.validationFile, read(folder + "/candidate.json"));
				save(record.preflightFile, read(folder + "/preflight.json"));
				return record;
			}));
			if (!installedWithdrawalArchive)
				assert((await validateTemplateValidationExpectations(expectations, { acs: Boolean(compute) })).pass, failure);
			const adopted = await readTemplateValidationAdoptionInputs(expectations, context, false, Boolean(compute));
			if (reuseOnly) {
				assert(adopted.length === templates.length, failure);
				const originals = Math.min(...adopted.map(({ candidate }: { candidate: Validity }) => reuseLimit(candidate)));
				if (namedP3) {
					assert(stdio && Number.isSafeInteger(stdio.scope.validUntil) &&
						(!claudePaseo || Number.isSafeInteger(claudePaseo.validUntil)), failure);
					reuseBefore = Math.min(originals, stdio.scope.validUntil, claudePaseo?.validUntil ?? originals);
				} else reuseBefore = Math.min(p3Deadline, originals);
			}
			const profiles = json(read("worker/execution-capacity-profiles.json")).profiles;
			for (const input of adopted) {
				const applied = json(read("api/template-validation-" + input.templateId + ".json"));
				const record = expected(binding.find(row => row.id === input.templateId)!, stage);
				const priorAdoptedAt = applied.adoption?.adoptedAt;
				if (installedWithdrawalArchive) {
					const accepted = parseAdoptedTemplateValidationV2(applied, context, Date.now());
					assert(isDeepStrictEqual(accepted.candidate, input.candidate) &&
						accepted.adoption.provenance.candidateFileSha256 === input.candidateFileSha256 &&
						accepted.adoption.provenance.preflightFileSha256 === input.preflightFileSha256, failure);
					assert(accepted.candidate.validUntil > accepted.adoption.adoptedAt + 60_000, failure);
				} else {
					assert(Number.isFinite(priorAdoptedAt) && JSON.stringify(adoptTemplateValidationV2({
						...input, context, adoptedAt: priorAdoptedAt,
					})) === JSON.stringify(applied), failure);
				}
				const matches = profiles.filter((profile: any) => profile.imageDigest === record.imageDigest && profile.resourceConfigurationHash === resourceHash &&
					profile.resourceProfileRef === policy.resourceProfileRef);
				assert(matches.length === 1 && /^[0-9a-f]{64}$/u.test(matches[0].conformanceEvidenceHash), failure);
				const profile = matches[0];
				const bytes = read("evidence/capacity/" + profile.conformanceEvidenceHash + ".json");
				if (reuseOnly) assertTemplateCapacityReceipt(json(bytes), input.preflight, record, sourceSha, undefined, policy);
				else if (compute) assertTemplateCapacityReceipt(json(bytes), json(read("evidence/template-validation/" + input.templateId + "/preflight.json")), record, sourceSha, compute.session);
				checkCapacity(binding.find(row => row.id === input.templateId)!, profile, bytes);
			}
			reusable = snapshot;
		} catch (error) {
			if (reuseOnly) throw error;
			// Other ordinary deployments retain their existing refresh policy.
		}
	}

	// A registered ordinary change consumes the installed bytes directly.
	// It has no candidate to measure and must never enter the launch path.
	if (ordinary) {
		assert(reusable, failure);
		check();
		checkReuse();
		restore(secrets, sourceSha, true, reusable);
		return save(join(stage, "preflight-results"), ordinary.encoded);
	}

	async function measure(rows: typeof binding, directory: string, checkTarget?: () => void, stdioJob = false) {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const grantFile = save(join(directory, "grant.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
		const originals = new Map<string, InitialTrialJob & Parameters<typeof namedWriterWindow>[0]>();
		const serviceFile = save(join(directory, "service-token"), randomBytes(32).toString("base64url"));
		try {
			const validator = initialRelay || namedP3 ? (await loadAppSourceModule(app, "deploy/ack/template-model-preflight.mjs",
				["validateTemplatePreflightJob"], "PREVIEW_APP_SOURCE_UNSUPPORTED")).validateTemplatePreflightJob : undefined;
			const jobs = rows.map(row => {
				const { id, driver, protocol, transport, settings } = row;
				const image = stdioJob ? row.image : jobImages[id]!;
				const bytes = encodedJson({
					schemaVersion: 1, scope: "isolated-template-real-model", kubeconfig: slot.kubeconfig, namespace, sourceCommit: sourceSha,
					templateId: id, driver, protocol, operatorApprovalRef: "agent-infra-" + selected + "-template-preflight-" + Date.now(),
					worktree: app, outputDirectory: join(directory, id + "-measure"),
					imageReference: image.repository + "@" + image.digest, imageDigest: image.digest, ...(transport && { transport }),
					...(sessionRuntimePlacement && { sessionRuntimePlacement }),
					...(stdioJob && stdio && { paseoStdioCandidate: {
						provider: stdio.target.provider, sourceCommit: sourceSha, validUntil: stdio.scope.validUntil,
						sha256: hash(encodedJson(stdio.target)),
					} }),
					modelId: settings.modelId, modelOptionId: settings.modelOptionId, reasoningLevel: settings.reasoningLevel,
					configurationRevision: settings.configurationRevision, runtimeConfigVersion: settings.runtimeConfigVersion,
					approvedRelayOrigin: setting.approvedRelayOrigin, grantPrivateKeyFile: grantFile, runtimeServiceTokenFile: serviceFile,
					relayKeyFile: join(secrets, "material/relay-key"), expectedResourceLimits: capacity.resources.limits,
					expectedNodePrefix: setting.expectedNodePrefix, expectedReply: setting.expectedReply, placement: setting.placement,
					imagePullSecret: image.repository.startsWith("ghcr.io/") ? undefined : lane.images.pullSecret,
					podReadyTimeoutSeconds: setting.podReadyTimeoutSeconds, resourceProfileRef: capacity.resourceProfileRef, resources: capacity.resources,
					storageSize: capacity.storageSize, storageClassName: capacity.storageClassName, modelEgress: capacity.modelEgress,
					dnsEgress: capacity.dnsEgress, allowedPodTopologyLabelValues: capacity.allowedPodTopologyLabelValues,
					codexSessionExecutor: capacity.codexSessionExecutor, workspaceSnapshotEgress: capacity.workspaceSnapshotEgress, validationContext: context,
				});
				if (validator) originals.set(id, validator(json(bytes)));
				return save(join(directory, id + ".job.json"), bytes);
			});
			const list = save(join(directory, "jobs.json"), encodedJson({ schemaVersion: 1, jobs }));
			const manifest = save(join(directory, "templates.json"), encodedJson({ schemaVersion: 1, commitSha: sourceSha, platform: "linux/amd64",
				images: Object.fromEntries(rows.map(row => [row.id, stdioJob ? row.image : jobImages[row.id]])) }));
			const target = save(join(directory, "target.json"), encodedJson({ namespace, clusterUid: context.clusterUid, installationId: context.installationId }));
			let checkTrial;
			if (batchWindow?.reviewed) {
				assert(isDeepStrictEqual([...originals.keys()], templates), failure);
				checkTrial = await initialTrialBatch(secrets, originals, batchWindow.reviewed);
				batchWindow.check();
			}
			// prepareTemplatePreflight opens the private inputs. Bind the
			// validated selection first, once per SDK companion or stdio job.
			let named: NamedMeasurement | undefined;
			if (namedP3) {
				assert(rows.length === 1 && stdio && paseoStdioWriter, failure);
				const job = originals.get(rows[0]!.id);
				assert(job, failure);
				checkTime();
				activeNamed = namedWriterWindow(job, env, { ...paseoStdioWriter, reuseBefore,
					targetSha256: hash(encodedJson(stdio.target)), previous: activeNamed?.relay });
				named = { job, window: activeNamed, publicKey, policy };
			}
			const prepared = await prepareTemplatePreflight(list, manifest, evidence, app, sourceSha, slot.kubeconfig, namespace, target, undefined,
				chart.manifest, undefined, stdioJob && stdio ? { ...stdio.target, stdio: true } :
					checkTarget ? claudePaseo?.claudePaseo : undefined);
			const input: Prepared = {
				prepared, stage: directory, workspace, env, log, attempts: checkTarget ? 1 : setting.attempts ?? 1,
				check: checkTarget ? () => { check(); checkTarget(); } : check,
				assertMaterialsCurrent: namedP3 ? file => { assertMaterialsCurrent?.(file); checkReuse(); } : assertMaterialsCurrent,
				initialDeadline, initialRelay, initialBatch: initialRelay && { publicKey, jobs: originals, window: batchWindow, policy, checkTrial, useMaterialWindow,
					checkCapacity(id, output, bytes) {
						const row = rows.find(item => item.id === id)!;
						checkCapacity(row, profileFor(expected(row, output), bytes), bytes);
					} },
				sessionCompute: compute?.session,
			};
			return await (named ? measureNamed(input, named) : measurePreparedPreviewJobs(input));
		} finally {
			rmSync(grantFile, { force: true });
			rmSync(serviceFile, { force: true });
		}
	}
	async function measurePaseo(row: typeof binding[number], kind: "claude-paseo" | "paseo-stdio") {
		assert(singleValidator && assertCandidateCurrent, failure);
		const checkTarget = () => {
			if (namedP3) checkTime();
			assertCandidateCurrent();
		};
		checkTarget();
		checkReuse();
		const stdioJob = kind === "paseo-stdio";
		const scopedStage = join(stage, kind);
		const [measurement] = await measure([row], scopedStage, checkTarget, stdioJob);
		assert(measurement, failure);
		const { directory } = measurement;
		const expectedReceipt = { ...expected(row, directory), ...(stdioJob && { paseoStdio: true }) };
		if (namedP3) {
			assert(measurement.named && measurement.job.templateId === row.id &&
				!confirmedNamed.some(previous => previous.job.initialMeasurement.measureId === measurement.job.initialMeasurement.measureId), failure);
			// The accepted Turn has already been accounted for in measureNamed.
			// Reopening its originals for adoption is a separate operation.
			confirmedNamed.push(measurement);
			checkInitialOriginals(measurement, checkTime);
		}
		const record = measurement.named?.item ??
			await singleValidator.readSingleAgentTemplateValidationInput(approval([expectedReceipt]), row.id, context);
		const bytes = measurement.named?.capacity ?? readFileSync(join(directory, "runtime-capacity.receipt.json"));
		if (namedP3) checkTime();
		assertTemplateCapacityReceipt(json(bytes), json(readFileSync(expectedReceipt.preflightFile)),
			expectedReceipt, sourceSha, undefined, stdioJob ? policy : undefined);
		const profile = profileFor(expectedReceipt, bytes);
		checkCapacity(row, profile, bytes);
		checkTarget();
		checkReuse();
		const adoptedAt = Date.now();
		const { target, scope } = (() => {
			if (stdioJob) {
				assert(stdio && paseoStdioWriter, failure);
				return { scope: stdio.scope, target: { ...stdio.target, installedRun: Number(paseoStdioWriter.runId),
					installedAttempt: Number(paseoStdioWriter.attempt) } };
			}
			assert(claudePaseo, failure);
			const { claudePaseo: target, ...scope } = claudePaseo;
			return { target, scope };
		})();
		assert(scope.validUntil > adoptedAt && record.candidate.validUntil > adoptedAt + 60_000, failure);
		const projected = encodedJson({ schemaVersion: 1, target, scope, imageRepository: row.image.repository,
			validation: adoptTemplateValidationV2({ ...record, context, adoptedAt }),
			preflight: record.preflightBytes.toString("base64"), capacity: profile }).toString("base64");
		const file = stdioJob ? paseoStdioBindingFile : "claude-paseo-candidate-binding.json";
		return {
			["api/" + file]: projected, ["worker/" + file]: projected,
			["evidence/" + kind + "/candidate.json"]: record.candidateBytes.toString("base64"),
			["evidence/" + kind + "/preflight.json"]: record.preflightBytes.toString("base64"),
			["evidence/capacity/" + profile.conformanceEvidenceHash + ".json"]: bytes.toString("base64"),
		};
	}
	if (reusable) return archive(reusable);
	if (installedWithdrawalArchive || reuseOnly) throw new Error(failure);
	const measurements = await measure(binding, stage);
	assert(measurements.length === binding.length, failure);
	const expectations = approval(measurements.map(item => expected(binding.find(row => row.id === item.job.templateId)!, item.directory)));
	assert((await validateTemplateValidationExpectations(expectations, { acs: Boolean(compute) })).pass, failure);
	const adopted = await readTemplateValidationAdoptionInputs(expectations, context, false, Boolean(compute));
	if (initialRelay) assert(isDeepStrictEqual(adopted.map(item => item.templateId), templates), failure);
	const current: ResultSnapshot = { source: sourceSha, capacity: inputHash, files: {}, ...(compute && { codexOnly: true }) };
	const evidenceFile = (name: string, bytes: Buffer) => { current.files[name] = bytes.toString("base64"); };
	const adoptedAt = Date.now();
	const profiles = adopted.map(input => {
		assert(input.candidate.validatedAt <= adoptedAt && input.candidate.validUntil > adoptedAt + 60_000, failure);
		const id = input.templateId;
		const measurement = measurements.find(item => item.job.templateId === id)!;
		const capacityFile = join(measurement.directory, "runtime-capacity.receipt.json");
		const bytes = initialRelay ? privateBytesSync(capacityFile) : readFileSync(capacityFile);
		if (initialRelay) {
			checkInitialOriginals(measurement);
			const original = measurement.initial!;
			assert(input.candidate.executionId === initialExecutionId(measurement.job.initialMeasurement) &&
				hash(input.candidateBytes) === original.candidateSha256 && hash(input.preflightBytes) === original.preflightSha256 &&
				hash(bytes) === original.capacitySha256, failure);
		}
		const row = binding.find(row => row.id === id)!;
		const record = expected(row, measurement.directory);
		assertTemplateCapacityReceipt(json(bytes), json(initialRelay ? input.preflightBytes : readFileSync(record.preflightFile)), record, sourceSha, compute?.session,
			initialRelay ? policy : undefined);
		const profile = profileFor(record, bytes);
		checkCapacity(row, profile, bytes);
		evidenceFile("api/template-validation-" + id + ".json", encodedJson(adoptTemplateValidationV2({ ...input, context, adoptedAt })));
		evidenceFile("evidence/template-validation/" + id + "/candidate.json", input.candidateBytes);
		evidenceFile("evidence/template-validation/" + id + "/preflight.json", input.preflightBytes);
		evidenceFile("evidence/capacity/" + profile.conformanceEvidenceHash + ".json", bytes);
		return profile;
	});
	evidenceFile("worker/execution-capacity-profiles.json", encodedJson({ schemaVersion: 1, profiles }));
	return archive(current);
}
