import { Buffer } from "node:buffer";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canonicalWorkspaceCheckpointChainV1,
	type WorkspaceCheckpointRestoreV1,
	WorkspaceCheckpointUploadV1Schema,
} from "@agent-infra/contracts/files";
import {
	maximumRuntimeEventReplayPageBytesV4,
	NativeMetadataCommandsProjectionV2Schema,
	type RuntimeBusinessGrantClaimsV4,
	RuntimeBusinessGrantClaimsV4Schema,
	type RuntimeBusinessRequestV4,
	RuntimeEventAckRequestV4Schema,
	RuntimeEventReadRequestV4Schema,
	RuntimeExecutionGrantClaimsV2Schema,
	RuntimeNativeCapabilityRequestV4Schema,
	type RuntimeNativeCapabilityRequestV5,
	RuntimeNativeCapabilityTransportV5Schema,
	RuntimeRestoreExecutionKeyGrantClaimsV4Schema,
	type RuntimeRestoreExecutionKeyRequestV4,
	RuntimeRestoreExecutionKeyRequestV4Schema,
	RuntimeSubmitTurnRequestV4Schema,
	runtimeEventRequestDigestV4,
	runtimeOperationDigestInputV4,
	runtimeRequestDigestV5,
	runtimeRequestSigningPayloadV4,
	runtimeRestoreExecutionKeyRequestDigestV4,
} from "@agent-infra/contracts/runtime";
import { afterEach, expect, it, vi } from "vitest";
import { restoreWorkspaceCheckpointV1 } from "../../../apps/platform-worker/src/workspace-checkpoint-init.js";
import { browserConformanceCapability } from "./browser-conformance.test-support.js";
import { createBrowserHandoffControllerV1 } from "./browser-handoff.js";
import type {
	RuntimeBrowserExecutionContextV1,
	RuntimeDriver,
	RuntimeExternalActionAuthorization,
} from "./driver.js";
import { DurableJsonFile } from "./durable-json.js";
import { RuntimeHostError, RuntimeTurnNotSubmittedError } from "./errors.js";
import {
	FakeRuntimeDriver,
	fakeNativeCommandCapabilityId,
	fakeNativeCommandDirectoryRevision,
} from "./fake-runtime-driver.js";
import { FileRuntimeStore, requestDigest } from "./file-runtime-store.js";
import { createRuntimeExecutionGrantVerifierV2 } from "./grant-v2.js";
import {
	signV3Fixture,
	verifyRuntimeV2Fixture,
} from "./grant-v2-fixture.test-support.js";
import {
	createRuntimeExecutionGrantValidatorV4,
	createRuntimeExecutionKeyRecoveryValidatorV4,
} from "./grant-v4.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import { paseoModelRequest } from "./paseo-model-request.js";
import {
	type RuntimeFileBridgePortV1,
	RuntimeFileInputRejectedError,
	rethrowRuntimeFileInputRejectionBeforeNativeSideEffectV1,
} from "./runtime-file-bridge.js";
import {
	type RuntimeBrowserExecutionContextFactoryInputV1,
	RuntimeHost,
} from "./runtime-host.js";
import { WorkspaceCheckpointWriter } from "./workspace-checkpoint-write.js";

// These exercise the real Host/Store and signature validators with a controlled
// Driver. They do not attest PostgreSQL, HTTP assembly or official native ACs.
const keys = generateKeyPairSync("ed25519");
const publicKeys = new Map([["fixture", keys.publicKey]]);
const verifyV2 = createRuntimeExecutionGrantVerifierV2(publicKeys);
const now = 1_800_000_000_000;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function token(claims: unknown) {
	const header = Buffer.from(
		JSON.stringify({
			alg: "EdDSA",
			kid: "fixture",
			typ: "runtime-execution+jws",
		}),
	).toString("base64url");
	const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return `${header}.${payload}.${sign(null, Buffer.from(`${header}.${payload}`), keys.privateKey).toString("base64url")}`;
}

function submission() {
	return RuntimeSubmitTurnRequestV4Schema.parse({
		schemaVersion: 4,
		requestId: "request-1",
		traceId: "trace-1",
		principal: { kind: "user", id: "alice" },
		executionSource: "web",
		channelId: "web",
		agentId: "agent-1",
		conversationId: "conversation-1",
		executionId: "execution-1",
		turnId: "turn-1",
		sessionGeneration: 1,
		hostSessionRef: null,
		operation: {
			kind: "execution",
			id: "execution-1",
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "a.b.c",
		},
		keyBinding: {
			purpose: "personal",
			subjectId: "alice",
			ciphertextRef: "key-1",
			version: 1,
		},
		input: { text: "synthetic input", attachments: [] },
		selection: {
			schemaVersion: 1,
			modelOptionId: "model-option-primary",
			reasoningLevel: "high",
		},
	});
}

function businessClaims(
	request: RuntimeBusinessRequestV4,
	clock = now,
): RuntimeBusinessGrantClaimsV4 {
	return RuntimeBusinessGrantClaimsV4Schema.parse({
		schemaVersion: 4,
		issuer: "platform-fixture",
		audience: "runtime_host",
		workerId: "worker-fixture",
		issuedAt: clock,
		expiresAt: clock + 30_000,
		grantId: request.requestId,
		principal: request.principal,
		executionSource: request.executionSource,
		channelId: request.channelId,
		agentId: request.agentId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		traceId: request.traceId,
		hostSessionRef: request.hostSessionRef,
		operation: request.operation,
		relayKeyBinding: request.keyBinding,
		requestDigest: createHash("sha256")
			.update(runtimeRequestSigningPayloadV4(request))
			.digest("hex"),
		purpose: "business",
		authorizationRecordId: "authorization-1",
		allowedCommands: [
			"selection" in request
				? "turn.submit"
				: "capabilityId" in request
					? "native-capability.invoke"
					: "turn.supplement",
		],
		attachments: [],
	});
}

function delivery<T extends RuntimeBusinessRequestV4>(request: T) {
	const claims = businessClaims(request);
	return {
		businessRequest: {
			...request,
			grant: { ...request.grant, token: token(claims) },
		},
		privateKeyField: {
			schemaVersion: 1 as const,
			context: {
				requestId: request.requestId,
				grantId: claims.grantId,
				requestDigest: claims.requestDigest,
				traceId: request.traceId,
				principal: request.principal,
				executionSource: request.executionSource,
				channelId: request.channelId,
				agentId: request.agentId,
				conversationId: request.conversationId,
				executionId: request.executionId,
				turnId: request.turnId,
				sessionGeneration: request.sessionGeneration,
				hostSessionRef: request.hostSessionRef,
				operation: request.operation,
				keyBinding: request.keyBinding,
			},
			keyDelivery: { relayKey: "synthetic-pinned-key-k1" },
		},
	};
}

async function setup(
	fileBridge?: RuntimeFileBridgePortV1,
	createBrowserExecutionContext?: (
		input: RuntimeBrowserExecutionContextFactoryInputV1,
	) => RuntimeBrowserExecutionContextV1 | undefined,
	validateRecoveryGrantV4?: (request: unknown) => Promise<{
		request: RuntimeRestoreExecutionKeyRequestV4;
		claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV4;
	}>,
	validateGrantV5?: import("./runtime-host.js").RuntimeHostOptions["validateGrantV5"],
	validateRecoveryGrantV5?: import("./runtime-host.js").RuntimeHostOptions["validateRecoveryGrantV5"],
	workspaceCheckpoint?: import("./runtime-host.js").RuntimeHostOptions["workspaceCheckpoint"],
	workspaceRoot?: string,
) {
	const directory = await mkdtemp(join(tmpdir(), "runtime-host-v4-consumer-"));
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	const path = workspaceRoot
		? join(workspaceRoot, "runtime", "host.json")
		: join(directory, "host.json");
	const store = await FileRuntimeStore.open(path);
	cleanups.push(() => store.close());
	const driver = await FakeRuntimeDriver.open(
		workspaceRoot
			? join(workspaceRoot, "runtime", "pi-driver", "fixture.json")
			: join(directory, "driver.json"),
	);
	let clock = now;
	const options = {
		store,
		driver: workspaceCheckpoint
			? Object.assign(driver, {
					async quiesceWorkspaceCheckpoint() {},
				})
			: driver,
		workspaceCheckpoint,
		grantValidation: { expectedIssuer: "platform-fixture" },
		grantValidationV2: {
			expectedIssuer: "platform-fixture",
			expectedWorkerId: "worker-fixture",
			now: () => clock,
		},
		allowLegacyBusiness: false,
		validateGrantV4: createRuntimeExecutionGrantValidatorV4(publicKeys, {
			expectedIssuer: "platform-fixture",
			expectedWorkerId: "worker-fixture",
			now: () => clock,
		}),
		...(fileBridge ? { fileBridge: () => fileBridge } : {}),
		...(createBrowserExecutionContext ? { createBrowserExecutionContext } : {}),
		...(validateRecoveryGrantV4 ? { validateRecoveryGrantV4 } : {}),
		...(validateGrantV5 ? { validateGrantV5 } : {}),
		...(validateRecoveryGrantV5 ? { validateRecoveryGrantV5 } : {}),
	};
	let host = await RuntimeHost.open(options);
	cleanups.push(() => host.close());
	const transport = delivery(submission());
	return {
		host,
		store,
		driver,
		path,
		transport,
		expire: () => {
			clock = now + 30_000;
		},
		reopen: async (
			restored?: Partial<import("./runtime-host.js").RuntimeHostOptions>,
		) => {
			await host.close();
			host = await RuntimeHost.open({ ...options, ...restored });
			return host;
		},
	};
}

function action(ref: string): RuntimeExternalActionAuthorization {
	return {
		nativeSessionRef: ref,
		executionId: "execution-1",
		runtimeOperationId: "execution-1",
		operationRef: "model-operation-1",
		attemptRef: "attempt-1",
		kind: "model",
	};
}
function retainedKeys(host: RuntimeHost) {
	return (host as unknown as { executionKeys: ReadonlyMap<string, unknown> })
		.executionKeys;
}

async function event(
	request: RuntimeBusinessRequestV4,
	hostSessionRef: string,
	cursor?: string,
	afterCursor: string | null = null,
	issuedAt = now,
	controlRecordId?: string,
	skillEvidenceVersion?: 1,
) {
	const base = {
		schemaVersion: request.schemaVersion,
		...(skillEvidenceVersion && { skillEvidenceVersion }),
		traceId: request.traceId,
		principal: request.principal,
		channelId: request.channelId,
		agentId: request.agentId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		operation: request.operation,
		executionSource: request.executionSource,
		keyBinding: request.keyBinding,
	};
	const value = {
		...base,
		requestId: cursor ? "ack-1" : "read-1",
		hostSessionRef,
		grant: {
			schemaVersion: 2 as const,
			format: "runtime-execution-jws" as const,
			token: "a.b.c",
		},
		consumer: "platform_worker_persistence" as const,
		...(cursor ? { confirmedCursor: cursor } : { afterCursor }),
	};
	const parsed = cursor
		? RuntimeEventAckRequestV4Schema.parse(value)
		: RuntimeEventReadRequestV4Schema.parse(value);
	const eventAccess =
		"afterCursor" in parsed
			? {
					command: "events.persist",
					consumer: parsed.consumer,
					afterCursor: parsed.afterCursor,
				}
			: {
					command: "events.ack",
					consumer: parsed.consumer,
					confirmedCursor: parsed.confirmedCursor,
				};
	const claims = RuntimeExecutionGrantClaimsV2Schema.parse({
		schemaVersion: 2,
		issuer: "platform-fixture",
		audience: "runtime_host",
		workerId: "worker-fixture",
		issuedAt,
		expiresAt: issuedAt + 30_000,
		grantId: parsed.requestId,
		principal: parsed.principal,
		channelId: parsed.channelId,
		agentId: parsed.agentId,
		conversationId: parsed.conversationId,
		executionId: parsed.executionId,
		turnId: parsed.turnId,
		sessionGeneration: parsed.sessionGeneration,
		traceId: parsed.traceId,
		hostSessionRef,
		operation: parsed.operation,
		requestDigest: await runtimeEventRequestDigestV4(parsed),
		...(controlRecordId
			? { purpose: "control", reason: "recovery", controlRecordId }
			: {
					purpose: "business",
					authorizationRecordId: "authorization-1",
					attachments: [],
				}),
		allowedCommands: [eventAccess.command],
		eventAccess,
	});
	return {
		request: { ...parsed, grant: { ...parsed.grant, token: token(claims) } },
		verification: verifyV2({ ...parsed.grant, token: token(claims) }),
	};
}

it("rejects a new event grant for a nonempty failed Turn page after the original lease expires", async () => {
	const f = await setup();
	vi.spyOn(f.driver, "getStatus").mockResolvedValue("failed");
	const accepted = await f.host.submitTurnV4(f.transport);
	expect(accepted.result).toEqual({ outcome: "accepted", status: "failed" });
	f.expire();
	const read = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		undefined,
		null,
		now + 30_000,
	);
	await expect(
		f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		),
	).rejects.toMatchObject({
		httpStatus: 403,
		code: "RUNTIME_GRANT_INVALID",
		diagnostic: "event-authority-expired",
	});
	expect(await f.driver.sideEffectCount()).toBe(1);
});

it.each(["current", "expiry", "close"] as const)(
	"returns a keyless tool guard without a Connection consumer: %s",
	async (change) => {
		const f = await setup();
		const accepted = await f.host.submitTurnV4(f.transport);
		const native = f.store.nativeSessionRef(accepted.hostSessionRef);
		if (!native) throw new Error("Missing original native Session");
		const authorized = await f.host.authorizeExternalAction({
			...action(native),
			kind: "tool",
		});
		expect(authorized).toEqual({ revalidate: expect.any(Function) });
		if (!authorized?.revalidate) throw new Error("Missing Host tool guard");
		expect(authorized.relayKey).toBeUndefined();
		expect(authorized.revalidate()).toBeUndefined();
		if (change === "expiry") f.expire();
		else if (change === "close") await f.host.close();
		if (change !== "current")
			expect(authorized.revalidate).toThrowError(
				expect.objectContaining({ code: "RUNTIME_GRANT_INVALID" }),
			);
	},
);

it("binds the first durable native receipt and returns the original Key before submit resolves", async () => {
	const f = await setup();
	const execute = f.driver.execute.bind(f.driver);
	vi.spyOn(f.driver, "execute").mockImplementation(async (command) => {
		const receipt = await execute(command);
		if (command.kind === "submit-turn") {
			const key = await f.host.authorizeExternalAction(
				action(receipt.nativeSessionRef),
			);
			expect(key?.relayKey).toBe("synthetic-pinned-key-k1");
			expect(key?.revalidate()).toBeUndefined();
			expect(
				f.store.nativeSessionRef(
					f.store.readOriginalExecutionKeyScopeV4(f.transport.businessRequest)
						?.hostSessionRef ?? "",
				),
			).toBe(receipt.nativeSessionRef);
			await expect(
				f.host.authorizeExternalAction(action("foreign-native-ref")),
			).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
		}
		return receipt;
	});
	const accepted = await f.host.submitTurnV4(f.transport);
	expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
	expect(await f.driver.sideEffectCount()).toBe(1);
	expect(await readFile(f.path, "utf8")).not.toContain(
		"synthetic-pinned-key-k1",
	);
});

// #3017：受理不明阻塞会话的拒绝经 V4 持久化；同请求重放（含 Host 重启后）
// 直接返回持久结果，不再调用 Driver 执行。
it("persists a session blocked V4 rejection and replays it without Driver execution", async () => {
	const f = await setup();
	const blocked = {
		outcome: "rejected",
		code: "RUNTIME_SESSION_BLOCKED",
		message: "Runtime session is blocked by an unconfirmed turn",
		retryable: false,
	} as const;
	const execute = vi.spyOn(f.driver, "execute").mockImplementation(
		async (command) =>
			({
				schemaVersion: command.schemaVersion,
				agentId: command.agentId,
				conversationId: command.conversationId,
				sessionGeneration: command.sessionGeneration,
				kind: command.kind,
				operationId: command.operationId,
				nativeSessionRef: "native-session-blocked",
				result: blocked,
			}) as Awaited<ReturnType<RuntimeDriver["execute"]>>,
	);

	const rejected = await f.host.submitTurnV4(f.transport);
	expect(rejected).toEqual({
		schemaVersion: 4,
		hostSessionRef: expect.any(String),
		operationId: "execution-1",
		result: blocked,
	});
	const persisted = JSON.parse(await readFile(f.path, "utf8")) as {
		sessions: Record<
			string,
			{ operations: Record<string, { state: string; result?: unknown }> }
		>;
	};
	expect(
		persisted.sessions[rejected.hostSessionRef]?.operations["execution-1"],
	).toMatchObject({ state: "resolved", result: blocked });
	expect(await f.host.submitTurnV4(f.transport)).toEqual(rejected);
	const reopened = await f.reopen();
	expect(await reopened.submitTurnV4(f.transport)).toEqual(rejected);
	expect(execute).toHaveBeenCalledTimes(1);
	expect(await f.driver.sideEffectCount()).toBe(0);
});

