import assert from "node:assert/strict";
import { test } from "node:test";
import { installCodexCandidate } from "/opt/paseo/stdio/codex-candidate.mjs";
import { privateDaemonConfig } from "/opt/paseo/config.mjs";
import { createRootLogger } from "/opt/paseo/node_modules/@getpaseo/server/dist/server/server/exports.js";
import { protectPaseoStdioProcess } from "/opt/paseo/stdio/protection.mjs";

test("loads the original Codex client's compaction observer on the protected daemon Node", async () => {
	assert.equal(process.execPath, "/opt/paseo/bin/node");
	assert.ok(process.execArgv.includes("--disable-sigusr1"));
	protectPaseoStdioProcess();
	const config = privateDaemonConfig({
		home: "/run/paseo-stdio",
		socketPath: "/run/paseo-stdio/paseo.sock",
		passwordHash: "test-hash",
		provider: "codex",
		stdioCandidate: true,
		command: ["/opt/codex/bin/codex"],
		env: {},
	});
	const logger = createRootLogger({ log: { level: "silent" } }, {
		paseoHome: config.paseoHome,
		file: false,
	});
	const events = [];
	const observer = await installCodexCandidate(config, logger, (event) => events.push(event));
	assert.equal(config.agentClients.codex.provider, "codex");
	assert.equal(config.agentClients.codex.constructor.name, "CodexAppServerAgentClient");
	observer.arm({ token: "operation", thread: "absent" });
	assert.deepEqual(events, [{ type: "unavailable", token: "operation" }]);
});
