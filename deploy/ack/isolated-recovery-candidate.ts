import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { codexTrialImageDigest } from "./active-codex-trial.ts";
import type { templateValidationContextV1Schema } from "../../packages/model-catalog/dist/index.mjs";

export const recoveryNamespace = "ack-community-m1-4405";
export const candidateReceiptName = "ack4405-codex-candidate-receipt";
export const recoveryPublication = {
	run: "46897568586",
	attempt: "1",
	source: "d07e8894b2f382596522ef9e6877326ba3320381",
} as const;
const receiptKey = "receipt.json";
const intentKey = "recovery-intent.json";
const followUpKey = "recovery-follow-up.json";
export const recoveryAdoptionAttemptKey = "recovery-adoption.json";
const operationPattern = /^[1-9][0-9]*\/[1-9][0-9]*$/u;
const filenames = [
	"template-validation-codex.candidate.json",
	"template-model-validation.receipt.json",
	"runtime-capacity.receipt.json",
] as const;

type Target = ReturnType<typeof templateValidationContextV1Schema.parse>;
export type RecoveryQualificationIntent = {
	originalOperation: string;
	originalReceiptSha256: string;
	receiptUid: string;
	scopeOwner: string;
	scopeSha256: string;
} & ({ schemaVersion: 1 } | {
	schemaVersion: 2;
	previousIntentOperation: string;
	previousIntentSha256: string;
});
type CandidateKey = typeof receiptKey | typeof intentKey | typeof followUpKey;
type Binding = {
	target: Target;
	imageReference: string;
	imageDigest: string;
	activeImage: string;
	operation: { run: string; attempt: string };
	qualificationScope?: { owner: string; sha256: string };
	intent?: RecoveryQualificationIntent;
};
type Secret = Record<string, any>;
type Slot = { read: () => Secret; patch: (patch: unknown) => void; beforePatch?: () => void };
type Job = { outputDirectory: string; configurationRevision: string; modelId: string };

export class RecoveryCandidateError extends Error {}

function validateBinding({ target, imageReference, imageDigest, activeImage, operation, qualificationScope }: Binding) {
	const measuredDigest = codexTrialImageDigest(imageReference);
	assert(target.namespace === recoveryNamespace && target.sourceCommit === recoveryPublication.source &&
		typeof operation?.run === "string" && typeof operation.attempt === "string" &&
		operationPattern.test(`${operation.run}/${operation.attempt}`) &&
		measuredDigest && measuredDigest === imageDigest && codexTrialImageDigest(activeImage) &&
		imageReference !== activeImage &&
		(!qualificationScope || /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(qualificationScope.owner) &&
			/^[0-9a-f]{64}$/u.test(qualificationScope.sha256)),
		"ACK_4405_CANDIDATE_BINDING_INVALID");
}

function readSlot(read: Slot["read"], target: Target) {
	const secret = read();
	const { metadata } = secret;
	const data = secret.data ?? {};
	assert(secret.kind === "Secret" && secret.type === "Opaque" && secret.immutable !== true &&
		metadata?.namespace === recoveryNamespace && metadata.name === candidateReceiptName &&
		metadata.uid && metadata.resourceVersion && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === target.installationId &&
		Object.keys(data).every(key => key === receiptKey || typeof data[receiptKey] === "string" &&
			(key === intentKey || key === recoveryAdoptionAttemptKey ||
				key === followUpKey && typeof data[intentKey] === "string")),
		"ACK_4405_CANDIDATE_SLOT_INVALID");
	return secret;
}

function encode(value: unknown) {
	return Buffer.from(JSON.stringify(value)).toString("base64");
}

function readReceipt(encoded: unknown) {
	assert(typeof encoded === "string" && encoded.length <= 512 * 1024, "ACK_4405_CANDIDATE_UNAVAILABLE");
	const value = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
	assert(value?.schemaVersion === 1 && (value.status === "claimed" || value.status === "passed"),
		"ACK_4405_CANDIDATE_UNAVAILABLE");
	if (value.status === "passed") assert(value.architecture === "linux/amd64" &&
		Number.isSafeInteger(value.validUntil), "ACK_4405_CANDIDATE_UNAVAILABLE");
	validateBinding(value.binding);
	return { encoded, value, binding: value.binding as Binding };
}

