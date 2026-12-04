import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createBrowserAcceptanceTestSite, type BrowserAcceptanceReceipt } from "../../tests/local-real-e2e/browser-acceptance-test-site.ts";

export type BrowserSiteBinding = {
	slot: string;
	namespace: string;
	namespaceUid: string;
	revision: number;
	sourceSha: string;
	executorSha: string;
	programSha256: string;
	image: string;
};

type Config = {
	binding: BrowserSiteBinding;
	runs: { template: string; id: string; readDelayMs: number }[];
	expiresAt: string;
};
type Evidence = { binding: BrowserSiteBinding; podUid: string; instance: string; sequence: number; receipt?: BrowserAcceptanceReceipt };

export const browserSiteRequestLimit = 1024;

export function createPreviewBrowserAcceptanceRuntime(config: Config, podUid: string, record: (row: Evidence) => void, now = Date.now) {
	const expires = Date.parse(config.expiresAt);
	assert(podUid && expires > now() && expires <= now() + 8 * 60 * 60 * 1000 && config.runs.length >= 2 && config.runs.length <= 4,
		"PREVIEW_BROWSER_RUNTIME_INVALID");
	const instance = randomUUID();
	const evidence = { binding: config.binding, podUid, instance };
	let sequence = 0;
	let requests = 0;
	const routes = new Map(config.runs.map(run => {
		let readableAfter = 0;
		const site = createBrowserAcceptanceTestSite(run.id, receipt => {
			if (receipt.event === "submission" && receipt.action === "post" && receipt.status === 201)
				readableAfter = now() + run.readDelayMs;
			record({ ...evidence, sequence: ++sequence, receipt });
		}, { isSubmissionReadable: () => now() >= readableAfter });
		return [run.id, site];
	}));
	assert(routes.size === config.runs.length, "PREVIEW_BROWSER_RUNTIME_INVALID");
	const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 10_000, keepAliveTimeout: 3_000 }, (request, response) => {
		if (request.url === "/_ready" && request.method === "GET") {
			response.writeHead(now() < expires && requests < browserSiteRequestLimit ? 200 : 503).end();
			return;
		}
		const match = /^\/runs\/([a-f0-9-]{36})(?:\/|$)/u.exec(request.url ?? "");
		const site = match && routes.get(match[1]!);
		if (!site) { response.writeHead(404).end(); return; }
		if (now() >= expires) { response.writeHead(410).end(); return; }
		if (requests >= browserSiteRequestLimit) { response.writeHead(429).end(); return; }
		requests++;
		response.setHeader("x-browser-acceptance-instance", instance);
		site.emit("request", request, response);
	});
	server.maxConnections = 32;
	server.setTimeout(10_000, socket => socket.destroy());
	server.once("listening", () => record({ ...evidence, sequence: 0 }));
	return server;
}

if (import.meta.main) {
	try {
		assert(process.argv.length === 2);
		const config: Config = JSON.parse(readFileSync(new URL("../../config.json", import.meta.url), "utf8"));
		const server = createPreviewBrowserAcceptanceRuntime(config, process.env.BROWSER_FIXTURE_POD_UID ?? "", row =>
			process.stdout.write(JSON.stringify(row) + "\n"));
		const close = () => { server.close(); server.closeAllConnections(); };
		server.once("error", () => { console.error("PREVIEW_BROWSER_RUNTIME_FAILED"); process.exitCode = 1; });
		process.once("SIGTERM", close);
		process.once("SIGINT", close);
		server.listen(8080, "0.0.0.0");
	} catch {
		console.error("PREVIEW_BROWSER_RUNTIME_FAILED");
		process.exitCode = 1;
	}
}
