import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { browserJourneys } from "../deploy/ack/acceptance-browser-journeys.ts";
import { acceptanceCancellation } from "../deploy/ack/acceptance-lifecycle.ts";
import { signInEmployee } from "../deploy/ack/oidc-acceptance.ts";

const origin = "https://synthetic.invalid";
const worktree = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(
	new URL("../apps/web/package.json", import.meta.url),
);
const { chromium, expect } = require("@playwright/test");
const ids = ["codex", "claude", "opencode", "pi"];
const fixtureUser = "fixture-owner";
const syntheticPrivate = "SYNTHETIC_COOKIE_OR_RESPONSE";
const rows = (ids) =>
	Object.fromEntries(
		ids.map((id) => [id, { passed: true, agentId: `agent/${id}` }]),
	);
const options = (results, evidence, overrides = {}) => ({
	results,
	evidence,
	worktree,
	origin,
	owner: {
		raw: `synthetic=${syntheticPrivate}; SameSite=Strict`,
		address: "127.0.0.1",
	},
	cancellation: acceptanceCancellation(),
	...overrides,
});

function html(agent, fault, foreignOrigin) {
	return `<meta charset="utf-8"><textarea aria-label="消息"></textarea><button>发送</button>
		<div id="answers">${fault === "stale" ? '<article class="assistant-markdown">READY</article>' : ""}</div>
		<script>
		const agent = ${JSON.stringify(agent)}, fault = ${JSON.stringify(fault)};
		const button = document.querySelector("button");
		button.onclick = async () => {
			const create = () => fetch("/api/v1/agents/" + encodeURIComponent(agent) + "/conversations", {
				method: "POST", body: JSON.stringify({schemaVersion:1})
			});
			const response = await create();
			const {conversationId} = await response.json();
			const prefix = fault === "foreign-submit" ? ${JSON.stringify(foreignOrigin)} : "";
			const target = fault === "mismatch" ? "wrong" : conversationId;
			const send = () => fetch(prefix + "/api/v1/conversations/" + target + "/messages", {
				method:"POST", body:JSON.stringify({schemaVersion:1,text:document.querySelector("textarea").value})
			});
			if (fault === "double") await Promise.all([send(), send()]); else await send();
			history.pushState({}, "", "/chat/" + encodeURIComponent(agent) + "/" + conversationId);
			document.querySelector("#answers").innerHTML = '<article class="assistant-markdown">READY</article>';
		};
		</script>`;
}

