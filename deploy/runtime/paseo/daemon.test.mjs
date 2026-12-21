import assert from "node:assert/strict";
import test from "node:test";
import { privateDaemonConfig } from "./config.mjs";

test("only the bound Pi harness receives its scoped environment", () => {
	const config = privateDaemonConfig({
		home: "/state",
		socketPath: "/run/private/socket",
		passwordHash: "hashed",
		provider: "pi",
		command: [
			"/usr/local/bin/node",
			"/app/node_modules/pi/cli.js",
		],
		env: {
			HOME: "/session/home",
			AGENT_INFRA_PI_MODEL_TOKEN: "scoped",
			AGENT_INFRA_PI_SKILL_READER: "http://127.0.0.1:4000/pi/skill-read",
			AGENT_INFRA_RUNTIME_SERVICE_TOKEN: "host-only",
			PASEO_PASSWORD: "host-only",
		},
	});
	assert.deepEqual(config.providerOverrides.pi.env, {
		HOME: "/session/home",
		AGENT_INFRA_PI_MODEL_TOKEN: "scoped",
		AGENT_INFRA_PI_SKILL_READER: "http://127.0.0.1:4000/pi/skill-read",
	});
	assert.deepEqual(config.auth, { password: "hashed" });
	assert.equal(config.mcpInjectIntoAgents, false);
	assert.equal(config.mcpEnabled, false);
	assert.equal(config.relayEnabled, false);
	assert.equal(config.resumeOnStartup, false);
	assert.deepEqual(config.providerOverrides.pi.paseoTools, { enabled: false });
	assert.equal(config.providerOverrides.codex.enabled, false);
});

test("Codex receives only the Session proxy token and never another provider or Host credential", () => {
	const config = privateDaemonConfig({
		home: "/state", socketPath: "/run/private/socket", passwordHash: "hashed",
		provider: "codex", command: ["/opt/codex/bin/codex"],
		env: { CODEX_HOME: "/session/home", OPENAI_API_KEY: "local-proxy-token", AGENT_INFRA_PI_MODEL_TOKEN: "other-provider", AGENT_INFRA_RUNTIME_SERVICE_TOKEN: "host-only" },
	});
	assert.deepEqual(config.providerOverrides.codex.env, { CODEX_HOME: "/session/home", OPENAI_API_KEY: "local-proxy-token" });
	assert.equal(config.providerOverrides.codex.enabled, true);
	assert.equal(config.idleRuntimeCleanup, false);
	assert.equal(config.providerOverrides.pi.enabled, false);
	assert.equal(config.providerOverrides.claude.enabled, false);
	assert.deepEqual(Object.keys(config.agentProviderSettings), ["codex"]);
});

test("only a selected Pi candidate loads the fixed native MCP and tool selection modules", () => {
	const binding = {
		home: "/state", socketPath: "/run/private/socket", passwordHash: "hashed", provider: "pi",
		command: ["/usr/local/bin/node", "/app/node_modules/pi/cli.js", "--no-tools", "--no-extensions"],
		env: { AGENT_INFRA_PASEO_P3_PI_TOOLS: "must-use-the-original-session-request" },
	};
	assert.deepEqual(privateDaemonConfig(binding).agentProviderSettings.pi.command.argv, binding.command);
	const selected = privateDaemonConfig({ ...binding, stdioCandidate: true }).agentProviderSettings.pi;
	assert.deepEqual(selected.command.argv, [
		...binding.command.filter((arg) => arg !== "--no-tools"), "--no-builtin-tools",
		"--extension", "builtin:mcp", "--extension", "/opt/paseo/stdio/pi-p3-mcp.mjs",
	]);
	assert.deepEqual(selected.env, {});
	assert.throws(() => privateDaemonConfig({ ...binding, stdioCandidate: true,
		command: [...binding.command, "--extension", "/workspace/editable.mjs"],
	}), /RUNTIME_CONFIGURATION_INVALID/);
});

