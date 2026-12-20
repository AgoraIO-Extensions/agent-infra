import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { validateBrowserRoute } from "./acceptance-browser-server.ts";
import { acceptanceAppLabel, browserPod, browserPolicy, type BrowserConfig } from "./hosted-acceptance-resources.ts";
import { command, forwardBrowser, kubectlAsync, type CommandOptions, type Forward, type Kubectl, type RunCommand } from "./hosted-acceptance-process.ts";

export { browserPod, browserPolicy };
const scripts = dirname(fileURLToPath(import.meta.url));
const labelKey = "agent-infra.agora.io/acceptance-window";
const owner = "owner";
const cancelled = "ACCEPTANCE_CANCELLED";
type CloseableBrowser = { close(): Promise<unknown> };
type Connector<Browser> = { connect(endpoint: string, options: { timeout: number }): Promise<Browser> };

export async function connectProtectedBrowser<Browser extends CloseableBrowser>(
	chromium: Connector<Browser>, endpoint: string, signal?: AbortSignal,
) {
	if (signal?.aborted) throw new Error(cancelled);
	const target = URL.parse(endpoint);
	if (!target || target.protocol !== "ws:" || target.hostname !== "127.0.0.1" ||
		!target.port || target.username || target.password)
		throw new Error("ACCEPTANCE_BROWSER_CONNECT_FAILED");
	const interrupted = Promise.withResolvers<never>();
	const abort = () => interrupted.reject(new Error(cancelled));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const connection = (async () => {
			const browser = await chromium.connect(endpoint, { timeout: 20_000 });
			if (signal?.aborted) {
				await browser.close().catch(() => undefined);
				throw new Error(cancelled);
			}
			return browser;
		})();
		return await Promise.race([connection, interrupted.promise]);
	} catch {
		throw new Error(signal?.aborted ? cancelled : "ACCEPTANCE_BROWSER_CONNECT_FAILED");
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

type Metadata = {
	name?: string; namespace?: string; uid?: string; resourceVersion?: string; deletionTimestamp?: string;
	labels?: Record<string, string>;
};
type NamespaceOwnership = { namespace: string; marker: string; uid?: string };

/** Reconcile a lost response using the original UID on every DELETE attempt. */
function deleteOwnedNamespace(k: Kubectl, ownership: NamespaceOwnership) {
	const { namespace, marker } = ownership;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			const bytes = k(["get", "namespace", namespace, "--ignore-not-found", "-o", "json"]);
			if (!bytes.length) return;
			const { metadata } = JSON.parse(bytes.toString()) as { metadata?: Metadata };
			if (!metadata) throw new Error("ACCEPTANCE_NAMESPACE_UID_MISSING");
			if (metadata.labels?.[labelKey] !== marker || (ownership.uid && ownership.uid !== metadata.uid)) {
				if (ownership.uid) throw new Error("ACCEPTANCE_NAMESPACE_CHANGED");
				return;
			}
			if (typeof metadata.uid !== "string" || !metadata.uid) throw new Error("ACCEPTANCE_NAMESPACE_UID_MISSING");
			const uid = ownership.uid ??= metadata.uid;
			if (!metadata.deletionTimestamp)
				k(["delete", "--raw", "/api/v1/namespaces/" + namespace, "-f", "-"], {
					input: JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }),
				});
			return;
		} catch (error) {
			if (attempt === 3) {
				const code = error instanceof Error && ["ACCEPTANCE_NAMESPACE_UID_MISSING", "ACCEPTANCE_NAMESPACE_CHANGED"].includes(error.message)
					? error.message : "ACCEPTANCE_NAMESPACE_CLEANUP_FAILED";
				throw new Error(code);
			}
		}
	}
}

type DesktopOptions = {
	root: string; env: string; host: string; source: string; kubeconfig: string; runId: string; attempt: string; signal?: AbortSignal;
};
type DesktopIO = {
	command?: RunCommand;
	kubectlAsync?: typeof kubectlAsync;
	forwardBrowser?: typeof forwardBrowser;
	resolvePlaywrightCore?: typeof resolvePlaywrightCore;
};

function resolvePlaywrightCore(source: string) {
	try {
		const web = createRequire(join(source, "apps/web/package.json"));
		const test = createRequire(web.resolve("@playwright/test/package.json"));
		const playwright = createRequire(test.resolve("playwright/package.json"));
		const core = realpathSync(dirname(playwright.resolve("playwright-core/package.json")));
		if (basename(core) === "playwright-core") return core;
	} catch { /* The selected package path can be private. */ }
	throw new Error("ACCEPTANCE_BROWSER_PACKAGE_INVALID");
}

