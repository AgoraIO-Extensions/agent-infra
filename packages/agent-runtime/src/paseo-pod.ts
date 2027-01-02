import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import {
	lstat,
	mkdir,
	mkdtemp,
	open,
	opendir,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PaseoStdioSourceCommitV1Schema } from "@agent-infra/contracts/runtime";
import type { PaseoAgentConfig } from "@getpaseo/client";
import { z } from "zod";
import { verifyClaudeInstallation } from "./claude-installation.js";
import { verifyCodexPilotInstallation } from "./codex-installation.js";
import {
	codexModelToolConfig,
	codexSessionMemoryConfig,
} from "./codex-session-config.js";
import { spawnNativeProcess } from "./native-process.js";
import { verifyOpenCodeInstallation } from "./opencode-installation.js";
import { openPaseoCodexCompactionChannel } from "./paseo-codex-compaction.js";
import { verifyPaseoFixedSkill } from "./paseo-fixed-skill.js";
import {
	bridgePaseoPodConnectionV1,
	listenPaseoPodConnectionV1,
	openCodePaseoConnectionTool,
	type PaseoPodConnectionPeer,
	paseoPodConnectionAlias,
} from "./paseo-pod-connection.js";
import { openPaseoSkillChannel } from "./paseo-skill-observation.js";
import {
	piDeploymentFiles,
	piSkillFolderName,
} from "./pi-deployment-skills.js";
import { verifyPiInstallation } from "./pi-installation.js";
import {
	type PiPaseoBrowserPermit,
	piPaseoBrowserLaunch,
	piPaseoBrowserOperations,
	piPaseoBrowserTools,
} from "./pi-paseo-browser.js";
import { supportsPaseoSessionBrowser } from "./provider-registry.js";

