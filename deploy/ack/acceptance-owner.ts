import { isIP } from "node:net";
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import type { AcceptanceEventConnect } from "./acceptance-session-stream.ts";
import { browserSession, oidcAcceptanceTransport, signInEmployee } from "./oidc-acceptance.ts";

type Employee = Awaited<ReturnType<typeof signInEmployee>>;
type BrowserInputs = Pick<Parameters<typeof signInEmployee>[0], "chromium" | "browsers" | "desktop">;
type CompatibilityOwner = Readonly<{ name: "owner"; userId: string; cookie: string; raw: string }>;
type Owner = CompatibilityOwner | Employee;
type Login = { mode: "compatibility"; user: CompatibilityOwner } | { mode: "oidc"; user: Employee };
type Headers = Readonly<Record<PropertyKey, unknown>>;
type Method = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
type Options = { headers: Headers; body?: object; raw?: Uint8Array; signal?: AbortSignal; timeoutMs?: number };
type Response = { status: number; headers?: Readonly<Record<string, unknown>>; json?: unknown; code?: string };
type Request = (method: Method, path: string, options: Options) => Promise<Response>;
type EventOptions = { method: "GET"; lastEventId?: string };
type OpenEvents<User> = (user: User, path: string, options: EventOptions, receive: Parameters<AcceptanceEventConnect>[1]) => ReturnType<AcceptanceEventConnect>;
type NativeTransport = { request: Request; releaseRequest: Request; openEvents: OpenEvents<CompatibilityOwner> };
type LoginOptions = { origin: string; boundOwnerId?: string } & (
	{ mode: "compatibility"; account?: { username: string; password: string }; http: NativeTransport } |
	({ mode: "oidc"; resolveHost: () => Promise<readonly string[]> } & BrowserInputs)
);

const originError = "ACCEPTANCE_ORIGIN_INVALID";
const cancelled = "ACCEPTANCE_CANCELLED";
const ownerError = "ACCEPTANCE_OWNER_UNVERIFIED";
const accountError = "ACCEPTANCE_OWNER_CREDENTIALS_INVALID";
const loginError = "ACCEPTANCE_OWNER_LOGIN_FAILED";
const sessionError = "ACCEPTANCE_OWNER_SESSION_INVALID";
const identityError = "ACCEPTANCE_OWNER_MISMATCH";
const oidcError = "ACCEPTANCE_OWNER_OIDC_UNVERIFIED";
const requestError = "ACCEPTANCE_OWNER_REQUEST_FAILED";
const ownerId = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const cookieName = "__Host-platform-session=";
const confirmedCookie = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;

function requireActive(signal?: AbortSignal) {
	if (signal?.aborted) throw new Error(cancelled);
}

function sameOriginPath(origin: string, path: string) {
	if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\\#\x00-\x20\x7f]/u.test(path) ||
		URL.parse(path, origin)?.origin !== origin) throw new Error(originError);
}

function compatibilityOwner(expectedId: string, raw: string, cookie: string): CompatibilityOwner {
	// Existing consumers can use the cookies in memory. Object copies and receipts only see the public identity.
	return Object.freeze(Object.defineProperties({ name: "owner", userId: expectedId }, {
		raw: { value: raw }, cookie: { value: cookie },
	})) as CompatibilityOwner;
}

async function compatibilityLogin(origin: string, expectedId: string, mode: Extract<LoginOptions, { mode: "compatibility" }>,
	cancellation: AcceptanceCancellation) {
	const { account, http } = mode;
	if (typeof account?.username !== "string" || !account.username || typeof account.password !== "string" || !account.password)
		throw new Error(accountError);
	let response: Response;
	try {
		response = await cancellation.request("POST", () => http.request("POST", "/auth/login", {
			headers: { origin }, body: { login: account.username, password: account.password },
		}));
	} catch {
		requireActive(cancellation.signal);
		throw new Error(loginError);
	}
	requireActive(cancellation.signal);
	const returned = response?.headers?.["set-cookie"];
	const sessions = Array.isArray(returned) ? returned.filter(value => typeof value === "string" && value.startsWith(cookieName)) : [];
	const raw = sessions[0];
	const cookie = raw?.split(";", 1)[0];
	if (response?.status !== 204 || sessions.length !== 1 || /[\r\n\0]/u.test(raw) || !confirmedCookie.test(cookie?.slice(cookieName.length) ?? ""))
		throw new Error(loginError);
	let checked: Response;
	try {
		checked = await cancellation.untilCancelled(() => http.request("GET", "/api/v1/session", {
			headers: { cookie }, signal: cancellation.signal,
		}));
	} catch {
		requireActive(cancellation.signal);
		throw new Error(sessionError);
	}
	requireActive(cancellation.signal);
	const verifiedId = (checked?.json as { user?: { userId?: unknown } } | undefined)?.user?.userId;
	if (checked?.status !== 200 || typeof verifiedId !== "string" || !ownerId.test(verifiedId)) throw new Error(sessionError);
	if (verifiedId !== expectedId) throw new Error(identityError);
	return compatibilityOwner(verifiedId, raw, cookie);
}

