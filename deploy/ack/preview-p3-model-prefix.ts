import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { p3Application } from "./preview-p3-sequence.ts";
import { privateBytesSync } from "./private-input.ts";
import type { InitialRelay } from "./template-model-egress.ts";

type Originals = {
	intentSha256: string; checkpointSha256: string; rawSha256: string; resourcesSha256: string;
	candidateSha256: string; preflightSha256: string; capacitySha256: string;
};
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const order = ["codex", "claude", "opencode", "pi"];

// Only one digest travels with the next private Job. Its source is the
// writer's pipe-confirmed, accounted and reconciled originals, not a count.
export function modelPrefixDigest(originals: Originals[]) {
	return sha256(JSON.stringify(originals.map(o => [o.intentSha256, o.checkpointSha256, o.rawSha256,
		o.resourcesSha256, o.candidateSha256, o.preflightSha256, o.capacitySha256])));
}

export type ModelProof = { digest: string; grant: string; directory: string; approval: InitialRelay };

// Reconstruct the prefix in each independent reader. Never enumerate a
// directory, follow a caller-selected sibling or count a partial result.
export function checkedModelPrefix(prefix: ModelProof, reviewId: string, start: number, template: string) {
	const { approval, directory: batch, digest, grant } = prefix;
	const count = order.indexOf(template);
	assert(count > 0 && approval.reviewId === reviewId && Number.isSafeInteger(approval.pendingAt) &&
		start <= approval.pendingAt && approval.pendingAt <= Date.now() && Date.now() < approval.deadline &&
		/^[a-f0-9]{64}$/u.test(grant) && /^[a-f0-9]{64}$/u.test(digest) &&
		realpathSync(batch) === batch && /^template-run-[a-zA-Z0-9]{6}$/u.test(basename(batch)) &&
		basename(dirname(batch)) === "evidence" && basename(dirname(dirname(batch))) === "preview-template-preflight-p3");
	const seen = new Set<string>();
	let last = approval.pendingAt;
	const originals = order.slice(0, count).map(id => {
		const directory = join(batch, id + "-r1");
		const stat = lstatSync(directory);
		assert(realpathSync(directory) === directory && stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077));
		const read = (name: string) => {
			const file = join(directory, name);
			return privateBytesSync(file, lstatSync(file));
		};
		const first = read("submit-intent.json");
		const accepted = read("in-flight.json");
		const result = read("template-model-preflight.receipt.json");
		const intent = JSON.parse(first.toString());
		const response = JSON.parse(accepted.toString()).accepted;
		const raw = JSON.parse(result.toString());
		const execution = intent.frozen.executionId;
		assert(intent.templateId === id && intent.sourceCommit === p3Application && isDeepStrictEqual(intent.initialRelay, approval) &&
			intent.initialMeasurement.grantPublicKeySha256 === grant &&
			execution === "template-validation-" + intent.initialMeasurement.measureId && !seen.has(execution) &&
			response.operationId === execution && response.result.outcome === "accepted" &&
			raw.executionId === execution && raw.templateId === id && raw.terminalStatus === "completed" &&
			raw.replyMatched === true && raw.resumedExistingExecution === false && raw.submittedAt === intent.submittedAt &&
			Number.isSafeInteger(raw.submittedAt) && Number.isSafeInteger(raw.validatedAt) &&
			last <= raw.submittedAt && raw.submittedAt <= raw.validatedAt && raw.validatedAt <= Date.now());
		seen.add(execution);
		last = raw.validatedAt;
		return { intentSha256: sha256(first), checkpointSha256: sha256(accepted), rawSha256: sha256(result),
			resourcesSha256: sha256(read("owned-resource-identities.json")),
			candidateSha256: sha256(read("template-validation-" + id + ".candidate.json")),
			preflightSha256: sha256(read("template-model-validation.receipt.json")),
			capacitySha256: sha256(read("runtime-capacity.receipt.json")) };
	});
	assert(modelPrefixDigest(originals) === digest);
	return originals.length;
}
