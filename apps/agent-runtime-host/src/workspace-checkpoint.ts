import { type KeyObject, randomUUID, verify } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	DurableJsonFile,
	RuntimeHostError,
	type RuntimeHostOptions,
} from "@agent-infra/agent-runtime";
import { WorkspaceCheckpointWriter } from "@agent-infra/agent-runtime/workspace-checkpoint";
import {
	type WorkspaceCheckpointControlActionV1,
	WorkspaceCheckpointControlAdmissionResultV1Schema,
	WorkspaceCheckpointControlGrantClaimsV1Schema,
	WorkspaceCheckpointHostRequestV1Schema,
	WorkspaceCheckpointHostResponseV1Schema,
	WorkspaceCheckpointRestoreEvidenceV1Schema,
	type WorkspaceCheckpointRoundBindingV1,
	workspaceCheckpointControlAdmissionPathV1,
} from "@agent-infra/contracts/files";

type Scope = {
	agentId: string;
	sessionId: string;
	sandboxId: string;
	podUid: string;
	sessionGeneration: number;
	resourceFence: number;
};
// Only the p1 acceptance operator can arm this file in the Host-only /tmp mount.
async function holdConfirmedPiAcceptanceRound(
	directory: string,
	binding: Scope & { executionId: string; sequence: number },
) {
	try {
		const mount = await lstat(directory);
		if (!mount.isDirectory() || (mount.mode & 0o777) !== 0o700) return;
		const file = await open(
			join(directory, "intent.json"),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		let raw: string;
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > 1024 || (info.mode & 0o777) !== 0o600)
				return;
			const buffer = Buffer.alloc(1025);
			const { bytesRead } = await file.read(buffer);
			if (bytesRead > 1024) return;
			raw = buffer.toString("utf8", 0, bytesRead);
		} finally {
			await file.close();
		}
		const { expiresAt, ...expected } = JSON.parse(raw);
		const now = Date.now();
		if (
			!Number.isSafeInteger(expiresAt) ||
			expiresAt <= now ||
			expiresAt > now + 120_000 ||
			!isDeepStrictEqual(expected, binding)
		)
			return;
		const releaseAt = Math.min(expiresAt, now + 20_000);
		await writeFile(
			join(directory, "confirmed.json"),
			JSON.stringify({ ...binding, releaseAt }),
			{ flag: "wx", mode: 0o600 },
		);
		await delay(Math.max(0, releaseAt - Date.now()));
	} catch {
		// Unarmed or unavailable acceptance evidence leaves the normal round path in place.
	}
}

type Control = {
	intentId: string;
	proofId: string;
	phase: "freeze" | "save" | "resume";
	progress: "registered" | "started" | "completed";
	operationId?: string;
	sequence?: number;
};
type CheckpointState = {
	podUid: string;
	rounds: Record<string, WorkspaceCheckpointRoundBindingV1>;
	fences: Record<string, number>;
	control?: Control;
	frozen?: true;
};
type LocalBinding = {
	conversationId: string;
	agentId: string;
	sessionGeneration: number;
};

function rejectControl(status: 403 | 503 = 403): never {
	throw new RuntimeHostError(
		status === 403
			? "WORKSPACE_CHECKPOINT_UNAUTHORIZED"
			: "WORKSPACE_CHECKPOINT_PENDING",
		"Workspace checkpoint is unavailable",
		status,
		status === 503,
	);
}

