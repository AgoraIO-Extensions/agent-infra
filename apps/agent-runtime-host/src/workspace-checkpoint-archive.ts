import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import {
	type WorkspaceCheckpointArchiveManifestV1,
	workspaceCheckpointLimitBytesV1,
} from "@agent-infra/contracts/files";
import {
	workspaceCheckpointPathScope,
	workspaceCheckpointRoots,
} from "@agent-infra/file-content";
import { pack } from "tar-stream";

type Entry =
	| { type: "directory" }
	| { type: "symlink"; target: string }
	| { type: "file"; size: number; mode: number; sha256: string };

const maxEntries = 250_000;
const maxManifestBytes = 8 * 1024 ** 2;

export function checkpointUnavailable(): never {
	throw new Error("WORKSPACE_CHECKPOINT_UNAVAILABLE");
}

async function openFile(workspace: string, path: string) {
	const source = join(workspace, path);
	if ((await realpath(source)) !== source) checkpointUnavailable();
	const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1) checkpointUnavailable();
		return file;
	} catch (error) {
		await file.close();
		throw error;
	}
}

async function* fileBytes(file: Awaited<ReturnType<typeof openFile>>) {
	for (;;) {
		const buffer = Buffer.allocUnsafe(128 * 1024);
		const { bytesRead } = await file.read(buffer);
		if (bytesRead === 0) return;
		yield buffer.subarray(0, bytesRead);
	}
}

function verifyLinks(entries: ReadonlyMap<string, Entry>) {
	for (const [name, entry] of entries) {
		if (entry.type !== "symlink") continue;
		const scope = workspaceCheckpointPathScope(name)?.root;
		const pending = entry.target.split("/");
		let resolved = posix.dirname(name);
		let links = 0;
		while (pending.length) {
			const part = pending.shift();
			if (!part || part === ".") continue;
			resolved =
				part === ".." ? posix.dirname(resolved) : `${resolved}/${part}`;
			if (
				!scope ||
				(resolved !== scope && !resolved.startsWith(`${scope}/`)) ||
				!workspaceCheckpointPathScope(resolved)
			)
				checkpointUnavailable();
			const target = entries.get(resolved);
			if (target?.type === "symlink") {
				if (++links > 40) checkpointUnavailable();
				pending.unshift(...target.target.split("/"));
				resolved = posix.dirname(resolved);
			}
		}
	}
}

export async function collectWorkspaceCheckpoint(root: string) {
	try {
		const workspace = await realpath(root);
		const entries = new Map<string, Entry>();
		const files: { path: string; size: number; mode: number }[] = [];
		let workspaceBytes = 0;
		async function visit(path: string) {
			const scope = workspaceCheckpointPathScope(path);
			if (!scope) return;
			if (entries.size + files.length >= maxEntries) checkpointUnavailable();
			const source = join(workspace, path);
			const stat = await lstat(source);
			if (stat.isDirectory()) {
				if ((await realpath(source)) !== source) checkpointUnavailable();
				entries.set(path, { type: "directory" });
				for (const name of (await readdir(source)).sort())
					await visit(`${path}/${name}`);
			} else if (scope.directory) {
				checkpointUnavailable();
			} else if (stat.isFile()) {
				if (stat.nlink !== 1) checkpointUnavailable();
				workspaceBytes += stat.size;
				files.push({ path, size: stat.size, mode: stat.mode & 0o111 });
			} else if (stat.isSymbolicLink()) {
				const target = await readlink(source);
				if (target.startsWith("/") || Buffer.byteLength(target) > 4096)
					checkpointUnavailable();
				entries.set(path, { type: "symlink", target });
			}
		}
		const existing = new Set(await readdir(workspace));
		for (const path of workspaceCheckpointRoots)
			if (existing.has(path)) await visit(path);
		verifyLinks(entries);
		if (workspaceBytes > workspaceCheckpointLimitBytesV1)
			return { workspace, workspaceBytes, entries };
		for (const { path, size, mode } of files) {
			const file = await openFile(workspace, path);
			try {
				const hash = createHash("sha256");
				let measured = 0;
				for await (const chunk of fileBytes(file)) {
					measured += chunk.length;
					if (measured > size) checkpointUnavailable();
					hash.update(chunk);
				}
				if (measured !== size) checkpointUnavailable();
				entries.set(path, {
					type: "file",
					size,
					mode,
					sha256: hash.digest("hex"),
				});
			} finally {
				await file.close();
			}
		}
		return { workspace, workspaceBytes, entries };
	} catch {
		return checkpointUnavailable();
	}
}

export type WorkspaceCheckpointSnapshot = Awaited<
	ReturnType<typeof collectWorkspaceCheckpoint>
>;
export type WorkspaceCheckpointIndex = ReadonlyMap<string, Entry>;
const timestamp = new Date(0);

export function archiveWorkspaceCheckpoint(
	snapshot: WorkspaceCheckpointSnapshot,
	sequence: number,
	baseSequence: number,
	previous?: WorkspaceCheckpointIndex,
) {
	const { entries } = snapshot;
	const tar = pack();
	const body = createGzip();
	const kind: WorkspaceCheckpointArchiveManifestV1["kind"] = previous
		? "delta"
		: "full";
	const removed = new Set(
		[...(previous ?? [])]
			.filter(([name, entry]) => entries.get(name)?.type !== entry.type)
			.map(([name]) => name),
	);
	const deletePaths = [...removed]
		.filter((name) => !removed.has(posix.dirname(name)))
		.sort();
	const manifest: WorkspaceCheckpointArchiveManifestV1 = {
		schemaVersion: 1,
		kind,
		sequence,
		baseSequence,
		deletePaths,
	};
	async function append() {
		const content = Buffer.from(JSON.stringify(manifest));
		if (content.byteLength > maxManifestBytes) checkpointUnavailable();
		tar.entry({ name: "manifest.json", mtime: timestamp }, content);
		for (const [name, entry] of entries) {
			if (JSON.stringify(entry) === JSON.stringify(previous?.get(name)))
				continue;
			const header = { name: `files/${name}`, mtime: timestamp };
			if (entry.type === "file") {
				const file = await openFile(snapshot.workspace, name);
				try {
					const stream = tar.entry({
						...header,
						size: entry.size,
						mode: 0o600 | entry.mode,
					});
					const hash = createHash("sha256");
					async function* bytes() {
						for await (const chunk of fileBytes(file)) {
							hash.update(chunk);
							yield chunk;
						}
					}
					await pipeline(Readable.from(bytes()), stream);
					if (hash.digest("hex") !== entry.sha256) checkpointUnavailable();
				} finally {
					await file.close();
				}
			} else if (entry.type === "directory") {
				tar.entry({ ...header, type: "directory", mode: 0o700 });
			} else {
				tar.entry({ ...header, type: "symlink", linkname: entry.target });
			}
		}
		tar.finalize();
	}
	void Promise.all([pipeline(tar, body), append()]).catch(() => {
		tar.destroy();
		body.destroy(new Error("WORKSPACE_CHECKPOINT_UNAVAILABLE"));
	});
	return { kind, body };
}
