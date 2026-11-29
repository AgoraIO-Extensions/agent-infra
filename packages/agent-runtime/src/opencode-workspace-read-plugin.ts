import { type FileHandle, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { openCodeMutationHooks } from "./opencode-workspace-mutation-plugin.js";
import { openCodeWorkspaceReadView } from "./opencode-workspace-read-path.js";
import {
	openWorkspaceReadFile,
	workspacePathAllowed,
} from "./workspace-path.js";

type Call = { tool: string; callID: string };
const denied = () => new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");

/** OpenCode's native Read reopens its argument after ACP permission and loads
 * instructions from its parent. Give it only the pinned file in a private directory. */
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
	const active = new Map<
		string,
		{ file: FileHandle; path: string; original: string }
	>();
	async function release(id: string) {
		const view = active.get(id);
		if (!view) return;
		active.delete(id);
		try {
			await rm(dirname(view.path), { recursive: true, force: true });
		} finally {
			await view.file.close();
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
			if (!raw || !call.callID || active.has(call.callID)) throw denied();
			const path = resolve(workspace, raw);
			if (path === root || path.startsWith(root + sep)) throw denied();
			if (!path.startsWith(workspace + sep)) return; // Deployment Skills use the existing manifest and Host permission.
			if (!(await workspacePathAllowed(workspace, workspace, path)))
				throw denied();
			const file = await openWorkspaceReadFile(path);
			const view = openCodeWorkspaceReadView(root, call.callID, path);
			try {
				await mkdir(dirname(view), { mode: 0o700 });
				await symlink(
					join(
						process.platform === "linux" ? "/proc/self/fd" : "/dev/fd",
						String(file.fd),
					),
					view,
				);
				active.set(call.callID, { file, path: view, original: path });
				output.args.filePath = view;
			} catch (error) {
				await file.close();
				throw error;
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
			output.title = relative(workspace, view.original);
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
