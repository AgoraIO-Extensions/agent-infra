import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";
import { openCodeMutationMarker } from "./opencode-workspace-read-path.js";
import { replaceWorkspaceFile } from "./workspace-file-write.js";
import {
	openWorkspaceReadFile,
	workspacePathAllowed,
} from "./workspace-path.js";

export type OpenCodeMutationTool = "write" | "edit";
export const mutationDigest = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
const denied = () => new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");

export async function readMutationSource(workspace: string, path: string) {
	if (
		!path.startsWith(workspace + sep) ||
		resolve(path) !== path ||
		!(await workspacePathAllowed(workspace, workspace, path))
	)
		throw denied();
	try {
		const file = await openWorkspaceReadFile(path);
		try {
			return await file.readFile();
		} finally {
			await file.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function saveOpenCodeMutation(
	workspace: string,
	path: string,
	previous: string | null,
	content: Buffer | AsyncIterable<Uint8Array>,
	authorize: () => void,
) {
	authorize();
	const original = await readMutationSource(workspace, path);
	if ((original ? mutationDigest(original) : null) !== previous) throw denied();
	authorize();
	await replaceWorkspaceFile(workspace, path, content, true, async () => {
		// Recheck after staging the replacement so a queued edit cannot overwrite a newer save.
		const latest = await readMutationSource(workspace, path);
		if ((latest ? mutationDigest(latest) : null) !== previous) throw denied();
		return authorize;
	});
}

const sourceSchema = z.strictObject({
	tool: z.enum(["write", "edit"]),
	original: z.string().min(1),
	staged: z.string().min(1),
	previous: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.nullable(),
});

export function openCodeWorkspaceMutations(
	workspace: string,
	root: () => string | undefined,
) {
	const committing = new Set<string>();
	const pending = new Map<
		string,
		{ original: string; previous: string | null; tool: "Edit" | "Write" }
	>();
	return {
		async identify(id: string, path: string, staged?: string) {
			const directory = root();
			if (!directory || pending.has(id)) return undefined;
			try {
				const source = sourceSchema.parse(
					JSON.parse(
						await readFile(openCodeMutationMarker(directory, id), "utf8"),
					),
				);
				if (
					!source.original.startsWith(workspace + sep) ||
					resolve(source.original) !== source.original ||
					source.original !== path ||
					source.staged !== staged
				)
					return undefined;
				const tool = source.tool === "write" ? "Write" : "Edit";
				pending.set(id, {
					original: source.original,
					previous: source.previous,
					tool,
				});
				return tool;
			} catch {
				return undefined;
			}
		},
		async commit(
			id: string,
			bytes: Buffer | AsyncIterable<Uint8Array>,
			check: (id: string, tool: string) => void,
		) {
			const prepared = pending.get(id);
			if (!prepared) throw denied();
			check(id, prepared.tool);
			pending.delete(id);
			if (committing.has(prepared.original)) throw denied();
			committing.add(prepared.original);
			try {
				await saveOpenCodeMutation(
					workspace,
					prepared.original,
					prepared.previous,
					bytes,
					() => check(id, prepared.tool),
				);
			} finally {
				committing.delete(prepared.original);
			}
		},
	};
}
