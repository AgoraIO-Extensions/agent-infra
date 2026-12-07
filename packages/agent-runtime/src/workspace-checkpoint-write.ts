import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	WorkspaceCheckpointReserveResultV1Schema,
	type WorkspaceCheckpointUploadV1,
	WorkspaceCheckpointUploadV1Schema,
	type WorkspaceCheckpointWriteResultV1,
	workspaceCheckpointLimitBytesV1,
} from "@agent-infra/contracts/files";
import { DurableJsonFile } from "./durable-json.js";
import {
	archiveWorkspaceCheckpoint,
	checkpointUnavailable,
	collectWorkspaceCheckpoint,
	type WorkspaceCheckpointIndex,
	type WorkspaceCheckpointSnapshot,
} from "./workspace-checkpoint-archive.js";

export type CheckpointWrite = {
	operationId: string;
	sequence: number;
	baseSequence: number;
};

type Result = WorkspaceCheckpointWriteResultV1;
type Upload = WorkspaceCheckpointUploadV1;
const partSize = 128 * 1024 ** 2;
const timeoutMs = 120_000;
const maxResponse = 8192;

async function responseJson(response: Response) {
	if (!response.ok || response.redirected || !response.body) {
		await response.body?.cancel();
		checkpointUnavailable();
	}
	let bytes = 0;
	const chunks: Uint8Array[] = [];
	for await (const chunk of response.body) {
		bytes += chunk.length;
		if (bytes > maxResponse) checkpointUnavailable();
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function archiveParts(path: string) {
	const { size } = await stat(path);
	const parts: { sizeBytes: number; sha256: string }[] = [];
	for (let start = 0; start < size; start += partSize) {
		const sizeBytes = Math.min(size - start, partSize);
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(path, {
			start,
			end: start + sizeBytes - 1,
		}))
			hash.update(chunk);
		parts.push({ sizeBytes, sha256: hash.digest("hex") });
	}
	return parts;
}

type Prepared = {
	key: string;
	operationId: string;
	upload: Upload;
	entries: Array<
		[
			string,
			WorkspaceCheckpointIndex extends ReadonlyMap<string, infer Entry>
				? Entry
				: never,
		]
	>;
};
type WriterState = {
	sequence: number;
	index: Array<
		[
			string,
			WorkspaceCheckpointIndex extends ReadonlyMap<string, infer Entry>
				? Entry
				: never,
		]
	>;
	pending?: Prepared;
	completedLifecycleOperation?: string;
};

export class WorkspaceCheckpointWriter {
	private state?: DurableJsonFile<WriterState>;
	private confirmed = new Map<string, Result>();
	private queue = Promise.resolve();
	private readonly staging: string;

	constructor(
		private readonly options: {
			workspace: string;
			staging?: string;
			archivePodUid?: string;
			origin: string;
			serviceToken: string;
			sessionId: string;
			fetch?: typeof fetch;
		},
	) {
		this.staging =
			options.staging ?? join(options.workspace, ".runtime-checkpoint");
	}

	async initialize(sequence: number) {
		const state = await DurableJsonFile.open<WriterState>(
			join(this.staging, "writer.json"),
			{ sequence: 0, index: [] },
		);
		if (state.snapshot().sequence < sequence) {
			const snapshot = await collectWorkspaceCheckpoint(this.options.workspace);
			await state.update((draft) => {
				draft.sequence = sequence;
				draft.index = [...snapshot.entries];
			});
		}
		this.state = state;
	}

	get sequence() {
		return this.state?.snapshot().sequence ?? 0;
	}

	lifecycleProgress(operationId: string) {
		const state = this.state?.snapshot();
		if (state?.completedLifecycleOperation === operationId) return "completed";
		return state?.pending?.key === `lifecycle:${operationId}`
			? "started"
			: "registered";
	}

	async save(
		purpose: "round" | "lifecycle" | "archive",
		binding: Omit<CheckpointWrite, "baseSequence"> & { baseSequence?: number },
	) {
		const previous = this.queue;
		const current = previous.then(() =>
			this.saveOnce(purpose, {
				...binding,
				baseSequence: binding.baseSequence ?? this.sequence,
			}),
		);
		this.queue = current.then(
			() => undefined,
			() => undefined,
		);
		try {
			return await current;
		} catch {
			return checkpointUnavailable();
		}
	}

	private async saveOnce(
		purpose: "round" | "lifecycle" | "archive",
		write: CheckpointWrite,
	) {
		const { baseSequence, operationId, sequence } = write;
		const path = join(this.staging, operationId + ".tgz");
		const key = `${purpose}:${operationId}`;
		const state = this.state ?? checkpointUnavailable();
		const local = state.snapshot();
		const prior = this.confirmed.get(key);
		if (prior) return prior;
		const root = `${this.options.origin}/internal/v1/files/conversations/${encodeURIComponent(this.options.sessionId)}/checkpoints/${purpose}`;
		const fetcher = this.options.fetch ?? fetch;
		const headers = {
			authorization: `Bearer ${this.options.serviceToken}`,
			"x-platform-checkpoint-operation": operationId,
			...(purpose === "archive" &&
				this.options.archivePodUid && {
					"x-platform-archive-pod-uid": this.options.archivePodUid,
				}),
		};
		const request = (suffix: string, options: RequestInit = {}) =>
			fetcher(root + suffix, {
				...options,
				credentials: "omit",
				redirect: "error",
				headers: { ...headers, ...options.headers },
				signal: AbortSignal.timeout(timeoutMs),
			});
		// Confirmation is tied to this operation. A lost reply can be recovered
		// after a container restart without inventing a replacement archive.
		const reread = await request("/confirm", { method: "POST" });
		if (reread.ok) {
			const result = WorkspaceCheckpointReserveResultV1Schema.parse(
				await responseJson(reread),
			);
			if (result.outcome !== "saved" && result.outcome !== "over_limit")
				checkpointUnavailable();
			const pending = local.pending?.key === key ? local.pending : undefined;
			if (result.sequence !== sequence) checkpointUnavailable();
			await state.update(
				(draft) => {
					if (result.outcome === "saved" && sequence > draft.sequence) {
						draft.sequence = sequence;
						draft.index = pending?.entries ?? [];
					}
					if (pending) delete draft.pending;
					if (purpose === "lifecycle")
						draft.completedLifecycleOperation = operationId;
				},
				{ skipUnchanged: true },
			);
			this.confirmed.set(key, result);
			await rm(path, { force: true });
			return result;
		}
		await reread.body?.cancel();
		if (reread.status !== 404 && reread.status !== 409) checkpointUnavailable();
		let prepared = local.pending?.key === key ? local.pending : undefined;
		if (local.pending && !prepared)
			await rm(join(this.staging, local.pending.operationId + ".tgz"), {
				force: true,
			});
		const prepare = async (
			snapshot: WorkspaceCheckpointSnapshot,
			previous?: WorkspaceCheckpointIndex,
		) => {
			const { workspaceBytes } = snapshot;
			let upload: Upload;
			if (workspaceBytes > workspaceCheckpointLimitBytesV1) {
				upload = { kind: "over_limit", workspaceBytes, baseSequence };
			} else {
				await mkdir(this.staging, { mode: 0o700, recursive: true });
				const archive = archiveWorkspaceCheckpoint(
					snapshot,
					sequence,
					baseSequence,
					previous,
				);
				await pipeline(archive.body, createWriteStream(path, { mode: 0o600 }));
				const staged = await open(path, "r");
				try {
					await staged.sync();
				} finally {
					await staged.close();
				}
				upload = {
					kind: archive.kind,
					workspaceBytes,
					baseSequence,
					parts: await archiveParts(path),
				};
			}
			prepared = { key, operationId, upload, entries: [...snapshot.entries] };
			await state.update((draft) => {
				draft.pending = prepared;
			});
			return prepared;
		};
		const reserve = async (upload: Upload) =>
			WorkspaceCheckpointReserveResultV1Schema.parse(
				await responseJson(
					await request("", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(
							WorkspaceCheckpointUploadV1Schema.parse(upload),
						),
					}),
				),
			);
		prepared ??= await prepare(
			await collectWorkspaceCheckpoint(this.options.workspace),
			local.sequence === baseSequence && baseSequence > 0 && local.index.length
				? new Map(local.index)
				: undefined,
		);
		let result = await reserve(prepared.upload);
		if (
			result.outcome === "full_required" &&
			prepared.upload.kind === "delta"
		) {
			prepared = await prepare(
				await collectWorkspaceCheckpoint(this.options.workspace),
			);
			result = await reserve(prepared.upload);
		}
		if (result.outcome === "full_required" || result.sequence !== sequence)
			checkpointUnavailable();
		if (result.outcome === "upload") {
			const { upload } = prepared;
			if (
				upload.kind === "over_limit" ||
				result.received.length !== upload.parts.length
			)
				checkpointUnavailable();
			for (const [index, part] of upload.parts.entries()) {
				if (result.received[index]) continue;
				const start = index * partSize;
				const response = await request(`/parts/${index}`, {
					method: "PUT",
					headers: {
						"content-type": "application/octet-stream",
						"content-length": String(part.sizeBytes),
					},
					body: Readable.toWeb(
						createReadStream(path, {
							start,
							end: start + part.sizeBytes - 1,
						}),
					),
					...{ duplex: "half" },
				});
				if (response.status !== 204 || response.redirected) {
					await response.body?.cancel();
					checkpointUnavailable();
				}
			}
			result = WorkspaceCheckpointReserveResultV1Schema.parse(
				await responseJson(await request("/confirm", { method: "POST" })),
			);
		}
		if (
			(result.outcome !== "saved" && result.outcome !== "over_limit") ||
			result.sequence !== sequence ||
			(result.outcome === "over_limit") !==
				(prepared.upload.kind === "over_limit")
		)
			checkpointUnavailable();
		const complete = prepared;
		await state.update((draft) => {
			if (result.outcome === "saved") {
				draft.sequence = sequence;
				draft.index = complete.entries;
			}
			delete draft.pending;
			if (purpose === "lifecycle")
				draft.completedLifecycleOperation = operationId;
		});
		this.confirmed.set(key, result);
		await rm(path, { force: true });
		return result;
	}
}
