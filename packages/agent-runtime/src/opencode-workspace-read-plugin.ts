import {
	type FileHandle,
	lstat,
	mkdir,
	readdir,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { openCodeMutationHooks } from "./opencode-workspace-mutation-plugin.js";
import { openCodeWorkspaceReadView } from "./opencode-workspace-read-path.js";
import {
	openWorkspaceDirectory,
	sandboxDirectoryPath,
} from "./sandbox-attachments.js";
import {
	openWorkspaceReadFile,
	workspaceDirectoryAllowed,
} from "./workspace-path.js";

type Call = { tool: string; callID: string };
const denied = () => new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");

// Native Read stats symlink targets when listing a directory. Expose immediate names
// and real directory types, without giving it child contents or link targets.
async function prepareDirectory(
	workspace: string,
	path: string,
	view: string,
	signal: AbortSignal,
) {
	const within = relative(workspace, path);
	const parts = within ? within.split(sep) : [];
	const directory = await openWorkspaceDirectory(
		workspace,
		parts,
		Number.POSITIVE_INFINITY,
	);
	try {
		await mkdir(view, { mode: 0o700 });
		const source = sandboxDirectoryPath(directory);
		const sourcePrefix = Buffer.from(source + sep);
		const viewPrefix = Buffer.from(view + sep);
		// OpenCode's embedded Bun returns names for the buffer encoding even with
		// withFileTypes. Stat each name against the pinned directory without following it.
		for (const name of await readdir(source, { encoding: "buffer" })) {
			signal.throwIfAborted();
			const info = await lstat(Buffer.concat([sourcePrefix, name])).catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT") throw error;
				},
			);
			if (!info) continue;
			const child = Buffer.concat([viewPrefix, name]);
			if (info.isDirectory()) await mkdir(child, { mode: 0o700 });
			else await writeFile(child, "", { mode: 0o600, flag: "wx" });
		}
	} finally {
		await directory.handle.close();
	}
}

/** OpenCode's native Read reopens its argument after ACP permission and loads
 * instructions from its parent. Provide a private view of the authorized entry. */
export default async function workspaceReadPlugin() {
	const workspace = process.env.AGENT_INFRA_OPENCODE_WORKSPACE;
	const root = process.env.AGENT_INFRA_OPENCODE_READ_ROOT;
	if (!workspace || !root) throw denied();
	const scratch = process.env.AGENT_INFRA_OPENCODE_MUTATIONS;
	const mutations =
		scratch &&
		openCodeMutationHooks(workspace, root, scratch, async (id, bytes) => {
			const endpoint = process.env.AGENT_INFRA_OPENCODE_COMMIT;
			const token = process.env.AGENT_INFRA_OPENCODE_COMMIT_TOKEN;
			if (!endpoint || !token) throw denied();
			const reply = await fetch(endpoint, {
				method: "POST",
				headers: {
					"x-api-key": token,
					"x-agent-infra-tool-call": encodeURIComponent(id),
				},
				body: new Uint8Array(bytes),
				redirect: "error",
			});
			await reply.arrayBuffer();
			if (!reply.ok) throw denied();
		});
	const preparing = new Map<string, AbortController>();
	const active = new Map<
		string,
		{ file?: FileHandle; path: string; original: string }
	>();
	async function release(id: string) {
		const controller = preparing.get(id);
		if (controller) {
			controller.abort(denied());
			return;
		}
		const view = active.get(id);
		if (!view) return;
		active.delete(id);
		try {
			await rm(dirname(view.path), { recursive: true, force: true });
		} finally {
			await view.file?.close();
		}
	}
	return {
		"tool.execute.before": async (
			call: Call,
			output: { args: { filePath?: string } },
		) => {
			if (call.tool === "write" || call.tool === "edit") {
				if (!mutations || !output.args.filePath) throw denied();
				output.args.filePath = await mutations.prepare(
					call.tool,
					call.callID,
					output.args.filePath,
				);
				return;
			}
			if (call.tool !== "read") return;
			const raw = output.args.filePath;
			if (
				!raw ||
				!call.callID ||
				active.has(call.callID) ||
				preparing.has(call.callID)
			)
				throw denied();
			const path = resolve(workspace, raw);
			if (path === root || path.startsWith(root + sep)) throw denied();
			if (path !== workspace && !path.startsWith(workspace + sep)) return; // Deployment Skills use the existing manifest and Host permission.
			const view = openCodeWorkspaceReadView(root, call.callID, path);
			const controller = new AbortController();
			preparing.set(call.callID, controller);
			try {
				if (!(await workspaceDirectoryAllowed([workspace], path)))
					throw denied();
				controller.signal.throwIfAborted();
				await mkdir(dirname(view), { mode: 0o700 });
				const state: { path: string; original: string; file?: FileHandle } = {
					path: view,
					original: path,
				};
				active.set(call.callID, state);
				if ((await lstat(path)).isDirectory()) {
					await prepareDirectory(workspace, path, view, controller.signal);
				} else {
					state.file = await openWorkspaceReadFile(path);
					await symlink(
						join(
							process.platform === "linux" ? "/proc/self/fd" : "/dev/fd",
							String(state.file.fd),
						),
						view,
					);
				}
				controller.signal.throwIfAborted();
				output.args.filePath = view;
			} catch (error) {
				preparing.delete(call.callID);
				await release(call.callID);
				throw error;
			} finally {
				preparing.delete(call.callID);
			}
		},
		"tool.execute.after": async (
			call: Call,
			output: {
				title: string;
				output: string;
				metadata?: {
					display?: { path?: string };
					filepath?: string;
					filediff?: { file?: string };
				};
			},
		) => {
			if (call.tool === "write" || call.tool === "edit") {
				if (!mutations) throw denied();
				const view = await mutations.finish(call.callID);
				output.title = relative(workspace, view.original);
				if (output.metadata?.filepath === view.path)
					output.metadata.filepath = view.original;
				if (output.metadata?.filediff?.file === view.path)
					output.metadata.filediff.file = view.original;
				return;
			}
			if (call.tool !== "read") return;
			const view = active.get(call.callID);
			if (!view) return;
			const header = `<path>${view.path}</path>`;
			if (output.output.startsWith(header))
				output.output =
					`<path>${view.original}</path>` + output.output.slice(header.length);
			output.title = relative(workspace, view.original) || ".";
			if (output.metadata?.display?.path === view.path)
				output.metadata.display.path = view.original;
			await release(call.callID);
		},
		// A refused, failed or cancelled native Read does not run the after hook.
		event: async ({
			event,
		}: {
			event: {
				type: string;
				properties?: {
					part?: { type: string; callID: string; state?: { status: string } };
				};
			};
		}) => {
			const part = event.properties?.part;
			if (
				event.type === "message.part.updated" &&
				part?.type === "tool" &&
				part.state?.status === "error"
			)
				await Promise.all([
					release(part.callID),
					mutations && mutations.release(part.callID),
				]);
		},
	};
}
