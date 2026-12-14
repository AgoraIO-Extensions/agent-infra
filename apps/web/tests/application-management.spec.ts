import {
	ApplicationCredentialMaterialMetadataV1Schema,
	ApplicationMetadataV1Schema,
} from "@agent-infra/contracts/pilot";
import { expect, type Page, test } from "@playwright/test";
import { directorySearchResponse } from "../src/features/directory-test-fixtures";
import {
	expectBackgroundRereadKeeps,
	expectFatalRereadHandsFocus,
} from "./background-reread";
import {
	expectFocusableBusy,
	expectFocusSettled,
	expectNoDuplicateControls,
	holdRequests,
	pinElement,
} from "./page-health";
import { duplicateControlNames } from "./page-hygiene";
import { expectCleanPage, trackPageErrors } from "./primitive-styles";

const application = ApplicationMetadataV1Schema.parse({
	applicationId: "application-browser-1",
	authorizationRevision: "application-revision-1",
	createdAt: "2026-10-10T00:00:00Z",
	name: "Browser build service",
	responsibleUserId: "browser-owner-1",
	status: "active",
	updatedAt: "2026-10-10T00:00:00Z",
});

const credential = ApplicationCredentialMaterialMetadataV1Schema.parse({
	schemaVersion: 1,
	applicationId: application.applicationId,
	credentialId: `credential-${"browser-id-".repeat(12)}`,
	createdAt: "2026-10-10T00:00:00Z",
	expiresAt: "2026-10-10T00:00:30Z",
	credentialExpiresAt: null,
	scopes: ["agent:read"],
	attemptId: "application-delivery-1",
	grantRevision: "recipient-grant-1",
	recipient: { principalType: "user", principalId: "browser-recipient-1" },
	status: "unknown",
	phase: "transmitted",
	fence: "browser-fence",
	replayed: false,
});

async function fixture(page: Page, loseRegistration = false) {
	const commands: {
		applicationId: string;
		body: unknown;
		key: string | undefined;
		lookup?: boolean;
	}[] = [];
	let nextGate: Promise<void> | undefined;
	let release: (() => void) | undefined;
	await page.route(/\/api\/v[12]\//, async (route) => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (path === "/api/v1/session")
			return route.fulfill({
				json: {
					schemaVersion: 1,
					user: {
						userId: "browser-owner-1",
						displayName: "应用负责人",
						roles: ["employee"],
					},
				},
			});
		if (path === "/api/v1/connection/capability")
			return route.fulfill({
				json: { schemaVersion: 1, status: "unavailable", reason: "missing" },
			});
		if (path === "/api/v2/me/api-credentials")
			return route.fulfill({ json: { items: [], nextCursor: null } });
		if (path === "/api/v2/directory/search") {
			const ids =
				new URL(request.url()).searchParams.get("ids")?.split(",") ?? [];
			return route.fulfill({
				json: directorySearchResponse(
					new URL(request.url()),
					[
						{
							kind: "user",
							canonicalId: application.responsibleUserId,
							displayName: "应用负责人",
							email: "app.owner@example.test",
						},
						{
							kind: "user",
							canonicalId: credential.recipient.principalId,
							displayName: "凭证接收人",
							email: "recipient@example.test",
						},
					].filter((item) => ids.includes(item.canonicalId)),
				),
			});
		}
		if (
			path.endsWith(`/credential-material-deliveries/${credential.attemptId}`)
		)
			return route.fulfill({
				json: { ...credential, status: "accepted", phase: "accepted" },
			});
		if (path.endsWith("/credential-material-deliveries/lookup")) {
			commands.push({
				applicationId: application.applicationId,
				body: request.postDataJSON(),
				key: request.headers()["idempotency-key"],
				lookup: true,
			});
			return route.fulfill({ json: { ...credential, replayed: true } });
		}
		const match =
			/^\/api\/v2\/applications\/([^/]+)(\/credentials|\/credential-material-deliveries)?$/.exec(
				path,
			);
		if (match) {
			const applicationId = decodeURIComponent(match[1] ?? "");
			if (match[2] === "/credentials")
				return route.fulfill({ json: { items: [], nextCursor: null } });
			if (
				match[2] === "/credential-material-deliveries" &&
				request.method() === "POST"
			) {
				const body = request.postDataJSON() as { operation: string };
				commands.push({
					applicationId,
					body,
					key: request.headers()["idempotency-key"],
				});
				await nextGate;
				nextGate = undefined;
				if (loseRegistration) return route.abort("failed");
				return route.fulfill({
					status: 201,
					json: {
						...credential,
						applicationId,
						credentialId:
							body.operation === "rotate"
								? "rotated-browser-credential"
								: credential.credentialId,
					},
				});
			}
			if (
				applicationId === "application-missing" ||
				applicationId === "application-denied"
			)
				return route.fulfill({
					status: applicationId === "application-missing" ? 404 : 403,
					json: {
						schemaVersion: 1,
						code: "RESOURCE_UNAVAILABLE",
						message: "Application unavailable",
						retryable: false,
						traceId: "browser-unavailable",
					},
				});
			return route.fulfill({
				json: {
					...application,
					applicationId,
					name:
						applicationId === application.applicationId
							? application.name
							: "Browser second service",
				},
			});
		}
		throw new Error(`Unexpected fixture request: ${request.method()} ${path}`);
	});
	return {
		commands,
		pauseCredential() {
			nextGate = new Promise<void>((resolve) => {
				release = resolve;
			});
		},
		releaseCredential() {
			release?.();
		},
	};
}

