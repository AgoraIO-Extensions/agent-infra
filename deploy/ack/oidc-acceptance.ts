import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import type { AcceptanceEventConnect, AcceptanceEventRequest } from "./acceptance-session-stream.ts";

// The launchers can run Chrome on this machine or connect to a hosted browser.
type Frame = { url(): string };
type BrowserPage = Frame & {
	bringToFront(): Promise<unknown>;
	goto(url: string, options: { waitUntil: "commit" | "domcontentloaded"; timeout: number }): Promise<unknown>;
	waitForURL(check: (url: URL) => boolean, options: { waitUntil: "domcontentloaded"; timeout: number }): Promise<unknown>;
	waitForEvent(event: "popup", options: { timeout: number; predicate: (page: BrowserPage) => boolean }): Promise<BrowserPage>;
	evaluate<Result, Input>(callback: (input: Input) => Result | Promise<Result>, input: Input): Promise<Result>;
	exposeBinding(name: string, listener: (source: { frame: Frame }, value: unknown) => void): Promise<unknown>;
	mainFrame(): Frame;
	close(): Promise<unknown>;
};
type BrowserContext = { newPage(): Promise<BrowserPage> };
type Browser = {
	newContext(options: { viewport: { width: number; height: number }; serviceWorkers: "block" }): Promise<BrowserContext>;
	close(): Promise<unknown>;
};
type Chromium = { launch(options: { channel: "chrome"; headless: boolean; args: string[] }): Promise<Browser> };
type Desktop = {
	launch(options: { chromium: Chromium; name: string; address: string }): Promise<Browser>;
	signedIn(name: string): void | Promise<void>;
};
type EmployeeSession = Readonly<{ name: string; userId: string; context: BrowserContext; requestPage: BrowserPage }>;
type BrowserOptions = {
	headers: Readonly<Record<PropertyKey, unknown>>;
	body?: object;
	raw?: Uint8Array;
	timeoutMs?: number;
	signal?: AbortSignal;
};

const sessionPath = "/api/v1/session";
const navigationTimeout = 30_000;
const requestTimeout = 60_000;
const originError = "ACCEPTANCE_ORIGIN_INVALID";
const cancelled = "ACCEPTANCE_CANCELLED";
const relatedHeaders = new Set(["origin", "content-length", "cookie", "cookie2", "host", "referer"]);
const verifiedPages = new WeakMap<BrowserPage, { origin: string; document: string }>();
const verifiedContexts = new WeakMap<BrowserContext, { origin: string; requestPage: BrowserPage }>();
const verifiedEmployees = new WeakSet<EmployeeSession>();
const openingPages = new WeakMap<BrowserPage, Promise<void>>();
export const browserSession = Symbol("acceptance browser session");
type RequestWindow = Window & { acceptanceReadControllers?: Map<number, AbortController> };
let nextRead = 0;

function sameOriginUrl(origin: string, path: string) {
	const target = URL.parse(path, origin);
	if (!target || !["http:", "https:"].includes(target.protocol) || target.origin !== origin ||
		!path.startsWith("/") || target.username || target.password)
		throw new Error(originError);
	return target.href;
}

async function openRequestPage(opener: BrowserPage, origin: string, timeout: number, interrupted: () => boolean) {
	// An empty child document inherits both the verified origin and its network
	// address space without loading or following an HTTP navigation.
	const document = "about:blank#" + randomUUID();
	const previous = openingPages.get(opener);
	const opened = Promise.withResolvers<void>();
	openingPages.set(opener, opened.promise);
	let page: BrowserPage;
	try {
		await previous;
		if (interrupted()) throw new Error(cancelled);
		[page] = await Promise.all([
			opener.waitForEvent("popup", { timeout, predicate: page => page.url() === document }),
			opener.evaluate(({ origin, document }) => {
				if (window.origin !== origin || !window.open(document, "_blank")) throw new Error();
			}, { origin, document }),
		]);
	} finally {
		opened.resolve();
		if (openingPages.get(opener) === opened.promise) openingPages.delete(opener);
	}
	try {
		if (!await page.evaluate(({ origin, document }) => window.origin === origin && location.href === document, { origin, document }))
			throw new Error(originError);
		return { page, document };
	} catch (error) {
		await page.close().catch(() => undefined);
		throw error;
	}
}

