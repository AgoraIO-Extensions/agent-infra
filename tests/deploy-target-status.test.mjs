import assert from "node:assert/strict";
import test from "node:test";
import { errorCodes, targetStatus } from "../deploy/release/queue-status.mjs";

const now = new Date("2026-12-02T06:00:00Z");
const run = (
	id,
	title,
	status,
	conclusion,
	created_at = "2026-12-02T05:00:00Z",
) => ({
	id,
	run_attempt: 1,
	display_title: title,
	status,
	conclusion,
	created_at,
});

function fakeApi({
	production = [],
	preview = [],
	publish = [],
	mirrors = [],
	pulls = [],
	jobs = [],
} = {}) {
	return (path) => {
		if (path.startsWith("actions/workflows/deploy-production.yml/runs"))
			return { workflow_runs: production };
		if (path.startsWith("actions/workflows/deploy-preview.yml/runs"))
			return { workflow_runs: preview };
		if (path.startsWith("actions/workflows/publish-images.yml/runs"))
			return { workflow_runs: publish };
		if (path.startsWith("actions/workflows/mirror-images.yml/runs"))
			return { workflow_runs: mirrors };
		if (path.startsWith("pulls?")) return pulls;
		if (/^actions\/runs\/\d+\/attempts\/1\/jobs/.test(path)) return [{ jobs }];
		throw new Error(`unexpected ${path}`);
	};
}
const kinds = (result) =>
	result.findings.map((item) => `${item.kind}:${item.owner}`);

test("error codes skip echoed scripts and env listings", () => {
	const log = [
		'2026-12-02T05:00:00.1Z \u001b[36;1mthrow new Error("EXECUTOR_SOURCE_COMMIT_MISMATCH")\u001b[0m',
		"2026-12-02T05:00:00.2Z   PREVIEW_RELEASE: ***",
		"2026-12-02T05:00:00.3Z PREVIEW_PREFLIGHT_PREPARATION_FAILED",
		"2026-12-02T05:00:00.4Z ##[error]DEPLOY_HELM_MAIN_MOVED: main moved",
	].join("\n");
	assert.deepEqual(errorCodes(log), [
		"PREVIEW_PREFLIGHT_PREPARATION_FAILED",
		"DEPLOY_HELM_MAIN_MOVED",
	]);
});

test("a failed write names its job, step and error code for the releaser", () => {
	const api = fakeApi({
		preview: [
			run(9, "deploy-preview | p1 | deploy", "completed", "failure"),
			run(8, "deploy-preview | p1 | status", "completed", "success"),
			run(7, "deploy-preview | p2 | deploy", "in_progress", null),
		],
		jobs: [
			{ id: 1, name: "prepare", conclusion: "success", steps: [] },
			{
				id: 2,
				name: "write / apply",
				conclusion: "failure",
				html_url: "u",
				steps: [{ name: "Apply p1 command", conclusion: "failure" }],
			},
		],
	});
	const result = targetStatus("p1", {
		api,
		logs: () => "2026-12-02T05:00:00Z PREVIEW_CHILD_TIMEOUT",
		now,
	});
	assert.equal(result.status, "chain-failed");
	assert.deepEqual(kinds(result), ["chain-failed:releaser"]);
	assert.match(
		result.findings[0].detail,
		/write \/ apply \/ Apply p1 command」，错误码 PREVIEW_CHILD_TIMEOUT/,
	);
});

test("queued and running writes are reported as waits, not failures", () => {
	const api = fakeApi({
		production: [
			run(
				5,
				"workflow_dispatch | deploy-production | deploy",
				"queued",
				null,
				"2026-12-02T05:30:00Z",
			),
			run(
				4,
				"workflow_dispatch | deploy-production | deploy",
				"in_progress",
				null,
				"2026-12-02T05:10:00Z",
			),
			run(
				3,
				"workflow_dispatch | deploy-production | diff",
				"completed",
				"failure",
			),
		],
		publish: [{ id: 100, head_branch: "v0.1.13" }],
		mirrors: [
			run(
				200,
				"workflow_run | mirror-images | main | 100",
				"completed",
				"success",
			),
		],
	});
	const result = targetStatus("production", { api, logs: () => "", now });
	assert.equal(result.status, "running");
	assert.deepEqual(kinds(result), ["queued:github", "running:github"]);
	assert.match(result.findings[0].detail, /已排队 30 分钟/);
});

test("missing mirrors and undeployed merges go to the releaser", () => {
	const api = fakeApi({
		production: [
			run(
				3,
				"workflow_dispatch | deploy-production | deploy",
				"completed",
				"cancelled",
				"2026-12-02T05:00:00Z",
			),
			run(
				2,
				"workflow_dispatch | deploy-production | deploy",
				"completed",
				"success",
				"2026-12-02T01:00:00Z",
			),
		],
		publish: [{ id: 100, head_branch: "v0.1.14" }],
		mirrors: [
			run(
				201,
				"workflow_dispatch | mirror-images | main | 99 | 1",
				"completed",
				"success",
			),
		],
		pulls: [
			{ number: 11, merged_at: "2026-12-02T02:00:00Z" },
			{ number: 10, merged_at: "2026-12-02T00:30:00Z" },
			{ number: 12, merged_at: null },
		],
	});
	const result = targetStatus("production", { api, logs: () => "", now });
	assert.equal(result.status, "idle");
	assert.deepEqual(kinds(result), [
		"cancelled:releaser",
		"mirror:releaser",
		"undeployed:releaser",
	]);
	assert.deepEqual(result.undeployed, [11]);
	assert.equal(result.images.mirror, "missing");
	assert.throws(() => targetStatus("staging", { api }), /production or p1-p5/);
});
