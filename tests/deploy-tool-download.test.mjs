import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const helper = fileURLToPath(
	new URL("../deploy/ack/fetch-deploy-tool.sh", import.meta.url),
);
const bytes = Buffer.from("immutable release artifact");
const expected = createHash("sha256").update(bytes).digest("hex");

async function fixture(t, handler) {
	const dir = mkdtempSync(join(tmpdir(), "deploy-download-"));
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
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1,DNS:github.com",
			"-out",
			cert,
			"-keyout",
			key,
		],
		{ stdio: "ignore" },
	);
	const ranges = [];
	const server = createServer(
		{ key: readFileSync(key), cert: readFileSync(cert) },
		(request, response) => {
			ranges.push(request.headers.range);
			response.setHeader("Connection", "close");
			handler(request, response, ranges.length);
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const port = server.address().port;
	const url = `https://127.0.0.1:${port}/tool`;
	const output = join(dir, "tool");
	const runBash = (script, env = {}) =>
		new Promise((resolve, reject) => {
			const child = spawn("bash", ["-euo", "pipefail", "-c", script], {
				cwd: workspace,
				env: {
					...process.env,
					CURL_CA_BUNDLE: cert,
					NO_PROXY: "127.0.0.1,github.com",
					no_proxy: "127.0.0.1,github.com",
					...env,
				},
				stdio: ["ignore", "ignore", "pipe"],
			});
			let stderr = "";
			child.stderr.setEncoding("utf8").on("data", (chunk) => {
				stderr += chunk;
			});
			child.once("error", reject);
			child.once("close", (code) => resolve({ code, stderr }));
		});
	const run = (hash = expected) =>
		runBash('source "$HELPER" && fetch "$URL" "$HASH" "$OUTPUT"', {
			HELPER: helper,
			URL: url,
			HASH: hash,
			OUTPUT: output,
		});
	return { dir, port, ranges, output, run, runBash };
}

function interrupted(response, data = bytes) {
	response.writeHead(200, { "Content-Length": data.length });
	response.end(data.subarray(0, 7));
}

test("resumes an interrupted HTTPS download at the saved offset and checks the full file", async (t) => {
	const f = await fixture(t, (_request, response, attempt) => {
		if (attempt === 1) return interrupted(response);
		response.writeHead(206, {
			"Content-Range": `bytes 7-${bytes.length - 1}/${bytes.length}`,
			"Content-Length": bytes.length - 7,
		});
		response.end(bytes.subarray(7));
	});
	const result = await f.run();
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(f.ranges, [undefined, "bytes=7-"]);
	assert.deepEqual(readFileSync(f.output), bytes);
});

test("uses the remaining retry budget for a full download when a server ignores Range", async (t) => {
	const f = await fixture(t, (_request, response, attempt) => {
		if (attempt === 1) return interrupted(response);
		response.end(bytes);
	});
	const result = await f.run();
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(f.ranges, [undefined, "bytes=7-", undefined]);
	assert.deepEqual(readFileSync(f.output), bytes);
});

test("does not publish a completed file with the wrong checksum", async (t) => {
	const f = await fixture(t, (_request, response) => response.end(bytes));
	const result = await f.run("0".repeat(64));
	assert.notEqual(result.code, 0);
	assert.match(result.stderr, /checksum mismatch/u);
	assert.equal(f.ranges.length, 1);
	assert.equal(existsSync(f.output), false);
});

test("four failed transport attempts end without publishing a partial file", async (t) => {
	const f = await fixture(t, (_request, response) => {
		response.writeHead(503);
		response.end();
	});
	const result = await f.run();
	assert.notEqual(result.code, 0);
	assert.equal(f.ranges.length, 4);
	assert.equal(existsSync(f.output), false);
});

async function gitleaksFixture(t, handler) {
	const install = YAML.parse(
		readFileSync(join(workspace, ".github/workflows/secret-scan.yml"), "utf8"),
	).jobs.gitleaks.steps.find((step) => step.name === "Install gitleaks");
	const f = await fixture(t, (_request, response, attempt) => {
		handler(response, attempt, archive);
	});
	const binary = "#!/bin/sh\nexit 0\n";
	writeFileSync(join(f.dir, "gitleaks"), binary, { mode: 0o755 });
	const archive = execFileSync("tar", ["-czf", "-", "-C", f.dir, "gitleaks"]);
	const runnerTemp = mkdtempSync(join(f.dir, "runner-"));
	const githubPath = join(f.dir, "github_path");
	const installDir = join(runnerTemp, "gitleaks");
	const run = (hash = createHash("sha256").update(archive).digest("hex")) =>
		f.runBash(
			`curl() { command curl --connect-to "$GITLEAKS_FIXTURE_ADDRESS" "$@"; }
${install.run}`,
			{
				...install.env,
				GITLEAKS_LINUX_X64_SHA256: hash,
				GITLEAKS_FIXTURE_ADDRESS: `github.com:443:127.0.0.1:${f.port}`,
				RUNNER_TEMP: runnerTemp,
				GITHUB_PATH: githubPath,
			},
		);
	return { binary, githubPath, installDir, ranges: f.ranges, run };
}

test("Gitleaks Install step resumes the archive and publishes the verified tool", async (t) => {
	const f = await gitleaksFixture(t, (response, attempt, archive) => {
		if (attempt === 1) return interrupted(response, archive);
		response.writeHead(206, {
			"Content-Range": `bytes 7-${archive.length - 1}/${archive.length}`,
			"Content-Length": archive.length - 7,
		});
		response.end(archive.subarray(7));
	});
	const result = await f.run();
	assert.deepEqual(f.ranges, [undefined, "bytes=7-"]);
	assert.equal(result.code, 0, result.stderr);
	assert.equal(readFileSync(join(f.installDir, "gitleaks"), "utf8"), f.binary);
	assert.equal(readFileSync(f.githubPath, "utf8"), `${f.installDir}\n`);
});

test("Gitleaks Install step rejects a complete archive with a wrong checksum", async (t) => {
	const f = await gitleaksFixture(t, (response, _attempt, archive) => {
		response.end(archive);
	});
	const result = await f.run("0".repeat(64));
	assert.notEqual(result.code, 0);
	assert.match(result.stderr, /checksum mismatch/u);
	assert.deepEqual(f.ranges, [undefined]);
	assert.equal(existsSync(join(f.installDir, "gitleaks")), false);
	assert.equal(existsSync(f.githubPath), false);
});

test("Gitleaks Install step stops after four attempts without installing a partial archive", async (t) => {
	const f = await gitleaksFixture(t, (response, attempt, archive) => {
		if (attempt === 1) return interrupted(response, archive);
		response.writeHead(503);
		response.end();
	});
	const result = await f.run();
	assert.notEqual(result.code, 0);
	assert.match(result.stderr, /download failed after 4 attempts/u);
	assert.deepEqual(f.ranges, [undefined, "bytes=7-", "bytes=7-", "bytes=7-"]);
	assert.equal(existsSync(join(f.installDir, "gitleaks")), false);
	assert.equal(existsSync(f.githubPath), false);
});
