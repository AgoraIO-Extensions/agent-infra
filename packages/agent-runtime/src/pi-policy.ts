import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	glob,
	lstat,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	stat,
	unlink,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type ReadOperations,
} from "@earendil-works/pi-coding-agent";
import { createPiWorkspaceReadTool } from "./pi-image-read.js";
import { createPiNativeShellTool } from "./pi-shell.js";
import {
	piProjectReadTitle,
	piPublishedReadPath,
	piSettledEntryType,
} from "./pi-tools.js";
import {
	openWorkspaceDirectory,
	sandboxDirectoryPath,
} from "./sandbox-attachments.js";
import { SANDBOX_FILE_INSTRUCTIONS_V1 } from "./sandbox-file-instructions.js";
import {
	workspaceDirectoryAllowed,
	workspaceGlobAllowed,
	workspacePathAllowed,
} from "./workspace-path.js";

export type PiFileDispatchOperationV1 = "read" | "write" | "access" | "mkdir";

export interface PiFileDispatchV1 {
	readonly operation: PiFileDispatchOperationV1;
	readonly path: string;
}

export interface PiWorkspaceToolOptionsV1 {
	readonly onFileDispatch?: (event: PiFileDispatchV1) => void | Promise<void>;
}

const piConnectionMcpUrlEnvironment = "AGENT_INFRA_PI_CONNECTION_MCP_URL";
const piConnectionMcpTokenEnvironment = "AGENT_INFRA_PI_CONNECTION_MCP_TOKEN";
const piBrowserMcpUrlEnvironment = "AGENT_INFRA_PI_BROWSER_MCP_URL";
const piBrowserMcpTokenEnvironment = "AGENT_INFRA_PI_BROWSER_MCP_TOKEN";

