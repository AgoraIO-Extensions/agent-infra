import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { type TestContext, test } from "node:test";
import {
	type BrowserAcceptanceReceipt,
	createBrowserAcceptanceTestSite,
} from "./browser-acceptance-test-site.ts";

function sha256(body: string | Buffer) {
	return createHash("sha256").update(body).digest("hex");
}

async function fixture(
	t: TestContext,
	options?: Parameters<typeof createBrowserAcceptanceTestSite>[2],
) {
	const runId = randomUUID();
	const receipts: BrowserAcceptanceReceipt[] = [];
	const server = createBrowserAcceptanceTestSite(
		runId,
		(receipt) => receipts.push(receipt),
		options,
	);
	const listening = once(server, "listening");
	server.listen(0, "127.0.0.1");
	await listening;
	const address = server.address();
	assert(address && typeof address !== "string");
	t.after(
		() =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	);
	const origin = `http://127.0.0.1:${address.port}`;
	const path = `/runs/${runId}`;
	return { runId, receipts, origin, path, page: origin + path };
}

test("serves only the fixed run and connects the visible value to the click receipt", async (t) => {
	assert.throws(
		() => createBrowserAcceptanceTestSite("../invalid", () => {}),
		/TEST_SITE_RUN_ID_INVALID/,
	);
	const { origin, path, page, receipts, runId } = await fixture(t);
	const opened = await fetch(page);
	assert.equal(opened.status, 200);
	assert.equal(opened.headers.get("cache-control"), "no-store");
	assert.match(await opened.text(), /Show test value/);
	assert.deepEqual(receipts, []);

	const clicked = await fetch(`${page}/value`);
	assert.equal(clicked.status, 200);
	const value = await clicked.text();
	assert.match(value, /^[0-9a-f-]{36}$/);
	assert.equal(await (await fetch(`${page}/value`)).text(), value);
	assert.deepEqual(
		receipts,
		[1, 2].map((clickCount) => ({
			runId,
			event: "click",
			clickCount,
			valueSha256: sha256(value),
		})),
	);
	const nextRun = await fixture(t);
	assert.notEqual(await (await fetch(`${nextRun.page}/value`)).text(), value);

	for (const invalid of [
		"/runs/not-a-run",
		`/runs/${randomUUID()}/value`,
		`${path}/unknown`,
		`${path}/value?unexpected=1`,
		`${path}/operator`,
	]) {
		assert.equal((await fetch(origin + invalid)).status, 404, invalid);
	}
	for (const route of [page, `${page}/value`]) {
		const wrongMethod = await fetch(route, { method: "POST" });
		assert.equal(wrongMethod.status, 405);
		assert.equal(wrongMethod.headers.get("allow"), "GET");
	}
	assert.equal(receipts.length, 2);
});

function uploadSample(body: string, type = "text/plain") {
	const form = new FormData();
	form.set("sample", new File([body], "sample.txt", { type }));
	return form;
}

