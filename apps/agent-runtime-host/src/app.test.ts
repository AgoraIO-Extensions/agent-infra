import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	admittedCorePod,
	createExecutionGrantVerifier,
	FakeRuntimeDriver,
	FileRuntimeStore,
	type RuntimeDriver,
	RuntimeHost,
	RuntimeHostError,
	registeredSessionPodToken,
	requestCorePodAdmission,
} from "@agent-infra/agent-runtime";
import type {
	ExecutionGrantClaimsV1,
	ExecutionGrantCommandV1,
	ExecutionGrantV1,
} from "@agent-infra/contracts/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRuntimeHostApp, runtimeServiceVerifier } from "./app.js";

const directories: string[] = [];
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

interface GrantBinding {
	agentId: string;
	actorId: string;
	channelId: string;
	conversationId: string;
	executionId: string;
	turnId: string;
	sessionGeneration: number;
	traceId: string;
}

function executionGrant(
	binding: GrantBinding,
	allowedCommands: ExecutionGrantCommandV1[],
	grantId: string,
): ExecutionGrantV1 {
	const claims: ExecutionGrantClaimsV1 = {
		schemaVersion: 1,
		issuer: "agent-platform",
		audience: ["runtime_host"],
		issuedAt: "2026-08-28T09:59:00Z",
		expiresAt: "2026-08-28T10:01:00Z",
		grantId,
		agentId: binding.agentId,
		actorId: binding.actorId,
		channelId: binding.channelId,
		conversationId: binding.conversationId,
		turnId: binding.turnId,
		executionId: binding.executionId,
		sessionGeneration: binding.sessionGeneration,
		allowedCommands,
		attachments: [],
		actionSetVersion: "actions-http",
		actionIds: [],
		traceId: binding.traceId,
	};
	const protectedSegment = Buffer.from(
		JSON.stringify({ alg: "EdDSA", kid: "key-http" }),
	).toString("base64url");
	const payloadSegment = Buffer.from(JSON.stringify(claims)).toString(
		"base64url",
	);
	const signingInput = `${protectedSegment}.${payloadSegment}`;
	const signatureSegment = sign(
		null,
		Buffer.from(signingInput, "ascii"),
		privateKey,
	).toString("base64url");
	return {
		schemaVersion: 1,
		format: "compact-jws",
		token: `${signingInput}.${signatureSegment}`,
	};
}

async function setup(
	wrapDriver?: (driver: FakeRuntimeDriver) => RuntimeDriver,
) {
	const directory = await mkdtemp(join(tmpdir(), "runtime-host-http-"));
	directories.push(directory);
	const driver = await FakeRuntimeDriver.open(join(directory, "driver.json"));
	const hostPath = join(directory, "host.json");
	const host = await RuntimeHost.open({
		store: await FileRuntimeStore.open(hostPath),
		driver: wrapDriver?.(driver) ?? driver,
		validateGrantV4: async () => {
			throw new Error("V4 grant validator must not run without a file bridge");
		},
		grantValidation: {
			expectedIssuer: "agent-platform",
			now: () => "2026-08-28T10:00:00Z",
		},
	});
	return {
		app: createRuntimeHostApp({
			host,
			serviceToken: "synthetic-service-proof",
			verifyGrant: createExecutionGrantVerifier(
				new Map([["key-http", publicKey]]),
			),
		}),
		driver,
		host,
		hostPath,
	};
}

async function storedHostOperation(
	path: string,
	hostSessionRef: string,
	operationId: string,
) {
	const state = JSON.parse(await readFile(path, "utf8")) as {
		sessions: Record<
			string,
			{
				operations: Record<
					string,
					{
						state?: unknown;
						result?: { outcome?: unknown; status?: unknown };
					}
				>;
			}
		>;
	};
	return state.sessions[hostSessionRef]?.operations[operationId];
}

