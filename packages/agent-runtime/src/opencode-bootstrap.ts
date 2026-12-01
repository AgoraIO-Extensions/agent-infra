import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	type BrowserCapabilityAvailableV1,
	RuntimeModelConfigurationV3Schema,
} from "@agent-infra/contracts/runtime";
import { GenericAcpRuntimeDriver } from "./acp-runtime-driver.js";
import {
	validateModelAccess,
	validateModelEndpoint,
} from "./codex-app-server-bridge.js";
import type {
	RuntimeExternalActionAuthorization,
	RuntimeExternalActionAuthorizationResult,
} from "./driver.js";
import type { DynamicConnectionClientV1 } from "./dynamic-connection.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import {
	nativeShellAvailable,
	nativeShellLauncher,
} from "./native-shell-admission.js";
import {
	openCodeDeploymentReadActions,
	openCodeDeploymentReadPath,
	openCodeDeploymentSkillInstructions,
	openOpenCodeDeploymentSkills,
} from "./opencode-deployment-skills.js";
import {
	supportsProtectedOpenCodeMcpTransport,
	verifyOpenCodeInstallation,
} from "./opencode-installation.js";
import { openOpenCodePaseoRuntime } from "./opencode-paseo.js";
import {
	openCodeFetchAllowed,
	openCodeNativeToolInputAllowed,
	openCodePatchAllowed,
	openCodeToolName,
} from "./opencode-tools.js";
import { deploymentInstructions } from "./paseo-pod.js";
import { piDeploymentFiles } from "./pi-deployment-skills.js";
import { assertProviderRegistration } from "./provider-registry.js";
import { SANDBOX_FILE_INSTRUCTIONS_V1 } from "./sandbox-file-instructions.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";
import type { StandardMcpClientOptions } from "./standard-mcp-client.js";
import {
	workspaceDirectoryAllowed,
	workspaceGlobAllowed,
	workspacePathAllowed,
} from "./workspace-path.js";
import {
	workspaceSnapshotFileAllowed,
	workspaceSnapshotReadRoots,
} from "./workspace-snapshot-path.js";

/**
 * #3226：把平台固定的文件交换说明写到 Conversation 目录 `config/agent-infra/` 下。该目录在
 * 工作区之外，OpenCode 的读写工具只能访问工作区，模型与 Owner 都不能改写。每次启动都在同一
 * 目录先排他写入只读临时文件，再以 rename 原子替换；目录逐级拒绝链接。
 */
