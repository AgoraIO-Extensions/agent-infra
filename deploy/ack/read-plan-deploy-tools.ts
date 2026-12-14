import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const maxArchiveBytes = 50 * 1024 * 1024;
const timeoutMs = 30_000;
const positiveId = /^[1-9][0-9]{0,15}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function readBounded(response: Response, limit: number): Promise<Buffer> {
	assert(response.status === 200 && response.body);
	const declaredLength = response.headers.get("content-length");
	assert(declaredLength === null || Number(declaredLength) <= limit);
	const reader = response.body.getReader();
	try {
		const chunks: Buffer[] = [];
		let size = 0;
		for (let next = await reader.read(); !next.done; next = await reader.read()) {
			size += next.value.byteLength;
			assert(size <= limit);
			chunks.push(Buffer.from(next.value));
		}
		return Buffer.concat(chunks, size);
	} finally {
		reader.releaseLock();
	}
}

async function main() {
	const env = process.env;
	const token = env.DEPLOY_TOOL_ARTIFACT_TOKEN;
	delete env.DEPLOY_TOOL_ARTIFACT_TOKEN;
	const id = env.DEPLOY_TOOL_ARTIFACT_ID ?? "";
	const digest = env.DEPLOY_TOOL_ARTIFACT_DIGEST ?? "";
	const run = env.GITHUB_RUN_ID ?? "";
	const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
	const repositoryId = env.GITHUB_REPOSITORY_ID ?? "";
	const commit = env.GITHUB_SHA ?? "";
	const members = [
		{ name: "gh.tgz", digest: process.argv[2] ?? "" },
		{ name: "helm-diff.tgz", digest: process.argv[3] ?? "" },
	];

	const started = performance.now();
	const timeout = AbortSignal.timeout(timeoutMs);
	const abort = new AbortController();
	const request = { redirect: "manual" as const, signal: AbortSignal.any([timeout, abort.signal]) };
	let directory: string | undefined;
	let reason = "missing reference";
	try {
		assert(token && env.RUNNER_TEMP && env.GITHUB_OUTPUT);
		assert([id, run, attempt, repositoryId].every((value) => positiveId.test(value) && Number.isSafeInteger(Number(value))));
		assert(/^[a-f0-9]{40}$/u.test(commit) && sha256.test(digest));
		assert(members.every((member) => sha256.test(member.digest)));

		reason = "metadata mismatch or unavailable";
		const api = `https://api.github.com/repos/AgoraIO-Extensions/agent-infra/actions/artifacts/${id}`;
		const apiRequest = {
			...request,
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"X-GitHub-Api-Version": "2026-03-10",
			},
		};
		const metadata = JSON.parse((await readBounded(await fetch(api, apiRequest), 32 * 1024)).toString("utf8"));
		assert(metadata.id === Number(id) && metadata.name === `deploy-tool-archives-${attempt}`);
		assert(metadata.expired === false && metadata.digest === `sha256:${digest}`);
		assert(metadata.workflow_run?.id === Number(run) && metadata.workflow_run.head_sha === commit);
		assert(metadata.workflow_run.head_branch === "main" && metadata.workflow_run.repository_id === Number(repositoryId));
		assert(metadata.workflow_run.head_repository_id === Number(repositoryId));
		const size = metadata.size_in_bytes;
		assert(Number.isSafeInteger(size) && size > 0 && size <= maxArchiveBytes);

		reason = "download unavailable or outside bounds";
		const redirect = await fetch(`${api}/zip`, apiRequest);
		assert(redirect.status === 302);
		const location = new URL(redirect.headers.get("location") ?? "");
		assert(location.protocol === "https:" && !location.username && !location.password && !location.port);
		assert(location.hostname.endsWith(".blob.core.windows.net") || location.hostname.endsWith(".actions.githubusercontent.com"));
		// The second request uses only the short-lived signed URL.
		const zip = await readBounded(await fetch(location, request), size);
		assert(zip.length === size);

		reason = "archive digest mismatch";
		assert(hash(zip) === digest);
		reason = "invalid archive";
		directory = mkdtempSync(join(env.RUNNER_TEMP, "deploy-tool-restore-"));
		const zipPath = join(directory, "artifact.zip");
		writeFileSync(zipPath, zip, { mode: 0o600 });

		const unzip = (args: string[], maxBuffer: number) => {
			const remaining = Math.floor(timeoutMs - (performance.now() - started));
			assert(remaining > 0);
			return execFileSync("unzip", args, {
				env: { PATH: env.PATH, LC_ALL: "C" },
				killSignal: "SIGKILL",
				timeout: remaining,
				stdio: ["ignore", "pipe", "pipe"],
				maxBuffer,
			});
		};
		assert(unzip(["-Z1", zipPath], 4096).toString("ascii").trimEnd().split("\n").sort().join("\n") === "gh.tgz\nhelm-diff.tgz");
		// ZIP listing must describe exactly the two ordinary files. Stream those names to
		// fixed destinations so archive paths and filesystem attributes never reach disk.
		const modes = unzip(["-Z", "-l", zipPath], 4096).toString("ascii").trimEnd().split("\n").slice(2, -1);
		assert(modes.length === members.length && modes.every((line) => /^-[rwxStTs-]{9} /u.test(line)));
		let remainingBytes = maxArchiveBytes;
		for (const member of members) {
			assert(remainingBytes > 0);
			const contents = unzip(["-p", zipPath, member.name], remainingBytes);
			remainingBytes -= contents.length;
			assert(hash(contents) === member.digest);
			writeFileSync(join(directory, member.name), contents, { mode: 0o600 });
		}

		reason = "timeout";
		assert(performance.now() - started < timeoutMs);
		reason = "temporary file unavailable";
		unlinkSync(zipPath);
		appendFileSync(env.GITHUB_OUTPUT, `directory=${directory}\n`);
		directory = undefined;
	} catch {
		console.log(`Deploy tool artifact: miss (${timeout.aborted ? "timeout" : reason})`);
	} finally {
		abort.abort();
		if (directory) rmSync(directory, { recursive: true, force: true });
	}
}

await main().catch(() => console.log("Deploy tool artifact: miss (cleanup failed)"));
