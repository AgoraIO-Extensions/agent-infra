// The daemon receives startup data only over its Host-owned pipe. The original
// provider launch was prepared by the Host's bootstrap for this Conversation.
export const openCodeProvider = "agent-infra-opencode";
export const paseoVersion = "0.17.4";

const piEnvironment = new Set([
	"PATH",
	"HOME",
	"TMPDIR",
	"PI_CODING_AGENT_DIR",
	"AGENT_INFRA_PI_WORKSPACE",
	"AGENT_INFRA_PI_MODEL_TOKEN",
	"AGENT_INFRA_PI_BROWSER_MCP_URL",
	"AGENT_INFRA_PI_BROWSER_MCP_TOKEN",
	"AGENT_INFRA_PI_SKILL_READER",
	"AGENT_INFRA_PI_WORKSPACE_READ",
	"AGENT_INFRA_PI_WORKSPACE_FILES",
]);

const codexEnvironment = new Set(["PATH", "HOME", "TMPDIR", "CODEX_HOME", "OPENAI_API_KEY"]);
const claudeEnvironment = new Set([
	"PATH", "HOME", "TMPDIR", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL",
	"ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
	"ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
]);

const openCodeEnvironment = new Set([
	"PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
	"AGENT_INFRA_OPENCODE_MUTATIONS", "AGENT_INFRA_OPENCODE_COMMIT", "AGENT_INFRA_OPENCODE_COMMIT_TOKEN",
	"AGENT_INFRA_OPENCODE_WORKSPACE", "AGENT_INFRA_OPENCODE_READ_ROOT",
	"XDG_STATE_HOME", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DISABLE_PROJECT_CONFIG",
	"OPENCODE_DISABLE_AUTOUPDATE", "OPENCODE_DISABLE_MODELS_FETCH", "OPENCODE_DISABLE_PRUNE",
	"OPENCODE_DISABLE_DEFAULT_PLUGINS", "OPENCODE_DISABLE_EXTERNAL_SKILLS", "OPENCODE_DISABLE_LSP_DOWNLOAD",
]);

export function privateDaemonConfig({
	home,
	socketPath,
	passwordHash,
	provider,
	stdioCandidate,
	command,
	model,
	levels,
	appendSystemPrompt,
	env,
}) {
	const openCode = provider === openCodeProvider;
	const nativeOpenCode = stdioCandidate === true && provider === "opencode";
	const nativePi = stdioCandidate === true && provider === "pi";
	if (
		(stdioCandidate !== undefined && stdioCandidate !== true) ||
		(stdioCandidate && openCode) ||
		(!openCode && !nativeOpenCode && !["pi", "codex", "claude"].includes(provider)) ||
		!passwordHash
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	if (openCode && !(Array.isArray(command) && command.length === 4 &&
		command[0] === "/opt/opencode/bin/opencode" && command[1] === "acp" &&
		command[2] === "--cwd" && typeof command[3] === "string" && command[3].startsWith("/")))
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	if (nativeOpenCode && !(Array.isArray(command) && command.length === 2 &&
		command[0] === "/opt/opencode/bin/opencode" && command[1] === "--pure"))
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	if (nativePi) {
		if (!Array.isArray(command) || !command.includes("--no-extensions") ||
			command.some((value) => /^(--extension(?:=|$)|-e$|--tools(?:=|$))/.test(value)) ||
			Object.hasOwn(env, "AGENT_INFRA_PI_BROWSER_MCP_TOKEN"))
			throw new Error("RUNTIME_CONFIGURATION_INVALID");
		command = [
			...command.filter((value) => value !== "--no-tools" && value !== "--no-builtin-tools"),
			"--no-builtin-tools", "--extension", "builtin:mcp", "--extension", "/opt/paseo/stdio/pi-p3-mcp.mjs",
		];
	}
	const allowedEnvironment = openCode || nativeOpenCode
		? openCodeEnvironment
		: provider === "codex" ? codexEnvironment : provider === "claude" ? claudeEnvironment : piEnvironment;
	const settings = {
		command: { mode: "replace", argv: command },
		env: Object.fromEntries(
			Object.entries(env).filter(([key]) => allowedEnvironment.has(key)),
		),
	};
	return {
		...(provider === "claude" && appendSystemPrompt ? { appendSystemPrompt } : {}),
		listen: socketPath,
		paseoHome: home,
		agentStoragePath: home + "/agents",
		staticDir: home + "/static",
		daemonVersion: paseoVersion,
		corsAllowedOrigins: [],
		auth: { password: passwordHash },
		agentClients: {},
		mcpDebug: false,
		relayEnabled: false,
		relayEnabledMutable: false,
		pluginsEnabled: false,
		webUi: { enabled: false, distDir: null },
		usageEnabled: false,
		browserToolsEnabled: false,
		enableTerminalAgentHooks: false,
		mcpEnabled: false,
		mcpInjectIntoAgents: false,
		resumeOnStartup: false,
		// RuntimeHost owns the Codex process lifetime, including cold recovery after a restart.
		...(provider === "codex" ? { idleRuntimeCleanup: false } : {}),
		providerOverrides: {
			...Object.fromEntries(
				["codex", "claude", "opencode", "copilot", "omp", "pi"].map((id) => [
					id,
					{ enabled: false },
				]),
			),
			[provider]: {
				...(provider === "claude" ? { models: [{ id: model, label: model, isDefault: true, thinkingOptions: levels.map((id) => ({ id, label: id })) }] } : {}),
				...(openCode ? {
					extends: "acp",
					label: "OpenCode",
					options: {
						clientCapabilities: { terminal: false, fs: { readTextFile: false, writeTextFile: false } },
						auto_accept: false,
						supportsMcpServers: false,
					},
				} : {}),
				command,
				env: settings.env,
				enabled: true,
				paseoTools: { enabled: false },
			},
		},
		agentProviderSettings: { [provider]: settings },
	};
}