export async function openRuntimeWorkspaceCheckpoint(input: {
	scope: Scope;
	dataDirectory: string;
	evidencePath: string;
	fileExchange: { origin: string; serviceToken: string };
	serviceToken: string;
	keyId: string;
	publicKey: KeyObject;
	issuer: string;
	quiesce: () => Promise<void>;
	verifyQuiescence?: () => Promise<void>;
	podLossAcceptanceDirectory?: string;
	fetch?: typeof fetch;
}) {
	const { scope } = input;
	const workspace = dirname(input.dataDirectory);
	const evidence = WorkspaceCheckpointRestoreEvidenceV1Schema.parse(
		JSON.parse(await readFile(input.evidencePath, "utf8")),
	);
	if (evidence.podUid !== scope.podUid) rejectControl();
	const local = await DurableJsonFile.open<CheckpointState>(
		join(workspace, ".runtime-checkpoint", "control.json"),
		{ podUid: scope.podUid, rounds: {}, fences: {} },
	);
	if (local.snapshot().podUid !== scope.podUid) rejectControl();
	const writer = new WorkspaceCheckpointWriter({
		workspace,
		...input.fileExchange,
		sessionId: scope.sessionId,
		fetch: input.fetch,
	});
	await writer.initialize(evidence.sequence);
	const runs = new Map<string, Promise<unknown>>();
	let queue = Promise.resolve();
	let saveJob: Promise<void> | undefined;
	const active = new Set<Promise<unknown>>();
	function assertBinding(request: LocalBinding) {
		if (
			request.agentId !== scope.agentId ||
			request.conversationId !== scope.sessionId ||
			request.sessionGeneration !== scope.sessionGeneration
		)
			rejectControl();
	}
	const workspaceCheckpoint: NonNullable<
		RuntimeHostOptions["workspaceCheckpoint"]
	> = {
		sequence: evidence.sequence,
		hasLocalRound: (executionId, sequence) =>
			local.snapshot().rounds[`execution:${executionId}`]?.sequence ===
			sequence,
		assertBinding,
		async prepare(request, binding) {
			assertBinding(request);
			if (binding.sequence <= evidence.sequence) return;
			if (binding.sequence <= binding.baseSequence) rejectControl();
			await local.update(
				(state) => {
					const key = `execution:${request.executionId}`;
					const existing = state.rounds[key];
					// The Host Store only advances this sequence on a durable, proven-unsubmitted rearm.
					if (
						existing &&
						existing.sequence >= binding.sequence &&
						!isDeepStrictEqual(existing, binding)
					)
						rejectControl();
					state.rounds[key] = binding;
				},
				{ skipUnchanged: true },
			);
		},
		async settle(executionId, sequence, quiesce) {
			if (sequence <= evidence.sequence) return;
			const key = `execution:${executionId}`;
			const binding = local.snapshot().rounds[key];
			if (!binding || binding.sequence !== sequence) rejectControl(503);
			try {
				const existing = runs.get(key);
				if (existing) {
					await existing;
					return;
				}
				const save = (async () => {
					await quiesce();
					await input.verifyQuiescence?.();
					const result = await writer.save("round", binding);
					if (result.outcome === "saved" && input.podLossAcceptanceDirectory)
						await holdConfirmedPiAcceptanceRound(
							input.podLossAcceptanceDirectory,
							{ ...scope, executionId, sequence },
						);
				})();
				runs.set(key, save);
				try {
					await save;
				} catch (error) {
					runs.delete(key);
					throw error;
				}
			} catch {
				rejectControl(503);
			}
		},
	};
	const fetcher = input.fetch ?? fetch;
	async function admission(
		request: WorkspaceCheckpointControlActionV1,
		grant: string,
		retryUnstarted: boolean,
	) {
		const response = await fetcher(
			input.fileExchange.origin + workspaceCheckpointControlAdmissionPathV1,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${input.serviceToken}`,
					"content-type": "application/json",
				},
				redirect: "error",
				credentials: "omit",
				signal: AbortSignal.timeout(3000),
				body: JSON.stringify({ request, grant, retryUnstarted }),
			},
		);
		if (!response.ok || response.redirected) {
			await response.body?.cancel();
			rejectControl();
		}
		const bytes = await response.text();
		if (bytes.length > 128) rejectControl();
		return WorkspaceCheckpointControlAdmissionResultV1Schema.parse(
			JSON.parse(bytes),
		).outcome;
	}
	function authenticate(
		request: WorkspaceCheckpointControlActionV1,
		grant: string,
	) {
		const [header, payload, signature] = grant.split(".");
		if (!header || !payload || !signature) rejectControl();
		const jwk = JSON.parse(Buffer.from(header, "base64url").toString());
		if (
			jwk.alg !== "EdDSA" ||
			jwk.kid !== input.keyId ||
			!verify(
				null,
				Buffer.from(`${header}.${payload}`, "ascii"),
				input.publicKey,
				Buffer.from(signature, "base64url"),
			)
		)
			rejectControl();
		const claims = WorkspaceCheckpointControlGrantClaimsV1Schema.parse(
			JSON.parse(Buffer.from(payload, "base64url").toString()),
		);
		const now = Date.now();
		if (
			claims.issuer !== input.issuer ||
			claims.issuedAt > now + 1000 ||
			claims.expiresAt <= now ||
			claims.expiresAt <= claims.issuedAt ||
			claims.expiresAt - claims.issuedAt > 30_000 ||
			!isDeepStrictEqual(request, claims.request) ||
			Object.entries(scope).some(
				([key, value]) => request[key as keyof Scope] !== value,
			)
		)
			rejectControl();
		return claims.expiresAt;
	}

	function continueStartedSave(control: Control) {
		const { operationId, sequence } = control;
		if (!operationId || sequence === undefined || saveJob) return;
		const run = async () => {
			while (isDeepStrictEqual(local.snapshot().control, control)) {
				try {
					// A started save keeps its original file operation. The file
					// data plane independently rechecks the live lifecycle authority.
					await writer.save("lifecycle", { operationId, sequence });
					await local.update((draft) => {
						if (isDeepStrictEqual(draft.control, control))
							draft.control = { ...control, progress: "completed" };
					});
					return;
				} catch {
					await delay(1000, undefined, { ref: false });
				}
			}
		};
		saveJob = run().finally(() => {
			saveJob = undefined;
		});
		void saveJob.catch(() => undefined);
	}

	async function control(value: unknown) {
		const { grant, ...request } =
			WorkspaceCheckpointHostRequestV1Schema.parse(value);
		const expiresAt = authenticate(request, grant);
		if (request.action === "read_restore")
			return { ...request, result: evidence };
		const assertCurrent = () => {
			if (Date.now() >= expiresAt) rejectControl();
		};
		const state = local.snapshot();
		if (request.deliveryFence < (state.fences[request.itemId] ?? 0))
			rejectControl();
		const original = state.control;
		const same = original?.intentId === request.intentId;
		const sameAction = same && original.phase === request.action;
		const resumed =
			sameAction &&
			request.action === "resume" &&
			original.progress === "completed";
		if (
			(request.action !== "freeze" &&
				(!same ||
					original.proofId !== request.proofId ||
					(!state.frozen && !resumed))) ||
			(sameAction &&
				request.action === "save" &&
				(original.operationId !== request.operationId ||
					original.sequence !== request.sequence)) ||
			(request.action === "freeze" && state.frozen && !same)
		)
			rejectControl();

		const decision = await admission(
			request,
			grant,
			!sameAction || original.progress === "registered",
		);
		assertCurrent();
		const proofId = same ? original.proofId : randomUUID();
		const result =
			request.action === "freeze"
				? { proofId }
				: request.action === "resume"
					? { proofId, outcome: "resumed" }
					: { outcome: "accepted" };
		if (decision === "verify") {
			if (!sameAction || original.progress === "registered") rejectControl();
			const observedFreeze =
				original.phase === "freeze" && original.progress === "started";
			if (observedFreeze) {
				if (active.size || !input.verifyQuiescence) rejectControl(503);
				await input.verifyQuiescence();
			}
			if (original.phase === "resume" && original.progress !== "completed")
				rejectControl();
			await local.update((draft) => {
				assertCurrent();
				draft.fences[request.itemId] = request.deliveryFence;
				if (observedFreeze)
					draft.control = { ...original, progress: "completed" };
			});
			return { ...request, result };
		}
		if (sameAction && original.progress !== "registered") rejectControl();
		const next: Control = {
			intentId: request.intentId,
			phase: request.action,
			proofId,
			progress: "registered",
			...(request.action === "save" && {
				operationId: request.operationId,
				sequence: request.sequence,
			}),
		};
		await local.update((draft) => {
			assertCurrent();
			draft.fences[request.itemId] = request.deliveryFence;
			draft.control = next;
		});
		if (request.action === "resume") {
			await Promise.allSettled([...runs.values(), saveJob]);
			await local.update((draft) => {
				assertCurrent();
				draft.control = { ...next, progress: "completed" };
				delete draft.frozen;
			});
			return { ...request, result };
		}
		const started = { ...next, progress: "started" } as const;
		await local.update((draft) => {
			assertCurrent();
			draft.control = started;
			if (request.action === "freeze") draft.frozen = true;
		});
		if (request.action === "freeze") {
			await Promise.allSettled([...active]);
			assertCurrent();
			await input.quiesce();
			await input.verifyQuiescence?.();
			await local.update((draft) => {
				draft.control = { ...started, progress: "completed" };
			});
		} else {
			if (Date.now() >= expiresAt) {
				await local.update((draft) => {
					draft.control = next;
				});
				rejectControl();
			}
			continueStartedSave(started);
		}
		return { ...request, result };
	}
	const previous = local.snapshot().control;
	if (
		previous?.phase === "save" &&
		previous.progress === "started" &&
		previous.operationId
	) {
		const progress = writer.lifecycleProgress(previous.operationId);
		if (progress === "started") continueStartedSave(previous);
		else
			await local.update((draft) => {
				draft.control = { ...previous, progress };
			});
	}

	return {
		workspaceCheckpoint,
		async handle(value: unknown) {
			const next = queue.then(() => control(value));
			queue = next.then(
				() => undefined,
				() => undefined,
			);
			try {
				return WorkspaceCheckpointHostResponseV1Schema.parse(await next);
			} catch (error) {
				if (error instanceof RuntimeHostError) throw error;
				return rejectControl();
			}
		},
		async guard(run: () => Promise<unknown>) {
			if (local.snapshot().frozen) rejectControl(503);
			const current = run();
			active.add(current);
			try {
				await current;
			} finally {
				active.delete(current);
			}
		},
	};
}
