import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
	acceptanceCancellation,
	closeAcceptanceBrowsers,
} from "../deploy/ack/acceptance-lifecycle.ts";
import { createAcceptanceOwner } from "../deploy/ack/acceptance-owner.ts";
import { runAcceptance } from "../deploy/ack/acceptance-run.ts";
import { browserSession } from "../deploy/ack/oidc-acceptance.ts";

const origin = "https://acceptance.invalid";
const boundOwnerId = "fixture-owner";
const session = "__Host-platform-session=synthetic-session";
const raw = session + "; Secure; HttpOnly; Path=/; SameSite=Lax";
const account = { username: "synthetic-user", password: "synthetic-password" };

function compatibility({
	readId = boundOwnerId,
	setCookies = [raw],
	loginStatus = 204,
} = {}) {
	const calls = [];
	const http = {
		async request(method, path, options) {
			calls.push([method, path]);
			if (path === "/auth/login") {
				assert.ok(
					options.headers.origin === origin &&
						options.body.login === account.username &&
						options.body.password === account.password,
				);
				return {
					status: loginStatus,
					headers: { "set-cookie": setCookies },
					json: { code: "synthetic-private-code" },
				};
			}
			assert.ok(options.headers.cookie === session);
			if (path === "/api/v1/session")
				return { status: 200, json: { user: { userId: readId } } };
			return { status: 204 };
		},
		async releaseRequest(method, path, options) {
			assert.ok(options.headers.cookie === session);
			calls.push([method, path]);
			return { status: 200 };
		},
		openEvents() {
			throw Error("unexpected native events");
		},
	};
	return { http, calls };
}

test("compatibility login leaves cookie material out of Owner serialization and binds the actual session", async () => {
	const f = compatibility();
	const cancellation = acceptanceCancellation();
	const adapter = createAcceptanceOwner({
		origin,
		boundOwnerId,
		mode: "compatibility",
		account,
		http: f.http,
	});
	const login = await adapter.loginOwner(cancellation);
	assert.equal(login.mode, "compatibility");
	assert.ok(Object.isFrozen(login));
	assert.deepEqual(JSON.parse(JSON.stringify(login.user)), {
		name: "owner",
		userId: boundOwnerId,
	});
	assert.ok(
		login.user.raw === raw &&
			adapter.authenticatedHeaders(login.user).cookie === session,
	);
	assert.throws(() => adapter.authenticatedHeaders({ ...login.user }), {
		message: "ACCEPTANCE_OWNER_UNVERIFIED",
	});
	assert.deepEqual(f.calls, [
		["POST", "/auth/login"],
		["GET", "/api/v1/session"],
	]);
	assert.equal(
		(
			await adapter.request("GET", "/fixture", {
				headers: adapter.ownedHeaders(login.user),
			})
		).status,
		204,
	);
	cancellation.cancel();
	await assert.rejects(
		adapter.request("GET", "/fixture", {
			headers: adapter.ownedHeaders(login.user),
		}),
		{ message: "ACCEPTANCE_CANCELLED" },
	);
	assert.equal(
		(
			await adapter.releaseRequest("DELETE", "/fixture", {
				headers: adapter.ownedHeaders(login.user),
			})
		).status,
		200,
	);
});

