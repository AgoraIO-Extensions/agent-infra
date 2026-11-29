import {
	type NativeMetadataCurrentResponseV1,
	type PlatformNativeMetadataReadRequestV1,
	PlatformNativeMetadataReadRequestV1Schema,
	type RuntimeNativeMetadataBindingResponseV1,
	type RuntimeNativeMetadataReadResponseV1,
} from "@agent-infra/contracts/runtime";
import { describe, expect, it, vi } from "vitest";
import {
	createWorkerRuntimeNativeMetadataGatewayAppV1,
	createWorkerRuntimeNativeMetadataGatewayV1,
} from "./runtime-native-metadata-gateway.js";
import { sessionSandboxServiceTokenV1 } from "./session-workload-adapter.js";

const now = Date.now();
const request = {
	schemaVersion: 1,
	readId: "read-gateway",
	selector: "commands" as const,
	scope: {
		schemaVersion: 1,
		principal: { kind: "user", id: "user-gateway" },
		agentId: "agent-gateway",
		channelId: "web",
		conversationId: "conversation-gateway",
		executionId: "execution-gateway",
		sessionGeneration: 3,
		authorizationRevision: "authorization-gateway",
	},
	readStartedAt: now,
	expiresAt: now + 30_000,
	requestId: "request-gateway",
	traceId: "trace-gateway",
	apiRequestSourceRef: "api-request-gateway",
} as const satisfies PlatformNativeMetadataReadRequestV1;

const { apiRequestSourceRef: _source, ...bindingIdentity } = request;
const binding = {
	...bindingIdentity,
	originalHostScopeRef: "host-gateway",
} as const satisfies RuntimeNativeMetadataBindingResponseV1;

const proof = {
	schemaVersion: 1 as const,
	format: "native-metadata-jws" as const,
	token: "worker-proof",
};

const response: RuntimeNativeMetadataReadResponseV1 = {
	...binding,
	projection: {
		selector: "commands",
		revision: "a".repeat(64),
		capabilities: [],
	},
};

function allowed(): NativeMetadataCurrentResponseV1 {
	return {
		outcome: "allowed",
		request: { ...binding, phase: "read_metadata" },
	};
}

function setup(
	patch: Partial<{
		current: NativeMetadataCurrentResponseV1;
		binding: RuntimeNativeMetadataBindingResponseV1 | null;
	}> = {},
) {
	const current = vi.fn(async () => patch.current ?? allowed());
	const resolveBinding = vi.fn(async () =>
		patch.binding === undefined ? binding : patch.binding,
	);
	const transportRead = vi.fn(async () => response);
	const resolveTransport = vi.fn(async () => ({ read: transportRead }));
	const issue = vi.fn(async () => proof);
	const callbackCredential = vi.fn(async () => ({
		kind: "deployment" as "deployment" | "sandbox",
		token: "worker-gateway-token",
	}));
	const gateway = createWorkerRuntimeNativeMetadataGatewayV1({
		binding: { resolve: resolveBinding },
		current: { check: current },
		proofIssuer: { issue },
		transport: { resolve: resolveTransport },
	});
	return {
		current,
		gateway,
		issue,
		resolveBinding,
		resolveTransport,
		transportRead,
		callbackCredential,
	};
}

