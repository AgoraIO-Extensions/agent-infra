import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { expect, it, vi } from "vitest";
import { openCodeDeploymentReadActions } from "./opencode-deployment-skills.js";
import { openPaseoReadTurn } from "./opencode-paseo-read.js";
import { openPaseoNativeSession } from "./paseo-native-session.js";

it("records one terminal-first TodoWrite fact for the bound Paseo call", async () => {
	const todoProvider = "agent-infra-opencode";
	const todoAgentId = "1cf75af1-1077-4972-8f7c-7b889c89ecc0";
	const todoTurnId = "turn-todo";
	const recordOperationFact = vi.fn(
		async (_fact: RuntimeOperationFactV2) => {},
	);
	const replies: string[] = [];
	const turn = openPaseoReadTurn(
		{
			runtimeSessionRef: todoAgentId,
			executionId: "execution",
			recordOperationFact,
		} as never,
		{
			todo: { recordOperationFact },
			respond: async (
				_session: string,
				_request: string,
				choose: () => { behavior: string; selectedActionId?: string },
			) => {
				const decision = choose();
				replies.push(decision.behavior);
			},
			writeInstructions: async () => {},
		} as never,
		new AbortController().signal,
	);
	const callId = "call_todo";
	const request = {
		id: "permission-todo",
		kind: "tool",
		name: "other",
		provider: "acp",
		detail: { type: "unknown", input: {}, output: null },
		metadata: {
			toolCallId: callId,
			rawRequest: {
				sessionId: "native",
				toolCall: {
					toolCallId: callId,
					kind: "other",
					title: "todowrite",
					status: "pending",
					rawInput: {},
				},
				options: [
					{ optionId: "once", kind: "allow_once" },
					{ optionId: "reject", kind: "reject_once" },
				],
			},
		},
	} as never;
	const item = (status: "running" | "completed") => ({
		turnId: todoTurnId,
		...(status === "completed" && { timestamp: "2026-12-02T12:00:00.000Z" }),
		item: {
			type: "tool_call",
			name: "other",
			callId,
			status,
			detail: { type: "unknown", input: {}, output: null },
			metadata: {
				kind: "other",
				title: status === "completed" ? "1 todos" : "todowrite",
			},
		},
	});
	const page = (...entries: ReturnType<typeof item>[]) =>
		({
			agent: {
				id: todoAgentId,
				provider: todoProvider,
				persistence: { sessionId: "native" },
			},
			entries,
		}) as never;
	turn.request(request);
	await turn.reconcile(page(item("running")), todoTurnId);
	await turn.reconcile(page(item("running")), todoTurnId);
	await turn.reconcile(page(item("completed")), todoTurnId);
	await turn.reconcile(page(item("completed")), todoTurnId);
	expect(replies).toEqual(["allow"]);
	expect(recordOperationFact).toHaveBeenCalledOnce();
	expect(recordOperationFact).toHaveBeenCalledWith(
		expect.objectContaining({
			kind: "tool",
			toolId: "TodoWrite",
			executionBoundary: "sandbox-local",
			phase: "completed",
		}),
	);
	expect(recordOperationFact.mock.calls[0]?.[0]).not.toHaveProperty(
		"startedAt",
	);
	expect(recordOperationFact.mock.calls[0]?.[0]).not.toHaveProperty(
		"durationMs",
	);
	expect(recordOperationFact.mock.calls[0]?.[0]).toHaveProperty(
		"finishedAt",
		"2026-12-02T12:00:00.000Z",
	);
});

it.each(["foreign session", "foreign turn", "foreign provider"] as const)(
	"rejects a TodoWrite permission with %s binding",
	async (mode) => {
		const foreignProvider = "agent-infra-opencode";
		const foreignAgentId = "1cf75af1-1077-4972-8f7c-7b889c89ecc0";
		const foreignTurnId = "turn-foreign";
		const recordOperationFact = vi.fn(
			async (_fact: RuntimeOperationFactV2) => {},
		);
		const replies: string[] = [];
		const turn = openPaseoReadTurn(
			{
				runtimeSessionRef: foreignAgentId,
				executionId: "execution",
				recordOperationFact,
			} as never,
			{
				todo: { recordOperationFact },
				respond: async (
					_session: string,
					_request: string,
					choose: () => { behavior: string; selectedActionId?: string },
				) => {
					replies.push(choose().behavior);
				},
				writeInstructions: async () => {},
			} as never,
			new AbortController().signal,
		);
		const callId = "call_foreign_todo";
		const request = {
			id: "permission-foreign-todo",
			kind: "tool",
			name: "other",
			provider: "acp",
			detail: { type: "unknown", input: {}, output: null },
			metadata: {
				toolCallId: callId,
				rawRequest: {
					sessionId: mode === "foreign session" ? "other" : "native",
					toolCall: {
						toolCallId: callId,
						kind: "other",
						title: "todowrite",
						rawInput: {},
					},
					options: [
						{ optionId: "once", kind: "allow_once" },
						{ optionId: "reject", kind: "reject_once" },
					],
				},
			},
		} as never;
		const page = {
			agent: {
				id: foreignAgentId,
				provider: mode === "foreign provider" ? "other" : foreignProvider,
				persistence: { sessionId: "native" },
			},
			entries: [
				{
					turnId: mode === "foreign turn" ? "other" : foreignTurnId,
					item: {
						type: "tool_call",
						name: "other",
						callId,
						status: "running",
						detail: { type: "unknown", input: {}, output: null },
					},
				},
			],
		} as never;
		turn.request(request);
		await turn.reconcile(page, foreignTurnId);
		expect(replies).toEqual(["deny"]);
		expect(recordOperationFact).not.toHaveBeenCalled();
	},
);

