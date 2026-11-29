import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserActivityCard } from "./browser-activity-card.js";
import { BrowserHandoffPanel } from "./browser-handoff-panel.js";
import { browserTestNow, handoffEvent } from "./browser-test-fixtures.js";

const operate = vi.hoisted(() => vi.fn());
vi.mock("../../pilot/generated/sdk.gen.js", () => ({
	operateBrowserHandoffPage: operate,
}));
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

it("reads the current handoff again on reconnect and never resends an uncertain gesture", async () => {
	const record = { handoffId: "handoff", status: "active" };
	const view = {
		frameId: "frame",
		jpeg: "/9j/",
		width: 320,
		height: 200,
		inputKey: "key",
	};
	operate
		.mockResolvedValueOnce({ data: { record, view } })
		.mockRejectedValueOnce(new Error("interrupted"))
		.mockResolvedValueOnce({
			data: { record: { ...record, status: "completed" } },
		});
	render(
		<BrowserHandoffPanel
			conversationId="conversation"
			executionId="execution"
			handoffId="handoff"
		/>,
	);
	await screen.findByRole("img", { name: "当前浏览器页面" });
	fireEvent.click(screen.getByRole("button", { name: "下一个控件" }));
	await screen.findByText("操作结果待核对，正在重新读取原页面。");
	fireEvent(window, new Event("online"));
	await screen.findByText("当前接管已结束。");
	expect(operate.mock.calls.map(([options]) => options.body)).toEqual([
		{ kind: "view" },
		{ kind: "key", frameId: "frame", key: "Tab" },
		{ kind: "view" },
	]);
	await waitFor(() =>
		expect(screen.queryByRole("button", { name: "下一个控件" })).toBeNull(),
	);
});

it("recovers the active viewport on reconnect when only the original request is in the timeline", async () => {
	const handoffId = "original-handoff";
	const record = { handoffId, status: "requested" };
	const view = {
		frameId: "frame",
		width: 320,
		height: 200,
		jpeg: "/9j/",
		inputKey: "key",
	};
	const command = vi.fn();
	operate.mockResolvedValueOnce({ data: { record } }).mockResolvedValue({
		data: {
			record: { ...record, status: "active", operatorId: "owner" },
			view,
		},
	});
	render(
		<BrowserActivityCard
			events={[handoffEvent(1, "requested", { handoffId })]}
			conversationId="conversation-1"
			executionId="execution-1"
			browserAvailable
			now={() => browserTestNow}
			onCommand={command}
		/>,
	);
	await waitFor(() => expect(operate).toHaveBeenCalledOnce());
	expect(screen.getByRole("button", { name: "接管浏览器" })).toBeTruthy();
	fireEvent(window, new Event("online"));
	await screen.findByRole("img", { name: "当前浏览器页面" });
	expect(screen.queryByRole("button", { name: "接管浏览器" })).toBeNull();
	expect(command).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "交还给 Agent" }));
	expect(command).toHaveBeenCalledWith({ kind: "return_to_agent", handoffId });
	expect(operate.mock.calls.map(([args]) => args.body)).toEqual([
		{ kind: "view" },
		{ kind: "view" },
	]);
});

it.each([
	["revoked", "已停止"],
	["expired", "已过期"],
	["unavailable", "待核实"],
])(
	"shows %s from the live Host when the timeline still says active",
	async (status, label) => {
		const handoffId = "handoff";
		const handoff = handoffEvent(1, "active", { handoffId });
		if (status === "unavailable")
			operate.mockRejectedValue(new Error("offline"));
		else
			operate.mockResolvedValue({
				data: { record: { handoffId, status } },
			});
		render(
			<BrowserActivityCard
				events={[handoff]}
				conversationId="conversation-1"
				executionId="execution-1"
				browserAvailable
				now={() => browserTestNow}
				onCommand={vi.fn()}
			/>,
		);
		await screen.findByText(label);
		expect(screen.queryByText("已接管")).toBeNull();
	},
);
