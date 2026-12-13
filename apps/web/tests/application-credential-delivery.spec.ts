import { expect, type Page, test } from "@playwright/test";

const applicationId = "browser-delivery-app";
const attemptId = "browser-attempt";
const recipient = { principalType: "user", principalId: "browser-grantee" };
const path = `/api/v2/applications/${applicationId}/credential-material-deliveries/${attemptId}`;

type Fixture = {
	user?: string;
	receive?: "metadata" | "mismatch" | "disconnect" | "denied";
	confirm?: "denied" | "disconnect";
	created?: number;
	serverTime?: number;
	beforeReceiveResponse?: Promise<void>;
};

async function fixture(page: Page, options: Fixture = {}) {
	const calls: string[] = [];
	const secret = `papi_${"W".repeat(43)}`;
	const created = options.created ?? Date.now();
	const pending = {
		schemaVersion: 1,
		applicationId,
		attemptId,
		credentialId: "browser-credential",
		recipient,
		grantRevision: "browser-grant",
		scopes: ["agent:read"],
		credentialExpiresAt: null,
		createdAt: new Date(created).toISOString(),
		expiresAt: new Date(created + 30_000).toISOString(),
		phase: "pending",
		status: "delivery_pending",
		fence: null,
		replayed: false,
	};
	const generated = {
		...pending,
		phase: "generated",
		status: "delivery_in_flight",
		fence: "browser-fence",
	};
	const accepted = { ...generated, phase: "accepted", status: "accepted" };
	let confirmed = false;
	let identity = options.user ?? recipient.principalId;
	await page.route(/\/api\/v[12]\//, async (route) => {
		const request = route.request();
		const pathname = new URL(request.url()).pathname;
		if (pathname === "/api/v1/session")
			return route.fulfill({
				json: {
					schemaVersion: 1,
					user: {
						userId: identity,
						displayName: "材料接收人",
						roles: ["employee"],
					},
				},
			});
		if (pathname === "/api/v1/connection/capability")
			return route.fulfill({
				json: { schemaVersion: 1, status: "unavailable", reason: "missing" },
			});
		if (pathname === "/api/v2/me/api-credentials")
			return route.fulfill({ json: { items: [], nextCursor: null } });
		if (pathname === path) {
			calls.push("read");
			return route.fulfill({
				headers: {
					Date: new Date(options.serverTime ?? Date.now()).toUTCString(),
				},
				json: confirmed ? accepted : pending,
			});
		}
		if (pathname === `${path}/receive`) {
			calls.push("receive");
			await options.beforeReceiveResponse;
			if (options.receive === "disconnect") return route.abort("failed");
			if (options.receive === "denied") return route.fulfill({ status: 403 });
			if (options.receive === "metadata")
				return route.fulfill({
					json: { schemaVersion: 1, kind: "metadata", delivery: generated },
				});
			expect(request.postDataJSON()).toEqual({ schemaVersion: 1 });
			return route.fulfill({
				json: {
					schemaVersion: 1,
					kind: "material",
					delivery:
						options.receive === "mismatch"
							? { ...generated, attemptId: "another-attempt" }
							: generated,
					material: secret,
				},
			});
		}
		if (pathname === `${path}/confirm`) {
			calls.push("confirm");
			if (options.confirm === "disconnect") {
				confirmed = true;
				return route.abort("failed");
			}
			if (options.confirm === "denied") return route.fulfill({ status: 403 });
			expect(request.postDataJSON()).toEqual({
				schemaVersion: 1,
				credentialId: pending.credentialId,
				fence: generated.fence,
			});
			confirmed = true;
			return route.fulfill({ json: accepted });
		}
		return route.fulfill({ status: 403 });
	});
	return {
		calls,
		secret,
		changeIdentity: (userId: string) => {
			identity = userId;
		},
	};
}

