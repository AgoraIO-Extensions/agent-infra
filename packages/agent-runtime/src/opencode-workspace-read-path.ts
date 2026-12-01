import { createHash } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";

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
 * proves that the plugin prepared this entry for this exact invocation. */
export async function preparedOpenCodeWorkspaceRead(
	root: string,
	workspace: string,
	id: string,
	path: string,
) {
	if (!path || path.split(sep).includes("..")) return false;
	const canonical = resolve(workspace, path);
	if (canonical !== workspace && !canonical.startsWith(workspace + sep))
		return false;
	const view = openCodeWorkspaceReadView(root, id, canonical);
	try {
		if ((await lstat(view)).isDirectory()) return true;
		return /^\/(?:proc\/self|dev)\/fd\/\d+$/.test(await readlink(view));
	} catch {
		return false;
	}
}
