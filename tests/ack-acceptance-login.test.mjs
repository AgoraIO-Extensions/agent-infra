import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readAcceptanceInputs } from "../deploy/ack/acceptance-inputs.ts";
import { acceptanceCancellation } from "../deploy/ack/acceptance-lifecycle.ts";
import { withAcceptanceLogin } from "../deploy/ack/acceptance-login.ts";
import { runAcceptance } from "../deploy/ack/acceptance-run.ts";
import { oidcAcceptanceTransport } from "../deploy/ack/oidc-acceptance.ts";

test("compatibility assembles without a Playwright checkout or process listeners", async () => {
	const origin = "https://synthetic.invalid";
	const cancellation = acceptanceCancellation();
	const snapshot = process.listeners("SIGINT");
	const result = await withAcceptanceLogin(
		{
			target: { environment: "p1", origin, deploymentRoot: "/unused" },
			input: {
				host: "synthetic.invalid",
				selection: {
					env: "p1",
					origin,
					bindIdentities: false,
					stopAgents: false,
				},
				login: {
					mode: "compatibility",
					account: { username: "fixture", password: "fixture-password" },
				},
				identity: { state: "bound", boundOwnerId: "fixture-owner" },
			},
			cancellation,
			cleanup: {},
		},
		async (scope) => {
			assert.equal(scope.state, "bound");
			assert.deepEqual(scope.loginBrowsers, []);
			assert.equal(scope.desktop, undefined);
			assert.deepEqual(process.listeners("SIGINT"), snapshot);
			return "used";
		},
	);
	assert.equal(result, "used");
	assert.deepEqual(process.listeners("SIGINT"), snapshot);
});

const origin = "https://127.0.0.1";
const boundOwnerId = "synthetic-original-owner";
const pendingOwner = "synthetic-pending-owner";
const relayKey = "synthetic-relay-key";
const packageBridge = Symbol.for("agent-infra synthetic acceptance chromium");
const image = (role) =>
	`registry.invalid/synthetic/${role}@sha256:${"a".repeat(64)}`;

function employeeBrowser(
	trace,
	{ employee = boundOwnerId, callbackOrigin = origin, launchError, admit } = {},
) {
	let popup;
	let document;
	const requestPage = {
		url: () => document,
		async evaluate(_callback, options) {
			if (options.url) {
				const selected = new URL(options.url);
				assert.equal(selected.origin, origin);
				trace.push(
					selected.pathname === "/api/v1/session" ? "session" : "owner-request",
				);
				return selected.pathname === "/api/v1/session"
					? { status: 200, headers: {}, json: { user: { userId: employee } } }
					: { status: 200, headers: {}, json: { items: [], nextCursor: null } };
			}
			return options.document === document && options.origin === origin;
		},
		close: async () => {},
	};
	const page = {
		bringToFront: async () => {},
		async goto(url) {
			assert.equal(url, origin + "/auth/oidc/login");
			trace.push("navigation");
		},
		async waitForURL(accept) {
			if (!accept(new URL(callbackOrigin)))
				throw Error("synthetic-private-foreign-origin");
		},
		waitForEvent(_event, { predicate }) {
			popup = { ...Promise.withResolvers(), predicate };
			return popup.promise;
		},
		async evaluate(_callback, options) {
			document = options.document;
			assert.ok(popup.predicate(requestPage));
			popup.resolve(requestPage);
		},
	};
	const browser = {
		async newContext(settings) {
			assert.deepEqual(settings, {
				viewport: { width: 1440, height: 1000 },
				serviceWorkers: "block",
			});
			trace.push("context");
			return { newPage: async () => page };
		},
		async close() {
			trace.push("browser-closed");
		},
	};
	return {
		async launch(options) {
			trace.push("launch");
			assert.deepEqual(options, {
				channel: "chrome",
				headless: false,
				args: ["--host-resolver-rules=MAP 127.0.0.1 127.0.0.1"],
			});
			if (launchError) throw Error("synthetic-private-launch-error");
			await admit?.();
			return browser;
		},
		async connect(endpoint, options) {
			trace.push("connect");
			assert.equal(options.timeout, 20_000);
			assert.ok(/^ws:\/\/127\.0\.0\.1:23041\/[a-f0-9]{64}$/u.test(endpoint));
			await admit?.();
			return browser;
		},
	};
}

