import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import {
	setTimeout as delay,
	setImmediate as nextTurn,
} from "node:timers/promises";
import { createSnapshot } from "@agent-infra/enterprise-directory";
import {
	createWecomEmployeeIdentity,
	directoryEmployeeKey,
} from "@agent-infra/identity";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserHandoffPageReader } from "./browser-handoff-page.js";
import {
	startPlatformWorker,
	startPlatformWorkerFromDeploymentV2,
	startPlatformWorkerNativeMetadataGatewayServerV1,
} from "./index.js";
import { createWorkerRuntimeNativeMetadataGatewayAppV1 } from "./runtime-native-metadata-gateway.js";

const servers: Array<{ stop(): Promise<void> }> = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function listeningPort(
	server: ReturnType<
		typeof startPlatformWorkerNativeMetadataGatewayServerV1
	>["server"],
) {
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	return address.port;
}

describe("Platform Worker native metadata gateway server", () => {
	it("aborts a completed-body request when its caller disconnects before the response", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		let nativeCalls = 0;
		const gateway = startPlatformWorkerNativeMetadataGatewayServerV1({
			port: 0,
			app: {
				async fetch(request) {
					await request.text();
					signal = request.signal;
					entered.resolve();
					await release.promise;
					if (!request.signal.aborted) nativeCalls++;
					finished.resolve();
					return new Response("done");
				},
			},
		});
		servers.push(gateway);
		const port = await listeningPort(gateway.server);
		const client = httpRequest({
			host: "127.0.0.1",
			port,
			method: "POST",
			path: "/probe",
		});
		client.on("error", () => {});
		client.end("{}");
		try {
			await entered.promise;
			client.destroy();
			await vi.waitFor(() => expect(signal?.aborted).toBe(true), {
				timeout: 1_000,
			});
			release.resolve();
			await finished.promise;
			expect(nativeCalls).toBe(0);
		} finally {
			client.destroy();
			release.resolve();
		}
	});

	it("keeps a fully read request live while awaiting a normal response", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const gateway = startPlatformWorkerNativeMetadataGatewayServerV1({
			port: 0,
			app: {
				async fetch(request) {
					await request.text();
					signal = request.signal;
					entered.resolve();
					await release.promise;
					return new Response(request.signal.aborted ? "cancelled" : "ok");
				},
			},
		});
		servers.push(gateway);
		const port = await listeningPort(gateway.server);
		const response = fetch(`http://127.0.0.1:${port}/probe`, {
			method: "POST",
			body: "{}",
		});
		try {
			await entered.promise;
			await delay(30);
			expect(signal?.aborted).toBe(false);
			release.resolve();
			expect(await (await response).text()).toBe("ok");
		} finally {
			release.resolve();
		}
	});

	it("aborts active requests when the gateway stops", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const gateway = startPlatformWorkerNativeMetadataGatewayServerV1({
			port: 0,
			app: {
				async fetch(request) {
					await request.text();
					signal = request.signal;
					entered.resolve();
					await release.promise;
					return new Response("done");
				},
			},
		});
		servers.push(gateway);
		const port = await listeningPort(gateway.server);
		const client = httpRequest({
			host: "127.0.0.1",
			port,
			method: "POST",
			path: "/probe",
		});
		client.on("error", () => {});
		client.end("{}");
		await entered.promise;
		const stopping = gateway.stop();
		try {
			await vi.waitFor(() => expect(signal?.aborted).toBe(true), {
				timeout: 1_000,
			});
		} finally {
			client.destroy();
			release.resolve();
			await stopping;
		}
	});

	it.each(["caller", "shutdown"] as const)(
		"waits for a handler even when the %s closes its connection",
		async (disconnect) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const clientClosed = Promise.withResolvers<void>();
			const events: string[] = [];
			const primary = startPlatformWorker({
				log: () => undefined,
				nativeMetadataGateway: {
					port: 0,
					app: {
						async fetch() {
							entered.resolve();
							await release.promise;
							events.push("handler finished");
							return new Response(null, { status: 204 });
						},
					},
					close: async () => {
						events.push("gateway released");
					},
				},
			});
			const server = primary.nativeMetadataGatewayServer;
			if (!server) throw new Error("Missing gateway server");
			const port = await listeningPort(server);
			const running = await startPlatformWorkerFromDeploymentV2({
				startPrimary: () => primary,
				startWorkload: async () => ({ stop: async () => undefined }),
				startConversation: async () => ({
					status: () => "running",
					stop: async () => undefined,
				}),
				startOperations: async () => undefined,
				closeDeployment: async () => {
					events.push("shared directory released");
				},
			});
			const client = httpRequest({ host: "127.0.0.1", port });
			client.on("error", () => undefined);
			client.once("close", clientClosed.resolve);
			client.end();
			await entered.promise;
			if (disconnect === "caller") {
				client.destroy();
				await clientClosed.promise;
			}
			const listenerClosed = once(server, "close");
			const stopping = Promise.all([primary.stop(), running.stop()]);
			try {
				await Promise.all([listenerClosed, clientClosed.promise]);
				expect(events).toEqual([]);
			} finally {
				release.resolve();
				await stopping;
			}
			await running.stop();
			expect(events).toEqual([
				"handler finished",
				"gateway released",
				"shared directory released",
			]);
		},
	);

	it.each(["runtime target", "execution authorization"] as const)(
		"drains the handoff directory before releasing it when %s rejects during shutdown",
		async (failure) => {
			const snapshotStarted = Promise.withResolvers<void>();
			const resumeSnapshot = Promise.withResolvers<void>();
			const queryCancelled = Promise.withResolvers<void>();
			const events: string[] = [];
			const now = Date.now();
			const snapshot = createSnapshot({
				rootDepartmentId: 1,
				startedAt: now,
				completedAt: now,
				departments: [{ id: 1, name: "Company", parentId: 0 }],
				members: [
					{
						userId: "employee",
						email: "employee@example.test",
						departmentIds: [1],
						active: true,
					},
				],
			});
			const unexpected = async () => {
				throw new Error("Unexpected handoff collaborator");
			};
			const { directory } = createWecomEmployeeIdentity(
				{
					verifiedWecomMember: unexpected,
					organizationIdForDepartment: () => "org",
					snapshot: {
						async loadCurrent() {
							snapshotStarted.resolve();
							await resumeSnapshot.promise;
							return snapshot;
						},
					},
				},
				{
					async findByUserId(id) {
						return id === "user"
							? {
									employeeId: directoryEmployeeKey(snapshot.source, "employee"),
									issuer: null,
									subject: null,
								}
							: null;
					},
					resolveDirectoryEmployee: unexpected,
				},
				async () => {
					events.push("platform-disabled read");
					if (events.includes("shared directory released"))
						throw new Error("Directory storage was closed");
					return false;
				},
			);
			const handoffPage = createBrowserHandoffPageReader({
				query: {
					readBrowserHandoffPageBinding: async () => undefined,
					async readNativeMetadataRuntimeTargetScopeV1({ signal }) {
						if (!signal) throw new Error("Missing request signal");
						signal.throwIfAborted();
						return new Promise<undefined>((resolve, reject) => {
							signal.addEventListener(
								"abort",
								() => {
									if (failure === "runtime target") reject(signal.reason);
									else resolve(undefined);
									queryCancelled.resolve();
								},
								{ once: true },
							);
						});
					},
				},
				authorizations: {
					async readExecution() {
						if (failure === "execution authorization") {
							await queryCancelled.promise;
							throw new Error("Execution authorization unavailable");
						}
						return undefined;
					},
				},
				directory,
				resolveRuntimeHost: unexpected,
				sandboxPolicy: {
					namespace: "synthetic",
					resourceConfigurationHash: "a".repeat(64),
				},
				signing: {
					issuer: "platform",
					workerId: "worker",
					keyId: "worker-key",
					privateKey: generateKeyPairSync("ed25519").privateKey,
				},
			});
			const serviceToken = "test-handoff-service";
			const primary = startPlatformWorker({
				log: () => undefined,
				nativeMetadataGateway: {
					port: 0,
					hostname: "127.0.0.1",
					app: createWorkerRuntimeNativeMetadataGatewayAppV1({
						serviceToken,
						gateway: { read: unexpected, checkHostCurrent: unexpected },
						handoffPage,
					}),
					close: async () => {
						events.push("gateway released");
					},
				},
			});
			servers.push(primary);
			const server = primary.nativeMetadataGatewayServer;
			if (!server) throw new Error("Missing gateway server");
			const port = await listeningPort(server);
			const worker = await startPlatformWorkerFromDeploymentV2({
				startPrimary: () => primary,
				startWorkload: async () => ({ stop: async () => undefined }),
				startConversation: async () => ({
					status: () => "running",
					stop: async () => undefined,
				}),
				startOperations: async () => undefined,
				closeDeployment: async () => {
					events.push("shared directory released");
				},
			});
			const client = httpRequest({
				host: "127.0.0.1",
				port,
				method: "POST",
				path: "/internal/platform-worker/v1/browser-handoff-page",
				headers: { authorization: `Bearer ${serviceToken}` },
			});
			client.on("error", () => undefined);
			client.end(
				JSON.stringify({
					actorId: "user",
					agentId: "agent",
					conversationId: "conversation",
					executionId: "execution",
					handoffId: "handoff",
					requestId: "request",
					traceId: "trace",
					command: { kind: "view" },
				}),
			);
			const listenerClosed = once(server, "close");
			const clientClosed = new Promise<void>((resolve) =>
				client.once("close", resolve),
			);
			try {
				await snapshotStarted.promise;
				const stopping = Promise.all([primary.stop(), worker.stop()]);
				try {
					await Promise.all([
						listenerClosed,
						clientClosed,
						queryCancelled.promise,
					]);
					await nextTurn();
					expect(events).toEqual([]);
				} finally {
					resumeSnapshot.resolve();
					await stopping;
				}
			} finally {
				client.destroy();
				resumeSnapshot.resolve();
				await worker.stop();
			}
			expect(events).toEqual([
				"platform-disabled read",
				"gateway released",
				"shared directory released",
			]);
		},
	);

	it("forwards HTTP requests to the deployment-owned fetch app and closes", async () => {
		const gateway = startPlatformWorkerNativeMetadataGatewayServerV1({
			port: 0,
			app: {
				async fetch(request) {
					return Response.json({ path: new URL(request.url).pathname });
				},
			},
		});
		servers.push(gateway);
		const port = await listeningPort(gateway.server);
		const response = await fetch(`http://127.0.0.1:${port}/internal/test`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ path: "/internal/test" });
		await gateway.stop();
		servers.splice(servers.indexOf(gateway), 1);
		expect(gateway.server.listening).toBe(false);
	});

	it("closes deployment-owned resources with the listener", async () => {
		const close = vi.fn(async () => undefined);
		const gateway = startPlatformWorkerNativeMetadataGatewayServerV1({
			port: 0,
			app: { fetch: async () => new Response("ok") },
			close,
		});
		servers.push(gateway);
		await gateway.stop();
		expect(close).toHaveBeenCalledOnce();
	});

	it("starts the optional server as part of the primary Worker lifecycle", async () => {
		const worker = startPlatformWorker({
			nativeMetadataGateway: {
				port: 0,
				app: { fetch: async () => new Response("ok") },
			},
		});
		const server = worker.nativeMetadataGatewayServer;
		if (!server) throw new Error("Missing gateway server");
		await listeningPort(server);
		await worker.stop();
		expect(server.listening).toBe(false);
	});

	it("shares one listener for native metadata and model-directory gateways", async () => {
		const worker = startPlatformWorker({
			nativeMetadataGateway: {
				port: 0,
				app: { fetch: async () => new Response("native") },
			},
			modelDirectoryGateway: {
				port: 0,
				app: { fetch: async () => new Response("model") },
			},
			savedKeyCandidatesGateway: {
				port: 0,
				app: { fetch: async () => new Response("saved-key") },
			},
		});
		const nativeServer = worker.nativeMetadataGatewayServer;
		const modelServer = worker.modelDirectoryGatewayServer;
		if (!nativeServer || !modelServer)
			throw new Error("Missing gateway server");
		expect(modelServer).toBe(nativeServer);
		const port = await listeningPort(nativeServer);
		const nativeResponse = await fetch(
			`http://127.0.0.1:${port}/internal/platform-worker/v1/native-metadata`,
		);
		expect(await nativeResponse.text()).toBe("native");
		const modelResponse = await fetch(
			`http://127.0.0.1:${port}/internal/worker/v1/model-directory`,
		);
		expect(await modelResponse.text()).toBe("model");
		const savedKeyResponse = await fetch(
			`http://127.0.0.1:${port}/internal/worker/v1/saved-key-candidates`,
		);
		expect(await savedKeyResponse.text()).toBe("saved-key");
		await worker.stop();
	});

	it("rejects invalid deployment input before creating a server", () => {
		expect(() =>
			startPlatformWorkerNativeMetadataGatewayServerV1({
				port: 65_536,
				app: { fetch: async () => new Response("ok") },
			}),
		).toThrow("gateway port is invalid");
		expect(() =>
			startPlatformWorker({
				nativeMetadataGateway: {
					port: 3_004,
					app: { fetch: async () => new Response("native") },
				},
				modelDirectoryGateway: {
					port: 3_005,
					app: { fetch: async () => new Response("model") },
				},
			}),
		).toThrow("PORT_MISMATCH");
	});
});
