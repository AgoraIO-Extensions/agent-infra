// Executed inside the original SDK Pod. Only requested model facts may leave its journal.
const fs = require("node:fs");
const path = require("node:path");
try {
	const [root, agentId, conversationId, generation, executionId, turnId, revision, output = "count"] = process.argv.slice(1);
	if (output !== "count" && output !== "model-facts" && output !== "report-sha256") throw new Error();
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
	if (turns.length !== 1 || turns[0].turnId !== turnId || turns[0].status !== "completed" || turns[0].configVersion !== revision) throw new Error();
	if (output === "report-sha256") {
		const report = path.join('/var/lib/pi-workspaces',ref,'workspace','report.txt');
		const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
		if (fs.realpathSync(report) !== report || turns[0].resultPublication?.plan?.settled !== true) throw new Error();
		const fd = fs.openSync(report,flags);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 65536) throw new Error();
			const data = Buffer.alloc(stat.size + 1);
			if (fs.readSync(fd,data,0,data.length,0) !== stat.size) throw new Error();
			process.stdout.write(require('node:crypto').createHash('sha256').update(data.subarray(0,stat.size)).digest('hex'));
		} finally { fs.closeSync(fd); }
	} else if (output === "model-facts") {
		if (!Array.isArray(turns[0].operationFacts)) throw new Error();
		process.stdout.write(JSON.stringify(turns[0].operationFacts.filter(fact => fact.kind === "model")));
	} else process.stdout.write("1");
} catch {
	process.exitCode = 1;
}