function fixture(t, actual, fault, foreignOrigin) {
	const trace = [];
	const contexts = [];
	const close = [];
	const issued = Promise.withResolvers();
	const pause = Promise.withResolvers();
	const launch = async () => ({
		async newContext(options) {
			assert.equal(options.serviceWorkers, "block");
			const context = await actual.newContext(options);
			contexts.push(context);
			await context.route("**/*", async (route) => {
				const request = route.request();
				const url = new URL(request.url());
				const path = url.pathname;
				if (url.origin !== origin) {
					trace.push("foreign");
					return route.abort();
				}
				if (path.startsWith("/agents/")) {
					trace.push("page");
					if (fault === "foreign-navigation")
						return route.fulfill({
							status: 302,
							headers: { location: `${foreignOrigin}/untrusted` },
						});
					return route.fulfill({
						contentType: "text/html; charset=utf-8",
						body: html(
							decodeURIComponent(path.split("/")[2]),
							fault,
							foreignOrigin,
						),
					});
				}
				if (path.startsWith("/api/v1/agents/")) {
					trace.push("create");
					const agentId = decodeURIComponent(path.split("/")[4]);
					if (fault === "cancel-create") {
						issued.resolve();
						await pause.promise;
					}
					return route
						.fulfill({
							status: fault === "create-denied" ? 403 : 201,
							json: {
								conversationId: "same",
								agentId: fault === "wrong-agent" ? "other" : agentId,
								message: syntheticPrivate,
							},
						})
						.catch(() => undefined);
				}
				if (path.endsWith("/messages")) {
					trace.push(path.includes("/same/") ? "submit" : "unrelated");
					if (fault === "redirect-submit" && path.includes("/same/")) {
						return route.fulfill({
							status: 307,
							headers: {
								location: `${origin}/api/v1/conversations/wrong/messages`,
							},
						});
					}
					return route.fulfill({
						status: fault === "denied" ? 403 : 202,
						json: { executionId: "the-execution", message: syntheticPrivate },
					});
				}
				if (path === "/api/v2/conversations/same") {
					trace.push("read");
					const previous = fault === "wrong-execution";
					const referer = request.headers().referer;
					const agentId = decodeURIComponent(
						new URL(referer).pathname.split("/")[2],
					);
					return route.fulfill({
						json: {
							conversation: { agentId, conversationId: "same" },
							messages: [
								{
									role: "assistant",
									executionId: "old",
									status: "completed",
									text: "READY",
								},
								{
									role: "assistant",
									executionId: "the-execution",
									status: "completed",
									text: previous ? "wrong" : "READY",
								},
							],
						},
					});
				}
				return route.abort();
			});
			return context;
		},
		async close() {
			close.push("owned");
			await Promise.all(contexts.map((context) => context.close()));
		},
	});
	t.after(async () => {
		pause.resolve();
		await Promise.all(contexts.map((context) => context.close()));
	});
	return {
		trace,
		close,
		contexts,
		issued,
		pause,
		playwright: { expect, chromium: { launch } },
	};
}

async function verifiedEmployee(
	f,
	{ name = "owner", userId = fixtureUser } = {},
) {
	const browser = await f.playwright.chromium.launch();
	const context = await browser.newContext({
		viewport: { width: 1440, height: 1000 },
		serviceWorkers: "block",
	});
	// Existing OIDC pages belong to the caller. Only the login exchange is synthetic.
	await context.newPage();
	await context.newPage();
	const popup = Promise.withResolvers();
	const loginPage = {
		bringToFront: async () => {},
		goto: async (url) => assert.equal(url, `${origin}/auth/oidc/login`),
		waitForURL: async (check) => assert.equal(check(new URL(origin)), true),
		waitForEvent: (_event, { predicate }) =>
			popup.promise.then((page) => {
				assert.equal(predicate(page), true);
				return page;
			}),
		evaluate: async (_fn, { document }) =>
			popup.resolve({
				url: () => document,
				evaluate: async (_fn, options) =>
					!options.url
						? options.document === document
						: {
								status: 200,
								json: { user: { userId } },
							},
			}),
	};
	let login = true;
	return signInEmployee({
		chromium: {
			launch: async () => ({
				newContext: async () => ({
					newPage: async () => {
						if (!login) return context.newPage();
						login = false;
						return loginPage;
					},
					newCDPSession: (page) => context.newCDPSession(page),
				}),
				close: browser.close,
			}),
		},
		origin,
		name,
		expectedUserId: userId,
		address: "127.0.0.1",
		browsers: [],
	});
}

