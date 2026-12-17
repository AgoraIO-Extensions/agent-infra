import assert from "node:assert/strict";

export type ReadbackWindow = {
	run: number;
	from: string;
	to: string;
	scopes: { id: number; name: string }[];
};

/** The installed receivers for the original attempts kept challenges and replays
 * in memory. The existing GitHub and ACK records do not carry their request ledger
 * or downstream transaction records. No provider with those records is configured.
 */
export function readHistoricalOrdinaryReadbackRecords(): unknown {
	return undefined;
}

const identifier = /^[a-z0-9-]{8,128}$/u;
const validId = (value: unknown): value is string => typeof value === "string" && identifier.test(value);
const ordered = (before: string, after: string) => Date.parse(before) <= Date.parse(after);
export class HistoricalReadbackUnavailable extends Error {}

/** Validate independently retained original sender, receiver and downstream records. */
export function confirmHistoricalOrdinaryReadbacks(value: unknown, windows: ReadbackWindow[], installation: string) {
	if (!value || typeof value !== "object")
		throw new HistoricalReadbackUnavailable("original receiver and downstream records unavailable");
	const { submissions, decisions, operations } = value as Record<string, any>;
	assert(Array.isArray(submissions) && Array.isArray(decisions) && Array.isArray(operations),
		"original receiver record streams are incomplete");
	const expected = new Map(windows.flatMap(window => window.scopes.map(scope => [scope.id, { window, scope }] as const)));
	const found = new Set<number>();
	const requests = new Map<string, { started: string; ended: string; request: string }>();
	const challenges = new Map<string, { scope: number; pod: string; expires: string; issued: string }>();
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
			ordered(submission.sentAt, decision.receivedAt) && ordered(decision.receivedAt, decision.finishedAt),
			"receiver decision conflicts with the original submission");
		const children = operations.filter(operation => operation?.request === submission.request);
		if (submission.kind === "discover") {
			assert(decision.status === 200 && validId(decision.challenge) && !challenges.has(decision.challenge) &&
				ordered(decision.finishedAt, decision.expiresAt) && children.length === 0, "original challenge issuance is incomplete");
			challenges.set(decision.challenge, { scope: submission.scopeId, pod: submission.pod,
				issued: decision.finishedAt, expires: decision.expiresAt });
		} else {
			const challenge = challenges.get(submission.challenge);
			assert(submission.kind === "redeem" && challenge?.scope === submission.scopeId &&
				challenge.pod === submission.pod && submission.challenge === decision.challenge &&
				ordered(challenge.issued, decision.receivedAt) && ordered(decision.receivedAt, challenge.expires),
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
			found.add(submission.scopeId);
		}
		requests.set(submission.request, { request: submission.request, started: submission.sentAt, ended: decision.finishedAt });
	}
	assert(found.size === expected.size && decisions.length === requests.size && !challenges.size &&
		operations.every(operation => requests.has(operation?.request)) &&
		new Set(operations.map(operation => operation.id)).size === operations.length,
		"original readback records do not close the frozen requests");
	return [submissions, decisions, operations].map(rows => [...rows].sort((left, right) => left.request.localeCompare(right.request) ||
		String(left.id ?? "").localeCompare(String(right.id ?? ""))));
}
