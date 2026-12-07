import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
	type WorkspaceCheckpointControlActionV1,
	workspaceCheckpointControlAdmissionPathV1,
} from "@agent-infra/contracts/files";
import type { ObjectStorageDataV1 } from "@agent-infra/object-storage";
import {
	sessionSandboxArchiveTokenV1,
	sessionSandboxFileExchangeTokenV1,
	sessionSandboxTransportTokenV1,
} from "@agent-infra/platform-core";
import type { PostgresWorkspaceCheckpointStoreV1 } from "@agent-infra/platform-store";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { HttpProtocolError } from "./common.js";
import { registerWorkspaceCheckpointRoutesV1 } from "./workspace-checkpoint-routes.js";

it("admits a checkpoint control only for the original signed action and Sandbox service identity", async () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const now = Date.now();
	const deploymentToken = "synthetic-checkpoint-service";
	const scope = {
		sandboxId: randomUUID(),
		generation: 1,
		resourceFence: 2,
		namespace: "platform-test",
		agentId: "agent-one",
		actorId: "actor-one",
	};
	const request: WorkspaceCheckpointControlActionV1 = {
		schemaVersion: 1,
		action: "freeze",
		expectedPhase: "freezing",
		agentId: scope.agentId,
		sessionId: randomUUID(),
		sandboxId: scope.sandboxId,
		resourceFence: 2,
		sessionGeneration: 1,
		requestId: randomUUID(),
		intentId: randomUUID(),
		podUid: randomUUID(),
		itemId: "original-lease",
		leaseOwner: "worker-one",
		deliveryFence: 3,
	};
	const toBase64 = (value: unknown) =>
		Buffer.from(JSON.stringify(value)).toString("base64url");
	const encoded = `${toBase64({ alg: "EdDSA", kid: "worker" })}.${toBase64({ issuer: "checkpoint-worker", audience: "session_workspace_checkpoint_control", issuedAt: now, expiresAt: now + 10_000, request })}`;
	const grant = `${encoded}.${sign(null, Buffer.from(encoded), privateKey).toString("base64url")}`;
	const admit =
		vi.fn<PostgresWorkspaceCheckpointStoreV1["admitLifecycleControl"]>();
	admit.mockImplementation(async ({ authorize }) =>
		authorize(scope) ? { outcome: "execute" } : undefined,
	);
	const app = new Hono();
	app.onError((error, context) =>
		context.json({}, error instanceof HttpProtocolError ? 404 : 500),
	);
	registerWorkspaceCheckpointRoutesV1(app, {
		storage: {} as ObjectStorageDataV1,
		store: {
			admitLifecycleControl: admit,
		} as unknown as PostgresWorkspaceCheckpointStoreV1,
		services: [{ token: deploymentToken, agentIds: [scope.agentId] }],
		controlGrant: {
			issuer: "checkpoint-worker",
			publicKeys: new Map([["worker", publicKey]]),
		},
		maxDeltas: 2,
		maxDeltaBytes: 32,
		maxPartBytes: 1024,
		maxConcurrentTransfers: 1,
		timeoutMs: 1500,
	});
	const send = (action: WorkspaceCheckpointControlActionV1, token: string) =>
		app.request(workspaceCheckpointControlAdmissionPathV1, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ request: action, grant }),
		});
	const token = sessionSandboxTransportTokenV1(
		deploymentToken,
		scope.namespace,
		scope.sandboxId,
	);
	const response = await send(request, token);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ outcome: "execute" });
	expect((await send({ ...request, deliveryFence: 4 }, token)).status).toBe(
		404,
	);
	expect(admit).toHaveBeenCalledTimes(1);
	expect(
		(
			await send(
				request,
				sessionSandboxFileExchangeTokenV1(deploymentToken, scope),
			)
		).status,
	).toBe(404);
	expect(
		(
			await send(
				request,
				sessionSandboxTransportTokenV1(
					deploymentToken,
					scope.namespace,
					randomUUID(),
				),
			)
		).status,
	).toBe(404);
});

it("isolates a converter's upload credential from the Runtime and restore purposes", async () => {
	const service = "synthetic-checkpoint-service";
	const scope = {
		sandboxId: randomUUID(),
		generation: 1,
		resourceFence: 2,
		namespace: "platform-test",
		agentId: "agent-one",
		actorId: "actor-one",
	};
	const sessionId = randomUUID();
	const operationId = randomUUID();
	const podUid = randomUUID();
	let admittedPodUid = podUid;
	const confirm = vi.fn<PostgresWorkspaceCheckpointStoreV1["confirm"]>(
		async (request) =>
			request.purpose === "archive" &&
			request.archivePodUid === admittedPodUid &&
			request.authorize({ ...scope, archivePodUid: admittedPodUid })
				? { outcome: "saved", sequence: 1 }
				: undefined,
	);
	const app = new Hono();
	app.onError((_error, context) => context.json({}, 404));
	registerWorkspaceCheckpointRoutesV1(app, {
		storage: {} as ObjectStorageDataV1,
		store: { confirm } as unknown as PostgresWorkspaceCheckpointStoreV1,
		services: [{ token: service, agentIds: [scope.agentId] }],
		maxDeltas: 2,
		maxDeltaBytes: 32,
		maxPartBytes: 1024,
		maxConcurrentTransfers: 1,
		timeoutMs: 1500,
	});
	function send(
		token: string,
		purpose: "archive" | "lifecycle" | "restore",
		operation = operationId,
		pod: string | null = podUid,
	) {
		return app.request(
			`/internal/v1/files/conversations/${sessionId}/checkpoints/${purpose}/confirm`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"x-platform-checkpoint-operation": operation,
					...(pod !== null && { "x-platform-archive-pod-uid": pod }),
				},
			},
		);
	}
	const token = sessionSandboxArchiveTokenV1(
		service,
		scope,
		operationId,
		podUid,
	);
	expect((await send(token, "archive", operationId, null)).status).toBe(404);
	expect(confirm).not.toHaveBeenCalled();
	expect(
		(await send(sessionSandboxFileExchangeTokenV1(service, scope), "archive"))
			.status,
	).toBe(404);
	expect((await send(token, "archive", randomUUID())).status).toBe(404);
	expect((await send(token, "archive", operationId, randomUUID())).status).toBe(
		404,
	);
	expect((await send(token, "lifecycle")).status).toBe(404);
	expect((await send(token, "restore")).status).toBe(404);
	expect((await send(token, "archive")).status).toBe(200);
	admittedPodUid = randomUUID();
	expect(
		(await send(token, "archive", operationId, admittedPodUid)).status,
	).toBe(404);
	const successorToken = sessionSandboxArchiveTokenV1(
		service,
		scope,
		operationId,
		admittedPodUid,
	);
	expect(
		(await send(successorToken, "archive", operationId, admittedPodUid)).status,
	).toBe(200);
});