/** Adapt the preselected Owner login and keep its verified request channel for the current run. */
export function createAcceptanceOwner(selection: LoginOptions) {
	const config = { ...selection };
	const { origin, boundOwnerId, mode } = config;
	const selected = URL.parse(origin);
	if (!selected || selected.protocol !== "https:" || origin !== selected.origin) throw new Error(originError);
	if (mode !== "compatibility" && mode !== "oidc") throw new Error(ownerError);
	const oidcRelease = mode === "oidc" ? oidcAcceptanceTransport(origin) : undefined;
	let login: Login | undefined;
	let active: AcceptanceCancellation | undefined;

	async function loginOwner(cancellation: AcceptanceCancellation): Promise<Login> {
		requireActive(cancellation.signal);
		if (active || typeof boundOwnerId !== "string" || !ownerId.test(boundOwnerId)) throw new Error(ownerError);
		// Keep the attempt single-use even when an already-dispatched login has an unknown outcome.
		active = cancellation;
		if (config.mode === "compatibility") {
			const user = await compatibilityLogin(origin, boundOwnerId, config, cancellation);
			return login = Object.freeze({ mode: "compatibility", user });
		}
		try {
			const [address] = await cancellation.untilCancelled(config.resolveHost);
			if (!address || !isIP(address)) throw new Error(oidcError);
			const user = await cancellation.untilCancelled(() => signInEmployee({
				origin, name: "owner", expectedUserId: boundOwnerId, address, chromium: config.chromium,
				browsers: config.browsers, desktop: config.desktop, signal: cancellation.signal,
			}));
			requireActive(cancellation.signal);
			oidcRelease!.authenticatedHeaders(user);
			return login = Object.freeze({ mode: "oidc", user });
		} catch {
			requireActive(cancellation.signal);
			throw new Error(oidcError);
		}
	}

	function authenticatedHeaders(user: Owner): Headers {
		if (!login || login.user !== user) throw new Error(ownerError);
		return login.mode === "oidc" ? oidcRelease!.authenticatedHeaders(login.user) : { cookie: login.user.cookie };
	}

	async function send(release: boolean, method: Method, path: string, options: Options): Promise<Response> {
		sameOriginPath(origin, path);
		if (!login) throw new Error(ownerError);
		if (!release) requireActive(active?.signal);
		const headers = options?.headers;
		if (!headers || (login.mode === "compatibility"
			? browserSession in headers || headers.cookie !== login.user.cookie
			: headers[browserSession] !== login.user.requestPage)) throw new Error(ownerError);
		try {
			const request = (): Promise<Response> => config.mode === "oidc"
				? (release ? oidcRelease! : oidcAcceptanceTransport(origin, active)).request(method, path, options)
				: (release ? config.http.releaseRequest(method, path, options) : config.http.request(method, path, options));
			return !release && active && (method === "GET" || method === "HEAD") ? await active.untilCancelled(request) : await request();
		} catch {
			if (!release) requireActive(active?.signal);
			throw new Error(requestError);
		}
	}

	const openEvents: OpenEvents<Owner> = (user, path, options, receive) => {
		sameOriginPath(origin, path);
		requireActive(active?.signal);
		if (!login || login.user !== user || options.method !== "GET") throw new Error(ownerError);
		try {
			if (login.mode === "oidc") return oidcAcceptanceTransport(origin, active).openEvents(login.user, path, options, receive);
			if (config.mode === "compatibility") return config.http.openEvents(login.user, path, options, receive);
			throw new Error(requestError);
		} catch { throw new Error(requestError); }
	};

	return {
		loginOwner, authenticatedHeaders, openEvents,
		ownedHeaders: (user: Owner) => ({ ...authenticatedHeaders(user), origin }),
		request: (method: Method, path: string, options: Options) => send(false, method, path, options),
		releaseRequest: (method: Method, path: string, options: Options) => send(true, method, path, options),
	};
}