async function openRecipient(page: Page) {
	await page.goto("/my-settings/api-credentials");
	const region = page.getByRole("region", { name: "接收应用凭证材料" });
	await region.getByLabel("接收应用 ID").fill(applicationId);
	await region.getByLabel("交付记录 ID").fill(attemptId);
	await region.getByLabel("交付记录 ID").press("Enter");
	return region;
}

test("the OIDC grantee can copy once after confirmation and metadata readback", async ({
	context,
	page,
}) => {
	const api = await fixture(page);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const region = await openRecipient(page);
	const receive = region.getByRole("button", { name: "接收一次" });
	await expect(receive).toBeEnabled();
	await receive.press("Enter");
	const copy = region.getByRole("button", { name: "确认并复制材料" });
	await expect(copy).toBeEnabled();
	expect(api.calls).toEqual(["read", "receive"]);
	await copy.press("Enter");
	await expect(region.getByRole("status")).toContainText("已确认接收并复制");
	expect(api.calls).toEqual(["read", "receive", "confirm", "read"]);
	expect(
		await page.evaluate(async (value) => {
			const copied = await navigator.clipboard.readText();
			await navigator.clipboard.writeText("");
			return (
				copied === value &&
				!document.body.innerText.includes(value) &&
				!location.href.includes(value) &&
				![localStorage, sessionStorage].some((storage) =>
					JSON.stringify(storage).includes(value),
				)
			);
		}, api.secret),
	).toBe(true);
	await expect(copy).toBeDisabled();
});

test("a manager reading the record cannot receive as the named grantee", async ({
	page,
}) => {
	const api = await fixture(page, { user: "browser-manager" });
	const region = await openRecipient(page);
	await expect(region.getByRole("alert")).toContainText("指定的接收者");
	await expect(region.getByRole("button", { name: "接收一次" })).toBeDisabled();
	await expect(
		region.getByRole("button", { name: "确认并复制材料" }),
	).toBeDisabled();
	expect(api.calls).toEqual(["read"]);
});

for (const receive of ["metadata", "mismatch", "disconnect", "denied"] as const)
	test(`receiving ${receive} permits only readback of the original attempt`, async ({
		page,
	}) => {
		const api = await fixture(page, { receive });
		const region = await openRecipient(page);
		const button = region.getByRole("button", { name: "接收一次" });
		await expect(button).toBeEnabled();
		await button.press("Enter");
		await expect(region.getByRole("alert")).toContainText("只读核对原交付记录");
		await expect(
			region.getByRole("button", { name: "确认并复制材料" }),
		).toBeDisabled();
		await region.getByRole("button", { name: "读取交付记录" }).click();
		await expect(region.getByRole("status")).toContainText(
			"只读核对原交付记录",
		);
		await expect(button).toBeDisabled();
		expect(api.calls).toEqual(["read", "receive", "read"]);
	});

for (const confirm of ["denied", "disconnect"] as const)
	test(`confirmation ${confirm} clears the clipboard payload and preserves metadata readback`, async ({
		context,
		page,
	}) => {
		const api = await fixture(page, { confirm });
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		const region = await openRecipient(page);
		await region.getByRole("button", { name: "接收一次" }).click();
		const copy = region.getByRole("button", { name: "确认并复制材料" });
		await copy.click();
		await expect(region.getByRole("alert")).toContainText("未能复制材料");
		expect(
			await page.evaluate(
				async (secret) => (await navigator.clipboard.readText()) === secret,
				api.secret,
			),
		).toBe(false);
		await expect(copy).toBeDisabled();
		await region.getByRole("button", { name: "读取交付记录" }).click();
		await expect(region.getByRole("status")).toContainText(
			confirm === "disconnect" ? "接收者已确认" : "只读核对原交付记录",
		);
		await expect(
			region.getByRole("button", { name: "接收一次" }),
		).toBeDisabled();
		expect(api.calls).toEqual(["read", "receive", "confirm", "read"]);
	});

