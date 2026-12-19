import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { historicalMeasurementAttempts, measurementTupleKey, preflightResultByteLimit, productionMeasurementPrincipal,
	type MeasurementTuple, type RecoveryPreflightStore } from "./preflight-attempts.ts";
import { pack, type ResultSnapshot } from "./preflight-results.ts";
import { baselineContent, type BaselineObject } from "./production-baseline-confirmation.ts";

const ledger = "measurement-attempts.v1.gz";
const markerKey = "agent-infra.agora.io/baseline-confirmation-5758-results";

export function readRecoveryPreflightStore(value: unknown): RecoveryPreflightStore {
	const object = value as RecoveryPreflightStore;
	assert(object?.metadata && typeof object.metadata.uid === "string" && object.metadata.uid &&
		typeof object.metadata.resourceVersion === "string" && object.metadata.resourceVersion &&
		object.data && typeof object.data === "object" && !Array.isArray(object.data) &&
		Object.values(object.data).every(value => typeof value === "string"),
		"recovery result store identity or data is unavailable");
	return { metadata: { uid: object.metadata.uid, resourceVersion: object.metadata.resourceVersion,
		...(object.metadata.annotations && { annotations: object.metadata.annotations }) }, data: object.data };
}

export function verifyPreparedRecoveryResults(prepared: RecoveryPreflightStore, baseline: BaselineObject) {
	assert(prepared.metadata.uid === baseline.uid && prepared.metadata.resourceVersion === baseline.version &&
		baselineContent(prepared.data) === baseline.content, "prepared result store differs from the protected Plan");
}

export function verifyRecoveryMeasurementChanges(
	prepared: RecoveryPreflightStore, current: RecoveryPreflightStore,
	binding: { run: string; attempt: string; planSha256: string; measurementKeys: string[]; tool: unknown;
		approvalRef: string | null; authorizationRevision: string },
	adoptions?: Array<{ tuple: MeasurementTuple; attemptId: string }>,
) {
	const { [ledger]: originalLedger, ...originalResults } = prepared.data;
	const { [ledger]: currentLedger, ...currentResults } = current.data;
	assert(current.metadata.uid === prepared.metadata.uid &&
		isDeepStrictEqual(current.metadata.annotations, prepared.metadata.annotations) &&
		isDeepStrictEqual(originalResults, currentResults), "recovery result store changed outside its measurement ledger");
	if (!adoptions && isDeepStrictEqual(current, prepared)) return;
	const before = historicalMeasurementAttempts(originalLedger, binding.run, binding.attempt);
	const after = historicalMeasurementAttempts(currentLedger, binding.run, binding.attempt);
	assert(before.attempts.length === 0 && before.cutover && after.cutover && before.other === after.other &&
		after.attempts.length > 0 && current.metadata.resourceVersion !== prepared.metadata.resourceVersion,
		"recovery measurement ledger changed outside its own attempt");
	const order = structuredClone(before.order);
	const evidencePrefix = `run-${binding.run}-attempt-${binding.attempt}:`;
	for (const entry of after.attempts) {
		const previous = order[entry.key] ?? [];
		const provenance = entry.binding;
		assert(entry.index === previous.length && binding.measurementKeys.includes(entry.key) &&
			entry.plan === binding.planSha256 && isDeepStrictEqual(entry.tool, binding.tool) &&
			provenance.approvalRef === binding.approvalRef && provenance.principalRef === productionMeasurementPrincipal &&
			provenance.authorizationRevision === binding.authorizationRevision &&
			/^template-validation-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(provenance.validationId) &&
			provenance.evidenceRef.startsWith(evidencePrefix) &&
			/^(?:ack-preflight-|sandbox-preflight-)[a-z0-9-]+$/u.test(provenance.evidenceRef.slice(evidencePrefix.length)) &&
			entry.withinCap && !entry.adoptedArchiveSha256, "recovery measurement was not appended by the protected Plan");
		order[entry.key] = [...previous, entry.id];
	}
	assert(isDeepStrictEqual(order, after.order), "recovery measurement order changed");
	if (adoptions) {
		const selected = new Map(adoptions.map(({ tuple, attemptId }) => [measurementTupleKey(tuple), attemptId]));
		assert(selected.size === adoptions.length && selected.size === binding.measurementKeys.length &&
			binding.measurementKeys.every(key => after.attempts.some(entry => entry.key === key &&
				entry.id === selected.get(key) && entry.terminal?.outcome === "passed")),
			"recovery measurement adoption does not match every protected Plan key and passed attempt");
	}
}

export function recoveryResultPatch(prepared: RecoveryPreflightStore, snapshot: ResultSnapshot, active: ResultSnapshot, marker: string) {
	assert(/^[a-f0-9]{64}$/u.test(marker) && !prepared.metadata.annotations?.[markerKey],
		"recovery result publication has no unique baseline consumption");
	const data = { ...prepared.data, "results.gz": pack(snapshot, [], active, preflightResultByteLimit(prepared.data)) };
	const annotations = { ...prepared.metadata.annotations, [markerKey]: marker };
	return {
		data, annotations,
		patch: [
			{ op: "test", path: "/metadata/uid", value: prepared.metadata.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: prepared.metadata.resourceVersion },
			{ op: "add", path: "/metadata/annotations", value: annotations },
			{ op: "add", path: "/data", value: data },
		],
	};
}

export function verifyRecoveryResultCommit(
	before: RecoveryPreflightStore, response: RecoveryPreflightStore, expected: Pick<RecoveryPreflightStore, "data">,
) {
	assert(response.metadata.uid === before.metadata.uid &&
		response.metadata.resourceVersion !== before.metadata.resourceVersion &&
		isDeepStrictEqual(response.data, expected.data), "recovery result publication is unconfirmed");
}