function submitBody() {
	const binding = {
		agentId: "agent-http",
		actorId: "actor-http",
		channelId: "web",
		conversationId: "conversation-http",
		executionId: "execution-http",
		turnId: "turn-http",
		sessionGeneration: 1,
		traceId: "trace-http",
	};
	return {
		schemaVersion: 1 as const,
		requestId: "request-http",
		...binding,
		deliveryFence: 1,
		grant: executionGrant(
			binding,
			["turn.submit", "events.replay"],
			"grant-http",
		),
		input: { text: "synthetic-http-input", attachments: [] },
	};
}

const authorizedHeaders = {
	authorization: "Bearer synthetic-service-proof",
	"content-type": "application/json",
};

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((value) => rm(value, { recursive: true })),
	);
});

it("serves only bounded filesystem usage for its authenticated Session Pod", async () => {
	const { host } = await setup();
	const statfs = vi.fn(async () => ({
		bsize: 4096n,
		blocks: 100n,
		bfree: 75n,
		bavail: 70n,
		files: 500n,
		ffree: 485n,
		type: 0n,
	}));
	const app = createRuntimeHostApp({
		host,
		serviceToken: "synthetic-service-proof",
		registeredPodUid: "session-pod",
		sessionVolumeStatfs: statfs,
		verifyGrant: () => {
			throw new Error("Volume sampling uses service authentication");
		},
	});
	const request = (podUid: string, token: string) =>
		app.request("/internal/runtime/v1/session-volume-usage?path=/untrusted", {
			headers: {
				authorization: `Bearer ${token}`,
				"x-agent-infra-session-pod-uid": podUid,
			},
		});
	const token = registeredSessionPodToken(
		"synthetic-service-proof",
		"session-pod",
	);
	expect((await request("session-pod", "invalid")).status).toBe(401);
	expect((await request("other-pod", token)).status).toBe(409);
	expect(statfs).not.toHaveBeenCalled();
	const response = await request("session-pod", token);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		schemaVersion: 1,
		usedBytes: 102400,
		usedInodes: 15,
	});
	expect(statfs).toHaveBeenCalledWith("/workspace", { bigint: true });
	statfs.mockRejectedValueOnce(new Error("private filesystem details"));
	const failed = await request("session-pod", token);
	expect(failed.status).toBe(503);
	expect(await failed.text()).toBe("");
});