it("executes an admitted V4 native command through the Driver seam without text", async () => {
	const f = await setup();
	const submitted = await f.host.submitTurnV4(f.transport);
	await f.driver.setOperationStatus("execution-1", "completed");
	const { input: _input, selection: _selection, ...context } = submission();
	const request = RuntimeNativeCapabilityRequestV4Schema.parse({
		...context,
		hostSessionRef: submitted.hostSessionRef,
		executionId: "execution-command",
		turnId: "turn-command",
		operation: {
			kind: "execution",
			id: "execution-command",
			deliveryFence: 2,
			executionDeliveryFence: 2,
		},
		capabilityId: fakeNativeCommandCapabilityId,
		capabilityKind: "command",
		directoryRevision: fakeNativeCommandDirectoryRevision,
		parameters: "",
		parametersDigest: createHash("sha256").update("").digest("hex"),
		capabilitySourceVersion: "1",
	});
	const invalid = delivery(request);
	invalid.privateKeyField.context.conversationId = "other-conversation";
	const before = await readFile(f.path);
	await expect(f.host.nativeCapabilityV4(invalid)).rejects.toMatchObject({
		code: "RUNTIME_GRANT_INVALID",
		httpStatus: 403,
		retryable: false,
		diagnostic: "runtime-v4-private-key",
	});
	expect(await readFile(f.path)).toEqual(before);
	expect(await f.driver.sideEffectCount()).toBe(1);
	const result = await f.host.nativeCapabilityV4(delivery(request));
	expect(result.result).toEqual({ outcome: "accepted", status: "completed" });
	expect(await f.driver.sideEffectCount()).toBe(2);
	const read = await event(request, result.hostSessionRef);
	const replay = await f.host.readEventsV4(
		RuntimeEventReadRequestV4Schema.parse(read.request),
		read.verification,
	);
	expect(replay.events.length).toBeGreaterThan(0);
	const cursor = replay.events.at(-1)?.cursor;
	if (!cursor) throw new Error("Expected native command terminal event");
	const ack = await event(request, result.hostSessionRef, cursor);
	const active = await f.reopen();
	await expect(
		active.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(ack.request),
			ack.verification,
		),
	).resolves.toMatchObject({ confirmedCursor: cursor });
	expect(await f.driver.sideEffectCount()).toBe(2);
	const beforeDeniedAck = await readFile(f.path, "utf8");
	const foreign = await event(request, result.hostSessionRef, "fake-cursor-1");
	await expect(
		active.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(foreign.request),
			foreign.verification,
		),
	).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
	expect(await readFile(f.path, "utf8")).toBe(beforeDeniedAck);
	const foreignRequests: RuntimeBusinessRequestV4[] = [
		{ ...request, agentId: "foreign-agent" },
		{
			...request,
			principal: { kind: "user", id: "foreign-user" },
			keyBinding: {
				...request.keyBinding,
				subjectId: "foreign-user",
				ciphertextRef: "foreign-key",
			},
		},
	];
	for (const foreignRequest of foreignRequests) {
		const read = await event(foreignRequest, result.hostSessionRef);
		await expect(
			active.readEventsV4(
				RuntimeEventReadRequestV4Schema.parse(read.request),
				read.verification,
			),
		).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
		expect(await readFile(f.path, "utf8")).toBe(beforeDeniedAck);
	}
	const bytes = await readFile(f.path, "utf8");
	f.expire();
	await expect(
		active.resolveNativeMetadataSessionRef(
			{
				schemaVersion: 1,
				principal: request.principal,
				channelId: request.channelId,
				agentId: request.agentId,
				conversationId: request.conversationId,
				executionId: request.executionId,
				sessionGeneration: request.sessionGeneration,
				authorizationRevision: "metadata-authorization",
			},
			result.hostSessionRef,
		),
	).resolves.toBe(f.store.nativeSessionRef(result.hostSessionRef));
	expect(await readFile(f.path, "utf8")).toBe(bytes);
	expect(await f.driver.sideEffectCount()).toBe(2);
});

it.each([1, 2])(
	"rejects V4 state-changing commands before admission with Key version %i",
	async (keyVersion) => {
		const f = await setup();
		const submitted = await f.host.submitTurnV4(f.transport);
		await f.driver.setOperationStatus("execution-1", "completed");
		const revision = createHash("sha256")
			.update("fake-native-v2")
			.digest("hex");
		const capabilityId = createHash("sha256")
			.update("fake-compact-v2")
			.digest("hex");
		const projection = NativeMetadataCommandsProjectionV2Schema.parse({
			schemaVersion: 1,
			projectionVersion: 2,
			selector: "commands",
			revision,
			capabilities: [
				{
					schemaVersion: 2,
					id: capabilityId,
					kind: "command",
					name: "compact",
					description: "Compact the current native context",
					source: { name: "fake", version: "0.153.0" },
					parameters: [],
					effect: "state_changing",
					availability: "available",
				},
			],
		});
		const driver = f.driver as unknown as RuntimeDriver & {
			readNativeMetadataV2: NonNullable<RuntimeDriver["readNativeMetadataV2"]>;
		};
		driver.readNativeMetadataV2 = async () => projection;
		const createV2 = vi.spyOn(f.driver, "createNativeCommandCommandV2");
		const createV1 = vi.spyOn(f.driver, "createNativeCommandCommand");
		const execute = vi.spyOn(f.driver, "execute");
		const prepare = vi.spyOn(f.store, "prepareOperation");
		const before = await readFile(f.path, "utf8");
		const keysBefore = [...retainedKeys(f.host)];
		const { input: _input, selection: _selection, ...context } = submission();
		const request = RuntimeNativeCapabilityRequestV4Schema.parse({
			...context,
			keyBinding: { ...context.keyBinding, version: keyVersion },
			hostSessionRef: submitted.hostSessionRef,
			executionId: "execution-command-v2",
			turnId: "turn-command-v2",
			operation: {
				kind: "execution",
				id: "execution-command-v2",
				deliveryFence: 2,
				executionDeliveryFence: 2,
			},
			capabilityId,
			capabilityKind: "command",
			directoryRevision: revision,
			parameters: "",
			parametersDigest: createHash("sha256").update("").digest("hex"),
			capabilitySourceVersion: "0.153.0",
		});
		await expect(
			f.host.nativeCapabilityV4(delivery(request)),
		).rejects.toMatchObject({
			code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
		});
		expect(prepare).not.toHaveBeenCalled();
		expect(createV2).not.toHaveBeenCalled();
		expect(createV1).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect([...retainedKeys(f.host)]).toEqual(keysBefore);

		// Rejecting compact must not consume the Session's execution slot.
		const readonly = RuntimeNativeCapabilityRequestV4Schema.parse({
			...request,
			capabilityId: fakeNativeCommandCapabilityId,
			directoryRevision: fakeNativeCommandDirectoryRevision,
			capabilitySourceVersion: "1",
		});
		const result = await f.host.nativeCapabilityV4(delivery(readonly));
		expect(result.result).toEqual({ outcome: "accepted", status: "completed" });
		expect(createV1).toHaveBeenCalledOnce();
		expect(createV2).not.toHaveBeenCalled();
	},
);

