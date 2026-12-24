import { EvaluationDatasetPageV1Schema } from "@agent-infra/contracts/pilot";
import { expect, type Request, test } from "@playwright/test";

// 只计入页面也能解析的成功列表。错误或缺项不能当作空列表。
function listItemCount(status: number, body: Buffer) {
	if (status !== 200) return null;
	try {
		const page = EvaluationDatasetPageV1Schema.safeParse(
			JSON.parse(body.toString("utf8")),
		);
		return page.success ? page.data.items.length : null;
	} catch {
		return null;
	}
}

test("uses the real API, PostgreSQL and S3 for explicit grants, import, revoke and deletion", async ({
	page,
	context,
}, info) => {
	test.setTimeout(120000);
	const supportUrl = new URL(
		"../../platform-api/src/evaluation-data.browser-test-support.ts",
		import.meta.url,
	).href;
	const support = (await import(supportUrl)) as {
		startEvaluationBrowserFixture(): Promise<{
			origin: string;
			close(): Promise<void>;
		}>;
	};
	const fixture = await support.startEvaluationBrowserFixture();
	try {
		await context.addCookies([
			{
				name: "session",
				value: "browser-admin",
				domain: "127.0.0.1",
				path: "/",
			},
		]);
		// 评测集和实验面板可同时读列表。按请求分别记录，缺少的阶段只表示失败时尚未观察到。
		const reads = new Map<
			Request,
			{
				sequence: number;
				requestMs: number;
				forwardMs?: number;
				responseMs?: number;
				status?: number;
				itemCount?: number | null;
				fulfilledMs?: number;
				finishedMs?: number;
				failedMs?: number;
			}
		>();
		const start = performance.now();
		const elapsed = () => Math.round(performance.now() - start);
		const requested = (request: Request) => {
			if (
				request.method() === "GET" &&
				URL.parse(request.url())?.pathname === "/api/v2/evaluation/datasets"
			)
				reads.set(request, { sequence: reads.size + 1, requestMs: elapsed() });
		};
		const finished = (request: Request) => {
			const read = reads.get(request);
			if (read) read.finishedMs = elapsed();
		};
		const failed = (request: Request) => {
			const read = reads.get(request);
			if (read) read.failedMs = elapsed();
		};
		await page.route("**/api/**", async (route) => {
			const incoming = route.request();
			const url = new URL(incoming.url());
			const read = reads.get(incoming);
			if (read) read.forwardMs = elapsed();
			const response = await fetch(
				`${fixture.origin}${url.pathname}${url.search}`,
				{
					method: incoming.method(),
					headers: incoming.headers(),
					...(incoming.postDataBuffer()
						? { body: new Uint8Array(incoming.postDataBuffer() ?? []) }
						: {}),
					redirect: "manual",
				},
			);
			if (read) {
				read.responseMs = elapsed();
				read.status = response.status;
			}
			const reply = {
				status: response.status,
				headers: Object.fromEntries(response.headers),
				body: Buffer.from(await response.arrayBuffer()),
			};
			const delivery = route.fulfill(reply);
			if (read) read.itemCount = listItemCount(reply.status, reply.body);
			await delivery;
			if (read) read.fulfilledMs = elapsed();
		});
		page.on("request", requested);
		page.on("requestfinished", finished);
		page.on("requestfailed", failed);
		let assertionStartMs: number | null = null;
		try {
			await page.goto("/eval");
			assertionStartMs = elapsed();
			await expect(page.getByText("当前没有可见评测集。")).toBeVisible();
		} catch (error) {
			try {
				await info.attach("evaluation-data-initial-list", {
					contentType: "application/json",
					body: JSON.stringify({
						assertion: assertionStartMs === null ? "not_started" : "failed",
						assertionStartMs,
						failureMs: elapsed(),
						reads: [...reads.values()],
					}),
				});
			} catch {
				// 附件失败时仍保留原始导航或断言异常。
			}
			throw error;
		} finally {
			page.off("request", requested);
			page.off("requestfinished", finished);
			page.off("requestfailed", failed);
			reads.clear();
		}
		await page
			.getByLabel("评测集名称", { exact: true })
			.fill("Browser data fixture");
		await page.getByLabel("部署批准的范围").fill("test");
		await page.getByRole("button", { name: "创建空评测集" }).click();
		await page.getByRole("button", { name: "预留新版本" }).click();
		await page.getByRole("button", { name: "选择此版本" }).click();
		await page.getByRole("button", { name: "选择当前用户" }).click();
		await page
			.getByLabel("授权到期时间（UTC ISO）")
			.fill(new Date(Date.now() + 300000).toISOString());
		await page.getByRole("button", { name: "显式授予用途权限" }).click();
		const content = {
			schemaVersion: 1,
			provenance: { approvalId: "browser-synthetic" },
			samples: [
				{
					id: "s",
					input: "SYNTHETIC-BROWSER-CONTENT",
					context: null,
					taskType: "answer",
					expectedResult: null,
				},
			],
			rubric: [{ id: "r", description: "Synthetic rubric" }],
		};
		await page
			.getByLabel("获准的样本与判定标准 JSON")
			.fill(JSON.stringify(content));
		await page.getByRole("button", { name: "导入所选版本" }).click();
		await page.getByRole("button", { name: "读取内容" }).click();
		await expect(page.locator("pre")).toContainText(
			"SYNTHETIC-BROWSER-CONTENT",
		);
		await page.getByRole("button", { name: "撤销授权" }).click();
		await expect(page.locator("pre")).toHaveCount(0);
		await page.getByRole("button", { name: "读取内容" }).click();
		await expect(page.getByText("内容不可用或用途授权已撤销。")).toBeVisible();
		await page.getByRole("button", { name: "显式授予用途权限" }).click();
		await page.getByRole("button", { name: "删除内容" }).click();
		await expect(page.getByRole("button", { name: "确认删除" })).toBeVisible();
		await page.getByRole("button", { name: "确认删除" }).click();
		await expect(page.getByRole("button", { name: "读取内容" })).toBeDisabled();
	} finally {
		try {
			if (!page.isClosed()) await page.goto("about:blank");
		} finally {
			try {
				await page.unrouteAll({ behavior: "ignoreErrors" });
			} finally {
				await fixture.close();
			}
		}
	}
});