async function submitCredential(page: Page) {
	await page.getByLabel("接收主体 ID").fill("browser-recipient-1");
	await page.getByRole("button", { name: "登记签发意图" }).click();
}

test("opens existing applications with keyboard, refresh and back preserving the URL scope", async ({
	page,
}) => {
	const api = await fixture(page);
	await page.goto("/my-settings/api-credentials");
	const input = page.getByLabel("既有应用 ID");
	await input.fill(application.applicationId);
	await input.press("Enter");
	await expect(page).toHaveURL(
		new RegExp(`applicationId=${application.applicationId}`),
	);
	await expect(
		page.getByRole("heading", { name: application.name }),
	).toBeVisible();
	await page.reload();
	await expect(
		page.getByRole("heading", { name: application.name }),
	).toBeVisible();
	await page.getByLabel("既有应用 ID").fill("application-browser-2");
	await page.getByLabel("既有应用 ID").press("Enter");
	await expect(
		page.getByRole("heading", { name: "Browser second service" }),
	).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL(
		new RegExp(`applicationId=${application.applicationId}`),
	);
	await expect(
		page.getByRole("heading", { name: application.name }),
	).toBeVisible();
	expect(api.commands).toHaveLength(0);
});

test("retains unknown delivery metadata, prepares rotation and wraps 390px results", async ({
	page,
}, info) => {
	const api = await fixture(page);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	// 负责人与接收用户显示目录姓名，时间按本地时区显示且悬停为完整时间。
	await expect(
		page.locator("dt", { hasText: "负责人" }).locator("+ dd"),
	).toHaveText("应用负责人");
	const created = page.locator(`time[datetime="${application.createdAt}"]`);
	await expect(created.first()).toHaveAttribute(
		"title",
		/^\d{4} 年 \d{1,2} 月 \d{1,2} 日 \d{2}:\d{2}:\d{2}$/,
	);
	await expect(page.locator("main")).not.toContainText(application.createdAt);
	await submitCredential(page);
	await expect(page.getByText("交付结果未知", { exact: true })).toBeVisible();
	await expect(
		page.getByText(credential.credentialId, { exact: true }),
	).toBeVisible();
	await expect(
		page.locator("dt", { hasText: "接收者" }).locator("+ dd"),
	).toHaveText("用户 · 凭证接收人");
	await expect(page.locator("main")).not.toContainText(
		application.responsibleUserId,
	);
	await expect(page.locator("main")).not.toContainText(
		credential.recipient.principalId,
	);
	await expect(
		page.getByText(credential.attemptId, { exact: true }),
	).toBeVisible();
	await expect(page.getByText(/页面不会自动重发/)).toBeVisible();
	expect(api.commands).toHaveLength(1);
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: 844 });
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		const result = page.getByRole("region", { name: "应用凭证结果" });
		await info.attach(`application-metadata-${width}px`, {
			body: await result.screenshot(),
			contentType: "image/png",
		});
	}
	await page.getByRole("button", { name: "核对原交付状态" }).click();
	const rotate = page.getByRole("button", { name: "使用此凭证 ID 轮换" });
	await expect(rotate).toBeEnabled();
	await rotate.focus();
	await page.keyboard.press("Enter");
	await expect(page.getByLabel("要轮换的凭证 ID")).toHaveValue(
		credential.credentialId,
	);
	expect(api.commands).toHaveLength(1);
	await page.getByRole("button", { name: "登记轮换意图" }).click();
	await expect(page.getByText("交付结果未知", { exact: true })).toBeVisible();
	expect(api.commands).toHaveLength(2);
	expect(api.commands[1]?.body).toMatchObject({
		operation: "rotate",
		credentialId: credential.credentialId,
		recipient: credential.recipient,
	});
	expect(api.commands[1]?.key).not.toBe(api.commands[0]?.key);
});

