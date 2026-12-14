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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const installer = new URL(
	"../deploy/ack/install-deploy-tools.sh",
	import.meta.url,
);
const reader = new URL(
	"../deploy/ack/read-plan-deploy-tools.ts",
	import.meta.url,
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fetchTool = new URL(
	"../deploy/ack/fetch-deploy-tool.sh",
	import.meta.url,
);
const kubectlUrl =
	"https://mirrors.aliyun.com/kubernetes-new/core/stable/v1.36/deb/amd64/kubectl_1.36.6-1.1_amd64.deb";
const helmUrl =
	"https://mirrors.huaweicloud.com/helm/v3.18.5/helm-v3.18.5-linux-amd64.tar.gz";
const pnpmUrl = "https://registry.npmmirror.com/pnpm/-/pnpm-11.20.0.tgz";
const token = "fixture-read-token";
const head = "a".repeat(40);

function toolArchive(dir, name, entries) {
	const memberDir = join(dir, name + "-members");
	for (const [member, contents] of Object.entries(entries)) {
		const entry = join(memberDir, member);
		mkdirSync(dirname(entry), { recursive: true });
		writeFileSync(entry, contents, { mode: 0o755 });
	}
	const archive = join(dir, name);
	execFileSync("tar", [
		"-czf",
		archive,
		"-C",
		memberDir,
		...Object.keys(entries),
	]);
	return readFileSync(archive);
}

function fixtureInstaller(f) {
	const ack = join(f.dir, "ack");
	mkdirSync(ack, { recursive: true });
	const script = join(ack, "install-deploy-tools.sh");
	const source = readFileSync(installer, "utf8")
		.replace("/opt/deploy-tool-archives", join(f.dir, "image-cache"))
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
		)
		.replace(
			"0588c400146c5287c40deaa007bdff8aecdf8a93d5ae0e374a99c61b76b8d83a",
			sha256("kubectl.deb"),
		)
		.replace(
			"9879bf9c471cdecbbee5ee17cf1de1849b0ffd12871ea01f17ede6861d7134f5",
			sha256("helm.tgz"),
		)
		.replace(
			"34e198cb1e43237517ecedfd31f9ae26a6c0a3e5366ce58a2d05f4b21fb5f19a",
			sha256("pnpm.tgz"),
		);
	writeFileSync(script, source);
	writeFileSync(join(ack, "fetch-deploy-tool.sh"), readFileSync(fetchTool));
	writeFileSync(join(ack, "read-plan-deploy-tools.ts"), readFileSync(reader));
	return script;
}

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "deploy-tool-artifact-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const temp = join(dir, "runner");
	mkdirSync(temp);
	const output = join(dir, "output");
	const fetchLog = join(dir, "fetch.log");
	const gh = toolArchive(dir, "gh.tgz", {
		"gh_2.103.3_linux_amd64/bin/gh": "fixture gh",
	});
	const diff = toolArchive(dir, "helm-diff.tgz", {
		"diff/plugin.yaml": "name: diff\n",
		"diff/bin/diff": "fixture diff",
	});
	const script = fixtureInstaller({ dir, gh, diff });
	const probeBin = join(dir, "checksum-bin");
	const checksumLog = join(dir, "checksums");
	const checksum = execFileSync("which", ["sha256sum"], {
		encoding: "utf8",
	}).trim();
	mkdirSync(probeBin);
	writeFileSync(
		join(probeBin, "sha256sum"),
		`#!/bin/bash
		if [[ \${DEPLOY_TOOL_ARTIFACT_TOKEN+x} == x ]]; then
			printf 'present\\n' >> "$FIXTURE_CHECKSUM_LOG"
		else
			printf 'absent\\n' >> "$FIXTURE_CHECKSUM_LOG"
		fi
		exec "$FIXTURE_CHECKSUM" "$@"
		`,
		{ mode: 0o755 },
	);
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
		writeFileSync(checksumLog, "");
		const result = spawnSync("bash", [script, "read-plan-archives"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${probeBin}:${dirname(process.execPath)}:${process.env.PATH}`,
				NODE_OPTIONS: `--import=${pathToFileURL(preload)}`,
				FIXTURE_CHECKSUM: checksum,
				FIXTURE_CHECKSUM_LOG: checksumLog,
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
		});
		assert.equal(result.status, 0, result.stderr);
		assert.doesNotMatch(
			result.stdout + result.stderr,
			/fixture-read-token|fixture-signed-url/u,
		);
		return {
			log: result.stdout,
			checksumToken: readFileSync(checksumLog, "utf8")
				.trim()
				.split(/\s+/u)
				.filter(Boolean),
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
		badDigest = "",
		directory = "",
		publish = "",
		profile = "",
		fetchFailure = "",
		cleanupFailure = false,
	} = {},
) {
	const bin = join(f.dir, "bin");
	mkdirSync(bin, { recursive: true });
	for (const name of ["kubectl.deb", "helm.tgz", "pnpm.tgz"]) {
		writeFileSync(join(f.dir, name), name);
	}
	rmSync(join(f.temp, "deploy-tools"), { force: true, recursive: true });
	writeFileSync(join(f.dir, "env"), "");
	writeFileSync(join(f.dir, "path"), "");
	writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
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
		exit
	fi
	[[ "$1" == "-xzf" && "$3" == "-C" && -s "$2" ]]
	case "$(basename "$2")" in
		gh.tgz|helm-diff.tgz) exec /usr/bin/tar "$@" ;;
		helm.tgz) printf helm > "$4/helm" ;;
		pnpm.tgz) mkdir -p "$4/bin" ;;
		*) exit 99 ;;
	esac
	`,
		{ mode: 0o755 },
	);
	const script = fixtureInstaller(f);
	writeFileSync(
		join(bin, "curl"),
		`#!/bin/bash
	set -eu
	if printenv DEPLOY_TOOL_ARTIFACT_TOKEN >/dev/null; then exit 99; fi
	while (( $# )); do
		case "$1" in
			--output) output=$2; shift ;;
			https://*) url=$1 ;;
		esac
		shift
	done
	printf '%s\\n' "$url" >> "$FIXTURE_RELEASE_LOG"
	name=$(basename "$output")
	name=\${name%.part.*}
	if [[ "$FIXTURE_FETCH_FAILURE" == "$name" ]]; then exit 42; fi
	cp "$FIXTURE_DIR/$name" "$output"
	if [[ "$FIXTURE_BAD_DIGEST" == "$name" ]]; then printf changed >> "$output"; fi
	printf 200
	`,
		{ mode: 0o755 },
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
			DEPLOY_TOOL_ARCHIVE_DIR: f.dir,
			FIXTURE_RELEASE_LOG: releaseLog,
			FIXTURE_FETCH_FAILURE: fetchFailure,
			FIXTURE_CLEANUP_FAILURE: cleanupFailure ? "1" : "",
			FIXTURE_BAD_DIGEST: badDigest,
			FIXTURE_DIR: f.dir,
		},
	});
	const tools = join(f.temp, "deploy-tools");
	return {
		bins: readdirSync(join(tools, "bin")).sort(),
		helmPlugins: readFileSync(join(f.dir, "env"), "utf8"),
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

function imageCache(f) {
	const cache = join(f.dir, "image-cache");
	mkdirSync(cache);
	return cache;
}

test("Plan omits the tool artifact and Apply uses the image when both archives match", (t) => {
	const f = fixture(t);
	const cache = imageCache(f);
	writeFileSync(join(cache, "gh.tgz"), f.gh, { mode: 0o444 });
	writeFileSync(join(cache, "helm-diff.tgz"), f.diff, { mode: 0o444 });
	for (const publish of ["1", ""]) {
		const result = install(f, { publish });
		assert.equal(result.code, 0, result.log);
		assert.deepEqual(result.urls, [kubectlUrl, helmUrl, pnpmUrl]);
		assert.deepEqual(result.bins, ["gh", "helm", "kubectl", "pnpm"]);
		assert.match(result.log, /Deploy tool image cache: hit \(2\/2 archives\)/u);
		assert.equal(result.directory, undefined);
		assert.equal(
			readFileSync(join(f.temp, "deploy-tools/bin/gh"), "utf8"),
			"fixture gh",
		);
		assert.equal(
			readFileSync(
				join(f.temp, "deploy-tools/helm-plugins/diff/plugin.yaml"),
				"utf8",
			),
			"name: diff\n",
		);
		assert.equal(
			readFileSync(
				join(f.temp, "deploy-tools/helm-plugins/diff/bin/diff"),
				"utf8",
			),
			"fixture diff",
		);
		assert.deepEqual(readFileSync(join(cache, "gh.tgz")), f.gh);
		assert.deepEqual(readFileSync(join(cache, "helm-diff.tgz")), f.diff);
	}
});

test("Apply keeps the artifact token out of both image checksum processes", (t) => {
	const f = fixture(t);
	const cache = imageCache(f);
	const diff = join(cache, "helm-diff.tgz");
	writeFileSync(join(cache, "gh.tgz"), f.gh, { mode: 0o444 });
	writeFileSync(diff, f.diff, { mode: 0o444 });
	const zip = f.archive("gh.tgz", "helm-diff.tgz");

	const fullHit = f.run(zip);
	assert.deepEqual(fullHit.checksumToken, ["absent", "absent"]);
	assert.deepEqual(fullHit.requests, []);
	assert.equal(fullHit.directory, undefined);

	rmSync(diff);
	writeFileSync(diff, "corrupt", { mode: 0o444 });
	const partialHit = f.run(zip);
	assert.deepEqual(partialHit.checksumToken, ["absent", "absent"]);
	assert.deepEqual(partialHit.requests, ["metadata", "redirect", "blob"]);
	assert.ok(partialHit.directory);
});

test("Plan fetches only missing or invalid image archives and stages both for older Apply images", (t) => {
	const f = fixture(t);
	const cache = imageCache(f);
	const gh = join(cache, "gh.tgz");
	const diff = join(cache, "helm-diff.tgz");
	writeFileSync(gh, f.gh, { mode: 0o444 });
	const olderDiff = toolArchive(f.dir, "older-helm-diff.tgz", {
		"diff/plugin.yaml": "name: diff\n",
		"diff/bin/diff": "older fixture diff",
	});
	for (const [condition, create] of [
		["absent", () => {}],
		["corrupt", () => writeFileSync(diff, f.diff.subarray(1), { mode: 0o444 })],
		["changed version", () => writeFileSync(diff, olderDiff, { mode: 0o444 })],
		["directory", () => mkdirSync(diff)],
		["symlink", () => symlinkSync(join(f.dir, "helm-diff.tgz"), diff)],
	]) {
		create();
		const plan = install(f, { publish: "1" });
		assert.equal(plan.code, 0, condition + plan.log);
		assert.deepEqual(
			plan.urls,
			[kubectlUrl, helmUrl, githubRelease[1], pnpmUrl],
			condition,
		);
		assert.match(plan.log, /Deploy tool image cache: hit \(1\/2 archives\)/u);
		assert.ok(plan.directory, condition);
		assert.deepEqual(
			readFileSync(join(plan.directory, "gh.tgz")),
			f.gh,
			condition,
		);
		assert.deepEqual(
			readFileSync(join(plan.directory, "helm-diff.tgz")),
			f.diff,
			condition,
		);
		assert.deepEqual(readFileSync(gh), f.gh, condition);
		rmSync(diff, { force: true, recursive: true });
	}
	const apply = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	const mixedApply = install(f, { directory: apply.directory });
	assert.equal(mixedApply.code, 0, mixedApply.log);
	assert.deepEqual(mixedApply.urls, [kubectlUrl, helmUrl, pnpmUrl]);
	assert.match(mixedApply.log, /Deploy tool artifact: hit \(2 archives\)/u);
});

test("reduced profiles verify only the image archives they need", (t) => {
	const f = fixture(t);
	const cache = imageCache(f);
	writeFileSync(join(cache, "gh.tgz"), f.gh, { mode: 0o444 });
	writeFileSync(join(cache, "helm-diff.tgz"), f.diff, { mode: 0o444 });
	for (const [profile, urls, bins, hit] of [
		["production-status", [kubectlUrl, helmUrl], ["helm", "kubectl"], false],
		[
			"production-accept",
			[kubectlUrl, helmUrl],
			["gh", "helm", "kubectl"],
			true,
		],
		["receiver", [kubectlUrl], ["gh", "kubectl"], true],
		["kubectl-pnpm", [kubectlUrl, pnpmUrl], ["kubectl", "pnpm"], false],
	]) {
		const result = install(f, { profile, publish: "1" });
		assert.equal(result.code, 0, result.log);
		assert.deepEqual(result.urls, urls, profile);
		assert.deepEqual(result.bins, bins, profile);
		assert.equal(
			result.log.includes("Deploy tool image cache: hit (1/1 archives)"),
			hit,
			profile,
		);
		assert.equal(result.helmPlugins, "");
		assert.equal(result.directory, undefined);
	}
});

test("Plan stages only the verified archives and Apply skips the two GitHub release assets", (t) => {
	const f = fixture(t);
	const plan = install(f, { publish: "1" });
	assert.equal(plan.code, 0, plan.log);
	assert.deepEqual(plan.urls, [
		kubectlUrl,
		githubRelease[0],
		helmUrl,
		githubRelease[1],
		pnpmUrl,
	]);
	assert.deepEqual(plan.bins, ["gh", "helm", "kubectl", "pnpm"]);
	assert.equal(
		readFileSync(
			join(f.temp, "deploy-tools", "helm-plugins", "diff", "bin", "diff"),
			"utf8",
		),
		"fixture diff",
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
	assert.deepEqual(result.bins, plan.bins);
	assert.equal(
		readFileSync(
			join(f.temp, "deploy-tools", "helm-plugins", "diff", "bin", "diff"),
			"utf8",
		),
		"fixture diff",
	);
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
			fetchFailure
				? [githubRelease[0], ...Array(8).fill(githubRelease[1])]
				: githubRelease,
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

test("production status installs Helm and kubectl without consuming or publishing Plan archives", (t) => {
	const f = fixture(t);
	const { directory } = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	assert.ok(directory);
	const result = install(f, {
		profile: "production-status",
		directory,
		publish: "1",
	});
	assert.equal(result.code, 0, result.log);
	assert.deepEqual(result.urls, [kubectlUrl, helmUrl]);
	assert.deepEqual(result.bins, ["helm", "kubectl"]);
	assert.equal(result.helmPlugins, "");
	assert.equal(result.directory, undefined);
	assert.deepEqual(readdirSync(directory).sort(), ["gh.tgz", "helm-diff.tgz"]);
});

test("production accept installs gh, Helm and kubectl without consuming or publishing Plan archives", (t) => {
	const f = fixture(t);
	const { directory } = f.run(f.archive("gh.tgz", "helm-diff.tgz"));
	assert.ok(directory);
	const result = install(f, {
		profile: "production-accept",
		directory,
		publish: "1",
	});
	assert.equal(result.code, 0, result.log);
	assert.deepEqual(result.urls, [kubectlUrl, githubRelease[0], helmUrl]);
	assert.deepEqual(result.bins, ["gh", "helm", "kubectl"]);
	assert.equal(result.helmPlugins, "");
	assert.equal(result.directory, undefined);
	assert.deepEqual(readdirSync(directory).sort(), ["gh.tgz", "helm-diff.tgz"]);
});

test("production status and accept stop on required download and verification failures", (t) => {
	const f = fixture(t);
	const status = install(f, {
		profile: "production-status",
		fetchFailure: "helm.tgz",
	});
	assert.equal(status.code, 42, status.log);
	assert.match(status.log, /download failed/u);
	assert.deepEqual(status.bins, ["kubectl"]);
	const accept = install(f, {
		profile: "production-accept",
		badDigest: "gh.tgz",
	});
	assert.equal(accept.code, 1, accept.log);
	assert.match(accept.log, /checksum mismatch/u);
	assert.deepEqual(accept.urls, [kubectlUrl, githubRelease[0]]);
	assert.deepEqual(accept.bins, ["kubectl"]);
});
