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
	head_branch: "main",
	display_title: title,
	status,
	conclusion,
	created_at,
});

function workflowRuns(path, options, runs) {
	const query = new URLSearchParams(path.split("?")[1]);
	const branch = query.get("branch");
	const matching = branch
		? runs.filter((run) => run.head_branch === branch)
		: runs;
	const available = branch ? matching.slice(0, 1_000) : matching;
	const perPage = Number(query.get("per_page"));
	const page = (offset) => ({
		total_count: matching.length,
		workflow_runs: available.slice(offset, offset + perPage),
	});
	if (!options.includes("--paginate") || !options.includes("--slurp"))
		return page(0);
	return Array.from(
		{ length: Math.max(1, Math.ceil(available.length / perPage)) },
		(_, index) => page(index * perPage),
	);
}

function fakeApi({
	production = [],
	preview = [],
	publish = [],
	mirrors = [],
	pulls = [],
	jobs = [],
} = {}) {
	return (path, options = []) => {
		if (path.startsWith("actions/workflows/deploy-production.yml/runs"))
			return workflowRuns(path, options, production);
		if (path.startsWith("actions/workflows/deploy-preview.yml/runs"))
			return workflowRuns(path, options, preview);
		if (path.startsWith("actions/workflows/publish-images.yml/runs"))
			return { workflow_runs: publish };
		if (path.startsWith("actions/workflows/mirror-images.yml/runs"))
			return { workflow_runs: mirrors };
		if (path.startsWith("pulls?")) return pulls;
		if (/^actions\/runs\/\d+\/attempts\/1\/jobs/.test(path)) return [{ jobs }];
		throw new Error(`unexpected ${path}`);
	};
}
// No Release Receipt can be read; the tests never reach GitHub.
const noReceipts = { read: () => undefined };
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
		receipts: noReceipts,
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
	const result = targetStatus("production", {
		api,
		logs: () => "",
		receipts: noReceipts,
		now,
	});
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
	const result = targetStatus("production", {
		api,
		logs: () => "",
		receipts: noReceipts,
		now,
	});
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

test("an accept is not a write: a failed deploy before it still fails the chain", () => {
	const api = fakeApi({
		production: [
			run(12, "deploy-production | v0.4.2 | accept", "completed", "success"),
			run(11, "deploy-production | v0.4.2 | deploy", "completed", "failure"),
			run(10, "deploy-production | v0.4.1 | deploy", "completed", "success"),
		],
		jobs: [
			{
				id: 3,
				name: "Apply",
				conclusion: "failure",
				steps: [{ name: "Apply", conclusion: "failure" }],
			},
		],
		publish: [],
	});
	const result = targetStatus("production", {
		api,
		logs: () => "DEPLOY_STEP_FAILED",
		receipts: noReceipts,
		now,
	});
	assert.deepEqual(result.lastWrite, { run: 11, conclusion: "failure" });
	assert.equal(result.status, "chain-failed");
	assert.ok(kinds(result).includes("chain-failed:releaser"));
});

test("the last successful deploy reports the version and source its receipt recorded", () => {
	const sourceSha = "a".repeat(40);
	const reads = [];
	const receipts = (text) => ({
		read: (id, name, member) => {
			reads.push([id, name, member]);
			return text;
		},
	});
	const production = fakeApi({
		production: [
			run(21, "deploy-production | v0.4.2 | accept", "completed", "success"),
			run(20, "deploy-production | v0.4.2 | deploy", "completed", "success"),
		],
	});
	const read = (text) =>
		targetStatus("production", {
			api: production,
			receipts: receipts(text),
			now,
		}).deployed;
	assert.deepEqual(
		read(JSON.stringify({ version: "v0.4.2", sourceSha, passed: true })),
		{
			run: 20,
			version: "v0.4.2",
			sourceSha,
			receipt: "deploy-apply-receipt-1",
		},
	);
	assert.deepEqual(reads.at(-1), [
		20,
		"deploy-apply-receipt-1",
		"deploy-receipt.json",
	]);
	assert.deepEqual(read(undefined), {
		run: 20,
		unknown: "运行 20 没有 deploy-apply-receipt-1",
	});
	assert.match(
		read(JSON.stringify({ version: "v0.4.2", passed: false, sourceSha }))
			.unknown,
		/没有已通过的源提交/,
	);
	// A preview slot's receipt is the readback its writer prints at the end of
	// the write job log.
	const write = (logs) =>
		targetStatus("p1", {
			api: fakeApi({
				preview: [
					run(30, "deploy-preview | p1 | deploy", "completed", "success"),
				],
				jobs: [
					{ id: 4, name: "prepare", conclusion: "success" },
					{ id: 3, name: "write / publish_inputs", conclusion: "success" },
					{ id: 5, name: "write / apply", conclusion: "success" },
				],
			}),
			logs: (id) => (id === 5 ? logs : ""),
			receipts: noReceipts,
			now,
		}).deployed;
	assert.deepEqual(
		write(
			`2026-12-02T05:00:00Z bootstrap\n2026-12-02T05:10:00Z {"slot":"p1","command":"deploy","passed":true,"revision":7,"sourceSha":"${sourceSha}","logParts":1}`,
		),
		{ run: 30, version: null, sourceSha, revision: 7, receipt: "job 5 回读" },
	);
	// A run that only prepared a replacement wrote no business resources.
	assert.deepEqual(
		write(
			`2026-12-02T05:10:00Z {"slot":"p1","command":"deploy","state":"replacement-prepared","namespace":"agent-infra-p1","namespaceUid":"u","sourceSha":"${sourceSha}","passed":true}`,
		),
		{
			run: 30,
			unknown: "运行 30 的写入 job 没有已通过的回读",
		},
	);
	assert.deepEqual(
		targetStatus("p1", { api: fakeApi(), receipts: noReceipts, now }).deployed,
		{ unknown: "没有成功的 deploy 运行" },
	);
});