it("passes the request-scoped file bridge only through the Driver execution context", async () => {
	const fileBridge = {
		readInput: vi.fn(),
		writeResult: vi.fn(),
	} as unknown as RuntimeFileBridgePortV1;
	const f = await setup(fileBridge);
	const execute = f.driver.execute.bind(f.driver);
	const contexts: unknown[] = [];
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		contexts.push(context);
		return execute(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	const context = contexts[0] as { fileBridge?: RuntimeFileBridgePortV1 };
	// The Host hands the Driver its own boundary-checking view of the deployment
	// port instead of the bare factory object.
	expect(context.fileBridge).toMatchObject({
		readInput: expect.any(Function),
		writeResult: expect.any(Function),
		revalidate: expect.any(Function),
	});
	expect(context.fileBridge).not.toBe(fileBridge);
	await context.fileBridge?.readInput("input-1");
	expect(fileBridge.readInput).toHaveBeenCalledWith("input-1", undefined);
	expect(JSON.stringify(await readFile(f.path, "utf8"))).not.toContain(
		"fileBridge",
	);
});

it("injects the deployment-owned Browser controller only after Host binding admission", async () => {
	const factoryCalls: RuntimeBrowserExecutionContextFactoryInputV1[] = [];
	const f = await setup(undefined, (input) => {
		factoryCalls.push(input);
		return {
			...input,
			executeTool: async (request) => ({
				actionId: request.actionId,
				operationRef: request.operationRef,
				attemptRef: request.attemptRef,
				binding: request.binding,
				phase: "completed" as const,
				contentItems: [],
				success: true,
			}),
		};
	});
	const browser = {
		capabilityVersion: 3,
		principal: { kind: "user" as const, id: "alice" },
		binding: {
			agentId: "agent-1",
			conversationId: "conversation-1",
			sessionGeneration: 1,
			resourceFence: 1,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		},
	} satisfies RuntimeBrowserExecutionContextV1;
	(
		f.host as unknown as {
			browserExecutionContext?: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = browser;
	const execute = f.driver.execute.bind(f.driver);
	const contexts: RuntimeBrowserExecutionContextV1[] = [];
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		if (context?.browser) contexts.push(context.browser);
		return execute(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	expect(factoryCalls).toHaveLength(1);
	expect(factoryCalls[0]).toMatchObject({
		binding: browser.binding,
		capabilityVersion: 3,
		executionId: "execution-1",
		pageRevision: 1,
		principal: { kind: "user", id: "alice" },
	});
	expect(contexts).toHaveLength(1);
	expect(contexts[0]?.executeTool).toEqual(expect.any(Function));
	expect(Object.isFrozen(contexts[0])).toBe(true);
	expect(Object.isFrozen(contexts[0]?.binding)).toBe(true);
	expect(Object.isFrozen(contexts[0]?.principal)).toBe(true);
	// The factory input is a runtime snapshot too, and the admitted context
	// cannot swap its principal after validation.
	expect(Object.isFrozen(factoryCalls[0]?.principal)).toBe(true);
	expect(() => {
		(
			contexts[0] as {
				principal?: RuntimeBrowserExecutionContextV1["principal"];
			}
		).principal = { kind: "user", id: "mallory" };
	}).toThrow(TypeError);
	expect(contexts[0]?.principal).toMatchObject({ id: "alice" });
});

it("hands the active page back to the same Execution without creating another browser", async () => {
	const binding = {
		agentId: "agent-1",
		conversationId: "conversation-1",
		sessionGeneration: 1,
		resourceFence: 1,
		workloadRevision: 4,
		imageDigest: `sha256:${"a".repeat(64)}`,
	};
	const runtime = {
		...binding,
		executionId: "execution-1",
		subjectId: "alice",
		browserAlive: true,
		authorized: true,
		capabilityVersion: 3,
		pageRevision: 4,
	};
	const controller = createBrowserHandoffControllerV1({
		binding: runtime,
		capability: browserConformanceCapability,
	});
	const offered = controller.request("human_judgment", runtime);
	const view = {
		frameId: crypto.randomUUID(),
		width: 320,
		height: 200,
		jpeg: "/9j/",
		inputKey: "a".repeat(160),
	};
	const readPage = vi.fn(async (_: unknown, check: () => void) => {
		check();
		return view;
	});
	const factory = vi.fn(
		(input: RuntimeBrowserExecutionContextFactoryInputV1) => ({
			...input,
			handoff: { controller, runtime: () => runtime, page: readPage },
			close: vi.fn(async () => {}),
		}),
	);
	const f = await setup(undefined, factory);
	(
		f.host as unknown as {
			browserExecutionContext: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = { binding, capabilityVersion: 3 };
	let original: RuntimeBrowserExecutionContextV1 | undefined;
	const execute = f.driver.execute.bind(f.driver);
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		original = context?.browser;
		return execute(command, context);
	});
	const control = vi.fn<NonNullable<RuntimeDriver["executeBrowserHandoff"]>>(
		async () => undefined,
	);
	Object.assign(f.driver, { executeBrowserHandoff: control });
	const accepted = await f.host.submitTurnV4(f.transport);
	const {
		input: _input,
		selection: _selection,
		executionSource: _source,
		keyBinding: _key,
		grant: _grant,
		...base
	} = submission();
	const request = signV3Fixture(
		{
			...base,
			schemaVersion: 3,
			requestId: "handoff-1",
			hostSessionRef: accepted.hostSessionRef,
			handoff: {
				kind: "request" as const,
				reason: "human_judgment" as const,
				runtime: {
					...binding,
					executionId: "execution-1",
					subjectId: "alice",
					authorized: true,
					browserAlive: true,
					capabilityVersion: 3,
					pageRevision: 4,
				},
			},
		},
		"browser.handoff",
		{ now, purpose: "control", reason: "browser_handoff" },
	);
	await f.host.browserHandoff(
		request,
		verifyRuntimeV2Fixture(request.grant),
		new AbortController().signal,
	);
	expect(factory).toHaveBeenCalledTimes(1);
	expect(control.mock.lastCall?.[3].browser).toBe(original);
	const signedPage = (
		operatorId: string,
		handoffId: string = offered.handoffId,
	) =>
		signV3Fixture(
			{
				...base,
				schemaVersion: 3,
				requestId: crypto.randomUUID(),
				hostSessionRef: accepted.hostSessionRef,
				handoff: {
					kind: "page" as const,
					handoffId,
					operatorId,
					runtime,
					command: { kind: "view" as const },
				},
			},
			"browser.handoff",
			{ now, purpose: "control", reason: "browser_handoff" },
		);
	const read = (request: ReturnType<typeof signedPage>) =>
		f.host.browserHandoff(
			request,
			verifyRuntimeV2Fixture(request.grant),
			new AbortController().signal,
		);
	await expect(read(signedPage("alice"))).resolves.toMatchObject({
		record: { status: "requested" },
	});
	expect(readPage).not.toHaveBeenCalled();
	controller.takeOver({
		handoffId: offered.handoffId,
		subjectId: "alice",
		operatorId: "alice",
		runtime,
	});
	await expect(read(signedPage("mallory"))).rejects.toThrow();
	await expect(read(signedPage("alice", "foreign-handoff"))).rejects.toThrow();
	expect(readPage).not.toHaveBeenCalled();
	await expect(read(signedPage("alice"))).resolves.toMatchObject({
		record: { operatorId: "alice", status: "active" },
		view,
	});
	expect(readPage).toHaveBeenCalledTimes(1);
	controller.revoke();
	await expect(read(signedPage("alice"))).resolves.toMatchObject({
		record: { status: "revoked" },
	});
	expect(readPage).toHaveBeenCalledTimes(1);
	await original?.close?.();
	await expect(
		f.host.browserHandoff(
			request,
			verifyRuntimeV2Fixture(request.grant),
			new AbortController().signal,
		),
	).rejects.toThrow();
	expect(control).toHaveBeenCalledTimes(1);
});

it("reopens the signed original Session for receipt queries and keeps submissions bound to the live page", async () => {
	const close = vi.fn(async () => {});
	const factory = vi.fn(
		(input: RuntimeBrowserExecutionContextFactoryInputV1) => ({
			...input,
			close,
		}),
	);
	const f = await setup(undefined, factory);
	const binding = {
		agentId: "agent-1",
		conversationId: "conversation-1",
		sessionGeneration: 1,
		resourceFence: 17,
		workloadRevision: 4,
		imageDigest: `sha256:${"a".repeat(64)}`,
	};
	const current = (host: RuntimeHost) => {
		(
			host as unknown as {
				browserExecutionContext: RuntimeBrowserExecutionContextV1;
			}
		).browserExecutionContext = { binding, capabilityVersion: 3 };
	};
	current(f.host);
	const accepted = await f.host.submitTurnV4(f.transport);
	const {
		input: _input,
		selection: _selection,
		executionSource: _source,
		keyBinding: _key,
		grant: _grant,
		...base
	} = submission();
	const target = {
		...binding,
		executionId: base.executionId,
		capabilityVersion: 3,
		pageRevision: 4,
		actionId: "action-original",
		confirmationId: "confirmation-original",
		operationRef: "operation-original",
		attemptRef: "attempt-original",
	};
	const dispatch =
		vi.fn<NonNullable<RuntimeDriver["executeBrowserSideEffect"]>>();
	const query = vi.fn<NonNullable<RuntimeDriver["queryBrowserSideEffect"]>>(
		async (_ref, _id, req, context) => {
			expect(context.browser?.binding).toEqual(binding);
			expect(context.browser?.principal).toEqual(base.principal);
			expect(req.binding).toEqual(target);
			expect(context.browser?.executeTool).toBeUndefined();
			expect(context.browser?.executeSideEffect).toBeUndefined();
			expect(context.browser?.handoff).toBeUndefined();
			return {
				actionId: target.actionId,
				operationRef: target.operationRef,
				attemptRef: target.attemptRef,
				phase: "completed",
			};
		},
	);
	Object.assign(f.driver, {
		executeBrowserSideEffect: dispatch,
		queryBrowserSideEffect: query,
	});
	const host = await f.reopen();
	current(host);
	const snapshot = (host as unknown as { browserExecutionContext: object })
		.browserExecutionContext;
	Object.assign(snapshot, {
		authorizeRelease: () => {
			throw new Error("expired release");
		},
	});
	const call = (verifyOnly: boolean) => {
		const request = signV3Fixture(
			{
				...base,
				schemaVersion: 3,
				requestId: crypto.randomUUID(),
				hostSessionRef: accepted.hostSessionRef,
				command: "confirm" as const,
				binding: target,
				...(verifyOnly ? { verifyOnly: true as const } : {}),
			},
			"browser.side_effect",
			{ now, purpose: "control", reason: "browser_side_effect" },
		);
		return host.browserSideEffect(
			request,
			verifyRuntimeV2Fixture(request.grant),
			new AbortController().signal,
		);
	};
	await expect(call(false)).rejects.toThrow();
	expect(factory).toHaveBeenCalledTimes(1);
	close.mockClear();
	await expect(call(true)).resolves.toMatchObject({
		phase: "completed",
		operationRef: target.operationRef,
	});
	expect(query).toHaveBeenCalledTimes(1);
	expect(dispatch).not.toHaveBeenCalled();
	expect(factory).toHaveBeenCalledTimes(2);
	expect(close).toHaveBeenCalledTimes(1);
});

it("rechecks the release on an existing execution while keeping its cleanup controls usable", async () => {
	const runTool = vi.fn();
	const confirm = vi.fn();
	const controls = {
		request: vi.fn(),
		takeOver: vi.fn(),
		returnToAgent: vi.fn(),
		revoke: vi.fn(),
		snapshot: vi.fn(),
	};
	const f = await setup(undefined, (input) => ({
		...input,
		executeTool: runTool,
		executeSideEffect: confirm,
		handoff: {
			controller: controls as unknown as NonNullable<
				RuntimeBrowserExecutionContextV1["handoff"]
			>["controller"],
		},
	}));
	let available = true;
	const authorizeRelease = vi.fn((principal) => {
		if (!available || principal?.id !== "alice")
			throw new Error("release unavailable");
	});
	const binding = {
		agentId: "agent-1",
		conversationId: "conversation-1",
		sessionGeneration: 1,
		resourceFence: 1,
		workloadRevision: 4,
		imageDigest: `sha256:${"a".repeat(64)}`,
	};
	Object.assign(f.host, {
		browserExecutionContext: {
			binding,
			capabilityVersion: 1,
			authorizeRelease,
		},
	});
	const original = f.driver.execute.bind(f.driver);
	let active: RuntimeBrowserExecutionContextV1 | undefined;
	vi.spyOn(f.driver, "execute").mockImplementation((command, context) => {
		active = context?.browser;
		return original(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	const signal = new AbortController().signal;
	const browser = active as RuntimeBrowserExecutionContextV1;
	const action = {
		arguments: {},
		actionId: "action-1",
		operationRef: "op-1",
		attemptRef: "attempt-1",
		binding: {
			...binding,
			executionId: "execution-1",
			pageRevision: 1,
			capabilityVersion: 1,
		},
	};
	const side = {
		...action.binding,
		actionId: action.actionId,
		confirmationId: "confirm-1",
		operationRef: action.operationRef,
		attemptRef: action.attemptRef,
	};
	const runtime = {
		...action.binding,
		subjectId: "alice",
		authorized: true,
		browserAlive: true,
	};
	const operator = {
		handoffId: "handoff-1",
		operatorId: "alice",
		subjectId: "alice",
		runtime,
	};
	const tools = [
		"browser_navigate",
		"browser_observe",
		"browser_interact",
		"browser_files",
	];
	for (const tool of tools)
		await browser.executeTool?.({ ...action, tool }, signal);
	browser.handoff?.controller.request("login", runtime);
	browser.handoff?.controller.takeOver(operator);
	await browser.executeSideEffect?.(
		{ command: "confirm", binding: side },
		signal,
	);
	available = false;
	for (const tool of tools)
		expect(() => browser.executeTool?.({ ...action, tool }, signal)).toThrow(
			"release unavailable",
		);
	expect(() => browser.handoff?.controller.request("login", runtime)).toThrow(
		"release unavailable",
	);
	expect(() => browser.handoff?.controller.takeOver(operator)).toThrow(
		"release unavailable",
	);
	expect(() =>
		browser.executeSideEffect?.({ command: "confirm", binding: side }, signal),
	).toThrow("release unavailable");
	expect(runTool).toHaveBeenCalledTimes(tools.length);
	expect(controls.request).toHaveBeenCalledTimes(1);
	expect(controls.takeOver).toHaveBeenCalledTimes(1);
	await browser.executeSideEffect?.(
		{ command: "cancel", binding: side },
		signal,
	);
	await browser.executeSideEffect?.(
		{ command: "reject", binding: side },
		signal,
	);
	expect(confirm.mock.calls.map(([command]) => command.command)).toEqual([
		"confirm",
		"cancel",
		"reject",
	]);
	browser.handoff?.controller.returnToAgent(operator);
	browser.handoff?.controller.revoke();
	browser.handoff?.controller.snapshot();
	expect(controls.returnToAgent).toHaveBeenCalledOnce();
	expect(controls.revoke).toHaveBeenCalledOnce();
	expect(controls.snapshot).toHaveBeenCalledOnce();
});

it("strips a preconfigured principal when no Browser factory is installed", async () => {
	const f = await setup();
	(
		f.host as unknown as {
			browserExecutionContext?: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = {
		capabilityVersion: 3,
		principal: { kind: "user", id: "stale-principal" },
		binding: {
			agentId: "agent-1",
			conversationId: "conversation-1",
			sessionGeneration: 1,
			resourceFence: 1,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		},
	};
	const execute = f.driver.execute.bind(f.driver);
	const contexts: RuntimeBrowserExecutionContextV1[] = [];
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		if (context?.browser) contexts.push(context.browser);
		return execute(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	expect(contexts).toHaveLength(1);
	expect(contexts[0]?.principal).toBeUndefined();
});

it("withholds an unadmitted Browser principal from the factory for a control operation", async () => {
	const factoryCalls: RuntimeBrowserExecutionContextFactoryInputV1[] = [];
	const f = await setup(undefined, (input) => {
		factoryCalls.push(input);
		return input;
	});
	(
		f.host as unknown as {
			browserExecutionContext?: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = {
		capabilityVersion: 3,
		principal: { kind: "user", id: "stale-principal" },
		binding: {
			agentId: "agent-1",
			conversationId: "conversation-1",
			sessionGeneration: 1,
			resourceFence: 1,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		},
	};
	const accepted = await f.host.submitTurnV4(f.transport);
	expect(factoryCalls[0]?.principal).toMatchObject({ id: "alice" });
	// A control operation owns no pinned execution authority, so the readiness
	// snapshot's preconfigured principal must never reach the factory.
	factoryCalls.length = 0;
	const {
		input: _input,
		selection: _selection,
		executionSource: _source,
		keyBinding: _binding,
		grant: _grant,
		...base
	} = submission();
	const stop = signV3Fixture(
		{
			...base,
			schemaVersion: 3,
			requestId: "stop-1",
			hostSessionRef: accepted.hostSessionRef,
			operation: {
				kind: "stop",
				id: "stop-1",
				deliveryFence: 1,
				executionDeliveryFence: 1,
			},
		},
		"turn.stop",
		{ now, purpose: "control", reason: "stop" },
	);
	await f.host.stopV3(stop, verifyRuntimeV2Fixture(stop.grant));
	expect(factoryCalls.length).toBeGreaterThan(0);
	expect(factoryCalls.every((call) => call.principal === undefined)).toBe(true);
});

it("drops a Browser controller factory result whose binding drifts", async () => {
	const f = await setup(undefined, (input) => ({
		...input,
		binding: {
			...input.binding,
			resourceFence: input.binding.resourceFence + 1,
		},
	}));
	const browser = {
		capabilityVersion: 3,
		binding: {
			agentId: "agent-1",
			conversationId: "conversation-1",
			sessionGeneration: 1,
			resourceFence: 1,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		},
	} satisfies RuntimeBrowserExecutionContextV1;
	(
		f.host as unknown as {
			browserExecutionContext?: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = browser;
	const execute = f.driver.execute.bind(f.driver);
	const contexts: unknown[] = [];
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		contexts.push(context?.browser);
		return execute(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	expect(contexts).toEqual([undefined]);
});

it("isolates the admitted Browser binding from an in-place factory mutation", async () => {
	let observed: RuntimeBrowserExecutionContextV1 | undefined;
	const f = await setup(undefined, (input) => {
		observed = input;
		(input.binding as { resourceFence: number }).resourceFence += 1;
		return input;
	});
	const browser = {
		capabilityVersion: 3,
		binding: {
			agentId: "agent-1",
			conversationId: "conversation-1",
			sessionGeneration: 1,
			resourceFence: 1,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		},
	} satisfies RuntimeBrowserExecutionContextV1;
	(
		f.host as unknown as {
			browserExecutionContext?: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = browser;
	const execute = f.driver.execute.bind(f.driver);
	const contexts: unknown[] = [];
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		contexts.push(context?.browser);
		return execute(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	expect(observed?.binding.resourceFence).toBe(2);
	expect(browser.binding.resourceFence).toBe(1);
	expect(contexts).toEqual([undefined]);
});

it("does not invoke the Browser controller factory for a foreign readiness binding", async () => {
	let calls = 0;
	const f = await setup(undefined, (input) => {
		calls += 1;
		return input;
	});
	(
		f.host as unknown as {
			browserExecutionContext?: RuntimeBrowserExecutionContextV1;
		}
	).browserExecutionContext = {
		capabilityVersion: 3,
		binding: {
			agentId: "agent-1",
			conversationId: "foreign-conversation",
			sessionGeneration: 1,
			resourceFence: 1,
			workloadRevision: 4,
			imageDigest: `sha256:${"a".repeat(64)}`,
		},
	};
	await f.host.submitTurnV4(f.transport);
	expect(calls).toBe(0);
});

it("re-checks current execution authority at the native submission boundary", async () => {
	const fileBridge = {
		readInput: vi.fn(),
		writeResult: vi.fn(),
		revalidate: vi.fn(),
	} as unknown as RuntimeFileBridgePortV1;
	const f = await setup(fileBridge);
	const execute = f.driver.execute.bind(f.driver);
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		// The Driver revalidates before its native submission boundary.
		context?.fileBridge?.revalidate();
		return execute(command, context);
	});

	await f.host.submitTurnV4(f.transport);
	expect(fileBridge.revalidate).toHaveBeenCalledTimes(1);
});

it("refuses the deployment bridge once its execution authority lapses", async () => {
	const fileBridge = {
		readInput: vi.fn(),
		writeResult: vi.fn(),
		revalidate: vi.fn(),
	} as unknown as RuntimeFileBridgePortV1;
	const f = await setup(fileBridge);
	const execute = f.driver.execute.bind(f.driver);
	const denials: unknown[] = [];
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		f.expire();
		try {
			context?.fileBridge?.revalidate();
		} catch (error) {
			denials.push(error);
		}
		return execute(command, context);
	});

	await f.host.submitTurnV4(f.transport);
	expect(denials).toHaveLength(1);
	// A lapsed authority never reaches the deployment port.
	expect(fileBridge.revalidate).not.toHaveBeenCalled();
});

// #3314：附件读取在原生副作用之前被平台明确拒绝时，Host 持久化不可重试的 rejected。
const fileInputRejectedResult = {
	outcome: "rejected",
	code: "RUNTIME_FILE_INPUT_REJECTED",
	message: "Runtime file input was rejected",
	retryable: false,
} as const;

function rejectingFileBridge() {
	return {
		readInput: vi.fn(async () => {
			throw new RuntimeFileInputRejectedError();
		}),
		writeResult: vi.fn(),
		revalidate: vi.fn(),
	} as unknown as RuntimeFileBridgePortV1;
}

it("persists a Driver-declared file input rejection and replays it without re-executing (#3314)", async () => {
	const fileBridge = rejectingFileBridge();
	const f = await setup(fileBridge);
	const execute = vi
		.spyOn(f.driver, "execute")
		.mockImplementation(async (_command, context) => {
			try {
				await context?.fileBridge?.readInput("attachment-1");
			} catch (error) {
				rethrowRuntimeFileInputRejectionBeforeNativeSideEffectV1(error);
			}
			throw new Error("unreachable");
		});
	const lookup = vi.spyOn(f.driver, "lookupOperation");

	const first = await f.host.submitTurnV4(f.transport);
	expect(first.result).toEqual(fileInputRejectedResult);
	// Host 先只读核实 Driver 没有该操作的记录，才持久化拒绝。
	expect(lookup).toHaveBeenCalled();
	expect(fileBridge.readInput).toHaveBeenCalledTimes(1);

	const replay = await f.host.submitTurnV4(f.transport);
	expect(replay).toEqual(first);
	const reopened = await f.reopen();
	expect(await reopened.submitTurnV4(f.transport)).toEqual(first);
	// 重放与 Host 重启都返回已持久的拒绝，不再进入 Driver 或 FileBridge。
	expect(execute).toHaveBeenCalledTimes(1);
	expect(fileBridge.readInput).toHaveBeenCalledTimes(1);
	const persisted = JSON.stringify(JSON.parse(await readFile(f.path, "utf8")));
	expect(persisted).toContain("RUNTIME_FILE_INPUT_REJECTED");
});

it("keeps a FileBridge rejection that the Driver did not declare retryable (#3314)", async () => {
	const fileBridge = rejectingFileBridge();
	const f = await setup(fileBridge);
	const execute = vi
		.spyOn(f.driver, "execute")
		.mockImplementation(async (_command, context) => {
			// 未经 Driver 物化点转换的原始错误不能证明尚无原生副作用。
			await context?.fileBridge?.readInput("attachment-1");
			throw new Error("unreachable");
		});

	for (let attempt = 0; attempt < 2; attempt += 1)
		await expect(f.host.submitTurnV4(f.transport)).rejects.toMatchObject({
			code: "RUNTIME_DRIVER_INVALID",
			retryable: true,
		});
	// 操作保持 prepared：下一次投递仍可进入 Driver，而不是被推断为失败。
	expect(execute).toHaveBeenCalledTimes(2);
	expect(await readFile(f.path, "utf8")).not.toContain(
		"RUNTIME_FILE_INPUT_REJECTED",
	);
});

it.each([
	["holds a record for the operation", "found"],
	["cannot confirm the operation", "unknown"],
	["cannot be queried", "throws"],
] as const)(
	"does not persist a declared rejection when the Driver %s (#3314)",
	async (_name, lookupState) => {
		const f = await setup(rejectingFileBridge());
		const execute = f.driver.execute.bind(f.driver);
		vi.spyOn(f.driver, "execute").mockImplementation(
			async (command, context) => {
				// Driver 已经产生了该操作的记录（可能已有原生副作用）后才声明拒绝。
				if (lookupState === "found") await execute(command, context);
				rethrowRuntimeFileInputRejectionBeforeNativeSideEffectV1(
					new RuntimeFileInputRejectedError(),
				);
			},
		);
		if (lookupState === "unknown")
			vi.spyOn(f.driver, "lookupOperation")
				.mockResolvedValueOnce({ state: "missing" })
				.mockResolvedValue({ state: "unknown" });
		if (lookupState === "throws")
			vi.spyOn(f.driver, "lookupOperation")
				.mockResolvedValueOnce({ state: "missing" })
				.mockRejectedValue(
					new RuntimeHostError(
						"RUNTIME_DRIVER_RECOVERY_FAILED",
						"Runtime operation recovery failed",
						503,
						false,
						"unavailable",
					),
				);

		await expect(f.host.submitTurnV4(f.transport)).rejects.toMatchObject({
			code: "RUNTIME_DRIVER_INVALID",
			retryable: true,
		});
		expect(await readFile(f.path, "utf8")).not.toContain(
			"RUNTIME_FILE_INPUT_REJECTED",
		);
	},
);

// #3373：Driver 在原生提交点之前声明本次 Turn 未提交时，Host 核实后持久化可重试的结果。
const turnNotSubmittedResult = {
	outcome: "rejected",
	code: "RUNTIME_TURN_NOT_SUBMITTED",
	message: "Runtime turn was not submitted",
	reason: "file_input_unavailable",
	retryable: true,
} as const;

/** 同一 Execution 的重新投递：更高的 fence 与新签发的 Grant。 */
function resubmission(fence: number) {
	return delivery(
		RuntimeSubmitTurnRequestV4Schema.parse({
			...submission(),
			requestId: `request-${fence}`,
			operation: {
				kind: "execution",
				id: "execution-1",
				deliveryFence: fence,
				executionDeliveryFence: fence,
			},
		}),
	);
}

it("persists a Driver-declared unsubmitted Turn and re-executes it only under a higher fence (#3373)", async () => {
	const f = await setup();
	const execute = vi
		.spyOn(f.driver, "execute")
		.mockRejectedValueOnce(
			new RuntimeTurnNotSubmittedError("file_input_unavailable"),
		);
	const lookup = vi.spyOn(f.driver, "lookupOperation");

	const first = await f.host.submitTurnV4(f.transport);
	expect(first.result).toEqual(turnNotSubmittedResult);
	// Host 先只读核实 Driver 没有该操作的记录，才持久化未提交。
	expect(lookup).toHaveBeenCalledTimes(2);
	// 相同 fence 的重放与 Host 重启都返回原结果，不再进入 Driver。
	expect(await f.host.submitTurnV4(f.transport)).toEqual(first);
	const reopened = await f.reopen();
	expect(await reopened.submitTurnV4(f.transport)).toEqual(first);
	expect(execute).toHaveBeenCalledTimes(1);
	expect(await readFile(f.path, "utf8")).toContain(
		"RUNTIME_TURN_NOT_SUBMITTED",
	);

	// 更高 fence 与新 Grant 的同一操作重新执行，并取得真实的受理结果。
	const resubmitted = await reopened.submitTurnV4(resubmission(2));
	expect(resubmitted).toMatchObject({
		hostSessionRef: first.hostSessionRef,
		operationId: first.operationId,
		result: { outcome: "accepted", status: "running" },
	});
	expect(execute).toHaveBeenCalledTimes(2);
	// 旧 fence 的 Grant 不能再作用于已受理的重提，也不会再进入 Driver。
	await expect(reopened.submitTurnV4(f.transport)).rejects.toMatchObject({
		code: "RUNTIME_GRANT_INVALID",
	});
	expect(execute).toHaveBeenCalledTimes(2);
});

it("re-arms a proven unsubmitted Pi Turn using the new checkpoint binding", async () => {
	const prepare = vi.fn(async () => {});
	const f = await setup(undefined, undefined, undefined, undefined, undefined, {
		sequence: 0,
		assertBinding() {},
		prepare,
		async settle() {},
	});
	const execute = vi
		.spyOn(f.driver, "execute")
		.mockRejectedValueOnce(
			new RuntimeTurnNotSubmittedError("file_input_unavailable"),
		);
	const send = (fence: number, operationId: string) =>
		delivery({
			...resubmission(fence).businessRequest,
			workspaceCheckpoint: { operationId, sequence: fence, baseSequence: 0 },
		});
	const first = send(1, "91d8e547-c710-427e-b6cd-9b6ce8c0c191");
	const second = send(2, "91d8e547-c710-427e-b6cd-9b6ce8c0c192");
	await expect(f.host.submitTurnV4(first)).resolves.toMatchObject({
		result: turnNotSubmittedResult,
	});
	await expect(f.host.submitTurnV4(second)).resolves.toMatchObject({
		result: { outcome: "accepted", status: "running" },
	});
	await expect(
		f.host.submitTurnV4(send(3, "91d8e547-c710-427e-b6cd-9b6ce8c0c193")),
	).rejects.toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
	expect(prepare).toHaveBeenCalledTimes(2);
	expect(execute).toHaveBeenCalledTimes(2);
	expect(await f.driver.sideEffectCount()).toBe(1);
});

it("re-arms an unsubmitted Turn only for the same principal and content (#3373)", async () => {
	const f = await setup();
	const execute = vi
		.spyOn(f.driver, "execute")
		.mockRejectedValueOnce(
			new RuntimeTurnNotSubmittedError("file_input_unavailable"),
		);
	const first = await f.host.submitTurnV4(f.transport);
	expect(first.result).toEqual(turnNotSubmittedResult);
	const resubmitted = (overrides: Record<string, unknown>) =>
		delivery(
			RuntimeSubmitTurnRequestV4Schema.parse({
				...submission(),
				requestId: "request-foreign",
				operation: {
					kind: "execution",
					id: "execution-1",
					deliveryFence: 2,
					executionDeliveryFence: 2,
				},
				...overrides,
			}),
		);
	// 另一主体即使持有更高 fence 的有效 Grant，也不能借重提进入该 Session。
	await expect(
		f.host.submitTurnV4(
			resubmitted({
				principal: { kind: "user", id: "bob" },
				keyBinding: {
					purpose: "personal",
					subjectId: "bob",
					ciphertextRef: "key-bob",
					version: 1,
				},
			}),
		),
	).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
	// 同一主体改变请求内容时仍按冲突处理，不重新执行。
	await expect(
		f.host.submitTurnV4(
			resubmitted({ input: { text: "different input", attachments: [] } }),
		),
	).rejects.toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
	expect(execute).toHaveBeenCalledTimes(1);
	// 原结果保持不变：相同 fence 的重放仍返回未提交。
	expect(await f.host.submitTurnV4(f.transport)).toEqual(first);
});

it.each([
	["holds a record for the operation", "found"],
	["cannot confirm the operation", "unknown"],
	["cannot be queried", "throws"],
] as const)(
	"does not persist a declared unsubmitted Turn when the Driver %s (#3373)",
	async (_name, lookupState) => {
		const f = await setup();
		const execute = f.driver.execute.bind(f.driver);
		vi.spyOn(f.driver, "execute").mockImplementation(
			async (command, context) => {
				// Driver 已经产生了该操作的记录（可能已有原生副作用）后才声明未提交。
				if (lookupState === "found") await execute(command, context);
				throw new RuntimeTurnNotSubmittedError("session_preparation_failed");
			},
		);
		if (lookupState === "unknown")
			vi.spyOn(f.driver, "lookupOperation")
				.mockResolvedValueOnce({ state: "missing" })
				.mockResolvedValue({ state: "unknown" });
		if (lookupState === "throws")
			vi.spyOn(f.driver, "lookupOperation")
				.mockResolvedValueOnce({ state: "missing" })
				.mockRejectedValue(
					new RuntimeHostError(
						"RUNTIME_DRIVER_RECOVERY_FAILED",
						"Runtime operation recovery failed",
						503,
						false,
						"unavailable",
					),
				);

		await expect(f.host.submitTurnV4(f.transport)).rejects.toMatchObject({
			code: "RUNTIME_DRIVER_INVALID",
			retryable: true,
		});
		expect(await readFile(f.path, "utf8")).not.toContain(
			"RUNTIME_TURN_NOT_SUBMITTED",
		);
	},
);

it("refuses a Driver record that claims the Turn was not submitted (#3373)", async () => {
	const f = await setup();
	vi.spyOn(f.driver, "execute").mockImplementation(async (command) => ({
		schemaVersion: 2,
		agentId: command.agentId,
		conversationId: command.conversationId,
		sessionGeneration: command.sessionGeneration,
		kind: "submit-turn",
		operationId: command.operationId,
		nativeSessionRef: "native-forged",
		result: turnNotSubmittedResult,
	}));

	// 未提交只能由 Host 在核实 Driver 没有记录后写入，Driver 记录不能携带它。
	await expect(f.host.submitTurnV4(f.transport)).rejects.toMatchObject({
		code: "RUNTIME_DRIVER_INVALID",
	});
	expect(await readFile(f.path, "utf8")).not.toContain(
		"RUNTIME_TURN_NOT_SUBMITTED",
	);
});

it("decides bridge expiry on the injected grant clock instead of the wall clock", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "runtime-host-v4-bridge-clock-"),
	);
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	const store = await FileRuntimeStore.open(join(directory, "host.json"));
	cleanups.push(() => store.close());
	const driver = await FakeRuntimeDriver.open(join(directory, "driver.json"));
	// A deployment clock decades away from the wall clock.
	let clock = 1_000_000;
	const request = submission();
	const accepted = { request, claims: businessClaims(request, clock) };
	const fileBridge = {
		readInput: vi.fn(),
		writeResult: vi.fn(),
		revalidate: vi.fn(),
	} as unknown as RuntimeFileBridgePortV1;
	const host = await RuntimeHost.open({
		store,
		driver,
		grantValidation: { expectedIssuer: "platform-fixture" },
		grantValidationV2: {
			expectedIssuer: "platform-fixture",
			expectedWorkerId: "worker-fixture",
			now: () => clock,
		},
		validateGrantV4: async () => accepted,
		fileBridge: () => fileBridge,
	});
	cleanups.push(() => host.close());

	// The grant is live on the deployment clock even though the wall clock is far
	// beyond its expiry.
	await expect(host.getFileBridge(request)).resolves.toMatchObject({
		readInput: expect.any(Function),
		writeResult: expect.any(Function),
		revalidate: expect.any(Function),
	});
	clock += 60_000;
	await expect(host.getFileBridge(request)).rejects.toThrow(
		"RUNTIME_FILE_BRIDGE_BINDING_INVALID",
	);
});

it("records result metadata only after the bridge confirms the write", async () => {
	const fileBridge = {
		readInput: vi.fn(),
		writeResult: vi.fn().mockResolvedValue({
			schemaVersion: 1,
			fileId: "result-1",
			kind: "result",
			descriptor: {
				name: "answer.txt",
				mediaType: "text/plain",
				sizeBytes: 0,
				sha256: "a".repeat(64),
			},
			status: "available",
			createdAt: "2026-08-28T10:00:00Z",
			expiresAt: "2026-08-28T11:00:00Z",
		}),
	} as unknown as RuntimeFileBridgePortV1;
	const f = await setup(fileBridge);
	const recordResultFile = vi.fn().mockResolvedValue(undefined);
	(
		f.driver as FakeRuntimeDriver & {
			recordResultFile: typeof recordResultFile;
		}
	).recordResultFile = recordResultFile;
	const execute = f.driver.execute.bind(f.driver);
	vi.spyOn(f.driver, "execute").mockImplementation(async (command, context) => {
		if (context?.fileBridge) {
			await context.fileBridge.writeResult(
				{
					name: "answer.txt",
					mediaType: "text/plain",
					sizeBytes: 0,
					sha256: "a".repeat(64),
				},
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.close();
					},
				}),
			);
		}
		return execute(command, context);
	});
	await f.host.submitTurnV4(f.transport);
	expect(fileBridge.writeResult).toHaveBeenCalledTimes(1);
	expect(recordResultFile).toHaveBeenCalledTimes(1);
	expect(recordResultFile).toHaveBeenCalledWith(
		expect.objectContaining({ executionId: "execution-1" }),
		expect.objectContaining({ fileId: "result-1", status: "available" }),
	);
});

it("decides bridge expiry on the injected grant clock instead of the wall clock", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "runtime-host-v4-bridge-clock-"),
	);
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	const store = await FileRuntimeStore.open(join(directory, "host.json"));
	cleanups.push(() => store.close());
	const driver = await FakeRuntimeDriver.open(join(directory, "driver.json"));
	// A deployment clock decades away from the wall clock.
	let clock = 1_000_000;
	const request = submission();
	const accepted = { request, claims: businessClaims(request, clock) };
	const fileBridge = {
		readInput: vi.fn(),
		writeResult: vi.fn(),
		revalidate: vi.fn(),
	} as unknown as RuntimeFileBridgePortV1;
	const host = await RuntimeHost.open({
		store,
		driver,
		grantValidation: { expectedIssuer: "platform-fixture" },
		grantValidationV2: {
			expectedIssuer: "platform-fixture",
			expectedWorkerId: "worker-fixture",
			now: () => clock,
		},
		validateGrantV4: async () => accepted,
		fileBridge: () => fileBridge,
	});
	cleanups.push(() => host.close());

	// The grant is live on the deployment clock even though the wall clock is far
	// beyond its expiry.
	await expect(host.getFileBridge(request)).resolves.toMatchObject({
		readInput: expect.any(Function),
		writeResult: expect.any(Function),
		revalidate: expect.any(Function),
	});
	clock += 60_000;
	await expect(host.getFileBridge(request)).rejects.toThrow(
		"RUNTIME_FILE_BRIDGE_BINDING_INVALID",
	);
});

it.each(["signature", "privateScope", "privateDigest"] as const)(
	"rejects %s before reservation",
	async (change) => {
		const f = await setup();
		const invalid = structuredClone(f.transport);
		if (change === "signature") invalid.businessRequest.grant.token = "a.b.c";
		if (change === "privateScope")
			invalid.privateKeyField.context.executionId = "other-execution";
		if (change === "privateDigest")
			invalid.privateKeyField.context.requestDigest = "0".repeat(64);
		const before = await readFile(f.path);
		await expect(f.host.submitTurnV4(invalid)).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
			httpStatus: 403,
			retryable: false,
			...(change === "signature"
				? {}
				: { diagnostic: "runtime-v4-private-key" }),
		});
		expect(await readFile(f.path)).toEqual(before);
		expect(await f.driver.sideEffectCount()).toBe(0);
		expect(retainedKeys(f.host).size).toBe(0);
	},
);

it("replays the same running Execution and supplements with the original Key without another submit", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const reopened = await f.reopen();
	const native = f.store.nativeSessionRef(accepted.hostSessionRef) as string;
	await expect(
		reopened.authorizeExternalAction(action(native)),
	).rejects.toThrow();
	expect(await reopened.submitTurnV4(f.transport)).toEqual(accepted);
	expect(await f.driver.sideEffectCount()).toBe(1);
	const { selection: _selection, ...base } = submission();
	const supplement = delivery({
		...base,
		requestId: "supplement-1",
		hostSessionRef: accepted.hostSessionRef,
		operation: {
			kind: "message",
			id: "message-1",
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
	});
	const invalid = structuredClone(supplement);
	invalid.privateKeyField.context.executionId = "other-execution";
	const before = await readFile(f.path);
	await expect(reopened.supplementV4(invalid)).rejects.toMatchObject({
		code: "RUNTIME_GRANT_INVALID",
		httpStatus: 403,
		retryable: false,
		diagnostic: "runtime-v4-private-key",
	});
	expect(await readFile(f.path)).toEqual(before);
	expect(await f.driver.sideEffectCount()).toBe(1);
	await expect(reopened.supplementV4(supplement)).resolves.toMatchObject({
		result: { outcome: "accepted" },
	});
	const wrong = delivery({
		...submission(),
		keyBinding: { ...submission().keyBinding, version: 2 },
	});
	await expect(reopened.submitTurnV4(wrong)).rejects.toThrow();
	const key = await reopened.authorizeExternalAction(action(native));
	expect(key?.relayKey).toBe("synthetic-pinned-key-k1");
	expect(key?.revalidate()).toBeUndefined();
	expect(await f.driver.sideEffectCount()).toBe(2);
});

it.each(["expired", "control", "closed"] as const)(
	"synchronous guard rejects %s after authorization",
	async (change) => {
		const f = await setup();
		const accepted = await f.host.submitTurnV4(f.transport);
		const key = await f.host.authorizeExternalAction(
			action(f.store.nativeSessionRef(accepted.hostSessionRef) as string),
		);
		if (change === "expired") f.expire();
		if (change === "closed") await f.host.close();
		if (change === "control") {
			const {
				input: _input,
				selection: _selection,
				executionSource: _source,
				keyBinding: _key,
				grant: _grant,
				...base
			} = submission();
			const control = signV3Fixture(
				{ ...base, schemaVersion: 3, hostSessionRef: accepted.hostSessionRef },
				"session.status",
				{
					now,
					purpose: "control",
					reason: "authorization_revoked",
				},
			);
			const verified = verifyRuntimeV2Fixture(control.grant);
			await f.store.authorizeRequestV3(verified.claims, "query", () => now);
		}
		expect(() => key?.revalidate()).toThrow();
		expect(retainedKeys(f.host).size).toBe(change === "closed" ? 0 : 1);
	},
);

it("releases closed Host Key references without advancing the running receipt", async () => {
	const f = await setup();
	await f.host.submitTurnV4(f.transport);
	const before = await readFile(f.path);
	expect(retainedKeys(f.host).size).toBe(1);
	await f.host.close();
	expect(retainedKeys(f.host).size).toBe(0);
	expect(await readFile(f.path)).toEqual(before);
	expect(
		f.store.readOriginalExecutionKeyScopeV4(submission())?.operation.result,
	).toEqual({ outcome: "accepted", status: "running" });
	expect(await f.driver.sideEffectCount()).toBe(1);
});

it("withholds the terminal event and status until the original checkpoint is confirmed", async () => {
	let confirmed = false;
	const save = vi.fn(async () => {
		if (!confirmed)
			throw new RuntimeHostError(
				"WORKSPACE_CHECKPOINT_PENDING",
				"Workspace checkpoint is unavailable",
				503,
				true,
			);
	});
	const f = await setup(undefined, undefined, undefined, undefined, undefined, {
		sequence: 0,
		assertBinding() {},
		async prepare() {},
		settle: save,
	});
	const transport = delivery({
		...submission(),
		workspaceCheckpoint: {
			baseSequence: 0,
			sequence: 1,
			operationId: "91d8e547-c710-427e-b6cd-9b6ce8c0c191",
		},
	});
	const accepted = await f.host.submitTurnV4(transport);
	await f.driver.setOperationStatus("execution-1", "completed");
	const originalReplay = f.driver.replayEvents.bind(f.driver);
	vi.spyOn(f.driver, "replayEvents").mockImplementation(async (...args) => [
		...(await originalReplay(...args)),
		{
			schemaVersion: 1,
			executionId: "execution-1",
			cursor: "terminal-cursor",
			adapterEventKey: "terminal-event",
			occurredAt: new Date(now).toISOString(),
			type: "completed",
			payload: { status: "completed" },
		},
	]);
	const read = await event(transport.businessRequest, accepted.hostSessionRef);
	const replay = () =>
		f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		);
	expect(
		(await replay()).events.some((event) => event.type === "completed"),
	).toBe(false);
	await expect(f.host.submitTurnV4(transport)).rejects.toMatchObject({
		code: "WORKSPACE_CHECKPOINT_PENDING",
	});
	confirmed = true;
	expect(
		(await replay()).events.some((event) => event.type === "completed"),
	).toBe(true);
	expect((await f.host.submitTurnV4(transport)).result).toEqual({
		outcome: "accepted",
		status: "completed",
	});
	expect(save).toHaveBeenCalledWith("execution-1", 1, expect.any(Function));
	expect(await f.driver.sideEffectCount()).toBe(1);
});

const checkpointRecoveryAuthorities = [
	"known-ref",
	"business",
	"recovery",
	"stop",
	"authorization_revoked",
] as const;

it.each(checkpointRecoveryAuthorities)(
	"queries the original completed result after checkpoint confirmation and a lost reply (%s)",
	expectConfirmedCheckpointRecovery,
);

async function expectConfirmedCheckpointRecovery(
	authority: (typeof checkpointRecoveryAuthorities)[number],
) {
	const source = await mkdtemp(join(tmpdir(), "runtime-host-v4-source-"));
	const restored = await mkdtemp(join(tmpdir(), "runtime-host-v4-restored-"));
	for (const directory of [source, restored])
		cleanups.push(() => rm(directory, { recursive: true, force: true }));
	const sessionId = submission().conversationId;
	const origin = "https://platform.example.test";
	const serviceToken = "synthetic-file-token";
	const write = {
		operationId: "91d8e547-c710-427e-b6cd-9b6ce8c0c191",
		sequence: 5,
		baseSequence: 4,
	};
	const restoreId = "91d8e547-c710-427e-b6cd-9b6ce8c0c192";
	let archive: WorkspaceCheckpointRestoreV1["chain"][number] | undefined;
	let payload: ArrayBuffer | undefined;
	let confirmed = false;
	const root = `${origin}/internal/v1/files/conversations/${sessionId}/checkpoints`;
	const api: typeof fetch = async (url, options) => {
		const request = new Request(url, options);
		const operation = request.headers.get("x-platform-checkpoint-operation");
		expect(request.headers.get("authorization")).toBe(`Bearer ${serviceToken}`);
		if (operation === restoreId && confirmed && archive) {
			if (request.url === `${root}/restore`)
				return Response.json({ sequence: 5, chain: [archive] });
			if (request.url === `${root}/restore/parts/0`)
				return new Response(payload);
		}
		expect(operation).toBe(write.operationId);
		if (request.url === `${root}/round`) {
			const body = WorkspaceCheckpointUploadV1Schema.parse(
				await request.json(),
			);
			expect(body.baseSequence).toBe(4);
			if (body.kind !== "full") throw new Error("Expected a full archive");
			archive = {
				sequence: 5,
				kind: body.kind,
				workspaceBytes: body.workspaceBytes,
				parts: body.parts,
			};
			return Response.json({
				outcome: "upload",
				sequence: 5,
				received: [false],
			});
		}
		if (request.url === `${root}/round/parts/0`) {
			expect(archive?.parts[0]?.sizeBytes).toBe(
				Number(request.headers.get("content-length")),
			);
			payload = await request.arrayBuffer();
			expect(
				createHash("sha256").update(Buffer.from(payload)).digest("hex"),
			).toBe(archive?.parts[0]?.sha256);
			return new Response(null, { status: 204 });
		}
		expect(request.url).toBe(`${root}/round/confirm`);
		if (!payload) return new Response(null, { status: 409 });
		confirmed = true;
		return Response.json({ outcome: "saved", sequence: 5 });
	};
	const writer = new WorkspaceCheckpointWriter({
		workspace: source,
		origin,
		serviceToken,
		sessionId,
		fetch: api,
	});
	await writer.initialize(0);
	const checkpoint = { sequence: 0, assertBinding() {}, async prepare() {} };
	const f = await setup(
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{
			...checkpoint,
			async settle(_executionId, sequence) {
				expect(sequence).toBe(write.sequence);
				await expect(writer.save("round", write)).resolves.toEqual({
					outcome: "saved",
					sequence: 5,
				});
				throw new Error("terminal reply did not reach the Worker");
			},
		},
		source,
	);
	const transport = delivery({
		...submission(),
		workspaceCheckpoint: write,
	});
	const accepted = await f.host.submitTurnV4(transport);
	await f.driver.setOperationStatus("execution-1", "completed");
	await expect(f.host.submitTurnV4(transport)).rejects.toThrow(
		"terminal reply did not reach the Worker",
	);

	if (!archive || !confirmed)
		throw new Error("Expected checkpoint confirmation");
	const chainSha256 = createHash("sha256")
		.update(
			canonicalWorkspaceCheckpointChainV1({ sequence: 5, chain: [archive] }),
		)
		.digest("hex");
	const restoredEvidence = await restoreWorkspaceCheckpointV1({
		workspacePath: restored,
		podUid: "replacement-pod",
		source: {
			origin,
			sessionId,
			token: serviceToken,
			operationId: restoreId,
			sequence: 5,
			chainSha256,
		},
		fetch: api,
	});
	expect(restoredEvidence).toEqual({
		schemaVersion: 1,
		podUid: "replacement-pod",
		sequence: 5,
		chainSha256,
	});

	const store = await FileRuntimeStore.open(
		join(restored, "runtime", "host.json"),
	);
	cleanups.push(() => store.close());
	const driver = await FakeRuntimeDriver.open(
		join(restored, "runtime", "pi-driver", "fixture.json"),
	);
	const execute = vi.spyOn(driver, "execute");
	const host = await f.reopen({
		store,
		driver,
		workspaceCheckpoint: {
			...checkpoint,
			sequence: restoredEvidence.sequence,
			async settle(_executionId, sequence) {
				expect(sequence).toBe(5);
			},
		},
	});
	const {
		keyBinding: _key,
		grant: _grant,
		executionSource: _source,
		input: _input,
		selection: _selection,
		workspaceCheckpoint: _checkpoint,
		...binding
	} = transport.businessRequest;
	const statusBody = {
		...binding,
		schemaVersion: 3 as const,
		requestId: "recover-confirmed-workspace",
		hostSessionRef: authority === "known-ref" ? accepted.hostSessionRef : null,
		requiredCheckpointSequence: 5,
		originalOperationDigest: requestDigest(
			runtimeOperationDigestInputV4(transport.businessRequest),
		),
	};
	const request = signV3Fixture(
		statusBody,
		"session.status",
		authority === "business"
			? { now, claims: { authorizationRecordId: "authorization-1" } }
			: {
					now,
					purpose: "control",
					reason: authority === "known-ref" ? "recovery" : authority,
				},
	);
	await expect(
		host.recoverStatusV3(request, verifyRuntimeV2Fixture(request.grant)),
	).resolves.toMatchObject({
		outcome: "found",
		status: "completed",
		hostSessionRef: accepted.hostSessionRef,
	});
	if (authority === "business") {
		f.expire();
		const later = now + 30_000;
		const originalRead = await event(
			transport.businessRequest,
			accepted.hostSessionRef,
			undefined,
			null,
			later,
		);
		await expect(
			host.readEventsV4(
				RuntimeEventReadRequestV4Schema.parse(originalRead.request),
				originalRead.verification,
			),
		).rejects.toMatchObject({
			code: "RUNTIME_GRANT_INVALID",
			diagnostic: "event-authority-expired",
		});
		const read = await event(
			transport.businessRequest,
			accepted.hostSessionRef,
			undefined,
			null,
			later,
			"checkpoint-recovery",
		);
		const replay = await host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		);
		expect(replay.events).toContainEqual(
			expect.objectContaining({ cursor: "fake-cursor-1" }),
		);
		const last = replay.events.at(-1);
		if (!last) throw new Error("Missing restored event cursor");
		const ack = await event(
			transport.businessRequest,
			accepted.hostSessionRef,
			last.cursor,
			null,
			later,
			"checkpoint-recovery",
		);
		await expect(
			host.acknowledgeEventsV4(
				RuntimeEventAckRequestV4Schema.parse(ack.request),
				ack.verification,
			),
		).resolves.toMatchObject({ confirmedCursor: last.cursor });
	}
	if (authority === "stop" || authority === "authorization_revoked") {
		const business = signV3Fixture(
			{ ...statusBody, requestId: "recover-after-latch" },
			"session.status",
			{ now, claims: { authorizationRecordId: "authorization-1" } },
		);
		await expect(
			host.recoverStatusV3(business, verifyRuntimeV2Fixture(business.grant)),
		).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
	}
	expect(execute).not.toHaveBeenCalled();
	expect(await driver.sideEffectCount()).toBe(1);
}

it("uses original Driver terminal evidence during event-only delivery and never reinstalls its Key", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	await f.driver.setOperationStatus("execution-1", "completed");
	const read = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
	);
	const replay = await f.host.readEventsV4(
		RuntimeEventReadRequestV4Schema.parse(read.request),
		read.verification,
	);
	expect(replay.events.length).toBeGreaterThan(0);
	expect(
		f.store.readOriginalExecutionKeyScopeV4(submission())?.operation.result,
	).toEqual({ outcome: "accepted", status: "completed" });
	expect(retainedKeys(f.host).size).toBe(0);
	expect((await f.host.submitTurnV4(f.transport)).result).toEqual({
		outcome: "accepted",
		status: "completed",
	});
	expect(retainedKeys(f.host).size).toBe(0);
	expect(await f.driver.sideEffectCount()).toBe(1);
});