describe("RuntimeHost HTTP/SSE adapter", () => {
	it("keeps the deployment host file bridge fail-closed when absent", async () => {
		const { host } = await setup();
		await expect(host.getFileBridge({} as never)).rejects.toThrow(
			/Runtime authorization is unavailable/,
		);
	});

	it("reads the mounted Skill directory and one bounded resource", async () => {
		const content = Buffer.alloc(1_048_576, 0x61);
		const { app } = await setup(
			(driver) =>
				Object.assign(driver, {
					discoverNativeSkills: async (read: {
						assertCurrent(): void;
						revalidate(): Promise<unknown>;
					}) => {
						read.assertCurrent();
						await read.revalidate();
						return {
							generationId: "a".repeat(64),
							entries: [
								{
									schemaVersion: 1,
									name: "workspace-summary",
									version: "0.1.0",
									packageDigest: "b".repeat(64),
									manifestDigest: "c".repeat(64),
									targetPath: ".agents/skills/workspace-summary",
									readOnly: true,
								},
							],
						};
					},
					readNativeSkill: async (
						read: {
							assertCurrent(): void;
							revalidate(): Promise<unknown>;
						},
						name: string,
						path: string,
					) => {
						read.assertCurrent();
						await read.revalidate();
						if (name !== "workspace-summary" || path !== "SKILL.md")
							throw new Error("unexpected skill resource");
						return Uint8Array.from(content);
					},
				}) as RuntimeDriver,
		);
		const body = submitBody();
		const submittedResponse = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		const submitted = (await submittedResponse.json()) as {
			hostSessionRef: string;
		};
		const { input: _input, ...readableBody } = body;
		const readBody = {
			...readableBody,
			requestId: "request-http-skills",
			hostSessionRef: submitted.hostSessionRef,
			grant: executionGrant(body, ["skills.read"], "grant-http-skills"),
		};
		const directory = await app.request("/internal/runtime/v1/skills", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(readBody),
		});
		expect(directory.status).toBe(200);
		expect(await directory.json()).toMatchObject({
			generationId: "a".repeat(64),
			skills: [
				{
					name: "workspace-summary",
					manifestSha256: "c".repeat(64),
					packageDigest: "b".repeat(64),
				},
			],
		});
		const resource = await app.request(
			"/internal/runtime/v1/skills/resources",
			{
				method: "POST",
				headers: authorizedHeaders,
				body: JSON.stringify({
					...readBody,
					generationId: "a".repeat(64),
					skillName: "workspace-summary",
					relativePath: "SKILL.md",
				}),
			},
		);
		expect(resource.status).toBe(200);
		expect(await resource.json()).toMatchObject({
			skillName: "workspace-summary",
			sizeBytes: content.byteLength,
			bytesBase64: content.toString("base64"),
		});
		const denied = await app.request("/internal/runtime/v1/skills", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({
				...readBody,
				grant: executionGrant(
					body,
					["capabilities.read"],
					"grant-http-capabilities",
				),
			}),
		});
		expect(denied.status).toBe(403);
		const escaped = await app.request("/internal/runtime/v1/skills/resources", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({
				...readBody,
				skillName: "workspace-summary",
				relativePath: "../SKILL.md",
			}),
		});
		expect(escaped.status).toBe(400);
	});

	it("rejects a mounted Skill resource when the Host generation drifts", async () => {
		let generationCalls = 0;
		const { app } = await setup(
			(driver) =>
				Object.assign(driver, {
					discoverNativeSkills: async () => {
						generationCalls += 1;
						return {
							generationId:
								generationCalls === 1 ? "a".repeat(64) : "b".repeat(64),
							entries: [
								{
									schemaVersion: 1,
									name: "workspace-summary",
									version: "0.1.0",
									packageDigest: "b".repeat(64),
									manifestDigest: "c".repeat(64),
									targetPath: ".agents/skills/workspace-summary",
									readOnly: true,
								},
							],
						};
					},
					readNativeSkill: async () => new Uint8Array([1, 2, 3]),
				}) as RuntimeDriver,
		);
		const body = submitBody();
		const submittedResponse = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		const submitted = (await submittedResponse.json()) as {
			hostSessionRef: string;
		};
		const { input: _input, ...readableBody } = body;
		const response = await app.request(
			"/internal/runtime/v1/skills/resources",
			{
				method: "POST",
				headers: authorizedHeaders,
				body: JSON.stringify({
					...readableBody,
					requestId: "request-http-skills-drift",
					hostSessionRef: submitted.hostSessionRef,
					generationId: "a".repeat(64),
					skillName: "workspace-summary",
					relativePath: "SKILL.md",
					grant: executionGrant(
						body,
						["skills.read"],
						"grant-http-skills-drift",
					),
				}),
			},
		);
		expect(response.status).toBe(503);
		expect(generationCalls).toBe(2);
	});

	it("revalidates authorization after the Driver Skill read", async () => {
		const { app } = await setup(
			(driver) =>
				Object.assign(driver, {
					discoverNativeSkills: async (read: {
						revalidate(): Promise<unknown>;
					}) => {
						let calls = 0;
						const original = read.revalidate;
						read.revalidate = async () => {
							calls += 1;
							if (calls > 1)
								throw new RuntimeHostError(
									"RUNTIME_GRANT_INVALID",
									"Runtime Skill read is no longer authorized",
									403,
								);
							return original();
						};
						await read.revalidate();
						return { generationId: "a".repeat(64), entries: [] };
					},
				}) as RuntimeDriver,
		);
		const body = submitBody();
		const submitted = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		const session = (await submitted.json()) as { hostSessionRef: string };
		const { input: _input, ...readableBody } = body;
		const response = await app.request("/internal/runtime/v1/skills", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({
				...readableBody,
				requestId: "request-http-skills-revalidate",
				hostSessionRef: session.hostSessionRef,
				grant: executionGrant(
					body,
					["skills.read"],
					"grant-http-skills-revalidate",
				),
			}),
		});
		expect(response.status).toBe(403);
	});

	it("adds a selection-required V2 Turn route without removing V1", async () => {
		const { app } = await setup();
		const legacy = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(submitBody()),
		});
		expect(legacy.status).toBe(200);
		const { app: v2App } = await setup();

		const missingSelection = await v2App.request("/internal/runtime/v2/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({ ...submitBody(), schemaVersion: 2 }),
		});
		expect(missingSelection.status).toBe(400);

		const body = submitBody();
		const v2Binding = {
			...body,
			executionId: "execution-http-v2",
			turnId: "turn-http-v2",
		};
		const selected = await v2App.request("/internal/runtime/v2/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({
				...v2Binding,
				schemaVersion: 2,
				requestId: "request-http-v2",
				grant: executionGrant(v2Binding, ["turn.submit"], "grant-http-v2"),
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-primary",
					reasoningLevel: "high",
				},
			}),
		});
		expect(selected.status).toBe(200);
		expect(await selected.json()).toMatchObject({
			schemaVersion: 2,
			result: { outcome: "accepted" },
		});
	});

	it("rejects unauthenticated and malformed commands before Runtime side effects", async () => {
		const { app, driver } = await setup();
		const unauthorized = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(submitBody()),
		});
		expect(unauthorized.status).toBe(401);

		const malformed = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({ schemaVersion: 1 }),
		});
		expect(malformed.status).toBe(400);
		const invalidGrant = submitBody();
		const segments = invalidGrant.grant.token.split(".");
		segments[2] = "dGFtcGVyZWQ";
		invalidGrant.grant.token = segments.join(".");
		const rejected = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(invalidGrant),
		});
		expect(rejected.status).toBe(403);
		Object.assign(driver, {
			execute: async () => {
				throw new RuntimeHostError(
					"UPSTREAM_SECRET_ERROR",
					"Provider returned bearer secret-value",
					418,
				);
			},
		});
		const driverFailure = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(submitBody()),
		});
		expect(driverFailure.status).toBe(503);
		const driverFailureBody = await driverFailure.json();
		expect(driverFailureBody).toMatchObject({
			code: "RUNTIME_DRIVER_INVALID",
			message: "Runtime Driver response is invalid",
		});
		expect(JSON.stringify(driverFailureBody)).not.toContain("secret-value");
		expect(await driver.sideEffectCount()).toBe(0);
	});

	it("keeps the HTTP stop response and Host record pending until Driver cancellation completes", async () => {
		let releaseDriver: (() => void) | undefined;
		let stopStarted: (() => void) | undefined;
		const driverGate = new Promise<void>((resolve) => {
			releaseDriver = resolve;
		});
		const stopStartedPromise = new Promise<void>((resolve) => {
			stopStarted = resolve;
		});
		const { app, hostPath } = await setup((driver) => ({
			execute: async (command) => {
				if (command.kind === "stop") {
					stopStarted?.();
					await driverGate;
				}
				return driver.execute(command);
			},
			lookupOperation: (command) => driver.lookupOperation(command),
			getStatus: (nativeSessionRef, executionId) =>
				driver.getStatus(nativeSessionRef, executionId),
			getCapabilities: () => driver.getCapabilities(),
			getModelDirectory: (nativeSessionRef) =>
				driver.getModelDirectory(nativeSessionRef),
			replayEvents: (nativeSessionRef, executionId, afterCursor) =>
				driver.replayEvents(nativeSessionRef, executionId, afterCursor),
			subscribeEvents: (nativeSessionRef, executionId, afterCursor, signal) =>
				driver.subscribeEvents(
					nativeSessionRef,
					executionId,
					afterCursor,
					signal,
				),
		}));
		const body = submitBody();
		const submittedResponse = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		expect(submittedResponse.status).toBe(200);
		const submitted = (await submittedResponse.json()) as {
			hostSessionRef: string;
		};
		const stop = {
			schemaVersion: 1 as const,
			requestId: "request-http-stop",
			agentId: body.agentId,
			actorId: body.actorId,
			channelId: body.channelId,
			conversationId: body.conversationId,
			executionId: body.executionId,
			turnId: body.turnId,
			sessionGeneration: body.sessionGeneration,
			traceId: body.traceId,
			deliveryFence: 1,
			executionDeliveryFence: 1,
			hostSessionRef: submitted.hostSessionRef,
			stopRequestId: "stop-http",
			grant: executionGrant(body, ["turn.stop"], "grant-http-stop"),
		};
		const stopResponsePromise = Promise.resolve(
			app.request("/internal/runtime/v1/stops", {
				method: "POST",
				headers: authorizedHeaders,
				body: JSON.stringify(stop),
			}),
		);
		void stopResponsePromise.catch(() => {});
		let responded = false;
		void stopResponsePromise.then(
			() => {
				responded = true;
			},
			() => {
				responded = true;
			},
		);

		await stopStartedPromise;
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
		try {
			expect(responded).toBe(false);
			const pendingStop = await storedHostOperation(
				hostPath,
				submitted.hostSessionRef,
				stop.stopRequestId,
			);
			expect(pendingStop).toMatchObject({ state: "prepared" });
			expect(pendingStop?.result).toBeUndefined();
		} finally {
			releaseDriver?.();
		}

		const stoppedResponse = await stopResponsePromise;
		expect(stoppedResponse.status).toBe(200);
		expect(await stoppedResponse.json()).toMatchObject({
			result: { outcome: "accepted", status: "cancelled" },
		});
		expect(
			await storedHostOperation(
				hostPath,
				submitted.hostSessionRef,
				stop.stopRequestId,
			),
		).toMatchObject({
			state: "resolved",
			result: { outcome: "accepted", status: "cancelled" },
		});
	});

	it("submits a Turn and replays normalized events as SSE", async () => {
		const { app } = await setup();
		const body = submitBody();
		const submittedResponse = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		expect(submittedResponse.status).toBe(200);
		const submitted = (await submittedResponse.json()) as {
			hostSessionRef: string;
		};

		const replayResponse = await app.request(
			"/internal/runtime/v1/events/replay",
			{
				method: "POST",
				headers: authorizedHeaders,
				body: JSON.stringify({
					...body,
					requestId: "request-http-replay",
					hostSessionRef: submitted.hostSessionRef,
					input: undefined,
				}),
			},
		);
		expect(replayResponse.status).toBe(200);
		expect(replayResponse.headers.get("content-type")).toContain(
			"text/event-stream",
		);
		const stream = await replayResponse.text();
		expect(stream).toContain("id: fake-cursor-1");
		expect(stream).toContain('"type":"status"');
		expect(stream).not.toMatch(/native|vendor|stdio|protocol/i);

		const recovered = await app.request("/internal/runtime/v2/status", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({
				...body,
				schemaVersion: 2,
				requestId: "request-http-status-recovery",
				deliveryFence: 2,
				hostSessionRef: submitted.hostSessionRef,
				input: undefined,
				recovery: { schemaVersion: 1, input: body.input },
				grant: executionGrant(
					body,
					["session.status", "turn.submit"],
					"grant-http-status-recovery",
				),
			}),
		});
		expect(recovered.status).toBe(200);
		expect(await recovered.json()).toMatchObject({
			schemaVersion: 2,
			outcome: "found",
			status: "running",
		});
	});

	it("returns a redacted failure before opening SSE when initial recovery fails", async () => {
		const { app, driver } = await setup();
		const body = submitBody();
		const submittedResponse = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		const submitted = (await submittedResponse.json()) as {
			hostSessionRef: string;
		};
		Object.assign(driver, {
			subscribeEvents: async () => {
				throw new RuntimeHostError(
					"UPSTREAM_RECOVERY_ERROR",
					"native recovery detail",
					503,
				);
			},
		});

		const response = await app.request("/internal/runtime/v1/events/stream", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify({
				...body,
				requestId: "request-http-initial-stream-recovery",
				hostSessionRef: submitted.hostSessionRef,
				input: undefined,
			}),
		});

		expect(response.status).toBe(503);
		expect(response.headers.get("content-type")).toContain("application/json");
		const error = await response.json();
		expect(error).toMatchObject({ code: "RUNTIME_DRIVER_INVALID" });
		expect(JSON.stringify(error)).not.toContain("native recovery detail");
	});

	it("keeps a live SSE subscription open after the confirmed cursor", async () => {
		const { app } = await setup();
		const body = submitBody();
		const submittedResponse = await app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: authorizedHeaders,
			body: JSON.stringify(body),
		});
		const submitted = (await submittedResponse.json()) as {
			hostSessionRef: string;
		};
		const abort = new AbortController();
		const liveResponse = await app.request(
			"/internal/runtime/v1/events/stream",
			{
				method: "POST",
				headers: authorizedHeaders,
				signal: abort.signal,
				body: JSON.stringify({
					...body,
					requestId: "request-http-live",
					hostSessionRef: submitted.hostSessionRef,
					afterCursor: "fake-cursor-1",
					input: undefined,
				}),
			},
		);
		expect(liveResponse.status).toBe(200);
		expect(liveResponse.headers.get("content-type")).toContain(
			"text/event-stream",
		);
		const reader = liveResponse.body?.getReader();
		if (!reader) throw new Error("expected live SSE body");

		const supplemented = await app.request(
			"/internal/runtime/v1/instructions",
			{
				method: "POST",
				headers: authorizedHeaders,
				body: JSON.stringify({
					...body,
					requestId: "request-http-live-supplement",
					deliveryFence: 1,
					executionDeliveryFence: 1,
					hostSessionRef: submitted.hostSessionRef,
					messageId: "message-http-live",
					grant: executionGrant(
						body,
						["turn.supplement"],
						"grant-http-supplement",
					),
					input: { text: "synthetic-live-supplement", attachments: [] },
				}),
			},
		);
		expect(supplemented.status).toBe(200);
		const next = await Promise.race([
			reader.read(),
			new Promise<never>((_resolve, reject) =>
				setTimeout(() => reject(new Error("live SSE event timed out")), 2_000),
			),
		]);
		expect(next.done).toBe(false);
		const chunk = new TextDecoder().decode(next.value);
		expect(chunk).toContain("id: fake-cursor-2");
		expect(chunk).not.toContain("fake-cursor-1");

		abort.abort();
		await reader.cancel();
	});
});

