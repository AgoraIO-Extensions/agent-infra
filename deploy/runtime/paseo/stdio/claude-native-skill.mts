import { createRequire, findPackageJSON } from "node:module";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

type P3Config = Pick<typeof import("./p3-launch.mjs"),
	"isPaseoP3StdioDeclaration" | "paseoP3ServerName" | "paseoP3StdioDeclaration" | "paseoP3ToolAlias">;

type Parameter = "format=brief" | "format=bullets";
type Permit = {
	token: string;
	nativeSessionId: string;
	parameter: Parameter;
	expiresAt: number;
};
type Event =
	| {
			type:
				| "claude-skill-armed"
				| "claude-skill-unavailable"
				| "claude-skill-sent";
			token: string;
	  }
	| {
			type: "claude-skill-accepted";
			token: string;
			nativeSessionId: string;
			requestId: string;
	  };
type Message = {
	type: string;
	uuid?: string;
	session_id?: string;
	parent_tool_use_id?: string | null;
	isReplay?: true;
	message?: { role: string; content: unknown };
};
type Query = AsyncIterable<Message> & {
	supportedCommands(): Promise<readonly { name: string }[]>;
};
type QueryInput = {
	prompt: AsyncIterable<Message> | string;
	options: Record<string, unknown>;
};
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const unavailable = () => new Error("RUNTIME_PASEO_CLAUDE_SKILL_UNPROVEN");

function text(message: Message) {
	if (
		message.type !== "user" ||
		message.parent_tool_use_id !== null ||
		message.message?.role !== "user"
	)
		return;
	const content = message.message.content;
	if (typeof content === "string") return content;
	if (
		!Array.isArray(content) ||
		content.length !== 1 ||
		content[0]?.type !== "text"
	)
		return;
	if (typeof content[0].text === "string") return content[0].text;
}

export function protectClaudeNativeSkills(
	name: string,
	workspace: string,
	project: string,
	query: (input: QueryInput) => Query,
	publish: (event: Event) => void,
	p3Config?: P3Config,
) {
	let pending:
		| { permit: Permit; requestId?: string; accepted?: true }
		| undefined;
	let revoked = false;
	return {
		arm(permit: Permit) {
			if (
				pending ||
				revoked ||
				!identifier.test(permit.token) ||
				!identifier.test(permit.nativeSessionId) ||
				!Number.isSafeInteger(permit.expiresAt) ||
				permit.expiresAt <= Date.now() ||
				(permit.parameter !== "format=brief" &&
					permit.parameter !== "format=bullets")
			) {
				publish({ type: "claude-skill-unavailable", token: permit.token });
				return;
			}
			pending = { permit };
			publish({ type: "claude-skill-armed", token: permit.token });
		},
		disarm(token: string) {
			if (pending?.permit.token !== token) return;
			revoked = !pending.accepted;
			pending = undefined;
		},
		queryFactory(input: QueryInput) {
			if (input.options.cwd !== workspace || typeof input.prompt === "string")
				throw unavailable();
			const origin = input.prompt;
			let submission: typeof pending;
			const prompt = {
				async *[Symbol.asyncIterator]() {
					for await (const frame of origin) {
						if (revoked) throw unavailable();
						const value = text(frame);
						const current = pending;
						if (
							current ||
							(value?.trimStart().startsWith("/") && value !== "/compact")
						) {
							if (
								!current ||
								current.requestId ||
								typeof frame.uuid !== "string" ||
								!identifier.test(frame.uuid) ||
								frame.session_id !== current.permit.nativeSessionId ||
								value !== `/${name} ${current.permit.parameter}` ||
								Date.now() >= current.permit.expiresAt
							)
								throw unavailable();
							const commands = await native.supportedCommands();
							if (
								commands.length > 128 ||
								commands.filter((entry) => entry.name === name).length !== 1 ||
								pending !== current ||
								current.requestId ||
								Date.now() >= current.permit.expiresAt
							)
								throw unavailable();
							current.requestId = frame.uuid;
							submission = current;
							publish({
								type: "claude-skill-sent",
								token: current.permit.token,
							});
						}
						yield frame;
					}
				},
			};
			const servers = input.options.mcpServers;
			const p3 = p3Config?.isPaseoP3StdioDeclaration(servers) ? p3Config : undefined;
			if (p3Config && servers && typeof servers === "object" && Object.hasOwn(servers, p3Config.paseoP3ServerName) && !p3)
				throw unavailable();
			const prefix = `mcp__${p3?.paseoP3ServerName}__`;
			const allowed = p3 && Array.isArray(input.options.allowedTools) ? input.options.allowedTools.filter((name) =>
				typeof name === "string" && name.startsWith(prefix) && p3.paseoP3ToolAlias.test(name.slice(prefix.length)),
			) : [];
			const native = query({
				prompt,
				options: {
					...input.options,
					mcpServers: p3?.paseoP3StdioDeclaration() ?? {},
					...(p3 && { strictMcpConfig: true, tools: [], allowedTools: allowed }),
					additionalDirectories: [project],
					plugins: [],
					settingSources: ["project"],
					extraArgs: {
						"setting-sources": "project",
						"replay-user-messages": null,
					},
				},
			});
			return new Proxy(native, {
				get(target, key) {
					if (key === Symbol.asyncIterator) {
						return async function* () {
							for await (const frame of target) {
								const accepted = submission;
								if (
									accepted &&
									pending === accepted &&
									!accepted.accepted &&
									frame.isReplay === true &&
									frame.session_id === accepted.permit.nativeSessionId &&
									frame.uuid === accepted.requestId &&
									frame.uuid &&
									text(frame) ===
										[
											`<command-message>${name}</command-message>`,
											`<command-name>/${name}</command-name>`,
											`<command-args>${accepted.permit.parameter}</command-args>`,
										].join("\n")
								) {
									accepted.accepted = true;
									publish({
										type: "claude-skill-accepted",
										token: accepted.permit.token,
										nativeSessionId: frame.session_id,
										requestId: frame.uuid,
									});
								}
								yield frame;
							}
						};
					}
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
}

export async function installClaudeFixedSkill(
	config: {
		agentProviderSettings: {
			claude: { command: { mode: string; argv: string[] } };
		};
		agentClients: Record<string, unknown>;
	},
	workspace: string,
	project: string,
	name: string,
	logger: unknown,
	publish: (event: Event) => void,
) {
	const server = new URL("./", import.meta.resolve("@getpaseo/server"));
	const provider = new URL("agent/providers/claude/agent.js", server);
	const sdkPackage = "@anthropic-ai/claude-agent-sdk";
	const sdk = findPackageJSON(sdkPackage, provider);
	if (!sdk || JSON.parse(await readFile(sdk, "utf8")).version !== "0.3.326")
		throw unavailable();
	const [{ ClaudeAgentClient }, { query }, p3Config] = await Promise.all([
		import(provider.href),
		import(pathToFileURL(createRequire(provider).resolve(sdkPackage)).href),
		import("./p3-launch.mjs"),
	]);
	const settings = config.agentProviderSettings.claude;
	const args = settings.command.argv;
	if (
		settings.command.mode !== "replace" ||
		args.length !== 4 ||
		args[1] !== "--bare" ||
		args[2] !== "--strict-mcp-config" ||
		args[3] !== "--tools="
	)
		throw unavailable();
	const skill = protectClaudeNativeSkills(
		name,
		workspace,
		project,
		query,
		publish,
		p3Config,
	);
	config.agentClients.claude = new ClaudeAgentClient({
		logger,
		runtimeSettings: settings,
		queryFactory: skill.queryFactory,
	});
	return skill;
}