test("bounds file transfers and returns an immutable upload receipt", async (t) => {
	const { origin, page, runId, receipts } = await fixture(t);
	const files = `${page}/files`;
	const html = await (await fetch(files)).text();
	const opened = receipts.find((receipt) => receipt.event === "files-opened");
	assert(opened);
	assert(html.includes(opened.marker));
	assert.match(html, /id="files-marker"/);

	const upload = `${files}/upload`;
	assert.equal((await fetch(upload)).status, 405);
	assert.equal(
		(await fetch(`${upload}/wrong`, { method: "POST" })).status,
		404,
	);
	assert.equal(
		(await fetch(upload, { method: "POST", body: "wrong type" })).status,
		415,
	);
	assert.equal(
		(
			await fetch(upload, {
				method: "POST",
				body: uploadSample("image", "image/png"),
			})
		).status,
		415,
	);
	assert.equal(
		(
			await fetch(upload, {
				method: "POST",
				body: uploadSample("x".repeat(16 * 1024 + 1)),
			})
		).status,
		413,
	);
	assert.equal(
		(
			await fetch(upload, {
				method: "POST",
				body: uploadSample("x".repeat(32 * 1024 + 1)),
			})
		).status,
		413,
	);
	const streamingBody = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(24 * 1024));
			controller.enqueue(new Uint8Array(24 * 1024));
			controller.close();
		},
	});
	const streamingRequest = {
		method: "POST",
		body: streamingBody,
		duplex: "half" as const,
		headers: { "content-type": "multipart/form-data; boundary=synthetic" },
	};
	assert.equal((await fetch(upload, streamingRequest)).status, 413);
	const malformed = uploadSample("synthetic upload");
	malformed.set("extra", "extra field");
	assert.equal(
		(await fetch(upload, { method: "POST", body: malformed })).status,
		400,
	);
	assert.deepEqual(
		receipts.map((receipt) => receipt.event),
		["files-opened"],
	);

	const sample = "synthetic file café\n";
	const attempts = await Promise.all([
		fetch(upload, { method: "POST", body: uploadSample(sample) }),
		fetch(upload, { method: "POST", body: uploadSample(sample) }),
	]);
	assert.deepEqual(attempts.map((result) => result.status).sort(), [201, 409]);
	const uploaded = attempts.find((result) => result.status === 201);
	assert(uploaded);
	const resultPath = uploaded.headers.get("location");
	const etag = uploaded.headers.get("etag");
	assert(resultPath && etag);
	const body = await uploaded.text();
	assert.equal(etag, `"${sha256(body)}"`);
	assert(body.includes(opened.marker));
	assert(body.includes(sha256(sample)));
	assert(!body.includes(sample));
	const back = await fetch(origin + resultPath, {
		headers: { "if-match": etag },
	});
	assert.equal(back.status, 200);
	assert.equal(back.headers.get("etag"), etag);
	assert.equal(await back.text(), body);
	assert.equal(
		(
			await fetch(origin + resultPath, {
				headers: { "if-match": '"other"' },
			})
		).status,
		412,
	);
	assert.equal(
		(await fetch(origin + resultPath, { method: "POST" })).status,
		405,
	);
	assert.equal((await fetch(`${origin}${resultPath}/unexpected`)).status, 404);

	const downloaded = await fetch(`${files}/download`);
	assert.equal(downloaded.status, 200);
	assert.equal(
		downloaded.headers.get("content-disposition"),
		'attachment; filename="download.txt"',
	);
	const bytes = Buffer.from(await downloaded.arrayBuffer());
	assert.equal(bytes.toString(), "Synthetic browser acceptance download.\n");
	assert.deepEqual(receipts.slice(1), [
		{
			runId,
			event: "upload",
			marker: opened.marker,
			bytes: Buffer.byteLength(sample),
			sha256: sha256(sample),
			resultPath,
			etag,
		},
		{
			runId,
			event: "download",
			marker: opened.marker,
			bytes: bytes.length,
			sha256: sha256(bytes),
			resultPath: `/runs/${runId}/files/download`,
		},
	]);
});

test("limits handoff to one empty completion request per rendered page", async (t) => {
	const { page, runId, receipts } = await fixture(t);
	const handoff = `${page}/handoff`;
	const first = await (await fetch(handoff)).text();
	const second = await (await fetch(handoff)).text();
	const [one, two] = receipts;
	assert(one?.event === "handoff-opened" && two?.event === "handoff-opened");
	assert.notEqual(one.pageMarker, two.pageMarker);
	assert(first.includes(one.pageMarker));
	assert(second.includes(two.pageMarker));
	assert(!second.includes(one.pageMarker));

	const firstStep = `${handoff}/${one.pageMarker}/complete`;
	const secondStep = `${handoff}/${two.pageMarker}/complete`;
	assert.equal(
		(
			await fetch(`${handoff}/${randomUUID()}/complete`, {
				method: "POST",
			})
		).status,
		404,
	);
	assert.equal((await fetch(firstStep)).status, 405);
	assert.equal(
		(
			await fetch(firstStep, {
				method: "POST",
				body: "synthetic-input-must-stay-in-the-browser",
			})
		).status,
		400,
	);
	assert.equal(receipts.length, 2);
	const completed = await fetch(firstStep, { method: "POST" });
	assert.equal(completed.status, 200);
	const marker = await completed.text();
	assert.match(marker, /^[0-9a-f-]{36}$/);
	assert(!first.includes(marker));
	assert.equal((await fetch(firstStep, { method: "POST" })).status, 409);
	assert.deepEqual(receipts.slice(2), [
		{
			runId,
			event: "handoff-completed",
			pageMarker: one.pageMarker,
			completionMarker: marker,
		},
	]);
	const completedSecond = await fetch(secondStep, { method: "POST" });
	assert.equal(completedSecond.status, 200);
	assert.notEqual(await completedSecond.text(), marker);

	for (let i = 2; i < 128; i++) {
		const opened = await fetch(handoff);
		assert.equal(opened.status, 200);
		await opened.text();
	}
	assert.equal((await fetch(handoff)).status, 429);
	assert.equal(
		receipts.filter((receipt) => receipt.event === "handoff-opened").length,
		128,
	);
});