it("keeps executor adoption default-off and authenticates and strictly scopes the private read route", async () => {
	const f = await setup();
	const path = "/internal/runtime/v2/executor-startup/read";
	const request = {
		schemaVersion: 2 as const,
		challenge: "a3a70de0-42c8-4d3b-9e93-956695751afa",
		startupRef: "executor-fixture",
		attemptId: "a3a70de0-42c8-4d3b-9e93-956695751afb",
		podUid: "fixture-pod",
	};
	const issue = (
		app: ReturnType<typeof createRuntimeHostApp>,
		body: unknown,
		token = "synthetic-service-proof",
	) =>
		app.request(path, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(body),
		});
	expect((await issue(f.app, request, "wrong-worker")).status).toBe(401);
	expect((await issue(f.app, request)).status).toBe(503);
	let reads = 0;
	const proof = {
		purpose: "executor-instance-adoption-v2" as const,
		...request,
		recordRef: "a3a70de0-42c8-4d3b-9e93-956695751afc",
		bindingDigest: "a".repeat(64),
		factDigest: "b".repeat(64),
		generation: 2,
		resourceFence: 3,
		epoch: "a3a70de0-42c8-4d3b-9e93-956695751afd",
		pinDigest: "c".repeat(64),
		signature: "a".repeat(86),
	};
	const app = createRuntimeHostApp({
		host: f.host,
		serviceToken: "synthetic-service-proof",
		verifyGrant: createExecutionGrantVerifier(
			new Map([["key-http", publicKey]]),
		),
		executorInstanceRead: async () => {
			reads++;
			return proof;
		},
	});
	expect((await issue(app, { ...request, unexpected: "no" })).status).toBe(400);
	expect(reads).toBe(0);
	const accepted = await issue(app, request);
	expect(accepted.status).toBe(200);
	expect(await accepted.json()).toMatchObject({
		purpose: "executor-instance-adoption-v2",
		challenge: request.challenge,
	});
	expect(reads).toBe(1);
});