test("a lost registration reply is recovered by lookup with the original key and parameters", async ({
	page,
}) => {
	const api = await fixture(page, true);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	await submitCredential(page);
	await page.getByRole("button", { name: "核对原登记" }).click();
	const result = page.getByRole("region", { name: "应用凭证结果" });
	await expect(result.getByText(credential.attemptId)).toBeVisible();
	await expect(
		result.locator(`time[datetime="${credential.expiresAt}"]`),
	).toBeVisible();
	expect(api.commands).toHaveLength(2);
	expect(api.commands[1]).toEqual({ ...api.commands[0], lookup: true });
	expect(api.commands[0]?.key).toBeTruthy();
});

test("navigation rejects late credential success and removes another application's metadata", async ({
	page,
}) => {
	const api = await fixture(page);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	api.pauseCredential();
	await submitCredential(page);
	await expect.poll(() => api.commands.length).toBe(1);
	await page.goto(
		"/my-settings/api-credentials?applicationId=application-browser-2",
	);
	await expect(
		page.getByRole("heading", { name: "Browser second service" }),
	).toBeVisible();
	api.releaseCredential();
	await expect(page.getByRole("region", { name: "应用凭证结果" })).toHaveCount(
		0,
	);
	await expect(
		page.getByText(credential.credentialId, { exact: true }),
	).toHaveCount(0);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	await expect(page.getByRole("region", { name: "应用凭证结果" })).toHaveCount(
		0,
	);
	await submitCredential(page);
	await expect(
		page.getByText(credential.credentialId, { exact: true }),
	).toBeVisible();
	await page.goto(
		"/my-settings/api-credentials?applicationId=application-denied",
	);
	await expect(
		page.getByText("当前账号无权管理应用。", { exact: true }),
	).toBeVisible();
	await expect(page.getByRole("region", { name: "应用凭证结果" })).toHaveCount(
		0,
	);
	await expect(page.getByRole("button", { name: "注册应用" })).toHaveCount(0);
});

test("missing existing applications show an opaque denial instead of registration", async ({
	page,
}) => {
	await fixture(page);
	await page.goto(
		"/my-settings/api-credentials?applicationId=application-missing",
	);
	await expect(
		page.getByText("找不到这个应用，或当前账号不是负责人。", { exact: true }),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "注册应用" })).toHaveCount(0);
});

// F-11：停用应用先确认对象与后果，确认后恰好一次请求，焦点落在应用名标题。
test("disabling an application is confirmed before one PATCH and returns focus to its title", async ({
	page,
}) => {
	await fixture(page);
	const disables: unknown[] = [];
	let disabled = false;
	await page.route(/\/api\/v2\/applications\/[^/]+$/, async (route) => {
		const request = route.request();
		if (request.method() === "PATCH") {
			disables.push(request.postDataJSON());
			disabled = true;
			return route.fulfill({ json: { ...application, status: "disabled" } });
		}
		if (disabled)
			return route.fulfill({ json: { ...application, status: "disabled" } });
		return route.fallback();
	});
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	const trigger = page.getByRole("button", {
		name: `停用应用：${application.name}`,
		exact: true,
	});
	await expect(trigger).toBeVisible();
	await trigger.click();
	const dialog = page.getByRole("dialog", { name: "停用这个应用？" });
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText(application.name);
	await expect(dialog).toContainText("拒绝该应用的新任务");
	expect(disables).toHaveLength(0);
	await dialog.getByRole("button", { name: "取消" }).click();
	await expect(dialog).not.toBeVisible();
	await trigger.click();
	await page.keyboard.press("Escape");
	await expect(dialog).not.toBeVisible();
	expect(disables).toHaveLength(0);
	await trigger.click();
	await dialog.getByRole("button", { name: "停用应用", exact: true }).click();
	await expect.poll(() => disables).toEqual([{ status: "disabled" }]);
	await expect(page.getByText("应用已停用")).toBeVisible();
	await expect(
		page.getByRole("heading", { name: application.name }),
	).toBeFocused();
});

