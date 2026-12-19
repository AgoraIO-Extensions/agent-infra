import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { ordinaryReadbackScopeNameV1 } from "../../packages/contracts/src/pilot/ordinary-production-readback.ts";

export type ReadbackWindow = {
	run: number;
	dispatchSha: string;
	candidate: { sourceSha: string; version: string };
	from: string;
	to: string;
	scopes: { id: number; name: string }[];
	requiresRedeemRejection?: boolean;
};

const identifier = /^[a-z0-9-]{8,128}$/u;
const validId = (value: unknown): value is string => typeof value === "string" && identifier.test(value);
const sha = /^[a-f0-9]{40}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const gateFields = ["platformMigrationTime", "directoryMigrationTime", "activeExecutions"] as const;
type Gate = Record<(typeof gateFields)[number], number | null>;
type GateObservation = { sentAt: bigint; finishedAt: bigint; status: number; gate?: Gate; completed?: boolean };
export type HistoricalGateBounds = { firstSent: bigint; firstFinished: bigint; finalSent: bigint; finalFinished: bigint };
export type HistoricalReplicaBudget = { manifestRevision: number; discoveries: number; mostRedemptions: number;
	discoveredPods: number; lastNewDiscovery: number; collected: boolean };
export class HistoricalReadbackUnavailable extends Error {}

export function receiverTime(value: unknown) {
	if (typeof value !== "string") return;
	const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/u.exec(value);
	if (!parts) return;
	const seconds = Date.parse(parts[1]! + "Z");
	if (!Number.isFinite(seconds) || new Date(seconds).toISOString().slice(0, 19) !== parts[1]) return;
	const fraction = parts[2] ?? "";
	const start = BigInt(seconds) * 1_000_000n + BigInt(fraction.padEnd(9, "0"));
	// A timestamp identifies a bucket of its stated precision, not an exact instant.
	return { start, end: start + 10n ** BigInt(9 - fraction.length) };
}

function ordered(before: string, after: string) {
	const left = receiverTime(before);
	const right = receiverTime(after);
	return !!left && !!right && left.start < right.end;
}

function finishesBefore(before: string, after: string) {
	const left = receiverTime(before);
	const right = receiverTime(after);
	return !!left && !!right && left.end <= right.start;
}

function insideDecision(decision: { receivedAt: unknown; finishedAt: unknown }, operation: { startedAt: unknown; finishedAt: unknown }) {
	const received = receiverTime(decision.receivedAt);
	const started = receiverTime(operation.startedAt);
	const finished = receiverTime(operation.finishedAt);
	const responded = receiverTime(decision.finishedAt);
	return received && started && finished && responded &&
		received.end <= started.start && started.end <= finished.start && finished.end <= responded.start;
}

