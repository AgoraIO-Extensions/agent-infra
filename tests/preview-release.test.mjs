import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewRelease } from "../deploy/ack/preview-release.ts";

const digestOf = (value) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;

const repository = "AgoraIO-Extensions/agent-infra";
const prefix = "ghcr.io/agoraio-extensions/agent-infra/";
const main = "a".repeat(40);
const sha = "b".repeat(40);
const names = [
	"web",
	"platform-api",
	"platform-worker",
	"enterprise-directory-sync",
	"agent-runtime-host",
	"custom-agent-base",
	"agent-runtime-codex",
	"agent-runtime-claude",
	"agent-runtime-opencode",
	"agent-runtime-pi",
];
const at = (minute, second = 0) =>
	new Date(Date.UTC(2026, 0, 1, 0, minute, second)).toISOString();

function fixture(t) {
	const temp = mkdtempSync(join(tmpdir(), "preview-release-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const output = join(temp, "preview-release.json");
	const inputs = { command: "deploy", branch: "feature/p1", source_sha: sha };
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_SHA: main,
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "51",
		GITHUB_WORKSPACE: temp,
		RUNNER_TEMP: temp,
		GITHUB_EVENT_PATH: join(temp, "event.json"),
		PATH: temp + ":" + process.env.PATH,
	};
	writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ inputs }));
	writeFileSync(
		join(temp, "git"),
		`#!/bin/sh
case "$*" in
"rev-parse HEAD") echo ${main};;
"rev-parse --verify FETCH_HEAD^{commit}") echo ${sha};;
"cat-file -t ${sha}") echo commit;;
"check-ref-format refs/heads/feature/p1"|"merge-base --is-ancestor ${main} ${sha}"|"merge-base --is-ancestor ${sha} ${sha}") exit 0;;
"fetch --quiet --no-tags --no-recurse-submodules --filter=tree:0 https://github.com/${repository}.git refs/heads/feature/p1") exit 0;;
*) exit 1;;
esac\n`,
		{ mode: 0o700 },
	);

	const prepareWorkflow = {
		id: 61,
		name: "Prepare preview images",
		path: ".github/workflows/prepare-preview-images.yml",
	};
	const mirrorWorkflow = {
		id: 62,
		name: "Mirror images",
		path: ".github/workflows/mirror-images.yml",
	};
	const run = (id, workflow, event, title, minute) => ({
		id,
		workflow_id: workflow.id,
		name: workflow.name,
		path: workflow.path,
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		head_sha: main,
		event,
		display_title: title,
		created_at: at(minute),
		run_started_at: at(minute),
		updated_at: at(minute, 40),
		run_attempt: 1,
		status: "completed",
		conclusion: "success",
	});
	const prepare = run(
		71,
		prepareWorkflow,
		"workflow_dispatch",
		"preview-images | p1",
		1,
	);
	const mirror = run(
		81,
		mirrorWorkflow,
		"workflow_run",
		"workflow_run | mirror-images | main | 71",
		3,
	);
	const job = (run, name, i, minute, steps = []) => ({
		id: 100 * run.id + i,
		name,
		run_id: run.id,
		run_attempt: run.run_attempt,
		head_sha: run.head_sha,
		status: "completed",
		conclusion: "success",
		started_at: at(minute, 2),
		completed_at: at(minute, 30),
		steps,
	});
	const jobs = (rows) => [{ total_count: rows.length, jobs: rows }];
	const prepareJobs = jobs(
		["plan", ...names.map((n) => `build (${n})`)].map((name, i) =>
			job(prepare, name, i, 1),
		),
	);
	const mirrorJobs = jobs([
		job(mirror, "mirror preview 71 attempt 1", 0, 3, [
			{
				name: "Upload mirror receipt",
				status: "completed",
				conclusion: "success",
			},
		]),
	]);
	const replies = new Map([
		["actions/workflows/prepare-preview-images.yml", prepareWorkflow],
		["actions/workflows/mirror-images.yml", mirrorWorkflow],
		["actions/runs/71", prepare],
		["actions/runs/71/attempts/1", prepare],
		["actions/runs/81", mirror],
		["actions/runs/81/attempts/1", mirror],
		["actions/runs/71/attempts/1/jobs?per_page=100", prepareJobs],
		["actions/runs/81/attempts/1/jobs?per_page=100", mirrorJobs],
		[
			"git/ref/heads/main",
			{ ref: "refs/heads/main", object: { type: "commit", sha: main } },
		],
		[`compare/${main}...${main}`, { status: "identical" }],
	]);
	const rows = names.map((name) => ({
		name,
		digest: digestOf(name),
		source: prefix + name + "@" + digestOf(name),
		sourceSha: sha,
		status: "published",
	}));
	const receipt = {
		schemaVersion: 1,
		sourceSha: sha,
		status: "passed",
		images: rows.map(({ name, digest }, i) => ({
			name,
			digest,
			status: i % 2 ? "present" : "copied",
		})),
	};
	const files = new Map();
	const artifacts = (run, entries) => {
		const list = entries.map(([name, file, value], i) => {
			const id = run.id * 100 + i;
			files.set(id, { file, value });
			return {
				id,
				name,
				workflow_run: { id: run.id, head_sha: main },
				expired: false,
				size_in_bytes: 400,
				digest: digestOf(name),
			};
		});
		replies.set(`actions/runs/${run.id}/artifacts?per_page=100`, [
			{ artifacts: list, total_count: list.length },
		]);
		return list;
	};
	const prepareArtifacts = artifacts(prepare, [
		[
			"preview-source-1",
			"preview-source.json",
			{ slot: "p1", mainSha: main, sourceSha: sha, branchTipSha: sha },
		],
		...rows.map((row) => [
			`preview-${row.name}-${sha}-1`,
			"preview-image.json",
			row,
		]),
	]);
	const mirrorArtifacts = artifacts(mirror, [
		["mirror-receipt-1", "mirror-receipt.json", receipt],
	]);
	const prior = [];
	const mirrors = [mirror];
	const dispatches = [];
	const actions = {
		api(path, paginate, body) {
			if (path === "actions/workflows/61/dispatches") {
				dispatches.push(body);
				return { workflow_run_id: 71 };
			}
			if (path.startsWith("actions/workflows/61/runs?"))
				return paginate
					? [{ workflow_runs: [] }, { workflow_runs: prior }]
					: { workflow_runs: [] };
			if (path.startsWith("actions/workflows/62/runs?"))
				return [{ workflow_runs: mirrors }];
			assert(replies.has(path), "unexpected request: " + path);
			return replies.get(path);
		},
		read(artifact, file) {
			assert.equal(files.get(artifact.id)?.file, file);
			return JSON.stringify(files.get(artifact.id).value);
		},
	};
	const execute = (wait = () => assert.fail("unexpected poll")) =>
		previewRelease(output, env, actions, wait);
	return {
		execute,
		env,
		output,
		inputs,
		replies,
		actions,
		prepare,
		mirror,
		rows,
		receipt,
		files,
		prior,
		mirrors,
		dispatches,
		prepareArtifacts,
		mirrorArtifacts,
		mirrorJob: mirrorJobs[0].jobs[0],
	};
}

