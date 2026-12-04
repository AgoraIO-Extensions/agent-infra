import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join, posix } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { createGunzip } from "node:zlib";
import {
	canonicalWorkspaceCheckpointChainV1,
	WorkspaceCheckpointArchiveManifestV1Schema,
	WorkspaceCheckpointOperationIdV1Schema,
	WorkspaceCheckpointRestoreEvidenceV1Schema,
	type WorkspaceCheckpointRestoreV1,
	WorkspaceCheckpointRestoreV1Schema,
} from "@agent-infra/contracts/files";
import { extract, type Header as TarHeader } from "tar-stream";

const maxWorkspaceBytes = 10 * 1024 ** 3;
const maxManifestBytes = 8 * 1024 ** 2;
const maxEntries = 250_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const rootNames = ["runtime", "pi-paseo-state", "pi-paseo-workspaces"];
const excluded = new Set([
	"tmp",
	"node_modules",
	".cache",
	".npm",
	".pnpm-store",
	"__pycache__",
]);
const nativeProtected = new Set([
	".ssh",
	".gnupg",
	".config",
	"credentials.json",
	"auth.json",
	".npmrc",
]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

type RestoreSource = {
	origin: string;
	sessionId: string;
	token: string;
	operationId: string;
	sequence: number;
	chainSha256?: string;
};

class CheckpointRestoreError extends Error {}

function invalid(): never {
	throw new CheckpointRestoreError("WORKSPACE_CHECKPOINT_INVALID");
}

function pathScope(path: string) {
	const parts = path.split("/");
	const [root, branch, leaf] = parts;
	if (
		Buffer.byteLength(path) > 4096 ||
		/\p{Cc}/u.test(path) ||
		path.includes("\\") ||
		parts.some(
			(name) => !name || name === "." || name === ".." || excluded.has(name),
		) ||
		!root ||
		!rootNames.includes(root)
	)
		invalid();
	if (!branch) return { root, directory: true };
	if (root === "runtime") {
		if (branch === "host.json" && parts.length === 2)
			return { root: path, directory: false };
		if (branch !== "pi-driver" && branch !== "paseo") invalid();
		if (parts.slice(2).some((name) => nativeProtected.has(name))) invalid();
		if (
			branch === "paseo" &&
			leaf &&
			!["home", "state", "config"].includes(leaf)
		)
			invalid();
		return { root: `${root}/${branch}`, directory: !leaf };
	}
	if (!uuid.test(branch)) invalid();
	if (!leaf) return { root: `${root}/${branch}`, directory: true };
	if (root === "pi-paseo-workspaces" && leaf !== "workspace") invalid();
	if (
		root === "pi-paseo-state" &&
		(!["home", "state", "paseo", "config"].includes(leaf) ||
			parts.slice(3).some((name) => nativeProtected.has(name)))
	)
		invalid();
	return { root: `${root}/${branch}/${leaf}`, directory: parts.length === 3 };
}

async function status(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return null;
	});
}

async function destination(root: string, path: string, createParents: boolean) {
	const parts = path.split("/");
	const name = parts.pop();
	if (!name) invalid();
	let directory = root;
	for (const part of parts) {
		directory = join(directory, part);
		const entry = await status(directory);
		if (!entry && !createParents) return undefined;
		if (!entry) await mkdir(directory, { mode: 0o700 });
		else if (!entry.isDirectory()) invalid();
	}
	return join(directory, name);
}

async function resolveLink(root: string, path: string, value: string) {
	const scope = pathScope(path).root;
	const pending = [value];
	let resolved = posix.dirname(path);
	let links = 0;
	while (pending.length) {
		const part = pending.shift();
		if (!part || part === ".") continue;
		if (part.startsWith("/") || part.includes("\\") || /\p{Cc}/u.test(part))
			invalid();
		if (part.includes("/")) {
			pending.unshift(...part.split("/"));
			continue;
		}
		resolved = part === ".." ? posix.dirname(resolved) : `${resolved}/${part}`;
		if (resolved !== scope && !resolved.startsWith(`${scope}/`)) invalid();
		pathScope(resolved);
		const entry = await status(join(root, resolved));
		if (entry?.isSymbolicLink()) {
			if (++links > 40) invalid();
			pending.unshift(await readlink(join(root, resolved)));
			resolved = posix.dirname(resolved);
		}
	}
}