it("denies a pending TodoWrite after the turn is aborted", async () => {
	const controller = new AbortController();
	const recordOperationFact = vi.fn(
		async (_fact: RuntimeOperationFactV2) => {},
	);
	const replies: string[] = [];
	const turn = openPaseoReadTurn(
		{
			runtimeSessionRef: agentId,
			executionId: "execution",
			recordOperationFact,
		} as never,
		{
			todo: { recordOperationFact },
			respond: async (
				_session: string,
				_request: string,
				choose: () => { behavior: string; selectedActionId?: string },
			) => replies.push(choose().behavior),
			writeInstructions: async () => {},
		} as never,
		controller.signal,
	);
	const callId = "call_aborted_todo";
	turn.request({
		id: "permission-aborted-todo",
		kind: "tool",
		name: "other",
		provider: "acp",
		detail: { type: "unknown", input: {}, output: null },
		metadata: {
			toolCallId: callId,
			rawRequest: {
				sessionId: "native",
				toolCall: {
					toolCallId: callId,
					kind: "other",
					title: "todowrite",
					rawInput: {},
				},
				options: [
					{ optionId: "once", kind: "allow_once" },
					{ optionId: "reject", kind: "reject_once" },
				],
			},
		},
	} as never);
	controller.abort();
	await turn.reconcile(
		{
			agent: { id: agentId, provider, persistence: { sessionId: "native" } },
			entries: [
				{
					turnId,
					item: {
						type: "tool_call",
						name: "other",
						callId,
						status: "running",
						detail: { type: "unknown", input: {}, output: null },
					},
				},
			],
		} as never,
		turnId,
	);
	expect(replies).toEqual(["deny"]);
	expect(recordOperationFact).not.toHaveBeenCalled();
});

it("does not project a TodoWrite terminal from a foreign native session", async () => {
	const recordOperationFact = vi.fn(
		async (_fact: RuntimeOperationFactV2) => {},
	);
	const turn = openPaseoReadTurn(
		{
			runtimeSessionRef: agentId,
			executionId: "execution",
			recordOperationFact,
		} as never,
		{
			todo: { recordOperationFact },
			respond: async () => {},
			writeInstructions: async () => {},
		} as never,
		new AbortController().signal,
	);
	const callId = "call_foreign_terminal";
	const request = {
		id: "permission-foreign-terminal",
		kind: "tool",
		name: "other",
		provider: "acp",
		detail: { type: "unknown", input: {}, output: null },
		metadata: {
			toolCallId: callId,
			rawRequest: {
				sessionId: "native",
				toolCall: {
					toolCallId: callId,
					kind: "other",
					title: "todowrite",
					rawInput: {},
				},
				options: [
					{ optionId: "once", kind: "allow_once" },
					{ optionId: "reject", kind: "reject_once" },
				],
			},
		},
	} as never;
	const running = (sessionId: string) => ({
		agent: { id: agentId, provider, persistence: { sessionId } },
		entries: [
			{
				turnId,
				item: {
					type: "tool_call",
					name: "other",
					callId,
					status: "running",
					detail: { type: "unknown", input: {}, output: null },
				},
			},
		],
	});
	turn.request(request);
	await turn.reconcile(running("native") as never, turnId);
	await turn.reconcile(
		{
			agent: { id: agentId, provider, persistence: { sessionId: "foreign" } },
			entries: [
				{
					turnId,
					item: {
						type: "tool_call",
						name: "other",
						callId,
						status: "completed",
						detail: { type: "unknown", input: {}, output: null },
					},
				},
			],
		} as never,
		turnId,
	);
	expect(recordOperationFact).not.toHaveBeenCalled();
});

const provider = "agent-infra-opencode";
const path =
	"/opt/agent/deployment-view/published/files/.agents/skills/weekly-report/SKILL.md";
