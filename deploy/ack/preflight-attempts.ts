import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { adoptionKeys, maxPreflightMeasurementBatch, pack, unpack, type ResultSnapshot } from "./preflight-results.ts";

export const productionMeasurementPrincipal = "production-direct-oidc";
export const productionMeasurementAuthorizationRevision = (username: string, groups: readonly string[]) =>
	createHash("sha256").update(JSON.stringify([username, [...groups].sort()])).digest("hex");

export const preflightResultSecret = "production-preflight-results";
/** The recorded production preflight cutover (engineering Spec 「受保护生产预检的测量提交与恢复」 item 6, ADR-0067). */
export const productionPreflightCutoverBoundary = "production-legacy-retirement-47792421334-1";
const attemptsDataField = "measurement-attempts.v1.gz";
// Executors before ADR-0068 accept only schema version 1 and reject this ledger (ADR-0065).
const ledgerSchemaVersion = 2;
const maxSecretBytes = 1024 * 1024;
const maxUncompressedBytes = 64 * 1024 * 1024;
/** A tuple starts at most this many attempts within the window, whatever their outcome (engineering Spec item 2, ADR-0068). */
export const measurementAttemptLimit = 10;
export const measurementAttemptWindowMs = 24 * 60 * 60 * 1000;
/** A candidate this run adopts keeps at least this much validity when its archive is written, as the private adoption requires. */
const adoptionWriteMarginMs = 60_000;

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
export type Origin = {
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
/** Only digests of the measured receipts are kept; their bytes stay in the run and the adopted archive. */
export type AttemptTerminal =
	| { outcome: "passed"; candidateSha256: string; capacitySha256: string }
	| { outcome: "failed"; evidenceSha256?: string };
/** An attempt without a terminal has an unknown result; a later run measures the tuple again. */
export type MeasurementAttempt = {
	attemptId: string;
	startedAt: number;
	origin: Origin;
	terminal?: AttemptTerminal;
	adoptedArchiveSha256?: string;
};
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
type RetirementAttempt = { plan: LegacyMeasurementEvidence; applyRun: string };
type ReceiverRetirement = RetirementAttempt & {
	podUid: string;
	notSent?: true;
	priorNotSent?: Array<RetirementAttempt & { evidenceSha256: string }>;
};
/** Schema version 1 attempt history. It stays verbatim and is never interpreted (ADR-0068). */
const legacyAttemptFields = ["attempt", "priorAttempt", "priorRetryAttempt", "priorCompletions"] as const;
type MeasurementRecord = {
	legacy?: LegacyResolution;
	scope?: UnknownRange;
	retirement?: ReceiverRetirement;
	attempts?: MeasurementAttempt[];
} & Partial<Record<(typeof legacyAttemptFields)[number], unknown>>;
type Ledger = Record<string, MeasurementRecord>;
type SecretData = Record<string, string>;
type ArchiveWrite = { snapshot: ResultSnapshot; active?: ResultSnapshot };
export type RecoveryPreflightStore = {
	metadata: { uid: string; resourceVersion: string; annotations?: Record<string, string> };
	data: SecretData;
};
type Adoption = { tuple: MeasurementTuple; attemptId: string };
type KubeCommand = (args: string[]) => Promise<string> | string;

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

function validateTerminal(terminal: AttemptTerminal) {
	if (terminal?.outcome === "passed") {
		validFields(terminal, { candidateSha256: sha256, capacitySha256: sha256 });
		assert(Object.keys(terminal).length === 3, "PREFLIGHT_ATTEMPT_TERMINAL_INVALID");
		return;
	}
	assert(terminal?.outcome === "failed" && Object.keys(terminal).length === 1 + Number(terminal.evidenceSha256 !== undefined) &&
		(terminal.evidenceSha256 === undefined || sha256.test(terminal.evidenceSha256)), "PREFLIGHT_ATTEMPT_TERMINAL_INVALID");
}

const attemptKeys = new Set(["attemptId", "startedAt", "origin", "terminal", "adoptedArchiveSha256"]);

function validateAttempt(attempt: MeasurementAttempt) {
	// A field outside this shape, for example a per-measurement receiver probe, is not part of this ledger.
	assert(attempt && typeof attempt === "object" && !Array.isArray(attempt) && Object.keys(attempt).every(key => attemptKeys.has(key)) &&
		typeof attempt.attemptId === "string" && reference.test(attempt.attemptId) &&
		Number.isSafeInteger(attempt.startedAt) && attempt.startedAt > 0 && attempt.origin && typeof attempt.origin === "object",
		"PREFLIGHT_ATTEMPT_STORE_INVALID");
	validateOrigin(attempt.origin);
	if (attempt.terminal !== undefined) validateTerminal(attempt.terminal);
	assert(attempt.adoptedArchiveSha256 === undefined ||
		(attempt.terminal?.outcome === "passed" && sha256.test(attempt.adoptedArchiveSha256)), "PREFLIGHT_ATTEMPT_STORE_INVALID");
}

const plainObject = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);
const recordKeys = new Set<string>(["legacy", "scope", "retirement", "attempts", ...legacyAttemptFields]);