async function verifyTree(directory: string) {
	let bytes = 0;
	let entries = 0;
	async function walk(prefix: string) {
		for (const entry of await readdir(join(directory, prefix), {
			withFileTypes: true,
		})) {
			if (++entries > maxEntries) invalid();
			const name = posix.join(prefix, entry.name);
			const path = join(directory, name);
			if (entry.isDirectory()) await walk(name);
			else if (entry.isSymbolicLink())
				await resolveLink(directory, name, await readlink(path));
			else {
				bytes += (await lstat(path)).size;
				if (bytes > maxWorkspaceBytes) invalid();
			}
		}
	}
	await walk("");
	return bytes;
}

async function boundedBytes(stream: AsyncIterable<unknown>, limit: number) {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of stream) {
		if (!(chunk instanceof Uint8Array)) invalid();
		size += chunk.byteLength;
		if (size > limit) invalid();
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, size);
}

type Archive = WorkspaceCheckpointRestoreV1["chain"][number];

async function applyArchive(input: {
	archive: Archive;
	baseSequence: number;
	directory: string;
	chunks: AsyncIterable<Uint8Array>;
	signal: AbortSignal;
}) {
	const { archive, baseSequence, directory, chunks, signal } = input;
	let first = true;
	let unpacked = 0;
	const entries = new Set<string>();
	const unpack = extract();
	unpack.on("entry", (header, stream, next) => {
		async function handle({ name, type, mode, size, linkname }: TarHeader) {
			if (first) {
				first = false;
				if (name !== "manifest.json" || type !== "file") invalid();
				const manifest = WorkspaceCheckpointArchiveManifestV1Schema.parse(
					JSON.parse(utf8.decode(await boundedBytes(stream, maxManifestBytes))),
				);
				if (
					manifest.kind !== archive.kind ||
					manifest.sequence !== archive.sequence ||
					(archive.kind === "full" && manifest.deletePaths.length !== 0) ||
					(archive.kind === "delta" &&
						manifest.baseSequence !== baseSequence) ||
					manifest.deletePaths.length > maxEntries ||
					new Set(manifest.deletePaths).size !== manifest.deletePaths.length
				)
					invalid();
				for (const deletion of manifest.deletePaths) {
					pathScope(deletion);
					const path = await destination(directory, deletion, false);
					if (path) await rm(path, { recursive: true, force: true });
				}
				return;
			}
			if (type === "directory" && (name === "files" || name === "files/")) {
				if (entries.has("files")) invalid();
				entries.add("files");
				return;
			}
			if (
				!name.startsWith("files/") ||
				!type ||
				!["file", "directory", "symlink"].includes(type)
			)
				invalid();
			const path =
				type === "directory" ? name.slice(6).replace(/\/$/, "") : name.slice(6);
			const scope = pathScope(path);
			if (
				(scope.directory && type !== "directory") ||
				entries.has(path) ||
				entries.size >= maxEntries
			)
				invalid();
			entries.add(path);
			if (
				!Number.isSafeInteger(size) ||
				size === undefined ||
				size < 0 ||
				(type !== "file" && size !== 0)
			)
				invalid();
			unpacked += size;
			if (unpacked > archive.workspaceBytes) invalid();
			const target = await destination(directory, path, true);
			if (!target) invalid();
			const previous = await status(target);
			if (type === "directory") {
				if (!previous) await mkdir(target, { mode: 0o700 });
				else if (!previous.isDirectory()) invalid();
				return;
			}
			if (previous?.isDirectory()) invalid();
			if (previous) await rm(target);
			if (type === "symlink") {
				if (!linkname || Buffer.byteLength(linkname) > 4096) invalid();
				await symlink(linkname, target);
			} else {
				await pipeline(
					stream,
					createWriteStream(target, {
						flags: "wx",
						mode: 0o600 | ((mode ?? 0) & 0o111),
					}),
					{ signal },
				);
			}
		}
		void handle(header).then(
			() => next(),
			(error: Error) => next(error),
		);
	});
	let decoded = 0;
	const limitDecoded = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			decoded += chunk.byteLength;
			if (
				decoded >
				archive.workspaceBytes + maxManifestBytes + 6144 * maxEntries
			)
				return callback(
					new CheckpointRestoreError("WORKSPACE_CHECKPOINT_INVALID"),
				);
			callback(null, chunk);
		},
	});
	await pipeline(Readable.from(chunks), createGunzip(), limitDecoded, unpack, {
		signal,
	});
	if (first || (await verifyTree(directory)) !== archive.workspaceBytes)
		invalid();
}

