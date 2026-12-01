// Executed inside the original SDK Pod. Only requested model facts may leave its journal.
const fs = require("node:fs");
const path = require("node:path");
try {
	const [root, agentId, conversationId, generation, executionId, turnId, revision, output = "count", failureCodes] = process.argv.slice(1);
	if (output !== "count" && output !== "model-facts" && output !== "failed-model-code") throw new Error();
	function read(file) {
		if (fs.realpathSync(file) !== file || fs.statSync(file).size > 10_000_000) throw new Error();
		return JSON.parse(fs.readFileSync(file, "utf8"));
	}
	const match = binding => binding.agentId === agentId && binding.conversationId === conversationId &&
		binding.sessionGeneration === Number(generation);
	const bindings = read(path.join(root, "index.json")).sessions.filter(match);
	if (bindings.length !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(bindings[0].ref)) throw new Error();
	const ref = bindings[0].ref;
	const state = read(path.join(root, ref, "state.json"));
	if (!match(state.binding) || state.binding.ref !== ref || state.nativeId !== "paseo:" + ref) throw new Error();
	const turns = state.turns.filter(turn => turn.executionId === executionId);
	if (turns.length !== 1 || turns[0].turnId !== turnId || turns[0].status !== (output === "failed-model-code" ? "failed" : "completed") || turns[0].configVersion !== revision) throw new Error();
	if (output === "failed-model-code") {
		const allowed = new Set(JSON.parse(failureCodes));
		const failed = turns[0].operationFacts.find(fact => fact.kind === "model" &&
			(fact.phase === "failed" || fact.phase === "unknown") && allowed.has(fact.failureCode));
		process.stdout.write(JSON.stringify(failed?.failureCode ?? null));
	} else if (output === "model-facts") {
		if (!Array.isArray(turns[0].operationFacts)) throw new Error();
		process.stdout.write(JSON.stringify(turns[0].operationFacts.filter(fact => fact.kind === "model")));
	} else process.stdout.write("1");
} catch {
	process.exitCode = 1;
}