async function fixture(
	t,
	{
		env = "p1",
		desktop = "local",
		pending = false,
		flags = [],
		browserOptions,
		usePackage = true,
		targetOrigin = origin,
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "acceptance-login-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const deployment = join(root, "deployment");
	const worktree = join(root, "app");
	const web = join(worktree, "apps/web");
	const trace = [];
	const bridge = globalThis[packageBridge];
	globalThis[packageBridge] = employeeBrowser(trace, browserOptions);
	t.after(() => {
		globalThis[packageBridge] = bridge;
	});
	function put(path, contents) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(
			path,
			typeof contents === "string" ? contents : JSON.stringify(contents),
			{ mode: 0o600 },
		);
		return path;
	}
	put(join(web, "package.json"), { name: "synthetic-app" });
	if (usePackage) {
		const packages = join(web, "node_modules");
		for (const dependency of [
			"@playwright/test",
			"playwright",
			"playwright-core",
		])
			put(join(packages, dependency, "package.json"), {
				name: dependency,
				main: "index.cjs",
			});
		put(
			join(packages, "@playwright/test/index.cjs"),
			'module.exports = { chromium: globalThis[Symbol.for("agent-infra synthetic acceptance chromium")] };',
		);
	}
	put(
		join(deployment, `values-${env}.yaml`),
		`publicOrigin: ${targetOrigin}\nplatformWeb:\n  loginMode: oidc\n`,
	);
	put(join(deployment, "environments", env, "template-preflight.json"), {
		templates: { pi: { modelId: "test-model", reasoningLevel: "low" } },
	});
	put(
		join(deployment, ".secrets", env, "config/api/deployment-identities.json"),
		{
			schemaVersion: 1,
			origin: targetOrigin,
			subjects: { owner: { userId: boundOwnerId } },
		},
	);
	if (desktop === "hosted") {
		put(join(deployment, "environments", env, "lane.json"), {
			namespace: "fixture-app",
			images: { pullSecret: "fixture-pull" },
		});
		put(join(deployment, "environments", env, "acceptance-browser.json"), {
			image: image("browser"),
			nodeImage: image("node"),
		});
	}
	const cancellation = acceptanceCancellation();
	const input = await readAcceptanceInputs({
		args: [
			"--env",
			env,
			"--templates",
			"pi",
			...flags,
			...(pending ? ["--bind-identities"] : []),
		],
		deploymentRoot: deployment,
		environment: env,
		worktree,
		env: {
			AGENT_INFRA_RELAY_KEY: put(join(root, "relay.json"), [relayKey]) + "#/0",
			AGENT_INFRA_ACCEPTANCE_DESKTOP: desktop,
			AGENT_INFRA_KUBECONFIG: join(root, "unused-kubeconfig"),
			AGENT_INFRA_OWNER_USER_ID: pending ? pendingOwner : undefined,
			GITHUB_RUN_ID: "20",
			GITHUB_RUN_ATTEMPT: "1",
		},
	});
	const cleanup = {};
	return {
		root,
		worktree,
		web,
		trace,
		options: {
			target: {
				deploymentRoot: deployment,
				appWorktree: worktree,
				environment: env,
				origin: targetOrigin,
			},
			input,
			cancellation,
			cleanup,
		},
	};
}

for (const env of ["p1", "p2", "p3", "p4", "p5", "prod"]) {
	test(
		"loads the selected local OIDC App and verifies Owner in " + env,
		async (t) => {
			const f = await fixture(t, { env, flags: ["--stop-agents"] });
			const before = process.listeners("SIGTERM");
			const receipt = await withAcceptanceLogin(f.options, async (scope) => {
				assert.equal(scope.state, "bound");
				assert.deepEqual(process.listeners("SIGTERM"), before);
				return runAcceptance({
					...scope,
					env,
					origin,
					relayKey,
					stopAgents: true,
					templates: ["pi"],
					cancellation: f.options.cancellation,
				});
			});
			assert.equal(receipt.passed, true);
			assert.equal(receipt.humanOwnerVerified, true);
			assert.equal(receipt.subjectCount, 1);
			assert.deepEqual(f.trace, [
				"launch",
				"context",
				"navigation",
				"session",
				"owner-request",
				"browser-closed",
			]);
			assert.deepEqual(process.listeners("SIGTERM"), before);
		},
	);
}