async function restoreChain(input: {
	source: RestoreSource;
	directory: string;
	fetch: typeof fetch;
	signal: AbortSignal;
}) {
	const { source, directory, fetch: request, signal } = input;
	const origin = new URL(source.origin);
	if (
		origin.origin !== source.origin ||
		!["http:", "https:"].includes(origin.protocol) ||
		!source.token ||
		!WorkspaceCheckpointOperationIdV1Schema.safeParse(source.operationId)
			.success
	)
		invalid();
	const root = `/internal/v1/files/conversations/${encodeURIComponent(source.sessionId)}/checkpoints/restore`;
	async function get(path: string) {
		const response = await request(new URL(path, origin), {
			headers: {
				authorization: `Bearer ${source.token}`,
				"x-platform-checkpoint-operation": source.operationId,
			},
			redirect: "error",
			credentials: "omit",
			signal,
		});
		if (!response.ok || response.redirected || !response.body) {
			await response.body?.cancel();
			throw new CheckpointRestoreError(
				response.status === 404
					? "WORKSPACE_CHECKPOINT_UNAVAILABLE"
					: "WORKSPACE_CHECKPOINT_TRANSFER_FAILED",
			);
		}
		return Readable.fromWeb(response.body);
	}
	const metadata = WorkspaceCheckpointRestoreV1Schema.parse(
		JSON.parse(utf8.decode(await boundedBytes(await get(root), 1024 ** 2))),
	);
	if (metadata.sequence !== source.sequence || metadata.chain.length > 65)
		invalid();
	if (source.sequence === 0) {
		if (metadata.chain.length || source.chainSha256 !== undefined) invalid();
		return;
	}
	const chainSha256 = createHash("sha256")
		.update(canonicalWorkspaceCheckpointChainV1(metadata))
		.digest("hex");
	if (
		chainSha256 !== source.chainSha256 ||
		metadata.chain.at(-1)?.sequence !== source.sequence
	)
		invalid();
	let index = 0;
	let baseSequence = 0;
	for (const archive of metadata.chain) {
		if (
			archive.kind !== (baseSequence ? "delta" : "full") ||
			archive.sequence <= baseSequence ||
			archive.workspaceBytes > maxWorkspaceBytes ||
			!archive.parts.length ||
			archive.parts.length > 128
		)
			invalid();
		async function* parts() {
			for (const part of archive.parts) {
				if (part.sizeBytes < 1 || part.sizeBytes > 1024 ** 3) invalid();
				const hash = createHash("sha256");
				let bytes = 0;
				for await (const chunk of await get(`${root}/parts/${index++}`)) {
					bytes += chunk.length;
					if (bytes > part.sizeBytes) invalid();
					hash.update(chunk);
					yield chunk;
				}
				if (bytes !== part.sizeBytes || hash.digest("hex") !== part.sha256)
					throw new CheckpointRestoreError(
						"WORKSPACE_CHECKPOINT_DIGEST_MISMATCH",
					);
			}
		}
		await applyArchive({
			archive,
			baseSequence,
			directory,
			chunks: parts(),
			signal,
		});
		baseSequence = archive.sequence;
	}
	return chainSha256;
}

