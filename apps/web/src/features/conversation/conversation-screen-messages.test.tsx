import {
	ConversationDetailProjectionV2Schema,
	PersistedConversationEventV2Schema,
	WorkspaceCheckpointEventV2Schema,
} from "@agent-infra/contracts/pilot";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { client } from "../../pilot/generated-v2/client.gen.js";
import { ConversationMessages } from "./conversation-screen-messages.js";
import { history, timestamp } from "./conversation-test-fixtures.js";
import type { ConversationTimelineEventV2 } from "./conversation-timeline.js";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

type Status = "processing" | "completed";

function fact(
	executionId: string,
	sequence: number,
	payload: { text: string } | { status: Status },
) {
	return PersistedConversationEventV2Schema.parse({
		schemaVersion: 1,
		kind: "event",
		eventId: `event-${executionId}-${sequence}`,
		conversationId: "conversation-1",
		executionId,
		sequence,
		conversationCursor: `cursor-${executionId}-${sequence}`,
		occurredAt: timestamp,
		type: "text" in payload ? "text.delta" : "execution.status",
		payload,
	});
}

function message(
	messageId: string,
	role: "user" | "assistant",
	text: string,
	status: Status,
	executionId: string,
	replyToMessageId: string | null = null,
) {
	return {
		messageId,
		role,
		text,
		status,
		executionId,
		replyToMessageId,
		answerVersion: role === "assistant" ? 1 : null,
		isCurrentAnswer: role === "assistant" ? true : null,
		error: null,
		createdAt: timestamp,
	};
}

function timeline(
	messages: (ReturnType<typeof message> & {
		archive?: {
			schemaVersion: 1;
			status: "pending" | "unavailable";
			deadlineAt: string;
		};
	})[],
	events: ConversationTimelineEventV2[],
	stopExecution?: string,
	feedbackIdentity?: string,
) {
	const onExecution = vi.fn();
	render(
		<ConversationMessages
			feedbackIdentity={feedbackIdentity}
			agentName="Agent"
			userName="用户"
			history={ConversationDetailProjectionV2Schema.parse({
				...history("conversation-1", events),
				messages,
			})}
			events={events}
			onExecution={onExecution}
			onRegenerate={vi.fn()}
			canRegenerate
			onResend={vi.fn()}
			hasEarlier={false}
			earlierLoading={false}
			earlierFailure={false}
			onLoadEarlier={vi.fn()}
			stop={
				stopExecution
					? {
							executionId: stopExecution,
							label: "停止回复",
							disabled: false,
							onStop: vi.fn(),
						}
					: undefined
			}
		/>,
	);
	const region = screen.getByRole("region", { name: "会话时间线" });
	return {
		region,
		onExecution,
		labels: within(region)
			.getAllByRole("article")
			.map((node) => node.getAttribute("aria-label")),
	};
}

it("renders a persisted standalone Skill reply in order without repeating its replayed delta", () => {
	const output = "The Skill result";
	const { region } = timeline(
		[
			{
				...message("seed", "user", "Seed", "completed", "seed-execution"),
				createdAt: "2026-01-01T00:00:00.000Z",
			},
			{
				...message(
					"assistant:skill-execution",
					"assistant",
					output,
					"completed",
					"skill-execution",
				),
				createdAt: "2026-01-01T00:01:00.000Z",
			},
			{
				...message(
					"later",
					"user",
					"Later question",
					"completed",
					"later-execution",
				),
				createdAt: "2026-01-01T00:02:00.000Z",
			},
		],
		[
			fact("skill-execution", 1, { text: output }),
			fact("skill-execution", 2, { status: "completed" }),
		],
	);
	expect(within(region).getAllByText(output)).toHaveLength(1);
	const articles = within(region)
		.getAllByRole("article")
		.map((node) => node.textContent ?? "");
	const seed = articles.findIndex((text) => text.includes("Seed"));
	const reply = articles.findIndex((text) => text.includes(output));
	const later = articles.findIndex((text) => text.includes("Later question"));
	expect(seed).toBeGreaterThanOrEqual(0);
	expect(reply).toBeGreaterThan(seed);
	expect(later).toBeGreaterThan(reply);
});