function assertIndependentIntent(slot: Secret, binding: Binding) {
	const { intent, qualificationScope, operation, target, imageDigest, imageReference, activeImage } = binding;
	const error = "ACK_4405_CANDIDATE_INTENT_INVALID";
	assert(intent && (intent.schemaVersion === 1 || intent.schemaVersion === 2), error);
	const fields = intent.schemaVersion === 2
		? "originalOperation,originalReceiptSha256,previousIntentOperation,previousIntentSha256,receiptUid,schemaVersion,scopeOwner,scopeSha256"
		: "originalOperation,originalReceiptSha256,receiptUid,schemaVersion,scopeOwner,scopeSha256";
	assert(Object.keys(intent).sort().join(",") === fields &&
		qualificationScope && intent.scopeOwner === qualificationScope.owner && intent.scopeSha256 === qualificationScope.sha256 &&
		intent.receiptUid === slot.metadata.uid &&
		operation.attempt === "1", error);
	const original = readReceipt(slot.data?.[receiptKey]);
	const previous = original.binding;
	assert(original.value.status === "claimed" && previous.intent === undefined &&
		intent.originalOperation === `${previous.operation.run}/${previous.operation.attempt}` &&
		intent.originalReceiptSha256 === sha256(original.encoded) &&
		operation.run !== previous.operation.run && previous.qualificationScope && qualificationScope.owner !== previous.qualificationScope.owner &&
		isDeepStrictEqual(previous.target, target) && previous.imageDigest === imageDigest && previous.imageReference === imageReference &&
		previous.activeImage === activeImage, error);
	if (intent.schemaVersion === 2) {
		const firstIntent = readReceipt(slot.data?.[intentKey]);
		const firstBinding = firstIntent.binding;
		assert(firstIntent.value.status === "claimed" && firstBinding.intent?.schemaVersion === 1, error);
		assertIndependentIntent(slot, firstBinding);
		assert(intent.previousIntentOperation === `${firstBinding.operation.run}/${firstBinding.operation.attempt}` &&
			intent.previousIntentSha256 === sha256(firstIntent.encoded) &&
			operation.run !== firstBinding.operation.run &&
			qualificationScope.owner !== firstBinding.qualificationScope?.owner, error);
	}
}

function candidateKey(intent: RecoveryQualificationIntent | undefined): CandidateKey {
	if (intent === undefined) return receiptKey;
	return intent.schemaVersion === 2 ? followUpKey : intentKey;
}

function updateSlot({ read, patch, beforePatch }: Slot, target: Target, before: Secret, key: CandidateKey, value: string) {
	const { uid, resourceVersion } = before.metadata;
	assert(!Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey), "ACK_4405_CANDIDATE_OPERATION_EXISTS");
	const data = { ...before.data, [key]: value };
	const append = key !== receiptKey;
	beforePatch?.();
	try {
		patch([
			{ op: "test", path: "/metadata/uid", value: uid },
			{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
			...(before.data === undefined ? [] : [{ op: "test", path: "/data", value: before.data }]),
			append ? { op: "add", path: `/data/${key}`, value } : { op: "add", path: "/data", value: data },
		]);
	} catch {
		// A losing caller can see the winning caller's identical new claim.
		if (append) throw new RecoveryCandidateError("ACK_4405_CANDIDATE_DELIVERY_UNCONFIRMED");
	}
	try {
		const observed = readSlot(read, target);
		assert(observed.metadata.uid === uid && isDeepStrictEqual(observed.data, data) &&
			(!append || observed.metadata.resourceVersion !== resourceVersion));
		return observed;
	} catch {
		throw new RecoveryCandidateError("ACK_4405_CANDIDATE_DELIVERY_UNCONFIRMED");
	}
}

export function assertRecoveryCandidateVacant(read: Slot["read"], binding: Binding, expectedUid?: string) {
	validateBinding(binding);
	const before = readSlot(read, binding.target);
	assert(expectedUid === undefined || before.metadata.uid === expectedUid, "ACK_4405_CANDIDATE_SLOT_CHANGED");
	const key = candidateKey(binding.intent);
	if (Object.hasOwn(before.data ?? {}, key) || Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey))
		throw new RecoveryCandidateError("ACK_4405_CANDIDATE_OPERATION_EXISTS");
	if (key !== receiptKey) assertIndependentIntent(before, binding);
	return before;
}