/** Resolve the Host-owned loopback MCP bridge without accepting a native URL or token input. */
export function piConnectionMcpConfiguration(
	environment: NodeJS.ProcessEnv = process.env,
): McpServerConfig | undefined {
	const url = environment[piConnectionMcpUrlEnvironment];
	const token = environment[piConnectionMcpTokenEnvironment];
	if (url === undefined && token === undefined) return undefined;
	if (
		typeof url !== "string" ||
		typeof token !== "string" ||
		!/^[\x21-\x7e]{16,4096}$/.test(token)
	)
		throw new Error("RUNTIME_CONNECTION_MCP_UNAVAILABLE");
	try {
		const parsed = new URL(url);
		if (
			parsed.protocol !== "http:" ||
			!(
				(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
				parsed.pathname === "/mcp"
			) ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash
		)
			throw new Error();
	} catch {
		throw new Error("RUNTIME_CONNECTION_MCP_UNAVAILABLE");
	}
	return {
		url,
		headers: { Authorization: `Bearer ${token}` },
		exposure: "direct",
	};
}

/** Resolve the Host-owned loopback Browser MCP bridge without accepting native input. */
export function piBrowserMcpConfiguration(
	environment: NodeJS.ProcessEnv = process.env,
): McpServerConfig | undefined {
	const url = environment[piBrowserMcpUrlEnvironment];
	const token = environment[piBrowserMcpTokenEnvironment];
	if (url === undefined && token === undefined) return undefined;
	if (
		typeof url !== "string" ||
		typeof token !== "string" ||
		!/^[\x21-\x7e]{16,4096}$/.test(token)
	)
		throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	try {
		const parsed = new URL(url);
		if (
			parsed.protocol !== "http:" ||
			!(
				(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
				parsed.pathname === "/mcp"
			) ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash
		)
			throw new Error();
	} catch {
		throw new Error("RUNTIME_BROWSER_MCP_UNAVAILABLE");
	}
	return {
		url,
		headers: { Authorization: `Bearer ${token}` },
		exposure: "direct",
		// The owner may use the full five-minute handoff window.
		timeout: 310,
	};
}

async function guardWorkspaceFile(workspace: string, path: string) {
	if (
		!(await workspacePathAllowed(workspace, join(workspace, ".memory"), path))
	)
		throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
}

/** The official Read tool invokes these operations with its resolved filesystem path. */
export function piWorkspaceReadOperations(
	workspace: string,
	dispatch?: PiWorkspaceToolOptionsV1["onFileDispatch"],
): ReadOperations {
	return {
		async access(path) {
			await guardWorkspaceFile(workspace, path);
			await dispatch?.({ operation: "access", path });
			await access(path, constants.R_OK);
		},
		async readFile(path) {
			await guardWorkspaceFile(workspace, path);
			await dispatch?.({ operation: "read", path });
			const file = await open(
				path,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const opened = await file.stat();
				const current = await lstat(path);
				if (
					!opened.isFile() ||
					opened.nlink !== 1 ||
					opened.dev !== current.dev ||
					opened.ino !== current.ino ||
					(await realpath(path)) !== path ||
					(process.platform === "linux" &&
						(await realpath(`/proc/self/fd/${file.fd}`)) !== path)
				)
					throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
				return await file.readFile();
			} finally {
				await file.close();
			}
		},
	};
}

/** Keep Pi's own argument parsing, mutation queue and text handling. Enforce the
 * boundary in its supported filesystem operations, after all path transformations. */
export function createPiWorkspaceTools(
	workspace: string,
	options: PiWorkspaceToolOptionsV1 = {},
): {
	read: ReturnType<typeof createReadToolDefinition>;
	write: ReturnType<typeof createWriteToolDefinition>;
	edit: ReturnType<typeof createEditToolDefinition>;
	find: ReturnType<typeof createFindToolDefinition>;
	grep: ReturnType<typeof createGrepToolDefinition>;
	ls: ReturnType<typeof createLsToolDefinition>;
} {
	const readOperations = piWorkspaceReadOperations(
		workspace,
		options.onFileDispatch,
	);
	const dispatch = async (operation: PiFileDispatchOperationV1, path: string) =>
		options.onFileDispatch?.({ operation, path });
	const directories = (path: string) =>
		relative(workspace, path).split(sep).filter(Boolean);
	const write = async (path: string, content: string) => {
		await guardWorkspaceFile(workspace, path);
		await dispatch("write", path);
		const directory = await openWorkspaceDirectory(
			workspace,
			directories(dirname(path)),
			Number.POSITIVE_INFINITY,
		);
		try {
			const root = sandboxDirectoryPath(directory);
			const target = join(root, basename(path));
			const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			});
			if (stat && (!stat.isFile() || stat.nlink !== 1))
				throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
			const temp = join(root, ".pi-write-" + randomUUID());
			const file = await open(temp, "wx", stat ? stat.mode & 0o777 : 0o600);
			try {
				await file.writeFile(content, "utf8");
				if (stat) await file.chmod(stat.mode & 0o777);
				if ((await realpath(root)) !== dirname(path))
					throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
				await rename(temp, target);
			} finally {
				await file.close();
				await unlink(temp).catch((error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
				});
			}
		} finally {
			await directory.handle.close();
		}
	};

	// 列举与搜索只在本 Conversation 工作区（含 .memory）内，路径上不能有符号链接。
	const guardListing = async (path: string) => {
		if (!(await workspaceDirectoryAllowed([workspace], path)))
			throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
	};
	const exists = async (path: string) => {
		await guardListing(path);
		return access(path).then(
			() => true,
			() => false,
		);
	};
	return {
		read: createPiWorkspaceReadTool(workspace, readOperations),
		write: createWriteToolDefinition(workspace, {
			operations: {
				writeFile: write,
				mkdir: async (directory) => {
					const marker = join(directory, ".pi-directory-access");
					await guardWorkspaceFile(workspace, marker);
					await dispatch("mkdir", directory);
					const opened = await openWorkspaceDirectory(
						workspace,
						directories(directory),
						0,
					);
					await opened.handle.close();
				},
			},
		}),
		edit: createEditToolDefinition(workspace, {
			operations: {
				readFile: readOperations.readFile,
				writeFile: write,
				access: readOperations.access,
			},
		}),
		find: createFindToolDefinition(workspace, {
			operations: {
				exists,
				glob: async (pattern, cwd, options) => {
					await guardListing(cwd);
					if (!workspaceGlobAllowed(pattern))
						throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
					const ignored = (entry: string) =>
						entry
							.split(/[\\/]/)
							.some((part) => ["node_modules", ".git"].includes(part));
					const results: string[] = [];
					for await (const entry of glob(pattern, {
						cwd,
						exclude: (path) => ignored(String(path)),
					})) {
						if (results.length >= options.limit) break;
						const path = resolve(cwd, entry);
						// 结果经过符号链接时丢弃，不能借链接列出工作区以外的文件。
						if (
							!ignored(entry) &&
							(await workspaceDirectoryAllowed([workspace], path))
						)
							results.push(path);
					}
					return results;
				},
			},
		}),
		// ripgrep 只在已校验的搜索路径下遍历，默认不跟随符号链接。
		grep: createGrepToolDefinition(workspace, {
			operations: {
				isDirectory: async (path) => {
					await guardListing(path);
					return (await stat(path)).isDirectory();
				},
				readFile: async (path) =>
					(await readOperations.readFile(path)).toString("utf8"),
			},
		}),
		ls: createLsToolDefinition(workspace, {
			operations: {
				exists,
				stat: async (path) => {
					await guardListing(path);
					const parts = directories(path);
					const entry = parts.pop();
					const parent = await openWorkspaceDirectory(
						workspace,
						parts,
						Number.POSITIVE_INFINITY,
					);
					try {
						const info = entry
							? await lstat(join(sandboxDirectoryPath(parent), entry))
							: await parent.handle.stat();
						if (!info.isDirectory() && !info.isFile())
							throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
						return info;
					} finally {
						await parent.handle.close();
					}
				},
				readdir: async (path) => {
					await guardListing(path);
					const directory = await openWorkspaceDirectory(
						workspace,
						directories(path),
						Number.POSITIVE_INFINITY,
					);
					try {
						return await readdir(sandboxDirectoryPath(directory));
					} finally {
						await directory.handle.close();
					}
				},
			},
		}),
	};
}

