// Executed inside the original SDK Pod. Return only the requested evidence for the bound Turn.
const fs = require("node:fs");
const path = require("node:path");
try {
	const [root, agentId, conversationId, generation, executionId, turnId, revision, output = "count", failureCodes, diagnosticMode] = process.argv.slice(1);
	if (output !== "count" && output !== "model-facts" && output !== "failed-turn") throw new Error();
	function rejectBinding() {
		if (diagnosticMode === "preview-binding" && output !== "failed-turn")
			process.stdout.write("SDK_SESSION_BINDING_INVALID\n");
		throw new Error();
	}
	function read(file) {
		if (fs.realpathSync(file) !== file || fs.statSync(file).size > 10_000_000) throw new Error();
		return JSON.parse(fs.readFileSync(file, "utf8"));
	}
	const match = binding => binding.agentId === agentId && binding.conversationId === conversationId &&
		binding.sessionGeneration === Number(generation);
	const sessions = read(path.join(root, "index.json")).sessions;
	const bindings = sessions.filter(match);
	if (bindings.length === 0 && !sessions.some(binding => binding.agentId === agentId)) throw new Error();
	if (bindings.length !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(bindings[0].ref)) rejectBinding();
	const ref = bindings[0].ref;
	const state = read(path.join(root, ref, "state.json"));
	if (!match(state.binding) || state.binding.ref !== ref || state.nativeId !== "paseo:" + ref) rejectBinding();
	const turns = state.turns.filter(turn => turn.executionId === executionId);
	const terminalFailure = status => status === "failed" || status === "unknown" || status === "cancelled";
	if (turns.length === 0) throw new Error();
	if (turns.length !== 1 || turns[0].turnId !== turnId || turns[0].configVersion !== revision) rejectBinding();
	if (!(output === "failed-turn" ? terminalFailure(turns[0].status) : turns[0].status === "completed")) throw new Error();
	if (output === "failed-turn") {
		const turn = turns[0];
		const allowed = new Set(JSON.parse(failureCodes));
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
		if (!Array.isArray(turns[0].operationFacts)) throw new Error();
		process.stdout.write(JSON.stringify(turns[0].operationFacts.filter(fact => fact.kind === "model")));
	} else process.stdout.write("1");
} catch {
	process.exitCode = 1;
}