test("wrong or absent deployment binding, malformed responses and ambiguous cookies fail closed", async () => {
	const cancellation = acceptanceCancellation();
	for (const bound of [undefined, "", "wrong\r\nvalue"]) {
		const f = compatibility();
		const adapter = createAcceptanceOwner({
			origin,
			boundOwnerId: bound,
			mode: "compatibility",
			account,
			http: f.http,
		});
		await assert.rejects(adapter.loginOwner(cancellation), {
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		});
		assert.deepEqual(f.calls, []);
	}
	for (const [fixture, expected, count] of [
		[{ readId: "other-employee" }, "ACCEPTANCE_OWNER_MISMATCH", 2],
		[{ readId: { synthetic: "body" } }, "ACCEPTANCE_OWNER_SESSION_INVALID", 2],
		[{ setCookies: [raw, raw] }, "ACCEPTANCE_OWNER_LOGIN_FAILED", 1],
		[{ setCookies: ["wrong=synthetic"] }, "ACCEPTANCE_OWNER_LOGIN_FAILED", 1],
		[
			{ setCookies: [session + "\r\nExtra: synthetic"] },
			"ACCEPTANCE_OWNER_LOGIN_FAILED",
			1,
		],
		[{ loginStatus: 303 }, "ACCEPTANCE_OWNER_LOGIN_FAILED", 1],
	]) {
		const f = compatibility(fixture);
		const adapter = createAcceptanceOwner({
			origin,
			boundOwnerId,
			mode: "compatibility",
			account,
			http: f.http,
		});
		await assert.rejects(adapter.loginOwner(cancellation), {
			message: expected,
		});
		await assert.rejects(adapter.loginOwner(cancellation), {
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		});
		await assert.rejects(
			adapter.request("GET", "/api/fixture", { headers: { cookie: session } }),
			{ message: "ACCEPTANCE_OWNER_UNVERIFIED" },
		);
		assert.equal(f.calls.length, count);
	}
	for (const bad of [
		"http://acceptance.invalid",
		"https://account@acceptance.invalid",
		`${origin}/path`,
	]) {
		assert.throws(
			() =>
				createAcceptanceOwner({
					origin: bad,
					boundOwnerId,
					mode: "compatibility",
					account,
					http: compatibility().http,
				}),
			{ message: "ACCEPTANCE_ORIGIN_INVALID" },
		);
	}
});

test("an issued or interrupted login cannot replay or expose a late session", async () => {
	for (const failure of ["cancel", "unknown"]) {
		const cancellation = acceptanceCancellation();
		const issued = Promise.withResolvers();
		const response = Promise.withResolvers();
		let calls = 0;
		const http = {
			...compatibility().http,
			async request(method, path) {
				calls++;
				assert.deepEqual([method, path], ["POST", "/auth/login"]);
				issued.resolve();
				return response.promise;
			},
		};
		const adapter = createAcceptanceOwner({
			origin,
			boundOwnerId,
			mode: "compatibility",
			account,
			http,
		});
		const login = adapter.loginOwner(cancellation);
		const failed = assert.rejects(login, {
			message:
				failure === "cancel"
					? "ACCEPTANCE_CANCELLED"
					: "ACCEPTANCE_OWNER_LOGIN_FAILED",
		});
		await issued.promise;
		if (failure === "cancel") {
			cancellation.cancel();
			response.resolve({ status: 204, headers: { "set-cookie": [raw] } });
		} else response.reject(new Error("synthetic private exception"));
		await failed;
		await assert.rejects(adapter.loginOwner(cancellation));
		assert.equal(calls, 1);
	}
});

