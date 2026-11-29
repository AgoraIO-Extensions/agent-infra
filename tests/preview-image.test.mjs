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

function actionsHistory(root, image, edit, runId = 42) {
	const job = (name, run_attempt, step) => ({
		name,
		run_attempt,
		id: run_attempt,
		run_id: runId,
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
			id: runId,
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
	const directory = join(root, "history-" + runId);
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
		id: runId + 100,
		name,
		workflow_run: { id: runId },
		size_in_bytes: archive.length,
		expired: history.expired,
		digest: history.archiveDigest ?? hash(archive),
	};
	const prefix = `repos/${repo}/`;
	const responses = {
		[`${prefix}actions/workflows/prepare-preview-images.yml/runs?branch=main&event=workflow_dispatch&status=completed&head_sha=${executor}&per_page=100`]:
			[{ workflow_runs: history.run ? [history.run] : [] }],
		[prefix + "git/ref/heads/main"]: {
			ref: "refs/heads/main",
			object: { type: "commit", sha: mainTip },
		},
		[`${prefix}compare/${executor}...${mainTip}?per_page=1`]: {
			status: history.comparison,
		},
		[`${prefix}actions/artifacts/${artifact.id}/zip`]: `history-${runId}/receipt.zip`,
	};
	for (const attempt of [1, 2, 3]) {
		const jobs = history.jobs
			.filter((job) => job.run_attempt === attempt)
			.map(({ run_attempt, ...job }) => ({
				...job,
				run_attempt: history.explicitAttempt,
			}));
		responses[
			`${prefix}actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
		] = [jobs.slice(0, 1), jobs.slice(1)].map((page) => ({
			jobs: page,
			total_count: jobs.length,
		}));
		responses[`${prefix}actions/runs/${runId}/attempts/${attempt}`] = {
			...history.run,
			run_attempt: attempt,
			run_started_at: time(attempt),
		};
		const requested = `preview-${image}-${sha}-${attempt}`;
		responses[
			`${prefix}actions/runs/${runId}/artifacts?name=${requested}&per_page=2`
		] = {
			artifacts: name === requested ? [artifact] : [],
		};
	}
	return responses;
}

function run(
	t,
	scenario,
	{ image = "web", editHistory, context, manifestBrowser } = {},
) {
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
	if (scenario === "two trusted runs") {
		const newer = actionsHistory(
			root,
			image,
			(h) => {
				h.row.digest = hash("another manifest");
				h.row.source = h.row.source.replace(publishedDigest, h.row.digest);
			},
			43,
		);
		const listing = Object.keys(newer).find((key) =>
			key.includes("/workflows/"),
		);
		newer[listing][0].workflow_runs.push(
			...responses[listing][0].workflow_runs,
		);
		Object.assign(responses, newer);
	}
	writeFileSync(
		join(root, "fixture.json"),
		JSON.stringify({
			scenario,
			sha,
			raw,
			tag,
			digest: hash(raw),
			responses,
			image,
			manifestBrowser,
		}),
	);
	for (const tool of ["docker", "skopeo", "gh", "curl"]) {
		const file = join(root, tool);
		writeFileSync(
			file,
			`#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const env = process.env;
const tool = path.basename(process.argv[1]);
const {scenario, sha, raw, tag, digest, responses, image, manifestBrowser} = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json")));
const config = {os: "linux", architecture: scenario === "wrong-platform" ? "arm64" : "amd64", config: {
  Labels: {"io.agora.agent.standard-template": image.replace("agent-runtime-",""), "io.agora.agent.runtime.manifest": JSON.stringify({
    schemaVersion:1, interactionMode:"platform-adapter", protocol:"acp", service:{port:8080}, health:{path:"/healthz"}, capabilities:{browser:manifestBrowser}
  }), "agent-infra.lockfile-sha256": scenario === "wrong lock label" ? "other" : "${hash("candidate lock bytes").slice(7)}", "org.opencontainers.image.revision": scenario === "wrong-sha" ? "b".repeat(40) : sha}
}};
if (scenario === "duplicate manifest metadata") {
  const labels = config.config.Labels;
  const label = "io.agora.agent.runtime.manifest";
  labels[label] = labels[label].replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1');
}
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
  process.stdout.write(typeof response === "string" ? fs.readFileSync(path.join(__dirname, response)) : JSON.stringify(response));
  process.exit(0);
}
if (tool === "curl") {
  if (scenario === "lock lookup failure") process.exit(22);
  process.stdout.write("candidate lock bytes");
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
	assert.ok(existsSync(join(root, "trace")), run.stderr);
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

const browser = {
	schemaVersion: 1,
	capabilityVersion: 1,
	operations: ["navigate"],
	policy: {
		allowedOrigins: ["https://example.test/"],
		maxContexts: 1,
		maxTabs: 1,
		maxPages: 1,
		maxViewportWidth: 1280,
		maxViewportHeight: 720,
		maxConcurrentActions: 1,
		maxDownloads: 1,
		maxDownloadBytes: 1024,
		maxUploadBytes: 1024,
		maxScreenshotBytes: 1024,
		maxBrowserDurationMs: 60_000,
		maxRetainedProfileBytes: 1_000_000,
		navigationTimeoutMs: 15_000,
		actionTimeoutMs: 5_000,
		requireSideEffectConfirmation: true,
		allowUserHandoff: false,
	},
};

for (const template of ["pi", "claude", "opencode"]) {
	test(`a ${template} browser preview publishes the matching declaration and digest receipt`, (t) => {
		const declaration = JSON.stringify(browser);
		const result = run(t, "fresh", {
			image: "agent-runtime-" + template,
			context: { STANDARD_BROWSER_DECLARATION: declaration },
			manifestBrowser: browser,
		});
		assert.equal(result.status, 0, result.output);
		assert.equal(
			result.receipt.browserDeclarationSha256,
			hash(declaration).slice(7),
		);
		assert(
			result.trace
				.find((call) => call.tool === "docker")
				.args.includes('STANDARD_BROWSER_FRAGMENT=,"browser":' + declaration),
		);
	});
}
test("a browser preview requires an unambiguous raw OCI manifest label", (t) => {
	const result = run(t, "duplicate manifest metadata", {
		image: "agent-runtime-pi",
		context: { STANDARD_BROWSER_DECLARATION: JSON.stringify(browser) },
		manifestBrowser: browser,
	});
	assert.notEqual(result.status, 0);
	assert.match(result.output, /PREVIEW_BROWSER_MANIFEST_MISMATCH/);
});

test("an omitted declaration or a Codex image rejects an unexpected OCI browser capability", (t) => {
	for (const image of ["agent-runtime-pi", "agent-runtime-codex"]) {
		const result = run(t, "fresh", {
			image,
			manifestBrowser: browser,
			context: image.endsWith("codex")
				? { STANDARD_BROWSER_DECLARATION: JSON.stringify(browser) }
				: {},
		});
		assert.notEqual(result.status, 0);
		assert.match(result.output, /PREVIEW_BROWSER_MANIFEST_MISMATCH/);
	}
});
test("a changed declaration cannot reuse a different published receipt at the same source", (t) => {
	const declaration = JSON.stringify(browser);
	const r = run(t, "present", {
		image: "agent-runtime-pi",
		context: { STANDARD_BROWSER_DECLARATION: declaration },
		manifestBrowser: browser,
		editHistory: (h) => {
			h.row.browserDeclarationSha256 = "f".repeat(64);
		},
	});
	assert.equal(r.status, 0, r.output);
	assert.equal(r.receipt.status, "published");
	assert(r.trace.some((c) => c.tool === "docker"));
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

test("reuses a successful image from a completed matrix with a failed sibling", (t) => {
	const result = run(t, "failed sibling", {
		editHistory: (history) => {
			history.run.conclusion = "failure";
			history.jobs.push({
				...history.jobs.at(-1),
				name: "build (platform-worker)",
				conclusion: "failure",
			});
		},
	});
	assert.equal(result.status, 0, result.output);
	assert.equal(result.receipt.status, "present");
	assert.equal(result.receipt.digest, publishedDigest);
	assert(
		!result.trace.some(
			(call) => call.tool === "docker" || call.args[0] === "copy",
		),
	);
});

test("an older trusted publication matches after a newer digest differs", (t) => {
	const result = run(t, "two trusted runs", {
		editHistory: (h) => {
			h.run.path += "@main";
		},
	});
	assert.equal(result.status, 0, result.output);
	assert.equal(result.receipt.status, "present", result.output);
	assert.deepEqual(
		result.trace
			.filter((c) => c.args.at(-1).endsWith("/zip"))
			.map((c) => c.args.at(-1)),
		[143, 142].map((id) => `repos/${repo}/actions/artifacts/${id}/zip`),
	);
});

test("custom base hashes the public candidate lockfile for its formal label", (t) => {
	const result = run(t, "fresh", { image: "custom-agent-base" });
	assert.equal(result.status, 0, result.output);
	assert.equal(
		result.trace.find((c) => c.tool === "curl").args.at(-1),
		`https://raw.githubusercontent.com/${repo}/${sha}/pnpm-lock.yaml`,
	);
	const args = result.trace.find((c) => c.tool === "docker").args;
	assert.ok(
		args.includes(
			"agent-infra.lockfile-sha256=" + hash("candidate lock bytes").slice(7),
		),
	);
	assert.equal(args.at(-1), `https://github.com/${repo}.git#${sha}`);
});

for (const [scenario, error] of [
	["lock lookup failure", "PREVIEW_LOCKFILE_LOOKUP_FAILED"],
	["wrong lock label", "PREVIEW_IMAGE_SOURCE_MISMATCH"],
]) {
	test("rejects custom base with " + scenario, (t) => {
		const result = run(t, scenario, { image: "custom-agent-base" });
		assert.equal(result.status, 1);
		assert.equal(result.output.trim(), error);
		assert.equal(result.receipt, false);
	});
}

const override = (part, fields) => (history) =>
	Object.assign(history[part], fields);

for (const [reason, edit, context] of [
	["tag-alias"],
	[
		"explicit attempt mismatch",
		(h) => {
			h.explicitAttempt = 2;
		},
	],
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
	[
		"a failed matrix with a failed source plan",
		(h) => {
			h.run.conclusion = "failure";
			h.jobs[0].conclusion = "failure";
		},
	],
	[
		"a failed matrix with an unsuccessful image job",
		(h) => {
			h.run.conclusion = "failure";
			h.jobs.at(-1).conclusion = "failure";
		},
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