it("keeps Session instance evidence default-off and wires only an explicitly constructed reader", async () => {
	const f = await setup();
	const path = "/internal/runtime/v1/session-instance/read";
	const issue = (
		app: ReturnType<typeof createRuntimeHostApp>,
		token = "synthetic-service-proof",
	) =>
		app.request(path, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: "{}",
		});
	const disabled = createRuntimeHostApp({
		host: f.host,
		serviceToken: "synthetic-service-proof",
		verifyGrant: createExecutionGrantVerifier(
			new Map([["key-http", publicKey]]),
		),
	});
	expect((await issue(disabled)).status).toBe(404);
	let reads = 0;
	const enabled = createRuntimeHostApp({
		host: f.host,
		serviceToken: "synthetic-service-proof",
		verifyGrant: createExecutionGrantVerifier(
			new Map([["key-http", publicKey]]),
		),
		sessionInstanceRead: async () => {
			reads++;
			throw new RuntimeHostError(
				"RUNTIME_SESSION_INSTANCE_UNAVAILABLE",
				"Session instance evidence is unavailable",
				503,
				true,
			);
		},
	});
	expect((await issue(enabled, "wrong-worker")).status).toBe(401);
	expect(reads).toBe(0);
	expect((await issue(enabled)).status).toBe(400);
});