test("a protected deploy dispatches one prepare run and writes three GHCR manifests after its automatic mirror", async (t) => {
	const f = fixture(t);
	await f.execute();
	assert.deepEqual(f.dispatches, [
		{ ref: "main", inputs: { branch: "feature/p1", source_sha: sha } },
	]);
	const release = JSON.parse(readFileSync(f.output, "utf8"));
	assert.deepEqual(release.source, {
		repository,
		branchSha256: createHash("sha256").update("feature/p1").digest("hex"),
		sha,
		releaseRun: 71,
		attempt: 1,
	});
	const image = (name) => ({
		repository: prefix + name,
		digest: digestOf(name),
	});
	const manifest = (images) => ({
		schemaVersion: 1,
		commitSha: sha,
		platform: "linux/amd64",
		images,
	});
	assert.deepEqual(release.manifests, {
		"platform-amd64": manifest({
			web: image("web"),
			platformApi: image("platform-api"),
			platformWorker: image("platform-worker"),
			enterpriseDirectorySync: image("enterprise-directory-sync"),
		}),
		"runtime-host": manifest({
			runtimeHost: image("agent-runtime-host"),
			customBase: image("custom-agent-base"),
		}),
		"templates-amd64": manifest({
			codex: image("agent-runtime-codex"),
			claude: image("agent-runtime-claude"),
			opencode: image("agent-runtime-opencode"),
			pi: image("agent-runtime-pi"),
		}),
	});
});