/** Verify the selected employee inside an isolated browser context before returning it. */
export async function signInEmployee({
	chromium, origin, name, expectedUserId, address, browsers, desktop, signal,
}: {
	chromium: Chromium; origin: string; name: string; expectedUserId: string; address: string;
	browsers: Browser[]; desktop?: Desktop; signal?: AbortSignal;
}): Promise<EmployeeSession> {
	if (!expectedUserId?.trim()) throw new Error("ACCEPTANCE_EXPECTED_EMPLOYEE_REQUIRED");
	const login = sameOriginUrl(origin, "/auth/oidc/login");
	let browser: Browser | undefined;
	let closing: Promise<unknown> | undefined;
	const close = () => browser && (closing ??= browser.close().catch(() => undefined));
	const abort = () => { void close(); };
	try {
		if (signal?.aborted) throw new Error(cancelled);
		browser = desktop ? await desktop.launch({ chromium, name, address }) : await chromium.launch({
			channel: "chrome", headless: false, args: ["--host-resolver-rules=MAP " + new URL(origin).hostname + " " + address],
		});
		browsers.push(browser);
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) throw new Error(cancelled);
		const viewport = name === "owner" ? { width: 1440, height: 1000 } : { width: 390, height: 844 };
		const context = await browser.newContext({ viewport, serviceWorkers: "block" });
		const page = await context.newPage();
		await page.bringToFront();
		process.stderr.write(`Complete company sign-in for the ${name === "owner" ? "owner" : "other"} acceptance account.\n`);
		await page.goto(login, { waitUntil: "commit", timeout: navigationTimeout });
		await page.waitForURL(url => url.origin === origin && !url.pathname.startsWith("/auth/") && url.pathname !== "/login",
			{ timeout: 300_000, waitUntil: "domcontentloaded" });
		const { page: requestPage, document } = await openRequestPage(page, origin, navigationTimeout, () => Boolean(signal?.aborted));
		const response = await sameOriginRequest(requestPage, { origin, document }, "GET", sessionPath, { headers: {}, timeoutMs: navigationTimeout });
		if (response.status !== 200 || (response.json as { user?: { userId?: unknown } } | undefined)?.user?.userId !== expectedUserId)
			throw new Error("ACCEPTANCE_EMPLOYEE_MISMATCH");
		if (signal?.aborted) throw new Error(cancelled);
		await desktop?.signedIn(name);
		if (signal?.aborted) throw new Error(cancelled);
		verifiedPages.set(requestPage, { origin, document });
		verifiedContexts.set(context, { origin, requestPage });
		const employee = Object.freeze({ name, userId: expectedUserId, context, requestPage });
		verifiedEmployees.add(employee);
		return employee;
	} catch (error) {
		await close();
		if (signal?.aborted) throw new Error(cancelled);
		if (error instanceof Error && error.message === "ACCEPTANCE_EMPLOYEE_MISMATCH") throw error;
		throw new Error("ACCEPTANCE_COMPANY_SIGN_IN_INCOMPLETE");
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

async function sameOriginRequest(page: BrowserPage, { origin, document }: { origin: string; document: string }, method: string, path: string, {
	headers, body, raw, timeoutMs = requestTimeout, signal,
}: BrowserOptions) {
	const url = sameOriginUrl(origin, path);
	if (page.url() !== document) throw new Error(originError);
	if (signal?.aborted) throw new Error(cancelled);
	const httpHeaders: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		const key = name.toLowerCase();
		if (typeof value === "string" && !relatedHeaders.has(key)) httpHeaders[key] = value;
	}
	if (body !== undefined && !httpHeaders["content-type"]) httpHeaders["content-type"] = "application/json";
	const payload = raw === undefined ? undefined : Buffer.from(raw).toString("base64");
	// Register before dispatch so a late cancellation cannot race past the
	// read controller. Other calls can continue to use this employee page.
	const readId = signal && ["GET", "HEAD"].includes(method.toUpperCase()) ? ++nextRead : undefined;
	const abort = () => {
		void page.evaluate(({ origin, readId }) => {
			if (window.origin === origin) (window as RequestWindow).acceptanceReadControllers?.get(readId!)?.abort();
		}, { origin, readId }).catch(() => undefined);
	};
	try {
		if (readId !== undefined) {
			await page.evaluate(({ origin, readId }) => {
				if (window.origin !== origin) throw new Error();
				const target = window as RequestWindow;
				(target.acceptanceReadControllers ??= new Map()).set(readId, new AbortController());
			}, { origin, readId });
			signal!.addEventListener("abort", abort, { once: true });
			if (signal!.aborted) throw new Error(cancelled);
		}
		const result = await page.evaluate(async ({ url, origin, document, method, headers, payload, body, timeoutMs, readId }) => {
			if (window.origin !== origin || location.href !== document) throw new Error();
			const deadline = AbortSignal.timeout(timeoutMs);
			const reader = readId === undefined ? undefined : (window as RequestWindow).acceptanceReadControllers?.get(readId);
			if (readId !== undefined && !reader) throw new Error();
			const signal = reader ? AbortSignal.any([reader.signal, deadline]) : deadline;
			const data = payload !== undefined ? Uint8Array.from(atob(payload), byte => byte.charCodeAt(0))
				: body === undefined ? undefined : JSON.stringify(body);
			const response = await fetch(url, {
				method, headers, body: data, credentials: "same-origin", mode: "same-origin", redirect: "error", signal,
			});
			const json = await response.json().catch(() => undefined);
			signal.throwIfAborted();
			return { status: response.status, headers: {}, json: json as unknown, code: typeof json?.code === "string" ? json.code : undefined };
		}, { url, origin, document, method, headers: httpHeaders, body, payload, timeoutMs, readId });
		if (readId !== undefined && signal!.aborted) throw new Error(cancelled);
		return result;
	} catch {
		throw new Error(readId !== undefined && signal?.aborted ? cancelled : "ACCEPTANCE_BROWSER_REQUEST_FAILED");
	} finally {
		if (readId !== undefined) {
			signal!.removeEventListener("abort", abort);
			await page.evaluate(({ origin, readId }) => {
				if (window.origin === origin) (window as RequestWindow).acceptanceReadControllers?.delete(readId);
			}, { origin, readId }).catch(() => undefined);
		}
	}
}

