import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const installer = new URL(
	"../deploy/ack/install-deploy-tools.sh",
	import.meta.url,
);
const reader = new URL(
	"../deploy/ack/read-plan-deploy-tools.ts",
	import.meta.url,
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const token = "fixture-read-token";
const head = "a".repeat(40);

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "deploy-tool-artifact-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const temp = join(dir, "runner");
	mkdirSync(temp);
	const output = join(dir, "output");
	const fetchLog = join(dir, "fetch.log");
	const gh = Buffer.from("gh archive");
	const diff = Buffer.from("helm-diff archive");
	writeFileSync(join(dir, "gh.tgz"), gh);
	writeFileSync(join(dir, "helm-diff.tgz"), diff);
	const archive = (...members) => {
		const zip = join(dir, "artifact.zip");
		rmSync(zip, { force: true });
		execFileSync("zip", ["-0q", zip, ...members], { cwd: dir });
		return readFileSync(zip);
	};
	const preload = join(dir, "fetch.mjs");
	writeFileSync(
		preload,
		`
		import assert from "node:assert/strict";
		import { appendFileSync, readFileSync } from "node:fs";
		const fixture = JSON.parse(readFileSync(process.env.FIXTURE_METADATA, "utf8"));
		const api = "https://api.github.com/repos/AgoraIO-Extensions/agent-infra/actions/artifacts/45";
		const blob = "https://fixture.blob.core.windows.net/artifact?sig=fixture-signed-url";
		const timeout = AbortSignal.timeout;
		if (process.env.FIXTURE_RESPONSE === "timeout") {
			AbortSignal.timeout = (ms) => { assert.equal(ms, 30_000); return timeout(30); };
		}
		globalThis.fetch = async (input, {headers, redirect, signal}) => {
			const url = String(input);
			assert.equal(redirect, "manual");
			assert.equal(process.env.DEPLOY_TOOL_ARTIFACT_TOKEN, undefined);
			if (url === api || url === api + "/zip") {
				assert.equal(new Headers(headers).get("Authorization"), "Bearer fixture-read-token");
				appendFileSync(process.env.FIXTURE_FETCH_LOG, url === api ? "metadata\\n" : "redirect\\n");
				if (url === api) return Response.json(fixture);
				return new Response(null, {status: 302, headers: {location: blob}});
			}
			assert.equal(url, blob);
			assert.equal(new Headers(headers).has("authorization"), false);
			appendFileSync(process.env.FIXTURE_FETCH_LOG, "blob\\n");
			if (process.env.FIXTURE_RESPONSE === "timeout") {
				const keepalive = setInterval(() => {}, 100);
				return new Promise((resolve, reject) => signal.addEventListener("abort", () => {
					clearInterval(keepalive);
					reject(new Error(blob));
				}, { once: true }));
			}
			const bytes = readFileSync(process.env.FIXTURE_ZIP);
			if (process.env.FIXTURE_RESPONSE === "corrupt") bytes[0] ^= 1;
			if (process.env.FIXTURE_RESPONSE === "oversized") return new Response(Buffer.concat([bytes, Buffer.from("extra")]));
			return new Response(bytes);
		};
	`,
	);
	function run(bytes, { metadata = {}, env = {}, response = "" } = {}) {
		writeFileSync(join(dir, "artifact.zip"), bytes);
		writeFileSync(
			join(dir, "metadata.json"),
			JSON.stringify({
				id: 45,
				name: "deploy-tool-archives-2",
				size_in_bytes: bytes.length,
				expired: false,
				digest: `sha256:${sha256(bytes)}`,
				workflow_run: {
					id: 456,
					head_sha: head,
					head_branch: "main",
					repository_id: 999,
					head_repository_id: 999,
				},
				...metadata,
			}),
		);
		writeFileSync(output, "");
		writeFileSync(fetchLog, "");
		const result = spawnSync(
			process.execPath,
			["--import", preload, reader.pathname, sha256(gh), sha256(diff)],
			{
				encoding: "utf8",
				env: {
					...process.env,
					RUNNER_TEMP: temp,
					GITHUB_OUTPUT: output,
					GITHUB_RUN_ID: "456",
					GITHUB_RUN_ATTEMPT: "2",
					GITHUB_REPOSITORY_ID: "999",
					GITHUB_SHA: head,
					DEPLOY_TOOL_ARTIFACT_ID: "45",
					DEPLOY_TOOL_ARTIFACT_DIGEST: sha256(bytes),
					DEPLOY_TOOL_ARTIFACT_TOKEN: token,
					FIXTURE_METADATA: join(dir, "metadata.json"),
					FIXTURE_ZIP: join(dir, "artifact.zip"),
					FIXTURE_FETCH_LOG: fetchLog,
					FIXTURE_RESPONSE: response,
					...env,
				},
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.doesNotMatch(
			result.stdout + result.stderr,
			/fixture-read-token|fixture-signed-url/u,
		);
		return {
			log: result.stdout,
			directory: readFileSync(output, "utf8").match(/^directory=(.*)$/mu)?.[1],
			requests: readFileSync(fetchLog, "utf8")
				.trim()
				.split(/\n/u)
				.filter(Boolean),
		};
	}
	return { archive, dir, gh, diff, run, temp };
}

test("downloads and exposes the two verified Plan archives from this attempt", (t) => {
	const f = fixture(t);
	const result = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	assert.deepEqual(result.requests, ["metadata", "redirect", "blob"]);
	assert.ok(result.directory?.startsWith(`${f.temp}/`));
	assert.deepEqual(readdirSync(result.directory).sort(), [
		"gh.tgz",
		"helm-diff.tgz",
	]);
	assert.deepEqual(readFileSync(join(result.directory, "gh.tgz")), f.gh);
	assert.deepEqual(
		readFileSync(join(result.directory, "helm-diff.tgz")),
		f.diff,
	);
});

function install(
	f,
	{
		directory = "",
		publish = "",
		profile = "",
		fetchFailure = "",
		cleanupFailure = false,
	} = {},
) {
	const ack = join(f.dir, "ack");
	mkdirSync(ack, { recursive: true });
	const bin = join(f.dir, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "dpkg-deb"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	writeFileSync(
		join(bin, "rm"),
		`#!/bin/bash
	if [[ "$FIXTURE_CLEANUP_FAILURE" == 1 && "$3" == "$DEPLOY_TOOL_RESTORE_DIR" ]]; then
		printf '%s: fixture permission denied\\n' "$3" >&2
		exit 1
	fi
	exec /bin/rm "$@"
	`,
		{ mode: 0o755 },
	);
	writeFileSync(
		join(bin, "tar"),
		`#!/bin/bash
	set -eu
	if [[ "$1" == "-x" ]]; then
		mkdir -p "$3/usr/bin"
		printf kubectl > "$3/usr/bin/kubectl"
	else
		[[ -f "$2" ]]
	fi
	`,
		{ mode: 0o755 },
	);
	const script = join(ack, "install-deploy-tools.sh");
	const source = readFileSync(installer, "utf8")
		.replace(
			"4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d",
			sha256(f.gh),
		)
		.replace(
			"504e99410611daa70702362e1b10dc74929df8a912cb3f6b5d21d1ee9d0cb7d9",
			sha256(f.diff),
		)
		.replace(
			"29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634",
			sha256("kubectl"),
		);
	writeFileSync(script, source);
	writeFileSync(
		join(ack, "fetch-deploy-tool.sh"),
		`
	fetch() {
		if printenv DEPLOY_TOOL_ARTIFACT_TOKEN >/dev/null; then return 99; fi
		printf '%s\\n' "$1" >> "$FIXTURE_RELEASE_LOG"
		local name=$(basename "$3")
		[[ "$FIXTURE_FETCH_FAILURE" != "$name" ]] || return 42
		if [[ -f "$FIXTURE_DIR/$name" ]]; then
			cp "$FIXTURE_DIR/$name" "$3"
		else
			touch "$3"
		fi
	}
	`,
	);
	const releaseLog = join(f.dir, "release.log");
	const output = join(f.dir, "installer-output");
	writeFileSync(releaseLog, "");
	writeFileSync(output, "");
	const result = spawnSync("bash", [script, profile], {
		encoding: "utf8",
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			RUNNER_TEMP: f.temp,
			GITHUB_PATH: join(f.dir, "path"),
			GITHUB_ENV: join(f.dir, "env"),
			GITHUB_OUTPUT: output,
			DEPLOY_TOOL_PUBLISH_ARCHIVES: publish,
			DEPLOY_TOOL_RESTORE_DIR: directory,
			FIXTURE_RELEASE_LOG: releaseLog,
			FIXTURE_FETCH_FAILURE: fetchFailure,
			FIXTURE_CLEANUP_FAILURE: cleanupFailure ? "1" : "",
			FIXTURE_DIR: f.dir,
		},
	});
	return {
		code: result.status,
		log: result.stdout + result.stderr,
		urls: readFileSync(releaseLog, "utf8").trim().split(/\n/u).filter(Boolean),
		directory: readFileSync(output, "utf8").match(/^directory=(.*)$/mu)?.[1],
	};
}

const githubRelease = [
	"https://api.github.com/repos/cli/cli/releases/assets/679195621",
	"https://api.github.com/repos/databus23/helm-diff/releases/assets/589788383",
];

test("Plan stages only the verified archives and Apply skips the two GitHub release assets", (t) => {
	const f = fixture(t);
	const plan = install(f, { publish: "1" });
	assert.equal(plan.code, 0, plan.log);
	assert.deepEqual(
		plan.urls.filter((url) => githubRelease.includes(url)),
		githubRelease,
	);
	assert.ok(plan.directory?.startsWith(`${f.temp}/`));
	assert.deepEqual(readdirSync(plan.directory).sort(), [
		"gh.tgz",
		"helm-diff.tgz",
	]);
	const apply = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	assert.ok(apply.directory);
	const result = install(f, { directory: apply.directory });
	assert.equal(result.code, 0, result.log);
	assert.deepEqual(
		result.urls,
		plan.urls.filter((url) => !githubRelease.includes(url)),
	);
	assert.match(result.log, /hit \(2 archives\)/u);
	assert.ok(!readdirSync(f.temp).includes(apply.directory.split("/").at(-1)));
});

test("stale or invalid artifact references miss before downloading", (t) => {
	const f = fixture(t);
	const zip = f.archive("gh.tgz", "helm-diff.tgz");
	for (const [name, options] of [
		["absent ID", { env: { DEPLOY_TOOL_ARTIFACT_ID: "" } }],
		["previous attempt", { env: { GITHUB_RUN_ATTEMPT: "3" } }],
		["another run", { env: { GITHUB_RUN_ID: "457" } }],
		["another dispatch commit", { env: { GITHUB_SHA: "b".repeat(40) } }],
		["expired", { metadata: { expired: true } }],
		["digest drift", { metadata: { digest: `sha256:${"b".repeat(64)}` } }],
		[
			"oversized metadata",
			{ metadata: { size_in_bytes: 50 * 1024 * 1024 + 1 } },
		],
	]) {
		const result = f.run(zip, options);
		assert.equal(result.directory, undefined, name);
		assert.deepEqual(
			result.requests,
			name === "absent ID" ? [] : ["metadata"],
			name,
		);
		assert.deepEqual(readdirSync(f.temp), [], name);
	}
});

test("a broken transfer or invalid ZIP leaves no files and uses the pinned downloads", (t) => {
	const f = fixture(t);
	const zip = f.archive("gh.tgz", "helm-diff.tgz");
	for (const [name, response, bytes, reason] of [
		["slow transfer", "timeout", zip, "timeout"],
		["extra bytes", "oversized", zip, "download unavailable or outside bounds"],
		["bad outer digest", "corrupt", zip, "archive digest mismatch"],
		["missing archive", "", f.archive("gh.tgz"), "invalid archive"],
		[
			"extra entry",
			"",
			f.archive("gh.tgz", "helm-diff.tgz", "fetch.mjs"),
			"invalid archive",
		],
	]) {
		const result = f.run(bytes, { response });
		assert.equal(result.directory, undefined, name);
		assert.deepEqual(result.requests, ["metadata", "redirect", "blob"], name);
		assert.ok(result.log.includes(`miss (${reason})`), result.log);
		assert.deepEqual(readdirSync(f.temp), [], name);
	}
	appendFileSync(join(f.dir, "helm-diff.tgz"), "invalid checksum");
	const invalidInner = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	assert.equal(invalidInner.directory, undefined);
	assert.deepEqual(readdirSync(f.temp), []);
	writeFileSync(join(f.dir, "helm-diff.tgz"), f.diff);
	const fallback = install(f, { directory: invalidInner.directory });
	assert.equal(fallback.code, 0, fallback.log);
	assert.deepEqual(
		fallback.urls.filter((url) => githubRelease.includes(url)),
		githubRelease,
	);
	assert.notEqual(install(f, { fetchFailure: "helm-diff.tgz" }).code, 0);
});

test("installer ignores a restore path outside its dedicated temporary directory", (t) => {
	const f = fixture(t);
	const result = install(f, {
		directory: join(f.temp, "deploy-tools", "download"),
	});
	assert.equal(result.code, 0, result.log);
	assert.deepEqual(
		result.urls.filter((url) => githubRelease.includes(url)),
		githubRelease,
	);
});

test("installer treats a changed restored file as a full miss and cleans up", (t) => {
	const f = fixture(t);
	const result = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	assert.ok(result.directory);
	appendFileSync(join(result.directory, "helm-diff.tgz"), "changed");
	const fallback = install(f, { directory: result.directory });
	assert.equal(fallback.code, 0, fallback.log);
	assert.deepEqual(
		fallback.urls.filter((url) => githubRelease.includes(url)),
		githubRelease,
	);
	assert.ok(!readdirSync(f.temp).includes(result.directory.split("/").at(-1)));
});

test("restore cleanup failure preserves the fallback status and redacts the error", (t) => {
	const f = fixture(t);
	const directory = join(f.temp, "deploy-tool-restore-fixture");
	mkdirSync(directory);
	writeFileSync(join(directory, "gh.tgz"), f.gh);
	writeFileSync(join(directory, "helm-diff.tgz"), "wrong checksum");
	for (const [fetchFailure, expectedStatus] of [
		["", 0],
		["helm-diff.tgz", 42],
	]) {
		const fallback = install(f, {
			directory,
			fetchFailure,
			cleanupFailure: true,
		});
		assert.equal(fallback.code, expectedStatus);
		assert.deepEqual(
			fallback.urls.filter((url) => githubRelease.includes(url)),
			githubRelease,
		);
		assert.match(fallback.log, /Deploy tool artifact: cleanup failed/u);
		assert.doesNotMatch(
			fallback.log,
			/fixture permission denied|deploy-tool-restore-fixture/u,
		);
	}
});

test("receiver and reduced installer profiles use their original tool sources", (t) => {
	const f = fixture(t);
	for (const [profile, expectedGh, tools] of [
		["receiver", [githubRelease[0]], 2],
		["directory-tls", [], 2],
		["kubectl-pnpm", [], 2],
		["kubectl", [], 1],
	]) {
		const result = install(f, { profile, publish: "1" });
		assert.equal(result.code, 0, result.log);
		assert.equal(result.directory, undefined);
		assert.equal(result.urls.length, tools);
		assert.deepEqual(
			result.urls.filter((url) => githubRelease.includes(url)),
			expectedGh,
		);
	}
});
