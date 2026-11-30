// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { client } from "../../pilot/generated-v2/client.gen.js";
import { RelayAuthorizationSection } from "../relay-authorization-section.js";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it.each([undefined, "agent-one"])(
	"chooses a supplier authorization, clears a revoked override, and uses the supplier's first candidate for %s",
	async (agentId) => {
		const base =
			agentId === undefined ? "/api/v2/me" : "/api/v2/agents/agent-one";
		const label = agentId === undefined ? "本人授权" : "Agent 默认授权";
		const items = [
			{ ref: "z-first", displayName: "工作账号" },
			{ ref: "a-second", displayName: "项目账号" },
		];
		let revision = 0;
		let overrideRef: string | null = null;
		let revoked = false;
		const writes: unknown[] = [];
		client.setConfig({ baseUrl: "https://platform.test" });
		vi.stubGlobal("fetch", async (req: Request) => {
			const path = new URL(req.url).pathname;
			if (path === `${base}/relay-authorization-services`)
				return Response.json({
					services: [{ id: "relay", modelEndpointId: "sub2api" }],
				});
			expect(path).toBe(`${base}/relay-authorizations/relay`);
			if (req.method === "PUT") {
				const body = await req.json();
				writes.push(body);
				expect(body.expectedRevision).toBe(revision);
				revision++;
				overrideRef = body.ref;
			}
			const effectiveRef =
				revoked && overrideRef ? null : (overrideRef ?? items[0].ref);
			return Response.json({
				revision,
				overrideRef,
				effectiveRef,
				items: revoked ? items.slice(0, 1) : items,
				selection:
					effectiveRef === null
						? "unavailable"
						: overrideRef
							? "override"
							: "auto",
			});
		});
		const open = () =>
			render(
				<QueryClientProvider client={new QueryClient()}>
					<RelayAuthorizationSection
						agentId={agentId}
						userId="qa-owner"
						manualKeyVersion={null}
					/>
				</QueryClientProvider>,
			);
		const view = open();
		await screen.findByText("自动使用工作账号");
		fireEvent.change(screen.getByLabelText(label), {
			target: { value: "ref:a-second" },
		});
		fireEvent.click(screen.getByRole("button", { name: "保存授权选择" }));
		await screen.findByText("已选择项目账号");
		view.unmount();
		revoked = true;
		open();
		await screen.findByText("已选授权已失效。请选择其他授权，或恢复自动选择。");
		fireEvent.change(screen.getByLabelText(label), {
			target: { value: "" },
		});
		fireEvent.click(screen.getByRole("button", { name: "保存授权选择" }));
		await screen.findByText("自动使用工作账号");
		expect(writes).toEqual([
			{ expectedRevision: 0, ref: "a-second" },
			{ expectedRevision: 1, ref: null },
		]);
	},
);

it("drops an unsaved choice when the Owner switches to an Agent with the same service and revision", async () => {
	const queries = new QueryClient();
	client.setConfig({ baseUrl: "https://platform.test" });
	vi.stubGlobal("fetch", async (req: Request) => {
		const path = new URL(req.url).pathname;
		if (path.endsWith("/relay-authorization-services"))
			return Response.json({
				services: [{ id: "relay", modelEndpointId: "shared-endpoint" }],
			});
		const agentId = path.split("/")[4];
		expect(req.method).toBe("GET");
		expect(path).toBe(`/api/v2/agents/${agentId}/relay-authorizations/relay`);
		return Response.json({
			revision: 1,
			overrideRef: null,
			effectiveRef: "first",
			selection: "auto",
			items: [
				{ ref: "first", displayName: agentId },
				{ ref: "second", displayName: "项目账号" },
			],
		});
	});
	const section = (agentId: string) => (
		<QueryClientProvider client={queries}>
			<RelayAuthorizationSection userId="owner" agentId={agentId} />
		</QueryClientProvider>
	);
	const view = render(section("agent-a"));
	await screen.findByText("自动使用agent-a");
	fireEvent.change(screen.getByLabelText("Agent 默认授权"), {
		target: { value: "ref:second" },
	});
	view.rerender(section("agent-b"));
	await screen.findByText("自动使用agent-b");
	expect(
		(screen.getByLabelText("Agent 默认授权") as HTMLSelectElement).value,
	).toBe("");
	expect(
		(screen.getByRole("button", { name: "保存授权选择" }) as HTMLButtonElement)
			.disabled,
	).toBe(true);
});

it("discards a draft when another tab changes the saved revision", async () => {
	const queries = new QueryClient();
	let revision = 0;
	let writes = 0;
	client.setConfig({ baseUrl: "https://platform.test" });
	vi.stubGlobal("fetch", async (req: Request) => {
		if (new URL(req.url).pathname.endsWith("/relay-authorization-services"))
			return Response.json({
				services: [{ id: "relay", modelEndpointId: "model" }],
			});
		if (req.method === "PUT") writes++;
		return Response.json({
			revision,
			overrideRef: null,
			effectiveRef: "first",
			selection: "auto",
			items: [
				{ ref: "first", displayName: "工作账号" },
				{ ref: "second", displayName: "项目账号" },
			],
		});
	});
	render(
		<QueryClientProvider client={queries}>
			<RelayAuthorizationSection userId="qa" manualKeyVersion={null} />
		</QueryClientProvider>,
	);
	await screen.findByText("自动使用工作账号");
	const select = screen.getByLabelText("本人授权") as HTMLSelectElement;
	fireEvent.change(select, { target: { value: "ref:second" } });
	revision++;
	await act(async () => {
		await queries.invalidateQueries({
			queryKey: ["personal-relay-authorization", "qa", "relay"],
		});
	});
	await waitFor(() => expect(select.value).toBe(""));
	expect(
		(screen.getByRole("button", { name: "保存授权选择" }) as HTMLButtonElement)
			.disabled,
	).toBe(true);
	expect(writes).toBe(0);
});

it("rechecks the employee session before rereading a selection rejected with 401", async () => {
	let active = false;
	client.setConfig({ baseUrl: "https://platform.test" });
	vi.stubGlobal("fetch", async (req: Request) => {
		if (new URL(req.url).pathname.endsWith("/relay-authorization-services"))
			return Response.json({
				services: [{ id: "relay", modelEndpointId: "model" }],
			});
		if (!active) return Response.json({}, { status: 401 });
		return Response.json({
			revision: 0,
			overrideRef: null,
			effectiveRef: "first",
			selection: "auto",
			items: [{ ref: "first", displayName: "工作账号" }],
		});
	});
	const login = vi.fn(async () => {
		active = true;
		return true;
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<RelayAuthorizationSection
				userId="qa"
				manualKeyVersion={null}
				onSessionExpired={login}
			/>
		</QueryClientProvider>,
	);
	fireEvent.click(await screen.findByRole("button", { name: "重新登录" }));
	await screen.findByText("自动使用工作账号");
	expect(login).toHaveBeenCalledOnce();
});