test("explicit OIDC binding keeps the previously bound ID outside of the verified employee capability", async (t) => {
	const f = await fixture(t, {
		pending: true,
		browserOptions: { employee: pendingOwner },
	});
	const result = await withAcceptanceLogin(f.options, async (scope) => {
		assert.equal(scope.state, "pending-bind");
		assert.equal(scope.previousOwnerId, boundOwnerId);
		assert.ok(
			!("loginOwner" in scope || "request" in scope || "desktop" in scope),
		);
		const employee = await scope.verifyOwner();
		assert.equal(employee.userId, pendingOwner);
		assert.equal(employee.name, "owner");
		oidcAcceptanceTransport(origin).authenticatedHeaders(employee);
		assert.throws(
			() =>
				oidcAcceptanceTransport(origin).authenticatedHeaders({ ...employee }),
			{
				message: "ACCEPTANCE_ORIGIN_INVALID",
			},
		);
		await assert.rejects(scope.verifyOwner(), {
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		});
		return "verified for separate binding";
	});
	assert.equal(result, "verified for separate binding");
	assert.deepEqual(f.trace, [
		"launch",
		"context",
		"navigation",
		"session",
		"browser-closed",
	]);
});

test("rejects drift in target, selected App, expected identity and package resolution before launching", async (t) => {
	const f = await fixture(t);
	const { target, input } = f.options;
	for (const [options, message] of [
		[
			{ target: { ...target, origin: "https://other.invalid" } },
			"ACCEPTANCE_TARGET_INVALID",
		],
		[{ target: { ...target, environment: "p2" } }, "ACCEPTANCE_TARGET_INVALID"],
		[
			{ target: { ...target, appWorktree: f.root } },
			"ACCEPTANCE_TARGET_INVALID",
		],
		[
			{ input: { ...input, host: "other.invalid" } },
			"ACCEPTANCE_TARGET_INVALID",
		],
		[
			{
				input: {
					...input,
					login: { ...input.login, expectedUserId: pendingOwner },
				},
			},
			"ACCEPTANCE_IDENTITY_INPUT_INVALID",
		],
		[
			{ input: { ...input, identity: { state: "pending-bind" } } },
			"ACCEPTANCE_IDENTITY_INPUT_INVALID",
		],
	]) {
		await assert.rejects(
			withAcceptanceLogin({ ...f.options, ...options }, () =>
				assert.fail("unexpected login"),
			),
			{ message },
		);
	}
	const external = join(f.root, "not-selected");
	mkdirSync(external);
	writeFileSync(join(external, "package.json"), '{"main":"index.cjs"}');
	writeFileSync(
		join(external, "index.cjs"),
		'throw Error("synthetic alternate package loaded");',
	);
	const installed = join(f.web, "node_modules/@playwright/test");
	rmSync(installed, { recursive: true });
	symlinkSync(external, installed);
	await assert.rejects(
		withAcceptanceLogin(f.options, () => assert.fail("unexpected login")),
		{
			message: "ACCEPTANCE_BROWSER_PACKAGE_INVALID",
		},
	);
	assert.deepEqual(f.trace, []);
});

test("local launcher, wrong identity and foreign callback failures release the browser and stay redacted", async (t) => {
	for (const [label, options, expected] of [
		["launch", { launchError: true }, ["launch"]],
		[
			"wrong identity",
			{ employee: "different-employee" },
			["launch", "context", "navigation", "session", "browser-closed"],
		],
		[
			"foreign callback",
			{ callbackOrigin: "https://other.invalid" },
			["launch", "context", "navigation", "browser-closed"],
		],
	]) {
		await t.test(label, async (t) => {
			const f = await fixture(t, { browserOptions: options });
			await assert.rejects(
				withAcceptanceLogin(f.options, (scope) =>
					scope.loginOwner(f.options.cancellation),
				),
				{
					message: "ACCEPTANCE_OWNER_OIDC_UNVERIFIED",
				},
			);
			assert.deepEqual(f.trace, expected);
		});
	}
});

