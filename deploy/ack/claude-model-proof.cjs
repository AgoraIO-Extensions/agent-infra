// Executed in the original Claude Pod with the turn binding supplied by preview preflight.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

// The runner computes the same digest over each validated fact without exposing it.
function modelFactFingerprint(fact) {
	const json = JSON.stringify(fact, (_key, value) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return value;
		return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
	});
	return createHash("sha256").update(json).digest("hex");
}

function unknownModelDiagnostic(turn, expectedModel, expected) {
	const { modelOptionId, reasoningLevel } = expectedModel;
	if (turn.selection?.schemaVersion !== 1 || turn.selection.modelOptionId !== modelOptionId ||
		turn.selection.reasoningLevel !== reasoningLevel) return;
	const facts = turn.operationFacts.filter(fact => fact.kind === "model");
	if (facts.length !== 3) return;
	const [, started, unknown] = facts;
	const { operationRef, attemptRef } = unknown;
	const modelKeys = ["configVersion", "modelOptionId", "modelId", "reasoningLevel"];
	// Native Claude stores one modelResponse per Turn, which a later main request can overwrite.
	// A complete lifecycle for the original main request is the only unambiguous binding.
	if (!uuid.test(operationRef) || !uuid.test(attemptRef) ||
		turn.operationRef !== operationRef || turn.attemptRef !== attemptRef ||
		!facts.every((fact, index) => fact.phase === ["intent", "started", "unknown"][index] &&
		fact.operationRef === operationRef && fact.attemptRef === attemptRef &&
		fact.parentOperationRef === undefined &&
		modelKeys.every(key => fact.model?.[key] === expectedModel[key]))) return;
	const [observedUnknown, ...observedReplay] = expected;
	const journalFingerprints = facts.map(modelFactFingerprint);
	if (journalFingerprints[2] !== observedUnknown ||
		!observedReplay.every(fingerprint => journalFingerprints.includes(fingerprint)) ||
		unknown.failureCode !== "recovery_unconfirmed" ||
		typeof started.startedAt !== "string" || started.startedAt !== unknown.startedAt ||
		typeof unknown.finishedAt !== "string") return;

	const response = turn.modelResponse;
	const diagnostic = response?.diagnostic;
	if (response?.state !== "unknown" || response.endTurn !== false ||
		Object.keys(response).some(key => !["state", "endTurn", "diagnostic"].includes(key)) ||
		diagnostic?.sent !== true || !Number.isSafeInteger(diagnostic.durationMs) || diagnostic.durationMs < 0 ||
		Object.keys(diagnostic).some(key => !["stage", "sent", "durationMs", "statusCode", "statusClass", "usage"].includes(key))) return;
	if (diagnostic.usage !== undefined && (diagnostic.usage === null || typeof diagnostic.usage !== "object" ||
		Array.isArray(diagnostic.usage) || Object.entries(diagnostic.usage).some(([key, value]) =>
			!["inputTokens", "outputTokens", "cachedInputTokens"].includes(key) ||
			!Number.isSafeInteger(value) || value < 0))) return;
	if (!isDeepStrictEqual(diagnostic.usage, unknown.usage)) return;

	if (diagnostic.stage === "upstream_http" && diagnostic.statusClass === "5xx" &&
		Number.isInteger(diagnostic.statusCode) && diagnostic.statusCode >= 500 && diagnostic.statusCode <= 599)
		return "upstream-http-5xx";
	if (diagnostic.statusClass !== undefined || diagnostic.statusCode !== undefined) return;
	if (diagnostic.stage === "transport") return "transport";
	if (diagnostic.stage === "stream_validation" || diagnostic.stage === "upstream_content_type")
		return "response-validation";
}


try {
	const [root, agentId, conversationId, generation, executionId, turnId, revision, mode, model, fingerprints] = process.argv.slice(1);
	if (mode !== "unknown-model-diagnostic") throw new Error();
	function read(file) {
		if (fs.realpathSync(file) !== file) throw new Error();
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size > 10_000_000) throw new Error();
		return JSON.parse(fs.readFileSync(file, "utf8"));
	}
	const match = binding => binding.agentId === agentId && binding.conversationId === conversationId &&
		binding.sessionGeneration === Number(generation);
	const index = read(path.join(root, "index.json"));
	if (index.schemaVersion !== 1) throw new Error();
	const bindings = index.sessions.filter(match);
	if (bindings.length !== 1 || !uuid.test(bindings[0].ref)) throw new Error();
	const ref = bindings[0].ref;
	const state = read(path.join(root, ref, "state.json"));
	if (state.schemaVersion !== 1 || !match(state.binding) || state.binding.ref !== ref ||
		typeof state.nativeId !== "string" || !uuid.test(state.nativeId)) throw new Error();
	const turns = state.turns.filter(turn => turn.executionId === executionId);
	if (turns.length !== 1) throw new Error();
	const [turn] = turns;
	if (turn.turnId !== turnId || turn.configVersion !== revision ||
		!["running", "completed", "failed", "unknown", "cancelled"].includes(turn.status) ||
		(turn.kind !== undefined && turn.kind !== "submit-turn")) throw new Error();
	const expected = JSON.parse(fingerprints);
	if (!Array.isArray(expected) || expected.length < 1 || expected.length > 4 ||
		!expected.every(fingerprint => typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint))) throw new Error();
	const category = unknownModelDiagnostic(turn, JSON.parse(model), expected);
	if (category) process.stdout.write(category);
} catch {
	process.exitCode = 1;
}
