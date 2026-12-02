import assert from "node:assert/strict";
import test from "node:test";
import { inspectPull } from "../deploy/release/pr-gate-receipt.mjs";
import { queueState, readQueue } from "../deploy/release/queue-status.mjs";
import {
	matchesDaily,
	mergedPull,
	releaseInputs,
	requireDaily,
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
		display_title: `main | daily-gate | ${sha}`,
	};
	assert(matchesDaily(daily, sha, repository));
	for (const changed of [
		{ display_title: `main | daily-gate | ${head}` },
		{ head_branch: "topic" },
		{ path: run.path },
		{ head_repository: { full_name: "another/repo" } },
	])
		assert.equal(
			matchesDaily({ ...daily, ...changed }, sha, repository),
			false,
		);
});

test("a 204 Daily dispatch is recovered by the exact source run", () => {
	const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
	const cancelled = {
		id: 41,
		workflow_id: definition.id,
		path: definition.path,
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		display_title: `main | daily-gate | ${sha}`,
		status: "completed",
		conclusion: "cancelled",
		run_attempt: 1,
	};
	const fresh = {
		...cancelled,
		id: 42,
		status: "completed",
		conclusion: "success",
		head_sha: head,
	};
	let dispatched = false;
	let listedAfterDispatch = false;
	let polls = 0;
	let watched;
	const api = (path) => {
		if (path === "actions/workflows/daily-gate.yml") return definition;
		if (path === "actions/workflows/61/runs?branch=main&per_page=100") {
			if (dispatched && !listedAfterDispatch) {
				listedAfterDispatch = true;
				return { workflow_runs: [{ ...fresh, event: "schedule" }, cancelled] };
			}
			return { workflow_runs: dispatched ? [fresh, cancelled] : [cancelled] };
		}
		if (path === "actions/workflows/61/dispatches") {
			dispatched = true;
			return undefined;
		}
		if (path === "actions/runs/42") return fresh;
		if (path.startsWith("actions/runs/42/artifacts?"))
			return {
				artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
			};
		assert.fail(`unexpected API request: ${path}`);
	};
	const receipt = requireDaily(sha, repository, {
		api,
		reader: {
			read: () =>
				JSON.stringify({
					sourceSha: sha,
					validatorSha: head,
					result: "success",
					run: "42",
					attempt: "1",
				}),
		},
		sleep: () => {
			polls += 1;
		},
		watch: (id) => {
			watched = id;
		},
	});
	assert.equal(watched, 42);
	assert.equal(polls, 1);
	assert.deepEqual(receipt, {
		run: 42,
		attempt: 1,
		artifact: 7,
		validatorSha: head,
	});
});

test("a successful Daily artifact wins over a newer in-progress attempt", () => {
	const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
	const successful = {
		id: 42,
		workflow_id: definition.id,
		path: definition.path,
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		display_title: `main | daily-gate | ${sha}`,
		status: "completed",
		conclusion: "success",
		head_sha: head,
		run_attempt: 1,
	};
	const running = {
		...successful,
		id: 43,
		status: "in_progress",
		conclusion: null,
		run_attempt: 1,
	};
	let watched;
	const api = (path) => {
		if (path === "actions/workflows/daily-gate.yml") return definition;
		if (path === "actions/workflows/61/runs?branch=main&per_page=100")
			return { workflow_runs: [running, successful] };
		if (path === "actions/runs/42") return successful;
		if (path.startsWith("actions/runs/42/artifacts?"))
			return {
				artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
			};
		assert.fail(`unexpected API request: ${path}`);
	};
	const receipt = requireDaily(sha, repository, {
		api,
		reader: {
			read: () =>
				JSON.stringify({
					sourceSha: sha,
					validatorSha: head,
					result: "success",
					run: "42",
					attempt: "1",
				}),
		},
		watch: (id) => {
			watched = id;
		},
	});
	assert.equal(watched, undefined);
	assert.deepEqual(receipt, {
		run: 42,
		attempt: 1,
		artifact: 7,
		validatorSha: head,
	});
});

