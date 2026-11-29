import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
	mutationDigest,
	type OpenCodeMutationTool,
	readMutationSource,
} from "./opencode-workspace-mutations.js";
import { openCodeMutationMarker } from "./opencode-workspace-read-path.js";

export function openCodeMutationHooks(
	workspace: string,
	root: string,
	scratch: string,
	commit: (id: string, bytes: Buffer) => Promise<void>,
) {
	const pending = new Map<
		string,
		{ path: string; marker: string; original: string }
	>();
	async function release(id: string) {
		const view = pending.get(id);
		if (!view) return;
		pending.delete(id);
		await Promise.all([
			rm(dirname(view.path), { recursive: true, force: true }),
			rm(view.marker, { force: true }),
		]);
	}
	return {
		release,
		async prepare(tool: OpenCodeMutationTool, id: string, raw: string) {
			if (!id || !raw || pending.has(id))
				throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
			const original = resolve(workspace, raw);
			const source = await readMutationSource(workspace, original);
			const scratchDirectory = await mkdtemp(join(scratch, "call-"));
			const path = join(scratchDirectory, basename(original));
			// The SDK maps both original tools to an edit permission. Bind the native kind
			// and logical source to its single call; only the Host can commit to the workspace.
			const marker = openCodeMutationMarker(root, id);
			try {
				if (source) await writeFile(path, source, { mode: 0o600, flag: "wx" });
				await writeFile(
					marker,
					JSON.stringify({
						tool,
						original,
						staged: path,
						previous: source ? mutationDigest(source) : null,
					}),
					{ mode: 0o400, flag: "wx" },
				);
				pending.set(id, { path, original, marker });
				return path;
			} catch (error) {
				await rm(scratchDirectory, { recursive: true, force: true });
				throw error;
			}
		},
		async finish(id: string) {
			const view = pending.get(id);
			if (!view) throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
			try {
				await commit(id, await readFile(view.path));
				return view;
			} finally {
				await release(id);
			}
		},
	};
}