/** Loaded explicitly by the pinned Pi CLI; project and user extension discovery are disabled. */
export default async function piWorkspacePolicy(pi: ExtensionAPI) {
	const workspace = process.env.AGENT_INFRA_PI_WORKSPACE;
	if (!workspace) throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const memory = join(workspace, ".memory");
	const tools = createPiWorkspaceTools(workspace);
	const shell = await createPiNativeShellTool(workspace);
	const connectionMcp = piConnectionMcpConfiguration();
	const browserMcp = piBrowserMcpConfiguration();
	if (process.env.AGENT_INFRA_PI_PROJECT_INSTRUCTIONS === "true") {
		pi.registerTool({
			...tools.read,
			async execute(id, input, signal, update, context) {
				const path = piPublishedReadPath(input.path);
				if (!path)
					return tools.read.execute(id, input, signal, update, context);
				if (
					!(await context.ui.confirm(
						piProjectReadTitle,
						JSON.stringify([id, path]),
						{ signal },
					)) ||
					signal?.aborted
				)
					throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
				// Pi may normalize Unicode or look for alternative file spellings. Its
				// paging still runs normally, but the approved file is the only data source.
				const projected = createReadToolDefinition(workspace, {
					operations: {
						access: () => access(path, constants.R_OK),
						readFile: () => readFile(path),
					},
				});
				return projected.execute(id, input, signal, update, context);
			},
		});
	} else pi.registerTool(tools.read);
	pi.registerTool(tools.write);
	pi.registerTool(tools.edit);
	pi.registerTool(tools.find);
	pi.registerTool(tools.grep);
	pi.registerTool(tools.ls);
	if (shell) pi.registerTool(shell);
	if (connectionMcp)
		pi.registerMcpServer("agent-infra-connection", connectionMcp);
	if (browserMcp) pi.registerMcpServer("agent-infra-browser", browserMcp);
	// Pi emits this after native compaction and any context-overflow continuation.
	if (process.env.AGENT_INFRA_PI_TRACK_SETTLED === "true") {
		let compactionAborted = false;
		pi.on("session_compact_failed", (event) => {
			compactionAborted = event.reason !== "manual" && event.aborted;
		});
		pi.on("agent_settled", () => {
			pi.appendEntry(piSettledEntryType, { compactionAborted });
			compactionAborted = false;
		});
	}
	pi.on("session_start", async (_event, context) => {
		context.ui.setTitle("agent-infra-policy-v1");
	});
	pi.on("tool_call", async (event) => {
		const connectionTool = /^mcp__agent[-_]infra[-_]connection__/.test(
			event.toolName,
		);
		const browserTool = /^mcp__agent[-_]infra[-_]browser__/.test(
			event.toolName,
		);
		const activeTools = new Set(pi.getActiveTools());
		if (
			!activeTools.has(event.toolName) &&
			!(connectionMcp && connectionTool) &&
			!(browserMcp && browserTool)
		)
			return { block: true, reason: "RUNTIME_WORKSPACE_ACCESS_DENIED" };
	});
	pi.on("before_agent_start", async (event) => {
		const file = join(memory, "MEMORY.md");
		if (!(await workspacePathAllowed(workspace, memory, file)))
			throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
		const content = await readFile(file, "utf8").catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT")
					throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
				return "";
			},
		);
		// #3226：平台固定的文件交换说明随扩展发布，工作区文件不能改写。
		return {
			systemPrompt: `${event.systemPrompt}\n${SANDBOX_FILE_INSTRUCTIONS_V1}\nPersonal memory is in .memory/MEMORY.md inside your workspace.\n${content}`,
		};
	});
}