const agentId = "1cf75af1-1077-4972-8f7c-7b889c89ecc0";
const callId = "toolu_weekly";
const turnId = "turn-1";
const prompt = "Help me prepare my weekly report";

it.each([
	"read",
	"reselected",
	"foreign session",
	"foreign turn",
	"reused call",
	"lost response",
] as const)(
	"answers the original OpenCode read only once for %s",
	async (mode) => {
		let publish: (message: PaseoAgentTimelineEvent) => void;
		let status = "running";
		const replies: { behavior: string; selectedActionId?: string }[] = [];
		const permission = {
			type: "permission_requested",
			provider,
			request: {
				id: "permission-1",
				kind: "tool",
				name: "read",
				provider: "acp",
				detail: { type: "read", filePath: path },
				metadata: {
					toolCallId: callId,
					rawRequest: {
						sessionId: mode === "foreign session" ? "other" : "native",
						toolCall: { toolCallId: callId, title: "read", kind: "read" },
						options: [
							{ optionId: "once", kind: "allow_once" },
							{ optionId: "always", kind: "allow_always" },
							{ optionId: "reject", kind: "reject_once" },
						],
					},
				},
			},
		};
		const item = () => ({
			type: "tool_call",
			name: "read",
			callId,
			status,
			detail: { type: "read", filePath: path },
		});
		const event = (value: unknown) =>
			publish({ agentId, event: value } as PaseoAgentTimelineEvent);
		const respond = vi.fn(
			async (
				_agent: string,
				_request: string,
				choose: () => { behavior: string; selectedActionId?: string },
			) => {
				const response = choose();
				replies.push(response);
				if (mode === "lost response") throw new Error("response lost");
				if (mode === "reused call" && _request === "permission-1") {
					event({
						...permission,
						request: { ...permission.request, id: "permission-2" },
					});
					return;
				}
				status = response.behavior === "allow" ? "completed" : "failed";
				event({ type: "timeline", provider, turnId, item: item() });
				event({ type: "turn_completed", provider, turnId });
			},
		);
		const record = vi.fn(async (_fact: { phase: string }) => {});
		const authorize = vi.fn(async () => ({ revalidate: () => {} }));
		const verifyRead = vi.fn(async (file: string) => {
			expect(file).toBe(path);
			if (mode === "reselected") throw new Error("source changed");
		});
		const session = {
			executionId: "execution",
			ordinaryTurn: true as const,
			runtimeSessionRef: agentId,
			update: vi.fn(),
			recordOperationFact: record,
		};
		const entry = {
			name: "weekly-report",
			description: "Prepare reports",
			path,
		};
		const actions = openCodeDeploymentReadActions(
			{
				verifyRead,
				entries: [entry],
				conflictingNames: [],
				assertUnambiguous() {},
			},
			() => session,
			authorize,
		);
		const writeInstructions = vi.fn();
		const native = await openPaseoNativeSession({
			session,
			model: "anthropic/model",
			close: vi.fn(),
			hasConfirmedModelTurn: () => status === "completed",
			openCodeRead: { actions, writeInstructions, respond },
			transport: {
				ensureAgent: vi.fn(),
				commands: async () => [],
				subscribe: async (_: string, callback: typeof publish) => {
					publish = callback;
					return vi.fn();
				},
				timeline: async () => ({
					agentId,
					agent: {
						id: agentId,
						provider,
						persistence: { sessionId: "native" },
					},
					epoch: "epoch",
					entries: [
						{
							turnId,
							item: {
								type: "user_message",
								clientMessageId: "execution",
								text: prompt,
							},
						},
						{
							turnId: mode === "foreign turn" ? "other" : turnId,
							item: item(),
						},
					],
				}),
				send: async (
					_agentId: string,
					_messageId: string,
					_text: string,
					onSubmit: () => void,
				) => {
					onSubmit();
					event(permission);
					event(permission);
				},
			},
		} as never);
		if (mode === "lost response") {
			await expect(native.prompt(prompt)).rejects.toThrow();
			expect(respond).toHaveBeenCalledTimes(1);
			expect(record.mock.calls.map(([f]) => f.phase)).toEqual([
				"intent",
				"started",
				"unknown",
			]);
			return;
		}
		if (mode === "foreign turn") {
			await expect(native.prompt(prompt)).rejects.toThrow(
				"RUNTIME_ACCEPTANCE_UNKNOWN",
			);
		} else {
			expect((await native.prompt(prompt)).stopReason).toBe(
				mode === "read" ? "stop" : "error",
			);
		}
		expect(writeInstructions.mock.calls[0]?.[0]).toContain(path);
		expect(replies).toEqual(
			mode === "reused call"
				? [
						{ behavior: "allow", selectedActionId: "once" },
						{ behavior: "deny", selectedActionId: "reject" },
					]
				: [
						mode === "read"
							? { behavior: "allow", selectedActionId: "once" }
							: { behavior: "deny", selectedActionId: "reject" },
					],
		);
		expect(authorize).toHaveBeenCalledTimes(mode.startsWith("foreign") ? 0 : 1);
		if (mode === "read")
			expect(record.mock.calls.map(([f]) => f.phase)).toEqual([
				"intent",
				"started",
				"completed",
			]);
	},
);

