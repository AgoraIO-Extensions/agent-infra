import { randomUUID } from "node:crypto";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import {
	openWorkspaceDirectory,
	sandboxDirectoryPath,
} from "./sandbox-attachments.js";

/** Install a complete regular file relative to its pinned parent directory. */
export async function replaceWorkspaceFile(
	workspace: string,
	path: string,
	content: string | Buffer | AsyncIterable<Uint8Array>,
	createParents: boolean,
	beforeRename?: () => Promise<() => void>,
) {
	const directory = await openWorkspaceDirectory(
		workspace,
		relative(workspace, dirname(path)).split(sep).filter(Boolean),
		createParents ? 0 : Number.POSITIVE_INFINITY,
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
		const temp = join(root, ".workspace-write-" + randomUUID());
		const file = await open(temp, "wx", stat ? stat.mode & 0o777 : 0o600);
		try {
			await file.writeFile(content);
			if (stat) await file.chmod(stat.mode & 0o777);
			const revalidate = await beforeRename?.();
			if ((await realpath(root)) !== dirname(path))
				throw new Error("RUNTIME_WORKSPACE_ACCESS_DENIED");
			revalidate?.();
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
}