it.each(["status", "persist"] as const)(
	"retains the Key and occupancy on failed %s terminal confirmation",
	async (failure) => {
		const f = await setup();
		const accepted = await f.host.submitTurnV4(f.transport);
		await f.driver.setOperationStatus("execution-1", "completed");
		if (failure === "status")
			vi.spyOn(f.driver, "getStatus").mockRejectedValue(
				new Error("controlled status failure"),
			);
		else
			vi.spyOn(f.store, "resolveOperation").mockRejectedValue(
				new Error("controlled persist failure"),
			);
		const read = await event(
			f.transport.businessRequest,
			accepted.hostSessionRef,
		);
		await expect(
			f.host.readEventsV4(
				RuntimeEventReadRequestV4Schema.parse(read.request),
				read.verification,
			),
		).rejects.toThrow();
		expect(retainedKeys(f.host).size).toBe(1);
		expect(
			f.store.readOriginalExecutionKeyScopeV4(submission())?.operation.result,
		).toEqual({ outcome: "accepted", status: "running" });
		expect(await f.driver.sideEffectCount()).toBe(1);
	},
);

it("keeps acceptance unknown occupied without redispatching or installing a recovered Key", async () => {
	const f = await setup();
	const execute = f.driver.execute.bind(f.driver);
	vi.spyOn(f.driver, "execute").mockImplementation(async (command) => {
		await execute(command);
		await f.driver.makeOperationUnknown(command.operationId);
		throw new Error("controlled response loss");
	});
	await expect(f.host.submitTurnV4(f.transport)).rejects.toThrow();
	expect(retainedKeys(f.host).size).toBe(1);
	vi.restoreAllMocks();
	const reopened = await f.reopen();
	expect((await reopened.submitTurnV4(f.transport)).result.outcome).toBe(
		"unknown",
	);
	expect(retainedKeys(reopened).size).toBe(0);
	expect(await f.driver.sideEffectCount()).toBe(1);
});

