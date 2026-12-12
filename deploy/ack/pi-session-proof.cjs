// Executed inside the original SDK Pod. Return only the requested evidence for the bound Turn.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

function unknownModelDiagnostic(turn, expectedModel, expectedFact, readSidecar) {
	const { modelOptionId, reasoningLevel } = expectedModel;
	if (turn.selection?.schemaVersion !== 1 || turn.selection.modelOptionId !== modelOptionId ||
		turn.selection.reasoningLevel !== reasoningLevel) return;
	const facts = turn.operationFacts.filter(fact => fact.kind === "model");
	if (facts.length !== 3) return;
	const [, started, unknown] = facts;
	const { operationRef, attemptRef } = unknown;
	const modelKeys = ["configVersion", "modelOptionId", "modelId", "reasoningLevel"];
	// The SDK transport's detached observer may lose a write or see concurrent intent.
	// Only a single complete lifecycle can attribute its entry to the observed request.
	if (!facts.every((fact, index) => fact.phase === ["intent", "started", "unknown"][index] &&
		fact.operationRef === operationRef && fact.attemptRef === attemptRef &&
		fact.parentOperationRef === undefined &&
		modelKeys.every(key => fact.model?.[key] === expectedModel[key]))) return;
	const fingerprint = createHash("sha256").update(JSON.stringify([
		operationRef, attemptRef, unknown.startedAt, unknown.finishedAt, unknown.durationMs, unknown.failureCode,
	])).digest("hex");
	if (fingerprint !== expectedFact || unknown.failureCode !== "recovery_unconfirmed" ||
		typeof started.startedAt !== "string" || started.startedAt !== unknown.startedAt ||
		typeof unknown.finishedAt !== "string") return;

	const { schemaVersion, entries } = readSidecar();
	if (schemaVersion !== 1 || !Array.isArray(entries) || entries.length > 128) return;
	const current = entries.filter(entry => entry.executionId === turn.executionId);
	if (current.length !== 1) return;
	const [entry] = current;
	const { diagnostic } = entry;
	if (entry.operationRef !== operationRef || entry.attemptRef !== attemptRef || entry.state !== "unknown" ||
		typeof entry.requestRef !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.requestRef) ||
		Object.keys(entry).some(key => !["executionId", "operationRef", "attemptRef", "requestRef", "state", "diagnostic"].includes(key)) ||
		diagnostic?.sent !== true || !Number.isSafeInteger(diagnostic.durationMs) || diagnostic.durationMs < 0 ||
		Object.keys(diagnostic).some(key => !["stage", "sent", "durationMs", "statusCode", "statusClass"].includes(key))) return;

	if (diagnostic.stage === "upstream_http" && diagnostic.statusClass === "5xx" &&
		Number.isInteger(diagnostic.statusCode) && diagnostic.statusCode >= 500 && diagnostic.statusCode <= 599)
		return "upstream-http-5xx";
	if (diagnostic.statusClass !== undefined || diagnostic.statusCode !== undefined) return;
	if (diagnostic.stage === "transport") return "transport";
	if (diagnostic.stage === "stream_validation" || diagnostic.stage === "upstream_content_type")
		return "response-validation";
}

try {
	const [root, agentId, conversationId, generation, executionId, turnId, revision, output = "count", policy, proof] = process.argv.slice(1);
	if (!["count", "model-facts", "failed-turn", "unknown-model-diagnostic"].includes(output)) throw new Error();
	function rejectBinding() {
		if (proof === "preview-binding" && output !== "failed-turn")
			process.stdout.write("SDK_SESSION_BINDING_INVALID\n");
		throw new Error();
	}
	function read(file, limit = 10_000_000) {
		if (fs.realpathSync(file) !== file) throw new Error();
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size > limit) throw new Error();
		return JSON.parse(fs.readFileSync(file, "utf8"));
	}
	const match = binding => binding.agentId === agentId && binding.conversationId === conversationId &&
		binding.sessionGeneration === Number(generation);
	const sessions = read(path.join(root, "index.json")).sessions;
	const bindings = sessions.filter(match);
	if (bindings.length === 0 && !sessions.some(binding => binding.agentId === agentId)) throw new Error();
	if (bindings.length !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(bindings[0].ref)) rejectBinding();
	const ref = bindings[0].ref;
	function readTurn() {
		const state = read(path.join(root, ref, "state.json"));
		if (!match(state.binding) || state.binding.ref !== ref || state.nativeId !== "paseo:" + ref) rejectBinding();
		const matches = state.turns.filter(turn => turn.executionId === executionId);
		if (matches.length === 0) throw new Error();
		if (matches.length !== 1 || matches[0].turnId !== turnId || matches[0].configVersion !== revision) rejectBinding();
		return matches[0];
	}
	const turn = readTurn();
	const terminalFailure = status => status === "failed" || status === "unknown" || status === "cancelled";
	if (output === "unknown-model-diagnostic") {
		if (!["running", "completed", "failed", "unknown", "cancelled"].includes(turn.status)) throw new Error();
		const category = unknownModelDiagnostic(turn, JSON.parse(policy), proof,
			() => read(path.join(root, ref, "messages-diagnostics.json"), 262_144));
		if (category) {
			// A newer journal snapshot can reveal a concurrent request while the sidecar was read.
			const latest = readTurn();
			if (JSON.stringify(turn.operationFacts.filter(fact => fact.kind === "model")) !==
				JSON.stringify(latest.operationFacts.filter(fact => fact.kind === "model")) ||
				JSON.stringify(turn.selection) !== JSON.stringify(latest.selection)) throw new Error();
			process.stdout.write(category);
		}
	} else if (output === "failed-turn" ? !terminalFailure(turn.status) : turn.status !== "completed") {
		throw new Error();
	} else if (output === "failed-turn") {
		const allowed = new Set(JSON.parse(policy));
		const models = turn.operationFacts?.filter(fact => fact.kind === "model");
		const failed = models?.find(fact => (fact.phase === "failed" || fact.phase === "unknown") && allowed.has(fact.failureCode));
		const error = turn.events?.find(event => event.executionId === executionId && event.type === "error" &&
			["RUNTIME_EXECUTION_FAILED", "RUNTIME_DEPENDENCY_UNAVAILABLE"].includes(event.payload?.code));
		const modelFactPhases = models && ["intent", "started", "completed", "failed", "unknown"].filter(phase => models.some(fact => fact.phase === phase));
		process.stdout.write(JSON.stringify({
			runtimeErrorCode: error?.payload.code,
			modelFailureCode: failed?.failureCode,
			nativeStopReason: ["error", "length"].includes(turn.nativeStopReason) ? turn.nativeStopReason : undefined,
			modelFactPhases,
		}));
	} else if (output === "model-facts") {
		if (!Array.isArray(turn.operationFacts)) throw new Error();
		process.stdout.write(JSON.stringify(turn.operationFacts.filter(fact => fact.kind === "model")));
	} else process.stdout.write("1");
} catch {
	process.exitCode = 1;
}
