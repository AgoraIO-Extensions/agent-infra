import { readFileSync } from "node:fs";
import { isIP } from "node:net";

type BrowserInput = { host: string; address: string; path: string };
type Server = { close(): Promise<unknown> };
type Launcher = {
	launchServer(options: {
		channel: "chrome"; headless: false; host: "127.0.0.1"; port: 4444; wsPath: string; args: string[];
	}): Promise<Server>;
};
const name = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const hostname = new RegExp(`^${name}(?:[.]${name})*$`, "iu");

export function validateBrowserRoute(host: unknown, address: unknown) {
	if (typeof host !== "string" || host.length > 253 || !hostname.test(host) ||
		typeof address !== "string" || isIP(address) !== 4)
		throw new Error("ACCEPTANCE_BROWSER_INPUT_INVALID");
	return { host, address };
}

/** Start one headed browser on the Pod's loopback with the private runner path. */
export async function startAcceptanceBrowserServer(chromium: Launcher, input: BrowserInput, signal?: AbortSignal) {
	const { host, address } = validateBrowserRoute(input?.host, input?.address);
	if (typeof input.path !== "string" || !/^\/[a-f0-9]{64}$/u.test(input.path))
		throw new Error("ACCEPTANCE_BROWSER_INPUT_INVALID");
	if (signal?.aborted) throw new Error("ACCEPTANCE_CANCELLED");
	let server: Server;
	try {
		server = await chromium.launchServer({
			channel: "chrome", headless: false, host: "127.0.0.1", port: 4444, wsPath: input.path,
			args: [`--host-resolver-rules=MAP ${host} ${address}`],
		});
	} catch { throw new Error("ACCEPTANCE_BROWSER_SERVER_FAILED"); }
	let closing: Promise<void> | undefined;
	const close = () => closing ??= (async () => {
		signal?.removeEventListener("abort", abort);
		try { await server.close(); } catch { throw new Error("ACCEPTANCE_BROWSER_SERVER_CLEANUP_FAILED"); }
	})();
	const abort = () => { void close().catch(() => { process.exitCode = 1; }); };
	if (signal?.aborted) {
		await close();
		throw new Error("ACCEPTANCE_CANCELLED");
	}
	signal?.addEventListener("abort", abort, { once: true });
	return { close };
}

if (import.meta.main) {
	const controller = new AbortController();
	const abort = () => controller.abort();
	process.once("SIGINT", abort);
	process.once("SIGTERM", abort);
	try {
		const input = JSON.parse(readFileSync("/workspace/inputs/browser.json", "utf8"));
		const { chromium } = await import(new URL("./playwright-core/index.mjs", import.meta.url).href);
		await startAcceptanceBrowserServer(chromium, input, controller.signal);
	} catch {
		if (!controller.signal.aborted) {
			console.error("ACCEPTANCE_BROWSER_SERVER_FAILED");
			process.exitCode = 1;
		}
	}
}