test("local cancellation waits for a late admitted launch and opens no login page", async (t) => {
	const launched = Promise.withResolvers();
	const release = Promise.withResolvers();
	const f = await fixture(t, {
		browserOptions: {
			admit: async () => {
				launched.resolve();
				await release.promise;
			},
		},
	});
	const { cancellation } = f.options;
	const done = withAcceptanceLogin(f.options, (scope) =>
		scope.loginOwner(cancellation),
	);
	const refused = assert.rejects(done, { message: "ACCEPTANCE_CANCELLED" });
	await launched.promise;
	cancellation.cancel();
	assert.deepEqual(f.trace, ["launch"]);
	release.resolve();
	await refused;
	assert.deepEqual(f.trace, ["launch", "browser-closed"]);
});

function fakeKubectl(t, root, { refuseDelete = false } = {}) {
	const bin = join(root, "bin");
	mkdirSync(bin, { mode: 0o700 });
	const state = join(root, "namespace.json");
	const activity = join(root, "desktop.log");
	const content = `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const state = ${JSON.stringify(state)}, activity = ${JSON.stringify(activity)};
const log = name => fs.appendFileSync(activity, name + "\\n");
const reply = object => process.stdout.write(JSON.stringify(object));
const args = process.argv.slice(2);
assert.deepEqual(args.splice(0, 2), ["--kubeconfig", ${JSON.stringify(join(root, "unused-kubeconfig"))}]);
if (args[0]?.startsWith("--request-timeout=")) args.shift();
if (args[0] === "-n") args.splice(0, 2);
const [verb, type, name] = args;
switch (verb) {
	case "create": {
		const request = JSON.parse(fs.readFileSync(0, "utf8"));
		log("create-" + request.kind);
		if (request.kind === "Namespace") {
			assert.equal(request.metadata.name, "agent-infra-accept-20-1");
			Object.assign(request.metadata, { uid: "fixture-namespace-uid", resourceVersion: "1" });
			fs.writeFileSync(state, JSON.stringify(request));
		}
		reply(request);
		break;
	}
	case "get":
		if (type === "secret") reply({ type: "kubernetes.io/dockerconfigjson", data: { ".dockerconfigjson": "c3ludGhldGlj" } });
		if (type === "pod") reply({ status: { phase: "Running" } });
		if (type === "namespace" && fs.existsSync(state)) process.stdout.write(fs.readFileSync(state));
		break;
	case "wait":
		log("wait");
		break;
	case "exec":
		if (type === "-i") fs.readFileSync(0);
		if (args.includes("close-viewer")) log("close-viewer");
		break;
	case "annotate":
		assert.ok(args.includes("--resource-version=1"));
		log("checkpoint");
		break;
	case "port-forward":
		assert.ok(args.includes("127.0.0.1"));
		log("forward");
		process.on("SIGTERM", () => { log("forward-closed"); process.exit(0); });
		console.log("Forwarding from 127.0.0.1:23041 -> 4444");
		setInterval(() => {}, 1000);
		break;
	case "delete":
		if (type === "secret") { log("delete-secret:" + name); break; }
		assert.equal(type, "--raw");
		assert.equal(name, "/api/v1/namespaces/agent-infra-accept-20-1");
		assert.equal(JSON.parse(fs.readFileSync(0, "utf8")).preconditions.uid, "fixture-namespace-uid");
		log("delete-owned");
		if (${JSON.stringify(refuseDelete)}) process.exit(1);
		fs.unlinkSync(state);
		break;
	default: process.exit(2);
}
`;
	writeFileSync(activity, "");
	writeFileSync(join(bin, "kubectl"), content, { mode: 0o700 });
	const path = process.env.PATH;
	process.env.PATH = [bin, path].join(":");
	t.after(() => {
		process.env.PATH = path;
	});
	return () =>
		readFileSync(activity, "utf8").trim().split("\n").filter(Boolean);
}

