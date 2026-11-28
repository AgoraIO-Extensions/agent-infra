import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserHandoffPanel } from "./browser-handoff-panel.js";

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
