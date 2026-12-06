import {
	createSessionWorkspaceReclamationV1,
	type SessionWorkspacePvcPortV1,
	type SessionWorkspaceReclamationTargetV1,
	type SessionWorkspaceRetentionPolicyV1,
} from "@agent-infra/platform-core";
import { PostgresSessionWorkspaceReclamationStoreV1 } from "@agent-infra/platform-store";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import { createSessionWorkspaceArchiver } from "./session-workspace-archive.js";

const retentionActor = "deployment-workspace-retention";
const scanIntervalMs = 60_000;

export function sessionWorkspacePvcPort(
	client: WorkerKubernetesClientV1,
): SessionWorkspacePvcPortV1 {
	return {
		async read(name) {
			const pvc = await client.read("PersistentVolumeClaim", name);
			if (!pvc) return null;
			const { uid, resourceVersion, namespace } = pvc.metadata ?? {};
			if (
				namespace !== client.namespace ||
				pvc.metadata?.name !== name ||
				!uid ||
				!resourceVersion
			)
				throw new Error("WORKSPACE_PVC_IDENTITY_MISSING");
			return { uid, resourceVersion };
		},
		async delete(target) {
			await client.delete({
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: {
					namespace: target.namespace,
					name: target.name,
					uid: target.uid,
					resourceVersion: target.resourceVersion,
				},
			});
		},
	};
}

export function startSessionWorkspaceRetention(input: {
	databaseUrl: string;
	policy: SessionWorkspaceRetentionPolicyV1;
	client: WorkerKubernetesClientV1;
	signal: AbortSignal;
	archive?: Omit<
		Parameters<typeof createSessionWorkspaceArchiver>[0],
		"store" | "pvc" | "client"
	> & {
		minimumStoppedMs: number;
	};
}) {
	if (input.policy.namespace !== input.client.namespace)
		throw new Error("WORKSPACE_RETENTION_NAMESPACE_INVALID");
	const store = new PostgresSessionWorkspaceReclamationStoreV1(
		input.databaseUrl,
		input.policy,
		retentionActor,
		input.archive?.minimumStoppedMs,
	);
	const pvc = sessionWorkspacePvcPort(input.client);
	const archiver =
		input.archive &&
		createSessionWorkspaceArchiver({
			...input.archive,
			client: input.client,
			pvc,
			store,
		});
	const reclamation = createSessionWorkspaceReclamationV1(store, pvc);
	let dueAfter = "";
	let pendingAfter = "";
	let checkpointAfter = "";
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<void> | undefined;

	async function execute(target: SessionWorkspaceReclamationTargetV1) {
		await reclamation.execute(target).catch(() => {
			// A retained journal is retried on its original UID/resourceVersion.
			console.warn(
				"WORKSPACE_RETENTION_RECLAMATION_UNCONFIRMED",
				target.sandboxId,
			);
		});
	}

	async function scan() {
		const pending = await store.pendingPvcTargets(pendingAfter);
		pendingAfter = pending.next;
		for (const target of pending.targets) {
			if (stopped || input.signal.aborted) return;
			await execute(target);
		}
		const due = await store.duePvcCandidates(dueAfter);
		dueAfter = due.next;
		for (const candidate of due.candidates) {
			if (stopped || input.signal.aborted) return;
			try {
				const original = await pvc.read(candidate.name);
				if (
					!stopped &&
					!input.signal.aborted &&
					original?.uid === candidate.uid
				)
					await execute({
						...candidate,
						resourceVersion: original.resourceVersion,
					});
			} catch {
				console.warn(
					"WORKSPACE_RETENTION_PVC_READ_UNAVAILABLE",
					candidate.sandboxId,
				);
			}
		}
		const checkpoints = await store.dueCheckpointCandidates(checkpointAfter);
		checkpointAfter = checkpoints.next;
		for (const target of checkpoints.candidates) {
			if (stopped || input.signal.aborted) return;
			await store.prepareCheckpointExpiration(target).catch(() => {
				console.warn(
					"WORKSPACE_CHECKPOINT_EXPIRATION_UNCONFIRMED",
					target.sandboxId,
				);
			});
		}
		if (!stopped && !input.signal.aborted)
			await archiver?.runOnce(input.signal);
	}

	function schedule() {
		if (stopped || input.signal.aborted) return;
		running = scan()
			.catch(() => {
				console.warn("WORKSPACE_RETENTION_SCAN_UNAVAILABLE");
			})
			.finally(() => {
				if (!stopped && !input.signal.aborted)
					timer = setTimeout(schedule, scanIntervalMs).unref();
			});
	}
	schedule();
	return {
		async close() {
			stopped = true;
			clearTimeout(timer);
			await running;
			await store.close();
		},
	};
}
