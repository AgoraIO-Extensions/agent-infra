import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parsePreviewOrdinaryDiff, previewOrdinaryDiffDeadline, previewOrdinaryDiffPath, verifyPreviewOrdinaryDiff } from "./preview-ordinary-diff.ts";

// This only narrows the executor for the reviewed application. It grants no
// dispatch authority and accepts no new workflow inputs.
export const p3Application = "510c6e9f731700ef4689ea7ead376f42ce6974b6";
export const p3Declaration = "8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110";
export const p3Branch = createHash("sha256").update("main").digest("hex");
export const p3SequenceError = "PREVIEW_P3_SEQUENCE_UNVERIFIED";

export function p3SequenceRequest(inputs: Record<string, unknown>, attempt: string | undefined) {
	if (inputs.command !== "deploy" || inputs.slot !== "p3" || inputs.source_sha !== p3Application || inputs.branch !== "main") return false;
	const declaration = inputs.browser_declaration;
	assert(attempt === "1" && typeof declaration === "string" && Buffer.byteLength(declaration) === 457 &&
		createHash("sha256").update(declaration).digest("hex") === p3Declaration &&
		[inputs.check_access, inputs.replace].every(v => v === undefined || v === false || v === "false") &&
		!inputs.confirm_slot && !inputs.recovery_target && !inputs.original_sampling_attempt && !inputs.pi_checkpoint_sample_sha256, p3SequenceError);
	return true;
}

export const p3Stages = ["install", "codex", "withdraw-codex", "claude", "withdraw-claude",
	"pi", "withdraw-pi", "opencode", "withdraw-opencode"] as const;
/** Includes the one post-install ordinary change without changing the public adoption order. */
export const p3SequenceStages = ["install", "ordinary", ...p3Stages.slice(1)] as const;

// The protected input publisher projects only the previous activation request,
// public stage and digests into the existing precheck output. A previous input
// is not evidence that Apply succeeded.
export function p3Transition(text: string, run: number) {
	const [stage, previous, registry, binding, ordinaryDigest, ...extra] = text.split("/");
	assert(!extra.length && p3SequenceStages.some(name => name === stage) && /^[1-9]\d*$/u.test(previous ?? "") &&
		Number.isSafeInteger(Number(previous)) && Number(previous) < run &&
		/^[a-f0-9]{64}$/u.test(registry ?? "") && /^[a-f0-9]{64}$/u.test(binding ?? "") &&
		(stage === "ordinary" ? /^[a-f0-9]{64}$/u.test(ordinaryDigest ?? "") : stage === "install" ? ordinaryDigest === undefined : ordinaryDigest === undefined || /^[a-f0-9]{64}$/u.test(ordinaryDigest)), p3SequenceError);
	return { stage: stage!, previous: Number(previous), registry: registry!, binding: binding!, ...(ordinaryDigest ? { ordinaryDigest } : {}) };
}

export const p3Deadline = previewOrdinaryDiffDeadline;
const selection = "environments/p3/operator/paseo-stdio-candidate.json";
const browser = ".secrets/p3/config/worker/browser-conformance-candidate.json";

type Package = import("./preview-configuration-package.ts").PreviewConfigurationPackageV1;
function candidate(files: Package["files"]) {
	const read = (path: string) => JSON.parse(Buffer.from(files[path]!, "base64").toString("utf8"));
	const { [selection]: chosen, [browser]: scope, [previewOrdinaryDiffPath]: diff, ...ordinary } = files;
	assert(!ordinary["environments/p3/browser-acceptance-site.json"] &&
		!ordinary["environments/p3/operator/single-agent-template-release.json"], p3SequenceError);
	const ordinaryDiff = diff === undefined ? undefined : parsePreviewOrdinaryDiff(read(previewOrdinaryDiffPath));
	if (!chosen) {
		assert(!scope, p3SequenceError);
		return { ordinary, ordinaryDiff };
	}
	const { target, scope: valid } = read(selection);
	const identity = read(".secrets/p3/material/installation.json");
	const lane = read("environments/p3/lane.json");
	assert(identity.namespaceUid && target.namespaceUid === identity.namespaceUid &&
		target.installationId === identity.installationId && target.clusterUid === lane.cluster.kubeSystemUid, p3SequenceError);
	assert(["codex", "claude", "pi", "opencode"].includes(target.templateId) &&
		target.provider === target.templateId && target.slot === "p3" && valid.source === p3Application &&
		valid.namespace === "agent-infra-preview-p3" && Array.isArray(valid.userIds) && valid.userIds.length === 1 &&
		Number.isSafeInteger(valid.validUntil) && valid.validUntil > 0 && valid.validUntil < p3Deadline &&
		!Object.hasOwn(target, "installedRun") && !Object.hasOwn(target, "installedAttempt"), p3SequenceError);
	if (target.templateId === "claude") {
		assert(scope, p3SequenceError);
		const { claudePaseo, ...named } = read(browser);
		const canonical = { slot: claudePaseo.slot, clusterUid: claudePaseo.clusterUid, namespaceUid: claudePaseo.namespaceUid,
			installationId: claudePaseo.installationId, agentId: claudePaseo.agentId, configurationRevision: claudePaseo.configurationRevision,
			templateId: claudePaseo.templateId, transport: claudePaseo.transport, imageDigest: claudePaseo.imageDigest,
			browserDeclarationSha256: claudePaseo.browserDeclarationSha256 };
		const common = { schemaVersion: valid.schemaVersion, namespace: valid.namespace, source: valid.source, releaseRun: valid.releaseRun,
			attempt: valid.attempt, validUntil: valid.validUntil, userIds: valid.userIds };
		assert(isDeepStrictEqual(claudePaseo, canonical) && isDeepStrictEqual(valid, common) &&
			target.browserScopeSha256 === createHash("sha256").update(JSON.stringify({ target: canonical, scope: common })).digest("hex") &&
			claudePaseo.browserDeclarationSha256 === p3Declaration &&
			claudePaseo.agentId === target.agentId && claudePaseo.imageDigest === target.imageDigest &&
			claudePaseo.configurationRevision === target.configurationRevision &&
			claudePaseo.clusterUid === target.clusterUid && claudePaseo.namespaceUid === target.namespaceUid &&
			claudePaseo.installationId === target.installationId && isDeepStrictEqual(named, valid), p3SequenceError);
	} else assert(!scope && !Object.hasOwn(target, "browserScopeSha256"), p3SequenceError);
	return { ordinary, ordinaryDiff, template: target.templateId, until: valid.validUntil };
}

