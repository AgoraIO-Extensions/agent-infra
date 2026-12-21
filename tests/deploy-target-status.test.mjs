import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	errorCodes,
	readQueue,
	targetStatus,
} from "../deploy/release/queue-status.mjs";
import { evaluate } from "../scripts/dev-agents/patrol.mjs";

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
const prod = (id, command, status, conclusion) =>
	run(
		id,
		`workflow_dispatch | deploy-production | ${command}`,
		status,
		conclusion,
	);
const volume = (id, command, status, conclusion) =>
	run(
		id,
		`workflow_dispatch | maintain-agent-volumes | ${command}`,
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
	if (!options.includes("--paginate")) return page(0);
	return Array.from(
		{ length: Math.max(1, Math.ceil(available.length / perPage)) },
		(_, index) => page(index * perPage),
	);
}

function fakeApi({
	production = [],
	volumes = [],
	preview = [],
	publish = [],
	mirrors = [],
	pulls = [],
	jobs = [],
	mirrorJobs = {},
} = {}) {
	return (path, options = []) => {
		if (path.startsWith("actions/workflows/deploy-production.yml/runs"))
			return workflowRuns(path, options, production);
		if (path.startsWith("actions/workflows/maintain-agent-volumes.yml/runs"))
			return workflowRuns(path, options, volumes);
		if (path.startsWith("actions/workflows/deploy-preview.yml/runs"))
			return workflowRuns(path, options, preview);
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

test("production sees an active volume Apply without changing deployment history", () => {
	const sourceSha = "a".repeat(40);
	// #5508: Agent volume Apply runs in its maintenance workflow and shares the production write queue.
	for (const [githubStatus, expected] of [
		["queued", "queued"],
		["in_progress", "running"],
	]) {
		const reads = [];
		const result = targetStatus("production", {
			api: fakeApi({
				volumes: [
					volume(15, "agent-volume-status", "in_progress", null),
					volume(14, "agent-volume-apply", githubStatus, null),
					volume(13, "agent-volume-apply", "completed", "failure"),
					{
						...volume(12, "agent-volume-apply", "queued", null),
						head_branch: "fix/other",
					},
				],
				production: [
					// History from before #5508, when the deploy workflow ran it.
					prod(11, "agent-volume-apply", "completed", "failure"),
					prod(10, "deploy", "completed", "success"),
				],
			}),
			receipts: {
				read: (id) => {
					reads.push(id);
					return JSON.stringify({
						passed: true,
						sourceSha,
						version: "v0.1.23",
					});
				},
			},
			now,
		});
		assert.equal(result.status, expected);
		assert.deepEqual(
			result.active.map(({ run, command, state }) => ({ run, command, state })),
			[{ run: 14, command: "agent-volume-apply", state: expected }],
		);
		assert.deepEqual(result.lastWrite, { run: 10, conclusion: "success" });
		assert.equal(result.deployed.sourceSha, sourceSha);
		assert.deepEqual(reads, [10]);
	}
});

test("p3 source checks share the live queue without settling a failed prepare", () => {
	const failure = run(
		16,
		"deploy-preview | p3 | prepare-namespace",
		"completed",
		"failure",
	);
	const check = (id, status, conclusion) =>
		run(id, "deploy-preview | p3 | check-input-source", status, conclusion);
	const runStatus = (preview) =>
		targetStatus("p3", {
			api: fakeApi({ preview }),
			receipts: noReceipts,
			now,
		});
	const completed = [
		check(18, "completed", "success"),
		check(17, "completed", "failure"),
		failure,
	];
	const status = runStatus(completed);
	assert.equal(status.status, "chain-failed");
	assert.deepEqual(status.lastWrite, { run: 16, conclusion: "failure" });
	assert.equal(status.failure.run, 16);
	const pending = runStatus([check(19, "queued", null), ...completed]);
	assert.equal(pending.status, "queued");
	assert.deepEqual(
		pending.active.map(({ run, command }) => [run, command]),
		[[19, "check-input-source"]],
	);
	assert.deepEqual(pending.lastWrite, status.lastWrite);
	assert.equal(pending.failure.run, 16);
});

test("#5508 a run-number read places the maintenance Agent volume Apply in the production queue", () => {
	const base = {
		id: 21,
		run_attempt: 1,
		path: ".github/workflows/maintain-agent-volumes.yml@refs/heads/main",
		repository: { full_name: "AgoraIO-Extensions/agent-infra" },
		head_branch: "main",
		display_title:
			"workflow_dispatch | maintain-agent-volumes | agent-volume-apply",
		conclusion: null,
	};
	const read = (fields, jobs) =>
		readQueue(
			"21",
			(path) => {
				if (path === "actions/runs/21") return { ...base, ...fields };
				if (jobs && path.startsWith("actions/runs/21/attempts/1/jobs?"))
					return [{ jobs }];
				throw new Error(`unexpected ${path}`);
			},
			noReceipts,
		);
	assert.deepEqual(read({ status: "pending" }), {
		run: 21,
		attempt: 1,
		target: "production",
		command: "agent-volume-apply",
		status: "queued",
	});
	for (const [jobs, expected] of [
		[[{ name: "Plan", status: "in_progress" }], "preparing"],
		[
			[
				{ name: "Plan", status: "completed" },
				{ name: "Approve", status: "waiting" },
			],
			"awaiting_approval",
		],
		[[{ name: "Apply", status: "queued" }], "queued"],
		[[{ name: "Apply", status: "in_progress" }], "running"],
	])
		assert.equal(read({ status: "in_progress" }, jobs).status, expected);
	// Plan and Status are reads outside the queue.
	assert.equal(
		read({
			status: "in_progress",
			display_title:
				"workflow_dispatch | maintain-agent-volumes | agent-volume-plan",
		}).status,
		"running",
	);
	assert.throws(
		() => read({ status: "queued", head_branch: "fix/other" }),
		/Expected a main deployment workflow/,
	);
});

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
	// The registration it asks for names the Issue the releaser was sent for.
	assert.match(
		result.findings[0].next,
		/`state\.mjs blocker open deploy-p1 --agent releaser --issue <派单 Issue>`/,
	);
	assert.doesNotMatch(
		result.findings[0].next,
		/Daily|deploy-p1 --agent releaser`/,
	);
	assert.match(
		result.findings[0].detail,
		/write \/ apply \/ Apply p1 command」，错误码 PREVIEW_CHILD_TIMEOUT。$/,
	);
	assert.equal(result.failure.stepCodes, null);
});

test("production chain failure gives separate registration commands for Issue and Daily dispatches", () => {
	const result = targetStatus("production", {
		api: fakeApi({ production: [prod(9, "deploy", "completed", "failure")] }),
		receipts: noReceipts,
		now,
	});

	assert.equal(result.status, "chain-failed");
	assert.deepEqual(kinds(result), ["chain-failed:releaser"]);
	const { next } = result.findings[0];
	assert.match(
		next,
		/带 Issue 的派单.*`state\.mjs blocker open deploy-production --agent releaser --issue <派单 Issue>`/,
	);
	assert.match(
		next,
		/无 Issue 的 Daily 派单.*`state\.mjs blocker open deploy-production --agent releaser`/,
	);
	assert.match(
		next,
		/生产发版仍须有 Daily 生产发版派单或写明原因的紧急修复派单/,
	);
});

test("#5178 queue-status and the patrol list the error codes a failed step logged", () => {
	const production = (log) =>
		targetStatus("production", {
			api: fakeApi({
				production: [
					run(
						11,
						"deploy-production | v0.4.2 | deploy",
						"completed",
						"failure",
					),
				],
				jobs: [
					{
						id: 3,
						name: "Apply",
						conclusion: "failure",
						steps: [{ name: "Apply", conclusion: "failure" }],
					},
				],
			}),
			logs: () => log,
			receipts: noReceipts,
			now,
		});
	const failed =
		"2026-12-08T05:00:03.3Z DEPLOY_STEP_FAILED: gate failed; see the command output Secret";
	const listed = production(
		[
			"2026-12-08T05:00:03.2Z gate: exit 1 after 3s; error codes: CACHE_GROUP_LIMIT_EXCEEDED, P1_RETAINED_BINDING_UNEXPECTED",
			failed,
		].join("\n"),
	);
	assert.deepEqual(listed.failure.codes, ["DEPLOY_STEP_FAILED"]);
	assert.deepEqual(listed.failure.stepCodes, [
		"CACHE_GROUP_LIMIT_EXCEEDED",
		"P1_RETAINED_BINDING_UNEXPECTED",
	]);
	assert.match(
		listed.findings[0].detail,
		/错误码 DEPLOY_STEP_FAILED，步骤错误码 CACHE_GROUP_LIMIT_EXCEEDED、P1_RETAINED_BINDING_UNEXPECTED。/,
	);
	// The patrol copies this detail into its deploy finding.
	const patrol = evaluate(
		{
			github: {},
			disk: { freeBytes: 100 * 1024 ** 3 },
			pulls: [],
			blockers: [],
			deployTargets: ["production"],
			deployStatus: (target) => {
				assert.equal(target, "production");
				return listed;
			},
		},
		now,
	);
	assert.deepEqual(patrol.errors, []);
	const finding = patrol.findings.find(
		(item) => item.key === "deploy-production",
	);
	assert.equal(finding.state, "chain-failed:11");
	assert.match(
		finding.text,
		/错误码 DEPLOY_STEP_FAILED，步骤错误码 CACHE_GROUP_LIMIT_EXCEEDED、P1_RETAINED_BINDING_UNEXPECTED/,
	);
	const none = production(
		`2026-12-08T05:00:03.2Z gate: exit 1 after 3s; error codes: none\n${failed}`,
	);
	assert.deepEqual(none.failure.stepCodes, []);
	assert.match(
		none.findings[0].detail,
		/错误码 DEPLOY_STEP_FAILED，步骤错误码 none。/,
	);
	const preview = targetStatus("p1", {
		api: fakeApi({
			preview: [run(9, "deploy-preview | p1 | deploy", "completed", "failure")],
			jobs: [
				{
					id: 2,
					name: "write / apply",
					conclusion: "failure",
					steps: [{ name: "Apply p1 command", conclusion: "failure" }],
				},
			],
		}),
		logs: () =>
			[
				'2026-12-08T05:00:03.1Z {"slot":"p1","command":"deploy","passed":false,"errorCodes":["TEMPLATE_PREFLIGHT_MODEL_TIMEOUT"]}',
				"2026-12-08T05:00:03.2Z error codes: TEMPLATE_PREFLIGHT_MODEL_TIMEOUT",
				"2026-12-08T05:00:03.3Z PREVIEW_PREFLIGHT_MEASUREMENT_FAILED",
			].join("\n"),
		receipts: noReceipts,
		now,
	});
	assert.match(
		preview.findings[0].detail,
		/Apply p1 command」，错误码 PREVIEW_PREFLIGHT_MEASUREMENT_FAILED，步骤错误码 TEMPLATE_PREFLIGHT_MODEL_TIMEOUT。$/,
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
	assert.match(result.findings[0].next, /不要再触发或取消/);
	assert.match(result.findings[0].next, /可能替换尚未开始的同组请求/);
	assert.doesNotMatch(result.findings[0].next, /queue: max/);
	assert.match(result.findings[1].next, /不要触发、取消或重跑/);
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
			api(path, options) {
				if (path === "actions/runs/41/attempts/2/jobs?per_page=100")
					return [
						{ jobs: [{ id: 412, name: "Apply", conclusion: "failure" }] },
					];
				return fakeApi({ production })(path, options);
			},
			logs: () => "DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN",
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
	const retried = read([deploy, rollback]);
	assert.equal(retried.status, "chain-failed");
	assert.equal(retried.failure.attempt, 2);
	assert.equal(retried.settledWrite, null);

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

test("a first rollback that fails after Helm writes needs readback until a later deploy", () => {
	const oldDeploy = completedAttempt(
		70,
		"deploy",
		"04:00:00",
		"04:00:00",
		"04:10:00",
	);
	const rollback = {
		...completedAttempt(71, "rollback", "05:00:00", "05:00:00", "05:10:00"),
		conclusion: "failure",
	};
	const nextDeploy = completedAttempt(
		72,
		"deploy",
		"05:30:00",
		"05:30:00",
		"05:40:00",
	);
	const readRuns = [];
	const read = (production) =>
		targetStatus("production", {
			api: fakeApi({
				production,
				jobs: [{ id: 712, name: "Apply", conclusion: "failure" }],
			}),
			logs: () => "DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN",
			receipts: {
				read: (id) => {
					readRuns.push(id);
					const version = id === 70 ? "v0.4.2" : "v0.4.3";
					return JSON.stringify({
						version,
						sourceSha: "a".repeat(40),
						passed: true,
					});
				},
			},
			now,
		});
	const result = read([rollback, oldDeploy]);
	assert.deepEqual(result.lastWrite, { run: 71, conclusion: "failure" });
	assert.deepEqual(result.failure.codes, [
		"DEPLOY_SESSION_RECOVERY_READBACK_UNPROVEN",
	]);
	assert.equal(result.deployed.run, 71);
	assert.match(result.deployed.unknown, /status/);
	assert.equal(result.deployed.sourceSha, undefined);
	assert.deepEqual(readRuns, []);
	assert.ok(kinds(result).includes("status-readback:releaser"));
	const running = read([
		{ ...rollback, status: "in_progress", conclusion: null },
		oldDeploy,
	]);
	assert.equal(running.deployed.run, 71);
	assert.match(running.deployed.unknown, /status/);
	assert.deepEqual(readRuns, []);

	const queued = read([
		{ ...rollback, status: "queued", conclusion: null },
		oldDeploy,
	]);
	assert.equal(queued.deployed.version, "v0.4.2");

	const recovered = read([nextDeploy, rollback, oldDeploy]);
	assert.equal(recovered.deployed.version, "v0.4.3");
	assert.deepEqual(readRuns, [70, 72]);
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

test("cancelled rollback, retirement and preview destroy keep the original request", () => {
	for (const [target, command, api] of [
		[
			"production",
			"rollback",
			fakeApi({ production: [prod(81, "rollback", "completed", "cancelled")] }),
		],
		[
			"production",
			"retirement-apply",
			fakeApi({
				production: [prod(81, "retirement-apply", "completed", "cancelled")],
			}),
		],
		[
			"p1",
			"destroy",
			fakeApi({
				preview: [
					run(81, "deploy-preview | p1 | destroy", "completed", "cancelled"),
				],
			}),
		],
	]) {
		const result = targetStatus(target, { api, receipts: noReceipts, now });
		assert.equal(result.status, "idle", command);
		assert.deepEqual(result.lastWrite, { run: 81, conclusion: "cancelled" });
		assert.deepEqual(
			kinds(result),
			command === "rollback"
				? ["cancelled:releaser", "status-readback:releaser"]
				: ["cancelled:releaser"],
		);
		const { detail, next } = result.findings[0];
		assert.match(detail, /写入 81 被取消/);
		assert.match(next, /先核对原命令、取消原因和当前队列/);
		assert.match(next, /按原请求及授权范围处理/);
		assert.doesNotMatch(next, /重新提交一次部署|再次部署/);
	}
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
	const next = result.findings.find((item) => item.kind === "undeployed").next;
	assert.match(next, /等 Daily 验收会话发版/);
	assert.match(next, /紧急修复.*写明原因后派发布 Agent/);
	assert.equal(result.images.mirror, "missing");
	const mirror = result.findings.find((item) => item.kind === "mirror");
	assert.match(
		mirror.detail,
		/最新发布 v0\.1\.14（运行 100）的镜像同步状态为 missing/,
	);
	assert.match(mirror.next, /最新发布仅供定位/);
	assert.match(mirror.next, /已派单候选的标签、发布运行与尝试次数.*同步回执/);
	assert.match(mirror.next, /沿用该候选/);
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
	// A run attempted again names its attempt, so the patrol tells it apart
	// from the earlier one (#5316).
	assert.equal(result.failure.attempt, 2);
	assert.match(
		result.findings.find((item) => item.kind === "chain-failed").detail,
		/^最近一次写入 11（第 2 次运行） 失败在「Apply \/ 未知步骤」/,
	);
	assert.deepEqual(result.deployed, {
		run: 10,
		version: "v0.4.1",
		sourceSha,
		receipt: "deploy-apply-receipt-3",
	});
});

test("preview checks PR coverage against the actual release receipt", () => {
	const api = fakeApi({
		preview: [
			run(
				1,
				"deploy-preview | p1 | deploy",
				"completed",
				"success",
				"2026-12-02T01:00:00Z",
			),
		],
		pulls: [{ number: 11, merged_at: "2026-12-02T02:00:00Z" }],
	});
	const result = targetStatus("p1", { api, receipts: noReceipts, now });
	assert.equal(result.status, "idle");
	assert.deepEqual(result.undeployed, [11]);
	assert.deepEqual(kinds(result), ["undeployed:releaser"]);
	const { next } = result.findings[0];
	assert.match(next, /release 第 4 步.*main 上最近一个 CI 成功的提交/);
	assert.match(next, /Release Receipt.*源提交是否包含.*PR.*合入提交/);
	assert.doesNotMatch(next, /部署 main 最新提交|一次覆盖/);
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
	assert.deepEqual(kinds(p1), ["queued:github"]);
	assert.match(p1.findings[0].next, /不要再触发或取消/);
	assert.match(p1.findings[0].next, /按槽位.*queue: max/);
	assert.doesNotMatch(p1.findings[0].next, /替换/);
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

test("queue CLI reads large paginated history without buffering unused run fields", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "deploy-queue-gh-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const sourceSha = "c".repeat(40);
	writeFileSync(
		join(directory, "gh"),
		`#!${process.execPath}
const args = process.argv.slice(2);
const path = args.at(-1);
const production = path.includes("/actions/workflows/deploy-production.yml/runs?");
if (production || path.includes("/actions/workflows/deploy-preview.yml/runs?")) {
	const runs = Array.from({ length: 1_200 }, (_, i) => ({
		id: 1_200 - i,
		head_branch: "main",
		display_title: production ? "deploy-production | status"
			: i === 0 || i === 1_199 ? "deploy-preview | p1 | deploy" : "deploy-preview | p1 | status",
		status: !production && i === 0 ? "queued" : "completed",
		conclusion: !production && i === 0 ? null : "success",
		created_at: "2026-12-02T05:00:00Z",
		run_attempt: 2,
		repository: { description: "x".repeat(14 * 1024) },
	}));
	if (production) {
		Object.assign(runs[99], {
			display_title: "deploy-production | deploy",
			created_at: "2026-12-02T04:00:00Z",
			run_started_at: "2026-12-02T04:00:00Z",
			updated_at: "2026-12-02T04:10:00Z",
		});
		Object.assign(runs.at(-1), {
			display_title: "deploy-production | rollback",
			created_at: "2026-12-02T03:00:00Z",
			run_started_at: "2026-12-02T05:00:00Z",
			updated_at: "2026-12-02T05:10:00Z",
		});
	}
	const pages = Array.from({ length: 12 }, (_, i) => ({
		total_count: runs.length,
		workflow_runs: runs.slice(i * 100, (i + 1) * 100),
	}));
	if (!args.includes("--paginate")) {
		console.log(JSON.stringify(pages[0]));
	} else if (args.includes("--jq")) {
		const fields = args[args.indexOf("--jq") + 1].match(/workflow_runs:.*?[{]([^}]+)[}]/)[1]
			.split(",").map((field) => field.trim());
		for (const page of pages) {
			page.workflow_runs = page.workflow_runs.map((run) =>
				Object.fromEntries(fields.map((field) => [field, run[field]])));
			console.log(JSON.stringify(page));
			if (process.env.DEPLOY_QUEUE_TEST_FAIL_PAGE === "1") {
				console.error("fixture: page 2 failed");
				process.exit(1);
			}
		}
	} else {
		console.log(JSON.stringify(pages));
	}
} else if (path.includes("/actions/workflows/maintain-agent-volumes.yml/runs?")) {
	console.log(JSON.stringify({ total_count: 1, workflow_runs: [{
		id: 5_000,
		head_branch: "main",
		display_title: "workflow_dispatch | maintain-agent-volumes | agent-volume-apply",
		status: "queued",
		conclusion: null,
		created_at: "2026-12-02T05:30:00Z",
		run_attempt: 1,
	}] }));
} else if (path.includes("/actions/runs/1/attempts/2/jobs?")) {
	console.log(JSON.stringify([{ jobs: [{ id: 42, name: "write / apply", conclusion: "success" }] }]));
} else if (path.endsWith("/actions/jobs/42/logs")) {
	console.log(JSON.stringify({ passed: true, command: "deploy", revision: 7, sourceSha: "${sourceSha}" }));
} else if (path.includes("/actions/workflows/publish-images.yml/runs?")) {
	console.log(JSON.stringify({ workflow_runs: [] }));
} else if (path.includes("/pulls?")) {
	console.log("[]");
} else {
	console.error("unexpected fixture endpoint");
	process.exit(1);
}
`,
		{ mode: 0o700 },
	);
	const script = fileURLToPath(
		new URL("../deploy/release/queue-status.mjs", import.meta.url),
	);
	const read = (failPage, target = "p1") =>
		spawnSync(process.execPath, [script, "--target", target, "--json"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${directory}:${process.env.PATH}`,
				DEPLOY_QUEUE_TEST_FAIL_PAGE: failPage,
			},
		});
	const result = read("0");
	assert.equal(result.status, 0, result.stderr?.slice(0, 1_200));
	const status = JSON.parse(result.stdout);
	assert.equal(status.status, "queued");
	assert.deepEqual(
		status.active.map((item) => item.run),
		[1_200],
	);
	assert.deepEqual(status.deployed, {
		run: 1,
		version: null,
		sourceSha,
		revision: 7,
		receipt: "job 42 回读",
	});

	const production = read("0", "production");
	assert.equal(production.status, 0, production.stderr?.slice(0, 1_200));
	const { deployed, active } = JSON.parse(production.stdout);
	assert.deepEqual(
		active.map(({ run, command, state }) => [run, command, state]),
		[[5_000, "agent-volume-apply", "queued"]],
	);
	assert.deepEqual(deployed, {
		run: 1,
		unknown: "运行 1 已成功回滚，需通过 status 回读当前版本",
		rollback: true,
	});

	const failed = read("1");
	assert.equal(failed.status, 1);
	assert.equal(failed.stdout, "");
	assert.match(failed.stderr, /fixture: page 2 failed/);
});