export function preflightArchiveSha256(snapshot: ResultSnapshot) {
	const files = Object.entries(snapshot.files).sort(([left], [right]) => left < right ? -1 : left === right ? 0 : 1);
	return createHash("sha256").update(JSON.stringify([snapshot.source, snapshot.capacity, snapshot.codexOnly === true, files])).digest("hex");
}

function hasArchive(data: SecretData, snapshot: ResultSnapshot) {
	return unpack(data["results.gz"]).some(original => isDeepStrictEqual(original, snapshot));
}

/** Room left for `results.gz`. Decoding the ledger first rejects a format this executor does not know (ADR-0065). */
export function preflightResultByteLimit(data: SecretData) {
	decode(data[attemptsDataField]);
	return maxSecretBytes - Object.entries(data).reduce((total, [name, value]) =>
		total + (name === "results.gz" ? 0 : Buffer.from(value, "base64").length), 0);
}

function decode(value: string | undefined): Ledger {
	if (value === undefined) return {};
	const parsed = JSON.parse(gunzipSync(Buffer.from(value, "base64"), { maxOutputLength: maxUncompressedBytes }).toString("utf8"));
	assert((parsed?.schemaVersion === 1 || parsed?.schemaVersion === ledgerSchemaVersion) && plainObject(parsed.records),
		"PREFLIGHT_ATTEMPT_STORE_INVALID");
	for (const [key, record] of Object.entries(parsed.records as Ledger)) {
		assert(sha256.test(key) && plainObject(record) && Object.keys(record).every(field => recordKeys.has(field)) &&
			(record.legacy !== undefined || record.attempts !== undefined) &&
			(record.attempts === undefined || parsed.schemaVersion === ledgerSchemaVersion), "PREFLIGHT_ATTEMPT_STORE_INVALID");
		if (record.legacy !== undefined) validateLegacy(record.legacy);
		if (record.scope !== undefined) {
			assert(record.attempt === undefined && record.attempts === undefined && record.legacy?.outcome === "unknown" &&
				!record.legacy.original && key === (record.retirement
					? receiverRetirementKey(record.scope, record.retirement) : unknownRangeKey(record.scope)),
				"PREFLIGHT_ATTEMPT_STORE_INVALID");
		}
		assert(!record.retirement || record.scope, "PREFLIGHT_ATTEMPT_STORE_INVALID");
		for (const field of ["attempt", "priorAttempt", "priorRetryAttempt"] as const)
			assert(record[field] === undefined || plainObject(record[field]), "PREFLIGHT_ATTEMPT_STORE_INVALID");
		const completions = record.priorCompletions;
		assert(completions === undefined || (Array.isArray(completions) && completions.length > 0 && completions.every(plainObject)),
			"PREFLIGHT_ATTEMPT_STORE_INVALID");
		if (record.attempts !== undefined) {
			assert(Array.isArray(record.attempts) && record.attempts.length > 0, "PREFLIGHT_ATTEMPT_STORE_INVALID");
			for (const attempt of record.attempts) validateAttempt(attempt);
			assert(new Set(record.attempts.map(({ attemptId }) => attemptId)).size === record.attempts.length &&
				new Set(record.attempts.map(({ origin }) => origin.validationId)).size === record.attempts.length,
				"PREFLIGHT_ATTEMPT_STORE_INVALID");
		}
	}
	return parsed.records as Ledger;
}