it("opens the corresponding execution from each named Skill reply", () => {
	const { region, onExecution } = timeline(
		[
			message("skill-a", "assistant", "Same result", "completed", "exec-a"),
			message("skill-b", "assistant", "Same result", "completed", "exec-b"),
		],
		[],
	);
	const first = within(region).getByRole("button", {
		name: "查看执行详情：Skill 回复 1",
	});
	const second = within(region).getByRole("button", {
		name: "查看执行详情：Skill 回复 2",
	});
	fireEvent.click(first);
	fireEvent.click(second);
	expect(onExecution.mock.calls).toEqual([["exec-a"], ["exec-b"]]);
});

// #3449 N16-01：补充指令沿用原回复的 Execution，答案在原消息的回复中更新（PRD §11.2）。
describe("supplementary instructions in the timeline (#3449 N16-01)", () => {
	const question = message(
		"q1",
		"user",
		"整理变更说明",
		"processing",
		"exec-1",
	);
	const supplement = message(
		"s1",
		"user",
		"只看 apps/web",
		"processing",
		"exec-1",
	);

	it("keeps one processing reply card under the source message when the reply has no output yet", () => {
		const { region, labels } = timeline(
			[question, supplement],
			[fact("exec-1", 1, { status: "processing" })],
			"exec-1",
		);
		expect(labels).toEqual(["用户的消息", "Agent的消息", "用户的消息"]);
		expect(
			within(region).getAllByRole("button", { name: "停止回复" }),
		).toHaveLength(1);
		expect(within(region).getByText("只看 apps/web")).toBeTruthy();
	});

	it("keeps one processing reply card when the source message already has an answer", () => {
		const events = [
			fact("exec-1", 1, { status: "processing" }),
			fact("exec-1", 2, { text: "正在整理第一部分。" }),
		];
		const { region, labels } = timeline(
			[
				question,
				message(
					"a1",
					"assistant",
					"正在整理第一部分。",
					"processing",
					"exec-1",
					"q1",
				),
				supplement,
			],
			events,
			"exec-1",
		);
		expect(labels).toEqual(["用户的消息", "Agent的消息", "用户的消息"]);
		expect(
			within(region).getAllByRole("button", { name: "停止回复" }),
		).toHaveLength(1);
		expect(within(region).getAllByText("正在整理第一部分。")).toHaveLength(1);
	});

	it("shows the finished answer once, only under the source message", () => {
		const events = [
			fact("exec-1", 1, { status: "processing" }),
			fact("exec-1", 2, { text: "已按 apps/web 收窄。" }),
			fact("exec-1", 3, { status: "completed" }),
		];
		const { region, labels } = timeline(
			[
				{ ...question, status: "completed" },
				message(
					"a1",
					"assistant",
					"已按 apps/web 收窄。",
					"completed",
					"exec-1",
					"q1",
				),
				{ ...supplement, status: "completed" },
			],
			events,
		);
		expect(labels).toEqual(["用户的消息", "Agent的消息", "用户的消息"]);
		expect(within(region).getAllByText("已按 apps/web 收窄。")).toHaveLength(1);
		expect(
			within(region).getAllByRole("button", { name: /^重新生成/ }),
		).toHaveLength(1);
	});

	it("still gives a later message with its own execution its own reply card", () => {
		const events = [
			fact("exec-1", 1, { text: "第一轮的答案。" }),
			fact("exec-1", 2, { status: "completed" }),
			fact("exec-2", 1, { status: "processing" }),
		];
		const { labels } = timeline(
			[
				{ ...question, status: "completed" },
				message(
					"a1",
					"assistant",
					"第一轮的答案。",
					"completed",
					"exec-1",
					"q1",
				),
				message("q2", "user", "下一轮", "processing", "exec-2"),
			],
			events,
			"exec-2",
		);
		expect(labels).toEqual([
			"用户的消息",
			"Agent的消息",
			"用户的消息",
			"Agent的消息",
		]);
	});
});

