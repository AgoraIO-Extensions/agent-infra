import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { maxPreflightMeasurementBatch, pack, unpack, type ResultSnapshot } from "./preflight-results.ts";

export const preflightResultSecret = "production-preflight-results";
/** The recorded production preflight cutover (engineering Spec 「受保护生产预检的测量提交与恢复」 item 6, ADR-0067). */
export const productionPreflightCutoverBoundary = "production-legacy-retirement-47792421334-1";
const attemptsDataField = "measurement-attempts.v1.gz";
const maxSecretBytes = 1024 * 1024;
const maxUncompressedBytes = 64 * 1024 * 1024;
// Reserve room for the acquired attempt's bounded evidence and cleanup before launching its Pod.
const evidenceBudget = 128 * 1024;
/**
 * Remaining validity a completed measurement needs to be restored. At or below it, the measurement is renewed.
 * The private deploy script validates the restored receipts with minValidityMs 300_000 and adopts them only with
 * more than 60_000 left. Codex is restored first, and up to three later current templates may still be measured
 * before that validation, at most about 300_000 each (245/300/226/240 s in production run 48252643806/1).
 */
export const completedMeasurementReuseMarginMs = 300_000 + 60_000 + 3 * 300_000;

const sha256 = /^[a-f0-9]{64}$/u;
const sha40 = /^[a-f0-9]{40}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const reference = /^[a-zA-Z0-9][-a-zA-Z0-9._:]{0,127}$/u;
const decimal = /^[1-9][0-9]{0,19}$/u;
const compute = /^(?:eci|acs)$/u;

export type MeasurementTuple = {
	schemaVersion: 1;
	clusterUid: string;
	namespaceUid: string;
	installationId: string;
	templateId: string;
	purpose: string;
	appSource: string;
	imageDigest: string;
	driver: string;
	protocol: string;
	transport: string;
	agentCompute: "eci" | "acs";
	sessionCompute: "eci" | "acs";
	resourceHash: string;
	budgetHash: string;
	configurationHash: string;
};

export type PreflightToolSource = { sourceSha: string; treeSha: string; protocolVersion: 1 };
type Origin = {
	run: string;
	attempt: string;
	planSha256: string;
	approvalRef: string | null;
	principalRef: string;
	authorizationRevision: string;
	validationId: string;
	evidenceRef: string;
	tool?: PreflightToolSource;
};

export type PreflightSuccessWitness = {
	podSha256: string;
	capacityLayoutSha256: string;
	runtimeModuleSha256: string;
	configurationRevision: string;
	modelId: string;
	modelOptionId: string;
	reasoningLevel: string;
	runtimeConfigVersion: string;
	submittedAt: number;
	capacity: string;
	ownership: string;
};
export type PreflightRuntimeRecovery = {
	runtimeOperationDigest: string;
	authorizationSha256: string;
	principalId: string;
	agentId: string;
	turnId: string;
	authorizationRecordId: string;
	generation: number;
	success?: PreflightSuccessWitness;
};
export type SubmissionIdentity = { podUid: string; podName?: string; jobUid?: string; validationSessionId: string; operationId: string; requestDigest: string; recovery?: PreflightRuntimeRecovery };
type Acceptance = { hostSessionRef: string; evidenceSha256: string };
type FailedSubmission = { outcome: "failed" | "cancelled"; evidenceRef: string; evidenceSha256: string };
type CompletedSubmission = { outcome: "completed"; evidenceRef: string; evidenceSha256: string; archiveSha256?: string };
type MeasurementEvidence = { candidate: string; model: string; validation: string; capacity: string; ownership: string };
type Submission = {
	ref: string; actual: SubmissionIdentity; accepted?: Acceptance;
	evidence?: MeasurementEvidence; cleanup?: string; failure?: string; terminal?: FailedSubmission | CompletedSubmission;
};
export type PreSubmitFailure = { authorityRef: string; evidenceSha256: string };
type ProbeTerminal = FailedSubmission | Omit<CompletedSubmission, "archiveSha256">;
type ReceiverProbe = { actual: SubmissionIdentity; denialSha256?: string; accepted?: Acceptance; terminal?: ProbeTerminal };
export type PreflightAttempt = { reservationRef: string; origin: Origin; receiverProbe?: ReceiverProbe; submission?: Submission; preSubmitFailure?: PreSubmitFailure };
type Attempt = PreflightAttempt;
type LedgerIdentity = { uid: string; resourceVersion?: string };
export type OriginalReservationSnapshot = Required<LedgerIdentity> & { createdAt: number; recordSha256: string };
export type LegacyMeasurementEvidence = {
	run: string; attempt: string; executorSha: string; id: string; digest: string;
};
type LegacyResolution = {
	boundaryRef: string;
	evidenceSha256: string;
	outcome: "no-prior-attempt" | "unknown" | "original-completed";
	originalCompletion?: { executionId: string; capacitySha256: string; adoptedAt: number };
	original?: Origin;
	history?: LegacyMeasurementEvidence[];
};
type UnknownRange = Pick<MeasurementTuple, "clusterUid" | "namespaceUid" | "installationId"> &
	Partial<Pick<MeasurementTuple, "appSource" | "templateId" | "imageDigest" | "sessionCompute">>;
type RetryHistory = { priorAttempt?: Attempt; priorRetryAttempt?: Attempt };
type ExpiredCompletion = RetryHistory & {
	reservationRef: string; origin: Origin; submissionRef: string; terminal: CompletedSubmission; validUntil: number;
};
type RetirementAttempt = { plan: LegacyMeasurementEvidence; applyRun: string };
type ReceiverRetirement = RetirementAttempt & {
	podUid: string;
	notSent?: true;
	priorNotSent?: Array<RetirementAttempt & { evidenceSha256: string }>;
};
type MeasurementRecord = RetryHistory & { retirement?: ReceiverRetirement; legacy: LegacyResolution; attempt?: Attempt; priorCompletions?: ExpiredCompletion[]; scope?: UnknownRange };
type Ledger = Record<string, MeasurementRecord>;
const measurementRecordSha256 = (record: MeasurementRecord) => createHash("sha256").update(JSON.stringify(record)).digest("hex");
type SecretData = Record<string, string>;
const existingArchiveSha256 = (data: SecretData) => createHash("sha256").update(Buffer.from(data["results.gz"] ?? "", "base64")).digest("hex");
type ArchiveWrite = { snapshot: ResultSnapshot; active?: ResultSnapshot };
type Adoption = { tuple: MeasurementTuple; submissionRef: string };
type KubeCommand = (args: string[]) => Promise<string> | string;
type Lookup =
	| { status: "legacy-unverified" | "available" }
	| { status: "legacy-unknown"; original?: Origin }
	| { status: "legacy-completed"; original: NonNullable<LegacyResolution["originalCompletion"]> }
	| ({ status: "existing" | "prepared"; attempt: Attempt } & RetryHistory);
