import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	preparePreviewRelease,
	previewRelease,
} from "../../deploy/ack/preview-release.ts";

export const digestOf = (value) =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;

export const repository = "AgoraIO-Extensions/agent-infra";
export const prefix = "ghcr.io/agoraio-extensions/agent-infra/";
export const main = "a".repeat(40);
const fixtureSha = "b".repeat(40);

export { fixtureSha as sha };
export const names = [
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
export const at = (minute, second = 0) =>
	new Date(Date.UTC(2026, 0, 1, 0, minute, second)).toISOString();
export function fixture(t, { sha = fixtureSha, branch = "feature/p1" } = {}) {
	assert.match(sha, /^[a-f0-9]{40}$/u);
	assert(["feature/p1", "main"].includes(branch));
	const tip = branch === "main" ? main : sha;
	const temp = mkdtempSync(join(tmpdir(), "preview-release-"));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const output = join(temp, "preview-release.json");
	const parentFile = join(temp, "preview-parent-source.json");
	const inputs = { command: "deploy", branch, source_sha: sha };
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_REF: "refs/heads/main",
		GITHUB_SHA: main,
		GITHUB_REF_PROTECTED: "true",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_WORKFLOW_REF:
			repository + "/.github/workflows/deploy-preview.yml@refs/heads/main",
		GITHUB_RUN_ID: "51",
		GITHUB_RUN_ATTEMPT: "1",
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
"rev-parse --verify FETCH_HEAD^{commit}") echo ${tip};;
"cat-file -t ${sha}") echo commit;;
"check-ref-format refs/heads/${branch}"|"merge-base --is-ancestor ${sha} ${main}"|"merge-base --is-ancestor ${sha} ${sha}") exit 0;;
"fetch --quiet --no-tags --no-recurse-submodules --filter=tree:0 https://github.com/${repository}.git refs/heads/${branch}") exit 0;;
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
		["actions/runs/51", { id: 51, head_sha: main, created_at: at(0) }],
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
		schemaVersion: 2,
		previewSlot: "p1",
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
			{
				artifacts: list,
				get total_count() {
					return this.artifacts.length;
				},
			},
		]);
		return list;
	};
	const prepareArtifacts = artifacts(prepare, [
		[
			"preview-source-1",
			"preview-source.json",
			{
				slot: "p1",
				previewSlot: "p1",
				mainSha: main,
				sourceSha: sha,
				branchTipSha: tip,
			},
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
	const mirrorDispatches = [];
	const manualMirrors = [];
	const actions = {
		api(path, paginate, body) {
			if (path === "actions/workflows/61/dispatches") {
				dispatches.push(body);
				return { workflow_run_id: 71 };
			}
			if (path === "actions/workflows/62/dispatches") {
				mirrorDispatches.push(body);
				return undefined;
			}
			if (path.startsWith("actions/workflows/61/runs?")) {
				const head = new URLSearchParams(path.split("?")[1]).get("head_sha");
				return paginate
					? [
							{ workflow_runs: [] },
							{
								workflow_runs: prior.filter(
									(run) => !head || run.head_sha === head,
								),
							},
						]
					: { workflow_runs: [] };
			}
			if (path.startsWith("actions/workflows/62/runs?"))
				return [
					{
						workflow_runs: path.includes("event=workflow_dispatch")
							? manualMirrors
							: mirrors,
					},
				];
			assert(replies.has(path), "unexpected request: " + path);
			return replies.get(path);
		},
		read(artifact, file) {
			assert.equal(files.get(artifact.id)?.file, file);
			return JSON.stringify(files.get(artifact.id).value);
		},
	};
	let clock = 0;
	const now = () => clock;
	const advance = (wait) => (ms) => {
		clock += ms;
		return wait(ms);
	};
	const execute = (wait = () => assert.fail("unexpected poll")) =>
		previewRelease(output, env, actions, advance(wait), now);
	const select = (wait = () => assert.fail("unexpected poll")) =>
		preparePreviewRelease(parentFile, env, actions, advance(wait), now);
	const previousPrepare = () => {
		const run = { ...prepare, id: 70 };
		prior.push(run);
		replies.set("actions/runs/70/attempts/1", run);
		replies.set(
			"actions/runs/70/attempts/1/jobs?per_page=100",
			jobs(
				prepareJobs[0].jobs.map((job, i) => ({
					...job,
					run_id: run.id,
					id: 7000 + i,
				})),
			),
		);
		return artifacts(
			run,
			prepareArtifacts.map(({ name, id }) => {
				const { file, value } = files.get(id);
				return [name, file, structuredClone(value)];
			}),
		);
	};
	return {
		execute,
		run,
		job,
		jobs,
		artifacts,
		select,
		previousPrepare,
		parentFile,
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
		manualMirrors,
		dispatches,
		mirrorDispatches,
		prepareArtifacts,
		mirrorArtifacts,
		mirrorJob: mirrorJobs[0].jobs[0],
	};
}