test("#5348 a preview prepare-namespace and a production retirement-apply are writes", () => {
	const sourceSha = "a".repeat(40);
	const read = (preview) =>
		targetStatus("p1", {
			api: fakeApi({
				preview,
				jobs: [{ id: 5, name: "write / apply", conclusion: "success" }],
			}),
			logs: () =>
				`{"slot":"p1","command":"deploy","passed":true,"revision":7,"sourceSha":"${sourceSha}"}`,
			receipts: noReceipts,
			now,
		});
	const deploy = run(
		10,
		"deploy-preview | p1 | deploy",
		"completed",
		"success",
	);
	const prepare = (status, conclusion) =>
		run(11, "deploy-preview | p1 | prepare-namespace", status, conclusion);
	const failed = read([prepare("completed", "failure"), deploy]);
	assert.equal(failed.status, "chain-failed");
	assert.deepEqual(failed.lastWrite, { run: 11, conclusion: "failure" });
	assert.ok(kinds(failed).includes("chain-failed:releaser"));
	// Preparing a namespace deploys nothing, so the deploy before it stays.
	assert.equal(failed.deployed.sourceSha, sourceSha);
	for (const [githubStatus, expected] of [
		["queued", "queued"],
		["in_progress", "running"],
	]) {
		const active = read([prepare(githubStatus, null), deploy]);
		assert.equal(active.status, expected);
		assert.deepEqual(
			active.active.map(({ run, command }) => [run, command]),
			[[11, "prepare-namespace"]],
		);
	}
	const production = targetStatus("production", {
		api: fakeApi({
			production: [
				prod(13, "retirement-apply", "completed", "failure"),
				prod(12, "deploy", "completed", "success"),
			],
			jobs: [{ id: 3, name: "Apply", conclusion: "failure" }],
		}),
		logs: () => "",
		receipts: noReceipts,
		now,
	});
	assert.equal(production.status, "chain-failed");
	assert.deepEqual(production.lastWrite, { run: 13, conclusion: "failure" });
});