function readOnlyHistory(title) {
	return Array.from({ length: 100 }, (_, index) =>
		run(200 - index, title, "completed", "success"),
	);
}

test("production finds failed writes and the successful deploy receipt after read-only pages", () => {
	const failed = {
		...run(11, "deploy-production | v0.4.2 | deploy", "completed", "failure"),
		run_attempt: 2,
	};
	const deployed = {
		...run(10, "deploy-production | v0.4.1 | deploy", "completed", "success"),
		run_attempt: 3,
	};
	const api = fakeApi({
		production: [
			...readOnlyHistory("deploy-production | status"),
			failed,
			deployed,
		],
	});
	const sourceSha = "a".repeat(40);
	const result = targetStatus("production", {
		api: (path, options) => {
			if (path.startsWith("actions/runs/11/attempts/2/jobs?"))
				return [{ jobs: [{ id: 15, name: "Apply", conclusion: "failure" }] }];
			return api(path, options);
		},
		logs: () => "DEPLOY_STEP_FAILED",
		receipts: {
			read: (id, name, member) => {
				assert.deepEqual(
					[id, name, member],
					[10, "deploy-apply-receipt-3", "deploy-receipt.json"],
				);
				return JSON.stringify({ passed: true, version: "v0.4.1", sourceSha });
			},
		},
		now,
	});
	assert.equal(result.status, "chain-failed");
	assert.deepEqual(result.lastWrite, { run: 11, conclusion: "failure" });
	assert.deepEqual(result.failure.codes, ["DEPLOY_STEP_FAILED"]);
	assert.deepEqual(result.deployed, {
		run: 10,
		version: "v0.4.1",
		sourceSha,
		receipt: "deploy-apply-receipt-3",
	});
});

test("preview finds later queued and running writes for the requested slot", () => {
	const api = fakeApi({
		preview: [
			...readOnlyHistory("deploy-preview | p1 | status"),
			run(11, "deploy-preview | p2 | deploy", "in_progress", null),
			run(10, "deploy-preview | p1 | deploy", "queued", null),
		],
	});
	const read = (slot) => targetStatus(slot, { api, receipts: noReceipts, now });
	const p1 = read("p1");
	assert.equal(p1.status, "queued");
	assert.deepEqual(
		p1.active.map(({ run, state }) => [run, state]),
		[[10, "queued"]],
	);
	const p2 = read("p2");
	assert.equal(p2.status, "running");
	assert.deepEqual(
		p2.active.map(({ run, state }) => [run, state]),
		[[11, "running"]],
	);
});

test("a failed or incomplete later page prevents an idle status", () => {
	const api = fakeApi({
		production: [
			...readOnlyHistory("deploy-production | status"),
			run(10, "deploy-production | v0.4.1 | deploy", "queued", null),
		],
	});
	const read = (afterFirstPage) =>
		targetStatus("production", {
			api: (path, options) => {
				const pages = api(path, options);
				if (
					path.startsWith("actions/workflows/deploy-production.yml/runs") &&
					Array.isArray(pages) &&
					pages.length > 1
				)
					return afterFirstPage(pages[0]);
				return pages;
			},
			receipts: noReceipts,
			now,
		});
	const pageError = new Error("GitHub workflow runs page 2 failed");
	assert.throws(
		() =>
			read(() => {
				throw pageError;
			}),
		pageError,
	);
	assert.throws(
		() => read((firstPage) => [firstPage]),
		/Deployment workflow run listing is incomplete/,
	);
});

test("production reads beyond 1,000 runs and excludes writes from other branches", () => {
	const sourceSha = "b".repeat(40);
	const api = fakeApi({
		production: [
			{
				...run(4_002, "deploy-production | deploy", "in_progress", null),
				head_branch: "release/test",
			},
			{
				...run(4_001, "deploy-production | deploy", "completed", "success"),
				head_branch: "release/test",
			},
			...Array.from({ length: 1_000 }, (_, index) =>
				run(
					3_000 - index,
					"deploy-production | status",
					"completed",
					"success",
				),
			),
			run(11, "deploy-production | deploy", "queued", null),
			run(10, "deploy-production | deploy", "completed", "success"),
		],
	});
	const result = targetStatus("production", {
		api,
		receipts: {
			read: (id) => {
				assert.equal(id, 10);
				return JSON.stringify({ passed: true, version: "v0.4.1", sourceSha });
			},
		},
		now,
	});
	assert.equal(result.status, "queued");
	assert.deepEqual(
		result.active.map((item) => item.run),
		[11],
	);
	assert.deepEqual(result.lastWrite, { run: 10, conclusion: "success" });
	assert.equal(result.deployed.sourceSha, sourceSha);
});