// #2830 终验 V-21–V-23：应用摘要为 dl.facts 两列事实行（标签列 150px、13px），应用名与
// 「应用凭证元数据」为 17px / 650 / 1.4，说明与「应用 ID」13px，「停用应用」不带图标。
test("application summary follows the design facts, headings and plain disable button (V-21, V-22, V-23)", async ({
	page,
}, info) => {
	const mobile = info.project.name === "mobile";
	const errors = trackPageErrors(page);
	await fixture(page);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	const name = page.getByRole("heading", { name: application.name });
	await expect(name).toBeVisible();
	if (!mobile) await page.setViewportSize({ width: 1440, height: 900 });
	for (const heading of [
		name,
		page.getByRole("heading", { name: "应用凭证元数据" }),
	]) {
		await expect(heading).toHaveCSS("font-size", "17px");
		await expect(heading).toHaveCSS("font-weight", "650");
		await expect(heading).toHaveCSS("line-height", "23.8px");
	}
	await expect(page.getByText(/^应用 ID：/)).toHaveCSS("font-size", "13px");
	await expect(page.getByText(/^当前接口只返回元数据/)).toHaveCSS(
		"font-size",
		"13px",
	);
	const facts = page.locator("dl.application-facts");
	await expect(facts.locator("dt")).toHaveText([
		"负责人",
		"创建时间",
		"更新时间",
	]);
	await expect(facts).toHaveCSS("font-size", "13px");
	await expect(facts.locator("dd").first()).toHaveCSS("line-height", "21.45px");
	const columns = await facts.evaluate(
		(element) =>
			getComputedStyle(element).gridTemplateColumns.split(" ").length,
	);
	if (mobile) expect(columns).toBe(1);
	else {
		expect(
			await facts.evaluate(
				(element) =>
					getComputedStyle(element).gridTemplateColumns.split(" ")[0],
			),
		).toBe("150px");
		// 两列事实行：dt 与 dd 在同一行。
		const [dt, dd] = await Promise.all([
			facts.locator("dt").first().boundingBox(),
			facts.locator("dd").first().boundingBox(),
		]);
		expect(Math.abs((dt?.y ?? 0) - (dd?.y ?? 0))).toBeLessThanOrEqual(1);
	}
	const disable = page.getByRole("button", {
		name: `停用应用：${application.name}`,
	});
	await expect(disable.locator("svg")).toHaveCount(0);
	await expect(disable).toHaveCSS("border-top-width", "1px");
	// AC-2：同一页面没有同名按钮或链接，没有控制台错误与横向溢出。个人凭证与应用凭证的权限
	// 复选框选项相同，各自在「权限范围：个人凭证 / 应用凭证」命名分组内，由分组名区分。
	expect(await duplicateControlNames(page)).toEqual([]);
	for (const group of ["权限范围：个人凭证", "权限范围：应用凭证"])
		await expect(
			page.getByRole("group", { name: group, exact: true }),
		).toHaveCount(1);
	// E3-16：打开既有应用后，应用凭证表单的权限复选框名称带应用名（同 C2-19），与签发个人凭证区
	// 的同名复选框区分；整页（含复选框）没有同名控件。
	for (const label of [
		"读取 Agent",
		"使用 Agent",
		"管理 Agent",
		"创建 Agent",
	]) {
		await expect(
			page
				.getByRole("group", { name: "权限范围：应用凭证", exact: true })
				.getByRole("checkbox", {
					name: `${label}：${application.name}`,
					exact: true,
				}),
		).toHaveCount(1);
		await expect(
			page.getByRole("checkbox", { name: label, exact: true }),
		).toHaveCount(1);
	}
	await expectNoDuplicateControls(page, "API 凭证（打开既有应用）");
	await expectCleanPage(page, errors);
});