it("persists only delivered cursors and keeps ACK retryable after response loss", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const read = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
	);
	const replay = await f.host.readEventsV4(
		RuntimeEventReadRequestV4Schema.parse(read.request),
		read.verification,
	);
	const cursor = replay.events[0]?.cursor;
	if (!cursor) throw new Error("Controlled Driver event missing");
	const foreign = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		"never-delivered",
	);
	const before = await readFile(f.path);
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(foreign.request),
			foreign.verification,
		),
	).rejects.toMatchObject({
		code: "RUNTIME_GRANT_INVALID",
		diagnostic: "ack-cursor-unknown",
	});
	// A read whose cursor differs from its Grant names the failed check (#1888).
	await expect(
		f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse({
				...read.request,
				afterCursor: cursor,
			}),
			read.verification,
		),
	).rejects.toMatchObject({
		code: "RUNTIME_GRANT_INVALID",
		diagnostic: "v4-event-access:cursor-mismatch",
	});
	expect(await readFile(f.path)).toEqual(before);
	const ack = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		cursor,
	);
	const driverAck = vi
		.fn()
		.mockRejectedValueOnce(new Error("controlled ACK response loss"))
		.mockResolvedValue(undefined);
	Object.assign(f.driver, { acknowledgeEvents: driverAck });
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(ack.request),
			ack.verification,
		),
	).rejects.toThrow();
	const persisted = await readFile(f.path);
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(ack.request),
			ack.verification,
		),
	).resolves.toMatchObject({ confirmedCursor: cursor });
	expect(await readFile(f.path)).toEqual(persisted);
	expect(driverAck).toHaveBeenCalledTimes(2);
});

it("preserves Skill fact delivery after Host restart and refuses a legacy ACK", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const operation = f.transport.businessRequest;
	const skillReceipt = {
		schemaVersion: 3 as const,
		type: "skill.evidence" as const,
		adapterEventKey: "skill:attempt:bytes_verified",
		executionId: operation.executionId,
		cursor: "skill-cursor-1",
		occurredAt: new Date(now).toISOString(),
		payload: {
			fact: "bytes_verified" as const,
			provider: "pi" as const,
			sourceCommit: "a".repeat(40),
			version: "1.0.0",
			capabilityId: "fixed-skill",
			directoryRevision: "fixed-directory",
			operationRef: "operation-a",
			attemptRef: "attempt",
			packageDigest: "b".repeat(64),
			manifestDigest: "c".repeat(64),
			parametersDigest: "d".repeat(64),
		},
	};
	Object.assign(f.driver, { replayEvents: async () => [skillReceipt] });
	const readLegacy = await event(operation, accepted.hostSessionRef);
	await expect(
		f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(readLegacy.request),
			readLegacy.verification,
		),
	).rejects.toMatchObject({
		diagnostic: "skill-evidence-v4-negotiation-required",
	});
	await expect(
		f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse({
				...readLegacy.request,
				skillEvidenceVersion: 1,
			}),
			readLegacy.verification,
		),
	).rejects.toMatchObject({
		diagnostic: "v4-event-access:request-digest-mismatch",
	});
	const read = await event(
		operation,
		accepted.hostSessionRef,
		undefined,
		null,
		now,
		undefined,
		1,
	);
	await expect(
		f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		),
	).resolves.toMatchObject({ events: [skillReceipt] });
	const restarted = await f.reopen();
	const legacyAck = await event(
		operation,
		accepted.hostSessionRef,
		skillReceipt.cursor,
	);
	const previous = await readFile(f.path);
	await expect(
		restarted.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(legacyAck.request),
			legacyAck.verification,
		),
	).rejects.toMatchObject({ diagnostic: "skill-evidence-consumer-required" });
	expect(await readFile(f.path)).toEqual(previous);
	const ack = await event(
		operation,
		accepted.hostSessionRef,
		skillReceipt.cursor,
		null,
		now,
		undefined,
		1,
	);
	for (let attempt = 0; attempt < 2; attempt++)
		await expect(
			restarted.acknowledgeEventsV4(
				RuntimeEventAckRequestV4Schema.parse(ack.request),
				ack.verification,
			),
		).resolves.toMatchObject({ confirmedCursor: skillReceipt.cursor });
	expect(await f.driver.sideEffectCount()).toBe(1);
});

function pageEvents(first: number, count: number) {
	return Array.from({ length: count }, (_, index) => ({
		schemaVersion: 1 as const,
		adapterEventKey: `page-event-${first + index}`,
		executionId: "execution-1",
		cursor: `page-cursor-${first + index}`,
		occurredAt: new Date(now).toISOString(),
		type: "text" as const,
		payload: { delta: `page-delta-${first + index}` },
	}));
}

function hostWrites(path: string) {
	const persist = vi.spyOn(
		DurableJsonFile.prototype as unknown as {
			persist(serialized: string): Promise<void>;
		},
		"persist",
	);
	return () =>
		persist.mock.contexts.filter(
			(context) => (context as { path: string }).path === path,
		).length;
}

it("records a replay page with one Host write and a re-read with none (#1637)", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	vi.spyOn(f.driver, "replayEvents").mockResolvedValue(pageEvents(1, 8));
	Object.assign(f.driver, { acknowledgeEvents: vi.fn(async () => undefined) });
	const writes = hostWrites(f.path);
	for (const expected of [1, 1]) {
		const read = await event(
			f.transport.businessRequest,
			accepted.hostSessionRef,
		);
		const replay = await f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		);
		expect(replay.events).toHaveLength(8);
		expect(writes()).toBe(expected);
	}
	// Every cursor of the page was recorded, so its last one is acknowledgeable,
	// and the ACK itself is one write.
	const ack = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		"page-cursor-8",
	);
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(ack.request),
			ack.verification,
		),
	).resolves.toMatchObject({ confirmedCursor: "page-cursor-8" });
	expect(writes()).toBe(2);
});

it("returns up to 64 waiting events per replay page, all recorded in one write (#1637)", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	vi.spyOn(f.driver, "replayEvents").mockResolvedValue(pageEvents(1, 100));
	Object.assign(f.driver, { acknowledgeEvents: vi.fn(async () => undefined) });
	const writes = hostWrites(f.path);
	const read = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
	);
	const replay = await f.host.readEventsV4(
		RuntimeEventReadRequestV4Schema.parse(read.request),
		read.verification,
	);
	expect(replay.events.map((item) => item.cursor)).toEqual(
		pageEvents(1, 64).map((item) => item.cursor),
	);
	expect(writes()).toBe(1);
	const ack = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		"page-cursor-64",
	);
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(ack.request),
			ack.verification,
		),
	).resolves.toMatchObject({ confirmedCursor: "page-cursor-64" });
	const beyond = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		"page-cursor-65",
	);
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(beyond.request),
			beyond.verification,
		),
	).rejects.toThrow();
});

