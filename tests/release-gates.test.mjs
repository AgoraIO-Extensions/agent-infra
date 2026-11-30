import assert from "node:assert/strict";
import test from "node:test";
import { inspectPull } from "../deploy/release/pr-gate-receipt.mjs";
import { queueState } from "../deploy/release/queue-status.mjs";
import {
	matchesDaily,
	mergedPull,
	releaseInputs,
} from "../deploy/release/release-candidate.mjs";

const sha = "1".repeat(40);
const head = "2".repeat(40);
const repository = "AgoraIO-Extensions/agent-infra";
const pr = {
	number: 7,
	head: { sha: head, ref: "topic", repo: { id: 3 } },
	labels: [],
	merged_at: "2026-11-30T01:00:00Z",
	base: { ref: "main", repo: { full_name: repository } },
	merge_commit_sha: sha,
};
const run = {
	id: 9,
	run_attempt: 1,
	status: "completed",
	conclusion: "success",
	event: "pull_request",
	path: ".github/workflows/ci.yml",
	head_sha: head,
	head_branch: "topic",
	head_repository: { id: 3 },
	pull_requests: [{ number: 7 }],
};
const actual =
	(jobConclusion = "success", latest = run) =>
	(path) => {
		if (path.startsWith("compare/")) return { status: "ahead" };
		if (path.startsWith("commits/")) return [[pr]];
		if (path.startsWith("pulls/")) return pr;
		if (path.startsWith("actions/workflows/ci.yml"))
			return [{ workflow_runs: [run, latest] }];
		if (path.includes("/jobs?"))
			return [
				{
					jobs: [
						{
							name: "PR Gate",
							id: 11,
							head_sha: head,
							conclusion: jobConclusion,
						},
					],
				},
			];
		return [{ workflow_runs: [] }];
	};
test("a release binds the squash commit to the checks of its merged PR head", () => {
	assert.equal(mergedPull(sha, repository, actual()).head, head);
	assert.throws(
		() => mergedPull(head, repository, actual()),
		/exact main commit/,
	);
	assert.throws(
		() => mergedPull(sha, repository, () => ({ status: "diverged" })),
		/outside main/,
	);
});
test("a missing or failing current attempt cannot inherit a successful older CI", () => {
	assert.equal(inspectPull(pr, actual("failure")).state, "failure");
	assert.equal(
		inspectPull(pr, actual("success", { ...run, id: 10, status: "queued" }))
			.state,
		"pending",
	);
});
test("a successful Daily for another SHA, workflow or repository cannot qualify", () => {
	const daily = {
		...run,
		event: "workflow_dispatch",
		path: ".github/workflows/daily-gate.yml",
		head_branch: "main",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		display_title: "main | daily-gate | " + sha,
	};
	assert(matchesDaily(daily, sha, repository));
	for (const changed of [
		{ display_title: "main | daily-gate | " + head },
		{ head_branch: "topic" },
		{ path: run.path },
		{ head_repository: { full_name: "another/repo" } },
	])
		assert.equal(
			matchesDaily({ ...daily, ...changed }, sha, repository),
			false,
		);
});
test("the environment release uses digests bound to its exact source", () => {
	const image = {
		repository: "ghcr.io/agoraio-extensions/agent-infra/web",
		digest: "sha256:" + "a".repeat(64),
	};
	const release = {
		source: { sha, repository },
		manifests: { platform: { commitSha: sha, images: { web: image } } },
	};
	assert.equal(
		releaseInputs(release, "p1", repository).images[image.repository],
		image.digest,
	);
	release.manifests.platform.commitSha = head;
	assert.throws(
		() => releaseInputs(release, "p1", repository),
		/differs from candidate/,
	);
});
test("the queue only identifies supersession with a platform cancellation reason", () => {
	assert.equal(queueState({ status: "pending" }), "queued");
	assert.equal(queueState({ status: "in_progress" }), "running");
	assert.equal(queueState(run), "succeeded");
	assert.equal(queueState({ ...run, conclusion: "failure" }), "failed");
	const cancelled = { ...run, conclusion: "cancelled" };
	assert.equal(
		queueState(cancelled, ["The run was canceled by an operator."]),
		"cancelled",
	);
	assert.equal(
		queueState(cancelled, [
			"Canceling since a higher priority waiting request exists",
		]),
		"superseded",
	);
});