type SendTransition = { status: "send"; submission: Submission } | { status: "existing" };

const tupleFields = {
	clusterUid: reference, namespaceUid: reference, installationId: reference,
	templateId: reference, purpose: reference, appSource: sha40, imageDigest: digest,
	driver: reference, protocol: reference, transport: reference, agentCompute: compute, sessionCompute: compute,
	resourceHash: sha256, budgetHash: sha256, configurationHash: sha256,
};

/** This key identifies the measured facts, independently of who attempts them. */
export function measurementTupleKey(tuple: MeasurementTuple): string {
	assert(tuple?.schemaVersion === 1 && Object.keys(tuple).length === Object.keys(tupleFields).length + 1,
		"PREFLIGHT_MEASUREMENT_TUPLE_INVALID");
	const fields = Object.entries(tupleFields) as [keyof typeof tupleFields, RegExp][];
	validFields(tuple, tupleFields);
	return createHash("sha256").update(JSON.stringify([tuple.schemaVersion, ...fields.map(([key]) => tuple[key])])).digest("hex");
}

function validFields(value: object, patterns: Record<string, RegExp>) {
	assert(value && Object.entries(patterns).every(([key, pattern]) => {
		const field = (value as Record<string, unknown>)[key];
		return typeof field === "string" && pattern.test(field);
	}), "PREFLIGHT_ATTEMPT_BINDING_INVALID");
}