// #3179 G4-26：签发 / 登记轮换意图提交后，按钮在提交中用 aria-disabled 保持焦点，结果出现后焦点交给
// 「应用凭证结果」标题；全程不落到 body。键盘 Enter 与点击两种方式都覆盖，两个视口都运行。
for (const mode of ["keyboard", "click"] as const)
	test(`issuing an application credential by ${mode} keeps focus off the body (G4-26)`, async ({
		page,
	}, info) => {
		const errors = trackPageErrors(page);
		await page.setViewportSize(
			info.project.name === "mobile"
				? { width: 390, height: 844 }
				: { width: 1440, height: 900 },
		);
		const api = await fixture(page);
		await page.goto(
			`/my-settings/api-credentials?applicationId=${application.applicationId}`,
		);
		await page.getByLabel("接收主体 ID").fill("browser-recipient-1");
		const activeElement = () =>
			page.evaluate(() => {
				const active = document.activeElement;
				return !active || active === document.body
					? "body"
					: `${active.tagName.toLowerCase()}:${active.textContent?.trim()}`;
			});
		const submit = async (name: string) => {
			const button = page.getByRole("button", { name, exact: true });
			api.pauseCredential();
			if (mode === "keyboard") {
				await button.focus();
				await page.keyboard.press("Enter");
			} else await button.click();
			// 提交中：按钮改为「正在提交…」，aria-disabled 仍可聚焦，焦点留在按钮上。
			const pending = page.getByRole("button", {
				name: "正在提交…",
				exact: true,
			});
			await expect(pending).toBeFocused();
			await expect(pending).toHaveAttribute("aria-disabled", "true");
			// 提交中再按 Enter 不会发出第二个请求。
			await page.keyboard.press("Enter");
			api.releaseCredential();
			const heading = page
				.getByRole("region", { name: "应用凭证结果" })
				.getByRole("heading", { name: "应用凭证结果" });
			await expect(heading).toBeFocused();
			for (let sample = 0; sample < 5; sample += 1) {
				await page.waitForTimeout(300);
				expect(await activeElement()).toBe("h3:应用凭证结果");
			}
		};
		await submit("登记签发意图");
		expect(api.commands).toHaveLength(1);
		await page.getByRole("button", { name: "核对原交付状态" }).click();
		await page.getByRole("button", { name: "使用此凭证 ID 轮换" }).click();
		await submit("登记轮换意图");
		expect(api.commands).toHaveLength(2);
		expect(api.commands[1]?.body).toMatchObject({ operation: "rotate" });
		await expectCleanPage(page, errors);
		expect(await duplicateControlNames(page)).toEqual([]);
	});

// #3242 K7-02：「注册应用」进行中是可聚焦的禁用（aria-disabled），键盘 Enter 后挂起期间多次采样焦点
// 都在按钮上；注册成功后注册表单随状态切换卸载，焦点到新应用详情的应用名标题（D2-59）。
test("registering an application keeps focus on the pending button, then on the new application title (K7-02)", async ({
	page,
}, info) => {
	await page.setViewportSize(
		info.project.name === "mobile"
			? { width: 390, height: 844 }
			: { width: 1440, height: 900 },
	);
	const errors = trackPageErrors(page);
	await fixture(page);
	await page.route("**/api/v2/applications", (route) =>
		route.request().method() === "POST"
			? route.fulfill({
					status: 201,
					json: {
						metadata: {
							...application,
							applicationId: "application-registered",
							name: "Browser second service",
						},
						replayed: false,
					},
				})
			: route.fallback(),
	);
	const registering = await holdRequests(page, "POST", "/api/v2/applications");
	await page.goto("/my-settings/api-credentials");
	await page
		.getByLabel("应用名称", { exact: true })
		.fill("Browser second service");
	const register = await pinElement(
		page.getByRole("button", { name: "注册应用", exact: true }),
		"register-application",
	);
	await register.focus();
	await page.keyboard.press("Enter");
	await expect(register).toHaveText("正在注册…");
	await expectFocusableBusy(register, "注册应用");
	registering.release();
	await expect(page).toHaveURL(/applicationId=application-registered/);
	await expectFocusSettled(
		page.getByRole("heading", { level: 3, name: "Browser second service" }),
		"注册应用",
	);
	await expectCleanPage(page, errors);
});

// #3269 N8-3-09：「登记签发意图」失败的提示在「应用管理」分区顶部、按钮在表单底部：失败提示出现后
// 滚入视口（在吸顶顶栏之下）并接过焦点，不让焦点留在页底按钮上看不到原因。
test("a failed application credential issue brings its failure into view and focuses it (N8-3-09)", async ({
	page,
}, info) => {
	await page.setViewportSize(
		info.project.name === "mobile"
			? { width: 390, height: 844 }
			: { width: 1440, height: 900 },
	);
	const errors = trackPageErrors(page);
	await fixture(page);
	await page.route(
		/\/api\/v2\/applications\/[^/]+\/credential-material-deliveries$/,
		(route) =>
			route.request().method() === "POST"
				? route.fulfill({
						status: 503,
						json: {
							schemaVersion: 1,
							code: "DEPENDENCY_UNAVAILABLE",
							message: "Controlled credential failure",
							retryable: true,
							traceId: "browser-credential-failure",
						},
					})
				: route.fallback(),
	);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	await page.getByLabel("接收主体 ID").fill("browser-recipient-1");
	const issue = page.getByRole("button", { name: "登记签发意图", exact: true });
	await issue.focus();
	await page.keyboard.press("Enter");
	const section = page.getByRole("region", { name: "应用管理" });
	const failure = section.getByRole("alert").first();
	await expectFocusSettled(failure, "登记签发意图失败");
	const [box, topbar, height] = await Promise.all([
		failure.boundingBox(),
		page.locator(".platform-topbar").boundingBox(),
		page.evaluate(() => innerHeight),
	]);
	expect(box?.y ?? 0).toBeGreaterThanOrEqual(
		(topbar?.y ?? 0) + (topbar?.height ?? 0) - 0.5,
	);
	expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(height + 0.5);
	await expectCleanPage(page, errors);
	expect(await duplicateControlNames(page)).toEqual([]);
});