export const piPodPaths = {
	requests: "/run/pi-requests",
	codexSkills: "/run/codex-skill-catalog",
	sockets: "/run/pi-sockets",
	workspaces: "/var/lib/pi-workspaces",
	state: "/var/lib/pi-state",
} as const;
const port = 37651;
const level = z.enum(["low", "medium", "high", "xhigh", "max"]);
const requestSchema = z.strictObject({
	sessionRef: z.uuid(),
	pilotCodexSession: z.literal(true).optional(),
	workspaceSummary: z.literal(true).optional(),
	stdioCandidate: z.literal(true).optional(),
	paseoFixedSkillSource: PaseoStdioSourceCommitV1Schema.optional(),
	paseoConnection: z
		.strictObject({
			sourceCommit: PaseoStdioSourceCommitV1Schema,
			alias: z.string().regex(paseoPodConnectionAlias),
		})
		.optional(),
	model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/),
	effort: level,
	levels: z.array(level).min(1).max(5),
	textOnly: z.literal(true).optional(),
	browser: z
		.strictObject({
			port: z.number().int().min(1).max(65535),
			token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
			operations: z
				.array(z.enum(piPaseoBrowserOperations))
				.min(1)
				.max(piPaseoBrowserOperations.length),
		})
		.optional(),
	codexSkills: z.literal(true).optional(),
	piSkills: z.literal(true).optional(),
	piWorkspaceRead: z.literal(true).optional(),
	piWorkspaceFiles: z.literal(true).optional(),
	openCodeSkills: z.literal(true).optional(),
	openCodeWorkspaceRead: z.literal(true).optional(),
	proxyPort: z.number().int().min(1).max(65535),
	proxyToken: z.string().regex(/^(?:[a-f0-9]{64}|[A-Za-z0-9_-]{43})$/),
	password: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const failure = () => new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
export const paseoClaudeSkillWorkspace = "/opt/paseo/claude-skill-workspace";

export function parsePaseoPodPermit(
	template: "pi" | "claude" | "codex" | "opencode",
	raw: unknown,
) {
	const permit = requestSchema.parse(raw);
	if (
		!permit.levels.includes(permit.effort) ||
		(permit.pilotCodexSession &&
			(template !== "codex" ||
				permit.stdioCandidate ||
				permit.paseoConnection ||
				permit.paseoFixedSkillSource)) ||
		(permit.workspaceSummary && !permit.pilotCodexSession) ||
		(permit.paseoConnection &&
			(!permit.stdioCandidate ||
				permit.browser ||
				permit.codexSkills ||
				permit.openCodeSkills ||
				permit.openCodeWorkspaceRead ||
				permit.piSkills ||
				permit.piWorkspaceRead ||
				permit.piWorkspaceFiles ||
				(permit.paseoFixedSkillSource &&
					permit.paseoFixedSkillSource !==
						permit.paseoConnection.sourceCommit))) ||
		(permit.paseoFixedSkillSource &&
			(!permit.stdioCandidate ||
				(template === "claude" && permit.browser) ||
				(template === "codex" && permit.codexSkills) ||
				permit.piSkills ||
				permit.openCodeSkills)) ||
		(permit.stdioCandidate &&
			template === "opencode" &&
			(!permit.textOnly ||
				permit.openCodeSkills ||
				permit.openCodeWorkspaceRead)) ||
		(permit.openCodeWorkspaceRead &&
			(template !== "opencode" || !permit.openCodeSkills || permit.textOnly)) ||
		(permit.codexSkills && (template !== "codex" || permit.textOnly)) ||
		(permit.browser &&
			(!supportsPaseoSessionBrowser(template) || permit.textOnly))
	)
		throw failure();
	return permit;
}
const paseoP3LaunchModule = "/opt/paseo/stdio/p3-launch.mjs";
type PaseoP3Launch = {
	paseoP3StdioDeclaration(): NonNullable<PaseoAgentConfig["mcpServers"]>;
	paseoP3PiToolEnvironment(aliases: readonly string[]): Record<string, string>;
	preparePaseoP3StdioLaunch(options: {
		originalPermit: AbortSignal;
		originalControl: Socket;
		sourceRevision: string;
		assertProtectedLayout(): Promise<boolean>;
		onPeer(peer: PaseoPodConnectionPeer): Promise<void>;
	}): Promise<{ close(): void; closed: Promise<void> }>;
};

function fixedPaseoP3Launch(): PaseoP3Launch {
	return createRequire(import.meta.url)(paseoP3LaunchModule);
}

const textFlags = [
	"--no-extensions",
	"--no-skills",
	"--no-prompt-templates",
	"--no-themes",
	"--no-context-files",
];

async function directory(path: string) {
	await mkdir(path, { mode: 0o700, recursive: true });
	if ((await realpath(path)) !== path || !(await lstat(path)).isDirectory())
		throw failure();
	return path;
}

export async function deploymentInstructions(
	root = piDeploymentFiles,
	name: "AGENTS.md" | "CLAUDE.md" = "AGENTS.md",
) {
	const path = join(root, name);
	try {
		return (await lstat(path)).isFile() ? path : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function fetchPiSkillFolders(endpoint: string, token: string) {
	return fetchSkillFolders(endpoint, token, "pi", piSkillFolderName);
}

async function fetchOpenCodeSkillFolders(endpoint: string, token: string) {
	// The fixed external_directory patterns interpolate one folder name each.
	return fetchSkillFolders(
		endpoint,
		token,
		"opencode",
		/^(?!\.{1,2}$)[^/\\*?[\]{}\p{Cc}]+$/u,
	);
}

async function fetchSkillFolders(
	endpoint: string,
	token: string,
	provider: string,
	pattern: RegExp,
) {
	const response = await fetch(`${endpoint}/${provider}/skills`, {
		headers: { "x-api-key": token },
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) throw failure();
	return z.array(z.string().regex(pattern)).parse(await response.json());
}

export async function piPodArguments(
	folders: readonly string[] = [],
	root = piDeploymentFiles,
	workspaceRead = false,
	browserArgs?: readonly string[],
) {
	const instructions = await deploymentInstructions(root);
	return [
		...(browserArgs ??
			(folders.length || workspaceRead
				? ["--no-builtin-tools"]
				: ["--no-tools"])),
		...(folders.length || workspaceRead
			? [
					"--extension",
					fileURLToPath(new URL("../dist/pi-skill-read.mjs", import.meta.url)),
				]
			: []),
		...textFlags,
		...folders.flatMap((folder) => [
			"--skill",
			join(root, ".agents", "skills", folder, "SKILL.md"),
		]),
		...(instructions ? ["--append-system-prompt", instructions] : []),
	];
}

/** The private daemon can see only the Host-selected leaves in its separate, read-only catalog volume. */
export async function selectCodexSkillRoot(
	home: string,
	selected: string | undefined,
	catalog: string,
	workspaceSummary?: boolean,
) {
	const parent = join(home, ".agents", "skills");
	const link = join(parent, "agent-infra-deployment");
	const allowed = (path: string) =>
		dirname(path) === catalog &&
		z.uuid().safeParse(basename(path, ".codex-skills")).success &&
		path.endsWith(".codex-skills");
	if (selected && !allowed(selected)) throw failure();
	const existing = await lstat(link).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!selected && !existing && workspaceSummary === undefined) return;
	await directory(join(home, ".agents"));
	await directory(parent);
	if (existing) {
		if (!existing.isSymbolicLink() || !allowed(await readlink(link))) {
			if (selected || workspaceSummary !== undefined) throw failure();
			return;
		}
		await rm(link);
	}
	if (selected) await symlink(selected, link, "dir");
	if (workspaceSummary === undefined) return;
	// The native home survives a daemon restart. Never inherit an expired
	// package selection or replace a file of unknown origin.
	const path = join(parent, "workspace-summary");
	const target = "/opt/codex/agent-infra-skills/workspace-summary";
	const current = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (
		(await readdir(parent)).some(
			(name) =>
				name !== "workspace-summary" &&
				!(selected && name === "agent-infra-deployment"),
		)
	)
		throw failure();
	if (current) {
		if (!current.isSymbolicLink() || (await readlink(path)) !== target)
			throw failure();
		if (!workspaceSummary) await rm(path);
	} else if (workspaceSummary) await symlink(target, path, "dir");
}

export async function codexPodConfig(
	textOnly: boolean,
	root = piDeploymentFiles,
) {
	const instructions = textOnly
		? undefined
		: await deploymentInstructions(root);
	return {
		...codexModelToolConfig,
		...(textOnly
			? { "features.memories": false, "skills.bundled.enabled": false }
			: {
					...codexSessionMemoryConfig,
					// Capture login profiles from the same filtered environment as ordinary commands.
					"features.shell_snapshot_v2": true,
					"shell_environment_policy.inherit": "core",
				}),
		...(instructions ? { project_doc_fallback_filenames: [instructions] } : {}),
	};
}

export async function claudePodBrowserLaunch(
	browser: PiPaseoBrowserPermit,
	configPath: string,
) {
	const server = {
		type: "http",
		url: `http://127.0.0.1:${browser.port}/mcp`,
		headers: { Authorization: `Bearer ${browser.token}` },
	};
	await writeFile(
		configPath,
		JSON.stringify({ mcpServers: { "agent-infra-browser": server } }),
		{ mode: 0o400, flag: "wx" },
	);
	return [
		"--bare",
		"--setting-sources=",
		"--strict-mcp-config",
		"--tools=",
		"--mcp-config",
		configPath,
		"--allowedTools",
		piPaseoBrowserTools(browser.operations).join(","),
	];
}

export async function claudePodPrompt(root = piDeploymentFiles) {
	const path = await deploymentInstructions(root, "CLAUDE.md");
	return path ? await readFile(path, "utf8") : undefined;
}

export function openCodeBrowserToolNames(permit: PiPaseoBrowserPermit) {
	return [
		...permit.operations.map((operation) => `browser_browser_${operation}`),
		"browser_write_report",
	];
}

// OpenCode 1.19 selects apply_patch from the API model ID. Workspace mutations
// use only its single-file Write and Edit tools and their authorized commit path.
export function openCodeWorkspaceApiModel(model: string) {
	return model.includes("gpt-") &&
		!model.includes("oss") &&
		!model.includes("gpt-4")
		? "platform-workspace-model"
		: undefined;
}

export async function openCodePodConfig(
	permit: Pick<
		z.infer<typeof requestSchema>,
		"model" | "proxyToken" | "levels"
	> & {
		readonly browser?: PiPaseoBrowserPermit;
		readonly textOnly?: true;
		readonly paseoConnection?: Pick<
			NonNullable<z.infer<typeof requestSchema>["paseoConnection"]>,
			"alias"
		>;
	},
	endpoint: string,
	root = piDeploymentFiles,
	skills?: { folders: readonly string[]; instructions: string },
	workspaceReadRoot?: string,
	mutations?: string,
	includeTodoWrite = false,
) {
	const instructions = await deploymentInstructions(root);
	const files = [instructions, skills?.instructions].filter(
		(file): file is string => file !== undefined,
	);
	const modelId = `anthropic/${permit.model}`;
	const apiModel = mutations
		? openCodeWorkspaceApiModel(permit.model)
		: undefined;
	const browserTools = permit.browser
		? openCodeBrowserToolNames(permit.browser)
		: [];
	const connectionTool =
		permit.paseoConnection &&
		openCodePaseoConnectionTool(permit.paseoConnection.alias);

	return {
		...(files.length ? { instructions: files } : {}),
		...(workspaceReadRoot
			? {
					plugin: [
						new URL(
							"../dist/opencode-workspace-read-plugin.mjs",
							import.meta.url,
						).href,
					],
				}
			: {}),
		model: modelId,
		small_model: modelId,
		enabled_providers: ["anthropic"],
		provider: {
			anthropic: {
				whitelist: [permit.model],
				options: { baseURL: `${endpoint}/v1`, apiKey: permit.proxyToken },
				models: {
					[permit.model]: {
						...(apiModel ? { id: apiModel } : {}),
						name: "Configured model",
						reasoning: true,
						variants: Object.fromEntries(
							permit.levels.map((effort) => [
								effort,
								{ thinking: { type: "adaptive" }, effort },
							]),
						),
					},
				},
			},
		},
		...(permit.browser
			? {
					mcp: {
						browser: {
							type: "remote",
							url: `http://127.0.0.1:${permit.browser.port}/mcp`,
							headers: { Authorization: `Bearer ${permit.browser.token}` },
							oauth: false,
						},
					},
				}
			: {}),
		tools: {
			"*": false,
			...(includeTodoWrite && !permit.textOnly ? { todowrite: true } : {}),
			...Object.fromEntries(browserTools.map((name) => [name, true])),
			...(connectionTool && { [connectionTool]: true }),
			...(skills ? { read: true } : {}),
			...(mutations ? { write: true, edit: true } : {}),
		},
		permission: {
			"*": "deny",
			...(includeTodoWrite && !permit.textOnly ? { todowrite: "ask" } : {}),
			...Object.fromEntries(browserTools.map((name) => [name, "allow"])),
			...(connectionTool && { [connectionTool]: "ask" }),
			...(skills
				? {
						read: "ask",
						...(mutations ? { edit: "ask" } : {}),
						external_directory: {
							"*": "deny",
							...(mutations ? { [join(mutations, "**")]: "allow" } : {}),
							...(workspaceReadRoot
								? { [join(workspaceReadRoot, "**")]: "allow" }
								: {}),
							...Object.fromEntries(
								skills.folders.map((folder) => [
									join(root, ".agents", "skills", folder, "*"),
									"allow",
								]),
							),
						},
					}
				: {}),
		},
		autoupdate: false,
		share: "disabled",
		agent: { title: { disable: true }, summary: { disable: true } },
		formatter: false,
	};
}

// Fixed-size frames on a Pod-loopback connection. Grant material never goes on this channel.
async function frame(
	socket: Socket,
	length: number,
	timeout: number,
): Promise<Buffer> {
	const signal = AbortSignal.timeout(timeout);
	for (;;) {
		if (socket.destroyed || socket.readableEnded) throw failure();
		if (socket.readableLength > length) throw failure();
		const value = socket.read(length) as Buffer | null;
		if (value !== null) return value;
		await new Promise<void>((resolve, reject) => {
			const stop = () => {
				socket.off("readable", ready);
				socket.off("close", lost);
				socket.off("end", lost);
				signal.removeEventListener("abort", lost);
			};
			const ready = () => {
				stop();
				resolve();
			};
			const lost = () => {
				stop();
				reject(failure());
			};
			socket.once("readable", ready);
			socket.once("close", lost);
			socket.once("end", lost);
			signal.addEventListener("abort", lost, { once: true });
			if (signal.aborted) lost();
		});
	}
}

/** The companion never received a launch permit. Recovery of the original reference can be retried. */
export class PiCompanionNotReady extends Error {
	constructor() {
		super("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
	}
}

// Retrying a connection is safe only before any permit exists or native launch is requested.
async function connectIdleCompanion() {
	const deadline = performance.now() + 30_000;
	while (performance.now() < deadline) {
		const socket = createConnection({ host: "127.0.0.1", port });
		socket.on("error", () => socket.destroy());
		try {
			await once(socket, "connect", { signal: AbortSignal.timeout(2000) });
			socket.write("L");
			const nonce = (await frame(socket, 36, 3000)).toString();
			if (!z.uuid().safeParse(nonce).success) throw failure();
			return { socket, nonce };
		} catch {
			socket.destroy();
			await delay(150);
		}
	}
	throw new PiCompanionNotReady();
}

export async function openPiPodDaemon(input: {
	paseoConnection?: {
		sourceCommit: string;
		alias: string;
		onPeer(peer: PaseoPodConnectionPeer): void | Promise<void>;
	};
	stdioCandidate?: true;
	pilotCodexSession?: true;
	workspaceSummary?: true;
	paseoFixedSkill?: {
		provider: "codex" | "claude" | "pi" | "opencode";
		sourceCommit: string;
	};
	observeCodexCompaction?: true;
	textOnly?: boolean;
	browser?: PiPaseoBrowserPermit;
	codexSkills?: {
		readonly ownerEntries: readonly { readonly path: string }[];
		readonly conflictingNames: readonly string[];
	};
	piSkills?: boolean;
	piWorkspaceRead?: boolean;
	piWorkspaceFiles?: boolean;
	openCodeSkills?: boolean;
	openCodeWorkspaceRead?: boolean;
	sessionRef: string;
	model: string;
	effort: string;
	levels: readonly string[];
	endpoint: string;
	proxyToken: string;
}) {
	const endpoint = new URL(input.endpoint);
	if (endpoint.href !== `http://127.0.0.1:${endpoint.port}/`) throw failure();
	const password = randomBytes(32).toString("base64url");
	const permit = requestSchema.parse({
		sessionRef: input.sessionRef,
		...(input.pilotCodexSession && { pilotCodexSession: true }),
		...(input.workspaceSummary && { workspaceSummary: true }),
		...(input.stdioCandidate && { stdioCandidate: true }),
		...(input.paseoConnection && {
			paseoConnection: {
				sourceCommit: input.paseoConnection.sourceCommit,
				alias: input.paseoConnection.alias,
			},
		}),
		...(input.paseoFixedSkill && {
			paseoFixedSkillSource: input.paseoFixedSkill.sourceCommit,
		}),
		model: input.model,
		effort: input.effort,
		levels: input.levels,
		...(input.textOnly ? { textOnly: true } : {}),
		...(input.browser ? { browser: input.browser } : {}),
		...(input.codexSkills ? { codexSkills: true } : {}),
		...(input.piSkills ? { piSkills: true } : {}),
		...(input.piWorkspaceRead ? { piWorkspaceRead: true } : {}),
		...(input.piWorkspaceFiles ? { piWorkspaceFiles: true } : {}),
		...(input.openCodeSkills ? { openCodeSkills: true } : {}),
		...(input.openCodeWorkspaceRead ? { openCodeWorkspaceRead: true } : {}),
		proxyPort: Number(endpoint.port),
		proxyToken: input.proxyToken,
		password,
	});
	if (!permit.levels.includes(permit.effort)) throw failure();
	const { socket, nonce } = await connectIdleCompanion();
	const exited = new Promise<void>((resolve) => socket.once("close", resolve));
	let ownedPermit: string | undefined;
	const connectionPermit = new AbortController();
	let relay: Awaited<ReturnType<typeof listenPaseoPodConnectionV1>> | undefined;
	let retiring = false;
	const instructions = join(piPodPaths.requests, nonce + ".skills.md");
	let ownsInstructions = false;
	const codexDirectory = join(piPodPaths.codexSkills, nonce + ".codex-skills");
	let ownsCodexDirectory = false;
	const clearCodexDirectory = async () => {
		if (ownsCodexDirectory)
			await rm(codexDirectory, { recursive: true, force: true });
	};
	try {
		if (input.codexSkills) {
			await mkdir(codexDirectory, { mode: 0o700 });
			ownsCodexDirectory = true;
			for (const [index, entry] of input.codexSkills.ownerEntries.entries()) {
				await symlink(
					dirname(entry.path),
					join(codexDirectory, String(index)),
					"dir",
				);
			}
			await writeFile(
				join(codexDirectory, "conflicts.json"),
				JSON.stringify(input.codexSkills.conflictingNames),
				{ mode: 0o400, flag: "wx" },
			);
		}
		if (permit.openCodeSkills) {
			await writeFile(instructions, "", { mode: 0o400, flag: "wx" });
			ownsInstructions = true;
		}
		const p3Launch = input.paseoConnection && fixedPaseoP3Launch();
		if (input.paseoConnection) {
			if (socket.destroyed || socket.readableEnded) throw failure();
			socket.once("end", () => connectionPermit.abort());
			socket.once("close", () => connectionPermit.abort());
			relay = await listenPaseoPodConnectionV1(
				join(piPodPaths.requests, `${nonce}.mcp.sock`),
				connectionPermit.signal,
				input.paseoConnection.onPeer,
			);
			void relay.closed.then(() => {
				if (!retiring) socket.destroy();
			});
		}
		const path = join(piPodPaths.requests, nonce);
		await writeFile(path, JSON.stringify(permit), { mode: 0o600, flag: "wx" });
		ownedPermit = path;
		socket.write("S");
		if (
			(await frame(socket, 1, 30000)).toString() !== "R" ||
			(relay &&
				!(await Promise.race([
					relay.connected,
					delay(3000, false, { ref: false }),
				])))
		)
			throw failure();
		return {
			...(p3Launch &&
				permit.paseoConnection && {
					paseoConnection: {
						alias: permit.paseoConnection.alias,
						declaration: p3Launch.paseoP3StdioDeclaration(),
						piEnvironment: p3Launch.paseoP3PiToolEnvironment([
							permit.paseoConnection.alias,
						]),
					},
				}),
			...(input.paseoFixedSkill && input.paseoFixedSkill.provider !== "codex"
				? {
						observeProviderSkill: openPaseoSkillChannel(
							socket,
							input.paseoFixedSkill.provider,
						),
					}
				: {}),
			...((permit.stdioCandidate || permit.pilotCodexSession) &&
			input.observeCodexCompaction
				? { codexObservation: openPaseoCodexCompactionChannel(socket) }
				: {}),
			...(permit.openCodeWorkspaceRead
				? { openCodeReadRoot: join(piPodPaths.sockets, nonce + ".reads") }
				: {}),
			async writeOpenCodeInstructions(text: string) {
				if (!ownsInstructions || socket.destroyed) throw failure();
				const temporary = join(piPodPaths.requests, randomUUID() + ".tmp");
				try {
					await writeFile(temporary, text, { mode: 0o400, flag: "wx" });
					if (!ownsInstructions || socket.destroyed) throw failure();
					await rename(temporary, instructions);
				} finally {
					await rm(temporary, { force: true });
				}
			},
			socketPath: join(piPodPaths.sockets, `${nonce}.sock`),
			password,
			exited,
			close: async () => {
				retiring = true;
				await clearCodexDirectory();
				if (ownsInstructions) {
					ownsInstructions = false;
					await rm(instructions, { force: true });
				}
				if (socket.destroyed) return;
				socket.end();
				try {
					await Promise.race([
						exited,
						delay(6000, undefined, { ref: false }).then(() => {
							throw failure();
						}),
					]);
				} finally {
					socket.destroy();
				}
			},
		};
	} catch {
		connectionPermit.abort();
		socket.destroy();
		await clearCodexDirectory();
		if (ownsInstructions) await rm(instructions, { force: true });
		throw failure();
	} finally {
		if (ownedPermit) await rm(ownedPermit, { force: true });
	}
}

/** A real idle receipt also covers a Host that lost its in-memory native handle. */
export async function assertPiCompanionQuiescentV1() {
	const socket = createConnection({ host: "127.0.0.1", port });
	socket.on("error", () => socket.destroy());
	try {
		const result = frame(socket, 1, 3000);
		socket.write("Q");
		if ((await result).toString() !== "R") throw failure();
	} finally {
		socket.destroy();
	}
}

/** Dedicated PID namespace, read-only Host permits, fixed Pi executable and local model proxy. */
export async function runPiPodCompanion(
	template: "pi" | "codex" | "claude" | "opencode" = "pi",
) {
	return runPaseoPodCompanion(template);
}

// Codex 0.153.0 wrote this embedded cache into earlier text-only homes.
// Pin the full inventory, including directories and the upstream marker.
const legacyCodexSkillsDigest =
	"fdb07cb78260b55f99d28ee834baf58c73528bae2c7f86c5fcf46fb26c058da0";

async function assertLegacyCodexSkills(root: string) {
	const inventory: [string, string | null][] = [];
	async function visit(relative: string): Promise<void> {
		const path = join(root, relative);
		if ((await realpath(path)) !== path) throw failure();
		for await (const entry of await opendir(path)) {
			if (inventory.length >= 87) throw failure();
			const name = join(relative, entry.name);
			if (entry.isDirectory()) {
				inventory.push([name, null]);
				await visit(name);
				continue;
			}
			if (!entry.isFile()) throw failure();
			const file = await open(
				join(root, name),
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const stat = await file.stat();
				if (!stat.isFile() || stat.nlink !== 1 || stat.size > 34_667)
					throw failure();
				const bytes = Buffer.alloc(stat.size + 1);
				let offset = 0;
				while (offset < bytes.length) {
					const { bytesRead } = await file.read(
						bytes,
						offset,
						bytes.length - offset,
						offset,
					);
					if (!bytesRead) break;
					offset += bytesRead;
				}
				if (offset !== stat.size) throw failure();
				inventory.push([
					name,
					createHash("sha256").update(bytes.subarray(0, offset)).digest("hex"),
				]);
			} finally {
				await file.close();
			}
		}
	}
	await visit("");
	inventory.sort(([left], [right]) => (left < right ? -1 : 1));
	const digest = createHash("sha256")
		.update(JSON.stringify(inventory))
		.digest("hex");
	if (digest !== legacyCodexSkillsDigest) throw failure();
}

/** Reject configuration from the previous process or workspace before starting the fixed provider. */
export async function assertTextOnlyCodexStartup(home: string, cwd: string) {
	for (const path of [
		join(cwd, ".codex"),
		...[
			"managed_config.toml",
			"hooks.json",
			"auth.json",
			"environments.toml",
			"plugins",
			"skills",
			"agents",
			".codex",
		].map((name) => join(home, name)),
	]) {
		const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!stat) continue;
		if (path !== join(home, "skills") || !stat.isDirectory()) throw failure();
		await assertLegacyCodexSkills(path);
	}
	const config = await lstat(join(home, "config.toml")).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		},
	);
	if (
		config &&
		(!config.isFile() ||
			config.nlink !== 1 ||
			config.uid !== process.getuid?.())
	)
		throw failure();
}

// Load the immutable SDK while the Pod is still unready. The daemon reads no
// Session binding and opens no provider or socket until its Host supplies one.
async function preloadClaudeDaemon() {
	const scratch = await mkdtemp("/tmp/claude-paseo-");
	const native = await spawnNativeProcess(
		scratch,
		scratch,
		{
			command: "/opt/paseo/bin/node",
			args: ["--disable-sigusr1", "/opt/paseo/daemon.mjs", "--claude-standby"],
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: scratch,
				TMPDIR: scratch,
				PASEO_HOME: scratch,
			},
		},
		"AGENT_INFRA_PASEO_OWNER",
	).catch(async (error: unknown) => {
		await rm(scratch, { recursive: true, force: true });
		throw error;
	});
	const close = async () => {
		try {
			await native.close();
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}
	};
	const lines = createInterface({ input: native.child.stdout });
	const stop = new AbortController();
	try {
		const [line] = await Promise.race([
			once(lines, "line", {
				signal: AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]),
			}),
			native.exited.then(() => {
				throw failure();
			}),
		]);
		if (line !== "AGENT_INFRA_PASEO_LOADED") throw failure();
		return { ...native, close };
	} catch (error) {
		await close();
		throw error;
	} finally {
		stop.abort();
		lines.close();
	}
}

