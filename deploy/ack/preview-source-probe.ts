import assert from "node:assert/strict";
import { Resolver } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { TLSSocket } from "node:tls";

const invalid = "PREVIEW_SOURCE_HTTPS_FAILED";
const marker = /^[a-f0-9]{64}$/u;
const limit = 32 * 1024;

type SourceProbe = {
	origin: string;
	token: string;
	family: 4 | 6;
	address: string;
	validUntil?: number;
};

export function previewSamplingOrigin(origin: string): URL {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		throw new Error(invalid);
	}
	assert(url.protocol === "https:" && url.origin === origin &&
		!url.username && !url.password && !url.port && !isIP(url.hostname) &&
		!url.hostname.startsWith("["), invalid);
	return url;
}

export function previewSamplingRequestPath(token: string) {
	assert(marker.test(token), invalid);
	return "/healthz?preview_source_probe=" + token;
}

export type SourceRequestWindow = { requestedAt: string; completedAt: string };

export class SourceProbeFailure extends Error {
	readonly beforeRequest: boolean;

	constructor(beforeRequest: boolean) {
		super(invalid);
		this.beforeRequest = beforeRequest;
	}
}

export async function probePreviewPlatformHealth(input: SourceProbe, connect = request,
	observe?: (window: SourceRequestWindow, response: "accepted" | "unknown") => void) {
	const url = previewSamplingOrigin(input.origin);
	assert((input.family === 4 || input.family === 6) && isIP(input.address) === input.family, invalid);
	const path = previewSamplingRequestPath(input.token);
	const options: RequestOptions = {
		hostname: url.hostname, servername: url.hostname, path, method: "GET", port: 443,
		agent: false, family: input.family, minVersion: "TLSv1.2", rejectUnauthorized: true,
		lookup(_name, _options, done) {
			done(null, input.address, input.family);
		},
		signal: AbortSignal.timeout(5_000),
	};
	let requestedAt: string | undefined;
	let sent = false;
	let invalidResponse = false;
	let localAddress: string | undefined;
	const completion = new Promise<void>((resolve, reject) => {
		const fail = () => reject(new Error(invalid));
		const outgoing = connect(options, response => {
			localAddress = response.socket.localAddress;
			if (response.statusCode !== 200) {
				invalidResponse = true;
				response.destroy();
				fail();
				return;
			}
			let received = 0;
			response.on("data", (chunk: Buffer) => {
				received += chunk.length;
				if (received > limit) {
					invalidResponse = true;
					response.destroy();
					fail();
				}
			});
			response.on("error", fail);
			response.on("aborted", fail);
			response.on("end", resolve);
		});
		outgoing.on("error", fail);
		outgoing.once("finish", () => { sent = true; });
		outgoing.once("socket", socket => {
			if (!(socket instanceof TLSSocket)) {
				outgoing.destroy(new Error(invalid));
				return;
			}
			socket.once("secureConnect", () => {
				const sendAt = Date.now();
				if (!socket.authorized || (input.validUntil !== undefined &&
					(!Number.isSafeInteger(input.validUntil) || sendAt >= input.validUntil))) {
					outgoing.destroy(new Error(invalid));
					return;
				}
				requestedAt = new Date(sendAt).toISOString();
				outgoing.end();
			});
		});
	});
	try {
		await completion;
	} catch {
		if (requestedAt && sent && !invalidResponse) observe?.({ requestedAt, completedAt: new Date().toISOString() }, "unknown");
		throw new SourceProbeFailure(requestedAt === undefined);
	}
	assert(requestedAt && sent, invalid);
	const window = { requestedAt, completedAt: new Date().toISOString() };
	observe?.(window, "accepted");
	return { ...window, status: 200 as const, localAddress };
}

if (import.meta.main) {
	try {
		assert(process.argv.length === 3, invalid);
		const input = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as SourceProbe;
		const host = previewSamplingOrigin(input.origin).hostname;
		const resolver = new Resolver({ timeout: 2_000, tries: 1 });
		const addresses = await (input.family === 4 ? resolver.resolve4(host) : resolver.resolve6(host));
		assert(addresses.length === 1 && addresses[0] === input.address, invalid);
		process.stdout.write(JSON.stringify(await probePreviewPlatformHealth(input)) + "\n");
	} catch {
		process.stderr.write(invalid + "\n");
		process.exitCode = 1;
	}
}