// #3329 N10-3-01：个人凭证列表与应用管理同时 503 时各有一个「重新加载」。可见文字都是「重新加载」，应用管理的
// 名称带分区名「重新加载：应用管理」（同 401 的「重新登录：应用管理」，D2-58 / N9-3-05），同页没有同名控件；
// 应用重读仍失败时焦点回到应用管理自己的按钮，不跳到个人凭证列表的按钮。
test("simultaneous 503 reads give the two 重新加载 buttons distinct names (N10-3-01)", async ({
	page,
}, info) => {
	await page.setViewportSize(
		info.project.name === "mobile"
			? { width: 390, height: 844 }
			: { width: 1440, height: 900 },
	);
	const errors = trackPageErrors(page);
	await fixture(page);
	const applicationPath = `/api/v2/applications/${application.applicationId}`;
	const unavailable = {
		status: 503,
		json: {
			schemaVersion: 1,
			code: "DEPENDENCY_UNAVAILABLE",
			message: "Controlled read failure",
			retryable: true,
			traceId: "browser-read-failure",
		},
	};
	await page.route(
		(url) =>
			url.pathname === "/api/v2/me/api-credentials" ||
			url.pathname === applicationPath,
		(route) =>
			route.request().method() === "GET"
				? route.fulfill(unavailable)
				: route.fallback(),
	);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	const main = page.locator("#main-content");
	const personal = main
		.getByRole("alert")
		.filter({ hasText: "暂时无法读取 API 凭证，请稍后重试。" });
	const section = main.getByRole("region", { name: "应用管理" });
	const applicationFailure = section
		.getByRole("alert")
		.filter({ hasText: "暂时无法读取应用，请稍后重试。" });
	await expect(personal).toBeVisible();
	await expect(applicationFailure).toBeVisible();
	const buttons = main.getByRole("button", { name: /^重新加载/ });
	await expect(buttons).toHaveCount(2);
	await expect(
		personal.getByRole("button", { name: "重新加载", exact: true }),
	).toHaveText("重新加载");
	const reload = applicationFailure.getByRole("button", {
		name: "重新加载：应用管理",
		exact: true,
	});
	await expect(reload).toHaveText("重新加载");
	await expectNoDuplicateControls(page, "API 凭证页两处同时 503（N10-3-01）");
	expect(await duplicateControlNames(page)).toEqual([]);

	// 应用重读仍失败：焦点回到同一分区的按钮（恢复 key 带分区名）。
	const pinned = await pinElement(reload, "reload-application-section");
	const reading = await holdRequests(page, "GET", applicationPath);
	await pinned.focus();
	await page.keyboard.press("Enter");
	await expectFocusableBusy(pinned, "重新加载：应用管理 读取中", [30, 150]);
	reading.release();
	await expect(pinned).not.toHaveAttribute("aria-disabled", "true");
	await expectFocusSettled(
		applicationFailure.getByRole("button", {
			name: "重新加载：应用管理",
			exact: true,
		}),
		"重新加载：应用管理 仍失败",
	);
	await expectCleanPage(page, errors);
	await info.attach("n10-3-01-both-503", {
		body: await page.screenshot({ fullPage: true }),
		contentType: "image/png",
	});
});

