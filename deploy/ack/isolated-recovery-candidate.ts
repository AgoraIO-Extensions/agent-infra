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
const preparationKeyPattern = /^recovery-adoption-preparation\.[1-9][0-9]*\.[1-9][0-9]*\.json$/u;

export function recoveryAdoptionPreparationKey(operation: string): `recovery-adoption-preparation.${string}.json` {
	assert(operationPattern.test(operation), "ACK_4405_CANDIDATE_OPERATION_INVALID");
	return `recovery-adoption-preparation.${operation.replace("/", ".")}.json`;
}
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
type CandidateKey = typeof receiptKey | typeof intentKey | typeof followUpKey | `recovery-intent.${number}.json`;
const additionalIntentKey = /^recovery-intent\.[1-9][0-9]*\.json$/u;
const legacyKeys = [receiptKey, intentKey, followUpKey] as const;

function candidateKey(index: number): CandidateKey {
	return legacyKeys[index] ?? `recovery-intent.${index + 1}.json`;
}

function qualificationKeys(slot: Secret) {
	return Object.keys(slot.data ?? {}).filter(key => key !== recoveryAdoptionAttemptKey && !preparationKeyPattern.test(key));
}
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
type Slot = { read: () => Secret; patch: (patch: unknown) => void; beforePatch?: (operations: unknown[]) => void };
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
			(key === intentKey || key === recoveryAdoptionAttemptKey || preparationKeyPattern.test(key) ||
				(key === followUpKey || additionalIntentKey.test(key)) && typeof data[intentKey] === "string")),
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

function operationId({ run, attempt }: Binding["operation"]) {
	return `${run}/${attempt}`;
}

type Receipt = ReturnType<typeof readReceipt>;

function passedFileBytes(value: { files?: unknown }) {
	assert(Array.isArray(value.files) && value.files.length === filenames.length, "ACK_4405_CANDIDATE_FILES_CHANGED");
	return value.files.map((file: { bytes: string; sha256: string }) => {
		const decoded = Buffer.from(file.bytes, "base64");
		assert(sha256(decoded) === file.sha256, "ACK_4405_CANDIDATE_FILES_CHANGED");
		return decoded;
	});
}

function expiredPass({ value, binding }: Receipt) {
	if (value.status !== "passed" || value.validUntil > Date.now()) return false;
	const [candidate] = passedFileBytes(value);
	const measured = JSON.parse(candidate!.toString("utf8"));
	assert(measured.validUntil === value.validUntil && measured.imageDigest === binding.imageDigest &&
		measured.sourceCommit === binding.target.sourceCommit, "ACK_4405_CANDIDATE_BINDING_INVALID");
	return true;
}

function assertIndependentIntent(
	slot: Secret, binding: Binding, original: Receipt, predecessor: Receipt,
) {
	const { intent, qualificationScope, operation, target, imageDigest, imageReference, activeImage } = binding;
	const error = "ACK_4405_CANDIDATE_INTENT_INVALID";
	const version = predecessor === original ? 1 : 2;
	assert(intent?.schemaVersion === version, error);
	const fields = intent.schemaVersion === 2
		? "originalOperation,originalReceiptSha256,previousIntentOperation,previousIntentSha256,receiptUid,schemaVersion,scopeOwner,scopeSha256"
		: "originalOperation,originalReceiptSha256,receiptUid,schemaVersion,scopeOwner,scopeSha256";
	const root = original.binding;
	assert(Object.keys(intent).sort().join(",") === fields &&
		qualificationScope && intent.scopeOwner === qualificationScope.owner && intent.scopeSha256 === qualificationScope.sha256 &&
		intent.receiptUid === slot.metadata.uid && operation.attempt === "1" &&
		root.qualificationScope && (predecessor.value.status === "claimed" || expiredPass(predecessor)) &&
		intent.originalOperation === operationId(root.operation) && intent.originalReceiptSha256 === sha256(original.encoded) &&
		isDeepStrictEqual(root.target, target) && root.imageDigest === imageDigest && root.imageReference === imageReference &&
		root.activeImage === activeImage, error);
	if (intent.schemaVersion === 2) {
		assert(intent.previousIntentOperation === operationId(predecessor.binding.operation) &&
			intent.previousIntentSha256 === sha256(predecessor.encoded), error);
	}
}

function readHistory(slot: Secret, throughOperation?: string) {
	const receipts: Receipt[] = [];
	const runs = new Set<string>();
	const owners = new Set<string>();
	const scopes = new Set<string>();
	const assertUnused = ({ operation, qualificationScope }: Binding) => {
		assert(!runs.has(operation.run) &&
			(!qualificationScope || !owners.has(qualificationScope.owner) && !scopes.has(qualificationScope.sha256)),
			"ACK_4405_CANDIDATE_INTENT_INVALID");
	};
	const count = qualificationKeys(slot).length;
	for (let index = 0; index < count; index++) {
		const receipt = readReceipt(slot.data[candidateKey(index)]);
		const { binding } = receipt;
		if (index === 0) assert(binding.intent === undefined, "ACK_4405_CANDIDATE_BINDING_INVALID");
		else assertIndependentIntent(slot, binding, receipts[0]!, receipts[index - 1]!);
		assertUnused(binding);
		runs.add(binding.operation.run);
		if (binding.qualificationScope) {
			owners.add(binding.qualificationScope.owner);
			scopes.add(binding.qualificationScope.sha256);
		}
		receipts.push(receipt);
		if (throughOperation === operationId(binding.operation)) break;
	}
	return { receipts, count, assertUnused };
}