/** No Runtime container can start before this init has published the whole verified tree. */
export async function restoreWorkspaceCheckpointV1(input: {
	workspacePath: string;
	podUid: string;
	source?: RestoreSource;
	fetch?: typeof fetch;
	signal?: AbortSignal;
}) {
	const { workspacePath, podUid, source } = input;
	const signal = input.signal ?? AbortSignal.timeout(600_000);
	if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(podUid)) invalid();
	await mkdir(workspacePath, { recursive: true });
	const stage = join(workspacePath, ".checkpoint-restore");
	await rm(stage, { recursive: true, force: true });
	// Only a Pod without a completed receipt may retry publication.
	for (const root of rootNames)
		await rm(join(workspacePath, root), { recursive: true, force: true });
	await mkdir(stage, { mode: 0o700 });
	try {
		const chainSha256 =
			source &&
			(await restoreChain({
				source,
				directory: stage,
				fetch: input.fetch ?? fetch,
				signal,
			}));
		signal.throwIfAborted();
		for (const root of rootNames) {
			const path = join(workspacePath, root);
			const restored = join(stage, root);
			if (await status(restored)) await rename(restored, path);
		}
		return {
			schemaVersion: 1 as const,
			podUid,
			sequence: source?.sequence ?? 0,
			...(chainSha256 ? { chainSha256 } : {}),
		};
	} catch (error) {
		if (error instanceof CheckpointRestoreError) throw error;
		throw new CheckpointRestoreError("WORKSPACE_CHECKPOINT_INVALID");
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const env = process.env;
		const operationId = env.PLATFORM_CHECKPOINT_OPERATION;
		const podUid = env.PLATFORM_CHECKPOINT_POD_UID ?? "";
		const sequence = operationId ? Number(env.PLATFORM_CHECKPOINT_SEQUENCE) : 0;
		const receipt = "/run/workspace-checkpoint/restore.json";
		const prior = await status(receipt);
		if (prior && (!prior.isFile() || prior.size > 1024)) invalid();
		const evidence = prior
			? WorkspaceCheckpointRestoreEvidenceV1Schema.parse(
					JSON.parse(utf8.decode(await readFile(receipt))),
				)
			: await restoreWorkspaceCheckpointV1({
					workspacePath: "/restore/workspace",
					podUid,
					...(operationId && {
						source: {
							operationId,
							origin: env.PLATFORM_CHECKPOINT_ORIGIN ?? "",
							sessionId: env.PLATFORM_CHECKPOINT_SESSION ?? "",
							token: env.PLATFORM_CHECKPOINT_FILE_TOKEN ?? "",
							sequence,
							chainSha256: env.PLATFORM_CHECKPOINT_CHAIN_SHA256,
						},
					}),
				});
		if (
			evidence.podUid !== podUid ||
			evidence.sequence !== sequence ||
			("chainSha256" in evidence ? evidence.chainSha256 : undefined) !==
				env.PLATFORM_CHECKPOINT_CHAIN_SHA256
		)
			invalid();
		if (!prior) {
			const temporary = `${receipt}.tmp`;
			await rm(temporary, { force: true });
			await writeFile(temporary, JSON.stringify(evidence), {
				mode: 0o400,
				flag: "wx",
			});
			await rename(temporary, receipt);
		}
		await writeFile("/dev/termination-log", JSON.stringify(evidence));
	} catch (error) {
		const code =
			error instanceof CheckpointRestoreError
				? error.message
				: "WORKSPACE_CHECKPOINT_INVALID";
		await writeFile("/dev/termination-log", code).catch(() => {});
		process.stderr.write(`${code}\n`);
		process.exitCode = 1;
	}
}