/** Validate independently retained original sender, receiver and downstream records. */
export async function confirmHistoricalOrdinaryReadbacks(
	value: unknown, windows: ReadbackWindow[],
	binding: { installationId: string; namespaceUid: string; adoption: { revision: number; sourceSha: string } },
	verifyStartedAt: string,
) {
	const { installationId: installation, namespaceUid, adoption } = binding;
	if (!value || typeof value !== "object")
		throw new HistoricalReadbackUnavailable("original receiver and downstream records unavailable");
	const { submissions, decisions, operations } = value as Record<string, any>;
	assert(Array.isArray(submissions) && Array.isArray(decisions) && Array.isArray(operations),
		"original receiver record streams are incomplete");
	const expected = new Map(windows.flatMap(window => window.scopes.map(scope => [scope.id, { window, scope }] as const)));
	const found = new Set<number>();
	const requests = new Set<string>();
	const challenges = new Map<string, { scope: number; pod: string; purpose: string; expires: string; issued: string;
		discoverySentAt: string; lastWrongReplica?: string; redemptions: number }>();
	const issued = new Set<string>();
	const registrations = new Map<string, Omit<HistoricalReplicaBudget, "discoveredPods" | "collected"> &
		{ scopeId: number; lastDiscovery: string; pods: Set<string> }>();
	const gates = new Map<number, GateObservation[]>();
	const bySendTime = [...submissions].sort((left, right) => {
		const first = receiverTime(left?.sentAt)?.start ?? -1n;
		const second = receiverTime(right?.sentAt)?.start ?? -1n;
		return first < second ? -1 : first > second ? 1 : 0;
	});
	for (const submission of bySendTime) {
		const evidence = expected.get(submission?.scopeId);
		const scope = submission?.scope;
		assert(evidence && submission.run === evidence.window.run && submission.attempt === 1 &&
			submission.scopeName === evidence.scope.name && submission.installation === installation &&
			validId(submission.request) && !requests.has(submission.request) && validId(submission.pod) &&
			submission.purpose === "gate" && scope?.schemaVersion === 1 && scope.purpose === submission.purpose &&
			scope.run === String(evidence.window.run) && scope.attempt === "1" && scope.phase === "apply" &&
			scope.dispatchSha === evidence.window.dispatchSha && uuid.test(scope.registration) &&
			scope.target?.namespace === "agent-infra" && scope.target.release === "agent-infra" &&
			scope.target.namespaceUid === namespaceUid && scope.target.revision === adoption.revision &&
			Number.isSafeInteger(scope.target.manifestRevision) && scope.target.manifestRevision > 0 &&
			scope.target.manifestRevision <= adoption.revision && scope.target.sourceSha === adoption.sourceSha &&
			sha.test(scope.candidate?.sourceSha) && scope.candidate.sourceSha === evidence.window.candidate.sourceSha &&
			scope.candidate.version === evidence.window.candidate.version && /^[a-f0-9]{64}$/u.test(scope.candidate.renderSha256) &&
			await ordinaryReadbackScopeNameV1(scope) === evidence.scope.name &&
			ordered(evidence.window.from, submission.sentAt) && ordered(submission.sentAt, evidence.window.to),
			"original readback submission cannot be attributed to the frozen scope");
		// A 403 can occur after downstream work. Always correlate the native decision.
		const matching = decisions.filter(decision => decision?.request === submission.request);
		assert(matching.length === 1, "original readback request has no unique receiver decision");
		const [decision] = matching;
		const wrongReplica = submission.kind === "redeem" && decision.status === 421;
		assert(decision.run === submission.run && decision.attempt === 1 && decision.scopeId === submission.scopeId &&
			decision.installation === installation && decision.purpose === submission.purpose &&
			(wrongReplica ? validId(decision.pod) && decision.pod !== submission.pod : decision.pod === submission.pod) &&
			isDeepStrictEqual(decision.scope, scope) &&
			ordered(submission.sentAt, decision.receivedAt) && ordered(decision.receivedAt, decision.finishedAt) &&
			finishesBefore(decision.finishedAt, verifyStartedAt),
			"receiver decision conflicts with the original submission");
		const children = operations.filter(operation => operation?.request === submission.request);
		const registration = registrations.get(scope.registration);
		if (submission.kind === "discover") {
			assert(decision.status === 200 && validId(decision.challenge) && !issued.has(decision.challenge) &&
				finishesBefore(decision.finishedAt, decision.expiresAt) && children.length === 0 &&
				decision.gate === undefined && decision.receiverTimeline === undefined, "original challenge issuance is incomplete");
			assert(!registration || finishesBefore(registration.lastDiscovery, submission.sentAt),
				"original replica discovery requests must finish in submission order");
			issued.add(decision.challenge);
			const state = registration ?? { manifestRevision: scope.target.manifestRevision, scopeId: submission.scopeId,
				lastDiscovery: decision.finishedAt, pods: new Set<string>(), discoveries: 0, mostRedemptions: 0, lastNewDiscovery: 0 };
			assert(state.manifestRevision === scope.target.manifestRevision && state.scopeId === submission.scopeId,
				"original replica discovery registration changed its scope");
			state.lastDiscovery = decision.finishedAt;
			state.discoveries++;
			registrations.set(scope.registration, state);
			if (!state.pods.has(submission.pod)) {
				state.pods.add(submission.pod);
				state.lastNewDiscovery = state.discoveries;
				challenges.set(decision.challenge, { scope: submission.scopeId, pod: submission.pod,
					purpose: submission.purpose, issued: decision.finishedAt, expires: decision.expiresAt,
					discoverySentAt: submission.sentAt, redemptions: 0 });
			}
		} else {
			const challenge = challenges.get(submission.challenge);
			assert(submission.kind === "redeem" && registration && challenge && challenge.scope === submission.scopeId &&
				challenge.pod === submission.pod && challenge.purpose === submission.purpose &&
				(decision.challenge === submission.challenge || wrongReplica && decision.challenge === undefined) &&
				ordered(challenge.issued, submission.sentAt) &&
				(!challenge.lastWrongReplica || finishesBefore(challenge.lastWrongReplica, submission.sentAt)) &&
				finishesBefore(decision.receivedAt, challenge.expires),
				"original redemption is not bound to its receiver challenge");
			challenge.redemptions++;
			registration.mostRedemptions = Math.max(registration.mostRedemptions, challenge.redemptions);
			if (wrongReplica) {
				assert(children.length === 0 && decision.gate === undefined && decision.receiverTimeline === undefined &&
					(decision.stage === undefined || decision.stage === "before-binding"),
					"wrong-replica response conflicts with an original redemption");
				challenge.lastWrongReplica = decision.finishedAt;
				requests.add(submission.request);
				continue;
			}
			challenges.delete(submission.challenge);
			const domains = decision.stage === "before-binding" && decision.status === 403 ? [] :
				decision.stage === "workers" && decision.status === 503 ? ["workers"] :
				decision.stage === "gate" && [200, 503].includes(decision.status)
					? ["workers", "platform", "directory"] : undefined;
			assert(domains && children.length === domains.length && domains.every(domain => children.filter(operation =>
				operation.domain === domain && validId(operation.id) && operation.installation === installation &&
				["completed", "rejected", "cancelled"].includes(operation.state) &&
				insideDecision(decision, operation)).length === 1), "original downstream read has no terminal record");
			assert((decision.status === 200 || decision.gate === undefined) &&
				(decision.stage === "gate" || decision.receiverTimeline === undefined),
				"receiver status conflicts with the original readback outcome");
			if (decision.stage === "gate") {
				const workers = children.find(operation => operation.domain === "workers");
				// The protected reader must preserve the original receiver's observations of its
				// own phase transitions on a common time basis. The independently correlated
				// child records must report their endpoints on that basis, with terminal proof.
				const { workerReturnedAt, platformStartedAt, directoryStartedAt } = decision.receiverTimeline ?? {};
				const workerReturn = receiverTime(workerReturnedAt);
				assert(workers.state === "completed" && workers.finishedAt === workerReturnedAt && workerReturn &&
					[["platform", platformStartedAt], ["directory", directoryStartedAt]].every(([domain, startedAt]) => {
						const operation = children.find(child => child.domain === domain);
						const start = receiverTime(startedAt);
						return operation.startedAt === startedAt && start && workerReturn.end <= start.start;
					}), "original ordinary gate phase order is unproven");
			}
			const observations = gates.get(submission.scopeId) ?? [];
			let gate: Gate | undefined;
			if (decision.status === 200) {
				gate = decision.gate;
				assert(gate && Object.keys(gate).length === gateFields.length && gateFields.every(field =>
					gate![field] === null || Number.isSafeInteger(gate![field]) && gate![field]! >= 0),
					"successful gate response has no readback outcome");
				const matchesOutcome = (domain: string, nullResult: boolean) =>
					children.some(operation => operation.domain === domain && (operation.state === "completed" || nullResult));
				assert(matchesOutcome("workers", false) && matchesOutcome("directory", gate.directoryMigrationTime === null) &&
					matchesOutcome("platform", gate.platformMigrationTime === null && gate.activeExecutions === null),
					"successful gate result conflicts with a downstream read");
			}
			const sent = receiverTime(challenge.discoverySentAt);
			const finished = receiverTime(decision.finishedAt);
			assert(sent && finished && sent.end <= finished.start, "original gate endpoints are unavailable or overlap");
			observations.push({ sentAt: sent.start, finishedAt: finished.end,
				status: decision.status, gate, completed: children.every(operation => operation.state === "completed") });
			gates.set(submission.scopeId, observations);
			found.add(submission.scopeId);
		}
		requests.add(submission.request);
	}
	assert(found.size === expected.size && decisions.length === requests.size && !challenges.size &&
		operations.every(operation => requests.has(operation?.request)) &&
		new Set(operations.map(operation => operation.id)).size === operations.length,
		"original readback records do not close the frozen requests");
	const bounds = new Map<number, HistoricalGateBounds>();
	const collected = new Set<number>();
	const firstSent = (observations: GateObservation[]) =>
		observations.map(entry => entry.sentAt).reduce((left, right) => left < right ? left : right);
	const lastFinished = (observations: GateObservation[]) =>
		observations.map(entry => entry.finishedAt).reduce((left, right) => left > right ? left : right);
	for (const window of windows) {
		const groups = window.scopes.map(scope => ({ scope: scope.id, observations: gates.get(scope.id) ?? [] }));
		assert(groups.every(group => group.observations.length), "original gate scope has no terminal evidence");
		groups.sort((left, right) => firstSent(left.observations) < firstSent(right.observations) ? -1 : 1);
		const [outer, ...later] = groups.map(group => group.observations);
		const first = outer?.[0]?.gate;
		assert(first && outer.every(entry => entry.status === 200 && entry.completed &&
			entry.gate?.platformMigrationTime === first.platformMigrationTime &&
			entry.gate?.directoryMigrationTime === first.directoryMigrationTime) &&
			later.every(group => firstSent(group) >= lastFinished(outer)),
			"receiver history does not corroborate the completed outer gate");
		collected.add(groups[0]!.scope);
		if (window.requiresRedeemRejection) {
			assert(later.at(-1)?.some(entry => entry.status === 403), "receiver history does not corroborate the terminal redemption rejection");
			collected.add(groups.at(-1)!.scope);
		}
		const [terminal] = later;
		if (groups.length === 2 && terminal!.every(entry => entry.status !== 200 || !entry.completed)) {
			bounds.set(window.run, {
				firstSent: firstSent(outer),
				firstFinished: lastFinished(outer),
				finalSent: firstSent(terminal!),
				finalFinished: lastFinished(terminal!),
			});
		}
	}
	const originals = [submissions, decisions, operations].map(rows => [...rows].sort((left, right) => left.request.localeCompare(right.request) ||
		String(left.id ?? "").localeCompare(String(right.id ?? ""))));
	return { originals, bounds, replicaBudgets: [...registrations.values()].map(({ manifestRevision, discoveries,
		mostRedemptions, pods, lastNewDiscovery, scopeId }) => ({ manifestRevision, discoveries, mostRedemptions,
			discoveredPods: pods.size, lastNewDiscovery, collected: collected.has(scopeId) })) };
}