it("selects the service credential for the configured Session Pod", () => {
	const serviceToken = "fixture-service-token";
	const legacy = runtimeServiceVerifier({ serviceToken });
	const registered = runtimeServiceVerifier({
		serviceToken,
		registeredPodUid: "pod-a",
	});
	expect(legacy(`Bearer ${serviceToken}`)).toBe(true);
	expect(registered(`Bearer ${serviceToken}`)).toBe(false);
	expect(
		registered(`Bearer ${registeredSessionPodToken(serviceToken, "pod-a")}`),
	).toBe(true);
});

it("rejects the original managed task at a replacement Session Pod sharing its Service", async () => {
	const { host, driver } = await setup();
	const key = "synthetic-session-key";
	const target = (registeredPodUid: string) =>
		createRuntimeHostApp({
			host,
			serviceToken: key,
			registeredPodUid,
			verifyGrant: createExecutionGrantVerifier(
				new Map([["key-http", publicKey]]),
			),
		});
	const original = target("pod-a");
	const replacement = target("pod-b");
	const token = registeredSessionPodToken(key, "pod-a");
	const request = (
		app: ReturnType<typeof target>,
		path: string,
		body: unknown,
	) =>
		app.request(path, {
			method: "POST",
			headers: { ...authorizedHeaders, authorization: "Bearer " + token },
			body: JSON.stringify(body),
		});
	const execute = vi.spyOn(driver, "execute");
	for (const path of ["turns", "status", "stops", "events/replay"]) {
		expect(
			(await request(replacement, "/internal/runtime/v1/" + path, submitBody()))
				.status,
		).toBe(401);
	}
	expect(execute).not.toHaveBeenCalled();
	expect(
		(await request(original, "/internal/runtime/v1/turns", submitBody()))
			.status,
	).toBe(200);
	expect(execute).toHaveBeenCalledTimes(1);
});

