import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
	WorkspaceCheckpointHostRequestV1Schema,
	WorkspaceCheckpointHostResponseV1Schema,
} from "@agent-infra/contracts/files";
import { expect, it } from "vitest";
import { fakeKubernetesApi } from "./kubernetes.fixture.js";
import type { SessionSandboxAllocationV1 } from "./session-workload-adapter.js";
import { requestWorkspaceCheckpointControlV1 } from "./workspace-checkpoint-control.js";

const proofs = ["_proof", "_".repeat(256)];
it.each(proofs)("round-trips opaque proof (%s)", async (proofId) => {
	const cluster = fakeKubernetesApi();
	const { namespace } = cluster.client;
	const name = "sandbox-opaque-proof";
	const podUid = "opaque-proof-pod";
	const port = 8080;
	const ip = "10.0.0.3";
	cluster.resources.set(`Pod/${name}`, {
		kind: "Pod",
		metadata: { uid: podUid },
		...{ status: { podIP: ip } },
	});
	cluster.resources.set(`Endpoints/${name}`, {
		kind: "Endpoints",
		...{
			subsets: [
				{
					addresses: [{ ip, targetRef: { uid: podUid } }],
					ports: [{ port, name: "runtime" }],
				},
			],
		},
	});
	const options = {
		allocation: {
			namespace,
			podName: name,
			serviceName: name,
			containerPort: port,
			agentId: "agent",
			sessionId: "session",
			sandboxId: "sandbox",
			generation: 1,
			resourceFence: 1,
			runtime: { serviceToken: "fixture-token" },
		} as SessionSandboxAllocationV1,
		claim: {
			itemId: "reconcile-item",
			leaseOwner: proofId.length === 256 ? "w".repeat(4096) : "worker",
			deliveryFence: 1,
		} as Parameters<typeof requestWorkspaceCheckpointControlV1>[0]["claim"],
		intentId: randomUUID(),
		podUid,
		client: cluster.client,
		getLeaseExpiry: async () => Date.now() + 20_000,
		signing: {
			keyId: "fixture",
			issuer: "worker",
			workerId: "worker",
			privateKey: generateKeyPairSync("ed25519").privateKey,
		},
		signal: new AbortController().signal,
		fetch: (async (_input, init) => {
			const { grant, ...action } = WorkspaceCheckpointHostRequestV1Schema.parse(
				JSON.parse(String(init?.body)),
			);
			expect(grant).toBeTruthy();
			if (action.action !== "freeze" && action.action !== "read_restore")
				expect(action.proofId).toBe(proofId);
			const result = {
				...action,
				result:
					action.action === "freeze"
						? { proofId }
						: action.action === "save"
							? { outcome: "accepted" }
							: { outcome: "resumed", proofId },
			};
			if (action.action === "freeze")
				expect(
					WorkspaceCheckpointHostResponseV1Schema.safeParse({
						...result,
						result: { proofId: "x".repeat(257) },
					}).success,
				).toBe(false);
			return Response.json(result);
		}) satisfies typeof fetch,
	};
	await expect(
		requestWorkspaceCheckpointControlV1({
			...options,
			action: { action: "freeze", expectedPhase: "freezing" },
		}),
	).resolves.toEqual({ proofId });
	await expect(
		requestWorkspaceCheckpointControlV1({
			...options,
			action: {
				action: "save",
				expectedPhase: "saving",
				proofId,
				operationId: randomUUID(),
				sequence: 1,
			},
		}),
	).resolves.toEqual({ outcome: "accepted" });
	await expect(
		requestWorkspaceCheckpointControlV1({
			...options,
			action: { action: "resume", expectedPhase: "resuming", proofId },
		}),
	).resolves.toEqual({ outcome: "resumed", proofId });
});