// #3269 N8-3-02：应用读取失败后的「重新加载」是 RecoveryButton。读取失败作为数据返回，重读期间提示保留、
// 按钮可聚焦地禁用，再次失败焦点留在按钮上；恢复后按钮卸载，本分区在页面底部，焦点交给「应用管理」
// 标题（不是页顶 h1）。
test("reloading the application hands focus to the 应用管理 heading and back on repeated failure (N8-3-02)", async ({
	page,
}, info) => {
	await page.setViewportSize(
		info.project.name === "mobile"
			? { width: 390, height: 844 }
			: { width: 1440, height: 900 },
	);
	const errors = trackPageErrors(page);
	await fixture(page);
	let failedReads = 2;
	const applicationPath = `/api/v2/applications/${application.applicationId}`;
	await page.route(
		(url) => url.pathname === applicationPath,
		(route) => {
			if (route.request().method() !== "GET" || failedReads === 0)
				return route.fallback();
			failedReads -= 1;
			return route.fulfill({
				status: 503,
				json: {
					schemaVersion: 1,
					code: "DEPENDENCY_UNAVAILABLE",
					message: "Controlled application failure",
					retryable: true,
					traceId: "browser-application-failure",
				},
			});
		},
	);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	const section = page.getByRole("region", { name: "应用管理" });
	const heading = section.getByRole("heading", { level: 2, name: "应用管理" });
	const failure = section
		.getByRole("alert")
		.filter({ hasText: "暂时无法读取应用，请稍后重试。" });
	await expect(failure).toBeVisible();
	const reload = await pinElement(
		failure.getByRole("button", { name: "重新加载" }),
		"reload-application",
	);
	let reading = await holdRequests(page, "GET", applicationPath);
	await reload.focus();
	await page.keyboard.press("Enter");
	await expectFocusableBusy(reload, "重新加载应用读取中");
	reading.release();
	await expect(reload).not.toHaveAttribute("aria-disabled", "true");
	await expect(failure).toBeVisible();
	await expectFocusSettled(reload, "重新加载应用仍失败");
	reading = await holdRequests(page, "GET", applicationPath);
	await page.keyboard.press("Enter");
	await expectFocusableBusy(reload, "重新加载应用恢复中");
	reading.release();
	await expect(
		section.getByRole("heading", { level: 3, name: application.name }),
	).toBeVisible();
	await expectFocusSettled(heading, "重新加载应用恢复后");
	await expectCleanPage(page, errors);
	expect(await duplicateControlNames(page)).toEqual([]);
});

// #3292 N9-3-06：「停用应用」确认弹窗取消或 Escape 后焦点回到触发按钮（同撤销凭证、禁用员工），
// 不到应用名标题；确认后停用中触发按钮是可聚焦的禁用（aria-disabled），成功后焦点到应用名标题。
test("disable application confirmation returns focus to its trigger and keeps it focusable while pending (N9-3-06)", async ({
	page,
}, info) => {
	const mobile = info.project.name === "mobile";
	if (!mobile) await page.setViewportSize({ width: 1440, height: 900 });
	const errors = trackPageErrors(page);
	await fixture(page);
	let disabled = false;
	await page.route(/\/api\/v2\/applications\/[^/]+$/, async (route) => {
		const request = route.request();
		if (request.method() === "PATCH") {
			disabled = true;
			return route.fulfill({ json: { ...application, status: "disabled" } });
		}
		if (disabled)
			return route.fulfill({ json: { ...application, status: "disabled" } });
		return route.fallback();
	});
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	const trigger = await pinElement(
		page.getByRole("button", {
			name: `停用应用：${application.name}`,
			exact: true,
		}),
		"disable-application",
	);
	const dialog = page.getByRole("dialog", { name: "停用这个应用？" });
	for (const close of ["取消", "Escape"] as const) {
		await trigger.focus();
		await page.keyboard.press("Enter");
		await expect(dialog).toBeVisible();
		if (close === "取消")
			await dialog.getByRole("button", { name: "取消" }).click();
		else await page.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
		await expectFocusSettled(trigger, `停用应用${close}后`, [50, 300, 1000]);
	}
	const hold = await holdRequests(
		page,
		"PATCH",
		`/api/v2/applications/${application.applicationId}`,
	);
	await page.keyboard.press("Enter");
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "停用应用", exact: true }).click();
	await expect.poll(() => hold.held()).toBe(1);
	await expect(trigger).toHaveAccessibleName(`正在停用…：${application.name}`);
	await expectFocusableBusy(trigger, "停用应用进行中");
	await info.attach("n9-3-06-disabling", {
		body: await page.screenshot(),
		contentType: "image/png",
	});
	hold.release();
	await expect(page.getByText("应用已停用")).toBeVisible();
	await expectFocusSettled(
		page.getByRole("heading", { name: application.name }),
		"停用成功后",
		[50, 300, 1000],
	);
	await expectCleanPage(page, errors);
});