/** Persist the original operation before supplying the model credential to the probe. */
export function claimRecoveryCandidate({ target, imageReference, imageDigest, activeImage, operation, qualificationScope, intent, expectedUid, ...slot }: Binding & Slot & { expectedUid?: string }) {
	const binding = { target, imageReference, imageDigest, activeImage, operation, qualificationScope, intent };
	const before = assertRecoveryCandidateVacant(slot.read, binding, expectedUid);
	const claimed = encode({ schemaVersion: 1, status: "claimed", binding });
	const observed = updateSlot(slot, target, before, candidateKey(intent), claimed);
	return { binding, claimed, uid: observed.metadata.uid as string, resourceVersion: observed.metadata.resourceVersion as string };
}

export function assertRecoveryCandidateClaim(read: Slot["read"], claim: ReturnType<typeof claimRecoveryCandidate>) {
	validateBinding(claim.binding);
	const before = readSlot(read, claim.binding.target);
	const key = candidateKey(claim.binding.intent);
	assert((key !== receiptKey || !Object.hasOwn(before.data ?? {}, intentKey)) &&
		(key === followUpKey || !Object.hasOwn(before.data ?? {}, followUpKey)), "ACK_4405_CANDIDATE_SLOT_CHANGED");
	if (key !== receiptKey) assertIndependentIntent(before, claim.binding);
	assert(before.metadata.uid === claim.uid && before.metadata.resourceVersion === claim.resourceVersion &&
		!Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey) && before.data?.[key] === claim.claimed &&
		claim.claimed === encode({ schemaVersion: 1, status: "claimed", binding: claim.binding }), "ACK_4405_CANDIDATE_SLOT_CHANGED");
	return before;
}

function expectation(binding: Binding, job: Job) {
	const [candidateFile, preflightFile] = filenames;
	return {
		schemaVersion: 1, sourceSha: binding.target.sourceCommit, minValidityMs: 60_000,
		templates: [{
			templateId: "codex", driver: "codex", transport: "paseo-sdk-pod",
			imageDigest: binding.imageDigest, modelId: job.modelId, configurationRevision: job.configurationRevision,
			validationFile: join(job.outputDirectory, candidateFile), preflightFile: join(job.outputDirectory, preflightFile),
		}],
	};
}

function sha256(bytes: Buffer | string) {
	return createHash("sha256").update(bytes).digest("hex");
}

export async function publishRecoveryCandidate({
	claim, job, ...slot
}: Slot & { claim: ReturnType<typeof claimRecoveryCandidate>; job: Job }) {
	const { binding } = claim;
	const { readSingleAgentTemplateValidationInput } = await import("./template-validation.mjs");
	const { templatePreflightJobCapacityPolicy } = await import("./template-model-preflight.mjs");
	const validation = await readSingleAgentTemplateValidationInput(
		expectation(binding, job), "codex", binding.target, "eci", templatePreflightJobCapacityPolicy(job),
	);
	const capacityBytes = await readFile(join(job.outputDirectory, filenames[2]));
	const content = [validation.candidateBytes, validation.preflightBytes, capacityBytes] as Buffer[];
	assert(sha256(capacityBytes) === validation.capacityFileSha256, "ACK_4405_CANDIDATE_FILES_CHANGED");
	const before = assertRecoveryCandidateClaim(slot.read, claim);
	const value = encode({
		schemaVersion: 1, status: "passed", binding, architecture: "linux/amd64",
		modelId: job.modelId, configurationRevision: job.configurationRevision, validUntil: validation.candidate.validUntil,
		files: content.map(bytes => ({ bytes: bytes.toString("base64"), sha256: sha256(bytes) })),
	});
	updateSlot(slot, binding.target, before, candidateKey(binding.intent), value);
}

