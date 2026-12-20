import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startAcceptanceBrowserServer } from "../deploy/ack/acceptance-browser-server.ts";
import { closeAcceptanceBrowsers } from "../deploy/ack/acceptance-lifecycle.ts";
import {
	browserPod,
	browserPolicy,
	connectProtectedBrowser,
	hostedDesktop,
} from "../deploy/ack/hosted-acceptance.ts";
import {
	forwardBrowser,
	kubectlAsync,
} from "../deploy/ack/hosted-acceptance-process.ts";

const namespace = "agent-infra-accept-20-1";
const label = "agent-infra.agora.io/acceptance-window";
const image = (tag) =>
	`registry.invalid/fixture/${tag}@sha256:${"c".repeat(64)}`;
const config = { image: image("browser"), nodeImage: image("node") };
const route = { host: "fixture.invalid", address: "192.0.2.1" };
const buffer = (value) => Buffer.from(value ? JSON.stringify(value) : "");

function fixture(t, behavior = {}) {
	const root = mkdtempSync(join(tmpdir(), "hosted-acceptance-fixture-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "environments/prod"), { recursive: true });
	writeFileSync(
		join(root, "environments/prod/lane.json"),
		JSON.stringify({
			namespace: "fixture-app",
			images: { pullSecret: "pull-fixture" },
		}),
	);
	writeFileSync(
		join(root, "environments/prod/acceptance-browser.json"),
		JSON.stringify(config),
	);
	const calls = [];
	const namespaceDeletes = [];
	const browser = {
		close: async () => {
			calls.push("browser-close");
		},
	};
	let live;
	let tmp;
	let path;
	let password;
	let releaseCreate;
	const options = {
		root,
		env: "prod",
		host: route.host,
		source: "/fixture/source",
		kubeconfig: "/fixture/kube",
		runId: "20",
		attempt: "1",
		signal: behavior.signal,
	};
	const desktop = hostedDesktop(options, {
		resolvePlaywrightCore: (source) => {
			assert.equal(source, options.source);
			return "/fixture/pinned-dependency/playwright-core";
		},
		kubectlAsync: async (args, { input, timeout, signal }) => {
			assert.equal(args[0], "--kubeconfig");
			assert.equal(args[1], "/fixture/kube");
			assert.deepEqual(args.slice(2, 4), ["-n", namespace]);
			if (args[4] === "wait") {
				assert.deepEqual(args.slice(5), [
					"--for=condition=Ready",
					"--timeout=420s",
					"pod/owner",
				]);
				assert.equal(timeout, 435_000);
				calls.push("wait-pod");
				if (behavior.wait) await behavior.wait(signal);
			} else {
				assert.deepEqual(args.slice(4), [
					"exec",
					"-i",
					"owner",
					"-c",
					"browser",
					"--",
					"tar",
					"xzf",
					"-",
					"-C",
					"/workspace",
					"--no-same-owner",
				]);
				assert.equal(timeout, 130_000);
				assert.equal(input.toString(), "locked-tools");
				calls.push("load-tools");
			}
		},
		forwardBrowser: async (kubeconfig, selected, role) => {
			assert.deepEqual(
				[kubeconfig, selected, role],
				["/fixture/kube", namespace, "owner"],
			);
			calls.push("forward");
			return {
				port: 23041,
				close: () => {
					calls.push("forward-close");
				},
			};
		},
		command: (program, args, io) => {
			if (program === "tar") {
				if (args.includes("playwright-core")) {
					assert.deepEqual(args.slice(0, 5), [
						"-czf",
						"-",
						"-C",
						"/fixture/pinned-dependency",
						"playwright-core",
					]);
					assert.deepEqual(args.slice(-2), [
						"acceptance-display.sh",
						"acceptance-browser-server.ts",
					]);
					calls.push("bundle-tools");
					return Buffer.from("locked-tools");
				}
				tmp = args[3];
				const file = join(tmp, "browser.json");
				const secret = join(tmp, "password");
				assert.equal(statSync(file).mode & 0o777, 0o600);
				assert.equal(statSync(secret).mode & 0o777, 0o600);
				const input = JSON.parse(readFileSync(file, "utf8"));
				path = input.path;
				password = readFileSync(secret, "utf8");
				assert.ok(/^\/[a-f0-9]{64}$/u.test(path));
				assert.ok(/^[A-Za-z0-9+/]{8}$/u.test(password));
				assert.deepEqual({ host: input.host, address: input.address }, route);
				calls.push("bundle-private-input");
				return Buffer.from("private-input-archive");
			}
			assert.deepEqual(args.slice(0, 3), [
				"--kubeconfig",
				"/fixture/kube",
				"--request-timeout=45s",
			]);
			const command = args.slice(3);
			if (command[0] === "create") {
				const created = JSON.parse(io.input);
				calls.push(
					`create-${created.kind}${created.kind === "Secret" ? "-" + created.metadata.name : ""}`,
				);
				if (created.kind === "Namespace") {
					assert.equal(created.metadata.name, namespace);
					assert.ok(created.metadata.labels[label]);
					live = { ...created.metadata, uid: "original", resourceVersion: "7" };
					releaseCreate = live.labels[label];
					if (behavior.lostCreate)
						throw new Error("fixture-private-command-output");
					return buffer({ metadata: live });
				}
				if (created.kind === "NetworkPolicy")
					assert.deepEqual(created, browserPolicy(namespace));
				if (created.kind === "Pod")
					assert.deepEqual(
						created,
						browserPod({ namespace, role: "owner", config }),
					);
				if (created.metadata.name === "viewer-owner") {
					assert.ok(created.stringData.password === password);
					assert.deepEqual(Object.keys(created.stringData), ["password"]);
					assert.ok(!JSON.stringify(created).includes(path));
				}
				if (created.metadata.name === "browser-pull")
					assert.deepEqual(Object.keys(created.data), [".dockerconfigjson"]);
				return buffer(created);
			}
			if (command[0] === "get" && command[1] === "namespace") {
				calls.push("read-namespace");
				return buffer(live && { metadata: live });
			}
			if (command[0] === "delete" && command[1] === "--raw") {
				assert.equal(command[2], `/api/v1/namespaces/${namespace}`);
				const { uid } = JSON.parse(io.input).preconditions;
				namespaceDeletes.push(uid);
				assert.deepEqual(JSON.parse(io.input).preconditions, { uid: live.uid });
				calls.push("delete-namespace");
				if (namespaceDeletes.length <= (behavior.deleteFailures ?? 0))
					throw new Error("fixture-delete-unavailable");
				live = behavior.replacement
					? { ...live, uid: "replacement" }
					: undefined;
				if (behavior.lostDelete)
					throw new Error("fixture-private-delete-output");
				return buffer();
			}
			if (command[0] === "annotate") {
				assert.equal(command.at(-1), "--resource-version=7");
				calls.push("annotate");
				return buffer();
			}
			if (command[3] === "secret" && command[2] === "get") {
				assert.deepEqual(command, [
					"-n",
					"fixture-app",
					"get",
					"secret",
					"pull-fixture",
					"-o",
					"json",
				]);
				calls.push("read-pull");
				return buffer({
					type: "kubernetes.io/dockerconfigjson",
					data: { ".dockerconfigjson": "fixture-only" },
				});
			}
			assert.deepEqual(command.slice(0, 2), ["-n", namespace]);
			if (command[2] === "delete") {
				calls.push("delete-" + command[4]);
				return buffer();
			}
			if (command[2] === "get" && command[3] === "pod") {
				calls.push("read-pod");
				return buffer({ status: { phase: "Running" } });
			}
			assert.deepEqual(command.slice(2, 7), [
				"exec",
				...(io?.input
					? ["-i", "owner", "-c", "browser"]
					: ["owner", "-c", "browser", "--"]),
			]);
			const action = command[command.indexOf("--") + 1];
			if (action === "tar") {
				assert.equal(io.input.toString(), "private-input-archive");
				calls.push("load-private-input");
			} else if (action === "touch") calls.push("ready-file");
			else if (action === "/workspace/node") calls.push("probe-display");
			else {
				assert.deepEqual(command.slice(-3), [
					"/bin/bash",
					"/workspace/acceptance-display.sh",
					"close-viewer",
				]);
				calls.push("close-viewer");
			}
			return buffer();
		},
	});
	const chromium = {
		connect: async (endpoint, { timeout }) => {
			assert.ok(endpoint === `ws://127.0.0.1:23041${path}`);
			assert.equal(timeout, 20_000);
			calls.push("connect");
			if (behavior.connect) return behavior.connect(browser);
			return browser;
		},
	};
	return {
		desktop,
		calls,
		namespaceDeletes,
		chromium,
		start: () =>
			desktop.launch({ chromium, name: "owner", address: route.address }),
		path: () => tmp,
		replaceOwner: () => {
			live = {
				...live,
				uid: "replacement",
				labels: { [label]: releaseCreate },
			};
		},
	};
}

test("hosted Owner uses the bound Pod, locked bundle, private input and limited viewer in order", async (t) => {
	const f = fixture(t);
	await assert.rejects(
		f.desktop.launch({ name: "other" }),
		/Invalid acceptance role/u,
	);
	assert.deepEqual(f.calls, []);
	const browser = await f.start();
	await assert.rejects(f.start(), /LOGIN_ALREADY_STARTED/u);
	assert.throws(() => f.desktop.signedIn("other"), /Invalid acceptance role/u);
	f.desktop.signedIn("owner");
	assert.throws(() => f.desktop.signedIn("owner"), /LOGIN_UNAVAILABLE/u);
	f.desktop.recordRecovery("fixture-stamp", "2026-12-20T09:00:00Z");
	await closeAcceptanceBrowsers([browser], f.desktop, {});
	assert.deepEqual(f.calls, [
		"create-Namespace",
		"create-NetworkPolicy",
		"read-pull",
		"create-Secret-browser-pull",
		"bundle-tools",
		"create-Pod",
		"wait-pod",
		"delete-browser-pull",
		"load-tools",
		"bundle-private-input",
		"load-private-input",
		"ready-file",
		"read-pod",
		"probe-display",
		"create-Secret-viewer-owner",
		"forward",
		"connect",
		"close-viewer",
		"delete-viewer-owner",
		"read-namespace",
		"annotate",
		"browser-close",
		"forward-close",
		"read-namespace",
		"delete-namespace",
	]);
	assert.equal(existsSync(f.path()), false);
});

test("lost create and delete replies reconcile without touching a replacement UID", async (t) => {
	const f = fixture(t, {
		lostCreate: true,
		lostDelete: true,
		replacement: true,
	});
	await assert.rejects(f.start(), /^Error: ACCEPTANCE_BROWSER_SETUP_FAILED$/u);
	await assert.rejects(f.start(), /LOGIN_ALREADY_STARTED/u);
	await assert.rejects(
		f.desktop.close(),
		/^Error: ACCEPTANCE_NAMESPACE_CHANGED$/u,
	);
	assert.deepEqual(f.calls, [
		"create-Namespace",
		"read-namespace",
		"delete-namespace",
		"read-namespace",
		"read-namespace",
	]);
	assert.deepEqual(f.namespaceDeletes, ["original"]);
	const retry = f.desktop.close();
	const concurrentRetry = f.desktop.close();
	const results = await Promise.allSettled([retry, concurrentRetry]);
	assert.deepEqual(f.namespaceDeletes, ["original"]);
	assert.deepEqual(results, [
		{ status: "rejected", reason: new Error("ACCEPTANCE_NAMESPACE_CHANGED") },
		{ status: "rejected", reason: new Error("ACCEPTANCE_NAMESPACE_CHANGED") },
	]);
});

test("cleanup can retry the same recovered UID after DELETE was unavailable", async (t) => {
	const f = fixture(t, { lostCreate: true, deleteFailures: 3 });
	await assert.rejects(f.start(), /^Error: ACCEPTANCE_BROWSER_SETUP_FAILED$/u);
	await assert.rejects(
		f.desktop.close(),
		/^Error: ACCEPTANCE_NAMESPACE_CLEANUP_FAILED$/u,
	);
	assert.deepEqual(f.namespaceDeletes, ["original", "original", "original"]);
	await Promise.all([f.desktop.close(), f.desktop.close()]);
	await f.desktop.close();
	assert.deepEqual(f.namespaceDeletes, [
		"original",
		"original",
		"original",
		"original",
	]);
});

test("a replaced namespace cannot receive the recovery checkpoint", async (t) => {
	const f = fixture(t);
	const browser = await f.start();
	f.replaceOwner();
	assert.throws(
		() => f.desktop.recordRecovery("fixture", "fixture"),
		/NAMESPACE_CHANGED/u,
	);
	const receipt = {};
	await closeAcceptanceBrowsers([browser], f.desktop, receipt);
	assert.deepEqual(receipt, {
		error: "ACCEPTANCE_DESKTOP_CLEANUP_FAILED",
		desktopCleanupFailed: true,
	});
	assert.ok(
		!f.calls.includes("annotate") && !f.calls.includes("delete-namespace"),
	);
});

test("cancellation while waiting for the Pod closes only after the running operation settles", async (t) => {
	const controller = new AbortController();
	const waiting = Promise.withResolvers();
	const stopped = Promise.withResolvers();
	const f = fixture(t, {
		signal: controller.signal,
		wait: async (signal) => {
			waiting.resolve();
			await new Promise((resolve) =>
				signal.addEventListener("abort", resolve, { once: true }),
			);
			await stopped.promise;
		},
	});
	const launch = f.start();
	await waiting.promise;
	controller.abort(new Error("fixture-private"));
	const cleanup = f.desktop.close();
	assert.ok(!f.calls.includes("delete-namespace"));
	stopped.resolve();
	await assert.rejects(launch, /^Error: ACCEPTANCE_CANCELLED$/u);
	await cleanup;
	assert.deepEqual(f.calls.slice(-3), [
		"wait-pod",
		"read-namespace",
		"delete-namespace",
	]);
});

test("a cancelled connection cannot publish a browser that arrives late", async (t) => {
	const controller = new AbortController();
	const pending = Promise.withResolvers();
	const ready = Promise.withResolvers();
	const f = fixture(t, {
		signal: controller.signal,
		connect: (browser) => {
			ready.resolve(browser);
			return pending.promise;
		},
	});
	const launch = f.start();
	const browser = await ready.promise;
	controller.abort();
	await assert.rejects(launch, /^Error: ACCEPTANCE_CANCELLED$/u);
	await f.desktop.close();
	pending.resolve(browser);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(f.calls.slice(-4), [
		"forward-close",
		"read-namespace",
		"delete-namespace",
		"browser-close",
	]);
});

test("connection and server errors keep the private endpoint out of errors", async () => {
	const path = "/" + "b".repeat(64);
	const endpoint = "ws://127.0.0.1:23041" + path;
	await assert.rejects(
		connectProtectedBrowser(
			{
				connect: async () => {
					throw new Error(endpoint);
				},
			},
			endpoint,
		),
		(error) =>
			error.message === "ACCEPTANCE_BROWSER_CONNECT_FAILED" &&
			!error.stack.includes(path),
	);
	const controller = new AbortController();
	let closed = 0;
	const running = await startAcceptanceBrowserServer(
		{
			launchServer: async (options) => {
				assert.ok(options.wsPath === path);
				assert.deepEqual(
					[options.channel, options.headless, options.host, options.port],
					["chrome", false, "127.0.0.1", 4444],
				);
				assert.deepEqual(options.args, [
					`--host-resolver-rules=MAP ${route.host} ${route.address}`,
				]);
				return {
					close: async () => {
						closed++;
					},
				};
			},
		},
		{ ...route, path },
		controller.signal,
	);
	controller.abort();
	await running.close();
	assert.equal(closed, 1);
	await assert.rejects(
		startAcceptanceBrowserServer(
			{
				launchServer: async () => {
					throw new Error(endpoint);
				},
			},
			{ ...route, path },
		),
		(error) =>
			error.message === "ACCEPTANCE_BROWSER_SERVER_FAILED" &&
			!error.stack.includes(path),
	);
	await assert.rejects(
		startAcceptanceBrowserServer(
			{ launchServer: async () => assert.fail("unexpected start") },
			{ ...route, path: "/invalid" },
		),
		/^Error: ACCEPTANCE_BROWSER_INPUT_INVALID$/u,
	);
});

test("the actual subprocess adapters transfer input and stop the loopback forward", {
	timeout: 10_000,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "hosted-process-fixture-"));
	const oldPath = process.env.PATH;
	t.after(() => {
		if (oldPath === undefined) delete process.env.PATH;
		else process.env.PATH = oldPath;
		rmSync(dir, { recursive: true, force: true });
	});
	const trace = join(dir, "trace");
	writeFileSync(
		join(dir, "kubectl"),
		`#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const record = value => appendFileSync(${JSON.stringify(trace)}, value + "\\n");
if (args.includes("port-forward")) {
	if (args[args.indexOf("--address") + 1] !== "127.0.0.1") process.exit(12);
	process.on("SIGTERM", () => { record("forward stopped"); process.exit(0); });
	record("forward started");
	console.log("Forwarding from 127.0.0.1:23041 -> 4444");
	setInterval(() => {}, 1000);
} else {
	process.stdin.setEncoding("utf8");
	let input = "";
	process.stdin.on("data", part => input += part);
	process.stdin.on("end", () => {
		if (input !== "synthetic bundle") process.exit(13);
		record("bundle received");
	});
}
`,
		{ mode: 0o700 },
	);
	process.env.PATH = dir;
	await kubectlAsync(["synthetic"], {
		input: Buffer.from("synthetic bundle"),
		timeout: 5000,
	});
	const forwarded = await forwardBrowser("/fixture/config", namespace, "owner");
	t.after(() => forwarded.close());
	assert.equal(forwarded.port, 23041);
	await forwarded.close();
	assert.equal(
		readFileSync(trace, "utf8"),
		"bundle received\nforward started\nforward stopped\n",
	);
});
