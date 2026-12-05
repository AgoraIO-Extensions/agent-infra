import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
	WorkspaceCheckpointHostRequestV1Schema,
	WorkspaceCheckpointHostResponseV1Schema,
	workspaceCheckpointHostResponseLimitBytesV1,
} from "@agent-infra/contracts/files";
import { expect, it } from "vitest";
import { runtimeServiceVerifier } from "../../agent-runtime-host/src/app.js";
import { fakeKubernetesApi } from "./kubernetes.fixture.js";
import type { SessionSandboxAllocationV1 } from "./session-workload-adapter.js";
import {
	confirmWorkspaceCheckpointRestoreV1,
	requestWorkspaceCheckpointControlV1,
} from "./workspace-checkpoint-control.js";

const proofs = ["_proof", "_".repeat(256)];
it.each(proofs)("round-trips opaque proof (%s)", async (proofId) => {
	const cluster = fakeKubernetesApi();
	const { namespace } = cluster.client;
	const name = "sandbox-opaque-proof";
	const podUid = "opaque-proof-pod";
	const restoreProof = {
		schemaVersion: 1 as const,
		podUid,
		sequence: 1,
		chainSha256: "1".repeat(64),
	};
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
			const accepts = runtimeServiceVerifier({
				serviceToken: "fixture-token",
				registeredPodUid: podUid,
			});
			if (
				!accepts(new Headers(init?.headers).get("authorization") ?? undefined)
			)
				return new Response(null, { status: 401 });
			const { grant, ...action } = WorkspaceCheckpointHostRequestV1Schema.parse(
				JSON.parse(String(init?.body)),
			);
			expect(grant).toBeTruthy();
			if (action.action !== "freeze" && action.action !== "read_restore")
				expect(action.proofId).toBe(proofId);
			const result = {
				...action,
				result:
					action.action === "read_restore"
						? restoreProof
						: action.action === "freeze"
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
			const body = JSON.stringify(result);
			if (proofId.length < 256) return Response.json(result);
			const escaped = body
				.replaceAll("_".repeat(256), "\\u005f".repeat(256))
				.replace("w".repeat(4096), "\\u0077".repeat(4096));
			expect(
				WorkspaceCheckpointHostResponseV1Schema.parse(JSON.parse(escaped)),
			).toEqual(result);
			return new Response(escaped, {
				headers: { "content-type": "application/json" },
			});
		}) satisfies typeof fetch,
	};
	await expect(
		confirmWorkspaceCheckpointRestoreV1({ ...options, proof: restoreProof }),
	).resolves.toBe(true);
	await expect(
		confirmWorkspaceCheckpointRestoreV1({
			...options,
			proof: { ...restoreProof, chainSha256: "2".repeat(64) },
		}),
	).resolves.toBe(false);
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
	if (proofId.length !== 256) return;
	for (const extraBytes of [0, 1]) {
		const paddedFetch: typeof fetch = async (input, init) => {
			const body = await (await options.fetch(input, init)).text();
			const padding = " ".repeat(
				workspaceCheckpointHostResponseLimitBytesV1 -
					Buffer.byteLength(body) +
					extraBytes,
			);
			const encoder = new TextEncoder();
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(encoder.encode(padding));
						controller.enqueue(encoder.encode(body));
						controller.close();
					},
				}),
			);
		};
		await expect(
			requestWorkspaceCheckpointControlV1({
				...options,
				fetch: paddedFetch,
				action: { action: "freeze", expectedPhase: "freezing" },
			}),
		).resolves.toEqual(extraBytes === 0 ? { proofId } : undefined);
	}
});