export async function runPaseoPodCompanion(
	template: "pi" | "codex" | "claude" | "opencode",
) {
	if (!["pi", "codex", "claude", "opencode"].includes(template))
		throw failure();
	if (
		process.platform !== "linux" ||
		process.ppid !== 1 ||
		(await realpath("/proc/1/exe")) !== "/usr/bin/tini" ||
		process.getuid?.() !== 1000
	)
		throw failure();
	const pi = template === "pi" ? await verifyPiInstallation() : undefined;
	const opencode =
		template === "opencode"
			? await verifyOpenCodeInstallation("/opt/opencode/bin/opencode")
			: undefined;
	const claude =
		template === "claude" ? await verifyClaudeInstallation() : undefined;
	if (!pi && !opencode && !claude && template !== "codex") throw failure();
	let standby: Awaited<ReturnType<typeof preloadClaudeDaemon>> | undefined;
	let preparing = false;
	async function prepareStandby() {
		preparing = true;
		try {
			const loaded = await preloadClaudeDaemon();
			standby = loaded;
			void loaded.exited.then(() => {
				if (standby === loaded) process.exit(1);
			});
		} finally {
			preparing = false;
		}
	}
	if (claude) await prepareStandby();
	let busy = false;
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		socket.on("error", () => socket.destroy());
		void (async () => {
			const initial = (await frame(socket, 1, 2000)).toString();
			if (initial === "?" || (pi && initial === "Q")) {
				socket.end(preparing || (initial === "Q" && busy) ? "" : "R");
				return;
			}
			if (initial !== "L" || busy || preparing) throw failure();
			busy = true;
			try {
				await serve(socket);
			} finally {
				socket.destroy();
				if (claude && !standby)
					await prepareStandby().catch(() => process.exit(1));
				busy = false;
			}
		})().catch(() => socket.destroy());
	});
	server.maxConnections = 8;
	async function serve(socket: Socket) {
		const nonce = randomUUID();
		socket.write(nonce);
		if ((await frame(socket, 1, 5000)).toString() !== "S") throw failure();
		const permitFile = join(piPodPaths.requests, nonce);
		const stat = await lstat(permitFile);
		if (
			!stat.isFile() ||
			stat.uid !== 1000 ||
			(stat.mode & 0o077) !== 0 ||
			stat.size > 4096
		)
			throw failure();
		const permit = parsePaseoPodPermit(
			template,
			JSON.parse(await readFile(permitFile, "utf8")),
		);
		// The sockets volume is memory-backed and separate from the session PVC.
		const ephemeral =
			claude && permit.browser
				? await mkdtemp(join(piPodPaths.sockets, "claude-"))
				: undefined;
		const connectionPermit = new AbortController();
		let connectionSocket: Socket | undefined;
		let connection: { close(): void; closed: Promise<void> } | undefined;
		try {
			if (permit.paseoConnection) {
				const retire = () => connectionPermit.abort();
				socket.once("end", retire);
				socket.once("close", retire);
				if (socket.destroyed || socket.readableEnded) throw failure();
				const peer = createConnection(
					join(piPodPaths.requests, `${nonce}.mcp.sock`),
				);
				connectionSocket = peer;
				peer.once("close", retire);
				peer.on("error", retire);
				await once(peer, "connect", {
					signal: AbortSignal.any([
						connectionPermit.signal,
						AbortSignal.timeout(5000),
					]),
				});

				connection = await fixedPaseoP3Launch().preparePaseoP3StdioLaunch({
					originalPermit: connectionPermit.signal,
					originalControl: socket,
					sourceRevision: permit.paseoConnection.sourceCommit,
					async assertProtectedLayout() {
						const info = await readFile("/proc/self/mountinfo", "utf8");
						return info.split("\n").some((entry) => {
							const parts = entry.split(" ");
							return (
								parts[4] === piPodPaths.requests &&
								parts[5]?.split(",").includes("ro")
							);
						});
					},
					onPeer: (instance) =>
						bridgePaseoPodConnectionV1(peer, instance, connectionPermit.signal),
				});
				void connection.closed.then(retire);
			}
			await launch(
				permit,
				nonce,
				socket,
				ephemeral,
				connection && connectionPermit.signal,
			);
		} finally {
			connectionPermit.abort();
			connection?.close();
			connectionSocket?.destroy();
			if (ephemeral) await rm(ephemeral, { recursive: true, force: true });
			if (permit.stdioCandidate && opencode)
				await rm(join("/tmp", `opencode-state-${nonce}`), {
					recursive: true,
					force: true,
				});
			if (permit.openCodeWorkspaceRead)
				await rm(join("/tmp", `opencode-${nonce}`), {
					recursive: true,
					force: true,
				});
			if (permit.openCodeWorkspaceRead)
				await rm(join(piPodPaths.sockets, nonce + ".reads"), {
					recursive: true,
					force: true,
				});
		}
	}
	async function launch(
		permit: z.infer<typeof requestSchema>,
		nonce: string,
		socket: Socket,
		ephemeral?: string,
		connectionSignal?: AbortSignal,
	) {
		const base = await directory(join(piPodPaths.state, permit.sessionRef));
		const cwd = join(piPodPaths.workspaces, permit.sessionRef, "workspace");
		if ((await realpath(cwd)) !== cwd) throw failure();
		const [home, config, tmp, state] = await Promise.all(
			[
				"home",
				"config",
				"tmp",
				permit.stdioCandidate ? "paseo-stdio" : "paseo",
			].map((key) => directory(join(base, key))),
		);
		if (!home || !config || !tmp || !state) throw failure();
		const endpoint = `http://127.0.0.1:${permit.proxyPort}`;
		let provider: string;
		let command: readonly string[];
		let env: Record<string, string>;
		const observeCodexCompaction =
			(permit.stdioCandidate || permit.pilotCodexSession) &&
			template === "codex";
		const fixedSkill = permit.paseoFixedSkillSource
			? await verifyPaseoFixedSkill(template, permit.paseoFixedSkillSource)
			: undefined;
		const protectedChannel = observeCodexCompaction || fixedSkill;
		if (pi) {
			const { writePiConfiguration } = await import(
				"./pi-launch-configuration.js"
			);
			await writePiConfiguration(
				config,
				permit.model,
				permit.levels,
				permit.effort,
				endpoint,
				fixedSkill !== undefined,
			);
			provider = "pi";
			const browser =
				permit.browser &&
				piPaseoBrowserLaunch(
					permit.browser,
					Boolean(permit.piSkills || permit.piWorkspaceRead),
					Boolean(permit.piWorkspaceFiles && permit.piWorkspaceRead),
				);
			command = [
				pi.executable,
				pi.cli,
				...(await piPodArguments(
					permit.piSkills
						? await fetchPiSkillFolders(endpoint, permit.proxyToken)
						: [],
					piDeploymentFiles,
					permit.piWorkspaceRead,
					browser?.args,
				)),
				...(fixedSkill ? ["--skill", fixedSkill.entryPath] : []),
			];
			env = {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				TMPDIR: tmp,
				PI_CODING_AGENT_DIR: config,
				AGENT_INFRA_PI_WORKSPACE: cwd,
				AGENT_INFRA_PI_MODEL_TOKEN: permit.proxyToken,
				...browser?.env,
				...(permit.piWorkspaceRead
					? { AGENT_INFRA_PI_WORKSPACE_READ: "true" }
					: {}),
				...(permit.piWorkspaceFiles && permit.piWorkspaceRead
					? { AGENT_INFRA_PI_WORKSPACE_FILES: "true" }
					: {}),
				...(permit.piSkills
					? { AGENT_INFRA_PI_SKILL_READER: `${endpoint}/pi/skill-read` }
					: {}),
			};
		} else if (template === "codex") {
			if (observeCodexCompaction)
				await verifyCodexPilotInstallation("workspace-summary-v1");
			const selected = permit.codexSkills
				? join(piPodPaths.codexSkills, nonce + ".codex-skills")
				: undefined;
			await selectCodexSkillRoot(
				home,
				selected,
				piPodPaths.codexSkills,
				permit.pilotCodexSession ? Boolean(permit.workspaceSummary) : undefined,
			);
			const conflicts = selected
				? z
						.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/))
						.parse(
							JSON.parse(
								await readFile(join(selected, "conflicts.json"), "utf8"),
							),
						)
				: [];
			if (permit.textOnly) await assertTextOnlyCodexStartup(home, cwd);
			if (fixedSkill) {
				const parent = await directory(
					join(await directory(join(home, ".agents")), "skills"),
				);
				if ((await readdir(parent)).some((name) => name !== fixedSkill.name))
					throw failure();
				const link = join(parent, fixedSkill.name);
				const previous = await lstat(link).catch(
					(error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
					},
				);
				if (previous) {
					if (
						!previous.isSymbolicLink() ||
						(await readlink(link)) !== fixedSkill.packageRoot
					)
						throw failure();
				} else await symlink(fixedSkill.packageRoot, link, "dir");
			}
			await writeFile(
				join(home, "config.toml"),
				[
					'model_provider = "agent_infra"',
					'model_catalog_json = "/opt/codex/share/models.json"',
					`model = ${JSON.stringify(permit.model)}`,
					`model_reasoning_effort = ${JSON.stringify(permit.effort)}`,
					'approval_policy = "never"',
					'sandbox_mode = "workspace-write"',
					...Object.entries(await codexPodConfig(Boolean(permit.textOnly))).map(
						([name, value]) => `${name} = ${JSON.stringify(value)}`,
					),
					...(conflicts.length
						? [
								`skills.config = [${conflicts.map((name) => `{ name = ${JSON.stringify(name)}, enabled = false }`).join(", ")}]`,
								`developer_instructions = ${JSON.stringify("Skill source conflicts: " + JSON.stringify(conflicts) + ". Report the source conflict when one of these Skills is requested.")}`,
							]
						: []),
					"[model_providers.agent_infra]",
					'name = "Agent Infra Active Model"',
					`base_url = "http://127.0.0.1:${permit.proxyPort}"`,
					'env_key = "OPENAI_API_KEY"',
					'wire_api = "responses"',
					"requires_openai_auth = false",
					"supports_websockets = false",
					"request_max_retries = 0",
					"stream_max_retries = 0",
					"",
				].join("\n"),
				{ mode: 0o600 },
			);
			provider = "codex";
			command = ["/opt/codex/bin/codex"];
			env = {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				TMPDIR: tmp,
				CODEX_HOME: home,
				OPENAI_API_KEY: permit.proxyToken,
			};
		} else if (claude) {
			if (
				fixedSkill &&
				(await realpath(
					join(
						"/opt/paseo/claude-fixed-skill",
						".claude",
						"skills",
						fixedSkill.name,
						"SKILL.md",
					),
				)) !== fixedSkill.entryPath
			)
				throw failure();
			provider = "claude";
			const args = fixedSkill
				? ["--bare", "--strict-mcp-config", "--tools="]
				: permit.browser && ephemeral
					? await claudePodBrowserLaunch(
							permit.browser,
							join(ephemeral, "mcp.json"),
						)
					: ["--safe-mode", "--strict-mcp-config", "--tools="];
			command = [claude.executable, ...args];
			env = {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: home,
				TMPDIR: tmp,
				CLAUDE_CONFIG_DIR: config,
				ANTHROPIC_BASE_URL: endpoint,
				ANTHROPIC_AUTH_TOKEN: permit.proxyToken,
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				ANTHROPIC_SMALL_FAST_MODEL: permit.model,
				ANTHROPIC_DEFAULT_HAIKU_MODEL: permit.model,
			};
		} else if (opencode) {
			const readRoot = permit.openCodeWorkspaceRead
				? await directory(join(piPodPaths.sockets, nonce + ".reads"))
				: undefined;
			const mutations = readRoot
				? await directory(join("/tmp", `opencode-${nonce}`))
				: undefined;
			provider = permit.stdioCandidate ? "opencode" : "agent-infra-opencode";
			command = permit.stdioCandidate
				? [opencode.executable, "--pure"]
				: [opencode.executable, "acp", "--cwd", cwd];
			env = {
				PATH: "/usr/bin:/bin",
				HOME: "/opt/paseo/opencode-home",
				...(readRoot
					? {
							AGENT_INFRA_OPENCODE_READ_ROOT: readRoot,
							...(mutations
								? {
										AGENT_INFRA_OPENCODE_MUTATIONS: mutations,
										AGENT_INFRA_OPENCODE_COMMIT:
											endpoint + "/opencode/workspace-commit",
										AGENT_INFRA_OPENCODE_COMMIT_TOKEN: permit.proxyToken,
									}
								: {}),
							AGENT_INFRA_OPENCODE_WORKSPACE: cwd,
						}
					: {}),
				TMPDIR: tmp,
				XDG_CONFIG_HOME: "/opt/paseo/opencode-config",
				XDG_DATA_HOME: await directory(
					join(base, permit.stdioCandidate ? "stdio-data" : "data"),
				),
				XDG_CACHE_HOME: await directory(
					join(base, permit.stdioCandidate ? "stdio-cache" : "cache"),
				),
				XDG_STATE_HOME: permit.stdioCandidate
					? await directory(join("/tmp", `opencode-state-${nonce}`))
					: await directory(join(base, "state")),
				OPENCODE_DISABLE_PROJECT_CONFIG: "true",
				OPENCODE_DISABLE_MODELS_FETCH: "true",
				OPENCODE_DISABLE_AUTOUPDATE: "true",
				OPENCODE_DISABLE_PRUNE: "true",
				...(permit.stdioCandidate && {
					OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
					OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
					OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
				}),
				OPENCODE_CONFIG_CONTENT: JSON.stringify({
					...(await openCodePodConfig(
						permit,
						endpoint,
						piDeploymentFiles,
						permit.openCodeSkills
							? {
									folders: await fetchOpenCodeSkillFolders(
										endpoint,
										permit.proxyToken,
									),
									instructions: join(piPodPaths.requests, nonce + ".skills.md"),
								}
							: undefined,
						readRoot,
						mutations,
						true,
					)),
					...(fixedSkill && { skills: { paths: [fixedSkill.packageRoot] } }),
				}),
			};
		} else throw failure();
		if (socket.destroyed || socket.readableEnded) throw failure();
		if (protectedChannel) {
			if (!process.execArgv.includes("--disable-sigusr1")) throw failure();
			const { protectPaseoStdioProcess } = createRequire(import.meta.url)(
				"/opt/paseo/stdio/protection.mjs",
			) as { protectPaseoStdioProcess(): void };
			protectPaseoStdioProcess();
		}
		const loaded = standby;
		standby = undefined;
		if (claude && !loaded) throw failure();
		if (loaded) {
			try {
				await loaded.bindOwnerDirectory(base);
			} catch (error) {
				await loaded.close();
				throw error;
			}
		}
		const native =
			loaded ??
			(await spawnNativeProcess(
				base,
				state,
				{
					command: "/opt/paseo/bin/node",
					args: [
						...(protectedChannel ? ["--disable-sigusr1"] : []),
						"/opt/paseo/daemon.mjs",
						...(observeCodexCompaction ? ["--codex-stdio"] : []),
						...(fixedSkill && !observeCodexCompaction
							? [`--${template}-skill-stdio`]
							: []),
					],
					env: {
						PATH: "/usr/local/bin:/usr/bin:/bin",
						HOME: state,
						TMPDIR: tmp,
						PASEO_HOME: state,
					},
				},
				"AGENT_INFRA_PASEO_OWNER",
			));
		const lines = createInterface({ input: native.child.stdout });
		const lost = new AbortController();
		const abort = () => lost.abort();
		socket.once("end", abort);
		socket.once("close", abort);
		void native.exited.then(abort);
		native.child.stdin.on("error", abort);
		const socketPath = join(piPodPaths.sockets, `${nonce}.sock`);
		try {
			if (socket.destroyed || socket.readableEnded) throw failure();
			const ready = once(lines, "line", {
				signal: AbortSignal.any([lost.signal, AbortSignal.timeout(30000)]),
			});
			native.child.stdin.write(
				`${JSON.stringify({
					provider,
					...(permit.pilotCodexSession && { pilotCodexSession: true }),
					...(permit.workspaceSummary && { workspaceSummary: true }),
					...(permit.stdioCandidate && { stdioCandidate: true }),
					...(fixedSkill &&
						template !== "codex" && {
							fixedSkill: {
								name:
									template === "pi"
										? `skill:${fixedSkill.name}`
										: fixedSkill.name,
								entryPath: fixedSkill.entryPath,
							},
						}),
					...((provider === "opencode" ||
						observeCodexCompaction ||
						(claude && fixedSkill)) && {
						workspace: claude ? paseoClaudeSkillWorkspace : cwd,
					}),
					...(claude
						? {
								model: permit.model,
								levels: permit.levels,
								appendSystemPrompt: await claudePodPrompt(),
							}
						: {}),
					home: state,
					socketPath,
					password: permit.password,
					command,
					env,
				})}\n`,
			);
			if ((await ready)[0] !== "AGENT_INFRA_PASEO_READY" || lost.signal.aborted)
				throw failure();
			if (protectedChannel) {
				lines.on("line", (line) => {
					if (Buffer.byteLength(line) > 1024 || !socket.write(`${line}\n`))
						abort();
				});
				socket.pipe(native.child.stdin, { end: false });
			}
			socket.write("R");
			await new Promise<void>((resolve) => {
				lost.signal.addEventListener("abort", () => resolve(), { once: true });
				if (lost.signal.aborted) resolve();
			});
		} finally {
			const watchdog = setTimeout(() => process.exit(1), 5000);
			connectionSignal?.removeEventListener("abort", abort);
			if (protectedChannel) socket.unpipe(native.child.stdin);
			lines.close();
			native.child.stdin.end();
			await Promise.race([native.exited, delay(1500)]);
			// Exit the entire dedicated container if any provider process survives retirement.
			try {
				await native.close();
				for (let attempt = 0; ; attempt++) {
					const other = (await readdir("/proc")).some(
						(name) =>
							/^\d+$/.test(name) &&
							Number(name) !== process.pid &&
							name !== "1",
					);
					if (!other) break;
					if (attempt === 20) process.exit(1);
					await delay(50);
				}
			} catch {
				process.exit(1);
			}
			await rm(socketPath, { force: true });
			clearTimeout(watchdog);
		}
	}
	server.listen(port, "127.0.0.1");
	await once(server, "listening");
}