/** Projects the original execution and fingerprints all ledger records it did not own. */
export function historicalMeasurementAttempts(encoded: string | undefined, run: string, attempt: string) {
	const records = decode(encoded);
	const owns = (entry: MeasurementAttempt) => entry.origin.run === run && entry.origin.attempt === attempt;
	const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const attempts = Object.entries(records).flatMap(([key, record]) => {
		const entries = record.attempts ?? [];
		return entries.flatMap((entry, index) => {
			if (!owns(entry)) return [];
			const { planSha256, tool, principalRef, approvalRef, authorizationRevision, validationId, evidenceRef } = entry.origin;
			return [{ key, id: entry.attemptId, startedAt: entry.startedAt, plan: planSha256, index,
				withinCap: recentAttempts({ attempts: entries.slice(0, index) }, entry.startedAt) < measurementAttemptLimit,
				origin: fingerprint(entry.origin), binding: { principalRef, approvalRef, authorizationRevision, validationId, evidenceRef },
				tool, terminal: entry.terminal, adoptedArchiveSha256: entry.adoptedArchiveSha256 }];
		});
	});
	const other = Object.entries(records).sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, record]) => {
		const { attempts: allAttempts, ...otherFields } = record;
		const independent = allAttempts?.filter(entry => !owns(entry)) ?? [];
		const retained = { ...otherFields, ...(independent.length && { attempts: independent }) };
		return Object.keys(retained).length ? [[key, retained]] : [];
	});
	const order = Object.fromEntries(Object.entries(records).flatMap(([key, record]) =>
		record.attempts ? [[key, record.attempts.map(({ attemptId }) => attemptId)] as const] : []));
	return { attempts, order, other: fingerprint(other), cutover: hasCutoverBoundary(records) };
}

/**
 * The adoption record built from this attempt's candidate, if the archive holds one, must still be valid at `at`
 * (engineering Spec item 4, §10.4.1). Retained-capacity attempts have no adoption record in the archive.
 */
export function measurementAdoptionTimes(snapshot: ResultSnapshot, candidateSha256: string) {
	return adoptionKeys.flatMap(key => {
		const value = snapshot.files[key];
		if (value === undefined) return [];
		let record;
		try {
			record = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
		} catch {
			return [];
		}
		if (record?.adoption?.provenance?.candidateFileSha256 !== candidateSha256) return [];
		const { validatedAt, validUntil } = record.candidate ?? {};
		return [{ validatedAt, validUntil }];
	});
}

export function measurementAdoptionIsFresh(
	candidates: ReturnType<typeof measurementAdoptionTimes>, earliest: number, latest: number,
) {
	return candidates.every(({ validatedAt, validUntil }) => Number.isSafeInteger(validatedAt) &&
		Number.isSafeInteger(validUntil) && validatedAt <= earliest && latest + adoptionWriteMarginMs < validUntil);
}

function requireFreshAdoption(snapshot: ResultSnapshot, candidateSha256: string, at: number) {
	assert(measurementAdoptionIsFresh(measurementAdoptionTimes(snapshot, candidateSha256), at, at),
		"PREFLIGHT_ATTEMPT_CANDIDATE_EXPIRED");
}

const hasCutoverBoundary = (records: Ledger) =>
	Object.values(records).some(({ legacy }) => legacy?.boundaryRef === productionPreflightCutoverBoundary);

/** Attempts started within the window ending at `at`. Version 1 attempts have no start time and do not count. */
const recentAttempts = (record: MeasurementRecord | undefined, at: number) =>
	(record?.attempts ?? []).filter(({ startedAt }) => startedAt > at - measurementAttemptWindowMs).length;

