import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";

type OriginalRequest = {
	directory: string;
	runtimeConfigVersion: string;
	sdkJournal?: string;
	operationId: string;
	sessionId: string;
	hostSessionRef: string | null;
	principalId: string;
	agentId: string;
	turnId: string;
	generation: number;
	operationDigest: string;
	authorizationRecordId: string;
	success?: { submittedAt: number; modelOptionId: string; reasoningLevel: string; expectedReply: string };
};

type State = {
	schemaVersion: number;
	sessionBindings: Record<string, string>;
	quarantinedSessions: Record<string, unknown>;
	checkpointControlFences?: Record<string, number>;
	sessions: Record<string, {
		hostSessionRef: string;
		agentId: string;
		conversationId: string;
		sessionGeneration: number;
		authority?: { principal: { kind: string; id: string }; channelId: string };
		nativeSessionRef?: string;
		generationBarrier?: { generation: number };
		highestFences?: Record<string, number>;
		operations: Record<string, {
			operationId: string; executionId: string; turnId: string; kind: string;
			deliveryFence: number; requestDigest: string; state: string;
			result?: { outcome: string; status: string };
		}>;
		executionAuthorities?: Record<string, {
			workerId: string; authorizationRecordId: string; executionDeliveryFence: number;
			issuedAt: number; expiresAt: number; queryOnly?: true; stopped?: true; control?: unknown;
		}>;
	}>;
};

type SdkEvent = { executionId: string; cursor: string; occurredAt: string; type: string;
	payload: { delta?: string; status?: string } };
type SdkFact = { kind: string; phase: string; operationRef: string;
	model: { modelId: string; modelOptionId: string; configVersion: string; reasoningLevel: string } };
type SdkTurn = { executionId: string; turnId: string; configVersion: string; status: string; unknownHold?: true;
	events?: SdkEvent[]; operationFacts?: SdkFact[] };
type SdkState = {
	binding?: { ref: string; agentId: string; conversationId: string; sessionGeneration: number };
	nativeId: string;
	turns: SdkTurn[];
};
const statuses = ["running", "completed", "failed", "cancelled"];

// Executed in the original Runtime container. Only the validated projection leaves it.
function boundedJson<T>(file: string): T {
	assert(realpathSync(file) === file);
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = fstatSync(fd);
		assert(stat.isFile() && stat.size > 0 && stat.size <= 4 * 1024 * 1024);
		const bytes = Buffer.alloc(stat.size + 1);
		const size = readSync(fd, bytes, 0, bytes.length, 0);
		assert(size === stat.size);
		return JSON.parse(bytes.subarray(0, size).toString("utf8")) as T;
	} finally {
		closeSync(fd);
	}
}

function projectSuccess(input: OriginalRequest, turn: SdkTurn) {
	assert(input.success && !turn.unknownHold && Array.isArray(turn.events) && Array.isArray(turn.operationFacts));
	const events = turn.events;
	assert(events.every(event => event.executionId === input.operationId));
	const terminal = events.filter(event => event.type === "completed");
	assert(terminal.length === 1 && terminal[0]?.payload.status === "completed");
	const completion = terminal[0];
	assert(completion && typeof completion.cursor === "string" && completion.cursor.length > 0);
	const completedAt = Date.parse(completion.occurredAt);
	assert(Number.isSafeInteger(input.success.submittedAt) && Number.isSafeInteger(completedAt) &&
		completedAt >= input.success.submittedAt && completedAt <= Date.now());
	const reply = events.filter(event => event.type === "text").map(event => {
		assert(typeof event.payload.delta === "string");
		return event.payload.delta;
	}).join("").trim();
	assert(reply === input.success.expectedReply);
	const model = turn.operationFacts.filter(fact => fact.kind === "model");
	assert(model.every(fact => fact.phase !== "failed" && fact.phase !== "unknown"));
	const verified = model.filter(fact => fact.phase === "completed");
	assert(verified.length > 0 && verified.length <= 64 && verified.every(fact => fact.model?.configVersion === input.runtimeConfigVersion &&
		fact.model.modelOptionId === input.success?.modelOptionId && fact.model.reasoningLevel === input.success?.reasoningLevel &&
		typeof fact.model.modelId === "string" && fact.model.modelId.length > 0 && fact.model.modelId.length <= 128 &&
		typeof fact.operationRef === "string" && fact.operationRef.length > 0 && fact.operationRef.length <= 128));
	const hash = (value: string) => createHash("sha256").update(value).digest("hex");
	return {
		completedAt, cursorSha256: hash(completion.cursor), replySha256: hash(reply),
		modelOperationRefs: verified.map(fact => hash(fact.operationRef)),
		nativeTelemetryModelIds: [...new Set(verified.map(fact => fact.model.modelId))],
	};
}