export async function browserCall(page: BrowserPage, origin: string, method: string, path: string, options: BrowserOptions) {
	const session = verifiedPages.get(page);
	if (session?.origin !== origin) throw new Error(originError);
	return sameOriginRequest(page, session, method, path, options);
}

type BrowserEvent = { type?: unknown; status?: unknown; requestId?: unknown; traceId?: unknown; text?: unknown };
type ReceiveEvents = Parameters<AcceptanceEventConnect>[1];

/** Feed the existing SSE parser without exporting browser credentials or response headers. */
export function browserStreamRequest(
	context: BrowserContext, origin: string, path: string, cursor: string | undefined, receive: ReceiveEvents,
	{ signal, timeoutMs = navigationTimeout }: { signal?: AbortSignal; timeoutMs?: number } = {},
): AcceptanceEventRequest {
	const session = verifiedContexts.get(context);
	if (session?.origin !== origin) throw new Error(originError);
	const url = sameOriginUrl(origin, path);
	const request = new EventEmitter();
	const response = Object.assign(new PassThrough(), { complete: false, statusCode: 0, headers: {} as Record<string, unknown> });
	let page: BrowserPage | undefined;
	let closed = false;
	let started = false;
	let received = false;
	let closing: Promise<unknown> | undefined;
	const closePage = () => page && (closing ??= page.close().catch(() => undefined));
	const destroy = () => {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", abort);
		response.destroy();
		void closePage();
	};
	const abort = () => {
		destroy();
		request.emit("error", new Error(cancelled));
	};
	response.on("close", destroy);

	const read = async () => {
		try {
			const { page: streamPage, document } = await openRequestPage(session.requestPage, origin, timeoutMs, () => closed);
			page = streamPage;
			if (closed) return;
			await streamPage.exposeBinding("acceptanceStreamFrame", ({ frame }, value) => {
				if (closed || frame !== streamPage.mainFrame() || frame.url() !== document) return;
				const event = value as BrowserEvent;
				if (!received && event?.type === "headers" && typeof event.status === "number") {
					received = true;
					response.statusCode = event.status;
					response.headers = { "x-request-id": event.requestId, "x-trace-id": event.traceId };
					receive(response);
				} else if (received && event?.type === "chunk" && typeof event.text === "string") response.write(event.text);
			});
			if (closed) return;
			await streamPage.evaluate(async ({ origin, document, url, cursor, timeoutMs }) => {
				if (window.origin !== origin || location.href !== document) throw new Error();
				const controller = new AbortController();
				const startup = setTimeout(() => controller.abort(), timeoutMs);
				try {
					const headers: Record<string, string> = { accept: "text/event-stream" };
					if (cursor) headers["Last-Event-ID"] = cursor;
					const result = await fetch(url, {
						headers, credentials: "same-origin", mode: "same-origin", redirect: "error", signal: controller.signal,
					});
					clearTimeout(startup);
					const send = (window as Window & { acceptanceStreamFrame?: (event: BrowserEvent) => Promise<void> }).acceptanceStreamFrame!;
					await send({ type: "headers", status: result.status,
						requestId: result.headers.get("x-request-id"), traceId: result.headers.get("x-trace-id") });
					if (result.status !== 200 || !result.body) return;
					const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
					for (;;) {
						const { value, done } = await reader.read();
						if (done) return;
						await send({ type: "chunk", text: value });
					}
				} finally { clearTimeout(startup); }
			}, { origin, document, url, cursor, timeoutMs });
			if (!closed) {
				response.complete = true;
				response.end();
			}
		} catch {
			if (!closed) {
				destroy();
				request.emit("error", new Error("ACCEPTANCE_BROWSER_STREAM_FAILED"));
			}
		} finally {
			signal?.removeEventListener("abort", abort);
			await closePage();
		}
	};
	return Object.assign(request, { destroy, end: () => {
		if (started || closed) return;
		started = true;
		if (signal?.aborted) { abort(); return; }
		signal?.addEventListener("abort", abort, { once: true });
		void read();
	} });
}

/** Adapt an authenticated employee to the existing acceptance flow's request and SSE interfaces. */
export function oidcAcceptanceTransport(origin: string, cancellation?: AcceptanceCancellation) {
	const check = (user: EmployeeSession) => {
		if (!verifiedEmployees.has(user) || verifiedPages.get(user.requestPage)?.origin !== origin)
			throw new Error(originError);
	};
	return {
		authenticatedHeaders: (user: EmployeeSession) => {
			check(user);
			return { [browserSession]: user.requestPage };
		},
		request: (method: string, path: string, { headers, signal, ...options }: BrowserOptions) => {
			const { [browserSession]: page, ...httpHeaders } = headers;
			const runSignal = cancellation?.signal;
			const combined = runSignal && signal ? AbortSignal.any([runSignal, signal]) : runSignal ?? signal;
			return browserCall(page as BrowserPage, origin, method, path, { ...options, headers: httpHeaders, signal: combined });
		},
		openEvents: (user: EmployeeSession, path: string, { lastEventId }: { method: "GET"; lastEventId?: string }, receive: ReceiveEvents) => {
			check(user);
			return browserStreamRequest(user.context, origin, path, lastEventId, receive, { signal: cancellation?.signal });
		},
	};
}
