import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openArtifactEnvironment } from "../deploy/ack/production-action/artifact-environment.ts";

test("the locked Actions SDK lists and uploads while the gate's stdout stays JSON", async (t) => {
	const calls: Array<{ endpoint: string; name?: string }> = [];
	const server = createServer(async (request, response) => {
		const endpoint =
			new URL(request.url ?? "", "http://localhost").pathname
				.split("/")
				.at(-1) ?? "";
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const input = Buffer.concat(chunks);
		const name =
			request.method === "POST" ? JSON.parse(input.toString()).name : undefined;
		calls.push({ endpoint, name });
		response.setHeader("content-type", "application/json");
		if (endpoint === "ListArtifacts") {
			response.end(JSON.stringify({ artifacts: [] }));
		} else if (endpoint === "CreateArtifact") {
			const { port } = server.address() as AddressInfo;
			response.end(
				JSON.stringify({
					ok: true,
					signedUploadUrl: `http://127.0.0.1:${port}/store/artifact`,
				}),
			);
		} else if (endpoint === "FinalizeArtifact") {
			response.end(JSON.stringify({ ok: true, artifactId: "10" }));
		} else if (
			endpoint === "artifact" &&
			request.method === "PUT" &&
			input.length > 0
		) {
			response.writeHead(201).end();
		} else {
			response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const { port } = server.address() as AddressInfo;
	const claims = Buffer.from(
		JSON.stringify({ scp: "Actions.Results:fixture-run:fixture-job" }),
	).toString("base64url");
	const entry = new URL(
		"../deploy/ack/production-action/register.ts",
		import.meta.url,
	).href;
	const script = `
		import assert from "node:assert/strict";
		import { registerOrdinaryReadback } from ${JSON.stringify(entry)};
		for (const key of ["ACTIONS_RESULTS_URL", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL", "GH_TOKEN"])
			assert.equal(process.env[key], undefined);
		await registerOrdinaryReadback({
			run: "4001", attempt: "1", dispatchSha: "a".repeat(40), phase: "plan", purpose: "gate",
			registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			target: { namespace: "agent-infra", release: "agent-infra", namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
				revision: 12, manifestRevision: 10, sourceSha: "b".repeat(40) },
			candidate: { sourceSha: "c".repeat(40), version: "v1.2.3", renderSha256: "f".repeat(64) },
		});
		process.stdout.write(JSON.stringify({ activeExecutions: 3 }) + "\\n");
	`;
	const work = await mkdtemp(join(tmpdir(), "ordinary-artifact-test-"));
	t.after(() => rm(work, { recursive: true, force: true }));
	const env = { NO_PROXY: "127.0.0.1" };
	const artifactFd = openArtifactEnvironment(work, {
		ACTIONS_RESULTS_URL: `http://127.0.0.1:${port}/`,
		ACTIONS_RUNTIME_TOKEN: `e30.${claims}.invalid-signature`,
	});
	const run = (descriptors: number[]) =>
		new Promise<{ code: number | null; stdout: string; stderr: string }>(
			(resolve, reject) => {
				const child = spawn(
					process.execPath,
					["--input-type=module", "--eval", script],
					{
						env,
						stdio: ["ignore", "pipe", "pipe", ...descriptors],
						timeout: 20_000,
					},
				);
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8").on("data", (increment) => {
					stdout += increment;
				});
				child.stderr.setEncoding("utf8").on("data", (increment) => {
					stderr += increment;
				});
				child.once("error", reject);
				child.once("close", (code) => resolve({ code, stdout, stderr }));
			},
		);
	const refused = await run([]);
	assert.equal(refused.code, 1);
	assert.match(refused.stderr, /ORDINARY_READBACK_REGISTRATION_UNAVAILABLE/u);
	assert.equal(refused.stdout, "");
	assert.deepEqual(calls, []);
	const { code, stdout, stderr } = await run([artifactFd]).finally(() =>
		closeSync(artifactFd),
	);
	assert.equal(code, 0);
	assert.equal(stderr, "");
	const metadataCalls = calls.filter(({ endpoint }) => endpoint !== "artifact");
	assert.deepEqual(
		metadataCalls.map(({ endpoint }) => endpoint),
		[
			"ListArtifacts",
			"CreateArtifact",
			"FinalizeArtifact",
			"CreateArtifact",
			"FinalizeArtifact",
		],
	);
	assert(calls.some(({ endpoint }) => endpoint === "artifact"));
	assert.match(
		metadataCalls[1]?.name ?? "",
		/^ordinary-readback-selected-1-[a-f0-9]{64}$/u,
	);
	assert.match(
		metadataCalls[3]?.name ?? "",
		/^ordinary-readback-scope-1-plan-[a-f0-9]{64}$/u,
	);
	assert.deepEqual(JSON.parse(stdout), { activeExecutions: 3 });
});

test("a stalled GitHub TLS handshake cannot hold the registration subprocess open", async (t) => {
	const work = await mkdtemp(join(tmpdir(), "ordinary-artifact-budget-"));
	t.after(() => rm(work, { recursive: true, force: true }));
	const sockets = new Set<import("node:net").Socket>();
	let connections = 0;
	const server = createTcpServer((socket) => {
		connections++;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.resume();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		for (const socket of sockets) socket.destroy();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const preload = join(work, "preload.mjs");
	await writeFile(
		preload,
		`
import assert from "node:assert/strict";
import { registerHooks, syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("/production-action/register.ts")) {
	const sdk = "data:text/javascript,export class DefaultArtifactClient { async uploadArtifact() { return { id: 10 }; } }";
	registerHooks({ resolve(specifier, context, next) {
		if (specifier === "@actions/artifact") return { url: sdk, shortCircuit: true };
		return next(specifier, context);
	} });
	const tls = process.getBuiltinModule("node:tls");
	const connect = tls.connect;
	tls.connect = (options, ...args) => {
		assert.equal(options.servername, "api.github.com");
		return connect({ ...options, host: "127.0.0.1", port: ${(server.address() as AddressInfo).port} }, ...args);
	};
	syncBuiltinESMExports();
}
`,
	);
	const entry = new URL(
		"../deploy/ack/production-action/register.ts",
		import.meta.url,
	);
	const script = `
		import { registerOrdinaryReadback } from ${JSON.stringify(entry.href)};
		registerOrdinaryReadback({
			run: "4001", attempt: "1", dispatchSha: "a".repeat(40), phase: "apply", purpose: "gate",
			registration: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
			target: { namespace: "agent-infra", release: "agent-infra", namespaceUid: "e1f00aba-2aaa-4111-8111-4b786fb50e39",
				revision: 12, manifestRevision: 10, sourceSha: "b".repeat(40) },
			candidate: { sourceSha: "c".repeat(40), version: "v1.2.3", renderSha256: "f".repeat(64) },
		});
		process.stdout.write('{"registered":true}\\n');
	`;
	const fd = openArtifactEnvironment(work, {
		ACTIONS_RESULTS_URL: "http://127.0.0.1/",
		ACTIONS_RUNTIME_TOKEN: "synthetic-artifact-token",
	});
	const start = performance.now();
	const result = await new Promise<{
		code: number | null;
		stdout: string;
		stderr: string;
	}>((resolve, reject) => {
		const child = spawn(
			process.execPath,
			["--input-type=module", "--eval", script],
			{
				env: {
					GH_TOKEN: "synthetic-github-token",
					NODE_OPTIONS: `--import ${preload}`,
					TMPDIR: work,
				},
				stdio: ["ignore", "pipe", "pipe", fd],
				timeout: 16_000,
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (data) => {
			stdout += data;
		});
		child.stderr.setEncoding("utf8").on("data", (data) => {
			stderr += data;
		});
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stdout, stderr }));
	}).finally(() => closeSync(fd));
	assert.deepEqual(result, {
		code: 0,
		stdout: '{"registered":true}\n',
		stderr: "",
	});
	assert.equal(connections, 1);
	assert.deepEqual(await readdir(work), ["preload.mjs"]);
	const elapsed = performance.now() - start;
	assert(
		elapsed < 8_000,
		`registration took ${Math.round(elapsed)} ms with a 5,000 ms observation budget`,
	);
});
