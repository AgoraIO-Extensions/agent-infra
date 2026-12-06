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
export const recoveryAdoptionAttemptKey = "recovery-adoption.json";
const operationPattern = /^[1-9][0-9]*\/[1-9][0-9]*$/u;
const filenames = [
	"template-validation-codex.candidate.json",
	"template-model-validation.receipt.json",
	"runtime-capacity.receipt.json",
] as const;

type Target = ReturnType<typeof templateValidationContextV1Schema.parse>;
type Binding = {
	target: Target;
	imageReference: string;
	imageDigest: string;
	activeImage: string;
	operation: { run: string; attempt: string };
	qualificationScope?: { owner: string; sha256: string };
};
type Secret = Record<string, any>;
type Slot = { read: () => Secret; patch: (patch: unknown) => void; beforePatch?: () => void };
type Job = { outputDirectory: string; configurationRevision: string; modelId: string };

export class RecoveryCandidateError extends Error {}

function validateBinding({ target, imageReference, imageDigest, activeImage, operation, qualificationScope }: Binding) {
	const measuredDigest = codexTrialImageDigest(imageReference);
	assert(target.namespace === recoveryNamespace && target.sourceCommit === recoveryPublication.source &&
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
	assert(secret.kind === "Secret" && secret.type === "Opaque" && secret.immutable !== true &&
		metadata?.namespace === recoveryNamespace && metadata.name === candidateReceiptName &&
		metadata.uid && metadata.resourceVersion && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/bootstrap-id"] === target.installationId &&
		Object.keys(secret.data ?? {}).every(key => key === receiptKey || (key === recoveryAdoptionAttemptKey && typeof secret.data[receiptKey] === "string")), "ACK_4405_CANDIDATE_SLOT_INVALID");
	return secret;
}

function encode(value: unknown) {
	return Buffer.from(JSON.stringify(value)).toString("base64");
}

function updateSlot({ read, patch, beforePatch }: Slot, target: Target, before: Secret, value: string) {
	const { uid, resourceVersion } = before.metadata;
	assert(!Object.hasOwn(before.data ?? {}, recoveryAdoptionAttemptKey), "ACK_4405_CANDIDATE_OPERATION_EXISTS");
	beforePatch?.();
	try {
		patch([
			{ op: "test", path: "/metadata/uid", value: uid },
			{ op: "test", path: "/metadata/resourceVersion", value: resourceVersion },
			...(before.data?.[receiptKey] ? [{ op: "test", path: "/data/receipt.json", value: before.data[receiptKey] }] : []),
			{ op: "add", path: "/data", value: { [receiptKey]: value } },
		]);
	} catch {
		// A lost response cannot establish the result of the CAS.
	}
	try {
		const observed = readSlot(read, target);
		assert(observed.metadata.uid === uid && observed.data?.[receiptKey] === value);
		return observed;
	} catch {
		throw new RecoveryCandidateError("ACK_4405_CANDIDATE_DELIVERY_UNCONFIRMED");
	}
}

export function assertRecoveryCandidateVacant(read: Slot["read"], target: Target, expectedUid?: string) {
	const before = readSlot(read, target);
	assert(expectedUid === undefined || before.metadata.uid === expectedUid, "ACK_4405_CANDIDATE_SLOT_CHANGED");
	if (Object.hasOwn(before.data ?? {}, receiptKey))
		throw new RecoveryCandidateError("ACK_4405_CANDIDATE_OPERATION_EXISTS");
	return before;
}

/** Persist the original operation before supplying the model credential to the probe. */
export function claimRecoveryCandidate({ target, imageReference, imageDigest, activeImage, operation, qualificationScope, expectedUid, ...slot }: Binding & Slot & { expectedUid?: string }) {
	const binding = { target, imageReference, imageDigest, activeImage, operation, qualificationScope };
	validateBinding(binding);
	const before = assertRecoveryCandidateVacant(slot.read, target, expectedUid);
	const claimed = encode({ schemaVersion: 1, status: "claimed", binding });
	const observed = updateSlot(slot, target, before, claimed);
	return { binding, claimed, uid: observed.metadata.uid as string, resourceVersion: observed.metadata.resourceVersion as string };
}

export function assertRecoveryCandidateClaim(read: Slot["read"], claim: ReturnType<typeof claimRecoveryCandidate>) {
	validateBinding(claim.binding);
	const before = readSlot(read, claim.binding.target);
	assert(before.metadata.uid === claim.uid && before.metadata.resourceVersion === claim.resourceVersion &&
		before.data?.[receiptKey] === claim.claimed &&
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

function sha256(bytes: Buffer) {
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
	updateSlot(slot, binding.target, before, value);
}

/** Materialize the original bytes from the named supply into the publisher's private directory. */
export async function readRecoveryCandidate(
	read: Slot["read"], target: Target, operation: string, imageDigest: string, directory: string,
) {
	if (!operationPattern.test(operation)) throw new Error("ACK_4405_CANDIDATE_OPERATION_INVALID");
	const secret = readSlot(read, target);
	const encoded = secret.data?.[receiptKey];
	assert(typeof encoded === "string" && encoded.length <= 512 * 1024, "ACK_4405_CANDIDATE_UNAVAILABLE");
	const value = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
	assert(value?.schemaVersion === 1 && value.status === "passed" && value.architecture === "linux/amd64",
		"ACK_4405_CANDIDATE_UNAVAILABLE");
	const binding: Binding = value.binding;
	validateBinding(binding);
	assert(isDeepStrictEqual(binding.target, target) && binding.imageDigest === imageDigest &&
		operation === `${binding.operation.run}/${binding.operation.attempt}` && value.validUntil > Date.now(),
		"ACK_4405_CANDIDATE_BINDING_INVALID");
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
		expected, binding,
		assertCurrent() {
			const current = readSlot(read, target);
			assert(current.metadata.uid === secret.metadata.uid && current.metadata.resourceVersion === secret.metadata.resourceVersion &&
				current.data?.[receiptKey] === encoded && value.validUntil > Date.now(), "ACK_4405_CANDIDATE_SLOT_CHANGED");
		},
	};
}
