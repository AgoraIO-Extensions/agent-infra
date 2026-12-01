import { createHash } from "node:crypto";
import type {
	ConversationDispatchClaimV1,
	ConversationEventCommandV1,
} from "@agent-infra/platform-core";
import { PersonalRuntimeForbidden } from "@agent-infra/platform-store";
import { describe, expect, it, vi } from "vitest";
import { ExternalServiceHttpError } from "./external-service-client.js";
import { createPersonalRuntimeDispatch } from "./personal-runtime-dispatch.js";

const binding = {
	ownerId: "owner-test",
	serviceId: "device-test",
	serviceRevision: 3,
	bindingRevision: 1,
	deviceRef: "device",
	runtimeRef: "runtime",
};
const claim: ConversationDispatchClaimV1 = {
	schemaVersion: 1,
	requestId: "request",
	traceId: "trace",
	agentId: "agent",
	turnId: "turn",
	messageId: "message",
	stopRequestId: null,
	authorizationRevision: "auth",
	modelConfigurationRevision: null,
	modelOptionId: null,
	reasoningLevel: null,
	hostSessionRef: null,
	runtimeCursor: null,
	principal: { kind: "user", id: binding.ownerId },
	actorId: binding.ownerId,
	operation: "conversation.turn.submit.v1",
	itemId: "outbox",
	leaseOwner: "worker",
	conversationId: "conversation",
	executionId: "execution",
	channelId: "web",
	sessionGeneration: 1,
	deliveryFence: 1,
	executionDeliveryFence: 1,
	input: { text: "fixture", attachments: [] },
	executionStatus: "submitted",
	stopPending: false,
};
const signal = new AbortController().signal;
const context = {
	schemaVersion: 1 as const,
	instanceId: binding.serviceId,
	subjectId: binding.ownerId,
	deviceRef: binding.deviceRef,
	runtimeRef: binding.runtimeRef,
	conversationId: claim.conversationId,
	executionId: claim.executionId,
};
type Workspace = { status: "verified"; cwd: string } | { status: "unverified" };
function fixture(
	options: {
		loseReceipt?: boolean;
		pending?: boolean;
		submitStatus?: number;
		targetVisible?: boolean;
		replyExecution?: string;
		answer?: string;
		lookupStatus?: number;
		previous?: boolean;
		unsentExecution?: string;
		workspace?: Workspace;
		resultWorkspace?: Workspace;
	} = {},
) {
	let sessionRef: string | null = null;
	let workspaceCwd: string | null = null;
	let reserved = false;
	const store = {
		personalExecutionReceipt: vi.fn(async () =>
			sessionRef
				? ("accepted" as const)
				: reserved && options.previous
					? ("continuation" as const)
					: ("unconfirmed" as const),
		),
		personalExecutionBinding: vi.fn(async () => binding),
		reservePersonalRuntimeSubmit: vi.fn(async () => {
			const firstSubmit = !reserved;
			reserved = true;
			return {
				...(options.previous
					? {
							previous: {
								executionId: "previous",
								sessionRef: "provider-session",
								workspaceCwd: "/original",
							},
						}
					: {}),
				firstSubmit,
				sessionRef,
				workspaceCwd,
			};
		}),
		recordPersonalRuntimeSession: vi.fn(
			async (
				_claim: ConversationDispatchClaimV1,
				receipt: { sessionRef: string; workspaceCwd: string | null },
			) => {
				sessionRef = receipt.sessionRef;
				workspaceCwd = receipt.workspaceCwd;
				return new Map<string, string>();
			},
		),
	};
	const get = vi.fn(async (path: string, _body?: unknown): Promise<unknown> => {
		if (path === "/.well-known/agent-infra-adapter")
			return {
				schemaVersion: 1,
				instanceId: binding.serviceId,
				capabilities: ["discovery", "execution"],
			};
		if (path === "/v1/resources/query")
			return {
				schemaVersion: 1,
				instanceId: binding.serviceId,
				subjectId: binding.ownerId,
				devices:
					options.targetVisible === false
						? []
						: [
								{
									ref: "device",
									displayName: "Device",
									status: "online",
									runtimes: [
										{
											ref: "runtime",
											displayName: "Runtime",
											status: "available",
											capabilities: options.previous
												? ["execute", "resume"]
												: ["execute"],
										},
									],
								},
							],
			};
		if (path === "/v1/executions") {
			if (options.submitStatus)
				throw new ExternalServiceHttpError(options.submitStatus);
			if (options.loseReceipt) throw new Error("response lost after delivery");
			return {
				...context,
				sessionRef: "provider-session",
				workspace: options.workspace ?? { status: "unverified" },
			};
		}
		if (path === "/v1/executions/result" && options.unsentExecution)
			return {
				...context,
				executionId: options.unsentExecution,
				previousExecutionId: "previous",
				status: "continuation_not_sent",
			};
		if (path === "/v1/executions/result" && options.lookupStatus)
			throw new ExternalServiceHttpError(options.lookupStatus);
		if (path === "/v1/executions/result")
			return {
				...context,
				sessionRef: "provider-session",
				workspace: options.resultWorkspace ??
					options.workspace ?? { status: "unverified" },
				executionId: options.replyExecution ?? context.executionId,
				...(options.pending
					? { schemaVersion: 2, status: "result_pending_unknown" }
					: { status: "completed", text: options.answer ?? "fixture answer" }),
			};
		throw Error("unexpected path");
	});
	const persist = vi.fn(async (_command: ConversationEventCommandV1) => ({
		outcome: "accepted" as const,
	}));
	const authorize = vi.fn(
		async (): Promise<"allowed" | "denied" | "unavailable"> => "allowed",
	);
	const run = createPersonalRuntimeDispatch(
		store,
		authorize,
		async (_binding, _signal, action) => action(get),
		{ persist },
	);
	return { run, store, get, persist, authorize };
}

