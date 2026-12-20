import { lstat, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { oidcAcceptanceTransport, type signInEmployee } from "./oidc-acceptance.ts";

type Request = {
	url(): string;
	method(): string;
	frame(): unknown;
	redirectedFrom(): Request | null;
	isNavigationRequest(): boolean;
	postDataJSON(): unknown;
};
type Response = { request(): Request; url(): string; status(): number; json(): Promise<unknown> };
type Route = { request(): Request; abort(): Promise<void>; fallback(): Promise<void> };
type Locator = {
	count(): Promise<number>;
	filter(options: { hasText: RegExp }): Locator;
	fill(value: string, options: { timeout: number }): Promise<void>;
	click(options: { timeout: number }): Promise<void>;
	last(): Locator;
};
type Network = {
	on(event: "Fetch.requestPaused", handle: (request: { requestId: string; responseStatusCode?: number }) => void): unknown;
	send(method: "Fetch.enable", options: { patterns: { urlPattern: string; requestStage: "Response" }[] }): Promise<unknown>;
	send(method: "Fetch.continueResponse" | "Fetch.failRequest", options: { requestId: string; errorReason?: "BlockedByClient" }): Promise<unknown>;
};
type Page = {
	url(): string;
	mainFrame(): unknown;
	route(pattern: string, handle: (route: Route) => Promise<void>): Promise<void>;
	goto(url: string, options: { timeout: number }): Promise<unknown>;
	getByRole(role: "textbox" | "button", options: { name: string; exact: boolean }): Locator;
	locator(selector: string): Locator;
	waitForResponse(predicate: (response: Response) => boolean, options: { timeout: number }): Promise<Response>;
	waitForFunction<Input>(predicate: (input: Input) => Promise<string | false>, input: Input,
		options: { polling: number; timeout: number }): Promise<{ jsonValue(): Promise<unknown> }>;
	screenshot(options: { timeout: number }): Promise<Uint8Array>;
	close(): Promise<unknown>;
};
type Context = { newPage(): Promise<Page>; newCDPSession(page: Page): Promise<Network> };
type Cookie = { name: string; value: string; url: string; secure: true; httpOnly: true; sameSite: "Strict" | "Lax" | "None" };
type Browser = {
	newContext(options: { viewport: { width: number; height: number }; serviceWorkers: "block" }):
		Promise<Context & { addCookies(cookies: Cookie[]): Promise<void> }>;
	close(): Promise<unknown>;
};
type Playwright = {
	chromium: { launch(options: { args: string[] }): Promise<Browser> };
	expect(locator: Locator): {
		toBeEnabled(options: { timeout: number }): Promise<void>;
		toContainText(value: string, options: { timeout: number }): Promise<void>;
	};
};
type Owner = { employee: Awaited<ReturnType<typeof signInEmployee>> } | { raw: string; address: string };
type Journey = {
	stage: "open" | "send" | "reply" | "passed"; passed?: boolean; error?: string; seconds?: number;
	createStatus?: number; submitStatus?: number; replySeconds?: number;
};
type Result = { passed?: boolean; agentId?: string; browser?: Journey };
type Options = {
	results: Readonly<Record<string, Result>>; owner: Owner; origin: string; evidence: string;
	worktree: string; cancellation: AcceptanceCancellation;
	/** Uses Playwright from the selected App by default. */
	playwright?: Playwright;
};

const templates = new Set(["codex", "claude", "opencode", "pi"]);
const prompt = "Reply with exactly the single word READY and nothing else.";
const openTimeout = 60_000;
const submitTimeout = 900_000;
const replyTimeout = 600_000;
const seconds = (since: number) => Math.round((Date.now() - since) / 100) / 10;
const object = (value: unknown) => value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
const id = (value: unknown): value is string => typeof value === "string" && /^[\w-][\w.:/-]{0,255}$/u.test(value);
const status = (response: Response) => {
	const code = response.status();
	return Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
};
class JourneyFailure extends Error {}
const fail = (message: string): never => { throw new JourneyFailure(message); };

function cookie(raw: string, url: string): Cookie {
	const [pair = "", ...attributes] = raw.split(";").map(part => part.trim());
	const sameSite = attributes.find(part => /^samesite=/iu.test(part))?.slice(9).toLowerCase() ?? "lax";
	const split = pair.indexOf("=");
	const name = pair.slice(0, split);
	const value = pair.slice(split + 1);
	if (split < 1 || !/^[!#$%&'*+.^_`|~\w-]+$/u.test(name) || !/^[\x21-\x7e]+$/u.test(value) || /[",;\\]/u.test(value))
		return fail("ACCEPTANCE_BROWSER_COOKIE_INVALID");
	if (sameSite !== "lax" && sameSite !== "strict" && sameSite !== "none") return fail("ACCEPTANCE_BROWSER_COOKIE_INVALID");
	return { name, value, url, secure: true, httpOnly: true, sameSite: sameSite === "lax" ? "Lax" : sameSite === "strict" ? "Strict" : "None" };
}

async function acquire<T extends { close(): Promise<unknown> }>(
	cancellation: AcceptanceCancellation, open: () => Promise<T>,
) {
	let pending: Promise<T> | undefined;
	try {
		return await cancellation.untilCancelled(() => pending = open());
	} catch (error) {
		void pending?.then(resource => resource.close()).catch(() => undefined);
		throw error;
	}
}

function atChat(url: URL, origin: string, agentId: string, conversationId?: string) {
	if (url.origin !== origin || url.username || url.password || url.search || url.hash) return false;
	const parts = url.pathname.split("/");
	if (parts.length !== (conversationId ? 4 : 3) || parts[1] !== "chat") return false;
	try {
		return decodeURIComponent(parts[2]!) === agentId && (!conversationId || decodeURIComponent(parts[3]!) === conversationId);
	} catch { return false; }
}

async function submit(page: Page, network: Network, journey: Journey, origin: string, agentId: string, cancellation: AcceptanceCancellation,
	expect: Playwright["expect"],
) {
	const entry = `/agents/${encodeURIComponent(agentId)}/conversations`;
	const createPath = `/api/v1/agents/${encodeURIComponent(agentId)}/conversations`;
	let sending = false;
	let createRequest: Request | undefined;
	let submitRequest: Request | undefined;
	let conversationId: string | undefined;
	const created = Promise.withResolvers<string>();
	const blocked = Promise.withResolvers<never>();
	// The create response also unblocks the route waiting to classify the message request.
	void created.promise.catch(() => undefined);
	void blocked.promise.catch(() => undefined);
	// A redirect can bypass route handlers. Refuse it before Chromium follows Location.
	network.on("Fetch.requestPaused", ({ requestId, responseStatusCode }) => {
		const redirect = responseStatusCode !== undefined && [301, 302, 303, 307, 308].includes(responseStatusCode);
		const operation = redirect ? network.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
			: network.send("Fetch.continueResponse", { requestId });
		if (redirect) blocked.reject(new JourneyFailure("ACCEPTANCE_BROWSER_ORIGIN_OR_TARGET_MISMATCH"));
		void operation.catch(() => {
			blocked.reject(new JourneyFailure("ACCEPTANCE_BROWSER_JOURNEY_FAILED"));
		});
	});
	await network.send("Fetch.enable", { patterns: [{ urlPattern: origin + "/*", requestStage: "Response" }] });

	await page.route("**/*", async route => {
		const request = route.request();
		try {
			const url = new URL(request.url());
			const method = request.method();
			const trusted = url.origin === origin && !url.username && !url.password;
			if (method === "GET" || method === "HEAD") {
				const wrongNavigation = request.isNavigationRequest() &&
					!(trusted && ((!url.search && !url.hash && url.pathname === entry) || atChat(url, origin, agentId, conversationId)));
				if (wrongNavigation) blocked.reject(new JourneyFailure("ACCEPTANCE_BROWSER_ORIGIN_OR_TARGET_MISMATCH"));
				return await (trusted && !wrongNavigation && !cancellation.signal.aborted ? route.fallback() : route.abort());
			}
			if (sending && trusted && !url.search && !url.hash && method === "POST" &&
				!cancellation.signal.aborted && !request.redirectedFrom() && request.frame() === page.mainFrame()) {
				if (url.pathname === createPath && !createRequest && !submitRequest) {
					createRequest = request;
					return await route.fallback();
				}
				if (createRequest && !submitRequest && /^\/api\/v1\/conversations\/[^/]+\/messages$/u.test(url.pathname)) {
					const conversation = await created.promise.catch(() => undefined);
					if (!conversation) return await route.abort();
					if (!submitRequest && !cancellation.signal.aborted &&
						url.pathname === `/api/v1/conversations/${encodeURIComponent(conversation)}/messages` &&
						object(request.postDataJSON())?.text === prompt) {
						submitRequest = request;
						return await route.fallback();
					}
				}
			}
			blocked.reject(new JourneyFailure("ACCEPTANCE_BROWSER_SUBMISSION_MISMATCH"));
			return route.abort();
		} catch {
			blocked.reject(new JourneyFailure("ACCEPTANCE_BROWSER_SUBMISSION_MISMATCH"));
			await route.abort().catch(() => undefined);
		}
	});

	return cancellation.untilCancelled(() => Promise.race([blocked.promise, (async () => {
		await page.goto(origin + entry, { timeout: openTimeout }).catch(() => fail("ACCEPTANCE_BROWSER_NAVIGATION_FAILED"));
		const sameEntry = () => page.url() === origin + entry || atChat(new URL(page.url()), origin, agentId);
		if (!sameEntry()) fail("ACCEPTANCE_BROWSER_ORIGIN_OR_TARGET_MISMATCH");
		const box = page.getByRole("textbox", { name: "消息", exact: true });
		await expect(box).toBeEnabled({ timeout: openTimeout });
		await box.fill(prompt, { timeout: openTimeout });
		if (await page.locator(".assistant-markdown").filter({ hasText: /\bREADY\b/u }).count())
			fail("ACCEPTANCE_BROWSER_STALE_REPLY");
		cancellation.signal.throwIfAborted();
		if (!sameEntry()) fail("ACCEPTANCE_BROWSER_ORIGIN_OR_TARGET_MISMATCH");
		journey.stage = "send";

		const responseFor = (request: () => Request | undefined, timeout: number) =>
			page.waitForResponse(response => response.request() === request() && new URL(response.url()).origin === origin, { timeout });
		const checked = responseFor(() => createRequest, openTimeout).then(async response => {
			journey.createStatus = status(response);
			if (journey.createStatus !== 201) fail(`UI create ${journey.createStatus ?? "unknown"}, submit not sent`);
			const projection = object(await response.json());
			const conversation = projection?.conversationId;
			if (projection?.agentId !== agentId || !id(conversation)) return fail("ACCEPTANCE_BROWSER_CONVERSATION_MISMATCH");
			conversationId = conversation;
			created.resolve(conversation);
			return conversation;
		}).catch(error => { created.reject(error); throw error; });
		const accepted = responseFor(() => submitRequest, submitTimeout).then(async response => {
			journey.submitStatus = status(response);
			if (journey.submitStatus !== 202) fail(`UI create 201, submit ${journey.submitStatus ?? "unknown"}`);
			const execution = object(await response.json())?.executionId;
			if (!id(execution)) return fail("ACCEPTANCE_BROWSER_EXECUTION_INVALID");
			return execution;
		});
		sending = true;
		const [conversation, execution] = await Promise.all([
			checked, accepted, page.getByRole("button", { name: "发送", exact: true }).click({ timeout: openTimeout }),
		]);
		return { conversation, execution, blocked: blocked.promise };
	})()]));
}

async function reply(page: Page, origin: string, agent: string, conversation: string, execution: string) {
	const result = await page.waitForFunction(async ({ origin, agent, conversation, execution }) => {
		const url = new URL(window.location.href);
		if (url.origin !== origin) return "mismatch";
		const parts = url.pathname.split("/");
		if (parts.length === 3 && parts[1] === "chat" && decodeURIComponent(parts[2]!) === agent) return false;
		if (url.pathname === `/agents/${encodeURIComponent(agent)}/conversations` && !url.search && !url.hash) return false;
		if (parts.length !== 4 || parts[1] !== "chat" ||
			decodeURIComponent(parts[2]!) !== agent || decodeURIComponent(parts[3]!) !== conversation) return "mismatch";
		const path = `/api/v2/conversations/${encodeURIComponent(conversation)}`;
		const response = await fetch(path, { credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
			signal: AbortSignal.timeout(10_000) });
		if (response.status !== 200) return "read";
		const detail = await response.json();
		if (detail.conversation?.agentId !== agent || detail.conversation?.conversationId !== conversation) return "mismatch";
		const message = Array.isArray(detail.messages) && detail.messages.find((row: {
			role?: string; executionId?: string; status?: string; text?: string;
		}) => row?.role === "assistant" && row.executionId === execution);
		if (message && (message.status === "failed" || message.status === "cancelled")) return "reply";
		if (!message || message.status !== "completed") return false;
		return typeof message.text === "string" && /\bREADY\b/u.test(message.text) ? "ready" : "reply";
	}, { origin, agent, conversation, execution }, { timeout: replyTimeout, polling: 1_000 });
	const outcome = await result.jsonValue();
	if (outcome !== "ready") fail(outcome === "mismatch" ? "ACCEPTANCE_BROWSER_CONVERSATION_MISMATCH"
		: outcome === "read" ? "ACCEPTANCE_BROWSER_REPLY_READ_FAILED" : "ACCEPTANCE_BROWSER_REPLY_MISMATCH");
}

/** Run the optional Owner UI check for the templates which passed the API journey. */
export async function browserJourneys({ results, owner, origin, evidence, worktree, cancellation, playwright }: Options) {
	const target = URL.parse(origin);
	if (!target || target.protocol !== "https:" || target.origin !== origin) return fail("ACCEPTANCE_BROWSER_ORIGIN_INVALID");
	if (!isAbsolute(worktree)) return fail("--browser needs AGENT_INFRA_SOURCE_WORKTREE (Playwright from apps/web)");
	if (!isAbsolute(evidence)) return fail("ACCEPTANCE_BROWSER_EVIDENCE_INVALID");
	const directory = await lstat(evidence).catch(() => undefined);
	if (!directory?.isDirectory() || (directory.mode & 0o077) !== 0) return fail("ACCEPTANCE_BROWSER_EVIDENCE_INVALID");
	const evidenceDirectory = await realpath(evidence).catch(() => fail("ACCEPTANCE_BROWSER_EVIDENCE_INVALID"));
	const entries = Object.entries(results);
	if (entries.some(([template]) => !templates.has(template))) return fail("ACCEPTANCE_BROWSER_TEMPLATE_INVALID");
	let browser: Browser | undefined;
	try {
		const { chromium, expect } = playwright ??
			createRequire(join(worktree, "apps", "web", "package.json"))("@playwright/test") as Playwright;
		let context: Promise<Context> | undefined;
		async function openContext() {
			if ("employee" in owner) {
				oidcAcceptanceTransport(origin).authenticatedHeaders(owner.employee);
				if (owner.employee.name !== "owner") fail("ACCEPTANCE_BROWSER_OWNER_REQUIRED");
				return owner.employee.context as unknown as Context;
			}
			const session = cookie(owner.raw, origin);
			const family = isIP(owner.address);
			if (!family) fail("ACCEPTANCE_BROWSER_ADDRESS_INVALID");
			const address = family === 6 ? `[${owner.address}]` : owner.address;
			browser = await acquire(cancellation, () =>
				chromium.launch({ args: [`--host-resolver-rules=MAP ${target!.hostname} ${address}`, "--no-proxy-server"] }));
			const ownContext = await cancellation.untilCancelled(() => browser!.newContext({
				viewport: { width: 1440, height: 1000 }, serviceWorkers: "block",
			}));
			await cancellation.untilCancelled(() => ownContext.addCookies([session]));
			return ownContext;
		}
		for (const [template, result] of entries) {
			cancellation.signal.throwIfAborted();
			const journey: Journey = { stage: "open" };
			result.browser = journey;
			const started = Date.now();
			let page: Page | undefined;
			try {
				if (!result.passed) fail("API journey did not pass");
				const agent = result.agentId;
				if (!id(agent)) return fail("ACCEPTANCE_BROWSER_AGENT_INVALID");
				const ownerContext = await (context ??= openContext());
				page = await acquire(cancellation, () => ownerContext.newPage());
				const activePage = page;
				const network = await cancellation.untilCancelled(() => ownerContext.newCDPSession(activePage));
				const { conversation, execution, blocked } = await cancellation.untilCancelled(() =>
					submit(activePage, network, journey, origin, agent, cancellation, expect));
				journey.stage = "reply";
				const screenshot = await cancellation.untilCancelled(() => Promise.race([blocked, (async () => {
					const deadline = Date.now() + replyTimeout;
					await reply(activePage, origin, agent, conversation, execution);
					const remaining = deadline - Date.now();
					if (remaining <= 0) fail("ACCEPTANCE_BROWSER_REPLY_TIMEOUT");
					await expect(activePage.locator(".assistant-markdown").last()).toContainText("READY", { timeout: remaining });
					if (!atChat(new URL(activePage.url()), origin, agent, conversation)) fail("ACCEPTANCE_BROWSER_CONVERSATION_MISMATCH");
					journey.replySeconds = seconds(started);
					return activePage.screenshot({ timeout: openTimeout });
				})()]));
				cancellation.signal.throwIfAborted();
				await writeFile(join(evidenceDirectory, template + "-owner.png"), screenshot, { flag: "wx", mode: 0o600 });
				cancellation.signal.throwIfAborted();
				journey.stage = "passed";
				journey.passed = true;
			} catch (error) {
				cancellation.signal.throwIfAborted();
				journey.passed = false;
				journey.error = error instanceof JourneyFailure ? error.message : "ACCEPTANCE_BROWSER_JOURNEY_FAILED";
			} finally {
				if (page) await page.close().catch(() => undefined);
				journey.seconds = seconds(started);
			}
		}
	} catch (error) {
		cancellation.signal.throwIfAborted();
		if (error instanceof JourneyFailure) throw error;
		fail("ACCEPTANCE_BROWSER_SETUP_FAILED");
	} finally {
		if (browser) await browser.close().catch(() => undefined);
	}
}