function updateSlot({ read, patch, beforePatch }: Slot, target: Target, before: Secret, key: CandidateKey, value: string) {
	const { uid, resourceVersion } = before.metadata;
	assert(!Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey), "ACK_4405_CANDIDATE_OPERATION_EXISTS");
	const data = { ...before.data, [key]: value };
	const append = key !== receiptKey;
	const operations = [
		{ op: "test", path: "/metadata/uid", value: uid },
		{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
		...(before.data === undefined ? [] : [{ op: "test", path: "/data", value: before.data }]),
		append ? { op: "add", path: `/data/${key}`, value } : { op: "add", path: "/data", value: data },
	];
	beforePatch?.(operations);
	try {
		patch(operations);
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
	const historyExists = Object.hasOwn(before.data ?? {}, receiptKey);
	if (Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey) || !binding.intent && historyExists)
		throw new RecoveryCandidateError("ACK_4405_CANDIDATE_OPERATION_EXISTS");
	if (binding.intent) {
		const { receipts, assertUnused } = readHistory(before);
		const original = receipts[0];
		const previous = receipts.at(-1);
		assert(original && previous, "ACK_4405_CANDIDATE_INTENT_INVALID");
		const intendedPredecessor = binding.intent.schemaVersion === 2
			? binding.intent.previousIntentOperation
			: binding.intent.originalOperation;
		if (receipts.some(receipt => receipt !== previous && operationId(receipt.binding.operation) === intendedPredecessor))
			throw new RecoveryCandidateError("ACK_4405_CANDIDATE_OPERATION_EXISTS");
		assertUnused(binding);
		assertIndependentIntent(before, binding, original, previous);
	}
	return before;
}

/** Persist the operation before supplying the model credential to the probe. */
export function claimRecoveryCandidate({ target, imageReference, imageDigest, activeImage, operation, qualificationScope, intent, expectedUid, ...slot }: Binding & Slot & { expectedUid?: string }) {
	const binding = { target, imageReference, imageDigest, activeImage, operation, qualificationScope, intent };
	const before = assertRecoveryCandidateVacant(slot.read, binding, expectedUid);
	const claimed = encode({ schemaVersion: 1, status: "claimed", binding });
	const observed = updateSlot(slot, target, before, candidateKey(qualificationKeys(before).length), claimed);
	return { binding, claimed, uid: observed.metadata.uid as string, resourceVersion: observed.metadata.resourceVersion as string };
}

export function assertRecoveryCandidateClaim(read: Slot["read"], claim: ReturnType<typeof claimRecoveryCandidate>) {
	validateBinding(claim.binding);
	const before = readSlot(read, claim.binding.target);
	const { receipts } = readHistory(before);
	assert(before.metadata.uid === claim.uid && before.metadata.resourceVersion === claim.resourceVersion &&
		!Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey) && receipts.at(-1)?.encoded === claim.claimed &&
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
	updateSlot(slot, binding.target, before, candidateKey(qualificationKeys(before).length - 1), value);
}

export function readRecoveryCandidateEvidence(
	read: Slot["read"], target: Target, operation: string, approval?: { intent?: RecoveryQualificationIntent },
) {
	if (!operationPattern.test(operation)) throw new Error("ACK_4405_CANDIDATE_OPERATION_INVALID");
	const secret = readSlot(read, target);
	const { receipts, count } = readHistory(secret, operation);
	const evidence = receipts.at(-1);
	if (!evidence) return undefined;
	assert(operationId(evidence.binding.operation) === operation &&
		isDeepStrictEqual(evidence.binding.target, target), "ACK_4405_CANDIDATE_BINDING_INVALID");
	const approved = approval?.intent;
	const receiptSha256 = sha256(evidence.encoded);
	const approvedAsPredecessor = evidence.binding.intent && approved?.schemaVersion === 2 &&
		approved.receiptUid === secret.metadata.uid && approved.previousIntentOperation === operation &&
		approved.previousIntentSha256 === receiptSha256;
	// A retained operation can still be queried when a later entry is unreadable.
	const historical = receipts.length < count;
	const originalOnly = historical || Boolean(approvedAsPredecessor);
	if (originalOnly) assert(evidence.value.status === "claimed" || expiredPass(evidence), "ACK_4405_CANDIDATE_INTENT_INVALID");
	if (approval && evidence.binding.intent && !originalOnly)
		assert(isDeepStrictEqual(approved, evidence.binding.intent), "ACK_4405_CANDIDATE_INTENT_INVALID");
	return { ...evidence, secret, originalOnly, historical, receiptSha256 };
}

/** Materialize the selected original bytes into the publisher's private directory. */
export async function readRecoveryCandidate(
	read: Slot["read"], target: Target, operation: string, imageDigest: string, directory: string,
) {
	const evidence = readRecoveryCandidateEvidence(read, target, operation);
	assert(evidence?.value.status === "passed", "ACK_4405_CANDIDATE_UNAVAILABLE");
	const { value, binding, secret, receiptSha256 } = evidence;
	assert(binding.imageDigest === imageDigest && value.validUntil > Date.now(), "ACK_4405_CANDIDATE_BINDING_INVALID");
	const bytes = passedFileBytes(value);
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