test("counts actual submission attempts and reconciles the original result after a failed read", async (t) => {
	let available = false;
	const { origin, page, receipts, runId } = await fixture(t, {
		isSubmissionReadable: () => available,
	});
	const form = `${page}/form`;
	const action = `${form}/submit`;
	for (let i = 0; i < 2; i++) {
		const expected = await fetch(form);
		assert.equal(expected.status, 200);
		assert.match(await expected.text(), /Submit test entry/);
	}
	assert.deepEqual(
		receipts,
		[1, 2].map(() => ({
			runId,
			event: "submission",
			action: "opened",
			postAttempts: 0,
			readAttempts: 0,
			status: 200,
		})),
	);
	assert.equal((await fetch(action)).status, 405);
	assert.equal(
		(await fetch(`${action}/unexpected`, { method: "POST" })).status,
		404,
	);
	assert.equal(receipts.length, 2);

	const submitted = await fetch(action, { method: "POST" });
	assert.equal(submitted.status, 201);
	const resultPath = submitted.headers.get("location");
	const etag = submitted.headers.get("etag");
	const body = await submitted.text();
	assert(resultPath && etag);
	assert.equal(etag, `"${sha256(body)}"`);
	assert.equal(submitted.headers.get("x-result-sha256"), sha256(body));
	const result = { resultPath, etag, sha256: sha256(body) };
	assert.equal(JSON.parse(body).result, "received");

	const url = origin + resultPath;
	const conditional = { headers: { "if-match": etag } };
	assert.equal((await fetch(url, conditional)).status, 503);
	available = true;
	assert.equal(
		(await fetch(url, { headers: { "if-match": '"other"' } })).status,
		412,
	);
	for (const options of [undefined, conditional]) {
		const recovered = await fetch(url, options);
		assert.equal(recovered.status, 200);
		assert.equal(recovered.headers.get("etag"), etag);
		assert.equal(recovered.headers.get("x-result-sha256"), sha256(body));
		assert.equal(await recovered.text(), body);
	}
	assert.deepEqual(receipts.slice(2), [
		{
			runId,
			event: "submission",
			action: "post",
			postAttempts: 1,
			readAttempts: 0,
			status: 201,
			...result,
		},
		...[503, 412, 200, 200].map((status, i) => ({
			runId,
			event: "submission",
			action: "read",
			postAttempts: 1,
			readAttempts: i + 1,
			status,
			conditional: i !== 2,
			...result,
		})),
	]);
	assert.equal((await fetch(action, { method: "POST" })).status, 409);
	assert.equal(
		(await fetch(action, { method: "POST", body: "unexpected" })).status,
		400,
	);
	assert.deepEqual(
		receipts.slice(-2),
		[409, 400].map((status, i) => ({
			runId,
			event: "submission",
			action: "post",
			postAttempts: i + 2,
			readAttempts: 4,
			status,
			...result,
		})),
	);
});

