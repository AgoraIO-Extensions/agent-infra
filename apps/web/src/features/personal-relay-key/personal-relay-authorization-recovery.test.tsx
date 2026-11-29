// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { client } from "../../pilot/generated-v2/client.gen.js";
import { PersonalRelayKeyScreen } from "./personal-relay-key-screen.js";

const account = { ref: "work", displayName: "工作账号" };

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function openSettings(handle: (req: Request) => Promise<Response>) {
	client.setConfig({ baseUrl: "https://platform.test" });
	vi.stubGlobal("fetch", (req: Request) => {
		if (new URL(req.url).pathname === "/api/v2/me/relay-authorization-services")
			return Response.json({
				services: [{ id: "relay", modelEndpointId: "sub2api" }],
			});
		return handle(req);
	});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<PersonalRelayKeyScreen userId="qa-owner" />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

it("reads the effective payer after switching between a manual key, a candidate, and automatic selection", async () => {
	let keyVersion: number | null = 2;
	let mode: "auto" | "manual" | "override" = "manual";
	let revision = 0;
	const writes: unknown[] = [];
	openSettings(async (req) => {
		if (new URL(req.url).pathname.endsWith("/relay-key")) {
			if (req.method === "PUT" || req.method === "DELETE") {
				const body = await req.json();
				expect(body.expectedVersion).toBe(keyVersion);
				keyVersion = req.method === "PUT" ? 3 : null;
				mode = keyVersion === null ? "auto" : "manual";
				revision++;
			}
			return Response.json({
				schemaVersion: 1,
				isSet: keyVersion !== null,
				keyVersion,
			});
		}
		expect(new URL(req.url).pathname).toBe(
			"/api/v2/me/relay-authorizations/relay",
		);
		if (req.method === "PUT") {
			const body = await req.json();
			expect(body.expectedRevision).toBe(revision);
			mode = body.ref === null ? "auto" : "override";
			revision++;
			writes.push(body.ref);
		}
		return Response.json({
			revision,
			selection: mode,
			overrideRef: mode === "override" ? account.ref : null,
			effectiveRef: mode === "manual" ? null : account.ref,
			items: [account],
		});
	});
	await screen.findByText("当前使用手动录入的个人 Key。");
	fireEvent.change(screen.getByLabelText("本人授权"), {
		target: { value: "ref:work" },
	});
	fireEvent.click(screen.getByRole("button", { name: "保存授权选择" }));
	await screen.findByText("已选择工作账号");
	fireEvent.change(screen.getByLabelText("Relay Key"), {
		target: { value: "synthetic-replacement-key" },
	});
	fireEvent.click(screen.getByRole("button", { name: "替换 Key" }));
	await screen.findByText("当前使用手动录入的个人 Key。");
	fireEvent.change(screen.getByLabelText("本人授权"), {
		target: { value: "" },
	});
	fireEvent.click(screen.getByRole("button", { name: "保存授权选择" }));
	await screen.findByText("自动使用工作账号");
	expect(writes).toEqual(["work", null]);
	fireEvent.click(screen.getByRole("button", { name: "撤销 Key" }));
	await screen.findByText("未设置");
	expect(await screen.findByText("自动使用工作账号")).toBeTruthy();
});

it("reconfirms the same account ref after the supplier service revision changes", async () => {
	const writes: unknown[] = [];
	openSettings(async (req) => {
		if (new URL(req.url).pathname === "/api/v2/me/relay-key")
			return Response.json({
				schemaVersion: 1,
				isSet: false,
				keyVersion: null,
			});
		expect(new URL(req.url).pathname).toBe(
			"/api/v2/me/relay-authorizations/relay",
		);
		if (req.method === "PUT") writes.push(await req.json());
		const confirmed = writes.length > 0;
		return Response.json({
			revision: confirmed ? 8 : 7,
			selection: confirmed ? "override" : "unavailable",
			overrideRef: account.ref,
			effectiveRef: confirmed ? account.ref : null,
			items: [account],
		});
	});

	const select = (await screen.findByLabelText(
		"本人授权",
	)) as HTMLSelectElement;
	expect(select.value).toBe(`ref:${account.ref}`);
	const save = screen.getByRole("button", { name: "保存授权选择" });
	fireEvent.click(save);
	await screen.findByText("已选择工作账号");
	expect(writes).toEqual([{ expectedRevision: 7, ref: account.ref }]);
});