export function readRecoveryCandidateEvidence(
	read: Slot["read"], target: Target, operation: string, approval?: { intent?: RecoveryQualificationIntent },
) {
	if (!operationPattern.test(operation)) throw new Error("ACK_4405_CANDIDATE_OPERATION_INVALID");
	const secret = readSlot(read, target);
	if (!Object.hasOwn(secret.data ?? {}, receiptKey)) return undefined;
	const original = readReceipt(secret.data[receiptKey]);
	assert(original.binding.intent === undefined, "ACK_4405_CANDIDATE_BINDING_INVALID");
	const matches = ({ run, attempt }: Binding["operation"]) => operation === `${run}/${attempt}`;
	let evidence = original;
	let originalOnly = false;
	if (Object.hasOwn(secret.data, intentKey)) {
		if (matches(original.binding.operation)) {
			assert(original.value.status === "claimed", "ACK_4405_CANDIDATE_INTENT_INVALID");
			originalOnly = true;
		} else {
			const firstIntent = readReceipt(secret.data[intentKey]);
			assert(firstIntent.binding.intent?.schemaVersion === 1, "ACK_4405_CANDIDATE_INTENT_INVALID");
			const hasFollowUp = Object.hasOwn(secret.data, followUpKey);
			if (hasFollowUp && !matches(firstIntent.binding.operation)) {
				evidence = readReceipt(secret.data[followUpKey]);
				assert(evidence.binding.intent?.schemaVersion === 2, "ACK_4405_CANDIDATE_INTENT_INVALID");
			} else {
				evidence = firstIntent;
				const approved = approval?.intent;
				const approvedAsPredecessor = approved?.schemaVersion === 2 &&
					approved.receiptUid === secret.metadata.uid && approved.previousIntentOperation === operation &&
					approved.previousIntentSha256 === sha256(firstIntent.encoded);
				if (hasFollowUp || approvedAsPredecessor) {
					assert(evidence.value.status === "claimed", "ACK_4405_CANDIDATE_INTENT_INVALID");
					originalOnly = true;
				}
			}
			assertIndependentIntent(secret, evidence.binding);
			if (approval && !originalOnly)
				assert(isDeepStrictEqual(approval.intent, evidence.binding.intent), "ACK_4405_CANDIDATE_INTENT_INVALID");
		}
	}
	assert(matches(evidence.binding.operation) && isDeepStrictEqual(evidence.binding.target, target),
		"ACK_4405_CANDIDATE_BINDING_INVALID");
	return { ...evidence, secret, originalOnly, receiptSha256: sha256(evidence.encoded) };
}

/** Materialize the selected original bytes into the publisher's private directory. */
export async function readRecoveryCandidate(
	read: Slot["read"], target: Target, operation: string, imageDigest: string, directory: string,
) {
	const evidence = readRecoveryCandidateEvidence(read, target, operation);
	assert(evidence?.value.status === "passed", "ACK_4405_CANDIDATE_UNAVAILABLE");
	const { value, binding, secret, receiptSha256 } = evidence;
	assert(binding.imageDigest === imageDigest && value.validUntil > Date.now(), "ACK_4405_CANDIDATE_BINDING_INVALID");
	assert(Array.isArray(value.files) && value.files.length === filenames.length, "ACK_4405_CANDIDATE_FILES_CHANGED");
	const bytes = value.files.map((file: { bytes: string; sha256: string }) => {
		const decoded = Buffer.from(file.bytes, "base64");
		assert(sha256(decoded) === file.sha256, "ACK_4405_CANDIDATE_FILES_CHANGED");
		return decoded;
	});
	for (const [index, name] of filenames.entries())
		await writeFile(join(directory, name), bytes[index], { mode: 0o600, flag: "wx" });
	const expected = expectation(binding, { ...value, outputDirectory: directory });
	const { assertTemplateCapacityExecution, readSingleAgentTemplateValidationInput } = await import("./template-validation.mjs");
	const validation = await readSingleAgentTemplateValidationInput(expected, "codex", target);
	assertTemplateCapacityExecution(JSON.parse(bytes[2].toString("utf8")), validation.preflight, expected.templates[0], target.sourceCommit, "eci");
	assert(validation.candidate.validUntil === value.validUntil, "ACK_4405_CANDIDATE_BINDING_INVALID");
	return {
		expected, binding, receiptSha256,
		assertCurrent() {
			const current = readSlot(read, target);
			assert(current.metadata.uid === secret.metadata.uid && current.metadata.resourceVersion === secret.metadata.resourceVersion &&
				isDeepStrictEqual(current.data, secret.data) && value.validUntil > Date.now(), "ACK_4405_CANDIDATE_SLOT_CHANGED");
		},
	};
}