it("binds feedback to the selected historical answer version", async () => {
	const paths: string[] = [];
	client.setConfig({
		baseUrl: "https://platform.test",
		fetch: (input, init) => globalThis.fetch(input, init),
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			const request = input instanceof Request ? input : new Request(input);
			paths.push(new URL(request.url).pathname);
			return Response.json({
				executionId: paths.at(-1)?.split("/").at(-1),
				eligibility: "eligible",
				terminalObservedAt: null,
				conditions: [],
				conditionDigest: "a".repeat(64),
				revision: 0,
				feedback: null,
				feedbackCurrent: false,
				categories: [],
			});
		}),
	);
	timeline(
		[
			message("q1", "user", "Question", "completed", "original"),
			{
				...message(
					"a1",
					"assistant",
					"Original answer",
					"completed",
					"original",
					"q1",
				),
				isCurrentAnswer: false,
			},
			{
				...message(
					"a2",
					"assistant",
					"Regenerated answer",
					"completed",
					"regenerated",
					"q1",
				),
				answerVersion: 2,
			},
		],
		[],
		undefined,
		"viewer-generation",
	);
	fireEvent.click(screen.getByRole("button", { name: /任务反馈/ }));
	await screen.findByRole("button", { name: "提交反馈" });
	expect(paths).toEqual(["/api/v2/task-feedback/regenerated"]);
	fireEvent.click(screen.getByRole("button", { name: "上一个回答版本" }));
	expect(screen.queryByRole("button", { name: "提交反馈" })).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: /任务反馈/ }));
	await screen.findByRole("button", { name: "提交反馈" });
	expect(paths).toEqual([
		"/api/v2/task-feedback/regenerated",
		"/api/v2/task-feedback/original",
	]);
});

it.each(["pending", "unavailable"] as const)(
	"shows the %s archive gap without a false complete or processing answer",
	(status) => {
		const archive = {
			schemaVersion: 1 as const,
			status,
			deadlineAt: "2026-11-21T00:00:00.000Z",
		};
		timeline(
			[
				message("question", "user", "Question", "completed", "e"),
				{
					...message("answer", "assistant", "", "completed", "e", "question"),
					archive,
				},
			],
			[],
		);
		expect(
			screen.getByText(status === "pending" ? "归档待核实" : "归档不可得"),
		).toBeTruthy();
		expect(screen.queryByText("正在整理结果…")).toBeNull();
		expect(screen.queryByText("执行完成")).toBeNull();
	},
);

it.each([false, true])(
	"marks the reply only for the Platform checkpoint event (%s)",
	(platform) => {
		const status = fact("execution-checkpoint", 1, { status: "completed" });
		const schema = platform
			? WorkspaceCheckpointEventV2Schema
			: PersistedConversationEventV2Schema;
		const event = schema.parse({
			...status,
			eventId: "event-checkpoint",
			sequence: 2,
			conversationCursor: "cursor-checkpoint",
			...(platform
				? {
						schemaVersion: 2,
						type: "execution.workspace_checkpoint",
						payload: { outcome: "over_limit" },
					}
				: {
						schemaVersion: 1,
						type: "execution.detail",
						payload: { category: "status", summary: "本轮改动未保存" },
					}),
		});
		timeline(
			[
				message(
					"user-1",
					"user",
					"处理工作区",
					"completed",
					"execution-checkpoint",
				),
				message(
					"reply-1",
					"assistant",
					"处理完成",
					"completed",
					"execution-checkpoint",
					"user-1",
				),
			],
			[status, event],
		);
		const notice = screen.queryByText("本轮改动未保存");
		expect(notice !== null).toBe(platform);
	},
);
