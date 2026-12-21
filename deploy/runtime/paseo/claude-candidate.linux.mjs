import assert from "node:assert/strict";
import { test } from "node:test";
import { createRootLogger } from "/opt/paseo/node_modules/@getpaseo/server/dist/server/server/exports.js";
import { privateDaemonConfig } from "/opt/paseo/config.mjs";
import { installClaudeFixedSkill } from "/opt/paseo/stdio/claude-native-skill.mjs";
import { protectPaseoStdioProcess } from "/opt/paseo/stdio/protection.mjs";

test("the protected daemon loads the Claude provider's pinned query SDK", async () => {
	assert.equal(process.execPath, "/opt/paseo/bin/node");
	assert.ok(process.execArgv.includes("--disable-sigusr1"));
	protectPaseoStdioProcess();
	const config = privateDaemonConfig({
		home: "/run/paseo-stdio",
		socketPath: "/run/paseo-stdio/paseo.sock",
		passwordHash: "test-hash",
		provider: "claude",
		stdioCandidate: true,
		command: ["/unused/claude", "--bare", "--strict-mcp-config", "--tools="],
		model: "claude-sonnet-4-6",
		levels: ["low"],
		env: {},
	});
	const logger = createRootLogger({ log: { level: "silent" } }, {
		paseoHome: config.paseoHome,
		file: false,
	});
	await installClaudeFixedSkill(
		config,
		"/opt/paseo/claude-skill-workspace",
		"/opt/paseo/claude-fixed-skill",
		"connection-result",
		logger,
		() => {},
	);
	assert.equal(config.agentClients.claude.provider, "claude");
	assert.equal(config.agentClients.claude.constructor.name, "ClaudeAgentClient");
});
