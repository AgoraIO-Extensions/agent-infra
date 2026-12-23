// Local JSON service boundary. No network and no host kubeconfig.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { service } from "./pilot-service.mjs";

const [command, ...argv] = process.argv.slice(2);
const file = join(process.env.HOME, "service.json");
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state));
if (command === "helm") {
	assert.equal(Object.hasOwn(process.env, "PILOT_INPUT_PLAN"), false);
	assert.ok(!JSON.stringify(process.env).includes("/pilot-reader"));
	assert.ok(!JSON.stringify(argv).includes("pilot-input-"));
	state.trace.push(`helm ${argv[0]}`);
	save();
	process.exit(1);
}
assert.equal(command, "kubectl");
const installing = argv.includes("--request-timeout=30s");
const args = argv.slice(installing ? (argv.includes("--server") ? 7 : 3) : 2);
assert.equal(argv[0], "--kubeconfig");
const client = installing
	? "writer"
	: argv[1].endsWith("/pilot-reader")
		? "reader"
		: "ordinary";
if (client === "reader") {
	for (const name of [
		"KUBECONFIG",
		"AGENT_INFRA_KUBECONFIG",
		"ACTIONS_ID_TOKEN_REQUEST_TOKEN",
		"ACTIONS_ID_TOKEN_REQUEST_URL",
	])
		assert.equal(process.env[name], undefined);
	const config = JSON.parse(readFileSync(argv[1], "utf8"));
	assert.equal(
		config.users[0].user["client-certificate"],
		"/etc/agent-infra/pilot-reader/tls.crt",
	);
	assert.equal(config.users[0].user.exec, undefined);
	assert.equal(config.users[0].user.as, undefined);
}
const before = state.trace.length;
const result = service(
	state,
	client,
	args,
	args.includes("-") ? readFileSync(0, "utf8") : undefined,
);
if (state.trace.length !== before) save();
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.status;