// #3388 N13-03：打开既有应用后地址带 ?applicationId=，个人凭证读取失败，按「重新加载」（读取挂起、可聚焦地禁用）
// 后浏览器后退到不带应用的地址：同一页面、个人凭证分区不变，焦点仍在按钮上。读取成功、按钮卸载后焦点
// 到 h1「API 凭证」，仍失败时留在按钮上，都不落到 body。两视口一致。
for (const outcome of ["recovers", "fails again"] as const)
	test(`going back from ?applicationId= while reloading personal credentials keeps the same-page handoff (${outcome}, #3388 N13-03)`, async ({
		page,
	}, info) => {
		await page.setViewportSize(
			info.project.name === "mobile"
				? { width: 390, height: 844 }
				: { width: 1440, height: 900 },
		);
		const errors = trackPageErrors(page);
		await fixture(page);
		let failing = true;
		await page.route(
			(url) => url.pathname === "/api/v2/me/api-credentials",
			(route) =>
				route.request().method() === "GET" && failing
					? route.fulfill({
							status: 503,
							json: {
								schemaVersion: 1,
								code: "DEPENDENCY_UNAVAILABLE",
								message: "Controlled read failure",
								retryable: true,
								traceId: "browser-personal-failure",
							},
						})
					: route.fallback(),
		);
		await page.goto("/my-settings/api-credentials");
		const main = page.locator("#main-content");
		const personal = main
			.getByRole("alert")
			.filter({ hasText: "暂时无法读取 API 凭证，请稍后重试。" });
		await expect(personal).toBeVisible();
		const input = page.getByLabel("既有应用 ID");
		await input.fill(application.applicationId);
		await input.press("Enter");
		await expect(page).toHaveURL(
			new RegExp(`applicationId=${application.applicationId}`),
		);
		await expect(
			page.getByRole("heading", { name: application.name }),
		).toBeVisible();
		const reload = personal.getByRole("button", {
			name: "重新加载",
			exact: true,
		});
		if (outcome === "recovers") failing = false;
		const reading = await holdRequests(
			page,
			"GET",
			"/api/v2/me/api-credentials",
		);
		await reload.focus();
		await page.keyboard.press("Enter");
		await expect.poll(() => reading.held()).toBe(1);
		await expectFocusableBusy(reload, "个人凭证重新加载读取中", [30, 150]);
		await page.goBack();
		await expect(page).toHaveURL(/\/my-settings\/api-credentials$/);
		await expectFocusableBusy(reload, "后退只改查询串后", [30, 150]);
		reading.release();
		if (outcome === "recovers") {
			await expect(personal).toHaveCount(0);
			await expectFocusSettled(
				main.getByRole("heading", { level: 1, name: "API 凭证" }),
				"后退后个人凭证恢复",
				[50, 300, 1000, 2000],
			);
		} else {
			await expect(reload).toHaveAttribute("aria-disabled", "false");
			await expectFocusSettled(
				reload,
				"后退后个人凭证仍失败",
				[50, 300, 1000, 2000],
			);
		}
		await expectNoDuplicateControls(page, `API 凭证（后退，${outcome}）`);
		await expectCleanPage(page, errors);
	});
// #3419 N14-09（N14-3-02 ②）：「停用这个应用？」确认弹窗打开时，回到标签页的应用读取读到登录失效（401）：应用管理
// 换成「登录状态已失效」与「重新登录」，弹窗随之卸载，finalFocus 指向的「停用应用：{应用名}」已不在文档。焦点交给
// h1「API 凭证」，不落到 body、不滚动页面。先覆盖挂起、可重试失败与恢复（弹窗保留），两视口一致。
test("a disable confirmation removed by a background 401 hands focus to the h1 (#3419 N14-09)", async ({
	page,
}, info) => {
	const mobile = info.project.name === "mobile";
	await page.setViewportSize(
		mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
	);
	const errors = trackPageErrors(page);
	await fixture(page);
	// 列表读取的 staleTime 为 15 秒：每次回到标签页之前让上一次结果过期。
	await page.clock.install();
	const stale = () => page.clock.fastForward(16_000);
	await page.goto(
		`/my-settings/api-credentials?applicationId=${application.applicationId}`,
	);
	const trigger = page.getByRole("button", {
		name: `停用应用：${application.name}`,
		exact: true,
	});
	await trigger.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog", { name: "停用这个应用？" });
	await expect(dialog).toBeFocused();
	const read = `/api/v2/applications/${application.applicationId}`;
	await expectBackgroundRereadKeeps(page, {
		path: read,
		focus: dialog,
		beforeReread: stale,
		context: "停用应用确认",
		expectKept: async () => {
			await expect(dialog).toBeVisible();
		},
	});
	const main = page.locator("#main-content");
	await expectFatalRereadHandsFocus(page, {
		path: read,
		status: 401,
		focus: dialog,
		beforeReread: stale,
		target: main.getByRole("heading", { level: 1, name: "API 凭证" }),
		context: "停用应用确认",
		expectReplaced: async () => {
			await expect(
				main.getByText("登录状态已失效，请重新登录后再试。"),
			).toBeVisible();
			await expect(dialog).toHaveCount(0);
			await expect(trigger).toHaveCount(0);
		},
	});
	await expectNoDuplicateControls(page, "应用管理（#3419 N14-09）");
	await expectCleanPage(page, errors);
});