test("a dispatched Daily waits for trusted metadata before watching the fixed run", () => {
	const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
	const queued = {
		id: 42,
		workflow_id: definition.id,
		path: definition.path,
		event: "workflow_dispatch",
		repository: { full_name: repository },
		head_repository: { full_name: repository },
		head_branch: "main",
		display_title: `main | daily-gate | ${sha}`,
		status: "queued",
		conclusion: null,
		head_sha: head,
		run_attempt: 1,
	};
	const completed = { ...queued, status: "completed", conclusion: "success" };
	let reads = 0;
	let watched;
	let polls = 0;
	const api = (path) => {
		if (path === "actions/workflows/daily-gate.yml") return definition;
		if (path === "actions/workflows/61/runs?branch=main&per_page=100")
			return { workflow_runs: [] };
		if (path === "actions/workflows/61/dispatches")
			return { workflow_run_id: 42 };
		if (path === "actions/runs/42") {
			reads += 1;
			if (reads === 1) throw new Error("gh: Not Found (HTTP 404)");
			return reads === 2 ? queued : completed;
		}
		if (path.startsWith("actions/runs/42/artifacts?"))
			return {
				artifacts: [{ id: 7, name: `daily-gate-${sha}-1`, expired: false }],
			};
		assert.fail(`unexpected API request: ${path}`);
	};
	const receipt = requireDaily(sha, repository, {
		api,
		reader: {
			read: () =>
				JSON.stringify({
					sourceSha: sha,
					validatorSha: head,
					result: "success",
					run: "42",
					attempt: "1",
				}),
		},
		sleep: () => {
			polls += 1;
		},
		watch: (id) => {
			watched = id;
		},
	});
	assert.equal(polls, 1);
	assert.equal(watched, 42);
	assert.deepEqual(receipt, {
		run: 42,
		attempt: 1,
		artifact: 7,
		validatorSha: head,
	});
});

for (const [label, metadata] of [
	["substituted run ID", { id: 43 }],
	["wrong workflow", { workflow_id: 62 }],
]) {
	test(`a dispatched Daily rejects ${label} metadata`, () => {
		const definition = { id: 61, path: ".github/workflows/daily-gate.yml" };
		const selected = {
			id: 42,
			workflow_id: definition.id,
			path: definition.path,
			event: "workflow_dispatch",
			repository: { full_name: repository },
			head_repository: { full_name: repository },
			head_branch: "main",
			display_title: `main | daily-gate | ${sha}`,
			status: "queued",
			conclusion: null,
			head_sha: head,
			run_attempt: 1,
			...metadata,
		};
		const api = (path) => {
			if (path === "actions/workflows/daily-gate.yml") return definition;
			if (path === "actions/workflows/61/runs?branch=main&per_page=100")
				return { workflow_runs: [] };
			if (path === "actions/workflows/61/dispatches")
				return { workflow_run_id: 42 };
			if (path === "actions/runs/42") return selected;
			assert.fail(`unexpected API request: ${path}`);
		};
		assert.throws(
			() =>
				requireDaily(sha, repository, {
					api,
					sleep: () => assert.fail("untrusted metadata was retried"),
				}),
			/selected run metadata mismatch/,
		);
	});
}

test("the environment release uses digests bound to its exact source", () => {
	const image = {
		repository: "ghcr.io/agoraio-extensions/agent-infra/web",
		digest: `sha256:${"a".repeat(64)}`,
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
test("a deployment waiting for its workflow lock is queued before any job exists", () => {
	const deploy = {
		...run,
		path: ".github/workflows/deploy-production.yml",
		repository: { full_name: repository },
		head_branch: "main",
		display_title: "workflow_dispatch | deploy-production | deploy",
		status: "pending",
	};
	const result = readQueue(
		"9",
		(path) => {
			assert.equal(path, "actions/runs/9");
			return deploy;
		},
		{ read: () => undefined },
	);
	assert.equal(result.status, "queued");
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