describe("personal Runtime dispatch", () => {
	it("recovers the acceptance receipt when submit was lost and the original reply is still unknown", async () => {
		const f = fixture({ loseReceipt: true, pending: true });
		expect(await f.run(claim, signal)).toBe("unknown");
		expect(await f.run({ ...claim, executionStatus: "unknown" }, signal)).toBe(
			"result_unknown",
		);
		expect(f.store.recordPersonalRuntimeSession).toHaveBeenCalledWith(
			expect.anything(),
			{ sessionRef: "provider-session", workspaceCwd: null },
		);
		expect(f.persist.mock.calls.map(([command]) => command.event.type)).toEqual(
			["execution.detail"],
		);
		expect(
			f.get.mock.calls.filter(([path]) => path === "/v1/executions"),
		).toHaveLength(1);
	});
	it("recovers the original operation by execution ID after losing its submit receipt", async () => {
		const f = fixture({ loseReceipt: true });
		expect(await f.run(claim, signal)).toBe("unknown");
		expect(await f.run({ ...claim, executionStatus: "unknown" }, signal)).toBe(
			"completed",
		);
		expect(
			f.get.mock.calls.filter(([p]) => p === "/v1/executions"),
		).toHaveLength(1);
		expect(f.get).toHaveBeenCalledWith("/v1/executions/result", context);
		const sessionDigest = createHash("sha256")
			.update("provider-session")
			.digest("hex");
		expect(
			f.persist.mock.calls.map(([command]) => [
				command.adapterEventKey,
				command.runtimeCursor,
			]),
		).toEqual(
			[
				"external-workspace-unverified",
				"external-answer",
				"external-terminal",
			].map((key) => Array(2).fill(`${key}:${sessionDigest}`)),
		);
		expect(f.persist.mock.calls).toContainEqual([
			expect.objectContaining({
				conversationId: claim.conversationId,
				executionId: claim.executionId,
				event: { type: "text.delta", text: "fixture answer" },
			}),
		]);
	});

	it.each(["web", "wecom_bot:authorized", "api:user"])(
		"persists the original owner's reply and verified workspace from %s",
		async (channelId) => {
			const f = fixture({
				workspace: { status: "verified", cwd: "/workspace/fixture" },
			});
			expect(await f.run({ ...claim, channelId }, signal)).toBe("running");
			expect(
				await f.run(
					{ ...claim, channelId, executionStatus: "processing" },
					signal,
				),
			).toBe("completed");
			expect(f.get).toHaveBeenCalledWith("/v1/executions/result", {
				...context,
				sessionRef: "provider-session",
			});
			expect(
				f.persist.mock.calls.map(([command]) => command.event),
			).toContainEqual({
				type: "execution.detail",
				category: "status",
				summary: "实际工作区 /workspace/fixture",
			});
		},
	);
	it("retains the original verified workspace if a later receipt has no workspace evidence", async () => {
		const f = fixture({
			workspace: { status: "verified", cwd: "/fixture/original" },
			resultWorkspace: { status: "unverified" },
		});
		expect(await f.run(claim, signal)).toBe("running");
		expect(
			await f.run({ ...claim, executionStatus: "processing" }, signal),
		).toBe("completed");
		expect(f.store.recordPersonalRuntimeSession.mock.lastCall?.[1]).toEqual({
			sessionRef: "provider-session",
			workspaceCwd: "/fixture/original",
		});
	});
	it("keeps a conflicting verified workspace unknown and withholds its result", async () => {
		const f = fixture({
			workspace: { status: "verified", cwd: "/fixture/original" },
			resultWorkspace: { status: "verified", cwd: "/fixture/other" },
		});
		expect(await f.run(claim, signal)).toBe("running");
		expect(
			await f.run({ ...claim, executionStatus: "processing" }, signal),
		).toBe("result_unknown");
		expect(f.store.recordPersonalRuntimeSession).toHaveBeenCalledTimes(1);
		expect(f.persist.mock.calls.map(([command]) => command.event.type)).toEqual(
			["execution.detail"],
		);
	});
	it("requires current ownership at both ends before submission or result access", async () => {
		for (const attempt of [
			{
				...claim,
				principal: { kind: "application" as const, id: binding.ownerId },
			},
			{ ...claim, actorId: "other" },
			{ ...claim, channelId: "api:application" },
		]) {
			const f = fixture();
			expect(await f.run(attempt, signal)).toBe("denied");
			expect(f.get).not.toHaveBeenCalled();
		}
		const f = fixture({ targetVisible: false });
		expect(await f.run(claim, signal)).toBe("denied");
		expect(f.store.reservePersonalRuntimeSubmit).not.toHaveBeenCalled();
		expect(f.persist).not.toHaveBeenCalled();
	});
	it.each([401, 403])(
		"rejects an explicit HTTP %s on the first submission",
		async (submitStatus) => {
			const f = fixture({ submitStatus });
			expect(await f.run(claim, signal)).toBe("denied");
			expect(f.persist).not.toHaveBeenCalled();
		},
	);
	it.each([401, 403])(
		"reconciles a continuation after HTTP %s and resubmits only with its unsent proof",
		async (submitStatus) => {
			const options = {
				previous: true,
				submitStatus,
				lookupStatus: 404,
				unsentExecution: "",
				workspace: { status: "verified" as const, cwd: "/original" },
			};
			const f = fixture(options);
			const lookup = { ...claim, executionStatus: "unknown" as const };
			expect(await f.run(claim, signal)).toBe("continuation_unknown");
			expect(await f.run(lookup, signal)).toBe("continuation_unknown");
			expect(
				f.get.mock.calls.filter(([p]) => p === "/v1/executions"),
			).toHaveLength(1);
			options.unsentExecution = claim.executionId;
			options.submitStatus = 0;
			expect(await f.run(lookup, signal)).toBe("running");
			const submissions = f.get.mock.calls.filter(
				([p]) => p === "/v1/executions",
			);
			expect(submissions).toHaveLength(2);
			expect(submissions[1]).toEqual(submissions[0]);
			expect(submissions[1]?.[1]).toMatchObject({
				previousExecutionId: "previous",
				executionId: claim.executionId,
			});
		},
	);
	it("retains unknown when the supplier cannot find the original operation", async () => {
		const f = fixture({ loseReceipt: true, lookupStatus: 404 });
		expect(await f.run(claim, signal)).toBe("unknown");
		expect(await f.run({ ...claim, executionStatus: "unknown" }, signal)).toBe(
			"unknown",
		);
		expect(
			f.get.mock.calls.filter(([path]) => path === "/v1/executions"),
		).toHaveLength(1);
		expect(f.persist).not.toHaveBeenCalled();
	});
	it("never persists an answer from a different execution", async () => {
		const f = fixture({ replyExecution: "other" });
		expect(await f.run(claim, signal)).toBe("running");
		expect(
			await f.run({ ...claim, executionStatus: "processing" }, signal),
		).toBe("result_unknown");
		expect(
			f.persist.mock.calls.map(([command]) => command.event.type),
		).not.toContain("text.delta");
	});
	it("rechecks the user's business grant after discovery and before reading the reply", async () => {
		const beforeSend = fixture();
		beforeSend.authorize
			.mockResolvedValueOnce("allowed")
			.mockResolvedValueOnce("denied");
		expect(await beforeSend.run(claim, signal)).toBe("denied");
		expect(
			beforeSend.store.reservePersonalRuntimeSubmit,
		).not.toHaveBeenCalled();
		const beforeRead = fixture();
		expect(await beforeRead.run(claim, signal)).toBe("running");
		beforeRead.authorize
			.mockResolvedValueOnce("allowed")
			.mockResolvedValueOnce("allowed")
			.mockResolvedValueOnce("denied");
		expect(
			await beforeRead.run({ ...claim, executionStatus: "processing" }, signal),
		).toBe("result_unknown");
		expect(
			beforeRead.persist.mock.calls.map(([command]) => command.event.type),
		).not.toContain("text.delta");
	});
	it.each(["grant", "target", "binding", "401", "403"] as const)(
		"withholds results and keeps the accepted operation unknown after losing %s",
		async (lost) => {
			const options = { targetVisible: true, lookupStatus: 0 };
			const f = fixture(options);
			expect(await f.run(claim, signal)).toBe("running");
			f.get.mockClear();
			if (lost === "grant") f.authorize.mockResolvedValueOnce("denied");
			if (lost === "target") options.targetVisible = false;
			if (lost === "binding")
				f.store.personalExecutionBinding.mockRejectedValueOnce(
					new PersonalRuntimeForbidden(),
				);
			if (lost === "401" || lost === "403") options.lookupStatus = Number(lost);
			expect(
				await f.run({ ...claim, executionStatus: "processing" }, signal),
			).toBe("result_unknown");
			expect(
				f.get.mock.calls.filter(([path]) => path === "/v1/executions"),
			).toEqual([]);
			expect(
				f.get.mock.calls.filter(([path]) => path === "/v1/executions/result"),
			).toHaveLength(lost === "401" || lost === "403" ? 1 : 0);
			expect(
				f.persist.mock.calls.map(([command]) => command.event.type),
			).toEqual(["execution.detail"]);
		},
	);
	it("delivers long Unicode and escaped text in full under deterministic delta keys", async () => {
		const answer = '回复😀"\\\n\u0001'.repeat(12_000);
		const f = fixture({ answer });
		expect(await f.run(claim, signal)).toBe("running");
		expect(
			await f.run({ ...claim, executionStatus: "processing" }, signal),
		).toBe("completed");
		const chunks = f.persist.mock.calls.flatMap(([command]) =>
			command.event.type === "text.delta"
				? [{ text: command.event.text, key: command.adapterEventKey }]
				: [],
		);
		expect(chunks.length).toBeGreaterThan(1);
		expect(
			chunks.every(
				({ text }) =>
					text.isWellFormed() &&
					Buffer.byteLength(JSON.stringify(text)) < 65_536,
			),
		).toBe(true);
		expect(chunks.map(({ text }) => text).join("")).toBe(answer);
		expect(new Set(chunks.map(({ key }) => key)).size).toBe(chunks.length);
	});
});

