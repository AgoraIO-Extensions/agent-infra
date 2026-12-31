// Only the TCP destination changes. Node's TLS, HTTP, host verification, headers
// and serialization stay on the production path, including during negative tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

export function certificate(home, host) {
	const key = generateKeyPairSync("ec", {
		namedCurve: "prime256v1",
	}).privateKey.export({ type: "pkcs8", format: "pem" });
	const config = join(home, "transport.cnf");
	const path = join(home, "transport.key");
	writeFileSync(path, key, { mode: 0o600, flag: "wx" });
	writeFileSync(
		config,
		[
			"[req]",
			"distinguished_name=dn",
			"x509_extensions=server",
			"[dn]",
			"[server]",
			"basicConstraints=critical,CA:TRUE",
			"subjectAltName=DNS:" + host,
			"",
		].join("\n"),
		{ flag: "wx", mode: 0o600 },
	);
	try {
		const cert = execFileSync(
			"/usr/bin/openssl",
			[
				"req",
				"-new",
				"-x509",
				"-sha256",
				"-days",
				"1",
				"-key",
				path,
				"-config",
				config,
				"-subj",
				"/CN=" + host,
			],
			{ stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
		);
		return { key, cert };
	} finally {
		unlinkSync(path);
		unlinkSync(config);
	}
}

export async function serve(pair, dispatch) {
	const server = https.createServer(pair, async (req, res) => {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = Buffer.concat(chunks).toString("utf8");
			const { status = 200, value } = dispatch(
				req,
				body ? JSON.parse(body) : undefined,
			);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(value));
		} catch {
			res.writeHead(500);
			res.end();
		}
	});
	await new Promise((resolve, reject) =>
		server.once("error", reject).listen(0, "127.0.0.1", resolve),
	);
	return server;
}

export function loopback(ports) {
	const original = https.request;
	https.request = (options, receive) => {
		const { hostname, method, ca } = options;
		assert(
			Object.hasOwn(ports, hostname) &&
				options.port === 443 &&
				["GET", "POST"].includes(method),
		);
		assert(
			options.rejectUnauthorized === true &&
				options.agent === false &&
				ca.length > 0,
		);
		return original(
			{
				...options,
				hostname: "127.0.0.1",
				port: ports[hostname],
				servername: hostname,
				headers: { ...options.headers, host: hostname },
			},
			receive,
		);
	};
	syncBuiltinESMExports();
	return () => {
		https.request = original;
		syncBuiltinESMExports();
	};
}

export const repo = "AgoraIO-Extensions/agent-infra";
const root = "/repos/" + repo;
export const workflow = "actions/workflows/deploy-pilot.yml";
export const grants = {
	actions: "read",
	administration: "read",
	metadata: "read",
};
export const reader = { id: 312, login: "isolated-reader", type: "User" };
export function githubReply(url, boundary, runners) {
	if (url === "/user") return { value: reader };
	if (url === root)
		return {
			value: {
				id: 1316991471,
				full_name: repo,
				permissions: { pull: true, push: false, admin: false },
			},
		};
	assert.ok(url.startsWith(root + "/"));
	const route = url.slice(root.length + 1);
	const { attempts } = boundary.scope;
	if (route.startsWith("actions/runners?")) {
		const page = Number(
			new URL(url, "https://api.github.com").searchParams.get("page") ?? 1,
		);
		return {
			value: {
				total_count: runners.length,
				runners: runners.slice((page - 1) * 100, page * 100),
			},
		};
	}
	if (route.startsWith("actions/runners/")) {
		const id = Number(route.split("/").at(-1));
		const runner = runners.find((r) => r.id === id);
		if (runner) return { value: runner };
		assert.ok(attempts.some((a) => a.runnerId === id));
		return { status: 404, value: { message: "Not Found" } };
	}
	const run = /^actions\/runs\/(\d+)$/u.exec(route);
	if (run) {
		const n = attempts.filter((row) => row.run === Number(run[1])).length;
		assert(n > 0);
		return { value: boundary.api(route + "/attempts/" + n) };
	}
	if (route.startsWith("actions/jobs/")) {
		const id = Number(route.split("/").at(-1));
		const item = attempts.find((row) => row.job === id);
		return {
			value: boundary.api(
				"actions/runs/" +
					item.run +
					"/attempts/" +
					item.attempt +
					"/jobs?per_page=100",
			).jobs[0],
		};
	}
	const value = boundary.api(route);
	assert.ok(value);
	return { value };
}
