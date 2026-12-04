import { type KeyObject, randomUUID, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	DurableJsonFile,
	RuntimeHostError,
	type RuntimeHostOptions,
} from "@agent-infra/agent-runtime";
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
import { WorkspaceCheckpointWriter } from "./workspace-checkpoint-write.js";

type Scope = {
	agentId: string;
	sessionId: string;
	sandboxId: string;
	podUid: string;
	sessionGeneration: number;
	resourceFence: number;
};
type Control = {
	intentId: string;
	proofId: string;
	phase: "freeze" | "save" | "resume";
	done: boolean;
	operationId?: string;
	sequence?: number;
};
type CheckpointState = {
	podUid: string;
	rounds: Record<string, WorkspaceCheckpointRoundBindingV1>;
	fences: Record<string, number>;
	control?: Control;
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
	let freezing = false;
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
					if (existing && !isDeepStrictEqual(existing, binding))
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
					await writer.save("round", binding);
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

	async function control(value: unknown) {
		const { grant, ...request } =
			WorkspaceCheckpointHostRequestV1Schema.parse(value);
		const expiresAt = authenticate(request, grant);
		if (request.action === "read_restore")
			return { ...request, result: evidence };

		const state = local.snapshot();
		if (request.deliveryFence < (state.fences[request.itemId] ?? 0))
			rejectControl();
		const original = state.control;
		const same = original?.intentId === request.intentId;
		const started = same && original.phase === request.action;
		if (
			(request.action !== "freeze" &&
				(!same || original.proofId !== request.proofId)) ||
			(started &&
				request.action === "save" &&
				(original.operationId !== request.operationId ||
					original.sequence !== request.sequence)) ||
			(request.action === "freeze" &&
				original &&
				original.phase !== "resume" &&
				!same)
		)
			rejectControl();
		const decision = await admission(request, grant, !started);
		if (Date.now() >= expiresAt || (decision === "verify" && !started))
			rejectControl();
		const proofId = same ? original.proofId : randomUUID();
		const next = {
			intentId: request.intentId,
			phase: request.action,
			proofId,
			done: started && original.done,
			...(request.action === "save" && {
				operationId: request.operationId,
				sequence: request.sequence,
			}),
		};
		await local.update((draft) => {
			draft.fences[request.itemId] = request.deliveryFence;
			draft.control = next;
		});
		if (Date.now() >= expiresAt) rejectControl();
		if (request.action === "freeze") {
			if (!next.done) {
				freezing = true;
				try {
					await Promise.allSettled([...active]);
					if (Date.now() >= expiresAt) rejectControl();
					await input.quiesce();
					await input.verifyQuiescence?.();
					await local.update((draft) => {
						draft.control = { ...next, done: true };
					});
				} finally {
					freezing = false;
				}
			}
			return { ...request, result: { proofId } };
		}
		if (request.action === "resume") {
			if (!next.done) {
				await Promise.allSettled([...runs.values()]);
				if (Date.now() >= expiresAt) rejectControl();
				await local.update((draft) => {
					draft.control = { ...next, done: true };
				});
			}
			return { ...request, result: { proofId, outcome: "resumed" } };
		}
		if (next.sequence === undefined || !next.operationId) rejectControl();
		const key = `lifecycle:${next.operationId}`;
		if (!runs.has(key)) {
			const save = writer.save("lifecycle", {
				operationId: next.operationId,
				sequence: next.sequence,
			});
			runs.set(key, save);
			void save.catch(() => {
				runs.delete(key);
			});
		}
		return { ...request, result: { outcome: "accepted" } };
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
			const frozen = local.snapshot().control;
			if (freezing || (frozen && !(frozen.phase === "resume" && frozen.done)))
				rejectControl(503);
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
