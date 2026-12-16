import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repository = { full_name: "AgoraIO-Extensions/agent-infra" };
const deployWorkflow = ".github/workflows/deploy-production.yml";
const publishWorkflow = ".github/workflows/publish-images.yml";
const mirrorWorkflow = ".github/workflows/mirror-images.yml";

export function createReleaseHistory(t, versions) {
	const cwd = mkdtempSync(join(tmpdir(), "production-release-source-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args) =>
		execFileSync(
			"git",
			[
				"-C",
				cwd,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=test@example.test",
				"-c",
				"commit.gpgSign=false",
				"-c",
				"core.hooksPath=/dev/null",
				...args,
			],
			{ encoding: "utf8" },
		).trim();
	git("init", "-q", "-b", "main");
	const commits = versions.map(({ version, compatible }) => {
		if (compatible) {
			for (const file of [
				"deploy/ack/template-validation.mjs",
				"deploy/ack/chart/templates/api.yaml",
				"deploy/ack/chart/templates/worker.yaml",
				"apps/platform-api/src/deployment-entry.ts",
				"apps/platform-worker/src/deployment-entry.ts",
			]) {
				mkdirSync(join(cwd, dirname(file)), { recursive: true });
				cpSync(file, join(cwd, file));
			}
			git("add", ".");
		}
		git("commit", "-qm", version, "--allow-empty");
		git("tag", version);
		return git("rev-parse", "HEAD");
	});
	return { cwd, commits };
}

const pages = (key, rows) => [{ total_count: rows.length, [key]: rows }];

export function productionVerifyAttemptJobs(run) {
	return pages(
		"jobs",
		["Plan", "candidate", "Approve", "Apply"].map((name, index) => ({
			id: index + 1,
			name,
			run_id: run.id,
			run_attempt: run.run_attempt,
			status: "completed",
			conclusion: name === "Plan" ? "success" : "skipped",
			...(name === "Plan" && {
				steps: [
					{
						name,
						status: "completed",
						conclusion: "success",
						started_at: run.run_started_at,
						completed_at: run.updated_at,
					},
				],
			}),
		})),
	);
}
const outcome = (workflow, details) => ({
	repository,
	head_repository: repository,
	path: workflow,
	head_branch: "main",
	status: "completed",
	conclusion: "success",
	event: "workflow_dispatch",
	run_attempt: 1,
	...details,
});

export function productionReleaseFixture({
	history,
	candidate,
	initial,
	initialWrite,
}) {
	const runs = [];
	const artifacts = new Map();
	const candidateSha = candidate.source.sha;
	const publicationRun = candidate.source.releaseRun;
	const attempt = candidate.source.attempt;
	const publish = outcome(publishWorkflow, {
		id: publicationRun,
		run_attempt: attempt,
		head_branch: candidate.version,
		event: "push",
		workflow_id: 10,
		head_sha: candidateSha,
		display_title: `push | publish-images | ${candidate.version} | ${candidateSha}`,
	});
	const mirror = outcome(mirrorWorkflow, {
		id: 4001,
		event: "workflow_run",
		display_title: `workflow_run | mirror-images | main | ${publicationRun}`,
	});
	const byName = new Map(
		Object.values(candidate.manifests).flatMap((manifest) =>
			Object.values(manifest.images).map((image) => [
				image.repository.split("/").at(-1),
				image.digest,
			]),
		),
	);
	const templateNames = [
		"agent-runtime-host",
		"agent-runtime-codex",
		"agent-runtime-claude",
		"agent-runtime-opencode",
		"agent-runtime-pi",
		"custom-agent-base",
	];
	const platformNames = [
		"web",
		"platform-api",
		"platform-worker",
		"enterprise-directory-sync",
	];
	artifacts.set(mirror.id, {
		"mirror-receipt-1": {
			status: "passed",
			sourceSha: candidateSha,
			images: [...templateNames, ...platformNames].map((name) => ({
				name,
				digest: byName.get(name) ?? `sha256:${"5".repeat(64)}`,
				status: "present",
			})),
		},
	});
	const imageArtifacts = Object.fromEntries(
		[
			["published-indexes", templateNames],
			["published-platform-indexes", platformNames],
		].map(([kind, names]) => [
			`${kind}-${candidateSha}-${attempt}`,
			{
				file: `${kind}.jsonl`,
				text: names
					.map((name) => {
						const digest = byName.get(name) ?? `sha256:${"5".repeat(64)}`;
						return JSON.stringify({
							commitSha: candidateSha,
							indexDigest: digest,
							digest,
							reference: `ghcr.io/agoraio-extensions/agent-infra/${name}:${candidate.version}`,
							platformDigests: { "linux/amd64": digest },
						});
					})
					.join("\n"),
			},
		]),
	);
	const namespaceTime = (offset) =>
		new Date(Date.UTC(2026, 11, 16, 12, 0, offset)).toISOString();
	function record(receipt, overrides) {
		const n = runs.length * 4;
		const run = outcome(deployWorkflow, {
			id: Number(receipt.run.id),
			run_attempt: Number(receipt.run.attempt),
			head_sha: receipt.executor.sha,
			created_at: namespaceTime(n),
			run_started_at: namespaceTime(n + 1),
			updated_at: namespaceTime(n + 2),
			display_title: `workflow_dispatch | deploy-production | ${receipt.command}`,
			...overrides,
		});
		assert(!runs.some((other) => other.id === run.id), "fixture run ID reused");
		runs.unshift(run);
		artifacts.set(run.id, {
			[`deploy-${receipt.phase}-receipt-${run.run_attempt}`]: receipt,
		});
		return run;
	}
	record(
		initialWrite ?? {
			...initial,
			run: { id: "101", attempt: "1" },
			phase: "apply",
			command: "deploy",
			revisionAfter: initial.sdkSessionWrite.revision,
		},
	);
	record(initial);
	const options = {
		cwd: history.cwd,
		api(path) {
			switch (path) {
				case "actions/workflows/deploy-production.yml/runs?per_page=100":
					return pages("workflow_runs", runs);
				case "actions/workflows/maintain-agent-volumes.yml/runs?per_page=100":
					return pages("workflow_runs", []);
				case "actions/workflows/publish-images.yml/runs?event=push&status=success&per_page=5":
					return { workflow_runs: [publish] };
				case "actions/workflows/mirror-images.yml/runs?per_page=50":
					return { workflow_runs: [mirror] };
				case "actions/workflows/publish-images.yml":
					return { id: publish.workflow_id, path: publishWorkflow };
				case "git/ref/heads/main":
					return {
						ref: "refs/heads/main",
						object: { type: "commit", sha: history.commits.at(-1) },
					};
			}
			if (path.startsWith("compare/")) return { status: "ahead" };
			if (path.startsWith("pulls?")) return [];
			if (path === `actions/runs/${publicationRun}/artifacts?per_page=100`)
				return pages(
					"artifacts",
					Object.keys(imageArtifacts).map((name, index) => ({
						name,
						id: index + 1,
						size_in_bytes: 1000,
						expired: false,
					})),
				);
			if (path === `actions/runs/${mirror.id}/attempts/1/jobs?per_page=100`)
				return pages("jobs", [
					{
						id: 99,
						conclusion: "success",
						name: `mirror publication ${publicationRun} attempt ${attempt}`,
					},
				]);
			if (
				path === `actions/runs/${publicationRun}/attempts/${attempt}` ||
				path === `actions/runs/${publicationRun}`
			)
				return publish;
			if (path === `actions/runs/${mirror.id}`) return mirror;
			const run = runs.find(({ id }) => path === `actions/runs/${id}`);
			assert(run, `unexpected GitHub fixture path ${path}`);
			return run;
		},
		artifacts: {
			read(id, name, file) {
				if (id === publicationRun) {
					const artifact = imageArtifacts[name];
					assert.equal(artifact.file, file);
					return artifact.text;
				}
				assert.equal(
					file,
					id === mirror.id ? "mirror-receipt.json" : "deploy-receipt.json",
				);
				const receipt = artifacts.get(id)?.[name];
				return receipt && JSON.stringify(receipt);
			},
		},
	};
	return {
		options,
		record,
		mirrorRun: String(mirror.id),
		mirrorReceipt: artifacts.get(mirror.id)["mirror-receipt-1"],
		runs,
	};
}