function project(input: OriginalRequest) {
	assert(input.directory.startsWith("/") && (!input.sdkJournal || /^[a-z][a-z0-9-]{0,63}$/u.test(input.sdkJournal)));
	const state = boundedJson<State>(`${input.directory}/host.json`);
	const sessionKey = JSON.stringify([input.agentId, input.sessionId]);
	const controlKey = JSON.stringify([input.agentId, input.sessionId, input.generation, input.operationId]);
	const verifiesSession = (snapshot: State, ref: string) => {
		const session = snapshot.sessions?.[ref];
		return snapshot.schemaVersion === 1 && snapshot.sessionBindings?.[sessionKey] === ref &&
			!Object.hasOwn(snapshot.quarantinedSessions, ref) && !snapshot.checkpointControlFences?.[controlKey] &&
			session?.authority?.principal.kind === "application" && session.authority.principal.id === input.principalId &&
			session.authority.channelId === "isolated-template-validation" && session.generationBarrier?.generation !== input.generation;
	};
	const matches = Object.entries(state.sessions).filter(([, session]) => Object.hasOwn(session.operations ?? {}, input.operationId));
	assert(matches.length === 1);
	const [ref, session] = matches[0]!;
	const operation = session.operations[input.operationId]!;
	const authority = session.executionAuthorities?.[input.operationId];
	assert(verifiesSession(state, ref) && ref === session.hostSessionRef && (input.hostSessionRef === null || input.hostSessionRef === ref) &&
		session.agentId === input.agentId && session.conversationId === input.sessionId && session.sessionGeneration === input.generation &&
		operation.operationId === input.operationId && operation.executionId === input.operationId && operation.turnId === input.turnId &&
		operation.kind === "submit-turn" && operation.deliveryFence === 1 && operation.requestDigest === input.operationDigest &&
		operation.state === "resolved" && operation.result?.outcome === "accepted" && statuses.includes(operation.result.status));
	// Match the original Runtime business-event read authority. Kubernetes access alone cannot replace it.
	assert(authority?.workerId === "ack-template-validator" && authority.authorizationRecordId === input.authorizationRecordId &&
		authority.executionDeliveryFence === 1 && session.highestFences?.[`execution:${input.operationId}`] === 1 &&
		Number.isSafeInteger(authority.issuedAt) && Number.isSafeInteger(authority.expiresAt) &&
		authority.issuedAt <= Date.now() && authority.expiresAt > Date.now() &&
		authority.queryOnly !== true && authority.stopped !== true && authority.control === undefined);
	let status = operation.result.status;
	let success;
	if ((status === "running" || status === "completed") && input.sdkJournal && session.nativeSessionRef) {
		const match = /^paseo:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/u.exec(session.nativeSessionRef);
		if (match) {
			const [nativeId, driverRef] = match;
			const journal = `${input.directory}/${input.sdkJournal}`;
			const index = boundedJson<{ sessions: NonNullable<SdkState["binding"]>[] }>(`${journal}/index.json`);
			const matching = index.sessions.filter(binding => binding.agentId === input.agentId &&
				binding.conversationId === input.sessionId && binding.sessionGeneration === input.generation);
			assert(matching.length === 1 && matching[0]?.ref === driverRef);
			const observed = boundedJson<SdkState>(`${journal}/${driverRef}/state.json`);
			assert(observed.binding?.ref === driverRef && observed.nativeId === nativeId &&
				observed.binding.agentId === input.agentId && observed.binding.conversationId === input.sessionId &&
				observed.binding.sessionGeneration === input.generation && Array.isArray(observed.turns));
			const matches = observed.turns.filter(turn => turn.executionId === input.operationId);
			assert(matches.length === 1);
			const turn = matches[0]!;
			assert(turn.turnId === input.turnId && turn.configVersion === input.runtimeConfigVersion && statuses.includes(turn.status));
			assert(status === "running" || turn.status === status);
			status = turn.status;
			if (status === "completed" && input.success) success = projectSuccess(input, turn);
		}
	}
	const latest = boundedJson<State>(`${input.directory}/host.json`);
	const current = latest.sessions?.[ref];
	const currentAuthority = current?.executionAuthorities?.[input.operationId];
	assert(verifiesSession(latest, ref) &&
		current?.highestFences?.[`execution:${input.operationId}`] === 1 &&
		current.operations?.[input.operationId]?.requestDigest === input.operationDigest &&
		currentAuthority?.workerId === authority.workerId && currentAuthority.authorizationRecordId === input.authorizationRecordId &&
		currentAuthority.executionDeliveryFence === 1 && currentAuthority.queryOnly !== true && currentAuthority.stopped !== true &&
		currentAuthority.control === undefined && currentAuthority.issuedAt <= Date.now() && currentAuthority.expiresAt > Date.now());
	return { hostSessionRef: ref, status, ...(success && { success }) };
}

try {
	const input = JSON.parse(process.argv[2] ?? "") as OriginalRequest;
	process.stdout.write(JSON.stringify(project(input)));
} catch {
	process.exitCode = 2;
}