test("only the selected production run can assemble the actual hosted desktop", async (t) => {
	const f = await fixture(t, { env: "prod", desktop: "hosted" });
	const read = fakeKubectl(t, f.root);
	const { input, target, cancellation } = f.options;
	for (const [selection, desktop, selected] of [
		[
			{ ...input.selection, env: "p1" },
			{ ...input.login.hosted, env: "p1" },
			{ ...target, environment: "p1" },
		],
		[input.selection, { ...input.login.hosted, root: f.root }, target],
		[input.selection, { ...input.login.hosted, host: "other.invalid" }, target],
		[input.selection, { ...input.login.hosted, source: f.root }, target],
		[input.selection, { ...input.login.hosted, attempt: "0" }, target],
	]) {
		await assert.rejects(
			withAcceptanceLogin(
				{
					...f.options,
					target: selected,
					input: {
						...input,
						selection,
						login: { ...input.login, hosted: desktop },
					},
				},
				() => assert.fail("unexpected scope"),
			),
			{ message: "ACCEPTANCE_TARGET_INVALID" },
		);
	}
	assert.deepEqual(read(), []);
	const baseline = ["SIGINT", "SIGTERM"].map((event) =>
		process.listenerCount(event),
	);
	await withAcceptanceLogin(f.options, async (scope) => {
		assert.equal(scope.state, "bound");
		assert.deepEqual(
			["SIGINT", "SIGTERM"].map((event) => process.listenerCount(event)),
			baseline.map((count) => count + 1),
		);
		const login = await scope.loginOwner(cancellation);
		assert.equal(login.user.userId, boundOwnerId);
		assert.throws(() => scope.authenticatedHeaders({ ...login.user }), {
			message: "ACCEPTANCE_OWNER_UNVERIFIED",
		});
		scope.desktop.recordRecovery("20261220T080000Z", "2026-12-20T14:00:00Z");
	});
	assert.deepEqual(f.trace, [
		"connect",
		"context",
		"navigation",
		"session",
		"browser-closed",
	]);
	assert.deepEqual(read(), [
		"create-Namespace",
		"create-NetworkPolicy",
		"create-Secret",
		"create-Pod",
		"wait",
		"delete-secret:browser-pull",
		"create-Secret",
		"forward",
		"close-viewer",
		"delete-secret:viewer-owner",
		"checkpoint",
		"forward-closed",
		"delete-owned",
	]);
	assert.deepEqual(
		["SIGINT", "SIGTERM"].map((event) => process.listenerCount(event)),
		baseline,
	);
	assert.deepEqual(f.options.cleanup, {});
});

test("hosted SIGINT and SIGTERM wait for a late connection, close once and remove only this run's listeners", async (t) => {
	for (const signal of ["SIGINT", "SIGTERM"]) {
		await t.test(signal, { timeout: 15_000 }, async (t) => {
			const launched = Promise.withResolvers();
			const release = Promise.withResolvers();
			const f = await fixture(t, {
				env: "prod",
				desktop: "hosted",
				browserOptions: {
					admit: async () => {
						launched.resolve();
						await release.promise;
					},
				},
			});
			const read = fakeKubectl(t, f.root);
			const ownSignal = () => {};
			process.on(signal, ownSignal);
			t.after(() => process.off(signal, ownSignal));
			const listeners = process.listeners(signal);
			const { cancellation } = f.options;
			const operation = withAcceptanceLogin(f.options, async (scope) =>
				scope.loginOwner(cancellation),
			);
			const refused = assert.rejects(operation, {
				message: "ACCEPTANCE_CANCELLED",
			});
			await launched.promise;
			assert.equal(process.listeners(signal).length, listeners.length + 1);
			const signaled = onceAbort(cancellation.signal);
			process.kill(process.pid, signal);
			await signaled;
			assert.deepEqual(f.trace, ["connect"]);
			assert.ok(!read().includes("delete-owned"));
			release.resolve();
			await refused;
			assert.deepEqual(f.trace, ["connect", "browser-closed"]);
			assert.deepEqual(read().slice(-2), ["forward-closed", "delete-owned"]);
			assert.deepEqual(process.listeners(signal), listeners);
		});
	}
});

