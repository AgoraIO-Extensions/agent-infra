import { createHash } from "node:crypto";
import { readlink } from "node:fs/promises";
import { basename, join, sep } from "node:path";

const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");

export const openCodeMutationMarker = (root: string, id: string) =>
	join(root, hash(id) + ".mutation");

export function openCodeWorkspaceReadView(
	root: string,
	id: string,
	path: string,
) {
	return join(root, `${hash(id)}-${hash(path)}`, basename(path));
}

/** Pinned ACP identifies the permission by the original path. The private view
 * proves that the plugin pinned this file for this exact invocation. */
export async function preparedOpenCodeWorkspaceRead(
	root: string,
	workspace: string,
	id: string,
	path: string,
) {
	if (!path.startsWith(workspace + sep)) return false;
	const view = openCodeWorkspaceReadView(root, id, path);
	try {
		return /^\/(?:proc\/self|dev)\/fd\/\d+$/.test(await readlink(view));
	} catch {
		return false;
	}
}