for (const change of [
	"deadline",
	"attempt",
	"application",
	"finish",
	"exit",
] as const)
	test(`clears received material on ${change}`, async ({ page }) => {
		const created = Date.now();
		await page.clock.install({ time: created });
		const api = await fixture(page, { created });
		const region = await openRecipient(page);
		await region.getByRole("button", { name: "接收一次" }).click();
		const copy = region.getByRole("button", { name: "确认并复制材料" });
		await expect(copy).toBeEnabled();
		switch (change) {
			case "deadline":
				await page.clock.fastForward(30_000);
				await expect(region.getByRole("alert")).toContainText("交付期限已到");
				break;
			case "attempt":
				await region.getByLabel("交付记录 ID").fill("another-attempt");
				break;
			case "application":
				await region.getByLabel("接收应用 ID").fill("another-app");
				break;
			case "finish":
				await region.getByRole("button", { name: "结束本次操作" }).click();
				break;
			case "exit":
				await page.reload();
				break;
		}
		await expect(copy).toBeDisabled();
		expect(api.calls).toEqual(["read", "receive"]);
	});

test("a session switch clears material received by the original grantee in the same document", async ({
	page,
}) => {
	const api = await fixture(page);
	const region = await openRecipient(page);
	await region.getByRole("button", { name: "接收一次" }).click();
	const copy = region.getByRole("button", { name: "确认并复制材料" });
	await expect(copy).toBeEnabled();
	api.changeIdentity("browser-other");
	await page.evaluate(() => {
		let visibility = "hidden";
		Object.defineProperty(document, "visibilityState", {
			configurable: true,
			get: () => visibility,
		});
		window.dispatchEvent(new Event("visibilitychange"));
		visibility = "visible";
		window.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(region.getByLabel("交付记录 ID")).toHaveValue("");
	await expect(copy).toBeDisabled();
	await region.getByLabel("接收应用 ID").fill(applicationId);
	await region.getByLabel("交付记录 ID").fill(attemptId);
	await region.getByRole("button", { name: "读取交付记录" }).click();
	await expect(region.getByRole("alert")).toContainText("指定的接收者");
	await expect(region.getByRole("button", { name: "接收一次" })).toBeDisabled();
	expect(api.calls).toEqual(["read", "receive", "read"]);
});

test("server time bounds retention for a browser clock that lags by five minutes", async ({
	page,
}) => {
	const created = Math.floor(Date.now() / 1_000) * 1_000;
	await page.clock.install({ time: created - 300_000 });
	const api = await fixture(page, { created, serverTime: created + 25_000 });
	const region = await openRecipient(page);
	await region.getByRole("button", { name: "接收一次" }).click();
	const copy = region.getByRole("button", { name: "确认并复制材料" });
	await expect(copy).toBeEnabled();
	await page.clock.fastForward(5_000);
	await expect(region.getByRole("alert")).toContainText("交付期限已到");
	await expect(copy).toBeDisabled();
	expect(api.calls).toEqual(["read", "receive"]);
});

test("a receive response arriving after the original deadline never enables copy", async ({
	page,
}) => {
	const created = Math.floor(Date.now() / 1_000) * 1_000;
	await page.clock.install({ time: created - 300_000 });
	let release = () => {};
	const beforeReceiveResponse = new Promise<void>((resolve) => {
		release = resolve;
	});
	const api = await fixture(page, {
		created,
		serverTime: created + 25_000,
		beforeReceiveResponse,
	});
	const region = await openRecipient(page);
	await region.getByRole("button", { name: "接收一次" }).click();
	await expect.poll(() => api.calls).toEqual(["read", "receive"]);
	await page.clock.fastForward(5_000);
	release();
	await expect(region.getByRole("alert")).toContainText("交付期限已到");
	await expect(
		region.getByRole("button", { name: "确认并复制材料" }),
	).toBeDisabled();
	expect(api.calls).toEqual(["read", "receive"]);
});