test("#5348 after a preview destroy the old deploy is not deployed and its deployed wait keeps waiting", () => {
	const sourceSha = "a".repeat(40);
	const merge = "b".repeat(40);
	// Another slot's status runs fill the first page of the shared workflow.
	const others = Array.from({ length: 100 }, (_, index) =>
		run(500 - index, "deploy-preview | p2 | status", "completed", "success"),
	);
	const deploy = (id) =>
		run(id, "deploy-preview | p1 | deploy", "completed", "success");
	const destroy = (status, conclusion) =>
		run(11, "deploy-preview | p1 | destroy", status, conclusion);
	const read = (preview) =>
		targetStatus("p1", {
			api: fakeApi({
				preview: [...others, ...preview],
				pulls: [{ number: 57, merged_at: "2026-12-02T05:30:00Z" }],
				jobs: [{ id: 5, name: "write / apply", conclusion: "success" }],
			}),
			logs: () =>
				`{"slot":"p1","command":"deploy","passed":true,"revision":7,"sourceSha":"${sourceSha}"}`,
			receipts: noReceipts,
			now,
		});
	const before = read([deploy(10)]);
	assert.equal(before.deployed.sourceSha, sourceSha);
	assert.deepEqual(before.undeployed, [57]);
	const destroyed = read([destroy("completed", "success"), deploy(10)]);
	assert.deepEqual(destroyed.lastWrite, { run: 11, conclusion: "success" });
	assert.deepEqual(destroyed.deployed, { run: 11, destroyed: true });
	assert.deepEqual(destroyed.undeployed, []);
	// A destroy that started and did not succeed may have removed it.
	for (const unfinished of [
		destroy("completed", "failure"),
		destroy("completed", "cancelled"),
		destroy("in_progress", null),
	]) {
		const result = read([unfinished, deploy(10)]);
		assert.equal(result.deployed.run, 11);
		assert.match(result.deployed.unknown, /status/);
		assert.equal(result.deployed.sourceSha, undefined);
		assert.deepEqual(result.undeployed, []);
	}
	// A queued destroy has not started, a namespace prepared after a destroy
	// deploys nothing, and a deploy after a destroy is what is deployed.
	assert.equal(
		read([destroy("queued", null), deploy(10)]).deployed.sourceSha,
		sourceSha,
	);
	assert.deepEqual(
		read([
			run(
				12,
				"deploy-preview | p1 | prepare-namespace",
				"completed",
				"success",
			),
			destroy("completed", "success"),
			deploy(10),
		]).deployed,
		{ run: 11, destroyed: true },
	);
	assert.equal(
		read([deploy(12), destroy("completed", "success"), deploy(10)]).deployed
			.run,
		12,
	);
	// The patrol's deployed wait reads this: the old receipt met it before the
	// destroy and no longer does after it.
	const resolved = (status) =>
		evaluate(
			{
				blockers: [
					{
						key: "accept-801",
						status: "waiting",
						wait: { kind: "deployed", target: "p1", pr: 57 },
						waiting: [801],
					},
				],
				deployTargets: [],
				deployStatus: () => status,
				mergeCommit: () => merge,
				includes: (source, commit) => source === sourceSha && commit === merge,
			},
			now,
		).resolutions.map((item) => item.key);
	assert.deepEqual(resolved(before), ["accept-801"]);
	assert.deepEqual(resolved(destroyed), []);
});
