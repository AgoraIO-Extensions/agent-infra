import dns from "node:dns";
import { validateHeaderName, validateHeaderValue, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import type { AcceptanceEventConnect, AcceptanceEventRequest } from "./acceptance-session-stream.ts";
import { browserSession } from "./oidc-acceptance.ts";

type Headers = Readonly<Record<PropertyKey, unknown>>;
type Options = { headers?: Headers; body?: object; raw?: Uint8Array; timeoutMs?: number; signal?: AbortSignal };
type Method = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
type Response = { status: number; headers: IncomingHttpHeaders; json: unknown; code?: string };
type HostResolver = {
	resolve4(hostname: string): Promise<string[]>;
	lookup: LookupFunction;
	wait(ms: number, signal?: AbortSignal): Promise<unknown>;
};
type User = { cookie: string; context?: unknown; requestPage?: unknown };
type ReceiveEvents = Parameters<AcceptanceEventConnect>[1];

const unavailable = "ACCEPTANCE_HTTP_REQUEST_FAILED";
const timeout = "ACCEPTANCE_HTTP_TIMEOUT";
const interrupted = "ACCEPTANCE_HTTP_RESPONSE_INTERRUPTED";
const invalidHeaders = "ACCEPTANCE_HTTP_HEADERS_INVALID";
const invalidOrigin = "ACCEPTANCE_ORIGIN_INVALID";
const cancelled = "ACCEPTANCE_CANCELLED";
const dnsUnavailable = "ACCEPTANCE_HTTP_DNS_FAILED";
const defaultTimeout = 60_000;
const validMethods = new Set<Method>(["GET", "HEAD", "POST", "PUT", "DELETE"]);
const safeCause = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const systemResolver: HostResolver = {
	resolve4: hostname => dns.promises.resolve4(hostname),
	lookup(hostname, options, callback) {
		if (options.all) dns.lookup(hostname, { ...options, all: true }, callback);
		else dns.lookup(hostname, { ...options, all: false }, callback);
	},
	wait: (ms, signal) => delay(ms, undefined, { signal }),
};

function combine(one?: AbortSignal, two?: AbortSignal) {
	return one && two ? AbortSignal.any([one, two]) : one ?? two;
}

function selectedOrigin(value: string) {
	const url = URL.parse(value);
	if (!url || url.protocol !== "https:" || (value !== url.origin && value !== url.origin + "/")) throw new Error(invalidOrigin);
	return url;
}

function verifyPath(origin: string, path: string) {
	if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\\#\x00-\x20\x7f]/u.test(path) ||
		URL.parse(path, origin)?.origin !== origin) throw new Error(invalidOrigin);
}

function requestHeaders(input: Headers, origin: string): OutgoingHttpHeaders {
	try {
		if (browserSession in input) throw new Error();
		const headers: OutgoingHttpHeaders = Object.create(null);
		for (const key of Reflect.ownKeys(input)) {
			if (typeof key !== "string") throw new Error();
			const name = key.toLowerCase();
			const value = input[key];
			if (name === "host" || name === "transfer-encoding" || name in headers || (name === "origin" && value !== origin) ||
				!(typeof value === "string" || typeof value === "number" || (Array.isArray(value) && value.every(each => typeof each === "string"))))
				throw new Error();
			validateHeaderName(name);
			for (const entry of Array.isArray(value) ? value : [value]) validateHeaderValue(name, String(entry));
			headers[name] = value;
		}
		return headers;
	} catch { throw new Error(invalidHeaders); }
}