it("grows a replay page past eight events only within the Worker's byte bound (#1637)", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const sized = (bytes: number) =>
		pageEvents(1, 20).map((item) => ({
			...item,
			payload: { delta: "x".repeat(bytes) },
		}));
	const replayed = vi.spyOn(f.driver, "replayEvents");
	Object.assign(f.driver, { acknowledgeEvents: vi.fn(async () => undefined) });
	const pageLength = async (bytes: number) => {
		replayed.mockResolvedValueOnce(sized(bytes));
		const read = await event(
			f.transport.businessRequest,
			accepted.hostSessionRef,
		);
		const replay = await f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		);
		const body = Buffer.byteLength(
			replay.events.map((item) => JSON.stringify(item)).join(","),
		);
		return { length: replay.events.length, body };
	};
	// Fourteen 70 KiB events fit the 1 MiB bound; a fifteenth would not.
	const grown = await pageLength(70 * 1024);
	expect(grown.length).toBe(14);
	expect(grown.body).toBeLessThanOrEqual(maximumRuntimeEventReplayPageBytesV4);
	// Eight events larger than the bound still form a page, as before #1637.
	expect((await pageLength(160 * 1024)).length).toBe(8);
});

it("pages reasoning events within the same event and byte bounds (#2980)", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const reasoning = (count: number, bytes: number) =>
		pageEvents(1, count).map((item) => ({
			...item,
			schemaVersion: 2 as const,
			type: "reasoning" as const,
			payload: { kind: "raw" as const, delta: "x".repeat(bytes) },
		}));
	// #2980：Host 通过接口读取 Driver，接口的事件类型包含 V2。
	const replayed = vi.spyOn(f.driver as RuntimeDriver, "replayEvents");
	Object.assign(f.driver, { acknowledgeEvents: vi.fn(async () => undefined) });
	const page = async (events: ReturnType<typeof reasoning>) => {
		replayed.mockResolvedValueOnce(events);
		const read = await event(
			f.transport.businessRequest,
			accepted.hostSessionRef,
		);
		const replay = await f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		);
		return replay.events;
	};
	// 17 条 60 KiB 的思考增量在 1 MiB 上限内，第 18 条会超出。
	const large = await page(reasoning(20, 60 * 1024));
	expect(large).toHaveLength(17);
	expect(large.every((item) => item.type === "reasoning")).toBe(true);
	expect(
		Buffer.byteLength(large.map((item) => JSON.stringify(item)).join(",")),
	).toBeLessThanOrEqual(maximumRuntimeEventReplayPageBytesV4);
	// 小的思考增量仍然每页最多 64 条。
	expect(await page(reasoning(100, 8))).toHaveLength(64);
});

it("drains a long reply in full pages with the Worker's batched ACKs (#1637)", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const all = pageEvents(1, 700);
	vi.spyOn(f.driver, "replayEvents").mockImplementation(
		async (_ref, _execution, after) =>
			after === undefined
				? all
				: all.slice(all.findIndex((item) => item.cursor === after) + 1),
	);
	Object.assign(f.driver, { acknowledgeEvents: vi.fn(async () => undefined) });
	let last: string | null = null;
	let persisted = 0;
	while (persisted < all.length) {
		const read = await event(
			f.transport.businessRequest,
			accepted.hostSessionRef,
			undefined,
			last,
		);
		const replay = await f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(read.request),
			read.verification,
		);
		expect(replay.events.length).toBeGreaterThan(0);
		for (const item of replay.events) {
			persisted++;
			last = item.cursor;
			// The Worker confirms every 32 persisted events (platform-core).
			if (persisted % 32 === 0 || persisted === all.length) {
				const ack = await event(
					f.transport.businessRequest,
					accepted.hostSessionRef,
					item.cursor,
				);
				await f.host.acknowledgeEventsV4(
					RuntimeEventAckRequestV4Schema.parse(ack.request),
					ack.verification,
				);
			}
		}
	}
	expect(persisted).toBe(all.length);
});

it("refuses a whole page past the delivered-cursor bound without recording any of it", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	let page = 0;
	vi.spyOn(f.driver, "replayEvents").mockImplementation(async () =>
		pageEvents(page++ * 8 + 1, 8),
	);
	Object.assign(f.driver, { acknowledgeEvents: vi.fn(async () => undefined) });
	const read = async () => {
		const value = await event(
			f.transport.businessRequest,
			accepted.hostSessionRef,
		);
		return f.host.readEventsV4(
			RuntimeEventReadRequestV4Schema.parse(value.request),
			value.verification,
		);
	};
	// 256 delivered but unacknowledged cursors fill the Host bound exactly.
	for (let index = 0; index < 32; index++) await read();
	const before = await readFile(f.path);
	await expect(read()).rejects.toThrow();
	expect(await readFile(f.path)).toEqual(before);
	const refused = await event(
		f.transport.businessRequest,
		accepted.hostSessionRef,
		"page-cursor-257",
	);
	await expect(
		f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(refused.request),
			refused.verification,
		),
	).rejects.toThrow();
});

it.each([
	["stop", false, false],
	["authorization_revoked", false, false],
	["stop", true, false],
	["authorization_revoked", true, false],
	["stop", true, true],
	["authorization_revoked", true, true],
] as const)(
	"latches %s with original record missing=%s and reference unreceived=%s",
	async (reason, missing, unreceived) => {
		const f = await setup(
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				sequence: 0,
				assertBinding() {},
				hasLocalRound: (_, sequence) => sequence === 1,
				async prepare() {},
				async settle() {},
			},
		);
		const transport = delivery({
			...submission(),
			workspaceCheckpoint: {
				operationId: "91d8e547-c710-427e-b6cd-9b6ce8c0c191",
				sequence: 1,
				baseSequence: 0,
			},
		});
		const accepted = missing ? undefined : await f.host.submitTurnV4(transport);
		const hostSessionRef = accepted?.hostSessionRef ?? "prior-pod-host-session";
		const nativeRef = missing
			? undefined
			: f.store.nativeSessionRef(hostSessionRef);
		const key =
			nativeRef && (await f.host.authorizeExternalAction(action(nativeRef)));
		const {
			input: _input,
			selection: _selection,
			executionSource: _source,
			keyBinding: _key,
			grant: _grant,
			...base
		} = submission();
		const body = {
			...base,
			schemaVersion: 3 as const,
			requestId: "legacy-status",
			hostSessionRef: unreceived ? null : hostSessionRef,
			...(unreceived ? { requiredCheckpointSequence: 1 } : {}),
			originalOperationDigest: requestDigest(
				runtimeOperationDigestInputV4(transport.businessRequest),
			),
		};
		// Freeze the old RuntimeStatusRequestV3 signing input. No current request
		// schema or signing helper determines the digest accepted by the Host.
		const signedBody = JSON.stringify(body, (_field, value: unknown) =>
			value && typeof value === "object" && !Array.isArray(value)
				? Object.fromEntries(
						Object.entries(value).sort(([a], [b]) =>
							a < b ? -1 : a > b ? 1 : 0,
						),
					)
				: value,
		);
		const legacyDigest = createHash("sha256").update(signedBody).digest("hex");
		const status = signV3Fixture(body, "session.status", {
			now,
			purpose: "control",
			reason,
			claims: { requestDigest: legacyDigest },
		});
		if (!unreceived)
			expect(status).not.toHaveProperty("requiredCheckpointSequence");
		const latch = f.host.recoverStatusV3(
			status,
			verifyRuntimeV2Fixture(status.grant),
		);
		if (missing) {
			if (unreceived) {
				await expect(latch).resolves.toMatchObject({
					outcome: "evidence_missing",
					hostSessionRef: null,
					restoredCheckpointSequence: 0,
				});
			} else {
				await expect(latch).rejects.toMatchObject({
					code: "RUNTIME_ACCEPTANCE_UNKNOWN",
					httpStatus: 503,
				});
			}
			const restoredStore = await FileRuntimeStore.open(f.path);
			cleanups.push(() => restoredStore.close());
			const reopened = await f.reopen({ store: restoredStore });
			await expect(reopened.submitTurnV4(transport)).rejects.toMatchObject({
				code: "RUNTIME_GRANT_INVALID",
			});
			expect(await f.driver.sideEffectCount()).toBe(0);
		} else {
			await expect(latch).resolves.toMatchObject({
				outcome: "found",
				status: "running",
			});
			expect(() => key && key.revalidate()).toThrow();
			expect(await f.driver.sideEffectCount()).toBe(1);
		}
	},
);

it("waits for the original Pi checkpoint before exposing terminal stop evidence", async () => {
	let confirmed = false;
	const settle = vi.fn(async () => {
		if (!confirmed)
			throw new RuntimeHostError(
				"WORKSPACE_CHECKPOINT_PENDING",
				"Workspace checkpoint is unavailable",
				503,
				true,
			);
	});
	const f = await setup(undefined, undefined, undefined, undefined, undefined, {
		sequence: 0,
		assertBinding() {},
		async prepare() {},
		settle,
	});
	const transport = delivery({
		...submission(),
		workspaceCheckpoint: {
			operationId: "91d8e547-c710-427e-b6cd-9b6ce8c0c191",
			sequence: 1,
			baseSequence: 0,
		},
	});
	const accepted = await f.host.submitTurnV4(transport);
	const effects = vi.spyOn(f.driver, "execute");
	const {
		input: _input,
		selection: _selection,
		executionSource: _source,
		keyBinding: _key,
		grant: _grant,
		...base
	} = submission();
	const stop = signV3Fixture(
		{
			...base,
			schemaVersion: 3,
			requestId: "stop-1",
			hostSessionRef: accepted.hostSessionRef,
			operation: {
				kind: "stop",
				id: "stop-1",
				deliveryFence: 1,
				executionDeliveryFence: 1,
			},
		},
		"turn.stop",
		{ now, purpose: "control", reason: "stop" },
	);
	const request = () => f.host.stopV3(stop, verifyRuntimeV2Fixture(stop.grant));
	await expect(request()).rejects.toMatchObject({
		code: "WORKSPACE_CHECKPOINT_PENDING",
	});
	confirmed = true;
	await expect(request()).resolves.toMatchObject({
		result: { outcome: "accepted", status: "cancelled" },
	});
	expect(settle).toHaveBeenCalledWith("execution-1", 1, expect.any(Function));
	expect(effects).toHaveBeenCalledTimes(1);
});

it("keeps the pinned Key when stop is accepted but original request drain is still running", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const nativeRef = f.store.nativeSessionRef(accepted.hostSessionRef) as string;
	const key = await f.host.authorizeExternalAction(action(nativeRef));
	const execute = f.driver.execute.bind(f.driver);
	vi.spyOn(f.driver, "execute").mockImplementation(async (command) => {
		const receipt = await execute(command);
		if (command.kind !== "stop") return receipt;
		// Accepted cancellation is distinct from a terminal original request/drain.
		await f.driver.setOperationStatus("execution-1", "running");
		return {
			...receipt,
			result: { outcome: "accepted" as const, status: "running" as const },
		};
	});
	const {
		input: _input,
		selection: _selection,
		executionSource: _source,
		keyBinding: _binding,
		grant: _grant,
		...base
	} = submission();
	const stop = signV3Fixture(
		{
			...base,
			schemaVersion: 3,
			requestId: "stop-1",
			hostSessionRef: accepted.hostSessionRef,
			operation: {
				kind: "stop",
				id: "stop-1",
				deliveryFence: 1,
				executionDeliveryFence: 1,
			},
		},
		"turn.stop",
		{ now, purpose: "control", reason: "stop" },
	);
	await expect(
		f.host.stopV3(stop, verifyRuntimeV2Fixture(stop.grant)),
	).resolves.toMatchObject({
		result: { outcome: "accepted", status: "running" },
	});
	expect(retainedKeys(f.host).size).toBe(1);
	expect(() => key?.revalidate()).toThrow();
	expect(
		f.store.readOriginalExecutionKeyScopeV4(submission())?.operation.result,
	).toEqual({ outcome: "accepted", status: "running" });
});

it("restores a Key only for the durable accepted/running journal entry", async () => {
	let acceptedRecovery:
		| {
				request: RuntimeRestoreExecutionKeyRequestV4;
				claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV4;
		  }
		| undefined;
	const f = await setup(undefined, undefined, async () => {
		if (!acceptedRecovery) throw new Error("recovery fixture not ready");
		return acceptedRecovery;
	});
	const accepted = await f.host.submitTurnV4(f.transport);
	const original = f.store.readOriginalExecutionKeyScopeV4(
		f.transport.businessRequest,
	);
	if (!original?.scope) throw new Error("missing accepted scope");
	const recoveryRequest = RuntimeRestoreExecutionKeyRequestV4Schema.parse({
		schemaVersion: 4,
		mode: "existing-accepted-only",
		acceptedHostSessionRef: accepted.hostSessionRef,
		acceptedOperationDigest: original.operation.requestDigest,
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "a.b.c",
		},
		originalRequest: f.transport.businessRequest,
	});
	const requestDigest =
		await runtimeRestoreExecutionKeyRequestDigestV4(recoveryRequest);
	const claims = RuntimeRestoreExecutionKeyGrantClaimsV4Schema.parse({
		schemaVersion: 4,
		issuer: "platform-fixture",
		audience: "runtime_host",
		workerId: "worker-fixture",
		issuedAt: now,
		expiresAt: now + 30_000,
		grantId: "recovery-grant-1",
		principal: f.transport.businessRequest.principal,
		executionSource: f.transport.businessRequest.executionSource,
		channelId: f.transport.businessRequest.channelId,
		agentId: f.transport.businessRequest.agentId,
		conversationId: f.transport.businessRequest.conversationId,
		executionId: f.transport.businessRequest.executionId,
		turnId: f.transport.businessRequest.turnId,
		sessionGeneration: f.transport.businessRequest.sessionGeneration,
		traceId: f.transport.businessRequest.traceId,
		hostSessionRef: f.transport.businessRequest.hostSessionRef,
		operation: f.transport.businessRequest.operation,
		relayKeyBinding: f.transport.businessRequest.keyBinding,
		requestDigest,
		purpose: "business",
		authorizationRecordId: "authorization-1",
		allowedCommands: ["execution.key.restore"],
		attachments: [],
		mode: recoveryRequest.mode,
		acceptedHostSessionRef: recoveryRequest.acceptedHostSessionRef,
		acceptedOperationDigest: recoveryRequest.acceptedOperationDigest,
	});
	acceptedRecovery = { request: recoveryRequest, claims };
	const before = await readFile(f.path, "utf8");
	const result = await f.host.restoreExecutionKeyV4({
		recoveryRequest,
		privateKeyField: {
			schemaVersion: 1,
			context: {
				requestId: f.transport.businessRequest.requestId,
				grantId: claims.grantId,
				requestDigest: claims.requestDigest,
				traceId: f.transport.businessRequest.traceId,
				principal: f.transport.businessRequest.principal,
				executionSource: f.transport.businessRequest.executionSource,
				channelId: f.transport.businessRequest.channelId,
				agentId: f.transport.businessRequest.agentId,
				conversationId: f.transport.businessRequest.conversationId,
				executionId: f.transport.businessRequest.executionId,
				turnId: f.transport.businessRequest.turnId,
				sessionGeneration: f.transport.businessRequest.sessionGeneration,
				hostSessionRef: f.transport.businessRequest.hostSessionRef,
				operation: f.transport.businessRequest.operation,
				keyBinding: f.transport.businessRequest.keyBinding,
			},
			keyDelivery: { relayKey: "synthetic-pinned-key-k1" },
		},
	});
	expect(result).toEqual({
		schemaVersion: 4,
		hostSessionRef: accepted.hostSessionRef,
		operationId: f.transport.businessRequest.executionId,
		result: "restored",
	});
	expect(await f.driver.sideEffectCount()).toBe(1);
	expect(await readFile(f.path, "utf8")).toBe(before);
	expect(retainedKeys(f.host).get("execution-1")).toMatchObject({
		relayKey: "synthetic-pinned-key-k1",
	});
});

