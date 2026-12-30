import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readP3InstalledApply } from "../../scripts/dev-agents/p3-release.mjs";
import { preflightCapacityInputSha256, unpack } from "./preflight-results.ts";
import { initialRegistryOrigin, type PreviewConfigurationBindingV1, type PreviewConfigurationPackageV1 as Package } from "./preview-configuration-package.ts";
import { matchesInstalledP3MaterialBinding, matchesP3MaterialReadback } from "./preview-deploy-materials.ts";
import { suppliedInitialRegistry } from "./registry-bootstrap.ts";
import { checkArchiveProjection } from "./preview-installation.ts";
import {
	comparePostInstallChange, ordinaryFiles, ordinaryPackageSnapshot, previewOrdinaryDiffError, previewOrdinaryDiffPath,
} from "./preview-ordinary-diff.ts";
import { previousNetworkSource, isFirstSuccessor, firstSubmitParent, firstSubmitPath, interruptedPath, measurementPath, p3NamespaceUidSha256, p3ScopeError, probeGitEnvironment, readP3PairOrigin, readP3PostInstallOrigin } from "./preview-p3-scope.ts";
import { assertP3InstallInputs, p3Application, requireP3RecoveryCoverage } from "./preview-p3-sequence.ts";

type Source = { uid: string; resourceVersion: string };
type Kube = (args: string[], input?: string) => string;
type Published = {
	run: number;
	sealed?: string;
	target: { uid: string; resourceVersion: string };
	binding: Record<string, unknown>;
	checkCurrent(): void;
};
type Publisher = NonNullable<ReturnType<typeof readP3InstalledApply>>;
type Applied = Publisher["facts"];
const root = join(import.meta.dirname, "../..");
const namespace = "agent-infra-preview-p3";
const control = "agent-infra-preview-control";
const installationFile = ".github/p3-remaining-6045.json";
const materials = "environments/p3/deploy-materials.json";
const manifest = ".secrets/p3/secrets.json";
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const commitment = (values: unknown[]) => hash(JSON.stringify(values));
const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const invalid = "PREVIEW_ORDINARY_SOURCE_INVALID";
const mismatch = "PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH";