/** The caller supplies the existing protected kubectl; `now` is the clock of the attempt cap. */
export function createPreflightAttemptStore(kubectl: KubeCommand, { now = Date.now }: { now?: () => number } = {}) {
	async function load() {
		const { metadata, data = {} } = JSON.parse(await kubectl(["get", "secret", preflightResultSecret, "-o", "json"]));
		assert(metadata?.name === preflightResultSecret && typeof metadata.uid === "string" && metadata.uid &&
			typeof metadata.resourceVersion === "string" && metadata.resourceVersion && data && typeof data === "object" && !Array.isArray(data) &&
			Object.values(data).every(value => typeof value === "string"), "PREFLIGHT_ATTEMPT_STORE_INVALID");
		return { metadata, data: data as SecretData, records: decode(data[attemptsDataField]) };
	}

	async function mutateRecords<T>(update: (records: Ledger, data: SecretData) => {
		result: T; next?: Ledger; archive?: ArchiveWrite;
	}, expected?: { uid: string }, recovery?: { expected: RecoveryPreflightStore; accept: (value: RecoveryPreflightStore) => void }): Promise<T> {
		let observed = await load();
		const uid = observed.metadata.uid;
		assert(!expected || uid === expected.uid, "PREFLIGHT_ATTEMPT_STORE_MOVED");
		assert(!recovery || (uid === recovery.expected.metadata.uid &&
			observed.metadata.resourceVersion === recovery.expected.metadata.resourceVersion &&
			isDeepStrictEqual(observed.data, recovery.expected.data)), "PREFLIGHT_ATTEMPT_STORE_MOVED");
		for (let remaining = 3; remaining > 0; remaining--) {
			const { result, next, archive } = update(observed.records, observed.data);
			if (!next && !archive) return result;
			const records = { ...observed.records, ...next };
			const body = Buffer.from(JSON.stringify({ schemaVersion: ledgerSchemaVersion, records }));
			assert(body.length <= maxUncompressedBytes, "PREFLIGHT_ATTEMPT_STORE_FULL");
			const data: SecretData = { ...observed.data, [attemptsDataField]: gzipSync(body).toString("base64") };
			const room = preflightResultByteLimit(data);
			if (archive) data["results.gz"] = pack(archive.snapshot, recovery ? [] : unpack(data["results.gz"]), archive.active, room);
			assert(Buffer.from(data["results.gz"] ?? "", "base64").length <= room,
				"PREFLIGHT_ATTEMPT_STORE_FULL");
			const patch = [
				{ op: "test", path: "/metadata/uid", value: uid },
				{ op: "test", path: "/metadata/resourceVersion", value: observed.metadata.resourceVersion },
				{ op: "add", path: "/data", value: data },
			];
			let committed: RecoveryPreflightStore | undefined;
			try {
				// kubectl reopens the path and Node child stdin on Linux is a socket.
				const directory = await mkdtemp(join(tmpdir(), "preflight-attempt-patch-"));
				try {
					const file = join(directory, "patch.json");
					await writeFile(file, JSON.stringify(patch), { mode: 0o600, flag: "wx" });
					const output = await kubectl(["patch", "secret", preflightResultSecret, "--type=json", "--patch-file", file, "-o", recovery ? "json" : "name"]);
					if (recovery) committed = JSON.parse(output);
				} finally {
					await rm(directory, { recursive: true, force: true });
				}
			} catch {
				// A failed response can follow a successful write. Read the record before deciding.
			}
			observed = await load();
			assert(observed.metadata.uid === uid, "PREFLIGHT_ATTEMPT_STORE_MOVED");
			if (recovery) {
				assert(committed?.metadata?.uid === uid &&
					committed.metadata.resourceVersion !== recovery.expected.metadata.resourceVersion &&
					committed.metadata.resourceVersion === observed.metadata.resourceVersion &&
					isDeepStrictEqual(committed.data, data) && isDeepStrictEqual(observed.data, data),
					"PREFLIGHT_ATTEMPT_STORE_MOVED");
				recovery.accept(committed);
				return result;
			}
			if (Object.entries(next ?? {}).every(([key, value]) => isDeepStrictEqual(observed.records[key], value)) &&
				(!archive || hasArchive(observed.data, archive.snapshot))) return result;
		}
		throw new Error("PREFLIGHT_ATTEMPT_WRITE_UNCONFIRMED");
	}

	function mutate<T>(key: string, update: (record: MeasurementRecord | undefined, records: Ledger) => {
		result: T; next?: MeasurementRecord;
	}): Promise<T> {
		return mutateRecords(records => {
			const { result, next } = update(records[key], records);
			return { result, ...(next && { next: { [key]: next } }) };
		});
	}

	return {
		async read(tuple: MeasurementTuple): Promise<MeasurementAttempt[]> {
			return structuredClone((await load()).records[measurementTupleKey(tuple)]?.attempts ?? []);
		},
		async readForTuples(tuples: readonly MeasurementTuple[]): Promise<Map<string, MeasurementAttempt[]>> {
			const { records } = await load();
			return new Map(tuples.map(tuple => {
				const key = measurementTupleKey(tuple);
				return [key, structuredClone(records[key]?.attempts ?? [])];
			}));
		},
		/** Plan and Apply check the recorded cutover and the attempt cap before any measurement starts. */
		async admission(tuples: MeasurementTuple[]) {
			const { records } = await load();
			assert(hasCutoverBoundary(records), "PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED");
			const at = now();
			return { limited: tuples.filter(tuple => recentAttempts(records[measurementTupleKey(tuple)], at) >= measurementAttemptLimit) };
		},
		/** Registers this run's new attempt. Earlier attempts, whatever their outcome, never block it (ADR-0068). */
		async startAttempt(tuple: MeasurementTuple, origin: Origin): Promise<MeasurementAttempt> {
			validateOrigin(origin);
			const key = measurementTupleKey(tuple);
			const attempt: MeasurementAttempt = { attemptId: randomUUID(), startedAt: now(), origin: structuredClone(origin) };
			validateAttempt(attempt);
			return mutate(key, (record, records) => {
				// A lost CAS response is retried in the same call; the write that already landed stays the only attempt.
				if (record?.attempts?.some(({ attemptId }) => attemptId === attempt.attemptId)) return { result: attempt };
				assert(hasCutoverBoundary(records), "PREFLIGHT_CUTOVER_BOUNDARY_UNRECORDED");
				assert(recentAttempts(record, attempt.startedAt) < measurementAttemptLimit, "PREFLIGHT_ATTEMPT_LIMIT_REACHED");
				assert(!record?.attempts?.some(({ origin: previous }) => previous.validationId === origin.validationId),
					"PREFLIGHT_ATTEMPT_ORIGIN_REUSED");
				return { result: attempt, next: { ...record, attempts: [...record?.attempts ?? [], attempt] } };
			});
		},
		async recordTerminal(tuple: MeasurementTuple, attemptId: string, terminal: AttemptTerminal) {
			validateTerminal(terminal);
			const saved = structuredClone(terminal);
			await mutate(measurementTupleKey(tuple), record => {
				const attempts = record?.attempts ?? [];
				const current = attempts.find(attempt => attempt.attemptId === attemptId);
				assert(record && current, "PREFLIGHT_ATTEMPT_ORIGIN_MOVED");
				if (current.terminal) {
					assert(isDeepStrictEqual(current.terminal, saved), "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
					return { result: undefined };
				}
				return { result: undefined, next: { ...record, attempts: attempts.map(attempt =>
					attempt.attemptId === attemptId ? { ...attempt, terminal: saved } : attempt) } };
			});
		},
		/**
		 * Adopts only attempts this run measured and passed, after its full diff (engineering Spec item 4). The archive must
		 * hold the exact capacity receipt the attempt recorded, and a candidate it adopts must still be valid at each write;
		 * image digest and configuration are bound by the tuple key.
		 */
		async completeMeasurements(bindings: Adoption[], snapshot: ResultSnapshot, run: { run: string; attempt: string },
			active?: ResultSnapshot, recovery?: RecoveryPreflightStore) {
			assert(bindings.length > 0 && bindings.length <= maxPreflightMeasurementBatch, "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
			const entries = bindings.map(({ tuple, attemptId }) => {
				assert(snapshot.source === tuple.appSource, "PREFLIGHT_ATTEMPT_ARCHIVE_SOURCE_MISMATCH");
				assert(typeof attemptId === "string" && reference.test(attemptId), "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
				return [measurementTupleKey(tuple), attemptId] as const;
			});
			assert(new Set(entries.map(([key]) => key)).size === entries.length, "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
			const archiveSha256 = preflightArchiveSha256(snapshot);
			let committed: RecoveryPreflightStore | undefined;
			await mutateRecords((records, data) => {
				const next: Ledger = {};
				const at = now();
				for (const [key, attemptId] of entries) {
					const record = records[key];
					const attempts = record?.attempts ?? [];
					const attempt = attempts.find(candidate => candidate.attemptId === attemptId);
					assert(record && attempt, "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
					assert(attempt.origin.run === run.run && attempt.origin.attempt === run.attempt, "PREFLIGHT_ATTEMPT_ADOPTION_RUN_MISMATCH");
					const terminal = attempt.terminal;
					assert(terminal?.outcome === "passed", "PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
					const capacity = snapshot.files[`evidence/capacity/${terminal.capacitySha256}.json`];
					assert(typeof capacity === "string" &&
						createHash("sha256").update(Buffer.from(capacity, "base64")).digest("hex") === terminal.capacitySha256,
						"PREFLIGHT_ATTEMPT_ARCHIVE_UNCONFIRMED");
					if (attempt.adoptedArchiveSha256 === archiveSha256) continue;
					assert(attempt.adoptedArchiveSha256 === undefined, "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
					requireFreshAdoption(snapshot, terminal.candidateSha256, at);
					next[key] = { ...record, attempts: attempts.map(candidate =>
						candidate.attemptId === attemptId ? { ...candidate, adoptedArchiveSha256: archiveSha256 } : candidate) };
				}
				if (Object.keys(next).length === 0 && hasArchive(data, snapshot)) {
					assert(!recovery, "PREFLIGHT_ATTEMPT_EVIDENCE_MOVED");
					return { result: undefined };
				}
				return { result: undefined, next, archive: { snapshot, active } };
			}, undefined, recovery && { expected: recovery, accept: value => { committed = value; } });
			return committed;
		},
	};
}