async function bindingServer(
	t,
	{
		loginStatus = 204,
		sessionStatus = 200,
		sessionId = boundOwnerId,
		beforeSession = async () => {},
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "acceptance-owner-binding-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const key = join(dir, "key.pem");
	const cert = join(dir, "cert.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	const defaultAuthorities = getCACertificates("default");
	setDefaultCACertificates([...defaultAuthorities, readFileSync(cert, "utf8")]);
	t.after(() => setDefaultCACertificates(defaultAuthorities));
	const calls = [];
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		async (req, res) => {
			calls.push([req.method, req.url]);
			if (req.url === "/auth/login") {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				assert.ok(req.headers.origin === target);
				assert.ok(
					Buffer.concat(chunks).toString() ===
						JSON.stringify({
							login: account.username,
							password: account.password,
						}),
				);
				if (loginStatus === "unknown") return req.socket.destroy();
				res
					.writeHead(loginStatus, {
						"set-cookie": raw,
						...(loginStatus === 307 && {
							location: "https://redirect.invalid/login",
						}),
					})
					.end();
			} else if (req.url === "/api/v1/session") {
				assert.ok(req.headers.cookie === session);
				await beforeSession();
				res
					.writeHead(sessionStatus, {
						"content-type": "application/json",
						...(sessionStatus === 307 && {
							location: "https://redirect.invalid/session",
						}),
					})
					.end(
						JSON.stringify({
							schemaVersion: 1,
							user: {
								userId: sessionId,
								roles: ["employee"],
								displayName: "synthetic-session-body",
							},
						}),
					);
			} else {
				res.writeHead(204).end();
			}
		},
	);
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const target = `https://127.0.0.1:${server.address().port}`;
	return { target, calls };
}

test("explicit compatibility binding verifies the Session over selected HTTPS and exposes no acceptance channel", async (t) => {
	const { target, calls } = await bindingServer(t);
	const cancellation = acceptanceCancellation();
	const f = compatibility({ readId: "forged-owner" });
	const adapter = createAcceptanceOwner({
		origin: target,
		mode: "compatibility",
		bindIdentities: true,
		stopAgents: false,
		account,
		http: f.http,
	});
	const result = await adapter.loginOwner(cancellation);
	assert.deepEqual(JSON.parse(JSON.stringify(result)), {
		mode: "compatibility-binding",
		binding: {},
	});
	assert.equal(Reflect.ownKeys(result.binding).length, 0);
	assert.equal(
		adapter.consumeCompatibilityBinding(result.binding, {
			origin: target,
			cancellation,
		}),
		boundOwnerId,
	);
	assert.throws(
		() =>
			adapter.consumeCompatibilityBinding(result.binding, {
				origin: target,
				cancellation,
			}),
		{
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		},
	);
	for (const operation of [adapter.request, adapter.releaseRequest]) {
		await assert.rejects(
			operation("GET", "/fixture", { headers: { cookie: session } }),
			{
				message: "ACCEPTANCE_OWNER_UNVERIFIED",
			},
		);
	}
	assert.throws(() => adapter.authenticatedHeaders(result.binding), {
		message: "ACCEPTANCE_OWNER_UNVERIFIED",
	});
	assert.throws(
		() =>
			adapter.openEvents(
				result.binding,
				"/events",
				{ method: "GET" },
				() => {},
			),
		{
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		},
	);
	assert.deepEqual(f.calls, []);
	assert.deepEqual(calls, [
		["POST", "/auth/login"],
		["GET", "/api/v1/session"],
	]);
});

test("explicit compatibility login reuses a matching Owner and never logs in twice", async (t) => {
	const { target, calls } = await bindingServer(t);
	const adapter = createAcceptanceOwner({
		origin: target,
		mode: "compatibility",
		bindIdentities: true,
		boundOwnerId,
		account,
	});
	const cancellation = acceptanceCancellation();
	const login = await adapter.loginOwner(cancellation);
	assert.equal(login.mode, "compatibility");
	assert.equal(login.user.userId, boundOwnerId);
	await assert.rejects(adapter.loginOwner(cancellation), {
		message: "ACCEPTANCE_OWNER_UNVERIFIED",
	});
	assert.throws(
		() =>
			adapter.consumeCompatibilityBinding(login.user, {
				origin: target,
				cancellation,
			}),
		{
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		},
	);
	await adapter.request("GET", "/fixture", {
		headers: adapter.ownedHeaders(login.user),
	});
	assert.deepEqual(calls, [
		["POST", "/auth/login"],
		["GET", "/api/v1/session"],
		["GET", "/fixture"],
	]);
});

test("replacement only grants a single consumption to the same active adapter, origin and run", async (t) => {
	const { target, calls } = await bindingServer(t);
	const cancellation = acceptanceCancellation();
	const selected = {
		origin: target,
		mode: "compatibility",
		bindIdentities: true,
		boundOwnerId: "prior-fixture-owner",
		account,
	};
	const adapter = createAcceptanceOwner(selected);
	const other = createAcceptanceOwner(selected);
	const [first, second] = await Promise.all([
		adapter.loginOwner(cancellation),
		other.loginOwner(cancellation),
	]);
	const current = { origin: target, cancellation };
	for (const [owner, binding, run] of [
		[adapter, { ...first.binding }, current],
		[adapter, boundOwnerId, current],
		[adapter, { userId: boundOwnerId, name: "owner" }, current],
		[adapter, second.binding, current],
		[other, first.binding, current],
		[adapter, first.binding, { ...current, origin }],
		[adapter, first.binding, { ...current, cancellation: { ...cancellation } }],
		[
			adapter,
			first.binding,
			{ origin: target, cancellation: acceptanceCancellation() },
		],
	]) {
		assert.throws(() => owner.consumeCompatibilityBinding(binding, run), {
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		});
	}
	assert.equal(
		adapter.consumeCompatibilityBinding(first.binding, current),
		boundOwnerId,
	);
	await assert.rejects(adapter.loginOwner(cancellation), {
		message: "ACCEPTANCE_OWNER_UNVERIFIED",
	});
	cancellation.cancel();
	assert.throws(
		() => other.consumeCompatibilityBinding(second.binding, current),
		{ message: "ACCEPTANCE_CANCELLED" },
	);
	assert.equal(calls.filter(([, path]) => path === "/auth/login").length, 2);
	assert.equal(
		calls.filter(([, path]) => path === "/api/v1/session").length,
		2,
	);
});

test("stop or absent opt-in preserves ordinary login and missing-binding rejection", async () => {
	for (const { bindIdentities, stopAgents } of [
		{ bindIdentities: false },
		{ bindIdentities: true, stopAgents: true },
	]) {
		const f = compatibility();
		const selected = {
			origin,
			mode: "compatibility",
			account,
			http: f.http,
			bindIdentities,
			stopAgents,
		};
		await assert.rejects(
			createAcceptanceOwner(selected).loginOwner(acceptanceCancellation()),
			{
				message: "ACCEPTANCE_OWNER_UNVERIFIED",
			},
		);
		assert.deepEqual(f.calls, []);
		const wrong = createAcceptanceOwner({
			...selected,
			boundOwnerId: "prior-fixture-owner",
		});
		await assert.rejects(wrong.loginOwner(acceptanceCancellation()), {
			message: "ACCEPTANCE_OWNER_MISMATCH",
		});
		assert.equal(f.calls.length, 2);
		const matching = createAcceptanceOwner({ ...selected, boundOwnerId });
		assert.equal(
			(await matching.loginOwner(acceptanceCancellation())).mode,
			"compatibility",
		);
		assert.equal(f.calls.length, 4);
	}
	for (const extra of [{ stopAgents: "false" }, { bindIdentities: "true" }]) {
		assert.throws(
			() =>
				createAcceptanceOwner({
					origin,
					mode: "compatibility",
					account,
					...extra,
				}),
			{
				message: "ACCEPTANCE_OWNER_UNVERIFIED",
			},
		);
	}
});

test("explicit binding rejects redirects, unknown login, denied or invalid Session, and cannot replay", async (t) => {
	for (const [fixture, message, count] of [
		[{ loginStatus: 401 }, "ACCEPTANCE_OWNER_LOGIN_FAILED", 1],
		[{ loginStatus: 307 }, "ACCEPTANCE_OWNER_LOGIN_FAILED", 1],
		[{ loginStatus: "unknown" }, "ACCEPTANCE_OWNER_LOGIN_FAILED", 1],
		[{ sessionStatus: 403 }, "ACCEPTANCE_OWNER_SESSION_INVALID", 2],
		[{ sessionStatus: 307 }, "ACCEPTANCE_OWNER_SESSION_INVALID", 2],
		[
			{ sessionId: "synthetic-session-body\n" },
			"ACCEPTANCE_OWNER_SESSION_INVALID",
			2,
		],
	]) {
		await t.test(JSON.stringify(fixture), async (caseTest) => {
			const { target, calls } = await bindingServer(caseTest, fixture);
			const adapter = createAcceptanceOwner({
				origin: target,
				mode: "compatibility",
				bindIdentities: true,
				account,
			});
			const cancellation = acceptanceCancellation();
			await assert.rejects(adapter.loginOwner(cancellation), { message });
			await assert.rejects(adapter.loginOwner(cancellation), {
				message: "ACCEPTANCE_OWNER_UNVERIFIED",
			});
			assert.throws(
				() =>
					adapter.consumeCompatibilityBinding(
						{},
						{ origin: target, cancellation },
					),
				{
					message: "ACCEPTANCE_OWNER_UNVERIFIED",
				},
			);
			assert.equal(calls.length, count);
		});
	}
});

test("cancelling the Session read discards a late replacement and blocks another login", async (t) => {
	const reading = Promise.withResolvers();
	const response = Promise.withResolvers();
	const { target, calls } = await bindingServer(t, {
		beforeSession: async () => {
			reading.resolve();
			await response.promise;
		},
	});
	const adapter = createAcceptanceOwner({
		origin: target,
		mode: "compatibility",
		bindIdentities: true,
		account,
	});
	const cancelled = acceptanceCancellation();
	cancelled.cancel();
	await assert.rejects(adapter.loginOwner(cancelled), {
		message: "ACCEPTANCE_CANCELLED",
	});
	assert.deepEqual(calls, []);
	const cancellation = acceptanceCancellation();
	const failed = assert.rejects(adapter.loginOwner(cancellation), {
		message: "ACCEPTANCE_CANCELLED",
	});
	await reading.promise;
	cancellation.cancel();
	response.resolve();
	await failed;
	await assert.rejects(adapter.loginOwner(acceptanceCancellation()), {
		message: "ACCEPTANCE_OWNER_UNVERIFIED",
	});
	assert.deepEqual(calls, [
		["POST", "/auth/login"],
		["GET", "/api/v1/session"],
	]);
});

test("an unbound compatibility result cannot sign off or proceed through the acceptance runner", async (t) => {
	const { target, calls } = await bindingServer(t);
	const adapter = createAcceptanceOwner({
		origin: target,
		mode: "compatibility",
		bindIdentities: true,
		account,
	});
	const receipt = await runAcceptance({
		...adapter,
		origin: target,
		env: "synthetic",
		cancellation: acceptanceCancellation(),
		relayKey: "synthetic-relay-key",
		templates: ["codex"],
		loginBrowsers: [],
		templateJourney: async () => {
			assert.fail("unexpected template journey");
		},
	});
	assert.equal(receipt.passed, false);
	assert.equal(receipt.subjectCount, 0);
	assert.equal(receipt.primarySubjectVerified, false);
	assert.equal(receipt.humanOwnerVerified, false);
	assert.equal(receipt.users, undefined);
	const encoded = JSON.stringify(receipt);
	for (const privateValue of [
		boundOwnerId,
		session,
		account.username,
		account.password,
		"synthetic-session-body",
	])
		assert.ok(!encoded.includes(privateValue));
	assert.deepEqual(calls, [
		["POST", "/auth/login"],
		["GET", "/api/v1/session"],
	]);
});

function employeeBrowser({
	employee = boundOwnerId,
	callbackOrigin = origin,
	hosted = false,
	launchBarrier,
} = {}) {
	const calls = [];
	const browsers = [];
	const launched = Promise.withResolvers();
	const closed = Promise.withResolvers();
	let popup;
	let document = "";
	const authenticated = {
		url: () => document,
		async evaluate(_evaluate, options) {
			if (options.url) {
				const selected = new URL(options.url);
				assert.equal(selected.origin, origin);
				calls.push([options.method, selected.pathname]);
				return selected.pathname === "/api/v1/session"
					? { status: 200, headers: {}, json: { user: { userId: employee } } }
					: { status: 200, headers: {}, json: { fixture: true } };
			}
			if (options.document)
				return options.document === document && options.origin === origin;
		},
		close: async () => {
			calls.push("close-page");
		},
	};
	const page = {
		bringToFront: async () => {},
		async goto(url) {
			assert.equal(url, origin + "/auth/oidc/login");
			calls.push("oidc-navigation");
		},
		async waitForURL(accept) {
			if (!accept(new URL(callbackOrigin)))
				throw Error("synthetic foreign callback response");
		},
		waitForEvent(_event, { predicate }) {
			popup = { ...Promise.withResolvers(), predicate };
			return popup.promise;
		},
		async evaluate(_evaluate, options) {
			document = options.document;
			assert.ok(popup.predicate(authenticated));
			popup.resolve(authenticated);
		},
	};
	const browser = {
		async newContext(settings) {
			assert.deepEqual(settings, {
				viewport: { width: 1440, height: 1000 },
				serviceWorkers: "block",
			});
			return { newPage: async () => page };
		},
		async close() {
			calls.push("close-browser");
			closed.resolve();
		},
	};
	const launch = async (channel) => {
		calls.push(channel);
		launched.resolve();
		await launchBarrier?.promise;
		return browser;
	};
	const chromium = { launch: async () => launch("local") };
	const desktop = hosted
		? {
				async launch(options) {
					assert.deepEqual(options, {
						chromium,
						name: "owner",
						address: "127.0.0.1",
					});
					return launch("hosted");
				},
				async signedIn(name) {
					assert.equal(name, "owner");
					calls.push("signed-in");
				},
				async close() {
					calls.push("close-desktop");
				},
			}
		: undefined;
	return {
		calls,
		launched,
		closed,
		browsers,
		desktop,
		inputs: {
			mode: "oidc",
			origin,
			boundOwnerId,
			chromium,
			browsers,
			desktop,
			resolveHost: async () => ["127.0.0.1"],
		},
	};
}

test("local and hosted Owner login retain the original verified browser and never pass it to native HTTPS", async () => {
	for (const hosted of [false, true]) {
		const f = employeeBrowser({ hosted });
		const cancellation = acceptanceCancellation();
		const adapter = createAcceptanceOwner(f.inputs);
		const login = await adapter.loginOwner(cancellation);
		assert.equal(login.mode, "oidc");
		assert.ok(Object.isFrozen(login));
		assert.equal(login.user.name, "owner");
		const headers = adapter.ownedHeaders(login.user);
		assert.ok(
			headers[browserSession] === login.user.requestPage &&
				!("cookie" in headers),
		);
		await assert.rejects(
			adapter.request("GET", "//outside.invalid/fixture", { headers }),
			{ message: "ACCEPTANCE_ORIGIN_INVALID" },
		);
		await assert.rejects(
			adapter.request("GET", "/fixture", { headers: { cookie: session } }),
			{ message: "ACCEPTANCE_OWNER_UNVERIFIED" },
		);
		assert.equal(
			(await adapter.request("GET", "/fixture", { headers })).status,
			200,
		);
		cancellation.cancel();
		assert.equal(
			(await adapter.releaseRequest("DELETE", "/fixture", { headers })).status,
			200,
		);
		await closeAcceptanceBrowsers(f.browsers, f.desktop, {});
		assert.deepEqual(f.calls, [
			hosted ? "hosted" : "local",
			"oidc-navigation",
			["GET", "/api/v1/session"],
			...(hosted ? ["signed-in"] : []),
			["GET", "/fixture"],
			["DELETE", "/fixture"],
			"close-browser",
			...(hosted ? ["close-desktop"] : []),
		]);
	}
});

test("OIDC mismatch and foreign callbacks fail closed without compatibility fallback", async () => {
	for (const scenario of [
		{ employee: "other-employee" },
		{ callbackOrigin: "https://outside.invalid" },
	]) {
		const f = employeeBrowser(scenario);
		const native = compatibility();
		const adapter = createAcceptanceOwner({
			...f.inputs,
			account,
			http: native.http,
		});
		await assert.rejects(adapter.loginOwner(acceptanceCancellation()), {
			message: "ACCEPTANCE_OWNER_OIDC_UNVERIFIED",
		});
		await assert.rejects(
			adapter.request("GET", "/fixture", { headers: { cookie: session } }),
			{ message: "ACCEPTANCE_OWNER_UNVERIFIED" },
		);
		assert.deepEqual(native.calls, []);
		assert.equal(f.calls.at(-1), "close-browser");
	}
});

test("cancelling hosted OIDC prevents a late launch from opening the login page", async () => {
	const launchBarrier = Promise.withResolvers();
	const f = employeeBrowser({ hosted: true, launchBarrier });
	const cancellation = acceptanceCancellation();
	const adapter = createAcceptanceOwner(f.inputs);
	const failed = assert.rejects(adapter.loginOwner(cancellation), {
		message: "ACCEPTANCE_CANCELLED",
	});
	await f.launched.promise;
	cancellation.cancel();
	await failed;
	await closeAcceptanceBrowsers(f.browsers, f.desktop, {});
	launchBarrier.resolve();
	await f.closed.promise;
	assert.deepEqual(f.calls, ["hosted", "close-desktop", "close-browser"]);
});
