import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

// Safe to load in a protected --import module. Neither installer CLI runs
// (or is cached as a dependency) when the holder checks its two originals.
const invalid = "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const maxFile = 128 * 1024;
export const trialReference = "material/relay-key";
export const trialDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const json = (raw: Buffer) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));

// One original for the protected reference, committed before the probe.
// The issuer's subject, paying Key account and actual Key version stay
// opaque. Do not fill missing facts from the slot, model Job or Key.
export function trialScope(raw: Buffer, expected: string) {
	assert(raw.length <= maxFile && createHash("sha256").update(raw).digest("hex") === expected, invalid);
	const record = json(raw);
	const { templates, subject, payer, keyVersion, keySha256, configurationVersion, materialVersion,
		clusterUid, namespaceUid, installationId } = record;
	const common = { reference: trialReference, configurationVersion, materialVersion, clusterUid, namespaceUid,
		installationId, purpose: "isolated-template-validation", subject, payer, keyVersion, keySha256 } as const;
	assert(raw.equals(Buffer.from(JSON.stringify(record))) &&
		isDeepStrictEqual(record, { schemaVersion: 1, transport: "native", ...common, templates }) &&
		[subject, payer, keyVersion, keySha256].every(trialDigest) &&
		[configurationVersion, materialVersion, clusterUid, namespaceUid, installationId].every(id => typeof id === "string" && uuid.test(id)), invalid);
	const remaining = new Set(["codex", "claude", "opencode", "pi"]);
	assert(Array.isArray(templates) && templates.length === remaining.size, invalid);
	return templates.map(({ templateId, modelId, modelOptionId, runtimeConfigVersion, reasoningLevel, validFrom, expiresAt }, i) => {
		const selection = { templateId, modelId, modelOptionId, runtimeConfigVersion, reasoningLevel, validFrom, expiresAt };
		assert(remaining.delete(templateId) && isDeepStrictEqual(templates[i], selection) &&
			[modelId, modelOptionId, runtimeConfigVersion, reasoningLevel].every(value =>
				typeof value === "string" && value && value === value.trim()) &&
			Number.isSafeInteger(validFrom) && Number.isSafeInteger(expiresAt) && validFrom < expiresAt, invalid);
		return { issued: { ...common, ...selection } };
	});
}

// Issuance may precede a future effective start. A later merge must not
// extend the reviewed horizon, nor invalidate a grant valid at that merge.
export function checkMeasurementInterval({ validFrom, expiresAt }: { validFrom: number; expiresAt: number },
	review: { requestedStart?: number; applyDeadline: number }) {
	assert(review.requestedStart && Number.isSafeInteger(validFrom) && Number.isSafeInteger(expiresAt) &&
		review.requestedStart <= validFrom && validFrom < expiresAt && expiresAt <= review.applyDeadline, invalid);
}

// Run by the original holder, before exposing a comparison to the installer.
// The issuing event is separate from the four validity intervals. Neither
// original, nor the opaque subjects or Key commitments, leave this reader.
export function compareMeasurementTrials(before: Buffer, after: Buffer, issuedAt: number) {
	const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
	const originalTrialSha256 = digest(before);
	const trialSha256 = digest(after);
	const original = trialScope(before, originalTrialSha256);
	const current = trialScope(after, trialSha256);
	const copy = json(before);
	assert(Number.isSafeInteger(issuedAt) && issuedAt > 0 && issuedAt <= Date.now(), invalid);
	const from: number[] = [];
	const until: number[] = [];
	for (const [index, { issued }] of current.entries()) {
		const { validFrom, expiresAt } = issued;
		assert(issuedAt <= validFrom && isDeepStrictEqual(issued,
			{ ...original[index]!.issued, validFrom, expiresAt }), invalid);
		Object.assign(copy.templates[index], { validFrom, expiresAt });
		from.push(validFrom);
		until.push(expiresAt);
	}
	// Preserve key order, array order, encoding and all other original bytes.
	assert(after.equals(Buffer.from(JSON.stringify(copy))), invalid);
	const validFrom = Math.max(...from);
	const expiresAt = Math.min(...until);
	assert(validFrom < expiresAt, invalid);
	return { originalTrialSha256, trialSha256, issuedAt, validFrom, expiresAt };
}