function onceAbort(signal) {
	return new Promise((resolve) =>
		signal.addEventListener("abort", resolve, { once: true }),
	);
}

test("hosted desktop cleanup failure preserves the first business failure and records cleanup status", async (t) => {
	const f = await fixture(t, { env: "prod", desktop: "hosted" });
	const read = fakeKubectl(t, f.root, { refuseDelete: true });
	const error = Error("SYNTHETIC_BUSINESS_FIRST_ERROR");
	f.options.cleanup.error = error.message;
	const listeners = process.listeners("SIGINT");
	await assert.rejects(
		withAcceptanceLogin(f.options, async (scope) => {
			await scope.loginOwner(f.options.cancellation);
			throw error;
		}),
		(caught) => caught === error,
	);
	assert.deepEqual(f.options.cleanup, {
		error: error.message,
		desktopCleanupFailed: true,
	});
	assert.equal(f.trace.filter((step) => step === "browser-closed").length, 1);
	assert.equal(read().filter((step) => step === "delete-owned").length, 3);
	assert.deepEqual(process.listeners("SIGINT"), listeners);
});

// biome-ignore lint/suspicious/noUndeclaredEnvVars: opt-in direct Chromium test shared with the OIDC transport suite.
const realBrowser = process.env.AGENT_INFRA_TEST_REAL_OIDC_BROWSER === "1";
test("selected App login acquires a real Chromium Owner from isolated HTTPS", {
	skip: !realBrowser,
	timeout: 25_000,
}, async (t) => {
	const local = mkdtempSync(join(tmpdir(), "acceptance-login-tls-"));
	const key = join(local, "key.pem");
	const cert = join(local, "cert.pem");
	t.after(() => rmSync(local, { recursive: true, force: true }));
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
	const requests = [];
	const cookie = "__Host-platform-session=synthetic; Secure; HttpOnly; Path=/";
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(req, res) => {
			if (req.url === "/favicon.ico") return res.writeHead(204).end();
			requests.push([req.method, req.url]);
			if (req.url === "/auth/oidc/login")
				return res
					.writeHead(303, { location: "/", "set-cookie": cookie })
					.end();
			if (req.url === "/")
				return res
					.writeHead(200, { "content-type": "text/html" })
					.end("<!doctype html>");
			const signedIn =
				req.headers.cookie === "__Host-platform-session=synthetic";
			return res
				.writeHead(signedIn && req.url === "/api/v1/session" ? 200 : 403, {
					"content-type": "application/json",
				})
				.end(JSON.stringify({ user: { userId: boundOwnerId } }));
		},
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	const f = await fixture(t, {
		targetOrigin: `https://127.0.0.1:${server.address().port}`,
	});
	const require = createRequire(
		fileURLToPath(new URL("../apps/web/package.json", import.meta.url)),
	);
	const { chromium } = require("@playwright/test");
	let closing = 0;
	globalThis[packageBridge] = {
		async launch(options) {
			const browser = await chromium.launch({
				headless: true,
				args: [
					...options.args,
					"--no-proxy-server",
					"--disable-background-networking",
				],
			});
			return {
				newContext: (input) =>
					browser.newContext({ ...input, ignoreHTTPSErrors: true }),
				async close() {
					await browser.close();
					closing++;
				},
			};
		},
	};
	await withAcceptanceLogin(f.options, async (scope) => {
		const login = await scope.loginOwner(f.options.cancellation);
		assert.equal(login.mode, "oidc");
		assert.equal(login.user.userId, boundOwnerId);
		assert.equal(closing, 0);
	});
	assert.equal(closing, 1);
	assert.deepEqual(requests, [
		["GET", "/auth/oidc/login"],
		["GET", "/"],
		["GET", "/api/v1/session"],
	]);
});