it.each([true, false])(
	"retries the same body only on a bound proof that the continuation was never sent: %s",
	async (matches) => {
		const options = {
			previous: true,
			loseReceipt: true,
			unsentExecution: matches ? claim.executionId : "unrelated",
		};
		const f = fixture(options);
		expect(await f.run(claim, signal)).toBe("continuation_unknown");
		options.loseReceipt = false;
		expect(await f.run({ ...claim, executionStatus: "unknown" }, signal)).toBe(
			matches ? "running" : "continuation_unknown",
		);
		const writes = f.get.mock.calls.filter(
			([path]) => path === "/v1/executions",
		);
		expect(writes).toHaveLength(matches ? 2 : 1);
		expect(writes[0]?.[1]).toMatchObject({
			executionId: claim.executionId,
			previousExecutionId: "previous",
		});
		if (matches) expect(writes[1]).toEqual(writes[0]);
	},
);

it("reconciles an already-sent original turn while an earlier stop request is pending", async () => {
	const f = fixture({ loseReceipt: true });
	expect(await f.run(claim, signal)).toBe("unknown");
	expect(
		await f.run(
			{ ...claim, executionStatus: "unknown", stopPending: true },
			signal,
		),
	).toBe("completed");
	expect(
		f.get.mock.calls.filter(([path]) => path === "/v1/executions"),
	).toHaveLength(1);
	expect(
		f.get.mock.calls.filter(([path]) => path === "/v1/executions/result"),
	).toHaveLength(1);
});
