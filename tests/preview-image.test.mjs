import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { parseMirrorReferences } from "../deploy/release/image-mirror.ts";

const cli = resolve("deploy/release/preview-image.ts");
const sha = "a".repeat(40);
const executor = "c".repeat(40);
const mainTip = "d".repeat(40);
const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/prepare-preview-images.yml";
const marker = "synthetic-registry-credential";
const hash = (bytes) =>
	"sha256:" + createHash("sha256").update(bytes).digest("hex");
const mediaType = "application/vnd.oci.image.manifest.v1+json";
const manifest = JSON.stringify({ mediaType });
const publishedDigest = hash(manifest);
const time = (attempt, second = 0) =>
	new Date(Date.UTC(2026, 0, 1, 0, attempt, second)).toISOString();

function actionsHistory(root, image, edit) {
	const job = (name, run_attempt, step) => ({
		name,
		run_attempt,
		run_id: 42,
		head_sha: executor,
		status: "completed",
		conclusion: "success",
		started_at: time(run_attempt, 5),
		completed_at: time(run_attempt, 10),
		steps: [{ name: step, status: "completed", conclusion: "success" }],
	});
	const build = job(`build (${image})`, 2, "Upload digest receipt");
	const history = {
		run: {
			id: 42,
			name: "preview-images | p1",
			display_title: "preview-images | p1",
			path: workflow,
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			head_branch: "main",
			head_sha: executor,
			event: "workflow_dispatch",
			run_attempt: 3,
			run_started_at: time(3),
			status: "completed",
			conclusion: "success",
		},
		jobs: [
			job("plan", 1, "Require protected main"),
			build,
			{ ...build, run_attempt: 3 },
		],
		row: {
			name: image,
			sourceSha: sha,
			status: "published",
			digest: publishedDigest,
			source: `ghcr.io/agoraio-extensions/agent-infra/${image}@${publishedDigest}`,
		},
		comparison: "ahead",
		artifactAttempt: 2,
		expired: false,
	};
	edit?.(history);
	const directory = join(root, "history");
	mkdirSync(directory);
	writeFileSync(
		join(directory, "preview-image.json"),
		JSON.stringify(history.row),
	);
	execFileSync("zip", ["-q", "receipt.zip", "preview-image.json"], {
		cwd: directory,
	});
	const archive = readFileSync(join(directory, "receipt.zip"));
	const name = `preview-${image}-${sha}-${history.artifactAttempt}`;
	const artifact = {
		id: 87,
		name,
		workflow_run: { id: 42 },
		size_in_bytes: archive.length,
		expired: history.expired,
		digest: history.archiveDigest ?? hash(archive),
	};
	const prefix = `repos/${repo}/`;
	const responses = {
		[`${prefix}actions/workflows/prepare-preview-images.yml/runs?branch=main&event=workflow_dispatch&status=success&head_sha=${executor}&per_page=100`]:
			[{ workflow_runs: history.run ? [history.run] : [] }],
		[prefix + "git/ref/heads/main"]: {
			ref: "refs/heads/main",
			object: { type: "commit", sha: mainTip },
		},
		[`${prefix}compare/${executor}...${mainTip}?per_page=1`]: {
			status: history.comparison,
		},
		[`${prefix}actions/runs/42/jobs?filter=all&per_page=100`]: [
			{ jobs: history.jobs.slice(0, 1), total_count: history.jobs.length },
			{ jobs: history.jobs.slice(1), total_count: history.jobs.length },
		],
		[prefix + "actions/artifacts/87/zip"]: "receipt.zip",
	};
	for (const attempt of [1, 2, 3]) {
		responses[`${prefix}actions/runs/42/attempts/${attempt}`] = {
			...history.run,
			run_attempt: attempt,
			run_started_at: time(attempt),
		};
		const requested = `preview-${image}-${sha}-${attempt}`;
		responses[
			`${prefix}actions/runs/42/artifacts?name=${requested}&per_page=2`
		] = {
			artifacts: name === requested ? [artifact] : [],
		};
	}
	return responses;
}

