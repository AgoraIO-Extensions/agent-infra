import { randomUUID, sign } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { registeredSessionPodToken } from "@agent-infra/agent-runtime";
import {
	type WorkspaceCheckpointControlActionV1,
	WorkspaceCheckpointControlActionV1Schema,
	WorkspaceCheckpointHostRequestV1Schema,
	WorkspaceCheckpointHostResponseV1Schema,
	type WorkspaceCheckpointRestoreEvidenceV1,
	WorkspaceCheckpointRestoreEvidenceV1Schema,
	workspaceCheckpointHostControlPathV1,
	workspaceCheckpointHostResponseLimitBytesV1,
} from "@agent-infra/contracts/files";
import type { SessionSandboxReconciliationClaimV1 } from "@agent-infra/platform-core";
import type { V1Endpoints, V1Pod } from "@kubernetes/client-node";
import type { ConversationRuntimeOptionsV2 } from "./conversation-runtime.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import type { SessionSandboxAllocationV1 } from "./session-workload-adapter.js";

type Action<T = WorkspaceCheckpointControlActionV1> =
	T extends WorkspaceCheckpointControlActionV1
		? Omit<
				T,
				| "schemaVersion"
				| "requestId"
				| "agentId"
				| "sessionId"
				| "sandboxId"
				| "podUid"
				| "sessionGeneration"
				| "resourceFence"
				| "intentId"
				| "itemId"
				| "leaseOwner"
				| "deliveryFence"
			>
		: never;

interface CheckpointControlRequest {
	readonly allocation: SessionSandboxAllocationV1;
	readonly claim: Pick<
		SessionSandboxReconciliationClaimV1,
		"itemId" | "leaseOwner" | "deliveryFence"
	>;
	readonly intentId: string;
	readonly podUid: string;
	readonly action: Action;
	readonly signing: ConversationRuntimeOptionsV2["signing"];
	readonly client: WorkerKubernetesClientV1;
	readonly getLeaseExpiry: () => Promise<number | undefined>;
	readonly fetch: typeof fetch;
	readonly signal: AbortSignal;
}

export async function requestWorkspaceCheckpointControlV1(
	input: CheckpointControlRequest,
) {
	const { allocation, claim, intentId, podUid, signing } = input;
	const [pod, endpoints] = await Promise.all([
		input.client.read<V1Pod>("Pod", allocation.podName),
		input.client.read<V1Endpoints>("Endpoints", allocation.serviceName),
	]);
	const subsets = endpoints?.subsets ?? [];
	const addresses = subsets.flatMap((subset) => subset.addresses ?? []);
	if (
		pod?.metadata?.uid !== podUid ||
		pod.metadata.deletionTimestamp ||
		!pod.status?.podIP ||
		subsets.length !== 1 ||
		addresses.length !== 1 ||
		addresses[0]?.ip !== pod.status.podIP ||
		addresses[0]?.targetRef?.uid !== podUid ||
		subsets[0]?.ports?.filter(
			(port) =>
				port.port === allocation.containerPort && port.name === "runtime",
		).length !== 1
	)
		return undefined;
	input.signal.throwIfAborted();
	const expiresAt = await input.getLeaseExpiry();
	const issuedAt = Date.now();
	if (!allocation.runtime || !expiresAt || expiresAt <= issuedAt)
		return undefined;
	const request = WorkspaceCheckpointControlActionV1Schema.parse({
		...input.action,
		schemaVersion: 1,
		requestId: randomUUID(),
		agentId: allocation.agentId,
		sessionId: allocation.sessionId,
		sandboxId: allocation.sandboxId,
		podUid,
		sessionGeneration: allocation.generation,
		resourceFence: allocation.resourceFence,
		intentId,
		itemId: claim.itemId,
		leaseOwner: claim.leaseOwner,
		deliveryFence: claim.deliveryFence,
	});
	const header = Buffer.from(
		JSON.stringify({ alg: "EdDSA", kid: signing.keyId }),
	).toString("base64url");
	const claims = Buffer.from(
		JSON.stringify({
			issuer: signing.issuer,
			audience: "session_workspace_checkpoint_control",
			issuedAt,
			expiresAt: Math.min(expiresAt, issuedAt + 30_000),
			request,
		}),
	).toString("base64url");
	const signed = `${header}.${claims}`;
	const grant = `${signed}.${sign(null, Buffer.from(signed, "ascii"), signing.privateKey).toString("base64url")}`;
	const origin = `http://${allocation.serviceName}.${allocation.namespace}.svc:${allocation.containerPort}`;
	const response = await input.fetch(
		`${origin}${workspaceCheckpointHostControlPathV1}`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${registeredSessionPodToken(allocation.runtime.serviceToken, podUid)}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(
				WorkspaceCheckpointHostRequestV1Schema.parse({ ...request, grant }),
			),
			redirect: "error",
			signal: AbortSignal.any([
				input.signal,
				AbortSignal.timeout(Math.min(30_000, expiresAt - issuedAt)),
			]),
		},
	);
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		return undefined;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			length += value.byteLength;
			if (length > workspaceCheckpointHostResponseLimitBytesV1)
				return undefined;
			chunks.push(value);
		}
		const { result, ...binding } =
			WorkspaceCheckpointHostResponseV1Schema.parse(
				JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks, length),
					),
				),
			);
		return isDeepStrictEqual(binding, request) ? result : undefined;
	} catch {
		return undefined;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

export async function confirmWorkspaceCheckpointRestoreV1(
	input: Omit<CheckpointControlRequest, "action" | "podUid"> & {
		readonly proof: WorkspaceCheckpointRestoreEvidenceV1;
	},
) {
	const { proof, ...control } = input;
	const result = await requestWorkspaceCheckpointControlV1({
		...control,
		podUid: proof.podUid,
		action: { action: "read_restore", expectedPhase: "prepare" },
	}).catch(() => undefined);
	const response = WorkspaceCheckpointRestoreEvidenceV1Schema.safeParse(result);
	return response.success && isDeepStrictEqual(response.data, proof);
}