/** The production Owner's single hosted login. Identity verification belongs to the caller. */
export function hostedDesktop<Browser extends CloseableBrowser = CloseableBrowser>({
	root, env, host, source, kubeconfig, runId, attempt, signal,
}: DesktopOptions, {
	command: run = command, kubectlAsync: asyncKube = kubectlAsync, forwardBrowser: forward = forwardBrowser,
	resolvePlaywrightCore: resolveCore = resolvePlaywrightCore,
}: DesktopIO = {}) {
	if (env !== "prod" || !/^[1-9]\d{0,19}$/u.test(runId ?? "") || !/^[1-9]\d{0,4}$/u.test(attempt ?? "") || !kubeconfig)
		throw new Error("Hosted acceptance requires a protected production run");
	const namespace = `agent-infra-accept-${runId}-${attempt}`;
	const marker = randomUUID();
	const ownership: NamespaceOwnership = { namespace, marker };
	const labels = { [labelKey]: marker, "app.kubernetes.io/name": acceptanceAppLabel };
	const stop = new AbortController();
	const lifetime = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
	const config = (name: string) => JSON.parse(readFileSync(join(root, "environments", env, name), "utf8"));
	let lane: { namespace: string; images: { pullSecret: string } };
	let pod: ReturnType<typeof browserPod>;
	try {
		lane = config("lane.json");
		if (typeof lane.namespace !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(lane.namespace) ||
			typeof lane.images?.pullSecret !== "string" || !/^[a-z0-9][a-z0-9.-]{0,252}$/u.test(lane.images.pullSecret))
			throw new Error();
		pod = browserPod({ namespace, role: owner, config: config("acceptance-browser.json") as BrowserConfig });
	} catch { throw new Error("ACCEPTANCE_HOSTED_CONFIGURATION_INVALID"); }
	const k: Kubectl = (args, options) => run("kubectl", [
		"--kubeconfig", kubeconfig, "--request-timeout=" + Math.ceil((options?.timeout ?? 45_000) / 1000) + "s", ...args,
	], options);
	const create = (object: object) => JSON.parse(k(["create", "-f", "-", "-o", "json"], { input: JSON.stringify(object) }).toString());
	const exec = (args: string[], options?: CommandOptions) =>
		k(["-n", namespace, "exec", ...(options?.input ? ["-i"] : []), owner, "-c", "browser", "--", ...args], options);
	const readNamespace = () => JSON.parse(k(["get", "namespace", namespace, "-o", "json"]).toString()).metadata as Metadata;
	const requireActive = () => { if (lifetime.aborted) throw new Error(cancelled); };
	let temporary: string | undefined;
	let tunnel: Forward | undefined;
	let launchResult: Promise<Browser> | undefined;
	let closeResult: Promise<void> | undefined;
	let attempted = false;
	let connected = false;
	let viewerClosed = false;

	async function prepare() {
		attempted = true;
		const { metadata } = create({ apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels } }) as { metadata?: Metadata };
		if (metadata?.name !== namespace || metadata.labels?.[labelKey] !== marker ||
			typeof metadata.uid !== "string" || !metadata.uid || metadata.deletionTimestamp)
			throw new Error("ACCEPTANCE_NAMESPACE_CHANGED");
		ownership.uid = metadata.uid;
		create(browserPolicy(namespace));
		const pull = JSON.parse(k(["-n", lane.namespace, "get", "secret", lane.images.pullSecret, "-o", "json"]).toString());
		const auth = pull.data?.[".dockerconfigjson"];
		if (pull.type !== "kubernetes.io/dockerconfigjson" || typeof auth !== "string" || !auth)
			throw new Error("ACCEPTANCE_BROWSER_PULL_UNAVAILABLE");
		create({
			apiVersion: "v1", kind: "Secret", metadata: { name: "browser-pull", namespace },
			type: pull.type, data: { ".dockerconfigjson": auth },
		});
		const core = resolveCore(source);
		const bundle = run("tar", [
			"-czf", "-", "-C", dirname(core), "playwright-core", "-C", scripts, "acceptance-display.sh", "acceptance-browser-server.ts",
		]);
		create(pod);
		await asyncKube([
			"--kubeconfig", kubeconfig, "-n", namespace, "wait", "--for=condition=Ready", "--timeout=420s", "pod/" + owner,
		], { timeout: 435_000, signal: lifetime });
		requireActive();
		k(["-n", namespace, "delete", "secret", "browser-pull", "--wait=false"]);
		return bundle;
	}

	async function start(chromium: Connector<Browser>, address: string) {
		const route = validateBrowserRoute(host, address);
		const bundle = await prepare();
		requireActive();
		await asyncKube([
			"--kubeconfig", kubeconfig, "-n", namespace, "exec", "-i", owner, "-c", "browser", "--",
			"tar", "xzf", "-", "-C", "/workspace", "--no-same-owner",
		], { input: bundle, timeout: 130_000, signal: lifetime });
		requireActive();
		temporary = mkdtempSync(join(tmpdir(), "acceptance-desktops-"));
		const password = randomBytes(6).toString("base64");
		const path = "/" + randomBytes(32).toString("hex");
		writeFileSync(join(temporary, "password"), password, { mode: 0o600, flag: "wx" });
		writeFileSync(join(temporary, "browser.json"), JSON.stringify({ ...route, path }), { mode: 0o600, flag: "wx" });
		const inputs = run("tar", ["-czf", "-", "-C", temporary, "password", "browser.json"]);
		exec(["tar", "xzf", "-", "-C", "/workspace/inputs", "--no-same-owner"], { input: inputs });
		exec(["touch", "/workspace/inputs/ready"]);
		for (let tries = 0; ; tries++) {
			requireActive();
			const ready = JSON.parse(k(["-n", namespace, "get", "pod", owner, "-o", "json"]).toString());
			if (ready.status?.phase !== "Running") throw new Error("ACCEPTANCE_BROWSER_EXITED");
			try {
				exec(["/workspace/node", "-e",
					"Promise.all([7900,4444].map(port=>fetch('http://127.0.0.1:'+port).then(()=>true))).catch(()=>process.exitCode=1)"]);
				break;
			} catch {
				if (tries === 24) throw new Error("ACCEPTANCE_BROWSER_READY_FAILED");
				await sleep(1000, undefined, { signal: lifetime });
			}
		}
		create({
			apiVersion: "v1", kind: "Secret", metadata: { namespace, name: "viewer-" + owner },
			type: "Opaque", stringData: { password },
		});
		tunnel = await forward(kubeconfig, namespace, owner, lifetime);
		requireActive();
		const browser = await connectProtectedBrowser(chromium, `ws://127.0.0.1:${tunnel.port}${path}`, lifetime);
		if (lifetime.aborted) {
			await browser.close().catch(() => undefined);
			throw new Error(cancelled);
		}
		connected = true;
		return browser;
	}

	async function launch({ chromium, name, address }: { chromium: unknown; name: string; address: string }) {
		if (name !== owner) throw new Error("Invalid acceptance role");
		requireActive();
		if (launchResult) throw new Error("ACCEPTANCE_BROWSER_LOGIN_ALREADY_STARTED");
		if (typeof (chromium as Partial<Connector<Browser>> | undefined)?.connect !== "function")
			throw new Error("ACCEPTANCE_BROWSER_CONNECT_FAILED");
		launchResult = start(chromium as Connector<Browser>, address);
		try { return await launchResult; }
		catch (error) {
			const code = error instanceof Error && [
				"ACCEPTANCE_BROWSER_INPUT_INVALID", "ACCEPTANCE_NAMESPACE_CHANGED", "ACCEPTANCE_BROWSER_PULL_UNAVAILABLE",
				"ACCEPTANCE_BROWSER_PACKAGE_INVALID", "ACCEPTANCE_BROWSER_SETUP_FAILED", "ACCEPTANCE_BROWSER_EXITED",
				"ACCEPTANCE_BROWSER_READY_FAILED", "ACCEPTANCE_BROWSER_FORWARD_FAILED", "ACCEPTANCE_BROWSER_FORWARD_TIMEOUT",
				"ACCEPTANCE_BROWSER_CONNECT_FAILED", cancelled,
			].includes(error.message) ? error.message : "ACCEPTANCE_BROWSER_SETUP_FAILED";
			throw new Error(lifetime.aborted ? cancelled : code);
		}
	}

	async function closeTunnel() {
		const current = tunnel;
		tunnel = undefined;
		await current?.close();
	}

	function close() {
		stop.abort();
		return closeResult ??= (async () => {
			try {
				await closeTunnel();
				await launchResult?.catch(() => undefined);
				await closeTunnel();
				if (attempted) deleteOwnedNamespace(k, ownership);
			} finally {
				if (temporary) rmSync(temporary, { force: true, recursive: true });
			}
		})().catch(error => { closeResult = undefined; throw error; });
	}

	function signedIn(name: string) {
		if (name !== owner) throw new Error("Invalid acceptance role");
		requireActive();
		if (!connected || viewerClosed) throw new Error("ACCEPTANCE_BROWSER_LOGIN_UNAVAILABLE");
		exec(["/bin/bash", "/workspace/acceptance-display.sh", "close-viewer"]);
		k(["-n", namespace, "delete", "secret", "viewer-" + owner, "--wait=false"]);
		viewerClosed = true;
	}

	function recordRecovery(stamp: string, expiresAt: string) {
		requireActive();
		let metadata: Metadata | undefined;
		try { metadata = readNamespace(); } catch { throw new Error("ACCEPTANCE_RECOVERY_CHECKPOINT_FAILED"); }
		if (!ownership.uid || metadata?.uid !== ownership.uid || metadata.labels?.[labelKey] !== marker ||
			!metadata.resourceVersion || metadata.deletionTimestamp)
			throw new Error("ACCEPTANCE_NAMESPACE_CHANGED");
		k(["annotate", "namespace", namespace, "agent-infra.agora.io/acceptance-stamp=" + stamp,
			"agent-infra.agora.io/credential-expires-at=" + expiresAt, "--resource-version=" + metadata.resourceVersion]);
	}
	return { launch, signedIn, recordRecovery, close };
}
