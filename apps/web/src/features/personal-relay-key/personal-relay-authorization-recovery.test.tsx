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

it("shows the manual payer until the user revokes the key, then shows the supplier's automatic selection", async () => {
	let keyVersion: number | null = 2;
	const revoked: unknown[] = [];
	openSettings(async (req) => {
		if (new URL(req.url).pathname === "/api/v2/me/relay-key") {
			if (req.method === "DELETE") {
				revoked.push(await req.json());
				keyVersion = null;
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
		expect(req.method).toBe("GET");
		return Response.json({
			revision: 0,
			selection: "auto",
			overrideRef: null,
			effectiveRef: account.ref,
			items: [account],
		});
	});

	await screen.findByText("当前使用手动录入的个人 Key。");
	expect(screen.queryByText("自动使用工作账号")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "撤销 Key" }));
	await screen.findByText("自动使用工作账号");
	expect(screen.queryByText("当前使用手动录入的个人 Key。")).toBeNull();
	expect(revoked).toEqual([{ expectedVersion: 2 }]);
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
	expect(select.value).toBe(account.ref);
	const save = screen.getByRole("button", { name: "保存授权选择" });
	fireEvent.click(save);
	await screen.findByText("已选择工作账号");
	expect(writes).toEqual([{ expectedRevision: 7, ref: account.ref }]);
});