test("API rejection and unsafe evidence or template stop before browser launch", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-browser-no-page-"));
	t.after(() =>
		import("node:fs/promises").then(({ rm }) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
	let launches = 0;
	const playwright = {
		expect,
		chromium: {
			launch: async () => {
				launches++;
			},
		},
	};
	const results = { ...rows(["pi"]), pi: { passed: false, agentId: "unused" } };
	await browserJourneys(options(results, directory, { playwright }));
	assert.deepEqual(
		[
			results.pi.browser.stage,
			results.pi.browser.passed,
			results.pi.browser.error,
		],
		["open", false, "API journey did not pass"],
	);
	await assert.rejects(
		browserJourneys(options(rows(["../escape"]), directory, { playwright })),
		/TEMPLATE_INVALID/u,
	);
	await assert.rejects(
		browserJourneys(
			options(rows(["pi"]), join(directory, "missing"), { playwright }),
		),
		/EVIDENCE_INVALID/u,
	);
	assert.equal(launches, 0);
});

test("isolated Chromium checks the selected Owner, conversation, execution and evidence", async (t) => {
	let actual;
	try {
		actual = await chromium.launch({
			args: [
				"--no-proxy-server",
				"--host-resolver-rules=MAP * 127.0.0.1",
				"--disable-background-networking",
			],
		});
	} catch (error) {
		if (!String(error?.message).includes("Executable doesn't exist"))
			throw error;
		return t.skip("Install Playwright Chromium for the local browser fixture");
	}
	t.after(() => actual.close());
	let foreignHits = 0;
	const foreign = createServer((_request, response) => {
		foreignHits++;
		response.end();
	});
	foreign.listen(0, "127.0.0.1");
	await once(foreign, "listening");
	t.after(() => new Promise((resolve) => foreign.close(resolve)));
	const foreignOrigin = `http://127.0.0.1:${foreign.address().port}`;
	for (const [scenario, expectedError] of [
		["verified non-Owner", "ACCEPTANCE_BROWSER_OWNER_REQUIRED"],
		["unverified copy of the Owner", "ACCEPTANCE_BROWSER_JOURNEY_FAILED"],
		["verified Owner for another origin", "ACCEPTANCE_BROWSER_JOURNEY_FAILED"],
	]) {
		await t.test(
			`${scenario} opens no journey page and writes no evidence`,
			async (t) => {
				const evidence = await mkdtemp(
					join(tmpdir(), "ack-browser-rejected-employee-"),
				);
				t.after(() =>
					import("node:fs/promises").then(({ rm }) =>
						rm(evidence, { recursive: true, force: true }),
					),
				);
				const f = fixture(t, actual, "raw", foreignOrigin);
				const employee = await verifiedEmployee(
					f,
					scenario === "verified non-Owner"
						? { name: "other", userId: "fixture-other" }
						: undefined,
				);
				const [context] = f.contexts;
				const existingPages = context.pages();
				let pagesOpened = 0;
				context.on("page", () => {
					pagesOpened++;
				});
				const results = rows(["pi"]);
				await browserJourneys(
					options(results, evidence, {
						owner: {
							employee:
								scenario === "unverified copy of the Owner"
									? { ...employee }
									: employee,
						},
						origin:
							scenario === "verified Owner for another origin"
								? "https://unselected.invalid"
								: origin,
						playwright: f.playwright,
					}),
				);
				const { stage, passed, error } = results.pi.browser;
				assert.deepEqual(
					{
						stage,
						passed,
						error,
						pagesOpened,
						requests: f.trace,
						evidence: await readdir(evidence),
					},
					{
						stage: "open",
						passed: false,
						error: expectedError,
						pagesOpened: 0,
						requests: [],
						evidence: [],
					},
				);
				assert.deepEqual(context.pages(), existingPages);
				assert.deepEqual(f.close, []);
			},
		);
	}
	for (const [fault, templates, passed, stage, error, trace] of [
		[
			"real",
			ids,
			true,
			"passed",
			undefined,
			["page", "create", "submit", "read"],
		],
		[
			"raw",
			["codex"],
			true,
			"passed",
			undefined,
			["page", "create", "submit", "read"],
		],
		[
			"create-denied",
			["claude"],
			false,
			"send",
			"UI create 403, submit not sent",
			["page", "create"],
		],
		[
			"denied",
			["opencode"],
			false,
			"send",
			"UI create 201, submit 403",
			["page", "create", "submit"],
		],
		[
			"mismatch",
			["codex"],
			false,
			"send",
			"ACCEPTANCE_BROWSER_SUBMISSION_MISMATCH",
			["page", "create"],
		],
		[
			"wrong-agent",
			["pi"],
			false,
			"send",
			"ACCEPTANCE_BROWSER_CONVERSATION_MISMATCH",
			["page", "create"],
		],
		[
			"double",
			["pi"],
			false,
			"send",
			"ACCEPTANCE_BROWSER_SUBMISSION_MISMATCH",
			["page", "create"],
		],
		[
			"foreign-submit",
			["pi"],
			false,
			"send",
			"ACCEPTANCE_BROWSER_SUBMISSION_MISMATCH",
			["page", "create"],
		],
		[
			"redirect-submit",
			["pi"],
			false,
			"send",
			"ACCEPTANCE_BROWSER_ORIGIN_OR_TARGET_MISMATCH",
			["page", "create", "submit"],
		],
		[
			"foreign-navigation",
			["pi"],
			false,
			"open",
			"ACCEPTANCE_BROWSER_ORIGIN_OR_TARGET_MISMATCH",
			["page"],
		],
		[
			"stale",
			["pi"],
			false,
			"open",
			"ACCEPTANCE_BROWSER_STALE_REPLY",
			["page"],
		],
		[
			"wrong-execution",
			["pi"],
			false,
			"reply",
			"ACCEPTANCE_BROWSER_REPLY_MISMATCH",
			["page", "create", "submit", "read"],
		],
		["cancel-create", ["pi"], false, "send", undefined, ["page", "create"]],
	]) {
		await t.test(fault, { timeout: 20_000 }, async (t) => {
			const evidence = await mkdtemp(join(tmpdir(), "ack-browser-journeys-"));
			t.after(() =>
				import("node:fs/promises").then(({ rm }) =>
					rm(evidence, { recursive: true, force: true }),
				),
			);
			const result = rows(templates);
			const cancellation = acceptanceCancellation();
			const f = fixture(t, actual, fault, foreignOrigin);
			const input = options(result, evidence, {
				playwright: f.playwright,
				cancellation,
			});
			if (
				fault === "real" ||
				fault === "mismatch" ||
				fault === "cancel-create"
			) {
				input.owner = { employee: await verifiedEmployee(f) };
			}
			const basePages = f.contexts.flatMap((context) => context.pages()).length;
			const run = browserJourneys(input);
			if (fault === "cancel-create") {
				await f.issued.promise;
				cancellation.cancel();
				await assert.rejects(
					run,
					(value) => value === cancellation.signal.reason,
				);
				f.pause.resolve();
			} else await run;
			for (const template of templates) {
				const journey = result[template].browser;
				assert.equal(journey.stage, stage);
				assert.equal(
					journey.passed,
					fault === "cancel-create" ? undefined : passed,
				);
				assert.equal(journey.error, error);
				assert.doesNotMatch(
					JSON.stringify(journey),
					new RegExp(syntheticPrivate, "u"),
				);
				if (!passed) continue;
				assert.deepEqual(
					[journey.createStatus, journey.submitStatus],
					[201, 202],
				);
				const screenshot = join(evidence, `${template}-owner.png`);
				assert.equal((await stat(screenshot)).mode & 0o777, 0o600);
				assert.equal(
					(await readFile(screenshot)).subarray(1, 4).toString(),
					"PNG",
				);
			}
			const actualTrace =
				fault === "double"
					? f.trace.filter((event) => event !== "submit")
					: f.trace;
			if (fault === "double")
				assert.ok(f.trace.filter((event) => event === "submit").length <= 1);
			assert.deepEqual(
				actualTrace,
				templates.flatMap(() => trace),
			);
			assert.deepEqual(
				(await readdir(evidence)).sort(),
				passed
					? templates.map((template) => `${template}-owner.png`).sort()
					: [],
			);
			assert.equal(
				f.contexts.flatMap((context) => context.pages()).length,
				basePages,
			);
			assert.deepEqual(f.close, "employee" in input.owner ? [] : ["owned"]);
			assert.equal(foreignHits, 0);
		});
	}
});