test("a second invocation follows the dispatched ID even before the source receipt can be discovered", async (t) => {
	const f = fixture(t);
	f.prepare.status = "queued";
	f.prepare.conclusion = null;
	await assert.rejects(
		f.execute(() => {
			throw Error("runner interrupted");
		}),
		/runner interrupted/,
	);
	f.prepare.status = "completed";
	f.prepare.conclusion = "success";
	await f.execute();
	assert.equal(f.dispatches.length, 1);
});

test("a fresh runner waits for an identifiable queued child before issuing another dispatch", async (t) => {
	const f = fixture(t);
	f.env.GITHUB_RUN_ATTEMPT = "2";
	f.prior.push(f.prepare);
	f.prepare.status = "queued";
	f.prepare.conclusion = null;
	const listing = f.replies.get("actions/runs/71/artifacts?per_page=100")[0];
	listing.artifacts = [];
	let waits = 0;
	await f.execute(() => {
		assert.equal(waits++, 0);
		listing.artifacts = f.prepareArtifacts;
		f.prepare.status = "completed";
		f.prepare.conclusion = "success";
	});
	assert.equal(waits, 1);
	assert.equal(f.dispatches.length, 0);
});

test("the automatic mirror job takes its upstream identity from the workflow_run event", () => {
	const workflow = readFileSync(".github/workflows/mirror-images.yml", "utf8");
	assert(
		workflow.includes(
			"github.event.workflow.path == '.github/workflows/prepare-preview-images.yml'",
		),
	);
	assert(
		workflow.includes(
			"format('mirror preview {0} attempt {1}', github.event.workflow_run.id, github.event.workflow_run.run_attempt) || 'mirror'",
		),
	);
});

for (const status of ["completed", "in_progress"]) {
	test(
		"reuses a canonical " + status + " prepare with the identical source",
		async (t) => {
			const f = fixture(t);
			f.prior.push({ ...f.prepare, id: 72, workflow_id: 63 }, f.prepare);
			f.prepare.status = status;
			if (status !== "completed") f.prepare.conclusion = null;
			await f.execute(() => {
				f.prepare.status = "completed";
				f.prepare.conclusion = "success";
			});
			assert.equal(f.dispatches.length, 0);
			assert.equal(
				JSON.parse(readFileSync(f.output, "utf8")).source.releaseRun,
				71,
			);
		},
	);
}

function rerun(f) {
	const first = f.prepare;
	const second = {
		...first,
		run_attempt: 2,
		run_started_at: at(2),
		updated_at: at(2, 40),
	};
	first.conclusion = "failure";
	const firstJobs = f.replies.get(
		"actions/runs/71/attempts/1/jobs?per_page=100",
	)[0].jobs;
	const web = firstJobs.find((job) => job.name === "build (web)");
	web.conclusion = "failure";
	const newWeb = {
		...web,
		id: 7201,
		run_attempt: 2,
		conclusion: "success",
		started_at: at(2, 3),
		completed_at: at(2, 35),
	};
	f.replies.set("actions/runs/71", second);
	f.replies.set("actions/runs/71/attempts/2", second);
	f.replies.set("actions/runs/71/attempts/2/jobs?per_page=100", [
		{ total_count: 1, jobs: [newWeb] },
	]);
	f.prepareArtifacts.find((a) =>
		a.name.startsWith("preview-web-"),
	).name = `preview-web-${sha}-2`;
	f.mirrorJob.name = "mirror preview 71 attempt 2";
	const mirror = {
		...f.mirror,
		run_attempt: 2,
		run_started_at: at(5),
		updated_at: at(5, 10),
	};
	f.mirrors[0] = mirror;
	f.replies.set("actions/runs/81/attempts/2", mirror);
	const mirrorJob = f.replies.get(
		"actions/runs/81/attempts/1/jobs?per_page=100",
	)[0].jobs[0];
	f.replies.set("actions/runs/81/attempts/2/jobs?per_page=100", [
		{ total_count: 1, jobs: [{ ...mirrorJob, run_attempt: 2 }] },
	]);
}