// Pure classification. Each caller must separately establish its window.
export function assertP3InstallInputs(next: Package) {
	const after = candidate(next.files);
	assert(!after.template && !after.ordinaryDiff, p3SequenceError);
}

// Compare the protected preceding payload and the new package. This does not
// substitute for rendering, live installation, owner or recovery checks.
export function p3PackageStage(next: Package, prior?: { value: Package; stage: string }) {
	const now = Date.now();
	assert(now < p3Deadline, p3SequenceError);
	if (!prior) {
		assertP3InstallInputs(next);
		return "install";
	}
	const after = candidate(next.files);
	const before = candidate(prior.value.files);
	const index = p3SequenceStages.findIndex(step => step === prior.stage);
	// Existing installs may proceed directly to the first adoption. The
	// ordinary stage is inserted only when its signed descriptor is present.
	const stage = prior.stage === "install" && after.template && !after.ordinaryDiff
		? after.template === "codex" ? "codex" : undefined
		: p3SequenceStages[index + 1];
	assert(index >= 0 && stage && next.version !== prior.value.version &&
		next.installationId === prior.value.installationId && next.namespaceUid &&
		next.namespaceUid === prior.value.namespaceUid, p3SequenceError);
	if (prior.stage === "install" && after.ordinaryDiff) {
		assert(!after.template && !before.ordinaryDiff && !isDeepStrictEqual(before.ordinary, after.ordinary), p3SequenceError);
		try {
			verifyPreviewOrdinaryDiff({ descriptor: after.ordinaryDiff, before: { ...prior.value, files: Object.fromEntries(Object.entries(prior.value.files)) }, after: next, now });
		} catch {
			throw new Error(p3SequenceError);
		}
		return "ordinary";
	}
	if (prior.stage === "ordinary") {
		assert(after.template && after.ordinaryDiff && isDeepStrictEqual(after.ordinaryDiff, before.ordinaryDiff) && isDeepStrictEqual(before.ordinary, after.ordinary), p3SequenceError);
	} else if (before.ordinaryDiff) {
		// Keep the ordinary approval attached while each adoption and withdrawal
		// runs. Dropping it would make the later reclaim unverifiable.
		assert(after.ordinaryDiff && isDeepStrictEqual(after.ordinaryDiff, before.ordinaryDiff) && isDeepStrictEqual(before.ordinary, after.ordinary), p3SequenceError);
	} else assert(!after.ordinaryDiff && isDeepStrictEqual(before.ordinary, after.ordinary), p3SequenceError);
	if (before.template) {
		// The replacement Worker immediately verifies the captured Host set,
		// even when empty. Do not rely on queueing to reach the lower bound.
		assert(prior.stage === before.template && stage === "withdraw-" + before.template &&
			!after.template && now >= before.until, p3SequenceError);
	} else assert(stage === after.template && now < after.until, p3SequenceError);
	return stage;
}

// A necessary scheduling check for the two-package review, never authority to
// write. In particular, a current cache hit cannot prove a future cache hit.
export function p3RecoveryWindow(plan: {
	start: number; adopt: number; verify: number; stop: number; settle: number; expires: number;
	close: { elapsed: number; deadline: number }[];
}) {
	const { start, adopt, verify, stop, settle, expires, close } = plan;
	const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
	assert([start, adopt, verify, stop, settle, expires].every(positive) && start + adopt + verify < stop &&
		stop <= expires && expires < p3Deadline && Array.isArray(close) && close.length > 0, p3SequenceError);
	let elapsed = 0;
	let latest = p3Deadline;
	for (const row of close) {
		assert(positive(row.deadline) && positive(row.elapsed) && row.elapsed > elapsed, p3SequenceError);
		elapsed = row.elapsed;
		latest = Math.min(latest, Math.min(row.deadline, p3Deadline) - elapsed);
	}
	const earliest = Math.max(stop + settle, expires);
	assert(earliest < latest, p3SequenceError);
	return { earliest, latest };
}

// The current channels have neither a durable selector guarantee through
// withdrawal nor a bounded recovery schedule. Do not accept either as input.
export function requireP3RecoveryCoverage(): never {
	throw new Error("PREVIEW_P3_RECOVERY_UNPROVEN");
}