it.each(["completed", "failed", "unknown"] as const)(
	"restores and reads the original V4 Skill without rediscovery or reinvocation (%s)",
	async (observedStatus) => {
		const validateRecovery = createRuntimeExecutionKeyRecoveryValidatorV4(
			publicKeys,
			{
				expectedIssuer: "platform-fixture",
				expectedWorkerId: "worker-fixture",
				now: () => now,
			},
		);
		const f = await setup(undefined, undefined, validateRecovery);
		const submitted = await f.host.submitTurnV4(f.transport);
		await f.driver.setOperationStatus("execution-1", "completed");
		const metadata = vi.fn(async () => ({
			selector: "skills" as const,
			revision: "b".repeat(64),
			capabilities: [
				{
					id: "a".repeat(64),
					kind: "skill" as const,
					name: "test-skill",
					description: "Controlled Skill",
					source: { name: "controlled", version: "1" },
					parameters: [],
					effect: "model_turn" as const,
					availability: "discovered" as const,
				},
			],
		}));
		const createSkill = vi.fn(
			(command: import("./driver.js").RuntimeNativeSkillCommandV1) => ({
				schemaVersion: 1 as const,
				kind: "submit-turn" as const,
				operationId: command.operationId,
				agentId: command.agentId,
				conversationId: command.conversationId,
				executionId: command.executionId,
				turnId: command.turnId,
				sessionGeneration: command.sessionGeneration,
				nativeSessionRef: command.nativeSessionRef,
				input: { text: command.parameters, attachments: [] },
				nativeSkill: {
					capabilityId: command.capabilityId,
					directoryRevision: command.directoryRevision,
					name: command.capabilityName,
					version: command.capabilitySourceVersion,
					packageDigest: command.packageDigest,
					manifestDigest: command.manifestDigest,
				},
			}),
		);
		Object.assign(f.driver, {
			readNativeMetadataV1: metadata,
			resolveNativeSkillBinding: () => ({
				packageDigest: "c".repeat(64),
				manifestDigest: "d".repeat(64),
			}),
			createNativeSkillCommand: createSkill,
		});
		const { input: _input, selection: _selection, ...context } = submission();
		const request = RuntimeNativeCapabilityRequestV4Schema.parse({
			...context,
			requestId: "native-skill-request",
			hostSessionRef: submitted.hostSessionRef,
			executionId: "execution-skill",
			turnId: "turn-skill",
			operation: {
				kind: "execution",
				id: "execution-skill",
				deliveryFence: 2,
				executionDeliveryFence: 2,
			},
			capabilityId: "a".repeat(64),
			capabilityKind: "skill",
			directoryRevision: "b".repeat(64),
			parameters: "skill parameters",
			parametersDigest: createHash("sha256")
				.update("skill parameters")
				.digest("hex"),
			capabilitySourceVersion: "1",
		});
		const accepted = await f.host.nativeCapabilityV4(delivery(request));
		expect(accepted.result).toEqual({ outcome: "accepted", status: "running" });
		const original = f.store.readOriginalExecutionKeyScopeV4(request);
		if (!original?.scope) throw new Error("missing original Skill binding");
		const reopened = await f.reopen();
		expect(retainedKeys(reopened).size).toBe(0);
		const metadataReads = metadata.mock.calls.length;
		const makeRecovery = async (originalRequest = request) => {
			const unsigned = RuntimeRestoreExecutionKeyRequestV4Schema.parse({
				schemaVersion: 4,
				mode: "existing-accepted-only",
				acceptedHostSessionRef: accepted.hostSessionRef,
				acceptedOperationDigest: original.operation.requestDigest,
				grant: request.grant,
				originalRequest,
			});
			const claims = RuntimeRestoreExecutionKeyGrantClaimsV4Schema.parse({
				...businessClaims(originalRequest),
				grantId: "native-skill-key-recovery",
				allowedCommands: ["execution.key.restore"],
				mode: unsigned.mode,
				acceptedHostSessionRef: unsigned.acceptedHostSessionRef,
				acceptedOperationDigest: unsigned.acceptedOperationDigest,
				requestDigest:
					await runtimeRestoreExecutionKeyRequestDigestV4(unsigned),
			});
			const field = delivery(originalRequest).privateKeyField;
			return {
				recoveryRequest: {
					...unsigned,
					grant: { ...unsigned.grant, token: token(claims) },
				},
				privateKeyField: {
					...field,
					context: {
						...field.context,
						grantId: claims.grantId,
						requestDigest: claims.requestDigest,
					},
				},
			};
		};
		const before = await readFile(f.path, "utf8");
		for (const changes of [
			{ capabilityId: "e".repeat(64) },
			{ directoryRevision: "f".repeat(64) },
			{ capabilitySourceVersion: "other-version" },
			{
				parameters: "changed",
				parametersDigest: createHash("sha256").update("changed").digest("hex"),
			},
			{ keyBinding: { ...request.keyBinding, version: 2 } },
			{ agentId: "other-agent" },
			{
				principal: { kind: "user" as const, id: "bob" },
				keyBinding: { ...request.keyBinding, subjectId: "bob" },
			},
		]) {
			await expect(
				reopened.restoreExecutionKeyV4(
					await makeRecovery({ ...request, ...changes }),
				),
			).rejects.toThrow();
			expect(retainedKeys(reopened).size).toBe(0);
			expect(await readFile(f.path, "utf8")).toBe(before);
		}
		await expect(
			reopened.restoreExecutionKeyV4(await makeRecovery()),
		).resolves.toMatchObject({
			result: "restored",
			operationId: "execution-skill",
		});
		expect(retainedKeys(reopened).get("execution-skill")).toMatchObject({
			relayKey: "synthetic-pinned-key-k1",
		});
		expect(await readFile(f.path, "utf8")).toBe(before);
		expect(await f.driver.sideEffectCount()).toBe(2);
		expect(createSkill).toHaveBeenCalledTimes(1);
		expect(metadata).toHaveBeenCalledTimes(metadataReads);
		metadata.mockRejectedValue(
			new Error("original native Skill directory is unloaded"),
		);
		await expect(
			reopened.nativeCapabilityV4(delivery(request)),
		).resolves.toMatchObject({
			operationId: request.executionId,
			result: { outcome: "accepted", status: "running" },
		});
		// An observed non-running result prevents reinstalling the accepted Key.
		await f.driver.setOperationStatus("execution-skill", observedStatus);
		const terminalHost = await f.reopen();
		await expect(
			terminalHost.restoreExecutionKeyV4(await makeRecovery()),
		).rejects.toThrow();
		expect(retainedKeys(terminalHost).size).toBe(0);
		await expect(
			terminalHost.nativeCapabilityV4(delivery(request)),
		).resolves.toMatchObject({
			operationId: request.executionId,
			result: { outcome: "accepted", status: observedStatus },
		});
		for (const changes of [
			{
				parameters: "other",
				parametersDigest: createHash("sha256").update("other").digest("hex"),
			},
			{ keyBinding: { ...request.keyBinding, version: 2 } },
			{ agentId: "other-agent" },
			{
				principal: { kind: "user" as const, id: "bob" },
				keyBinding: { ...request.keyBinding, subjectId: "bob" },
			},
			{
				operation: {
					...request.operation,
					deliveryFence: 1,
					executionDeliveryFence: 1,
				},
			},
		]) {
			await expect(
				terminalHost.nativeCapabilityV4(delivery({ ...request, ...changes })),
			).rejects.toThrow();
		}
		const revoked = delivery(request);
		revoked.businessRequest.grant.token = token({
			...businessClaims(request),
			authorizationRecordId: "replaced-authorization",
		});
		await expect(
			terminalHost.nativeCapabilityV4(revoked),
		).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
		f.expire();
		await expect(
			terminalHost.nativeCapabilityV4(delivery(request)),
		).rejects.toThrow();
		expect(retainedKeys(terminalHost).size).toBe(0);
		expect(metadata).toHaveBeenCalledTimes(metadataReads);
		expect(createSkill).toHaveBeenCalledTimes(1);
		expect(await f.driver.sideEffectCount()).toBe(2);
	},
);

it("rejects missing or terminal recovery without creating durable state", async () => {
	let acceptedRecovery:
		| {
				request: RuntimeRestoreExecutionKeyRequestV4;
				claims: import("@agent-infra/contracts/runtime").RuntimeRestoreExecutionKeyGrantClaimsV4;
		  }
		| undefined;
	const f = await setup(undefined, undefined, async () => {
		if (!acceptedRecovery) throw new Error("recovery fixture not ready");
		return acceptedRecovery;
	});
	const recoveryRequest = RuntimeRestoreExecutionKeyRequestV4Schema.parse({
		schemaVersion: 4,
		mode: "existing-accepted-only",
		acceptedHostSessionRef: "missing-host-session",
		acceptedOperationDigest: "A".repeat(43),
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "a.b.c",
		},
		originalRequest: f.transport.businessRequest,
	});
	const requestDigest =
		await runtimeRestoreExecutionKeyRequestDigestV4(recoveryRequest);
	acceptedRecovery = {
		request: recoveryRequest,
		claims: RuntimeRestoreExecutionKeyGrantClaimsV4Schema.parse({
			schemaVersion: 4,
			issuer: "platform-fixture",
			audience: "runtime_host",
			workerId: "worker-fixture",
			issuedAt: now,
			expiresAt: now + 30_000,
			grantId: "recovery-grant-2",
			principal: f.transport.businessRequest.principal,
			executionSource: f.transport.businessRequest.executionSource,
			channelId: f.transport.businessRequest.channelId,
			agentId: f.transport.businessRequest.agentId,
			conversationId: f.transport.businessRequest.conversationId,
			executionId: f.transport.businessRequest.executionId,
			turnId: f.transport.businessRequest.turnId,
			sessionGeneration: f.transport.businessRequest.sessionGeneration,
			traceId: f.transport.businessRequest.traceId,
			hostSessionRef: f.transport.businessRequest.hostSessionRef,
			operation: f.transport.businessRequest.operation,
			relayKeyBinding: f.transport.businessRequest.keyBinding,
			requestDigest,
			purpose: "business",
			authorizationRecordId: "authorization-1",
			allowedCommands: ["execution.key.restore"],
			attachments: [],
			mode: recoveryRequest.mode,
			acceptedHostSessionRef: recoveryRequest.acceptedHostSessionRef,
			acceptedOperationDigest: recoveryRequest.acceptedOperationDigest,
		}),
	};
	const before = await readFile(f.path, "utf8");
	await expect(
		f.host.restoreExecutionKeyV4({
			recoveryRequest,
			privateKeyField: {
				schemaVersion: 1,
				context: {
					requestId: f.transport.businessRequest.requestId,
					grantId: acceptedRecovery.claims.grantId,
					requestDigest,
					traceId: f.transport.businessRequest.traceId,
					principal: f.transport.businessRequest.principal,
					executionSource: f.transport.businessRequest.executionSource,
					channelId: f.transport.businessRequest.channelId,
					agentId: f.transport.businessRequest.agentId,
					conversationId: f.transport.businessRequest.conversationId,
					executionId: f.transport.businessRequest.executionId,
					turnId: f.transport.businessRequest.turnId,
					sessionGeneration: f.transport.businessRequest.sessionGeneration,
					hostSessionRef: f.transport.businessRequest.hostSessionRef,
					operation: f.transport.businessRequest.operation,
					keyBinding: f.transport.businessRequest.keyBinding,
				},
				keyDelivery: { relayKey: "synthetic-pinned-key-k1" },
			},
		}),
	).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
	expect(await readFile(f.path, "utf8")).toBe(before);
	expect(retainedKeys(f.host).size).toBe(0);
});

function v5Request(
	hostSessionRef = "host-v5",
): RuntimeNativeCapabilityRequestV5 {
	return {
		schemaVersion: 5,
		requestId: "request-v5",
		traceId: "trace-v5",
		principal: { kind: "user", id: "alice" },
		executionSource: "web",
		channelId: "web",
		agentId: "agent-1",
		conversationId: "conversation-v5",
		executionId: "execution-v5",
		turnId: "turn-v5",
		sessionGeneration: 1,
		hostSessionRef,
		operation: {
			kind: "execution",
			id: "execution-v5",
			deliveryFence: 1,
			executionDeliveryFence: 1,
		},
		keyBinding: {
			purpose: "personal",
			subjectId: "alice",
			ciphertextRef: "key-1",
			version: 1,
		},
		capabilityKind: "skill",
		capabilityId: "a".repeat(64),
		directoryRevision: "b".repeat(64),
		parameters: "{}",
		parametersDigest: createHash("sha256").update("{}").digest("hex"),
		capabilitySourceVersion: "1.0.0",
		attachments: [
			{
				attachmentId: "file-v5",
				sha256: createHash("sha256").update("hello").digest("hex"),
				byteLength: 5,
				mediaType: "text/plain",
			},
		],
		grant: {
			schemaVersion: 4,
			format: "runtime-execution-jws",
			token: "a.b.c",
		},
	};
}

async function v5Accepted(
	request: RuntimeNativeCapabilityRequestV5,
	attachments = request.attachments,
) {
	const claims = RuntimeBusinessGrantClaimsV4Schema.parse({
		schemaVersion: 4,
		issuer: "platform-fixture",
		audience: "runtime_host",
		workerId: "worker-fixture",
		issuedAt: now,
		expiresAt: now + 30_000,
		grantId: "grant-v5",
		principal: request.principal,
		executionSource: request.executionSource,
		relayKeyBinding: request.keyBinding,
		agentId: request.agentId,
		channelId: request.channelId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		traceId: request.traceId,
		hostSessionRef: request.hostSessionRef,
		operation: request.operation,
		allowedCommands: ["native-capability.invoke"],
		purpose: "business",
		authorizationRecordId: "authorization-1",
		attachments: attachments.map((entry) => ({
			attachmentId: entry.attachmentId,
			operations: ["read"] as const,
		})),
		requestDigest: await runtimeRequestDigestV5(request),
	});
	return { request, claims };
}

it("requires a V5 validator and a text-input-aware Driver before any file bridge", async () => {
	const request = v5Request();
	const transport = RuntimeNativeCapabilityTransportV5Schema.parse({
		businessRequest: request,
		privateKeyField: {
			schemaVersion: 1,
			context: {
				requestId: request.requestId,
				grantId: "grant-v5",
				requestDigest: (await v5Accepted(request)).claims.requestDigest,
				traceId: request.traceId,
				principal: request.principal,
				executionSource: request.executionSource,
				channelId: request.channelId,
				agentId: request.agentId,
				conversationId: request.conversationId,
				executionId: request.executionId,
				turnId: request.turnId,
				sessionGeneration: request.sessionGeneration,
				hostSessionRef: request.hostSessionRef,
				operation: request.operation,
				keyBinding: request.keyBinding,
			},
			keyDelivery: { relayKey: "synthetic-v5-key" },
		},
	});
	const withoutValidator = await setup();
	await expect(
		withoutValidator.host.nativeCapabilityV5(transport),
	).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });

	const accepted = await v5Accepted(request);
	const withoutTextInputDriver = await setup(
		undefined,
		undefined,
		undefined,
		async () => accepted,
	);
	await expect(
		withoutTextInputDriver.host.nativeCapabilityV5(transport),
	).rejects.toMatchObject({ code: "RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED" });
});

it("rejects a V5 Grant whose ordered attachments do not match the request", async () => {
	const request = v5Request();
	const accepted = await v5Accepted(request);
	const host = await setup(undefined, undefined, undefined, async () => ({
		request,
		claims: { ...accepted.claims, attachments: [] },
	}));
	await expect(
		host.host.nativeCapabilityV5(
			RuntimeNativeCapabilityTransportV5Schema.parse({
				businessRequest: request,
				privateKeyField: {
					schemaVersion: 1,
					context: {
						requestId: request.requestId,
						grantId: accepted.claims.grantId,
						requestDigest: accepted.claims.requestDigest,
						traceId: request.traceId,
						principal: request.principal,
						executionSource: request.executionSource,
						channelId: request.channelId,
						agentId: request.agentId,
						conversationId: request.conversationId,
						executionId: request.executionId,
						turnId: request.turnId,
						sessionGeneration: request.sessionGeneration,
						hostSessionRef: request.hostSessionRef,
						operation: request.operation,
						keyBinding: request.keyBinding,
					},
					keyDelivery: { relayKey: "synthetic-v5-key" },
				},
			}),
		),
	).rejects.toThrow();
});

it("keeps V5 restore fail-closed without a recovery validator", async () => {
	const host = await setup();
	await expect(
		host.host.restoreExecutionKeyV5({
			recoveryRequest: {
				schemaVersion: 5,
				mode: "existing-accepted-only",
				acceptedHostSessionRef: "host-v5",
				acceptedOperationDigest: "A".repeat(43),
				acceptedAttachmentIds: ["file-v5"],
				grant: {
					schemaVersion: 5,
					format: "runtime-execution-jws",
					token: "a.b.c",
				},
				originalRequest: v5Request(),
			},
			privateKeyField: {
				schemaVersion: 1,
				context: {
					requestId: "request-v5",
					grantId: "grant-v5",
					requestDigest: "a".repeat(64),
					traceId: "trace-v5",
					principal: { kind: "user", id: "alice" },
					executionSource: "web",
					channelId: "web",
					agentId: "agent-1",
					conversationId: "conversation-v5",
					executionId: "execution-v5",
					turnId: "turn-v5",
					sessionGeneration: 1,
					hostSessionRef: "host-v5",
					operation: {
						kind: "execution",
						id: "execution-v5",
						deliveryFence: 1,
						executionDeliveryFence: 1,
					},
					keyBinding: {
						purpose: "personal",
						subjectId: "alice",
						ciphertextRef: "key-1",
						version: 1,
					},
				},
				keyDelivery: { relayKey: "synthetic-v5-key" },
			},
		}),
	).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
});