test("a partial prepare rerun and an inherited mirror upload use their actual producing attempts", async (t) => {
	const f = fixture(t);
	rerun(f);
	await f.execute();
	assert.equal(JSON.parse(readFileSync(f.output, "utf8")).source.attempt, 2);
});

test("a delayed mirror of the previous prepare attempt cannot shadow the current attempt's mirror", async (t) => {
	const f = fixture(t);
	rerun(f);
	const stale = { ...f.mirror, id: 80, conclusion: "cancelled" };
	f.mirrors.unshift(stale);
	f.replies.set("actions/runs/80/attempts/1", stale);
	f.replies.set("actions/runs/80/attempts/1/jobs?per_page=100", [
		{
			total_count: 1,
			jobs: [
				{
					...f.mirrorJob,
					run_id: 80,
					name: "mirror preview 71 attempt 1",
					conclusion: "skipped",
					steps: [],
				},
			],
		},
	]);
	await f.execute();
	assert.equal(JSON.parse(readFileSync(f.output, "utf8")).source.attempt, 2);
});

test("an unknown dispatch result cannot be retried or replaced by another run", async (t) => {
	const f = fixture(t);
	const api = f.actions.api;
	f.actions.api = (...args) => {
		const reply = api(...args);
		return args[2] ? { id: 71 } : reply;
	};
	await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	await assert.rejects(f.execute(), /PREVIEW_DISPATCH_UNCONFIRMED/);
	assert.equal(f.dispatches.length, 1);
	assert.equal(existsSync(f.output), false);
});

test("waits for the automatic mirror and ignores unrelated, premature and lookalike runs", async (t) => {
	const f = fixture(t);
	f.mirrors.splice(
		0,
		1,
		...[
			{ workflow_id: 99 },
			{ event: "workflow_dispatch" },
			{ head_branch: "topic" },
			{ path: ".github/workflows/mirror-images.yml@topic" },
			{ head_repository: { full_name: "fork/repo" } },
			{ display_title: "workflow_run | mirror-images | main | 70" },
			{ created_at: at(1, 29) },
		].map((change, i) => ({
			...f.mirror,
			id: 90 + i,
			conclusion: "failure",
			...change,
		})),
	);
	let polls = 0;
	await f.execute(() => {
		assert.equal(polls++, 0);
		f.mirrors.push(f.mirror);
	});
	assert.equal(polls, 1);
});

test("a missing mirror times out without posting another dispatch", async (t) => {
	const f = fixture(t);
	f.mirrors.length = 0;
	let waits = 0;
	await assert.rejects(
		f.execute(() => {
			assert(++waits <= 200);
		}),
		/PREVIEW_CHILD_TIMEOUT/,
	);
	assert(waits > 0);
	assert.equal(f.dispatches.length, 1);
	assert.equal(existsSync(f.output), false);
});

const digestError =
	/PREVIEW_MIRROR_IMAGE_MISMATCH|PREVIEW_MIRROR_RECEIPT_INVALID/;