/** Native HTTPS counterpart to the separately verified browser transport. */
export function createAcceptanceHttpTransport(origin: string, {
	cancellation, resolver = systemResolver,
}: { cancellation?: AcceptanceCancellation; resolver?: HostResolver } = {}) {
	const base = selectedOrigin(origin);
	const hostname = base.hostname.replace(/^\[|\]$/gu, "");
	const runSignal = cancellation?.signal;

	async function resolveHost(signal = runSignal) {
		if (signal?.aborted) throw new Error(cancelled);
		if (isIP(hostname)) return [hostname];
		for (let attempt = 1; attempt <= 5; attempt++) {
			let addresses: string[] | undefined;
			try {
				addresses = await resolver.resolve4(hostname);
			} catch { /* Retry transient DNS failures before the system resolver fallback. */ }
			if (signal?.aborted) throw new Error(cancelled);
			if (addresses?.length) return addresses;
			if (attempt < 5) {
				try { await resolver.wait(500 * attempt, signal); }
				catch { throw new Error(signal?.aborted ? cancelled : dnsUnavailable); }
			}
		}
		throw new Error(signal?.aborted ? cancelled : dnsUnavailable);
	}

	function lookupFor(signal?: AbortSignal): LookupFunction {
		return (requested, options, callback) => {
			if (requested !== hostname) { callback(new Error(invalidOrigin), ""); return; }
			resolveHost(signal).then(addresses => {
				if (signal?.aborted) callback(new Error(cancelled), "");
				else if (options.all) callback(null, addresses.map(address => ({ address, family: 4 })));
				else callback(null, addresses[0]!, 4);
			}, () => {
				if (signal?.aborted) { callback(new Error(cancelled), ""); return; }
				try { resolver.lookup(hostname, options, callback); }
				catch { callback(new Error(dnsUnavailable), ""); }
			});
		};
	}

	async function send(method: Method, path: string, {
		headers = {}, body, raw, timeoutMs = defaultTimeout, signal,
	}: Options = {}): Promise<Response> {
		verifyPath(base.origin, path);
		if (signal?.aborted) throw new Error(cancelled);
		if (!validMethods.has(method) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)
			throw new Error(unavailable);
		const explicit = requestHeaders(headers, base.origin);
		let payload: Buffer | undefined;
		try { payload = raw !== undefined ? Buffer.from(raw) : body === undefined ? undefined : Buffer.from(JSON.stringify(body)); }
		catch { throw new Error(unavailable); }
		if (explicit["content-length"] !== undefined && String(explicit["content-length"]) !== String(payload?.length ?? 0))
			throw new Error(invalidHeaders);
		const httpHeaders = { ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}), ...explicit };
		return new Promise((resolve, reject) => {
			let timedOut = false;
			const endLookup = new AbortController();
			const active = combine(signal, endLookup.signal);
			const fail = (code: string) => reject(new Error(signal?.aborted ? cancelled : timedOut ? timeout : code));
			try {
				const req = httpsRequest(base, { method, path, lookup: lookupFor(active), signal, timeout: timeoutMs,
					headers: httpHeaders, rejectUnauthorized: true }, res => {
					const chunks: Buffer[] = [];
					res.on("data", chunk => chunks.push(chunk));
					res.on("aborted", () => fail(interrupted));
					res.on("error", () => fail(interrupted));
					res.on("close", () => { if (!res.complete) fail(interrupted); });
					res.on("end", () => {
						if (signal?.aborted || !res.complete || res.statusCode === undefined) { fail(interrupted); return; }
						let json: unknown;
						try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Preserve empty and non-JSON responses. */ }
						const code = (json as { code?: unknown } | undefined | null)?.code;
						resolve({ status: res.statusCode, headers: res.headers, json, code: typeof code === "string" ? code : undefined });
					});
				});
				req.once("timeout", () => { timedOut = true; req.destroy(); fail(timeout); });
				req.once("error", () => fail(unavailable));
				req.once("close", () => { endLookup.abort(); fail(interrupted); });
				req.end(payload);
			} catch { fail(unavailable); }
		});
	}

	return {
		resolveHost: () => resolveHost(),
		async request(method: Method, path: string, options: Options = {}) {
			if (runSignal?.aborted) throw new Error(cancelled);
			// An issued write settles before the caller's cleanup. A run cancellation interrupts reads only.
			return send(method, path, { ...options, signal: combine(method === "GET" || method === "HEAD" ? runSignal : undefined, options.signal) });
		},
		releaseRequest: send,
		openEvents(user: User, path: string, { method, lastEventId, signal }: { method: "GET"; lastEventId?: string; signal?: AbortSignal },
			receive: ReceiveEvents): AcceptanceEventRequest {
			verifyPath(base.origin, path);
			const active = combine(runSignal, signal);
			if (active?.aborted) throw new Error(cancelled);
			if (method !== "GET" || !user || typeof user.cookie !== "string" || !user.cookie || user.context !== undefined || user.requestPage !== undefined ||
				browserSession in user || (lastEventId !== undefined && (typeof lastEventId !== "string" || !lastEventId || /[\r\n\0]/u.test(lastEventId))))
				throw new Error(invalidHeaders);
			const headers = requestHeaders({ cookie: user.cookie, accept: "text/event-stream", ...(lastEventId && { "last-event-id": lastEventId }) }, base.origin);
			const endLookup = new AbortController();
			const req = httpsRequest(base, { method: "GET", path, headers, lookup: lookupFor(combine(active, endLookup.signal)),
				signal: active, rejectUnauthorized: true }, receive);
			req.once("close", () => endLookup.abort());
			return {
				on: (event, listener) => req.on(event, (cause: NodeJS.ErrnoException) => {
					const error = new Error(active?.aborted ? cancelled : unavailable);
					listener(cause.code && safeCause.has(cause.code) ? Object.assign(error, { code: cause.code }) : error);
				}),
				end: () => req.end(),
				destroy: () => req.destroy(),
			};
		},
	};
}
