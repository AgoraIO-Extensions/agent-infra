import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
export const digest = (image) =>
	`sha256:${createHash("sha256").update(image).digest("hex")}`;

export function pilotPublication(sha, main, tag) {
	const run = {
		id: 123,
		run_attempt: 2,
		head_sha: sha,
		head_branch: tag,
		event: "push",
		status: "completed",
		conclusion: "success",
		repository,
		head_repository: repository,
		path: ".github/workflows/publish-images.yml",
		display_title: `push | publish-images | ${tag} | ${sha}`,
	};
	const ref = {
		ref: `refs/tags/${tag}`,
		object: { type: "tag", sha: "c".repeat(40) },
	};
	const comparison = { status: "ahead" };
	const rows = (names) =>
		names.map((name) => ({
			commitSha: sha,
			reference: `ghcr.io/agoraio-extensions/agent-infra/${name}:${tag}`,
			digest: digest(`${name}-index`),
			indexDigest: digest(`${name}-index`),
			platformDigests: { "linux/amd64": digest(name) },
		}));
	const platform = rows([
		"web",
		"platform-api",
		"platform-worker",
		"enterprise-directory-sync",
	]);
	const templates = rows([
		"agent-runtime-host",
		"agent-runtime-codex",
		"agent-runtime-claude",
		"agent-runtime-opencode",
		"agent-runtime-pi",
		"custom-agent-base",
		"agents-anywhere-adapter",
		"ack-4438-receiver",
	]);
	const mirror = {
		...run,
		id: 321,
		run_attempt: 3,
		workflow_id: 14,
		event: "workflow_run",
		head_sha: main,
		head_branch: "main",
		path: ".github/workflows/mirror-images.yml",
		display_title: "workflow_run | mirror-images | main | 123",
	};
	const jobs = {
		total_count: 1,
		jobs: [
			{
				id: 876,
				name: "mirror publication 123 attempt 2",
				run_id: 321,
				run_attempt: 3,
				head_sha: main,
				status: "completed",
				conclusion: "success",
			},
		],
	};
	const receipt = {
		schemaVersion: 1,
		status: "passed",
		sourceSha: sha,
		receiverRuntime: {
			publication: { run: "123", attempt: "2" },
			platform: "linux/amd64",
			prefixSha256: "5".repeat(64),
		},
		images: [...templates, ...platform].map((row, i) => ({
			name: row.reference.split("/").at(-1).split(":")[0],
			digest: row.platformDigests["linux/amd64"],
			status: i ? "copied" : "present",
		})),
	};
	const api = {
		json(path) {
			if (path === "actions/workflows/mirror-images.yml")
				return { id: 14, path: ".github/workflows/mirror-images.yml" };
			if (path === "actions/runs/321") return mirror;
			if (path === "actions/runs/321/attempts/3/jobs?per_page=100") return jobs;
			if (path === `compare/${main}...${main}`) return { status: "identical" };
			if (path === `git/ref/tags/${tag}`) return ref;
			if (path === `git/tags/${"c".repeat(40)}`)
				return { object: { type: "commit", sha } };
			if (path === `compare/${sha}...${main}`) return comparison;
			if (
				path ===
				`actions/workflows/publish-images.yml/runs?branch=${tag}&event=push&status=success&per_page=100`
			)
				return { total_count: 1, workflow_runs: [run] };
			assert.fail(path);
		},
		read(id, name, file) {
			if (id === 321) {
				assert.equal(name, "mirror-receipt-3");
				assert.equal(file, "mirror-receipt.json");
				return JSON.stringify(receipt);
			}
			assert.equal(id, 123);
			const stem = file.replace(/\.jsonl$/, "");
			assert.equal(name, `${stem}-${sha}-2`);
			return (stem === "published-platform-indexes" ? platform : templates)
				.map((row) => JSON.stringify(row))
				.join("\n");
		},
	};
	return {
		api,
		run,
		ref,
		comparison,
		platform,
		templates,
		mirror,
		jobs,
		receipt,
	};
}