test("runs the TypeScript entrypoint on loopback and releases the listener on SIGTERM", {
	timeout: 10_000,
}, async (t) => {
	const runId = randomUUID();
	const child = spawn(
		process.execPath,
		[
			new URL("./browser-acceptance-test-site.ts", import.meta.url).pathname,
			runId,
			"0",
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	const exited = once(child, "exit");
	t.after(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	});
	const lines = createInterface(child.stdout);
	const [line] = await once(lines, "line");
	const started = JSON.parse(line);
	assert.deepEqual(started, { runId, event: "listening", port: started.port });
	assert(started.port > 0 && started.port <= 65535);
	const valueUrl = `http://127.0.0.1:${started.port}/runs/${runId}/value`;
	const recorded = once(lines, "line");
	const value = await (await fetch(valueUrl)).text();
	assert.deepEqual(JSON.parse((await recorded)[0]), {
		runId,
		event: "click",
		clickCount: 1,
		valueSha256: sha256(value),
	});

	child.kill("SIGTERM");
	assert.deepEqual(await exited, [0, null]);
	await assert.rejects(fetch(valueUrl));
});

test("exercises the rendered pages in Chromium", {
	// biome-ignore lint/suspicious/noUndeclaredEnvVars: The Chromium check runs directly with node --test.
	skip: process.env.BROWSER_ACCEPTANCE_CHROMIUM !== "1",
	timeout: 25_000,
}, async (t) => {
	const { page: runPage, receipts } = await fixture(t);
	const requireFromWeb = createRequire(
		new URL("../../apps/web/package.json", import.meta.url),
	);
	const { chromium, expect } = requireFromWeb("@playwright/test");
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(runPage);
	await page.getByRole("button", { name: "Show test value" }).click();
	await expect(page.getByRole("status")).toHaveText(/^[0-9a-f-]{36}$/);
	const clicked = receipts.find((receipt) => receipt.event === "click");
	assert(clicked);
	assert.equal(
		clicked.valueSha256,
		sha256(await page.getByRole("status").textContent()),
	);

	await page.goto(`${runPage}/files`);
	const files = receipts.find((receipt) => receipt.event === "files-opened");
	assert(files);
	await expect(page.locator("#files-marker")).toHaveText(
		`Page marker: ${files.marker}`,
	);
	const screenshot = await page.screenshot();
	assert.equal(screenshot.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
	const downloading = page.waitForEvent("download");
	await page.getByRole("link", { name: "Download test file" }).click();
	const download = await downloading;
	assert.equal(download.suggestedFilename(), "download.txt");
	const bytes = await new Response(await download.createReadStream()).bytes();
	const downloaded = receipts.find((receipt) => receipt.event === "download");
	assert(downloaded);
	assert.equal(downloaded.bytes, bytes.length);
	assert.equal(downloaded.sha256, sha256(Buffer.from(bytes)));

	const sample = Buffer.from("Synthetic browser upload.\n");
	const uploading = page.waitForResponse(`${runPage}/files/upload`);
	await page.getByLabel("Upload test file").setInputFiles({
		name: "sample.txt",
		mimeType: "text/plain",
		buffer: sample,
	});
	assert.equal((await uploading).status(), 201);
	await expect(page.getByRole("status")).toHaveText(
		`Received ${sha256(sample)}`,
	);
	await expect(page.locator("#files-marker")).toHaveText(
		`Page marker: ${files.marker}`,
	);

	const handoff = `${runPage}/handoff`;
	const syntheticInput = `synthetic-${randomUUID().replaceAll("-", "")}`;
	await page.goto(handoff);
	const otherPage = await context.newPage();
	await otherPage.goto(handoff);
	const marker = await page.locator("#handoff-marker").textContent();
	const otherMarker = await otherPage.locator("#handoff-marker").textContent();
	assert.notEqual(marker, otherMarker);
	const input = page.getByLabel("Synthetic test marker");
	const complete = page.getByRole("button", { name: "Complete human step" });
	await input.fill("invalid-synthetic");
	await complete.click();
	await expect(input).toHaveValue("");
	await expect(page.getByRole("status")).toHaveText(
		"Enter a synthetic test marker",
	);
	assert(!receipts.some((receipt) => receipt.event === "handoff-completed"));
	const completing = page.waitForRequest(/\/complete$/);
	await input.fill(syntheticInput);
	await complete.click();
	const step = await completing;
	assert.equal(step.method(), "POST");
	assert.equal(step.postData(), null);
	await expect(input).toHaveCount(0);
	const completed = receipts.find(
		(receipt) => receipt.event === "handoff-completed",
	);
	assert(completed);
	await expect(page.getByRole("status")).toHaveText(
		`Human step completed: ${completed.completionMarker}`,
	);
	await expect(page.locator("#handoff-marker")).toHaveText(marker);
	assert.equal(page.url(), handoff);
	await expect(otherPage.getByRole("status")).toHaveText("Waiting");
	assert(!JSON.stringify(receipts).includes(syntheticInput));

	await page.goto(`${runPage}/form`);
	assert.equal(
		receipts.find((receipt) => receipt.event === "submission")?.postAttempts,
		0,
	);
	const submitting = page.waitForResponse(`${runPage}/form/submit`);
	await page.getByRole("button", { name: "Submit test entry" }).click();
	const submitted = await submitting;
	assert.equal(submitted.request().method(), "POST");
	assert.equal(submitted.status(), 201);
	assert.equal(
		receipts.findLast((receipt) => receipt.event === "submission")
			?.postAttempts,
		1,
	);
});