it("binds Core Runtime HTTP authorization to a fresh installation on this Pod and boot", async () => {
	const { host, driver } = await setup();
	const key = "synthetic-session-key";
	let supported = false;
	const runtime = admittedCorePod(key, "pod-a", () =>
		supported ? "native-1" : undefined,
	);
	const app = createRuntimeHostApp({
		host,
		serviceToken: key,
		corePod: runtime,
		verifyGrant: createExecutionGrantVerifier(
			new Map([["key-http", publicKey]]),
		),
	});
	const transport: typeof fetch = async (url, init) =>
		app.request(new Request(url, init));
	const probe = (uid: string) =>
		requestCorePodAdmission("http://fixture.invalid", key, uid, transport);
	await expect(probe("pod-a")).rejects.toThrow();
	supported = true;
	await expect(probe("pod-b")).rejects.toThrow();
	const token = await probe("pod-a");
	const command = (token: string) =>
		app.request("/internal/runtime/v1/readiness", {
			method: "POST",
			headers: { authorization: "Bearer " + token },
		});
	expect((await command(key)).status).toBe(401);
	expect((await command(token)).status).toBe(503); // Authenticated; this fixture has no Agent readiness route.
	const other = admittedCorePod(key, "pod-b", () => "native-2");
	expect(other.accepts(token)).toBe(false);
	const clock = vi.spyOn(Date, "now");
	const start = Date.now();
	const execute = vi.spyOn(driver, "execute");
	const body = JSON.stringify(submitBody());
	const send = (permit: string) =>
		app.request("/internal/runtime/v1/turns", {
			method: "POST",
			headers: { ...authorizedHeaders, authorization: "Bearer " + permit },
			body,
		});
	try {
		clock.mockReturnValue(start + 55_000);
		const renewed = await probe("pod-a");
		expect(renewed).not.toBe(token);
		clock.mockReturnValue(start + 61_000);
		expect((await send(token)).status).toBe(401);
		expect(execute).not.toHaveBeenCalled();
		const first = await send(renewed);
		expect(first.status).toBe(200);
		const firstAck = (await first.json()) as { hostSessionRef: string };
		expect(typeof firstAck.hostSessionRef).toBe("string");
		expect(execute).toHaveBeenCalledTimes(1);
		const replay = await send(renewed);
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({
			hostSessionRef: firstAck.hostSessionRef,
		});
		expect(execute).toHaveBeenCalledTimes(1);
		supported = false;
		expect((await send(renewed)).status).toBe(401);
	} finally {
		clock.mockRestore();
		execute.mockRestore();
	}
});

it("serves only enabled capacity evidence behind runtime service authentication", async () => {
	const f = await setup();
	const evidence = {
		schemaVersion: 1 as const,
		processId: 111,
		instanceId: "a3a70de0-42c8-4d3b-9e93-956695751afd",
		configurationSha256: "a".repeat(64),
	};
	const app = createRuntimeHostApp({
		host: f.host,
		serviceToken: "synthetic-service-proof",
		verifyGrant: createExecutionGrantVerifier(
			new Map([["key-http", publicKey]]),
		),
		capacityEvidence: evidence,
	});
	const path = "/internal/runtime/v1/capacity-evidence";
	const headers = { authorization: "Bearer synthetic-service-proof" };
	expect((await app.request(path)).status).toBe(401);
	expect((await f.app.request(path, { headers })).status).toBe(404);
	const result = await app.request(path, { headers });
	expect(result.status).toBe(200);
	expect(result.headers.get("cache-control")).toBe("no-store");
	expect(await result.json()).toEqual(evidence);
});
