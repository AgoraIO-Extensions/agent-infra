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
const prod = (id, command, status, conclusion) =>
	run(
		id,
		`workflow_dispatch | deploy-production | ${command}`,
		status,
		conclusion,
	);
const completedAttempt = (id, command, created, started, finished) => ({
	...prod(id, command, "completed", "success"),
	run_attempt: created === started ? 1 : 2,
	created_at: `2026-12-02T${created}Z`,
	run_started_at: `2026-12-02T${started}Z`,
	updated_at: `2026-12-02T${finished}Z`,
});

function fakeApi({
	production = [],
	preview = [],
	publish = [],
	mirrors = [],
	pulls = [],
	jobs = [],
	mirrorJobs = {},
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
		const mirror = /^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
		const key = mirror && `${mirror[1]}/${mirror[2]}`;
		if (Object.hasOwn(mirrorJobs, key)) return { jobs: mirrorJobs[key] };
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
		publish: [{ id: 100, run_attempt: 1, head_branch: "v0.1.13" }],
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

test("retirement apply occupies the production queue", () => {
	for (const [githubStatus, expected] of [
		["queued", "queued"],
		["in_progress", "running"],
	]) {
		const api = fakeApi({
			production: [
				prod(13, "retirement-plan", "in_progress", null),
				prod(12, "retirement-apply", githubStatus, null),
			],
		});
		const result = targetStatus("production", {
			api,
			receipts: noReceipts,
			now,
		});
		assert.equal(result.status, expected);
		assert.deepEqual(
			result.active.map(({ run, command, state }) => ({ run, command, state })),
			[{ run: 12, command: "retirement-apply", state: expected }],
		);
	}
});

test("a successful production rollback requires a status readback", () => {
	const api = fakeApi({
		production: [
			prod(25, "retirement-apply", "completed", "success"),
			prod(24, "accept", "completed", "success"),
			completedAttempt(23, "rollback", "04:00:00", "04:00:00", "04:10:00"),
			completedAttempt(22, "deploy", "03:00:00", "03:00:00", "03:10:00"),
		],
		pulls: [{ number: 11, merged_at: "2026-12-02T05:20:00Z" }],
	});
	const result = targetStatus("production", {
		api,
		receipts: {
			read: () =>
				JSON.stringify({
					version: "v0.4.2",
					sourceSha: "a".repeat(40),
					passed: true,
				}),
		},
		now,
	});
	assert.equal(result.deployed.run, 23);
	assert.match(result.deployed.unknown, /status/);
	assert.equal(result.deployed.version, undefined);
	assert.equal(result.deployed.sourceSha, undefined);
	assert.deepEqual(result.undeployed, []);
});

test("production compares the executed attempts independently of run creation order", () => {
	const deploy = completedAttempt(
		32,
		"deploy",
		"04:00:00",
		"04:00:00",
		"04:10:00",
	);
	const rollback = completedAttempt(
		31,
		"rollback",
		"03:00:00",
		"05:00:00",
		"05:10:00",
	);
	const sourceSha = "a".repeat(40);
	const read = (production) =>
		targetStatus("production", {
			api: fakeApi({ production }),
			receipts: {
				read: () =>
					JSON.stringify({ version: "v0.4.2", sourceSha, passed: true }),
			},
			now,
		});

	const latestRollback = read([deploy, rollback]);
	assert.equal(latestRollback.deployed.run, 31);
	assert.match(latestRollback.deployed.unknown, /status/);
	assert.equal(latestRollback.deployed.sourceSha, undefined);
	assert.ok(kinds(latestRollback).includes("status-readback:releaser"));

	const latestDeploy = {
		...deploy,
		run_started_at: "2026-12-02T05:30:00Z",
		updated_at: "2026-12-02T05:40:00Z",
	};
	assert.equal(read([latestDeploy, rollback]).deployed.sourceSha, sourceSha);

	for (const uncertain of [
		{ ...rollback, run_started_at: undefined },
		{ ...rollback, run_started_at: deploy.run_started_at },
		{ ...rollback, run_started_at: "2026-12-02T04:05:00Z" },
	]) {
		const result = read([deploy, uncertain]);
		assert.match(result.deployed.unknown, /status/);
		assert.equal(result.deployed.sourceSha, undefined);
		assert.deepEqual(result.undeployed, []);
		assert.ok(kinds(result).includes("status-readback:releaser"));
	}
});

test("an unsuccessful rollback rerun can hide an earlier successful rollback", () => {
	const deploy = completedAttempt(
		42,
		"deploy",
		"04:00:00",
		"04:00:00",
		"04:10:00",
	);
	// The list only exposes attempt 2's failure. Attempt 1 might have rolled back the deploy.
	const rollback = {
		...completedAttempt(41, "rollback", "03:00:00", "05:00:00", "05:10:00"),
		conclusion: "failure",
	};
	const sourceSha = "a".repeat(40);
	const read = (production) =>
		targetStatus("production", {
			api: fakeApi({ production }),
			receipts: {
				read: () =>
					JSON.stringify({ version: "v0.4.2", sourceSha, passed: true }),
			},
			now,
		});
	for (const retry of [
		rollback,
		{ ...rollback, status: "in_progress", conclusion: null },
		{ ...rollback, updated_at: undefined },
	]) {
		const result = read([deploy, retry]);
		assert.equal(result.deployed.run, rollback.id);
		assert.match(result.deployed.unknown, /status/);
		assert.equal(result.deployed.sourceSha, undefined);
		assert.deepEqual(result.undeployed, []);
		assert.ok(kinds(result).includes("status-readback:releaser"));
	}

	const laterDeploy = completedAttempt(
		43,
		"deploy",
		"05:30:00",
		"05:30:00",
		"05:40:00",
	);
	assert.equal(
		read([laterDeploy, deploy, rollback]).deployed.sourceSha,
		sourceSha,
	);
});

test("only a mirror bound to the selected publication attempt verifies a rerun", () => {
	const automaticTitle = "workflow_run | mirror-images | main | 100";
	const manualTitle = "workflow_dispatch | mirror-images | main | 100 |";
	const oldMirrors = [
		run(200, automaticTitle, "completed", "success"),
		run(201, `${manualTitle} 1`, "completed", "success"),
		run(202, automaticTitle, "completed", "success"),
	];
	const readImages = (...mirrors) =>
		targetStatus("production", {
			api: fakeApi({
				publish: [{ id: 100, run_attempt: 2, head_branch: "v0.1.13" }],
				mirrors: [...mirrors, ...oldMirrors],
				mirrorJobs: {
					"200/1": [{ name: "mirror" }],
					"202/1": [{ name: "mirror publication 100 attempt 1" }],
					"203/1": [{ name: "mirror publication 100 attempt 2" }],
					"204/3": [{ name: "mirror publication 100 attempt 2" }],
				},
			}),
			receipts: noReceipts,
			now,
		}).images;
	assert.equal(readImages().mirror, "missing");
	assert.equal(readImages().mirrorRun, null);
	assert.equal(
		readImages(run(203, automaticTitle, "queued", null)).mirror,
		"running",
	);
	const automatic = readImages({
		...run(204, automaticTitle, "completed", "success"),
		run_attempt: 3,
	});
	assert.equal(automatic.mirror, "succeeded");
	assert.equal(automatic.mirrorRun, 204);
	const manual = readImages(
		run(205, `${manualTitle} 2`, "completed", "success"),
	);
	assert.equal(manual.mirror, "succeeded");
	assert.equal(manual.mirrorRun, 205);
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
		publish: [{ id: 100, run_attempt: 1, head_branch: "v0.1.14" }],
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