function readGit(...args: string[]) {
	return execFileSync("git", ["--no-replace-objects", "-C", root, "-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", ...args],
		{ env: probeGitEnvironment, timeout: 5000, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function decoded(encoded: string) {
	const bytes = Buffer.from(encoded, "base64");
	assert(bytes.length && bytes.toString("base64") === encoded, invalid);
	return bytes;
}

const json = (encoded: string) => JSON.parse(decoded(encoded).toString("utf8"));
function identity(meta: Source) {
	assert(typeof meta.uid === "string" && uid.test(meta.uid) &&
		typeof meta.resourceVersion === "string" && /^[1-9]\d{0,30}$/u.test(meta.resourceVersion), invalid);
	return commitment([meta.uid, meta.resourceVersion]);
}

// Read only the installer-owned named objects, never the release worker's
// private request. No data or identifiers from this reader go to stdout.
async function installed(kube: Kube, pkg: Package, apply: Applied, source: Source, retained: string) {
	const read = (...args: string[]) => JSON.parse(kube(["get", ...args, "-o", "json"]));
	const secret = (name: string, ns: string) => {
		const value = read("secret", name, "-n", ns);
		const meta = value.metadata;
		assert(value.apiVersion === "v1" && value.kind === "Secret" && value.type === "Opaque" &&
			meta?.name === name && meta.namespace === ns && !meta.deletionTimestamp && value.data, invalid);
		return { meta, data: value.data as Record<string, string>, id: identity(meta) };
	};
	const cluster = read("namespace", "kube-system").metadata;
	const ns = read("namespace", namespace).metadata;
	const label = "agent-infra.agora.io/";
	const lane = json(pkg.files["environments/p3/lane.json"]!);
	assert(cluster?.name === "kube-system" && uid.test(cluster.uid) && !cluster.deletionTimestamp &&
		cluster.uid === lane.cluster.kubeSystemUid && ns?.name === namespace && !ns.deletionTimestamp &&
		ns.uid === pkg.namespaceUid && ns.uid !== cluster.uid && ns.labels[label + "environment"] === "p3" &&
		ns.labels[label + "preview-status"] === "ready" && ns.labels[label + "bootstrap-id"] === pkg.installationId &&
		p3NamespaceUidSha256(ns.uid) === apply.namespaceUidSha256 &&
		commitment(["p3", cluster.uid, ns.uid, pkg.installationId]) === apply.installationSha256, invalid);
	const status = secret("preview-slot-status", namespace);
	const field = (key: string) => decoded(status.data[key]!).toString("utf8");
	assert(field("state") === "deployed" && field("slot") === "p3" && field("namespaceUid") === ns.uid &&
		field("sourceSha") === p3Application && field("branch") === "main" &&
		field("configurationVersion") === pkg.version && field("revision") === String(apply.revision) &&
		field("runId") === String(apply.run) && field("attempt") === "1" &&
		!Object.keys(status.data).some(key => key.startsWith("claudePaseo") ||
			["installedRunId", "installedAttempt", "plannedRunId", "plannedAttempt", "browserSite"].includes(key)), invalid);
	const material = secret("p3-deploy-material-source", control);
	assert(material.meta.annotations?.[label + "preview-deploy-material-source"] === "p3" &&
		Object.keys(material.data).sort().join(",") === "binding.json,material.json", invalid);
	const materialBinding = decoded(material.data["binding.json"]!);
	const delivery = decoded(material.data["material.json"]!);
	const { initialRegistry, ...registration } = JSON.parse(materialBinding.toString("utf8"));
	const origin = initialRegistryOrigin(pkg, source.uid, retained, apply);
	const spec = json(pkg.files[materials]!);
	const contents = JSON.parse(delivery.toString("utf8"));
	const name = lane.images?.pullSecret;
	const path = json(pkg.files[manifest]!).items[name]?.keys?.[".dockerconfigjson"];
	assert(isDeepStrictEqual(initialRegistry, { source, encoded: retained }) &&
		typeof name === "string" && name && typeof path === "string" && Object.hasOwn(spec.files, path) &&
		suppliedInitialRegistry(origin.operation, origin.receipt, decoded(contents[path])) === origin.supplied &&
		await matchesInstalledP3MaterialBinding(pkg, registration, contents), "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE");
	return {
		materialBinding, delivery,
		statusSha256: status.id, materialSha256: commitment([material.id, hash(materialBinding), hash(delivery)]),
	};
}

function readArchive(pkg: Package, apply: Applied) {
	const config = process.env.AGENT_INFRA_KUBECONFIG;
	assert(config && isAbsolute(config), mismatch);
	const helm = (...args: string[]) => {
		try {
			return JSON.parse(execFileSync("helm", ["--kubeconfig", config, ...args, "--namespace", namespace, "-o", "json"],
				{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }));
		} catch { throw new Error(mismatch); }
	};
	const rows = helm("list", "--all", "--filter", "^agent-infra$");
	const revision = String(apply.revision);
	assert(Array.isArray(rows) && rows.length === 1 && rows[0].name === "agent-infra" && rows[0].namespace === namespace &&
		rows[0].status === "deployed" && String(rows[0].revision) === revision, mismatch);
	const values = helm("get", "values", "agent-infra", "--revision", revision);
	const slot = values.previewSlot;
	assert(slot?.slot === "p3" && slot.sourceSha === p3Application && slot.branch === "main" &&
		slot.runId === String(apply.run) && slot.attempt === "1" && values.postgres?.bootstrapInstallationId === pkg.installationId &&
		[values.agentWorkloadScheduling, values.sessionRuntimeScheduling].every(role =>
			role?.enabled === true && role.compute === "eci" && role.architecture === "amd64"), mismatch);
	const snapshots = unpack(values.deploymentPreflightResults);
	const saved = snapshots[0];
	assert(snapshots.length === 1 && saved && !saved.codexOnly && saved.source === p3Application &&
		!Object.keys(saved.files).some(key => key.includes("paseo-stdio") || key.includes("claude-paseo")) &&
		saved.capacity === preflightCapacityInputSha256(decoded(pkg.files[".secrets/p3/config/worker/session-capacity.json"]!)), mismatch);
	checkArchiveProjection(saved, values.configuration);
	const reuseBefore = Math.min(...["codex", "claude", "opencode", "pi"].map(id => {
		const candidate = json(saved.files["evidence/template-validation/" + id + "/candidate.json"]!);
		assert(candidate.templateId === id && positive(candidate.validatedAt) && candidate.validatedAt <= apply.completedAt &&
			positive(candidate.validUntil), mismatch);
		return Math.min(candidate.validUntil, candidate.validatedAt + 3_600_000) - 300_000;
	}));
	return { archiveSha256: hash(decoded(values.deploymentPreflightResults)), reuseBefore };
}

// The first ordinary step can bind the actual login and its reviewed role
// files. It cannot change the lane, images, compute, program, preflight or
// declaration. Material delivery and grants have their own later boundaries.
function compareFiles(before: Package, after: Package) {
	assertP3InstallInputs(before);
	const { [previewOrdinaryDiffPath]: descriptor, ...files } = after.files;
	assert(descriptor && before.version !== after.version && before.namespaceUid &&
		before.namespaceUid === after.namespaceUid && before.installationId === after.installationId, invalid);
	assertP3InstallInputs({ ...after, files });
	const previous = ordinaryFiles(before);
	const proposed = ordinaryFiles(after);
	const allowed = new Set([
		".secrets/p3/config/api/deployment-identities.json",
		".secrets/p3/config/operations/configuration.json",
		"environments/p3/oidc-acceptance.json",
		materials, manifest,
	]);
	for (const path of new Set([...Object.keys(previous), ...Object.keys(proposed)])) {
		if (previous[path] !== proposed[path]) assert(allowed.has(path) && proposed[path], invalid);
	}
	const from = json(previous[materials]!);
	const to = json(proposed[materials]!);
	const roles = ["config/api/wecom-userid-app.json", "config/worker/wecom-userid-app.json"];
	const added = Object.keys(to.files).filter(path => !Object.hasOwn(from.files, path));
	assert(added.every(path => roles.includes(path) && to.files[path] === "json") &&
		isDeepStrictEqual(to, { ...from, version: to.version, files: { ...from.files, ...Object.fromEntries(added.map(path => [path, "json"])) } }), invalid);
	assert(typeof to.version === "string" && uid.test(to.version) &&
		(previous[materials] === proposed[materials] ? from.version === to.version : from.version !== to.version), invalid);
	const oldItems = json(previous[manifest]!).items;
	const items = json(proposed[manifest]!).items;
	assert(Object.entries(oldItems).every(([key, value]) => isDeepStrictEqual(items[key], value)), invalid);
	for (const [name, item] of Object.entries<{ keys: Record<string, string> }>(items)) {
		if (Object.hasOwn(oldItems, name)) continue;
		const targets = Object.values(item.keys);
		assert(targets.length === 1 && added.includes(targets[0]!), invalid);
	}
	return to.version;
}

const missing = "PREVIEW_P3_CURRENT_DECISION_UNAVAILABLE";
const previousInvalid = "PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID";
const unconfirmed = "PREVIEW_ORDINARY_WRITE_UNCONFIRMED";
const steps = ["configuration", "materials", "reserve", "deploy", "precheck", "prepare", "publish", "apply"] as const;

// In-process observations at the original release holder, never a permit
// file, a CLI argument or data read from the proposed package. No previous
// Apply, including a successful one, implies that this observation exists.
type Current = {
	taskId: string; bindingSha256: string; executorSha: string; reviewId: string;
	revokedAt: number | null; start: number; expiresAt: number; businessUntil: number;
	closeoutMs: number; workMs: Record<typeof steps[number], number>;
	installerSha256: string; installerGroupsSha256: string;
	previousApply: {
		run: number; attempt: 1; executorSha: string; completedAt: number; revision: number; reviewId: string;
		sourceSha256: string; targetSha256: string; statusSha256: string; archiveSha256: string;
		configurationVersion: string; packageSha256: string; materialVersion: string; materialSha256: string;
		materialsSha256: string; manifestSha256: string;
	};
} & ({
	stage: "ordinary";
	ordinary: {
		descriptorSha256: string; purposeSha256: string; diffDigest: string; configurationVersion: string;
		packageSha256: string; ordinaryPackageSha256: string; materialVersion: string; materialsSha256: string;
		manifestSha256: string;
	};
} | { stage: "codex" });

function current(holder: Publisher & { readCurrent?: () => Current }) {
	// The local reader without a decision proves a predecessor only. Never
	// fall through to bootstrap if this issuer read is absent or lost.
	assert(Object.hasOwn(holder, "readCurrent") && typeof holder.readCurrent === "function", missing);
	let use: Current;
	try { use = structuredClone(holder.readCurrent()); }
	catch { throw new Error(missing); }
	const { facts, executor } = holder;
	const prior = use?.previousApply;
	assert(use && (use.stage === "ordinary") === Object.hasOwn(use, "ordinary") && use.revokedAt === null && use.taskId === facts.taskId && use.bindingSha256 === facts.bindingSha256 &&
		use.executorSha === executor && (use.stage === "ordinary" || use.stage === "codex") &&
		prior && prior.run === facts.run && prior.attempt === 1 && prior.executorSha === facts.executorSha &&
		prior.completedAt === facts.completedAt && prior.revision === facts.revision && prior.reviewId === facts.reviewId &&
		prior.configurationVersion === facts.configurationVersion && prior.materialVersion === facts.materialVersion &&
		prior.packageSha256 === facts.configurationSha256 && facts.sourceSha === p3Application &&
		[use.installerSha256, use.installerGroupsSha256, use.reviewId, prior.sourceSha256, prior.targetSha256,
			prior.statusSha256, prior.archiveSha256, prior.materialSha256, prior.materialsSha256, prior.manifestSha256]
			.every(value => typeof value === "string" && digest.test(value)), missing);
	if (use.stage === "ordinary") assert(use.ordinary && uid.test(use.ordinary.configurationVersion) &&
		uid.test(use.ordinary.materialVersion) && [use.ordinary.descriptorSha256, use.ordinary.purposeSha256,
			use.ordinary.diffDigest, use.ordinary.packageSha256, use.ordinary.ordinaryPackageSha256,
			use.ordinary.materialsSha256, use.ordinary.manifestSha256].every(value => typeof value === "string" && digest.test(value)), missing);
	return use;
}

function clock(use: Current, facts: Applied, now: number, reuseBefore = Infinity) {
	const work = steps.map(name => use.workMs?.[name]);
	const remaining = work.reduce((total, ms) => total + ms, use.closeoutMs);
	const end = Math.min(use.businessUntil, use.expiresAt, facts.expiresAt ?? Infinity, reuseBefore);
	assert(use.workMs && Object.keys(use.workMs).length === steps.length &&
		[now, use.businessUntil, use.start, use.expiresAt, use.closeoutMs, ...work, remaining].every(positive) &&
		use.start >= facts.completedAt && now >= Math.max(use.start, facts.start) && now < end - remaining, missing);
}

function checkInstaller(kube: Kube, use: Current) {
	const installer = JSON.parse(kube(["auth", "whoami", "-o", "json"]));
	const { username, groups } = installer?.status?.userInfo ?? {};
	assert(installer?.kind === "SelfSubjectReview" && installer.apiVersion === "authentication.k8s.io/v1" &&
		typeof username === "string" && username.trim() && !/^(github:|system:serviceaccount:|system:anonymous$)/u.test(username) &&
		Array.isArray(groups) && groups.length && groups.every(group => typeof group === "string" && group.trim()) &&
		kube(["auth", "can-i", "update", "secret/p3-input-source", "-n", control]) === "yes", invalid);
	assert(hash(username) === use.installerSha256 && hash(JSON.stringify([...groups].sort())) === use.installerGroupsSha256, invalid);
}

async function review(holder: Publisher) {
	const use = current(holder);
	const { facts, executor } = holder;
	clock(use, facts, Date.now());
	const origin = use.stage === "ordinary" ? readP3PostInstallOrigin(executor) : readP3PairOrigin(executor, use.stage);
	assert(origin.reviewId === use.reviewId && origin.executorSha === executor &&
		origin.completedAt <= origin.mergedAt && origin.mergedAt <= Date.now(), p3ScopeError);
	// Tie this checkout to the exact installation addition. Approval of the
	// static program may precede the real Apply and does not date it.
	const same = (file: string, sha: string, blob: string) => {
		assert(readGit("rev-list", "--full-history", "--max-count=2", executor, "--", file) === sha &&
			readGit("rev-parse", "--verify", sha + ":" + file) === blob, previousInvalid);
	};
	assert(!!facts.creation === !!facts.interruption, previousInvalid);
	if (facts.measurement) {
		const submission = holder.submitted?.scope;
		assert(facts.interruption && facts.measurement.executorSha !== facts.executorSha && submission &&
			isFirstSuccessor(submission) && submission.executorSha === facts.executorSha &&
			submission.reviewId === facts.reviewId && submission.blob === facts.reviewBlob &&
			isDeepStrictEqual(submission.measurement, facts.measurement) &&
			submission.materialVersion === facts.materialVersion && submission.configurationVersion === facts.configurationVersion &&
			submission.namespaceUidSha256 === facts.namespaceUidSha256 && submission.installationSha256 === facts.installationSha256 &&
			submission.bindingSha256 === facts.bindingSha256, previousInvalid);
		// The permit first appeared on E and survived F unchanged. Only the
		// reviewed child of F may be the installed run, even on a later main.
		const addition = submission.merge;
		assert(readGit("rev-parse", facts.executorSha + "^@") === firstSubmitParent &&
			readGit("rev-parse", firstSubmitParent + "^@") === addition &&
			readGit("merge-base", "--all", facts.executorSha, executor) === facts.executorSha, previousInvalid);
		same(firstSubmitPath, addition, facts.reviewBlob);
		for (const ref of [addition, firstSubmitParent, facts.executorSha, executor]) {
			assert(readGit("ls-tree", "-z", ref, "--", firstSubmitPath) ===
				"100644 blob " + facts.reviewBlob + "\t" + firstSubmitPath + "\0", previousInvalid);
		}
		same(measurementPath, facts.measurement.executorSha, facts.measurement.blob);
	} else same(facts.interruption ? measurementPath : installationFile, facts.executorSha, facts.reviewBlob);
	if (facts.creation && facts.interruption) {
		same(installationFile, facts.creation.executorSha, facts.creation.blob);
		same(interruptedPath, facts.interruption.executorSha, facts.interruption.blob);
	}
	await holder.select(use.stage);
	assert(isDeepStrictEqual(current(holder), use), missing);
	const verifiedAt = Date.now();
	assert(verifiedAt >= origin.mergedAt, missing);
	clock(use, facts, verifiedAt);
	return { use, origin, verifiedAt };
}

// A claim can only prevent another send. Neither file is an approval or
// evidence that an Apply ran. The original write is the only permitted put.
const create = { flag: "wx", mode: 0o600, flush: true };
const contents = (data: Record<string, string>) => commitment(Object.keys(data).sort().map(key => [key, data[key]]));
function journal(run: number) {
	const dir = join(userInfo().homedir, ".local/state/dev-agents/agent-infra");
	const info = lstatSync(dir);
	assert(realpathSync(dir) === dir && info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022), invalid);
	return join(dir, "p3-6045-ordinary-" + commitment([run, 1]));
}

function original(path: string) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		assert(info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.size <= 1024);
		return readFileSync(fd, "utf8");
	} finally { closeSync(fd); }
}

