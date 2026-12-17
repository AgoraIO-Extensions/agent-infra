import assert from "node:assert/strict";

export type ReadbackWindow = {
	run: number;
	from: string;
	to: string;
	scopes: { id: number; name: string }[];
	requiresRedeemRejection?: boolean;
};

const identifier = /^[a-z0-9-]{8,128}$/u;
const validId = (value: unknown): value is string => typeof value === "string" && identifier.test(value);
const ordered = (before: string, after: string) => Date.parse(before) <= Date.parse(after);
const gateFields = ["platformMigrationTime", "directoryMigrationTime", "activeExecutions"] as const;
type Gate = Record<(typeof gateFields)[number], number | null>;
type GateObservation = { sentAt: number; finishedAt: number; status: number; gate?: Gate; completed?: boolean };
export class HistoricalReadbackUnavailable extends Error {}

/** Validate independently retained original sender, receiver and downstream records. */
export function confirmHistoricalOrdinaryReadbacks(value: unknown, windows: ReadbackWindow[], installation: string, verifyStartedAt: string) {
	if (!value || typeof value !== "object")
		throw new HistoricalReadbackUnavailable("original receiver and downstream records unavailable");
	const { submissions, decisions, operations } = value as Record<string, any>;
	assert(Array.isArray(submissions) && Array.isArray(decisions) && Array.isArray(operations),
		"original receiver record streams are incomplete");
	const expected = new Map(windows.flatMap(window => window.scopes.map(scope => [scope.id, { window, scope }] as const)));
	const found = new Set<number>();
	const requests = new Set<string>();
	const challenges = new Map<string, { scope: number; pod: string; purpose: string; expires: string; issued: string; discoverySentAt: string }>();
	const gates = new Map<number, GateObservation[]>();
	for (const submission of submissions) {
		const evidence = expected.get(submission?.scopeId);
		assert(evidence && submission.run === evidence.window.run && submission.attempt === 1 &&
			submission.scopeName === evidence.scope.name && submission.installation === installation &&
			validId(submission.request) && !requests.has(submission.request) && validId(submission.pod) &&
			["gate", "verify"].includes(submission.purpose) &&
			ordered(evidence.window.from, submission.sentAt) && ordered(submission.sentAt, evidence.window.to),
			"original readback submission cannot be attributed to the frozen scope");
		// A 403 can occur after downstream work. Always correlate the native decision.
		const matching = decisions.filter(decision => decision?.request === submission.request);
		assert(matching.length === 1, "original readback request has no unique receiver decision");
		const [decision] = matching;
		assert(decision.run === submission.run && decision.attempt === 1 && decision.scopeId === submission.scopeId &&
			decision.installation === installation && decision.pod === submission.pod && decision.purpose === submission.purpose &&
			ordered(submission.sentAt, decision.receivedAt) && ordered(decision.receivedAt, decision.finishedAt) &&
			Date.parse(decision.finishedAt) < Date.parse(verifyStartedAt),
			"receiver decision conflicts with the original submission");
		const children = operations.filter(operation => operation?.request === submission.request);
		if (submission.kind === "discover") {
			assert(decision.status === 200 && validId(decision.challenge) && !challenges.has(decision.challenge) &&
				ordered(decision.finishedAt, decision.expiresAt) && children.length === 0, "original challenge issuance is incomplete");
			challenges.set(decision.challenge, { scope: submission.scopeId, pod: submission.pod,
				purpose: submission.purpose, issued: decision.finishedAt, expires: decision.expiresAt, discoverySentAt: submission.sentAt });
		} else {
			const challenge = challenges.get(submission.challenge);
			assert(submission.kind === "redeem" && challenge?.scope === submission.scopeId &&
				challenge.pod === submission.pod && challenge.purpose === submission.purpose &&
				submission.challenge === decision.challenge && ordered(challenge.issued, submission.sentAt) &&
				Date.parse(decision.receivedAt) < Date.parse(challenge.expires),
				"original redemption is not bound to its receiver challenge");
			challenges.delete(submission.challenge);
			const domains = decision.stage === "before-binding" && decision.status === 403 ? [] :
				decision.stage === "workers" && (decision.status === 503 || submission.purpose === "verify" && [200, 403].includes(decision.status))
					? ["workers"] :
				decision.stage === "gate" && submission.purpose === "gate" && [200, 503].includes(decision.status)
					? ["workers", "platform", "directory"] : undefined;
			assert(domains && children.length === domains.length && domains.every(domain => children.filter(operation =>
				operation.domain === domain && validId(operation.id) && operation.installation === installation &&
				["completed", "rejected", "cancelled"].includes(operation.state) &&
				ordered(decision.receivedAt, operation.startedAt) && ordered(operation.startedAt, operation.finishedAt) &&
				ordered(operation.finishedAt, decision.finishedAt)).length === 1), "original downstream read has no terminal record");
			if (submission.purpose === "gate") {
				const scope = gates.get(submission.scopeId) ?? [];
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
				scope.push({ sentAt: Date.parse(challenge.discoverySentAt), finishedAt: Date.parse(decision.finishedAt),
					status: decision.status, gate, completed: children.every(operation => operation.state === "completed") });
				gates.set(submission.scopeId, scope);
			}
			found.add(submission.scopeId);
		}
		requests.add(submission.request);
	}
	assert(found.size === expected.size && decisions.length === requests.size && !challenges.size &&
		operations.every(operation => requests.has(operation?.request)) &&
		new Set(operations.map(operation => operation.id)).size === operations.length,
		"original readback records do not close the frozen requests");
	for (const window of windows) {
		const groups = window.scopes.map(scope => gates.get(scope.id) ?? []).sort((left, right) =>
			Math.min(...left.map(entry => entry.sentAt)) - Math.min(...right.map(entry => entry.sentAt)));
		const [outer, ...later] = groups;
		const first = outer?.[0]?.gate;
		assert(first && outer.every(entry => entry.status === 200 && entry.completed &&
			entry.gate?.platformMigrationTime === first.platformMigrationTime &&
			entry.gate?.directoryMigrationTime === first.directoryMigrationTime) &&
			later.every(group => group.length && Math.min(...group.map(entry => entry.sentAt)) > Math.max(...outer.map(entry => entry.finishedAt))),
			"receiver history does not corroborate the completed outer gate");
		if (window.requiresRedeemRejection)
			assert(later.at(-1)?.some(entry => entry.status === 403), "receiver history does not corroborate the terminal redemption rejection");
	}
	return [submissions, decisions, operations].map(rows => [...rows].sort((left, right) => left.request.localeCompare(right.request) ||
		String(left.id ?? "").localeCompare(String(right.id ?? ""))));
}