describe("Worker native metadata gateway", () => {
	it("confirms current binding before and after the fixed Runtime transport", async () => {
		const f = setup();
		await expect(
			f.gateway.read(request, new AbortController().signal),
		).resolves.toEqual(response);
		expect(f.resolveBinding).toHaveBeenCalledWith({
			request,
			signal: expect.any(AbortSignal),
		});
		expect(f.issue).toHaveBeenCalledWith({
			request: binding,
			apiRequestSourceRef: request.apiRequestSourceRef,
			signal: expect.any(AbortSignal),
		});
		expect(f.current).toHaveBeenCalledTimes(2);
		expect(f.current).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				apiRequestSourceRef: request.apiRequestSourceRef,
			}),
		);
		expect(f.resolveTransport).toHaveBeenCalledWith({
			binding,
			signal: expect.any(AbortSignal),
		});
		expect(f.transportRead).toHaveBeenCalledWith(
			expect.objectContaining({
				apiRequestSourceRef: request.apiRequestSourceRef,
			}),
			expect.any(AbortSignal),
		);
	});

	it.each(["binding unavailable", "current denied"] as const)(
		"fails closed on %s",
		async (failure) => {
			const f =
				failure === "binding unavailable"
					? setup({ binding: null })
					: setup({ current: { outcome: "denied" } });
			await expect(
				f.gateway.read(request, new AbortController().signal),
			).rejects.toThrow("RUNTIME_NATIVE_METADATA_UNAVAILABLE");
			expect(f.issue).not.toHaveBeenCalled();
		},
	);

	it("rejects a binding that crosses the API request", async () => {
		const f = setup({
			binding: {
				...binding,
				scope: { ...binding.scope, executionId: "foreign-execution" },
			},
		});
		await expect(
			f.gateway.read(request, new AbortController().signal),
		).rejects.toThrow("RUNTIME_NATIVE_METADATA_UNAVAILABLE");
		expect(f.issue).not.toHaveBeenCalled();
	});

	it("protects the fetch ingress with its fixed service token", async () => {
		const f = setup();
		const app = createWorkerRuntimeNativeMetadataGatewayAppV1({
			serviceToken: "worker-gateway-token",
			gateway: f.gateway,
			binding: { resolve: f.resolveBinding },
			callbackCredential: { resolve: f.callbackCredential },
		});
		const body = JSON.stringify(
			PlatformNativeMetadataReadRequestV1Schema.parse(request),
		);
		await expect(
			app.fetch(
				new Request(
					"http://worker/internal/platform-worker/v1/native-metadata",
					{
						method: "POST",
						headers: {
							authorization: "Bearer wrong-token",
							"content-type": "application/json",
						},
						body,
					},
				),
			),
		).resolves.toMatchObject({ status: 401 });
		const responseValue = await app.fetch(
			new Request("http://worker/internal/platform-worker/v1/native-metadata", {
				method: "POST",
				headers: {
					authorization: "Bearer worker-gateway-token",
					"content-type": "application/json",
				},
				body,
			}),
		);
		expect(responseValue.status).toBe(200);
	});

	it("rejects an oversized body while streaming it", async () => {
		const f = setup();
		const app = createWorkerRuntimeNativeMetadataGatewayAppV1({
			serviceToken: "worker-gateway-token",
			gateway: f.gateway,
		});
		const responseValue = await app.fetch(
			new Request("http://worker/internal/platform-worker/v1/native-metadata", {
				method: "POST",
				headers: {
					authorization: "Bearer worker-gateway-token",
					"content-type": "application/json",
				},
				body: "x".repeat(1_048_577),
			}),
		);
		expect(responseValue.status).toBe(400);
		expect(f.resolveBinding).not.toHaveBeenCalled();
	});

	it("exposes current confirmation through the fixed Worker boundary", async () => {
		const f = setup();
		const app = createWorkerRuntimeNativeMetadataGatewayAppV1({
			serviceToken: "worker-gateway-token",
			gateway: f.gateway,
			binding: { resolve: f.resolveBinding },
			callbackCredential: { resolve: f.callbackCredential },
		});
		f.transportRead.mockImplementationOnce(async () => {
			const currentRequest = { ...binding, phase: "read_metadata" as const };
			const responseValue = await app.fetch(
				new Request(
					"http://worker/internal/platform-worker/v1/native-metadata/current",
					{
						method: "POST",
						headers: {
							authorization: "Bearer worker-gateway-token",
							"content-type": "application/json",
						},
						body: JSON.stringify({
							apiRequestSourceRef: request.apiRequestSourceRef,
							request: currentRequest,
						}),
					},
				),
			);
			expect(responseValue.status).toBe(200);
			expect(f.current).toHaveBeenCalledWith({
				request: currentRequest,
				apiRequestSourceRef: request.apiRequestSourceRef,
				signal: expect.any(AbortSignal),
			});
			return response;
		});
		await f.gateway.read(request, new AbortController().signal);
		expect(f.current).toHaveBeenCalledTimes(3);
	});

	it("requires the derived Sandbox token on a current callback", async () => {
		const f = setup();
		const sandboxToken = sessionSandboxServiceTokenV1(
			"worker-gateway-token",
			"fixture-sandboxes",
			"11111111-1111-1111-1111-111111111111",
		);
		f.callbackCredential.mockResolvedValue({
			kind: "sandbox",
			token: sandboxToken,
		});
		const app = createWorkerRuntimeNativeMetadataGatewayAppV1({
			serviceToken: "worker-gateway-token",
			gateway: f.gateway,
			binding: { resolve: f.resolveBinding },
			callbackCredential: { resolve: f.callbackCredential },
		});
		f.transportRead.mockImplementationOnce(async () => {
			const currentRequest = { ...binding, phase: "read_metadata" as const };
			const body = JSON.stringify({
				apiRequestSourceRef: request.apiRequestSourceRef,
				request: currentRequest,
			});
			const post = (token: string) =>
				app.fetch(
					new Request(
						"http://worker/internal/platform-worker/v1/native-metadata/current",
						{
							method: "POST",
							headers: {
								authorization: `Bearer ${token}`,
								"content-type": "application/json",
							},
							body,
						},
					),
				);
			await expect(post("worker-gateway-token")).resolves.toMatchObject({
				status: 401,
			});
			await expect(post(sandboxToken)).resolves.toMatchObject({ status: 200 });
			return response;
		});
		await f.gateway.read(request, new AbortController().signal);
	});

	it("does not let a Sandbox callback token cross its bound request", async () => {
		const f = setup();
		const sandboxToken = sessionSandboxServiceTokenV1(
			"worker-gateway-token",
			"fixture-sandboxes",
			"11111111-1111-1111-1111-111111111111",
		);
		f.callbackCredential.mockResolvedValue({
			kind: "sandbox",
			token: sandboxToken,
		});
		const app = createWorkerRuntimeNativeMetadataGatewayAppV1({
			serviceToken: "worker-gateway-token",
			gateway: f.gateway,
			binding: { resolve: f.resolveBinding },
			callbackCredential: { resolve: f.callbackCredential },
		});
		f.transportRead.mockImplementationOnce(async () => {
			const responseValue = await app.fetch(
				new Request(
					"http://worker/internal/platform-worker/v1/native-metadata/current",
					{
						method: "POST",
						headers: {
							authorization: `Bearer ${sandboxToken}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({
							apiRequestSourceRef: request.apiRequestSourceRef,
							request: {
								...binding,
								scope: { ...binding.scope, conversationId: "foreign" },
								phase: "read_metadata" as const,
							},
						}),
					},
				),
			);
			expect(responseValue.status).toBe(401);
			expect(f.current).toHaveBeenCalledTimes(1);
			return response;
		});
		await f.gateway.read(request, new AbortController().signal);
	});
});

it("allows only the service-authenticated handoff request and keeps every frame uncached", async () => {
	const handoffPage = vi.fn(async () => undefined);
	const app = createWorkerRuntimeNativeMetadataGatewayAppV1({
		serviceToken: "test-page-service",
		gateway: { read: vi.fn(), checkHostCurrent: vi.fn() },
		handoffPage,
	});
	const input = {
		actorId: "user",
		agentId: "agent",
		conversationId: "conversation",
		executionId: "execution",
		handoffId: "handoff",
		requestId: "page-request",
		traceId: "page-trace",
		command: { kind: "view" },
	};
	const post = (body: unknown, token: string) =>
		app.fetch(
			new Request(
				"http://worker/internal/platform-worker/v1/browser-handoff-page",
				{
					method: "POST",
					headers: { authorization: `Bearer ${token}` },
					body: JSON.stringify(body),
				},
			),
		);
	expect((await post(input, "foreign-service")).status).toBe(401);
	expect(
		(await post({ ...input, host: "http://foreign.test" }, "test-page-service"))
			.status,
	).toBe(400);
	expect(handoffPage).not.toHaveBeenCalled();
	const denied = await post(input, "test-page-service");
	expect(denied.status).toBe(404);
	expect(denied.headers.get("cache-control")).toContain("no-store");
	expect(handoffPage).toHaveBeenCalledExactlyOnceWith(
		input,
		expect.any(AbortSignal),
	);
});