// The release holder supplies no permission to the installer simply by
// proving the previous job. This is evaluated before opening the proposal.
export async function openPostInstallSource(kube: Kube) {
	// Pin the originals for this operation. Each lookup still reads its own evidence.
	const seen = new Set<string>();
	const holder = readP3InstalledApply(seen);
	if (!holder) return;
	const { facts: apply } = holder;
	const first = await review(holder);
	const { use } = first;
	// An install can lead directly to Codex only with its own paired
	// review. The existing recovery guard is independent and still applies.
	if (use.stage === "codex") requireP3RecoveryCoverage();
	checkInstaller(kube, use);
	const prior = use.previousApply;
	const proposal = use.ordinary;
	const base = journal(apply.run);
	const request = commitment([apply.taskId, apply.bindingSha256, apply.run, apply.attempt, first.origin.reviewId, use]);
	function check(holder: Publisher, reuse: number, earliest: number) {
		assert(isDeepStrictEqual(current(holder), use), missing);
		const now = Date.now();
		assert(now >= earliest, missing);
		clock(use, apply, now, reuse);
		return now;
	}
	check(holder, Infinity, first.verifiedAt);
	return {
		installReview: apply,
		descriptorSha256: proposal.descriptorSha256,
		packageSha256: proposal.packageSha256,
		// A matching later GET can confirm an acknowledged result only.
		// Never reconstruct a missing reply, even if all bytes now match.
		observed(source: Source, data: Record<string, string>, expected: { version: string; resourceVersion: string }) {
			assert(expected.version === prior.configurationVersion && identity({ uid: source.uid, resourceVersion: expected.resourceVersion }) === prior.sourceSha256, invalid);
			if (!lstatSync(base + ".intent", { throwIfNoEntry: false }) && !lstatSync(base + ".result", { throwIfNoEntry: false })) return false;
			try {
				const intent = original(base + ".intent");
				const saved = JSON.parse(intent);
				assert(saved.request === request && saved.after === contents(data));
				const result = JSON.parse(original(base + ".result"));
				assert(result.intent === hash(intent) && source.resourceVersion !== expected.resourceVersion && result.source === identity(source));
				return true;
			} catch { throw new Error(unconfirmed); }
		},
		async installed(old: { package: Package; binding: PreviewConfigurationBindingV1 }, published: Published,
			source: Source, retained: string) {
			const before = old.package;
			const snapshot = ordinaryPackageSnapshot(before, apply.revision);
			assert(published.run === apply.run && published.binding.reviewId === apply.reviewId &&
				identity(source) === prior.sourceSha256 && identity(published.target) === prior.targetSha256 &&
				old.binding.packageSha256 === apply.configurationSha256 && before.version === apply.configurationVersion &&
				json(before.files[materials]!).version === apply.materialVersion && snapshot.materialsSha256 === prior.materialsSha256 &&
				snapshot.manifestSha256 === prior.manifestSha256, previousInvalid);
			let registration = source;
			assert(Boolean(holder.submitted) === Boolean(published.sealed), previousInvalid);
			if (published.sealed) {
				const { networkEvidenceId, networkEvidence, firstReceipt, sourceIdentity } = published.binding;
				assert(holder.submitted && typeof networkEvidence === "string" && typeof networkEvidenceId === "number" &&
					typeof firstReceipt === "string" && isDeepStrictEqual(sourceIdentity,source),invalid);
				registration = previousNetworkSource(holder.submitted.scope,holder.submitted.actorId,published.run,
					apply.completedAt,firstReceipt,{networkEvidenceId,networkEvidence},
					{encoded:published.sealed,source,configuration:old.binding});
			}
			const live = await installed(kube, before, apply, registration, retained);
			const archive = readArchive(before, apply);
			assert(live.materialSha256 === prior.materialSha256 && live.statusSha256 === prior.statusSha256 &&
				archive.archiveSha256 === prior.archiveSha256, invalid);
			const spec = json(before.files[materials]!);
			const delivery = JSON.parse(live.delivery.toString("utf8"));
			const registered = Object.fromEntries(Object.keys(spec.files).map(path => [path, hash(decoded(delivery[path]))]));
			const at = check(holder, archive.reuseBefore, first.verifiedAt);
			return async (after: Package, data: Record<string, string>) => {
				const materialVersion = compareFiles(before, after);
				const descriptor = comparePostInstallChange(before, after, {
					run: apply.run, attempt: 1, creator: { run: apply.run, attempt: 1 }, source, snapshot,
				});
				const proposed = ordinaryPackageSnapshot(after, apply.revision);
				assert(descriptor.startsAt === use.start && descriptor.expiresAt === use.expiresAt &&
					hash(descriptor.purpose) === proposal.purposeSha256 && descriptor.diffDigest === proposal.diffDigest &&
					after.version === proposal.configurationVersion && proposed.ordinaryPackageSha256 === proposal.ordinaryPackageSha256 &&
					proposed.materialsSha256 === proposal.materialsSha256 && proposed.manifestSha256 === proposal.manifestSha256 &&
					materialVersion === proposal.materialVersion, previewOrdinaryDiffError);
				const latest = readP3InstalledApply(seen);
				assert(latest && isDeepStrictEqual(latest.facts, apply), previousInvalid);
				const last = await review(latest);
				assert(isDeepStrictEqual(last.use, use) && last.verifiedAt >= at &&
					last.origin.reviewId === first.origin.reviewId && last.origin.blob === first.origin.blob &&
					last.origin.bytes.equals(first.origin.bytes), missing);
				assert(isDeepStrictEqual(readArchive(before, apply), archive), mismatch);
				const again = await installed(kube, before, apply, registration, retained);
				assert(isDeepStrictEqual(again, live) &&
					matchesP3MaterialReadback(spec.files, JSON.parse(again.delivery.toString("utf8")), registered), invalid);
				latest.checkCurrent();
				checkInstaller(kube, use);
				published.checkCurrent();
				const now = check(latest, archive.reuseBefore, last.verifiedAt);
				const intent = JSON.stringify({ request, after: contents(data), at: now });
				try {
					assert(!lstatSync(base + ".result", { throwIfNoEntry: false }));
					writeFileSync(base + ".intent", intent, create);
				} catch { throw new Error(unconfirmed); }
				return {
					// No promise boundary between the last sample and invoking kubectl.
					beforeSend() {
						latest.checkAssignment();
						assert(original(base + ".intent") === intent, unconfirmed);
						check(latest, archive.reuseBefore, now);
					},
					received(source: Source) {
						assert(original(base + ".intent") === intent, unconfirmed);
						writeFileSync(base + ".result", JSON.stringify({ intent: hash(intent), source: identity(source) }), create);
					},
				};
			};
		},
	};
}