test("Claude receives only its Session Messages proxy environment", () => {
	const config = privateDaemonConfig({
		home: "/state",
		socketPath: "/run/private/socket",
		passwordHash: "hashed",
		provider: "claude",
		model: "routed-claude",
		levels: ["high"],
		appendSystemPrompt: "Use the saved weekly report headings.",
		command: ["/app/node_modules/@anthropic-ai/claude-agent-sdk/cli.js"],
		env: {
			CLAUDE_CONFIG_DIR: "/session/config",
			ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
			ANTHROPIC_AUTH_TOKEN: "local-proxy-token",
			AGENT_INFRA_RUNTIME_SERVICE_TOKEN: "host-only",
		},
	});
	assert.deepEqual(config.providerOverrides.claude.env, {
		CLAUDE_CONFIG_DIR: "/session/config",
		ANTHROPIC_BASE_URL: "http://127.0.0.1:4000",
		ANTHROPIC_AUTH_TOKEN: "local-proxy-token",
	});
	assert.equal(config.providerOverrides.claude.enabled, true);
	assert.equal(config.appendSystemPrompt, "Use the saved weekly report headings.");
	assert.deepEqual(config.providerOverrides.claude.models, [{id:"routed-claude",label:"routed-claude",isDefault:true,thinkingOptions:[{id:"high",label:"high"}]}]);
	assert.equal(config.providerOverrides.pi.enabled, false);
	assert.deepEqual(Object.keys(config.agentProviderSettings), ["claude"]);
});

test("OpenCode runs as the only enabled provider through Generic ACP", () => {
	const command = ["/opt/opencode/bin/opencode", "acp", "--cwd", "/session/workspace"];
	const config = privateDaemonConfig({
		home: "/state",
		socketPath: "/run/private/socket",
		passwordHash: "hashed",
		provider: "agent-infra-opencode",
		command,
		env: { XDG_DATA_HOME: "/session/data", AGENT_INFRA_RUNTIME_SERVICE_TOKEN: "host-only" },
	});
	const selected = config.providerOverrides["agent-infra-opencode"];
	assert.equal(selected.extends, "acp");
	assert.deepEqual(selected.command, command);
	assert.deepEqual(selected.env, { XDG_DATA_HOME: "/session/data" });
	assert.equal(config.providerOverrides.opencode.enabled, false);
	assert.equal(config.providerOverrides.pi.enabled, false);
	assert.equal(selected.paseoTools.enabled, false);
	assert.equal(selected.options.auto_accept, false);
	assert.deepEqual(selected.options.clientCapabilities, {
		terminal: false, fs: { readTextFile: false, writeTextFile: false },
	});
});

test("stdio candidates cannot start the legacy custom ACP provider", () => {
	const binding = {
		home: "/state",
		socketPath: "/run/private/socket",
		passwordHash: "hashed",
		command: ["/opt/opencode/bin/opencode", "acp", "--cwd", "/session/workspace"],
		provider: "agent-infra-opencode",
		env: {},
	};
	assert.throws(() => privateDaemonConfig({ ...binding, stdioCandidate: true }), {
		message: "RUNTIME_CONFIGURATION_INVALID",
	});
	assert.equal(
		privateDaemonConfig(binding).providerOverrides["agent-infra-opencode"].extends,
		"acp",
	);
});

test("the named OpenCode candidate selects the isolated built-in only", () => {
	const binding = {
		home: "/state",
		socketPath: "/run/private/socket",
		passwordHash: "hashed",
		stdioCandidate: true,
		provider: "opencode",
		command: ["/opt/opencode/bin/opencode", "--pure"],
		env: { OPENCODE_SERVER_URL: "http://127.0.0.1:1000", OPENCODE_DISABLE_PROJECT_CONFIG: "true" },
	};
	const config = privateDaemonConfig(binding);
	const selected = config.providerOverrides.opencode;
	assert.equal(selected.extends, undefined);
	assert.deepEqual(selected.command, binding.command);
	assert.deepEqual(selected.env, { OPENCODE_DISABLE_PROJECT_CONFIG: "true" });
	assert.deepEqual(Object.keys(config.providerOverrides).filter(id => config.providerOverrides[id].enabled), ["opencode"]);
	assert.throws(() => privateDaemonConfig({ ...binding, stdioCandidate: undefined }));
	assert.throws(() => privateDaemonConfig({ ...binding, command: [...binding.command, "acp"] }));
});