function validateLegacy(legacy: LegacyResolution) {
	validFields(legacy, { boundaryRef: reference, evidenceSha256: sha256, outcome: /^(?:no-prior-attempt|unknown|original-completed)$/u });
	assert(Object.keys(legacy).length === 3 + Number(legacy.original !== undefined) + Number(legacy.history !== undefined) + Number(legacy.originalCompletion !== undefined), "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
	assert((legacy.outcome === "original-completed") === !!legacy.originalCompletion, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
	if (legacy.originalCompletion) {
		const result = legacy.originalCompletion;
		validFields(result, { executionId: reference, capacitySha256: sha256 });
		assert(Object.keys(result).length === 3 && Number.isSafeInteger(result.adoptedAt) && result.adoptedAt > 0,
			"PREFLIGHT_LEGACY_EVIDENCE_INVALID");
	}
	if (legacy.original !== undefined) {
		assert(legacy.outcome === "unknown", "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
		validateOrigin(legacy.original);
	}
	if (legacy.history !== undefined) {
		assert(Array.isArray(legacy.history) && legacy.history.length > 0 && legacy.history.length <= 100, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
		for (const item of legacy.history) validateLegacyArtifact(item);
	}
}

function validateLegacyArtifact(item: LegacyMeasurementEvidence) {
	validFields(item, { run: decimal, attempt: decimal, executorSha: sha40, id: decimal, digest });
	assert(Object.keys(item).length === 5, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
}

function unknownRangeKey(scope: UnknownRange) {
	validFields(scope, { clusterUid: reference, namespaceUid: reference, installationId: reference });
	if (scope.appSource !== undefined) validFields(scope, { appSource: sha40 });
	if (scope.templateId !== undefined) validFields(scope, { templateId: reference });
	if (scope.imageDigest !== undefined) validFields(scope, { imageDigest: digest });
	if (scope.sessionCompute !== undefined) validFields(scope, { sessionCompute: compute });
	assert(Object.keys(scope).length === 3 + Number(scope.appSource !== undefined) + Number(scope.templateId !== undefined) +
		Number(scope.imageDigest !== undefined) + Number(scope.sessionCompute !== undefined),
		"PREFLIGHT_LEGACY_EVIDENCE_INVALID");
	return createHash("sha256").update(JSON.stringify(['legacy-unknown-range', scope.clusterUid, scope.namespaceUid,
		scope.installationId, scope.appSource ?? null, scope.templateId ?? null,
		...(scope.imageDigest !== undefined || scope.sessionCompute !== undefined ? [scope.imageDigest ?? null, scope.sessionCompute ?? null] : [])])).digest("hex");
}

function receiverRetirementKey(scope: UnknownRange, retirement: ReceiverRetirement) {
	validFields(retirement, { podUid: reference, applyRun: decimal });
	assert(Object.keys(retirement).length === 3 + Number(retirement.notSent !== undefined) + Number(retirement.priorNotSent !== undefined) &&
		(retirement.notSent === undefined || retirement.notSent === true), "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
	validateLegacyArtifact(retirement.plan);
	if (retirement.priorNotSent !== undefined) {
		assert(Array.isArray(retirement.priorNotSent) && retirement.priorNotSent.length > 0, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
		for (const previous of retirement.priorNotSent) {
			validFields(previous, { applyRun: decimal, evidenceSha256: sha256 });
			assert(Object.keys(previous).length === 3, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
			validateLegacyArtifact(previous.plan);
		}
	}
	return createHash("sha256").update(JSON.stringify(["legacy-receiver-retirement", unknownRangeKey(scope), retirement.podUid])).digest("hex");
}

function hasUnknownRange(records: Ledger, tuple: MeasurementTuple) {
	return Object.values(records).some(({ scope }) => scope && Object.entries(scope).every(([field, value]) =>
		tuple[field as keyof UnknownRange] === value));
}

function validateOrigin(origin: Origin) {
	validFields(origin, {
		run: decimal, attempt: decimal, planSha256: sha256, principalRef: reference,
		authorizationRevision: reference, validationId: reference, evidenceRef: reference,
	});
	assert(Object.keys(origin).length === 8 + Number(origin.tool !== undefined) && (origin.approvalRef === null ||
		typeof origin.approvalRef === "string" && reference.test(origin.approvalRef)), "PREFLIGHT_ATTEMPT_ORIGIN_INVALID");
	if (origin.tool !== undefined) {
		validFields(origin.tool, { sourceSha: sha40, treeSha: sha40 });
		assert(Object.keys(origin.tool).length === 3 && origin.tool.protocolVersion === 1, "PREFLIGHT_ATTEMPT_ORIGIN_INVALID");
	}
}

function validateSuccessWitness(value: PreflightSuccessWitness) {
	const boundedText = /^[^\u0000-\u001f\u007f]{1,256}$/u;
	validFields(value, { podSha256: sha256, capacityLayoutSha256: sha256, runtimeModuleSha256: sha256, configurationRevision: boundedText,
		modelId: boundedText, modelOptionId: boundedText, reasoningLevel: boundedText, runtimeConfigVersion: boundedText });
	assert(Object.keys(value).length === 11 && Number.isSafeInteger(value.submittedAt) && value.submittedAt > 0,
		"PREFLIGHT_ATTEMPT_SUBMISSION_INVALID");
	for (const bytes of [value.capacity, value.ownership]) {
		checkedEvidence(bytes);
		assert(bytes.length <= 32 * 1024, "PREFLIGHT_ATTEMPT_EVIDENCE_TOO_LARGE");
	}
}

function validateSubmission(actual: SubmissionIdentity) {
	validFields(actual, { podUid: reference, validationSessionId: reference, operationId: reference, requestDigest: sha256 });
	assert(Object.keys(actual).length === 4 + Number(actual.jobUid !== undefined) + Number(actual.podName !== undefined) + Number(actual.recovery !== undefined),
		"PREFLIGHT_ATTEMPT_SUBMISSION_INVALID");
	if (actual.jobUid !== undefined) validFields(actual, { jobUid: reference });
	if (actual.podName !== undefined) validFields(actual, { podName: reference });
	if (actual.recovery !== undefined) {
		validFields(actual.recovery, {
			runtimeOperationDigest: /^[A-Za-z0-9_-]{43}$/u, authorizationSha256: sha256, principalId: reference, agentId: reference, turnId: reference, authorizationRecordId: reference,
		});
		assert(actual.podName && actual.recovery.generation === 1 && Object.keys(actual.recovery).length === 7 + Number(actual.recovery.success !== undefined),
			"PREFLIGHT_ATTEMPT_SUBMISSION_INVALID");
		if (actual.recovery.success !== undefined) validateSuccessWitness(actual.recovery.success);
	}
}

function checkedEvidence(value: string) {
	assert(typeof value === "string" && value.length > 0 && value.length < maxSecretBytes &&
		Buffer.from(value, "base64").toString("base64") === value, "PREFLIGHT_ATTEMPT_EVIDENCE_INVALID");
}

function validateEvidence(evidence: MeasurementEvidence) {
	assert(evidence && Object.keys(evidence).length === 5, "PREFLIGHT_ATTEMPT_EVIDENCE_INVALID");
	for (const field of ["candidate", "model", "validation", "capacity", "ownership"] as const) checkedEvidence(evidence[field]);
	assert(Object.values(evidence).reduce((total, value) => total + value.length, 0) < evidenceBudget - 8192,
		"PREFLIGHT_ATTEMPT_EVIDENCE_TOO_LARGE");
}

export function preflightResultByteLimit(data: SecretData) {
	return maxSecretBytes - Object.entries(data).reduce((total, [name, value]) =>
		total + (name === "results.gz" ? 0 : Buffer.from(value, "base64").length), 0) - outstandingEvidenceBytes(decode(data[attemptsDataField]));
}

function outstandingEvidenceBytes(records: Ledger) {
	return Object.values(records).filter(({ attempt }) => attempt && !attempt.preSubmitFailure && !attempt.submission?.terminal &&
		!attempt.submission?.cleanup).reduce((total, { attempt }) => total + (attempt?.submission?.evidence ? 8192 : evidenceBudget), 0);
}

function validateAcceptance(value: Acceptance) {
	validFields(value, { hostSessionRef: reference, evidenceSha256: sha256 });
	assert(Object.keys(value).length === 2, "PREFLIGHT_ATTEMPT_ACCEPTANCE_INVALID");
}

function validateTerminalFailure(value: FailedSubmission) {
	validFields(value, { outcome: /^(?:failed|cancelled)$/u, evidenceRef: reference, evidenceSha256: sha256 });
	assert(Object.keys(value).length === 3, "PREFLIGHT_ATTEMPT_TERMINAL_INVALID");
}

function validateProbeTerminal(value: ProbeTerminal) {
	validFields(value, { outcome: /^(?:completed|failed|cancelled)$/u, evidenceRef: reference, evidenceSha256: sha256 });
	assert(Object.keys(value).length === 3, "PREFLIGHT_ATTEMPT_TERMINAL_INVALID");
}

function validateCompletion(value: CompletedSubmission) {
	validFields(value, { outcome: /^completed$/u, evidenceRef: reference, evidenceSha256: sha256 });
	if (value.archiveSha256 !== undefined) validFields(value, { archiveSha256: sha256 });
	assert(Object.keys(value).length === 3 + Number(value.archiveSha256 !== undefined), "PREFLIGHT_ATTEMPT_TERMINAL_INVALID");
}

function archiveHash(snapshot: ResultSnapshot) {
	const files = Object.entries(snapshot.files).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1);
	return createHash("sha256").update(JSON.stringify([snapshot.source, snapshot.capacity, snapshot.codexOnly === true, files])).digest("hex");
}

function hasArchive(data: SecretData, snapshot: ResultSnapshot) {
	return unpack(data["results.gz"]).some(original => isDeepStrictEqual(original, snapshot));
}

function validatePreSubmitFailure(value: PreSubmitFailure) {
	validFields(value, { authorityRef: reference, evidenceSha256: sha256 });
	assert(Object.keys(value).length === 2, "PREFLIGHT_ATTEMPT_PRE_SUBMIT_EVIDENCE_INVALID");
}

function validateAttempt(attempt: Attempt) {
	validFields(attempt, { reservationRef: reference });
	const { receiverProbe, submission, preSubmitFailure } = attempt;
	assert(!(submission && preSubmitFailure) && Object.keys(attempt).length === 2 + Number(!!submission || !!preSubmitFailure) + Number(!!receiverProbe),
		"PREFLIGHT_ATTEMPT_STORE_INVALID");
	validateOrigin(attempt.origin);
	if (receiverProbe) {
		validateSubmission(receiverProbe.actual);
		const { accepted, terminal, denialSha256 } = receiverProbe;
		assert(receiverProbe.actual.podName && receiverProbe.actual.recovery && (!terminal || accepted) && !(denialSha256 && accepted) &&
			Object.keys(receiverProbe).length === 1 + Number(denialSha256 !== undefined) + Number(!!accepted) + Number(!!terminal) &&
			(denialSha256 === undefined || sha256.test(denialSha256)) &&
			(!(submission || preSubmitFailure) || denialSha256), "PREFLIGHT_ATTEMPT_STORE_INVALID");
		if (accepted) validateAcceptance(accepted);
		if (terminal) validateProbeTerminal(terminal);
	}
	if (preSubmitFailure) validatePreSubmitFailure(preSubmitFailure);
	if (submission) {
		validFields(submission, { ref: reference });
		const { accepted, terminal, evidence, cleanup, failure } = submission;
		assert((accepted || (!terminal && !evidence && !failure)) && !(evidence && failure) && (!cleanup || evidence) &&
			Object.keys(submission).length === 2 + Number(!!accepted) + Number(!!terminal) + Number(!!evidence) + Number(!!failure) + Number(!!cleanup),
			"PREFLIGHT_ATTEMPT_STORE_INVALID");
		validateSubmission(submission.actual);
		if (accepted) validateAcceptance(accepted);
		if (evidence) validateEvidence(evidence);
		if (cleanup) checkedEvidence(cleanup);
		if (failure) checkedEvidence(failure);
		if (terminal?.outcome === "completed") {
			validateCompletion(terminal);
			assert(terminal.archiveSha256, "PREFLIGHT_ATTEMPT_TERMINAL_INVALID");
		}
		else if (terminal) validateTerminalFailure(terminal);
	}
}

function retryHistory({ priorAttempt, priorRetryAttempt }: RetryHistory): RetryHistory {
	return { ...(priorAttempt && { priorAttempt }), ...(priorRetryAttempt && { priorRetryAttempt }) };
}

/**
 * The ADR-0066 cause of a recorded terminal failure, or undefined when the model dependency is not the cause.
 * The runner names its public code and the ledger grants the retry from this one rule.
 */
export function modelDependencyCause(reported: {
	modelFailureCode?: unknown; modelUnknown?: unknown; overWindow?: unknown; runtimeErrorCode?: unknown;
}) {
	if (reported.modelFailureCode === "dependency_unavailable" || reported.modelUnknown === true) return "dependency-unavailable" as const;
	if (reported.overWindow === true && reported.modelFailureCode === undefined &&
		(reported.runtimeErrorCode === undefined || reported.runtimeErrorCode === "RUNTIME_DEPENDENCY_UNAVAILABLE")) return "over-window" as const;
}

/** An accepted attempt whose persisted failed or cancelled terminal has a model dependency cause (ADR-0066). */
export function modelDependencyFailure(attempt: Attempt | undefined) {
	const submission = attempt?.submission;
	const outcome = submission?.terminal?.outcome;
	if (!submission?.accepted || submission.evidence || (outcome !== "failed" && outcome !== "cancelled") || !submission.failure) return false;
	let reported: Record<string, unknown> | null;
	try {
		reported = JSON.parse(Buffer.from(submission.failure, "base64").toString("utf8"));
	} catch {
		return false;
	}
	if (!reported || typeof reported !== "object" || reported.executionId !== submission.actual.operationId ||
		reported.podUid !== submission.actual.podUid || reported.hostSessionRef !== submission.accepted.hostSessionRef) return false;
	return modelDependencyCause(reported) !== undefined;
}

const dependencyRetries = ({ priorAttempt, priorRetryAttempt }: RetryHistory) =>
	[priorAttempt, priorRetryAttempt].filter(prior => prior && !prior.preSubmitFailure).length;

/** The current attempt of a record may be retried once in the same tuple after a model dependency failure. */
export function modelDependencyRetryAvailable(record: { attempt?: Attempt } & RetryHistory) {
	return modelDependencyFailure(record.attempt) && !record.priorRetryAttempt && dependencyRetries(record) === 0;
}

function validateRetryHistory(history: RetryHistory, current?: Pick<Attempt, "reservationRef" | "origin">) {
	const { priorAttempt, priorRetryAttempt } = history;
	assert(!priorRetryAttempt || priorAttempt, "PREFLIGHT_ATTEMPT_STORE_INVALID");
	const reservations = new Set(current ? [current.reservationRef] : []);
	const validationIds = new Set(current ? [current.origin.validationId] : []);
	for (const prior of [priorAttempt, priorRetryAttempt]) {
		if (prior === undefined) continue;
		validateAttempt(prior);
		assert(current && (prior.preSubmitFailure || modelDependencyFailure(prior)) && !reservations.has(prior.reservationRef) &&
			!validationIds.has(prior.origin.validationId), "PREFLIGHT_ATTEMPT_STORE_INVALID");
		reservations.add(prior.reservationRef);
		validationIds.add(prior.origin.validationId);
	}
	assert(dependencyRetries(history) <= 1, "PREFLIGHT_ATTEMPT_STORE_INVALID");
}

function decode(value: string | undefined): Ledger {
	if (value === undefined) return {};
	const parsed = JSON.parse(gunzipSync(Buffer.from(value, "base64"), { maxOutputLength: maxUncompressedBytes }).toString("utf8"));
	assert(parsed?.schemaVersion === 1 && parsed.records && typeof parsed.records === "object" && !Array.isArray(parsed.records),
		"PREFLIGHT_ATTEMPT_STORE_INVALID");
	for (const [key, record] of Object.entries(parsed.records as Ledger)) {
		assert(sha256.test(key) && record && Object.keys(record).length === 1 + Number(record.attempt !== undefined) +
			Number(record.scope !== undefined) + Number(record.retirement !== undefined) + Number(record.priorAttempt !== undefined) +
			Number(record.priorRetryAttempt !== undefined) + Number(record.priorCompletions !== undefined),
			"PREFLIGHT_ATTEMPT_STORE_INVALID");
		validateLegacy(record.legacy);
		if (record.scope !== undefined) {
			assert(record.attempt === undefined && record.legacy.outcome === "unknown" && !record.legacy.original && key === (record.retirement
					? receiverRetirementKey(record.scope, record.retirement) : unknownRangeKey(record.scope)),
				"PREFLIGHT_ATTEMPT_STORE_INVALID");
		}
		assert(!record.retirement || record.scope, "PREFLIGHT_ATTEMPT_STORE_INVALID");
		if (record.attempt !== undefined) {
			assert(record.legacy.outcome === "no-prior-attempt", "PREFLIGHT_ATTEMPT_STORE_INVALID");
			validateAttempt(record.attempt);
		}
		validateRetryHistory(record, record.attempt);
		if (record.priorCompletions !== undefined) {
			assert(Array.isArray(record.priorCompletions) && record.priorCompletions.length && record.attempt, "PREFLIGHT_ATTEMPT_STORE_INVALID");
			for (const completion of record.priorCompletions) {
				validFields(completion, { reservationRef: reference, submissionRef: reference });
				assert(Object.keys(completion).length === 5 + Number(completion.priorAttempt !== undefined) +
					Number(completion.priorRetryAttempt !== undefined) && Number.isSafeInteger(completion.validUntil),
					"PREFLIGHT_ATTEMPT_STORE_INVALID");
				validateOrigin(completion.origin);
				validateCompletion(completion.terminal);
				validateRetryHistory(completion, completion);
			}
		}
	}
	return parsed.records as Ledger;
}

function lookup(records: Ledger, key: string, tuple: MeasurementTuple): Lookup {
	const record = records[key];
	if (record?.attempt) return { status: "existing", attempt: record.attempt, ...retryHistory(record) };
	if (record?.legacy.outcome === "original-completed" && record.legacy.originalCompletion)
		return { status: "legacy-completed", original: record.legacy.originalCompletion };
	if (record?.legacy.outcome === "unknown")
		return { status: "legacy-unknown", ...(record.legacy.original && { original: record.legacy.original }) };
	if (hasUnknownRange(records, tuple)) return { status: "legacy-unknown" };
	if (!record) return { status: "legacy-unverified" };
	return { status: "available" };
}

/** The caller supplies only verified cutover/reconciliation facts and the existing protected kubectl. */
export function createPreflightAttemptStore(kubectl: KubeCommand) {
	// Reading a durable reservation never hands a restarted executor that sender's authority.
	const preparedHere = new Set<string>();
	async function load() {
		const { metadata, data = {} } = JSON.parse(await kubectl(["get", "secret", preflightResultSecret, "-o", "json"]));
		assert(metadata?.name === preflightResultSecret && typeof metadata.uid === "string" && metadata.uid &&
			typeof metadata.resourceVersion === "string" && metadata.resourceVersion && data && typeof data === "object" && !Array.isArray(data) &&
			Object.values(data).every(value => typeof value === "string"), "PREFLIGHT_ATTEMPT_STORE_INVALID");
		return { metadata, data: data as SecretData, records: decode(data[attemptsDataField]) };
	}

	async function mutateRecords<T>(update: (records: Ledger, data: SecretData) => {
		result: T; next?: Ledger; archive?: ArchiveWrite;
	}, expected?: LedgerIdentity): Promise<T> {
		let observed = await load();
		const uid = observed.metadata.uid;
		assert(!expected || uid === expected.uid, "PREFLIGHT_ATTEMPT_STORE_MOVED");
		const expectedResourceVersion = expected?.resourceVersion;
		assert(!expectedResourceVersion || observed.metadata.resourceVersion === expectedResourceVersion,
			"PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
		for (let remaining = 3; remaining > 0; remaining--) {
			const { result, next, archive } = update(observed.records, observed.data);
			if (!next && !archive) return result;
			const records = { ...observed.records, ...next };
			const body = Buffer.from(JSON.stringify({ schemaVersion: 1, records }));
			assert(body.length <= maxUncompressedBytes, "PREFLIGHT_ATTEMPT_STORE_FULL");
			const data: SecretData = { ...observed.data, [attemptsDataField]: gzipSync(body).toString("base64") };
			const room = preflightResultByteLimit(data);
			if (archive) data["results.gz"] = pack(archive.snapshot, unpack(data["results.gz"]), archive.active, room);
			assert(Buffer.from(data["results.gz"] ?? "", "base64").length <= room,
				"PREFLIGHT_ATTEMPT_STORE_FULL");
			const patch = [
				{ op: "test", path: "/metadata/uid", value: uid },
				{ op: "test", path: "/metadata/resourceVersion", value: observed.metadata.resourceVersion },
				{ op: "add", path: "/data", value: data },
			];
			try {
				// kubectl reopens the path and Node child stdin on Linux is a socket.
				const directory = await mkdtemp(join(tmpdir(), "preflight-attempt-patch-"));
				try {
					const file = join(directory, "patch.json");
					await writeFile(file, JSON.stringify(patch), { mode: 0o600, flag: "wx" });
					await kubectl(["patch", "secret", preflightResultSecret, "--type=json", "--patch-file", file, "-o", "name"]);
				} finally {
					await rm(directory, { recursive: true, force: true });
				}
			} catch {
				// A failed response can follow a successful write. Read the original record before deciding.
			}
			observed = await load();
			assert(observed.metadata.uid === uid, "PREFLIGHT_ATTEMPT_STORE_MOVED");
			if (Object.entries(next ?? {}).every(([key, value]) => isDeepStrictEqual(observed.records[key], value)) &&
				(!archive || hasArchive(observed.data, archive.snapshot))) return result;
			if (expectedResourceVersion) break;
		}
		throw new Error("PREFLIGHT_ATTEMPT_WRITE_UNCONFIRMED");
	}

	function mutate<T>(key: string, update: (record: MeasurementRecord | undefined, records: Ledger, data: SecretData) => {
		result: T; next?: MeasurementRecord;
	}, cursor?: LedgerIdentity): Promise<T> {
		return mutateRecords((records, data) => {
			const { result, next } = update(records[key], records, data);
			return { result, ...(next && { next: { [key]: next } }) };
		}, cursor);
	}

	async function updateSubmission(
		tuple: MeasurementTuple, ref: string,
		update: (original: Submission) => Submission,
	) {
		await mutate(measurementTupleKey(tuple), record => {
			const original = record?.attempt?.submission;
			assert(original?.ref === ref && record?.attempt, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
			const submission = update(original);
			if (isDeepStrictEqual(submission, original)) return { result: undefined };
			return { result: undefined, next: { ...record, attempt: { ...record.attempt, submission } } };
		});
	}

	return {
		async read(tuple: MeasurementTuple) {
			return lookup((await load()).records, measurementTupleKey(tuple), tuple);
		},
		async readBatch(tuples: MeasurementTuple[]) {
			const { metadata, records } = await load();
			return tuples.map(tuple => ({ tuple, record: lookup(records, measurementTupleKey(tuple), tuple), ledgerUid: metadata.uid as string }));
		},
		async readOriginalReservation(tuple: MeasurementTuple, attempt: PreflightAttempt, ledgerUid: string): Promise<OriginalReservationSnapshot | undefined> {
			const { metadata, records } = await load();
			const record = records[measurementTupleKey(tuple)];
			const createdAt = Date.parse(metadata.creationTimestamp);
			if (Number.isFinite(createdAt) && metadata.uid === ledgerUid && !attempt.receiverProbe && !attempt.submission &&
				!attempt.preSubmitFailure && isDeepStrictEqual(record?.attempt, attempt) && !hasUnknownRange(records, tuple))
				return { uid: metadata.uid, resourceVersion: metadata.resourceVersion, createdAt, recordSha256: measurementRecordSha256(record!) };
		},
		async unresolvedRunRefs() {
			const { data, records } = await load();
			assert(data[attemptsDataField] !== undefined, "PREFLIGHT_ATTEMPT_STORE_INVALID");
			return Object.values(records).flatMap<Pick<Origin, "run" | "attempt">>(({ attempt, legacy }) => {
				if (legacy.outcome === "unknown")
					return [...(legacy.original ? [legacy.original] : []), ...(legacy.history ?? [])];
				if (!attempt) return [];
				const terminal = attempt.submission?.terminal ?? attempt.receiverProbe?.terminal;
				if (attempt.preSubmitFailure || attempt.submission?.cleanup ||
					terminal?.outcome === "failed" || terminal?.outcome === "cancelled") return [];
				return [attempt.origin];
			});
		},
		async legacyRetirementEvidence(podUids: string[]) {
			const { metadata, data, records } = await load();
			return {
				uid: metadata.uid as string,
				archiveSha256: existingArchiveSha256(data),
				archives: unpack(data["results.gz"]),
				priorClaims: Object.values(records).filter(record => record.retirement && podUids.includes(record.retirement.podUid))
					.map(record => record.retirement!),
			};
		},
		async reserveLegacyReceiverRetirement(scope: UnknownRange, retirement: RetirementAttempt & { podUid: string },
			evidence: Pick<LegacyResolution, "boundaryRef" | "evidenceSha256" | "history">,
			expected: { uid: string; archiveSha256: string }) {
			const key = receiverRetirementKey(scope, retirement);
			const legacy = { ...evidence, outcome: "unknown" } as const;
			validateLegacy(legacy);
			assert(Object.keys(retirement).length === 3, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
			const reservation = await mutateRecords((records, data) => {
				assert(existingArchiveSha256(data) === expected.archiveSha256,
					"PREFLIGHT_LEGACY_EVIDENCE_MOVED");
				assert(!Object.entries(records).some(([recordKey, record]) => recordKey !== key && record.retirement?.podUid === retirement.podUid),
					"PREFLIGHT_LEGACY_RETIREMENT_ALREADY_RESERVED");
				const previous = records[key];
				const claim = previous?.retirement;
				assert(!previous || claim?.notSent === true, "PREFLIGHT_LEGACY_RETIREMENT_ALREADY_RESERVED");
				const priorNotSent = claim && previous ? [...claim.priorNotSent ?? [], {
					plan: claim.plan, applyRun: claim.applyRun, evidenceSha256: previous.legacy.evidenceSha256,
				}] : undefined;
				assert(!priorNotSent?.some(attempt => attempt.applyRun === retirement.applyRun ||
					attempt.plan.run === retirement.plan.run || attempt.plan.id === retirement.plan.id),
					"PREFLIGHT_LEGACY_RETIREMENT_REQUIRES_NEW_PLAN");
				assert(!previous || (previous.legacy.boundaryRef === legacy.boundaryRef &&
					isDeepStrictEqual(previous.legacy.history, legacy.history)), "PREFLIGHT_LEGACY_EVIDENCE_MOVED");
				const result = { ...retirement, ...(priorNotSent && { priorNotSent }) };
				return { result, next: { [key]: { legacy, scope, retirement: result } } };
			}, { uid: expected.uid });
			// Only the invocation that reserved this attempt can certify it stopped before DELETE.
			return async () => mutateRecords(records => {
				const record = records[key];
				assert(record && isDeepStrictEqual(record.retirement, reservation), "PREFLIGHT_LEGACY_EVIDENCE_MOVED");
				return { result: undefined, next: { [key]: { ...record, retirement: { ...reservation, notSent: true } } } };
			}, { uid: expected.uid });
		},
		/**
		 * After the recorded cutover boundary, a tuple without any record and outside every unknown range has no legacy
		 * attempt (ADR-0067). Plan only reads; Apply records `no-prior-attempt` in the CAS that rechecked all three facts.
		 */
		async admitUnrecordedAfterCutover(tuples: MeasurementTuple[], record: boolean) {
			const boundaryRef = productionPreflightCutoverBoundary;
			const keys = tuples.map(measurementTupleKey);
			await mutateRecords(records => {
				assert(Object.values(records).some(({ legacy }) => legacy.boundaryRef === boundaryRef), "PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED");
				const next: Ledger = {};
				for (const [index, tuple] of tuples.entries()) {
					const key = keys[index]!;
					if (records[key] || hasUnknownRange(records, tuple)) continue;
					const evidenceSha256 = createHash("sha256")
						.update(JSON.stringify(["no-prior-attempt-after-cutover", boundaryRef, key])).digest("hex");
					next[key] = { legacy: { boundaryRef, evidenceSha256, outcome: "no-prior-attempt" } };
				}
				return { result: undefined, ...(record && Object.keys(next).length > 0 && { next }) };
			});
		},
		async recordLegacyResolution(tuple: MeasurementTuple, legacy: LegacyResolution) {
			validateLegacy(legacy);
			const saved = structuredClone(legacy);
			await mutate(measurementTupleKey(tuple), record => {
				if (!record) return { result: undefined, next: { legacy: saved } };
				assert(isDeepStrictEqual(record.legacy, saved), "PREFLIGHT_LEGACY_EVIDENCE_MOVED");
				return { result: undefined };
			});
		},
		async recordLegacyUnknownRange(scope: UnknownRange, evidence: Pick<LegacyResolution, "boundaryRef" | "evidenceSha256">) {
			const key = unknownRangeKey(scope);
			const legacy = { ...evidence, outcome: "unknown" } as const;
			validateLegacy(legacy);
			assert(Object.keys(evidence).length === 2, "PREFLIGHT_LEGACY_EVIDENCE_INVALID");
			const next = { legacy, scope: { ...scope } };
			await mutate(key, record => {
				if (!record) return { result: undefined, next };
				assert(isDeepStrictEqual(record, next), "PREFLIGHT_LEGACY_EVIDENCE_MOVED");
				return { result: undefined };
			});
		},
		async prepare(tuple: MeasurementTuple, origin: Origin): Promise<Lookup> {
			validateOrigin(origin);
			const key = measurementTupleKey(tuple);
			const attempt = { origin: { ...origin }, reservationRef: randomUUID() };
			const prepared = await mutate<Lookup>(key, (record, records) => {
				const result = lookup(records, key, tuple);
				if (!record) return { result };
				if (result.status === "available") return { result: { status: "prepared", attempt }, next: { ...record, attempt } };
				const original = record.attempt;
				// A pre-submit failure, or one model dependency failure (ADR-0066), may be retried in the same tuple.
				const retryable = original?.preSubmitFailure || modelDependencyRetryAvailable(record);
				if (original && retryable && !record.priorRetryAttempt && !hasUnknownRange(records, tuple) &&
					original.origin.principalRef === origin.principalRef && original.origin.authorizationRevision === origin.authorizationRevision) {
					assert(original.origin.validationId !== origin.validationId && record.priorAttempt?.origin.validationId !== origin.validationId,
						"PREFLIGHT_ATTEMPT_ORIGIN_REUSED");
					const history = record.priorAttempt ? { priorAttempt: record.priorAttempt, priorRetryAttempt: original } : { priorAttempt: original };
					return { result: { status: "prepared", attempt, ...history }, next: { ...record, attempt, ...history } };
				}
				return { result };
			});
			if (prepared.status === "prepared") preparedHere.add(attempt.reservationRef);
			return prepared;
		},
		async renewCompleted(tuple: MeasurementTuple, origin: Origin, previousSubmissionRef: string): Promise<Lookup> {
			validateOrigin(origin);
			const key = measurementTupleKey(tuple);
			const attempt = { origin: { ...origin }, reservationRef: randomUUID() };
			const prepared = await mutate<Lookup>(key, (record, records) => {
				const original = record?.attempt;
				const submission = original?.submission;
				if (submission?.ref !== previousSubmissionRef || hasUnknownRange(records, tuple))
					return { result: lookup(records, key, tuple) };
				const previousTerminal = submission.terminal;
				const verifiedCompletion = previousTerminal?.outcome === "completed" ? previousTerminal : undefined;
				assert(record && original && submission.accepted && (!previousTerminal || verifiedCompletion) &&
					submission.cleanup && submission.evidence && original.origin.authorizationRevision === origin.authorizationRevision &&
					original.origin.validationId !== origin.validationId,
					"PREFLIGHT_ATTEMPT_RENEWAL_UNCONFIRMED");
				const candidate = JSON.parse(Buffer.from(submission.evidence.candidate, "base64").toString("utf8"));
				const validUntil = candidate.validUntil;
				// The complement of restoreMeasurement(): a measurement that can still be restored is never renewed.
				assert(candidate.executionId === submission.actual.operationId && Number.isSafeInteger(validUntil) &&
					validUntil <= Date.now() + completedMeasurementReuseMarginMs, "PREFLIGHT_ATTEMPT_RENEWAL_UNCONFIRMED");
				const { priorAttempt, priorRetryAttempt, ...retained } = record;
				// A crash before batch adoption can leave fully verified but unarchived capacity.
				// Preserve that exact measurement without inventing an adoption archive.
				const evidenceSha256 = createHash("sha256").update(Buffer.from(submission.evidence.capacity, "base64")).digest("hex");
				const completion: ExpiredCompletion = {
					reservationRef: original.reservationRef, origin: original.origin, submissionRef: submission.ref,
					terminal: verifiedCompletion ?? { outcome: "completed", evidenceRef: `capacity-${evidenceSha256}`, evidenceSha256 },
					validUntil, ...retryHistory({ priorAttempt, priorRetryAttempt }),
				};
				return { result: { status: "prepared", attempt }, next: { ...retained, attempt, priorCompletions: [...(record.priorCompletions ?? []), completion] } };
			});
			if (prepared.status === "prepared") preparedHere.add(attempt.reservationRef);
			return prepared;
		},
		async registerReceiverProbe(tuple: MeasurementTuple, reservationRef: string, actual: SubmissionIdentity) {
			validateSubmission(actual);
			assert(actual.podName && actual.recovery && preparedHere.has(reservationRef), "PREFLIGHT_ATTEMPT_PROBE_UNCONFIRMED");
			await mutate(measurementTupleKey(tuple), (record, records) => {
				assert(record?.attempt?.reservationRef === reservationRef && !record.attempt.receiverProbe &&
					!record.attempt.submission && !record.attempt.preSubmitFailure && !hasUnknownRange(records, tuple),
					"PREFLIGHT_ATTEMPT_PROBE_UNCONFIRMED");
				return { result: undefined, next: { ...record, attempt: { ...record.attempt, receiverProbe: { actual } } } };
			});
		},
		async recordReceiverDenial(tuple: MeasurementTuple, reservationRef: string, operationId: string, denialSha256: string) {
			assert(sha256.test(denialSha256) && preparedHere.has(reservationRef), "PREFLIGHT_ATTEMPT_PROBE_UNCONFIRMED");
			await mutate(measurementTupleKey(tuple), record => {
				const probe = record?.attempt?.receiverProbe;
				assert(record?.attempt?.reservationRef === reservationRef && probe?.actual.operationId === operationId &&
					!record.attempt.submission && !record.attempt.preSubmitFailure && !probe.accepted &&
					(!probe.denialSha256 || probe.denialSha256 === denialSha256),
					"PREFLIGHT_ATTEMPT_PROBE_UNCONFIRMED");
				return { result: undefined, next: { ...record, attempt: { ...record.attempt, receiverProbe: { ...probe, denialSha256 } } } };
			});
		},
		async recordOriginalProbeObservation(tuple: MeasurementTuple, reservationRef: string, actual: SubmissionIdentity,
			accepted: Acceptance, terminal?: ProbeTerminal) {
			validateAcceptance(accepted);
			if (terminal) validateProbeTerminal(terminal);
			await mutate(measurementTupleKey(tuple), record => {
				const probe = record?.attempt?.receiverProbe;
				assert(record?.attempt?.reservationRef === reservationRef && probe && isDeepStrictEqual(probe.actual, actual) &&
					!record.attempt.submission && !record.attempt.preSubmitFailure && !probe.denialSha256 &&
					(!probe.accepted || isDeepStrictEqual(probe.accepted, accepted)) &&
					(!probe.terminal || !terminal || isDeepStrictEqual(probe.terminal, terminal)), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
				const updated = { ...probe, accepted, ...(terminal && { terminal }) };
				if (isDeepStrictEqual(probe, updated)) return { result: undefined };
				return { result: undefined, next: { ...record, attempt: { ...record.attempt, receiverProbe: updated } } };
			});
		},
		async registerSubmission(tuple: MeasurementTuple, reservationRef: string, actual: SubmissionIdentity, probeOperationId?: string): Promise<SendTransition> {
			validateSubmission(actual);
			const key = measurementTupleKey(tuple);
			if (!preparedHere.delete(reservationRef)) return { status: "existing" };
			const submission = { ref: randomUUID(), actual: { ...actual } };
			return mutate<SendTransition>(key, (record, records) => {
				assert(record?.attempt?.reservationRef === reservationRef, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
				if (record.attempt.submission || record.attempt.preSubmitFailure || hasUnknownRange(records, tuple)) return { result: { status: "existing" } };
				const probe = record.attempt.receiverProbe;
			if (probe?.accepted) return { result: { status: "existing" } };
				assert(probe ? probe.denialSha256 && probe.actual.operationId === probeOperationId &&
					probe.actual.podUid === actual.podUid && probe.actual.podName === actual.podName &&
					probe.actual.validationSessionId === actual.validationSessionId &&
					probe.actual.recovery?.authorizationSha256 === actual.recovery?.authorizationSha256 : probeOperationId === undefined,
					"PREFLIGHT_ATTEMPT_PROBE_UNCONFIRMED");
				return { result: { status: "send", submission }, next: { ...record, attempt: { ...record.attempt, submission } } };
			});
		},
		async recordAcceptance(tuple: MeasurementTuple, ref: string, accepted: Acceptance) {
			validateAcceptance(accepted);
			await updateSubmission(tuple, ref, original => {
				assert(!original.accepted || isDeepStrictEqual(original.accepted, accepted), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
				return { ...original, accepted: { ...accepted } };
			});
		},
		async recordEvidence(tuple: MeasurementTuple, ref: string, evidence: MeasurementEvidence) {
			validateEvidence(evidence);
			await updateSubmission(tuple, ref, original => {
				assert(original.accepted && !original.failure, "PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED");
				assert(!original.evidence || isDeepStrictEqual(original.evidence, evidence), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
				return { ...original, evidence: { ...evidence } };
			});
		},
		async recordCleanupEvidence(tuple: MeasurementTuple, ref: string, cleanup: string) {
			checkedEvidence(cleanup);
			assert(cleanup.length <= 8192, "PREFLIGHT_ATTEMPT_EVIDENCE_TOO_LARGE");
			await updateSubmission(tuple, ref, original => {
				assert(original.evidence && (!original.cleanup || original.cleanup === cleanup), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
				return { ...original, cleanup };
			});
		},
		async recordFailureEvidence(tuple: MeasurementTuple, ref: string, failure: string, outcome: FailedSubmission["outcome"] = "failed") {
			checkedEvidence(failure);
			assert(failure.length < evidenceBudget, "PREFLIGHT_ATTEMPT_EVIDENCE_TOO_LARGE");
			const terminal = { outcome, evidenceRef: "terminal-failure", evidenceSha256:
				createHash("sha256").update(Buffer.from(failure, "base64")).digest("hex") };
			validateTerminalFailure(terminal);
			await updateSubmission(tuple, ref, original => {
				assert(original.accepted && !original.evidence, "PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED");
				assert((!original.failure || original.failure === failure) && (!original.terminal || isDeepStrictEqual(original.terminal, terminal)),
					"PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
				return { ...original, terminal, failure };
			});
		},
		async completeMeasurements(bindings: Adoption[], snapshot: ResultSnapshot, active?: ResultSnapshot) {
			assert(bindings.length > 0 && bindings.length <= maxPreflightMeasurementBatch, "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
			const entries = bindings.map(({ tuple, submissionRef }) => {
				assert(snapshot.source === tuple.appSource, "PREFLIGHT_ATTEMPT_ARCHIVE_SOURCE_MISMATCH");
				return [measurementTupleKey(tuple), submissionRef] as const;
			});
			assert(new Set(entries.map(([key]) => key)).size === entries.length, "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
			const archiveSha256 = archiveHash(snapshot);
			await mutateRecords((records, data) => {
				const next: Ledger = {};
				for (const [key, ref] of entries) {
					const record = records[key];
					const attempt = record?.attempt;
					const original = attempt?.submission;
					assert(original && original.ref === ref && original.accepted && original.evidence && original.cleanup,
						"PREFLIGHT_ATTEMPT_ACCEPTANCE_UNCONFIRMED");
					const capacity = original.evidence.capacity;
					const digest = createHash("sha256").update(Buffer.from(capacity, "base64")).digest("hex");
					assert(snapshot.files[`evidence/capacity/${digest}.json`] === capacity, "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
					if (original.terminal) {
						assert(original.terminal.outcome === "completed" && original.terminal.evidenceSha256 === digest,
							"PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
						continue;
					}
					const terminal = { outcome: "completed" as const, evidenceRef: `capacity-${digest}`, evidenceSha256: digest, archiveSha256 };
					validateCompletion(terminal);
					next[key] = { ...record, attempt: { ...attempt!, submission: { ...original, terminal } } };
				}
				if (Object.keys(next).length === 0 && hasArchive(data, snapshot)) return { result: undefined };
				return { result: undefined, next, archive: { snapshot, active } };
			});
		},
		async recordPreSubmitFailure(tuple: MeasurementTuple, reservationRef: string, failure: PreSubmitFailure,
			original?: OriginalReservationSnapshot & { attempt: PreflightAttempt }) {
			validatePreSubmitFailure(failure);
			await mutate(measurementTupleKey(tuple), (record, records) => {
				assert(record?.attempt?.reservationRef === reservationRef, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
				if (original) assert(isDeepStrictEqual(record.attempt, original.attempt) && !record.attempt.receiverProbe &&
					measurementRecordSha256(record) === original.recordSha256 &&
					!hasUnknownRange(records, tuple), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
				assert(!record.attempt.submission && (!record.attempt.receiverProbe || record.attempt.receiverProbe.denialSha256),
					"PREFLIGHT_ATTEMPT_SEND_UNCONFIRMED");
				if (record.attempt.preSubmitFailure) {
					assert(isDeepStrictEqual(record.attempt.preSubmitFailure, failure), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
					return { result: undefined };
				}
				return { result: undefined, next: { ...record, attempt: { ...record.attempt, preSubmitFailure: { ...failure } } } };
			}, original);
			preparedHere.delete(reservationRef);
		},
	};
}