export async function writeOpenCodePlatformInstructions(
	configDirectory: string,
	entries: Parameters<typeof openCodeDeploymentSkillInstructions>[0] = [],
) {
	const root = join(configDirectory, "agent-infra");
	await mkdir(root, { recursive: true, mode: 0o700 });
	if ((await realpath(root)) !== root)
		throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	await chmod(root, 0o700);
	const target = join(root, "instructions.md");
	const temporary = join(root, `.instructions-${randomUUID()}.tmp`);
	try {
		await writeFile(
			temporary,
			`${SANDBOX_FILE_INSTRUCTIONS_V1}\nNative websearch uses the fixed anonymous Exa endpoint only when deployment egress permits it. If that endpoint is unavailable, report the capability as unavailable; do not substitute account credentials.\n${openCodeDeploymentSkillInstructions(entries)}`,
			{
				flag: "wx",
				mode: 0o400,
			},
		);
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
	return target;
}

const nativeSkillPromptMaximumLength = 16 * 1024;
const nativeSkillName = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const nativeSkillCommandToken = /^(?:\/|\.\.(?:[\\/]|$))/;
const nativeSkillExternalTarget = /\b[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/\S*/;

function validateOpenCodeNativeSkillParameters(parameters: string) {
	if (
		[...parameters].some((character) => {
			const code = character.codePointAt(0) ?? 0;
			return (
				code <= 0x1f ||
				(code >= 0x7f && code <= 0x9f) ||
				code === 0x2028 ||
				code === 0x2029
			);
		})
	)
		throw new Error("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
	const firstToken = parameters.trim().split(/\s+/)[0] ?? "";
	if (
		nativeSkillCommandToken.test(firstToken) ||
		nativeSkillExternalTarget.test(parameters)
	)
		throw new Error("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
}

/**
 * Map one verified Applied Skill identity to OpenCode's slash command prompt.
 * The Runtime Host has already authenticated the directory, version, digest and
 * grant; this seam intentionally accepts only that identity and bounded opaque
 * parameters, never a caller-selected path, URL or credential.
 */
export function openCodeNativeSkillPrompt(name: string, parameters: string) {
	if (
		!nativeSkillName.test(name) ||
		typeof parameters !== "string" ||
		!parameters.isWellFormed() ||
		name.length + parameters.length + (parameters.length > 0 ? 2 : 1) >
			nativeSkillPromptMaximumLength
	)
		throw new Error("RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED");
	validateOpenCodeNativeSkillParameters(parameters);
	return `/${name}${parameters.length > 0 ? ` ${parameters}` : ""}`;
}

export interface OpenCodeRuntimeOptions {
	readonly paseoCompanion?: true;
	/** Worker-attested owner of the Companion's private conversation workspace. */
	readonly workspaceScope?: string;
	/** Worker-attested Session owning the single read-only project file. */
	readonly deploymentInstructions?: Readonly<{ scope: string; root?: string }>;
	readonly browserCapability?:
		| BrowserCapabilityAvailableV1
		| (() => BrowserCapabilityAvailableV1 | undefined);
	path: string;
	executable: string;
	configVersion: string;
	defaultModelOptionId: string;
	defaultReasoningLevel: string;
	modelOptions: readonly {
		modelOptionId: string;
		model: string;
		reasoningLevels: readonly string[];
		endpoint: string;
		credential?: string;
		authentication: "api-key" | "bearer";
	}[];
	readonly authorizeModelAction?: (
		action: RuntimeExternalActionAuthorization,
	) => Promise<RuntimeExternalActionAuthorizationResult | undefined>;
	readonly authorizeInitialModelAction?: OpenCodeRuntimeOptions["authorizeModelAction"];
	readonly standardConnectionClient?: StandardMcpClientOptions;
	/** §13.5.6 dynamic manual installation; never together with `standardConnectionClient`. */
	readonly dynamicConnectionClient?: DynamicConnectionClientV1;
	/** Deployment-owned Applied Skill root; never selected by a wire request. */
	readonly skillDirectory?: RuntimeFilesystemSkillDirectoryV1;
	readonly authorizeToolAction?: (
		action: RuntimeExternalActionAuthorization,
	) => Promise<RuntimeExternalActionAuthorizationResult | undefined>;
}

/**
 * #3217：OpenCode 的 glob 与 grep（ACP kind 为 search）。`path` 只能在本 Conversation
 * 工作区内；glob 的 `pattern` 与 grep 的 `include` 不能是绝对路径或含 `..`。grep 的
 * `pattern` 是正则表达式，只在含路径分隔符时按 glob 规则检查。
 */
export async function openCodeSearchAllowed(workspace: string, input: unknown) {
	if (!input || typeof input !== "object" || Array.isArray(input)) return false;
	const value = input as Record<string, unknown>;
	if (typeof value.pattern !== "string" || value.pattern.includes("\0"))
		return false;
	if (/[\\/]/.test(value.pattern) && !workspaceGlobAllowed(value.pattern))
		return false;
	if (
		value.include !== undefined &&
		(typeof value.include !== "string" || !workspaceGlobAllowed(value.include))
	)
		return false;
	return (
		value.path === undefined ||
		(typeof value.path === "string" &&
			(await workspaceDirectoryAllowed(
				[workspace],
				resolve(workspace, value.path),
			)))
	);
}

export function resolveOpenCodeSkillHome(
	directory: string,
	skillDirectory?: RuntimeFilesystemSkillDirectoryV1,
) {
	return skillDirectory?.nativeRoot ?? join(directory, "home");
}

/**
 * OpenCode checks `external_directory` in its own permission layer before it
 * asks the ACP host. Keep that rule as narrow as the host-side snapshot
 * authority: only the verified mount and descendants are allowed.
 */
export function openCodeSnapshotPermissionRules(roots: readonly string[]) {
	return Object.fromEntries(
		roots.flatMap((root) => {
			const normalizedRoot = root === "/" ? root : root.replace(/\/+$/, "");
			return [
				[normalizedRoot, "allow"],
				[`${normalizedRoot}/**`, "allow"],
			];
		}),
	);
}

export function validateOpenCodeRuntimeOptions(
	options: OpenCodeRuntimeOptions,
) {
	for (const option of options.modelOptions) {
		if (option.credential === undefined) {
			if (!options.authorizeModelAction)
				throw new Error("RUNTIME_CONFIGURATION_INVALID");
			validateModelEndpoint(option.endpoint);
		} else {
			validateModelAccess({
				endpoint: option.endpoint,
				credential: option.credential,
			});
		}
	}
}

/** Static OpenCode bootstrap for the single Generic ACP driver. */
export async function openOpenCodeRuntime(options: OpenCodeRuntimeOptions) {
	assertProviderRegistration("opencode", "paseo-derived", "generic-acp");
	validateOpenCodeRuntimeOptions(options);
	// OpenCode is admitted only through the reviewed Generic ACP loopback seam.
	// A release without that explicit transport gate must never start with the
	// standard Connection bridge, even if its executable hash is valid.
	if (!supportsProtectedOpenCodeMcpTransport())
		throw new Error("RUNTIME_OPENCODE_MCP_TRANSPORT_UNSUPPORTED");
	try {
		RuntimeModelConfigurationV3Schema.parse({
			configVersion: options.configVersion,
			defaultModelOptionId: options.defaultModelOptionId,
			defaultReasoningLevel: options.defaultReasoningLevel,
			schemaVersion: 3,
			modelOptions: options.modelOptions.map(
				({ credential: _credential, ...option }) => ({
					...option,
					protocol: "anthropic-messages-v1",
					credentialEnvironmentVariable:
						"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_VALIDATED",
				}),
			),
		});
	} catch {
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	}
	await verifyOpenCodeInstallation(options.executable);
	if (options.paseoCompanion) return openOpenCodePaseoRuntime(options);
	return GenericAcpRuntimeDriver.open({
		...options,
		nativeSkillPrompt: openCodeNativeSkillPrompt,
		reuseNativeSession:
			!options.standardConnectionClient && !options.dynamicConnectionClient,
		sandboxReferences: true,
		// #3225：附件物化到 Conversation 工作区并追加清单；ACP image 块需协商
		// promptCapabilities.image，未协商时只给清单。
		workspaceAttachments: true,
		modelOptions: options.modelOptions.map((option) => ({
			modelOptionId: option.modelOptionId,
			nativeModelId: `anthropic/${option.model}`,
			reasoningLevels: option.reasoningLevels,
		})),
		launch: async (
			directory,
			selection,
			admit,
			resolveModelCredential,
			openDiagnosticReceipt,
			sessionScope,
			currentSession,
		) => {
			const option = options.modelOptions.find(
				(option) => option.modelOptionId === selection.modelOptionId,
			);
			if (!option) throw new Error("RUNTIME_CONFIGURATION_INVALID");
			const project = options.deploymentInstructions;
			const scoped =
				project && project.scope === sessionScope ? project : undefined;
			const deployment =
				scoped && sessionScope && options.authorizeToolAction && currentSession
					? await openOpenCodeDeploymentSkills({
							root: scoped.root ?? piDeploymentFiles,
							scope: scoped.scope,
							sessionScope,
							hub: options.skillDirectory,
						})
					: undefined;
			const reads =
				deployment &&
				currentSession &&
				options.authorizeToolAction &&
				deployment.entries.length
					? openCodeDeploymentReadActions(
							deployment,
							currentSession,
							options.authorizeToolAction,
						)
					: undefined;
			const transport = await openRuntimeMessagesTransport({
				...option,
				effort: selection.reasoningLevel,
				admit,
				openDiagnosticReceipt,
				...(reads
					? {
							openRequest: async () => {
								await reads.verifySources();
								return { revalidate: reads.revalidate };
							},
						}
					: {}),
				...(resolveModelCredential
					? { resolveCredential: resolveModelCredential }
					: {}),
				client: "opencode",
			});
			try {
				for (const name of [
					"home",
					"config",
					"data",
					"cache",
					"state",
					"workspace",
					"tmp",
					"workspace/.memory",
				]) {
					const path = join(directory, name);
					await mkdir(path, { recursive: true, mode: 0o700 });
					if ((await realpath(path)) !== path)
						throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				}
				// Configuration is supplied below. A read-only native config directory
				// prevents OpenCode from installing plugin dependencies on every launch.
				const nativeConfig = join(directory, "config", "opencode");
				await mkdir(nativeConfig, { recursive: true, mode: 0o500 });
				if ((await realpath(nativeConfig)) !== nativeConfig)
					throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				await chmod(nativeConfig, 0o500);
				if (
					!(await workspacePathAllowed(
						join(directory, "workspace"),
						join(directory, "workspace/.memory"),
						join(directory, "workspace/.memory/MEMORY.md"),
					))
				)
					throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				// #3226：平台固定的文件交换说明放在工作区外、仅本进程可读的平台目录。
				const platformInstructions = await writeOpenCodePlatformInstructions(
					join(directory, "config"),
				);
				const projectInstructions = scoped
					? await deploymentInstructions(scoped.root)
					: undefined;
				const snapshotRoots = await workspaceSnapshotReadRoots();
				const nativeModel = `anthropic/${option.model}`;
				const shellAvailable = await nativeShellAvailable(
					join(directory, "workspace"),
				);
				const config = {
					...(shellAvailable ? { shell: nativeShellLauncher } : {}),
					model: nativeModel,
					small_model: nativeModel,
					enabled_providers: ["anthropic"],
					provider: {
						anthropic: {
							whitelist: [option.model],
							options: {
								baseURL: `${transport.modelAccess.endpoint}/v1`,
								apiKey: transport.modelAccess.credential,
							},
							models: {
								[option.model]: {
									name: "Configured model",
									reasoning: true,
									variants: Object.fromEntries(
										option.reasoningLevels.map((effort) => [
											effort,
											{ thinking: { type: "adaptive" }, effort },
										]),
									),
								},
							},
						},
					},
					instructions: [
						platformInstructions,
						...(projectInstructions ? [projectInstructions] : []),
						join(directory, "workspace/.memory/MEMORY.md"),
					],
					// The pinned ACP catalog remains visible; path and shell checks happen
					// in authorize instead of a platform-owned tool allowlist.
					permission: {
						"*": "deny",
						external_directory: {
							...openCodeSnapshotPermissionRules(snapshotRoots),
							...Object.fromEntries(
								(deployment?.entries ?? []).map((entry) => [
									join(dirname(entry.path), "*"),
									"allow",
								]),
							),
						},
						read: "ask",
						write: "ask",
						edit: "ask",
						list: "ask",
						apply_patch: "ask",
						glob: "ask",
						grep: "ask",
						webfetch: "ask",
						websearch: "ask",
						todowrite: "ask",
						...(shellAvailable ? { bash: "ask" } : { bash: "deny" }),
					},
					autoupdate: false,
					share: "disabled",
					agent: { title: { disable: true }, summary: { disable: true } },
					formatter: false,
				};
				return {
					command: options.executable,
					args: ["acp", "--cwd", join(directory, "workspace")],
					nativeCommandMode: "opencode",
					permissionInputSource: "announced",
					env: {
						PATH: "/usr/bin:/bin",
						HOME: resolveOpenCodeSkillHome(directory, options.skillDirectory),
						XDG_CONFIG_HOME: join(directory, "config"),
						XDG_DATA_HOME: join(directory, "data"),
						XDG_CACHE_HOME: join(directory, "cache"),
						XDG_STATE_HOME: join(directory, "state"),
						TMPDIR: join(directory, "tmp"),
						...(shellAvailable
							? {
									AGENT_INFRA_NATIVE_SHELL_WORKSPACE: join(
										directory,
										"workspace",
									),
								}
							: {}),
						OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
						OPENCODE_DISABLE_PROJECT_CONFIG: "true",
						OPENCODE_ENABLE_EXA: "true",
						OPENCODE_WEBSEARCH_PROVIDER: "exa",
						OPENCODE_DISABLE_AUTOUPDATE: "true",
						OPENCODE_DISABLE_MODELS_FETCH: "true",
						OPENCODE_DISABLE_PRUNE: "true",
					},
					assertUnambiguousSkill:
						reads?.assertUnambiguous ?? deployment?.assertUnambiguous,
					...(reads
						? {
								preparePrompt: async (commands) => {
									await writeOpenCodePlatformInstructions(
										join(directory, "config"),
										reads.entriesForPrompt(commands),
									);
								},
								finishTool: reads.finishTool,
								authorizeDeploymentRead: async (tool, commands) => {
									const input = tool.rawInput;
									if (
										!input ||
										typeof input !== "object" ||
										!("filePath" in input) ||
										typeof input.filePath !== "string"
									)
										return undefined;
									const path = openCodeDeploymentReadPath(input.filePath);
									if (
										!deployment?.entries.some((entry) => entry.path === path) &&
										!deployment?.entryForReference?.(path)
									)
										return undefined;
									if (
										tool.kind !== "read" ||
										tool.title === "external_directory" ||
										Object.keys(input).some(
											(key) => !["filePath", "offset", "limit"].includes(key),
										)
									)
										return false;
									return reads.allow(tool.toolCallId, path, commands);
								},
							}
						: {}),
					authorize: async (tool) => {
						const identity = openCodeToolName(tool);
						if (tool.title === "external_directory") {
							const input = tool.rawInput;
							const directory =
								input &&
								typeof input === "object" &&
								!Array.isArray(input) &&
								"directory" in input &&
								typeof input.directory === "string"
									? input.directory
									: undefined;
							return (
								directory !== undefined &&
								(await workspaceSnapshotReadRoots()).includes(directory)
							);
						}

						if (identity === "WebSearch")
							return (
								!!tool.rawInput &&
								typeof tool.rawInput === "object" &&
								"query" in tool.rawInput &&
								typeof tool.rawInput.query === "string" &&
								tool.rawInput.query.length <= 8192 &&
								Object.keys(tool.rawInput).every((key) =>
									[
										"query",
										"numResults",
										"livecrawl",
										"type",
										"contextMaxCharacters",
									].includes(key),
								)
							);
						if (identity === "WebFetch")
							return openCodeFetchAllowed(tool.rawInput);
						if (identity === "TodoWrite")
							return (
								!!tool.rawInput &&
								typeof tool.rawInput === "object" &&
								"todos" in tool.rawInput &&
								Array.isArray(tool.rawInput.todos) &&
								tool.rawInput.todos.length <= 100
							);
						if (identity === "ApplyPatch")
							return (
								!!tool.rawInput &&
								typeof tool.rawInput === "object" &&
								"patchText" in tool.rawInput &&
								(await openCodePatchAllowed(
									join(directory, "workspace"),
									tool.rawInput.patchText,
								))
							);
						if (tool.kind === "execute") {
							return (
								shellAvailable &&
								(await nativeShellAvailable(join(directory, "workspace"))) &&
								!!tool.rawInput &&
								typeof tool.rawInput === "object" &&
								"command" in tool.rawInput &&
								typeof tool.rawInput.command === "string"
							);
						}
						if (tool.kind === "search")
							return openCodeSearchAllowed(
								join(directory, "workspace"),
								tool.rawInput,
							);
						if (
							!["read", "edit"].includes(tool.kind ?? "") ||
							!tool.rawInput ||
							typeof tool.rawInput !== "object" ||
							!("filePath" in tool.rawInput) ||
							typeof tool.rawInput.filePath !== "string"
						)
							return openCodeNativeToolInputAllowed(
								join(directory, "workspace"),
								tool.rawInput,
							);
						if (
							tool.kind === "read" &&
							(await workspaceSnapshotFileAllowed(tool.rawInput.filePath))
						)
							return true;
						return workspacePathAllowed(
							join(directory, "workspace"),
							join(directory, "workspace", ".memory"),
							tool.rawInput.filePath,
						);
					},
					beginTurn: () => {
						reads?.beginTurn();
						transport.beginTurn();
					},
					reusable: () => transport.failure() === undefined,
					close: () => transport.close(),
				};
			} catch {
				await transport.close();
				throw new Error("RUNTIME_CONFIGURATION_INVALID");
			}
		},
	});
}