it("settles the entry read before answering a reference request from the same timeline page", async () => {
	let entryFinished = false;
	const canonical = path.replace("SKILL.md", "guides/周报栏目");
	const reference = path.replace("SKILL.md", "./guides/./周报栏目");
	const replies: string[] = [];
	const turn = openPaseoReadTurn(
		{ runtimeSessionRef: agentId } as never,
		{
			actions: {
				entriesForPrompt: () => [],
				allow: async (_id, file) =>
					file === path || (entryFinished && file === canonical)
						? () => {}
						: false,
				finishTool: async (id) => {
					if (id === "entry") entryFinished = true;
				},
			},
			writeInstructions: async () => {},
			respond: async (_session, _request, decision) => {
				replies.push(decision().behavior);
			},
		},
		new AbortController().signal,
	);
	const item = (id: string, file: string, status: string) => ({
		turnId,
		item: {
			type: "tool_call",
			name: "read",
			callId: id,
			status,
			detail: { type: "read", filePath: file },
		},
	});
	const page = (...entries: ReturnType<typeof item>[]) =>
		({
			agent: { id: agentId, provider, persistence: { sessionId: "native" } },
			entries,
		}) as never;
	const request = (id: string, file: string) =>
		({
			id,
			kind: "tool",
			name: "read",
			provider: "acp",
			detail: { type: "read", filePath: file },
			metadata: {
				toolCallId: id,
				rawRequest: {
					sessionId: "native",
					toolCall: { toolCallId: id, title: "read", kind: "read" },
					options: [
						{ optionId: "once", kind: "allow_once" },
						{ optionId: "no", kind: "reject_once" },
					],
				},
			},
		}) as never;
	turn.request(request("entry", path));
	await turn.reconcile(page(item("entry", path, "running")), turnId);
	turn.request(request("reference", reference));
	await turn.reconcile(
		page(
			item("entry", path, "completed"),
			item("reference", reference, "running"),
		),
		turnId,
	);
	expect(replies).toEqual(["allow", "allow"]);
	turn.request(request("late", reference));
	expect(
		await turn.reconcile(page(item("late", reference, "failed")), turnId),
	).toBe(true);
});

it.each([
	"bound",
	"foreign turn",
	"foreign provider",
	"foreign agent",
	"protected path",
])(
	"records a failed native Read before permission only from the original OpenCode timeline: %s",
	async (source) => {
		const recordOperationFact = vi.fn<
			(fact: RuntimeOperationFactV2) => Promise<void>
		>(async () => {});
		const respond = vi.fn();
		const actions = {
			entriesForPrompt: () => [],
			allow: vi.fn(),
			finishTool: vi.fn(),
		};
		const turn = openPaseoReadTurn(
			{
				runtimeSessionRef: agentId,
				cwd: "/workspace",
				recordOperationFact,
			} as never,
			{ actions, respond, writeInstructions: vi.fn() },
			new AbortController().signal,
		);
		const page = {
			agent: {
				id: source === "foreign agent" ? "other" : agentId,
				provider: source === "foreign provider" ? "acp" : provider,
				persistence: { sessionId: "native" },
			},
			entries: [
				{
					turnId: source === "foreign turn" ? "other" : turnId,
					timestamp: "2026-12-02T04:00:00.000Z",
					item: {
						type: "tool_call",
						name: "read",
						callId,
						status: "failed",
						error: "private synthetic missing path",
						detail: {
							type: "read",
							filePath:
								source === "protected path"
									? path
									: "/workspace/private synthetic missing path",
						},
					},
				},
			],
		} as never;
		await turn.reconcile(page, turnId);
		await turn.reconcile(page, turnId);
		await turn.close();
		expect(respond).not.toHaveBeenCalled();
		expect(actions.allow).not.toHaveBeenCalled();
		expect(actions.finishTool).not.toHaveBeenCalled();
		if (source !== "bound") {
			expect(recordOperationFact).not.toHaveBeenCalled();
			return;
		}
		expect(recordOperationFact).toHaveBeenCalledExactlyOnceWith({
			kind: "tool",
			toolId: "Read",
			executionBoundary: "sandbox-local",
			phase: "failed",
			operationRef: expect.any(String),
			attemptRef: expect.any(String),
			failureCode: "operation_failed",
			finishedAt: "2026-12-02T04:00:00.000Z",
		});
	},
);