for (const [label, change, error] of [
	[
		"substituted dispatch ID",
		(f) => {
			f.prepare.id = 72;
		},
		/PREVIEW_PREPARE_UNTRUSTED/,
	],
	[
		"wrong workflow definition",
		(f) => {
			f.replies.get("actions/workflows/mirror-images.yml").path += "@fork";
		},
		/PREVIEW_WORKFLOW_UNTRUSTED/,
	],
	[
		"failed prepare",
		(f) => {
			f.prepare.conclusion = "failure";
		},
		/PREVIEW_CHILD_FAILED/,
	],
	[
		"cancelled mirror",
		(f) => {
			f.mirror.conclusion = "cancelled";
		},
		/PREVIEW_CHILD_FAILED/,
	],
	[
		"untrusted mirror executor",
		(f) => {
			f.mirror.head_sha = "c".repeat(40);
			f.replies.set(`compare/${f.mirror.head_sha}...${main}`, {
				status: "diverged",
			});
		},
		/MIRROR_RUN_SOURCE_NOT_ON_MAIN/,
	],
	[
		"wrong prepared source",
		(f) => {
			f.files.get(f.prepareArtifacts[0].id).value.sourceSha = main;
		},
		/MIRROR_PREVIEW_ARTIFACT_MISSING|PREVIEW_PLAN_INVALID/,
	],
	[
		"wrong GHCR source",
		(f) => {
			f.rows[0].source = "foreign.invalid/web@" + f.rows[0].digest;
		},
		/MIRROR_PREVIEW_IMAGE_MISMATCH/,
	],
	[
		"mirror SHA",
		(f) => {
			f.receipt.sourceSha = main;
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
	[
		"other upstream run",
		(f) => {
			f.mirrorJob.name = "mirror preview 72 attempt 1";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"other upstream attempt",
		(f) => {
			f.mirrorJob.name = "mirror preview 71 attempt 2";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"wrong mirror attempt artifact",
		(f) => {
			f.mirrorArtifacts[0].name = "mirror-receipt-2";
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"missing producing job",
		(f) => {
			f.replies.get(
				"actions/runs/81/attempts/1/jobs?per_page=100",
			)[0].jobs[0].name = "other";
		},
		/PREVIEW_MIRROR_JOB_INVALID/,
	],
	[
		"artifact from another run",
		(f) => {
			f.mirrorArtifacts[0].workflow_run.id++;
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"expired receipt",
		(f) => {
			f.mirrorArtifacts[0].expired = true;
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"duplicate receipt",
		(f) => {
			f.mirrorArtifacts.push(f.mirrorArtifacts[0]);
		},
		/PREVIEW_ARTIFACT_INVALID/,
	],
	[
		"missing custom base",
		(f) => {
			f.receipt.images.splice(5, 1);
		},
		digestError,
	],
	[
		"duplicate image",
		(f) => {
			f.receipt.images[5] = f.receipt.images[0];
		},
		digestError,
	],
	[
		"mixed digests",
		(f) => {
			f.receipt.images[5].digest = digestOf("other");
		},
		digestError,
	],
	[
		"failed image in passed receipt",
		(f) => {
			f.receipt.images[5].status = "failed";
		},
		digestError,
	],
	[
		"failed receipt",
		(f) => {
			f.receipt.status = "failed";
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
	[
		"malformed receipt",
		(f) => {
			f.files.get(f.mirrorArtifacts[0].id).value = [];
		},
		/PREVIEW_MIRROR_RECEIPT_INVALID/,
	],
]) {
	test("rejects " + label + " before writing the release", async (t) => {
		const f = fixture(t);
		change(f);
		await assert.rejects(f.execute(), error);
		assert.equal(existsSync(f.output), false);
	});
}

test("the normal release CLI dispatches through the versioned API and reads digest-checked ZIPs", (t) => {
	const f = fixture(t);
	const dir = f.env.RUNNER_TEMP;
	const payloads = Object.fromEntries(f.files);
	const responses = join(dir, "responses.json");
	const saveResponses = () =>
		writeFileSync(responses, JSON.stringify(Object.fromEntries(f.replies)));
	saveResponses();
	writeFileSync(
		join(dir, "gh"),
		`#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dir = __dirname;
const args = process.argv.slice(2);
{
  assert.deepEqual(args.splice(0, 5), ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10"]);
  const endpoint = args.pop();
  assert(endpoint.startsWith("repos/${repository}/"));
  const key = endpoint.slice("repos/${repository}/".length);
  if (key === "actions/workflows/61/dispatches") {
    assert.deepEqual(args, ["--method", "POST", "--input", "-"]);
    fs.writeFileSync(path.join(dir, "dispatch"), fs.readFileSync(0), { flag: "wx" });
    process.stdout.write('{"workflow_run_id":71}');
  } else if (key.startsWith("actions/artifacts/")) {
    assert.match(key, /^actions\\/artifacts\\/[0-9]+\\/zip$/u);
    process.stdout.write(fs.readFileSync(path.join(dir, key.split("/")[2] + ".zip")));
  } else {
    let reply = require("./responses.json")[key];
    if (key.startsWith("actions/workflows/61/runs?")) reply = [{ workflow_runs: [] }];
    if (key.startsWith("actions/workflows/62/runs?")) reply = [{ workflow_runs: [require("./responses.json")["actions/runs/81"]] }];
    assert(reply);
    assert.deepEqual(args, Array.isArray(reply) ? ["--paginate", "--slurp"] : []);
    process.stdout.write(JSON.stringify(reply));
  }
}
`,
		{ mode: 0o700 },
	);
	for (const a of [...f.prepareArtifacts, ...f.mirrorArtifacts]) {
		const { file, value } = payloads[a.id];
		writeFileSync(join(dir, file), JSON.stringify(value));
		const archive = join(dir, a.id + ".zip");
		execFileSync("zip", ["-q", archive, file], { cwd: dir });
		const bytes = readFileSync(archive);
		a.digest = digestOf(bytes);
		a.size_in_bytes = bytes.length;
	}
	saveResponses();
	const run = () =>
		spawnSync(
			process.execPath,
			[...process.execArgv, "deploy/ack/preview-release.ts", f.output],
			{ env: f.env, encoding: "utf8" },
		);
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "dispatch"), "utf8")), {
		ref: "main",
		inputs: { branch: "feature/p1", source_sha: sha },
	});
	assert.deepEqual(result.stdout.trim().split("\n").map(JSON.parse), [
		{ prepareRun: 71, status: "selected" },
		{
			prepareRun: 71,
			attempt: 1,
			mirrorRun: 81,
			mirrorAttempt: 1,
			status: "passed",
		},
	]);
	assert.equal(
		JSON.parse(readFileSync(f.output, "utf8")).manifests["runtime-host"].images
			.customBase.digest,
		digestOf("custom-agent-base"),
	);
	rmSync(f.output);
	writeFileSync(
		join(dir, f.mirrorArtifacts[0].id + ".zip"),
		"private unexpected archive data",
	);
	const rejected = run();
	assert.equal(rejected.status, 1);
	assert.equal(rejected.stderr.trim(), "PREVIEW_ARTIFACT_DIGEST_INVALID");
	assert.equal(existsSync(f.output), false);
});

for (const [label, change, error] of [
	[
		"status command",
		(f) => {
			f.inputs.command = "status";
		},
		/PREVIEW_COMMAND_INVALID/,
	],
	[
		"unprotected executor",
		(f) => {
			f.env.GITHUB_REF_PROTECTED = "false";
		},
		/PREVIEW_EXECUTOR_UNTRUSTED/,
	],
	[
		"wrong parent workflow",
		(f) => {
			f.env.GITHUB_WORKFLOW_REF += "@topic";
		},
		/PREVIEW_EXECUTOR_UNTRUSTED/,
	],
	[
		"source outside dispatch main",
		(f) => {
			const path = join(f.env.RUNNER_TEMP, "git");
			writeFileSync(
				path,
				readFileSync(path, "utf8").replace(
					`"merge-base --is-ancestor ${main} ${sha}"|`,
					"",
				),
			);
		},
		/PREVIEW_SOURCE_REBASE_REQUIRED/,
	],
]) {
	test("rejects " + label + " before dispatch", async (t) => {
		const f = fixture(t);
		change(f);
		writeFileSync(
			f.env.GITHUB_EVENT_PATH,
			JSON.stringify({ inputs: f.inputs }),
		);
		await assert.rejects(f.execute(), error);
		assert.equal(f.dispatches.length, 0);
		assert.equal(existsSync(f.output), false);
	});
}