it("dispatches a V5 Skill with the ordered ids on the same FileBridge port the Driver reads", async () => {
	let accepted: Awaited<ReturnType<typeof v5Accepted>> | undefined;
	const deploymentBridge: RuntimeFileBridgePortV1 = {
		async readInput(fileId) {
			return {
				fileId,
				descriptor: {
					name: "input.txt",
					mediaType: "text/plain",
					sizeBytes: 5,
					sha256: createHash("sha256").update("hello").digest("hex"),
				},
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("hello"));
						controller.close();
					},
				}),
			};
		},
		async writeResult() {
			throw new Error("unused V5 result write");
		},
		revalidate() {},
	};
	const f = await setup(deploymentBridge, undefined, undefined, async () => {
		if (!accepted) throw new Error("V5 fixture is not ready");
		return accepted;
	});
	const submitted = await f.host.submitTurnV4(f.transport);
	await f.driver.setOperationStatus("execution-1", "completed");
	const request = {
		...v5Request(submitted.hostSessionRef),
		conversationId: "conversation-1",
	};
	accepted = await v5Accepted(request);
	const metadata = vi.fn(async () => ({
		selector: "skills" as const,
		revision: request.directoryRevision,
		capabilities: [
			{
				id: request.capabilityId,
				kind: "skill" as const,
				name: "v5-skill",
				description: "Controlled V5 Skill",
				source: {
					name: "controlled",
					version: request.capabilitySourceVersion,
				},
				parameters: [],
				effect: "model_turn" as const,
				availability: "discovered" as const,
			},
		],
	}));
	const originalExecute = f.driver.execute.bind(f.driver);
	let observedCommand: unknown;
	let observedInput: unknown;
	Object.assign(f.driver, {
		readNativeMetadataV1: metadata,
		resolveNativeSkillBinding: () => ({
			packageDigest: "c".repeat(64),
			manifestDigest: "d".repeat(64),
		}),
		createNativeSkillCommand: (
			command: import("./driver.js").RuntimeNativeSkillCommandV1,
		) => ({
			schemaVersion: 1 as const,
			kind: "submit-turn" as const,
			operationId: command.operationId,
			agentId: command.agentId,
			conversationId: command.conversationId,
			executionId: command.executionId,
			turnId: command.turnId,
			sessionGeneration: command.sessionGeneration,
			nativeSessionRef: command.nativeSessionRef,
			input: { text: command.parameters, attachments: [] },
			nativeSkill: {
				capabilityId: command.capabilityId,
				directoryRevision: command.directoryRevision,
				name: command.capabilityName,
				version: command.capabilitySourceVersion,
				packageDigest: command.packageDigest,
				manifestDigest: command.manifestDigest,
			},
		}),
		execute: async (
			command: import("./driver.js").RuntimeDriverCommand,
			context?: import("./driver.js").RuntimeDriverExecutionContextV1,
		) => {
			if (command.kind === "submit-turn" && "nativeSkill" in command) {
				observedCommand = command;
				const bridge = context?.fileBridge as
					| (RuntimeFileBridgePortV1 & {
							readNativeTextInput?: (
								attachmentId: string,
								signal?: AbortSignal,
							) => Promise<unknown>;
					  })
					| undefined;
				if (typeof bridge?.readNativeTextInput === "function")
					observedInput = await bridge.readNativeTextInput("file-v5");
			}
			return originalExecute(command, context);
		},
	});
	const transport = RuntimeNativeCapabilityTransportV5Schema.parse({
		businessRequest: request,
		privateKeyField: {
			schemaVersion: 1,
			context: {
				requestId: request.requestId,
				grantId: accepted.claims.grantId,
				requestDigest: accepted.claims.requestDigest,
				traceId: request.traceId,
				principal: request.principal,
				executionSource: request.executionSource,
				channelId: request.channelId,
				agentId: request.agentId,
				conversationId: request.conversationId,
				executionId: request.executionId,
				turnId: request.turnId,
				sessionGeneration: request.sessionGeneration,
				hostSessionRef: request.hostSessionRef,
				operation: request.operation,
				keyBinding: request.keyBinding,
			},
			keyDelivery: { relayKey: "synthetic-v5-key" },
		},
	});
	await expect(f.host.nativeCapabilityV5(transport)).resolves.toMatchObject({
		schemaVersion: 5,
		operationId: "execution-v5",
		result: { outcome: "accepted", status: "running" },
	});
	expect(observedCommand).toMatchObject({
		kind: "submit-turn",
		nativeSkill: { name: "v5-skill" },
		input: { attachments: ["file-v5"] },
	});
	expect(observedInput).toEqual({
		bytes: new TextEncoder().encode("hello"),
		sha256: createHash("sha256").update("hello").digest("hex"),
		byteLength: 5,
		mediaType: "text/plain",
	});
	expect(retainedKeys(f.host).get("execution-v5")).toMatchObject({
		relayKey: "synthetic-v5-key",
	});
	const previousMetadataReads = metadata.mock.calls.length;
	await f.driver.setOperationStatus("execution-v5", "completed");
	metadata.mockRejectedValue(new Error("original daemon is no longer loaded"));
	await expect(f.host.nativeCapabilityV5(transport)).resolves.toMatchObject({
		schemaVersion: 5,
		operationId: "execution-v5",
		result: { outcome: "accepted", status: "completed" },
	});
	const parameters = '{"format":"bullets"}';
	const changed = {
		...request,
		parameters,
		parametersDigest: createHash("sha256").update(parameters).digest("hex"),
	};
	accepted = await v5Accepted(changed);
	await expect(
		f.host.nativeCapabilityV5({
			businessRequest: changed,
			privateKeyField: {
				...transport.privateKeyField,
				context: {
					...transport.privateKeyField.context,
					requestDigest: accepted.claims.requestDigest,
				},
			},
		}),
	).rejects.toMatchObject({ code: "RUNTIME_OPERATION_CONFLICT" });
	expect(metadata).toHaveBeenCalledTimes(previousMetadataReads);
});

it.each(["current", "expired", "revoked-before-send"] as const)(
	"authorizes real Claude auxiliary requests through the signed V4 Host: %s",
	async (mode) => {
		const { createServer } = await import("node:http");
		const { ClaudeRuntimeDriver } = await import("./claude-runtime-driver.js");
		const { completeClaudeToolUses, completeClaudeResponse } = await import(
			"./claude-native.test-support.js"
		);
		const directory = await mkdtemp(join(tmpdir(), "claude-host-aux-"));
		let modelCalls = 0;
		let clock = now;
		let host: RuntimeHost | undefined;
		let driver:
			| Awaited<ReturnType<typeof ClaudeRuntimeDriver.open>>
			| undefined;
		const authorizations: RuntimeExternalActionAuthorization[] = [];
		const server = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			const value = JSON.parse(body);
			modelCalls++;
			expect(request.headers.authorization).toBe(
				"Bearer synthetic-pinned-key-k1",
			);
			if (modelCalls === 1)
				completeClaudeToolUses(response, "msg_host_main", value.model, "", [
					{
						id: "host-search",
						name: "WebSearch",
						input: { query: "synthetic host search" },
					},
				]);
			else
				completeClaudeResponse(
					response,
					`msg_host_${modelCalls}`,
					value.model,
					"synthetic host search result",
				);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		if (!address || typeof address === "string") throw Error();
		const store = await FileRuntimeStore.open(join(directory, "host.json"));
		try {
			driver = await ClaudeRuntimeDriver.open({
				path: join(directory, "driver"),
				configVersion: "config-host",
				defaultModelOptionId: "model-option-primary",
				defaultReasoningLevel: "high",
				modelOptions: [
					{
						modelOptionId: "model-option-primary",
						model: "claude-opus-5",
						reasoningLevels: ["high"],
						endpoint: `http://127.0.0.1:${address.port}`,
						authentication: "bearer",
					},
				],
				authorizeModelAction: async (action) => {
					if (!host) throw Error();
					authorizations.push(action);
					if (authorizations.length === 2) {
						await expect(
							host.authorizeExternalAction({
								...action,
								operationRef: "forged-operation",
							}),
						).rejects.toThrow();
						if (mode === "expired") clock = now + 30_001;
					}
					const result = await host.authorizeExternalAction(action);
					if (authorizations.length === 2 && mode === "revoked-before-send")
						clock = now + 30_001;
					return result;
				},
			});
			host = await RuntimeHost.open({
				store,
				driver,
				grantValidation: { expectedIssuer: "platform-fixture" },
				grantValidationV2: {
					expectedIssuer: "platform-fixture",
					expectedWorkerId: "worker-fixture",
					now: () => clock,
				},
				allowLegacyBusiness: false,
				validateGrantV4: createRuntimeExecutionGrantValidatorV4(publicKeys, {
					expectedIssuer: "platform-fixture",
					expectedWorkerId: "worker-fixture",
					now: () => clock,
				}),
			});
			const accepted = await host.submitTurnV4(delivery(submission()));
			const native = store.nativeSessionRef(accepted.hostSessionRef);
			if (!native) throw Error();
			await vi.waitFor(
				async () =>
					expect(await driver?.getStatus(native, "execution-1")).toBe(
						mode === "current" ? "completed" : "failed",
					),
				{ timeout: 10000 },
			);
			expect(modelCalls).toBe(mode === "current" ? 3 : 1);
			expect(authorizations).toHaveLength(mode === "current" ? 3 : 2);
			expect(
				new Set(authorizations.map((action) => action.operationRef)).size,
			).toBe(mode === "current" ? 3 : 2);
			await expect(
				host.authorizeExternalAction(authorizations[1]!),
			).rejects.toThrow();
		} finally {
			await host?.close();
			await driver?.close();
			await store.close();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(directory, { recursive: true, force: true });
		}
	},
	30000,
);

it.each([
	["expired", "renew"],
	["expired", "stop"],
	["recovery", "renew"],
	["recovery", "stop"],
] as const)(
	"cold first model request after %s followed by %s",
	async (initial, decision) => {
		const f = await setup();
		const accepted = await f.host.submitTurnV4(f.transport);
		const native = f.store.nativeSessionRef(accepted.hostSessionRef);
		if (!native) throw new Error("missing admitted native session");
		f.expire();
		const { input, selection, executionSource, keyBinding, grant, ...scope } =
			submission();
		const base = {
			...scope,
			schemaVersion: 3 as const,
			hostSessionRef: accepted.hostSessionRef,
		};
		if (initial === "recovery") {
			const session = f.store.getSessionForQuery(
				accepted.hostSessionRef,
				base,
				base.operation.executionDeliveryFence,
			);
			const request = signV3Fixture(
				{
					...base,
					originalOperationDigest:
						session.operations[base.executionId]!.requestDigest,
				},
				"session.status",
				{
					now: now + 30_000,
					purpose: "control",
					reason: "recovery",
					claims: { controlRecordId: "cold-status-recovery" },
				},
			);
			await expect(
				f.host.recoverStatusV3(request, verifyRuntimeV2Fixture(request.grant)),
			).resolves.toMatchObject({ outcome: "found", status: "running" });
		}
		const { completeClaudeResponse } = await import(
			"./claude-native.test-support.js"
		);
		const reachedCredential = Promise.withResolvers<void>();
		let upstreamCalls = 0;
		const upstream = createServer((req, res) => {
			upstreamCalls++;
			req.resume();
			completeClaudeResponse(res, "msg_first", "test", "READY");
		});
		await new Promise<void>((resolve) =>
			upstream.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(
			() => new Promise<void>((resolve) => upstream.close(() => resolve())),
		);
		const address = upstream.address();
		if (!address || typeof address === "string")
			throw new Error("missing upstream port");
		const phases: string[] = [];
		const proxy = await openRuntimeMessagesTransport({
			endpoint: "http://127.0.0.1:" + address.port,
			model: "test",
			effort: "high",
			authentication: "api-key",
			client: "opencode",
			textOnly: true,
			admit: async () => {},
			openRequest: paseoModelRequest(
				{
					runtimeSessionRef: native,
					executionId: base.executionId,
					modelFact: () => ({
						configVersion: "test",
						modelId: "test",
						modelOptionId: "test",
						reasoningLevel: "high",
					}),
					recordOperationFact: async (fact) => {
						phases.push(fact.phase);
					},
				} as Parameters<typeof paseoModelRequest>[0],
				async (action) => {
					const authorization = f.host.authorizeInitialModelAction(action);
					reachedCredential.resolve();
					return authorization;
				},
				() => {},
				async () => {},
			),
		});
		cleanups.push(() => proxy.close());
		const response = fetch(proxy.modelAccess.endpoint + "/v1/messages", {
			method: "POST",
			headers: { "x-api-key": proxy.modelAccess.credential },
			body: JSON.stringify({
				model: "test",
				output_config: { effort: "high" },
				thinking: { type: "adaptive" },
				stream: true,
				messages: [{ role: "user", content: "READY" }],
			}),
		});
		await reachedCredential.promise;
		expect(upstreamCalls).toBe(0);
		const renewal = signV3Fixture(base, "execution.renew", {
			now: now + 30_000,
			claims: { authorizationRecordId: "authorization-1" },
		});
		if (decision === "stop") {
			const stop = signV3Fixture(
				{
					...base,
					requestId: "stop-1",
					operation: {
						...base.operation,
						kind: "stop" as const,
						id: "stop-1",
						deliveryFence: base.operation.deliveryFence + 1,
					},
				},
				"turn.stop",
				{ now: now + 30_000, purpose: "control", reason: "stop" },
			);
			await f.host.stopV3(stop, verifyRuntimeV2Fixture(stop.grant));
			await expect(
				f.host.renewAuthorizationV3(
					renewal,
					verifyRuntimeV2Fixture(renewal.grant),
				),
			).rejects.toThrow();
		} else {
			await f.host.renewAuthorizationV3(
				renewal,
				verifyRuntimeV2Fixture(renewal.grant),
			);
		}
		const text = await (await response).text();
		expect(text.includes('"text":"READY"')).toBe(decision === "renew");
		expect(upstreamCalls).toBe(decision === "stop" ? 0 : 1);
		expect(phases).toEqual(
			decision === "stop"
				? ["intent", "failed"]
				: ["intent", "started", "completed"],
		);
	},
);

it("releases a Connection result only after its original V4 event ACK commits", async () => {
	const f = await setup();
	const accepted = await f.host.submitTurnV4(f.transport);
	const { businessRequest } = f.transport;

	const cursor = "tool-result-cursor";
	vi.spyOn(f.driver as RuntimeDriver, "replayEvents").mockResolvedValueOnce([
		{
			schemaVersion: 2,
			type: "operation",
			adapterEventKey: "tool-result-event",
			executionId: businessRequest.executionId,
			occurredAt: new Date(now).toISOString(),
			cursor,
			payload: {
				kind: "tool",
				toolId: "read_summary",
				operationRef: "tool-operation",
				attemptRef: "tool-attempt",
				phase: "completed",
			},
		},
	]);
	const read = await event(businessRequest, accepted.hostSessionRef);
	const replay = await f.host.readEventsV4(
		RuntimeEventReadRequestV4Schema.parse(read.request),
		read.verification,
	);
	expect(replay.events[0]).toMatchObject({ cursor, type: "operation" });
	const nativeSessionRef = f.store.nativeSessionRef(accepted.hostSessionRef);
	if (!nativeSessionRef) throw new Error("Original binding missing");
	const original = {
		agentId: businessRequest.agentId,
		conversationId: businessRequest.conversationId,
		sessionGeneration: businessRequest.sessionGeneration,
		executionId: businessRequest.executionId,
		nativeSessionRef,
	};
	const controller = new AbortController();
	try {
		await expect(
			f.host.awaitPaseoConnectionEventAck(
				{ ...original, conversationId: "different-conversation" },
				cursor,
				controller.signal,
			),
		).rejects.toThrow();
		const recorded = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		const realAck = f.store.acknowledgeCursor.bind(f.store);
		vi.spyOn(f.store, "acknowledgeCursor").mockImplementationOnce(
			async (...args) => {
				recorded.resolve();
				await commit.promise;
				await realAck(...args);
			},
		);
		let released = false;
		const waits = f.host
			.awaitPaseoConnectionEventAck(original, cursor, controller.signal)
			.then(() => {
				released = true;
			});
		void waits.catch(() => {});
		const ack = await event(businessRequest, accepted.hostSessionRef, cursor);
		const acknowledged = f.host.acknowledgeEventsV4(
			RuntimeEventAckRequestV4Schema.parse(ack.request),
			ack.verification,
		);
		await recorded.promise;
		expect(released).toBe(false);
		commit.resolve();
		await acknowledged;
		await waits;
		expect(released).toBe(true);
		await expect(
			f.host.awaitPaseoConnectionEventAck(original, cursor, controller.signal),
		).resolves.toBeUndefined();
	} finally {
		controller.abort();
	}
});

// #6074: the dedicated p3 preflight Host releases the original Key only with
// the constrained sender bound to that model operation/attempt.
it.each(["bound", "refused"] as const)(
	"p3 preflight model authorization: %s",
	async (mode) => {
		const f = await setup();
		const egress = {
			operationRef: "model-operation-1",
			attemptRef: "attempt-1",
		};
		const egressFor = vi.fn(
			(
				input: RuntimeExternalActionAuthorization,
				assertCurrent: () => void,
			) => {
				if (mode === "refused")
					throw new Error("P3_PREFLIGHT_HANDOFF_REJECTED");
				assertCurrent();
				expect(input).toMatchObject({ kind: "model", attemptRef: "attempt-1" });
				return egress;
			},
		);
		const host = await f.reopen({
			p3PreflightV1: { egressFor } as never,
		});
		const accepted = await host.submitTurnV4(f.transport);
		const native = f.store.nativeSessionRef(accepted.hostSessionRef);
		if (!native) throw new Error("Missing original native Session");
		if (mode === "refused") {
			await expect(
				host.authorizeExternalAction(action(native)),
			).rejects.toMatchObject({ code: "RUNTIME_GRANT_INVALID" });
			return;
		}
		const authorized = await host.authorizeExternalAction(action(native));
		expect(authorized?.relayKey).toBe("synthetic-pinned-key-k1");
		expect(authorized?.modelEgress).toBe(egress);
		expect(egressFor).toHaveBeenCalledOnce();
		// Tool actions never receive a sender or a Key.
		expect(
			await host.authorizeExternalAction({ ...action(native), kind: "tool" }),
		).toEqual({ revalidate: expect.any(Function) });
	},
);