function run(t, scenario, { image = "web", editHistory, context } = {}) {
	const root = mkdtempSync(join(tmpdir(), "preview-build-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const raw =
		scenario === "index"
			? JSON.stringify({ mediaType: "application/vnd.oci.image.index.v1+json" })
			: manifest;
	const tag =
		scenario === "tag-alias"
			? JSON.stringify({ mediaType, config: { digest: hash("platform-api") } })
			: raw;
	const responses = actionsHistory(root, image, editHistory);
	writeFileSync(
		join(root, "fixture.json"),
		JSON.stringify({ scenario, sha, raw, tag, digest: hash(raw), responses }),
	);
	for (const tool of ["docker", "skopeo", "gh"]) {
		const file = join(root, tool);
		writeFileSync(
			file,
			`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const env = process.env;
const tool = path.basename(process.argv[1]);
const {scenario, sha, raw, tag, digest, responses} = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json")));
const config = {os: "linux", architecture: scenario === "wrong-platform" ? "arm64" : "amd64", config: {
  Labels: {"org.opencontainers.image.revision": scenario === "wrong-sha" ? "b".repeat(40) : sha}
}};
const built = path.join(__dirname, "published");
const stdin = fs.readFileSync(0, "utf8");
const tokenKeys = Object.keys(env).filter(key => /TOKEN/.test(key) || env[key].includes("synthetic-"));
const endpoint = args.at(-1);
const validRequest = tool !== "gh" || (args[0] === "api" && Object.hasOwn(responses, endpoint));
fs.appendFileSync(path.join(__dirname, "trace"), JSON.stringify({tool, args, tokenKeys, validRequest,
  correctStdin: args[0] === "login" ? stdin === ${JSON.stringify(marker)} : stdin === ""}) + "\\n");
if (tool === "gh") {
  if (!validRequest || env.GH_TOKEN !== ${JSON.stringify(marker)}) process.exit(1);
  const response = responses[endpoint];
  if (Array.isArray(response) && !(args.includes("--paginate") && args.includes("--slurp"))) process.exit(1);
  process.stdout.write(response === "receipt.zip" ? fs.readFileSync(path.join(__dirname, "history", response)) : JSON.stringify(response));
  process.exit(0);
}
if (args[0] === "copy") {
  if (scenario === "copy-error") process.exit(1);
  fs.writeFileSync(args[args.indexOf("--digestfile") + 1], scenario === "changed-tag" ? "other-digest" : digest);
  fs.writeFileSync(built, "true");
}
if (args.includes("--raw")) {
  if (scenario === "registry-error") { process.stderr.write("secret backend location"); process.exit(1); }
  if ((scenario === "fresh" || scenario === "copy-error" || scenario === "changed-tag") && !fs.existsSync(built)) {
    process.stderr.write("manifest unknown"); process.exit(1);
  }
  process.stdout.write(fs.existsSync(built) ? raw : tag);
}
if (args.includes("--config")) process.stdout.write(JSON.stringify(config));
`,
		);
		chmodSync(file, 0o700);
	}
	const run = spawnSync(process.execPath, [cli], {
		encoding: "utf8",
		env: {
			PREVIEW_IMAGE: image,
			PREVIEW_SHA: sha,
			RUNNER_TEMP: root,
			PATH: root + ":" + process.env.PATH,
			GHCR_TOKEN: marker,
			GH_TOKEN: "synthetic-gh",
			GITHUB_TOKEN: "synthetic-github",
			ACTIONS_RUNTIME_TOKEN: "synthetic-actions",
			GITHUB_EVENT_NAME: "workflow_dispatch",
			GITHUB_REPOSITORY: repo,
			GITHUB_REF: "refs/heads/main",
			GITHUB_REF_PROTECTED: "true",
			GITHUB_SHA: executor,
			GITHUB_RUN_ID: "99",
			GITHUB_WORKFLOW_REF: `${repo}/${workflow}@refs/heads/main`,
			...context,
		},
	});
	const trace = readFileSync(join(root, "trace"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	for (const call of trace) {
		assert.deepEqual(call.tokenKeys, call.tool === "gh" ? ["GH_TOKEN"] : []);
		assert.ok(call.correctStdin);
		assert.ok(call.validRequest, call.args.at(-1));
		assert.ok(call.args.every((arg) => !arg.includes("synthetic-")));
	}
	assert.equal(
		readdirSync(root).some((name) => name.startsWith("preview-image-")),
		false,
	);
	const file = join(root, "preview-image.json");
	return {
		status: run.status,
		output: run.stdout + run.stderr,
		receipt: existsSync(file) && JSON.parse(readFileSync(file, "utf8")),
		trace,
	};
}

test("fresh amd64 preview uses a frozen Git context and yields a mirrorable digest", (t) => {
	const { status, output, trace, receipt } = run(t, "fresh", {
		image: "agent-runtime-codex",
	});
	assert.equal(status, 0, output);
	const docker = trace.find((call) => call.tool === "docker").args;
	assert.ok(docker.includes("linux/amd64"));
	assert.equal(
		docker.at(-1),
		"https://github.com/AgoraIO-Extensions/agent-infra.git#" + sha,
	);
	assert.equal(
		docker[docker.indexOf("--file") + 1],
		"apps/agent-runtime-host/Dockerfile",
	);
	assert.equal(docker[docker.indexOf("--target") + 1], "codex");
	assert.equal(
		docker.some((arg) => arg.includes("auth.json")),
		false,
	);
	assert.deepEqual(receipt, {
		sourceSha: sha,
		name: "agent-runtime-codex",
		status: "published",
		digest: publishedDigest,
		source:
			"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@" +
			publishedDigest,
	});
	assert.equal(
		parseMirrorReferences(receipt.source).images[0].digest,
		publishedDigest,
	);
	assert.ok(trace.every((call) => call.tool !== "gh"));
});

test("a protected run returning its display title as name reuses the digest from the actual image job attempt", (t) => {
	const result = run(t, "present");
	assert.equal(result.status, 0, result.output);
	assert.equal(result.receipt.status, "present");
	assert.equal(result.receipt.digest, publishedDigest);
	assert.ok(
		result.trace.some(
			(call) =>
				call.args.includes("--config") &&
				call.args.at(-1) === "docker://" + result.receipt.source,
		),
	);
	assert.equal(
		result.trace.some(
			(call) => call.tool === "docker" || call.args[0] === "copy",
		),
		false,
	);
});

const override = (part, fields) => (history) =>
	Object.assign(history[part], fields);

for (const [reason, edit, context] of [
	["tag-alias"],
	[
		"no successful prior run",
		(h) => {
			h.run = undefined;
		},
	],
	[
		"missing receipt for the last job execution",
		(h) => {
			h.artifactAttempt = 1;
			h.jobs.push({
				...h.jobs[1],
				run_attempt: 1,
				started_at: time(1, 20),
				completed_at: time(1, 25),
			});
		},
	],
	[
		"an inherited job without its original execution",
		(h) => {
			h.jobs.splice(1, 1);
			h.artifactAttempt = 3;
		},
	],
	[
		"a newer failed job execution",
		(h) => {
			h.jobs[2].conclusion = "failure";
		},
	],
	["a reuse-only receipt", override("row", { status: "present" })],
	["wrong receipt image", override("row", { name: "platform-api" })],
	["wrong receipt source SHA", override("row", { sourceSha: executor })],
	[
		"wrong immutable reference",
		override("row", { source: `ghcr.io/other/web@${publishedDigest}` }),
	],
	[
		"expired artifact",
		(h) => {
			h.expired = true;
		},
	],
	[
		"archive digest mismatch",
		(h) => {
			h.archiveDigest = hash("different archive");
		},
	],
	["different executor revision", override("run", { head_sha: mainTip })],
	[
		"executor outside main history",
		(h) => {
			h.comparison = "diverged";
		},
	],
	[
		"unconfirmed protected main step",
		(h) => {
			h.jobs[0].steps[0].conclusion = "skipped";
		},
	],
	[
		"fork-owned head",
		override("run", { head_repository: { full_name: "fork/agent-infra" } }),
	],
	[
		"noncanonical workflow",
		override("run", { path: ".github/workflows/other.yml" }),
	],
	["unfinished workflow", override("run", { status: "in_progress" })],
	["another dispatch ref", undefined, { GITHUB_REF: "refs/tags/main" }],
]) {
	test("rebuilds an existing tag with " + reason, (t) => {
		const result = run(t, reason, { editHistory: edit, context });
		assert.equal(result.status, 0, result.output);
		assert.equal(result.receipt.status, "published");
		assert.equal(result.receipt.digest, publishedDigest);
		assert.equal(
			result.trace.filter((call) => call.tool === "docker").length,
			1,
		);
		assert.equal(
			result.trace.filter((call) => call.args[0] === "copy").length,
			1,
		);
	});
}

for (const [scenario, error] of [
	["registry-error", "PREVIEW_IMAGE_LOOKUP_FAILED"],
	["wrong-platform", "PREVIEW_IMAGE_SOURCE_MISMATCH"],
	["wrong-sha", "PREVIEW_IMAGE_SOURCE_MISMATCH"],
	["index", "PREVIEW_IMAGE_READBACK_FAILED"],
	["copy-error", "PREVIEW_IMAGE_PUBLISH_FAILED"],
	["changed-tag", "PREVIEW_IMAGE_READBACK_FAILED"],
]) {
	test("fails closed on " + scenario, (t) => {
		const result = run(t, scenario);
		assert.equal(result.status, 1);
		assert.equal(result.output.trim(), error);
		assert.equal(result.receipt, false);
		if (scenario === "registry-error") {
			assert.ok(
				result.trace.every(
					(call) => call.tool === "skopeo" && call.args[0] !== "copy",
				),
			);
		}
	});
}
