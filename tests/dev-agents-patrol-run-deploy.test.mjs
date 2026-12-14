import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { handle } from "../scripts/dev-agents/hook.mjs";
import { HOUR, harness, OTHER, OWNER } from "./dev-agents-patrol-harness.mjs";

// #5498: a deploy chain that needs the registrar wakes it, once per state; a
// write only queued or running long is waited for, so it wakes nobody.
test("a failed, cancelled or unmirrored deploy chain wakes its stopped registrar once per state, a long-running write does not", async () => {
	const deploy = (extra) => ({
		target: "p2",
		status: "chain-failed",
		active: [],
		lastWrite: { run: 1, conclusion: "failure" },
		findings: [],
		...extra,
	});
	const failed = (run, attempt = 1) =>
		deploy({
			lastWrite: { run, conclusion: "failure" },
			failure: { run, attempt },
			findings: [
				{ kind: "chain-failed", detail: `最近一次写入 ${run} 失败。` },
			],
		});
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		deploy: { p2: failed(90) },
	};
	const run = harness(world);
	// The wake-up starts the thread's turn, whose hook clears its marker.
	const turn = async (now) => {
		const index = run.codex.queued.findIndex((item) => item.session === OWNER);
		const [wake] = run.codex.queued.splice(index, 1);
		await handle(
			{
				session_id: OWNER,
				cwd: process.cwd(),
				hook_event_name: "UserPromptSubmit",
				prompt: wake.message,
			},
			{ dir: run.dir, rules: () => "", now, queued: run.codex.inQueue },
		);
		assert.equal(
			existsSync(join(run.dir, "notice-wakes", `${OWNER}.json`)),
			false,
		);
		run.read(OWNER);
	};
	try {
		const start = Date.now();
		const at = (minutes) => new Date(start + minutes * 60_000);
		run.state("own", "5143", "--session", OWNER);
		run.stateAs(
			OWNER,
			...["blocker", "open", "deploy-p2", "--agent", "releaser"],
			...["--issue", "5143"],
		);
		const first = await run.round(at(0));
		assert.deepEqual(first.wakes, [{ session: OWNER }]);
		assert.equal(run.wakes(OWNER).length, 1);
		await turn(at(1));
		// The same failure is not woken again.
		const same = await run.round(at(15));
		assert.deepEqual(same.wakes, []);
		assert.equal(run.wakes(OWNER).length, 0);
		// The run attempted again is a new failure: woken again.
		world.deploy.p2 = failed(90, 2);
		const again = await run.round(at(30));
		assert.deepEqual(again.wakes, [{ session: OWNER }]);
		await turn(at(31));
		// Only running long: written, not woken.
		world.deploy.p2 = deploy({
			status: "running",
			active: [{ run: 91, command: "deploy", state: "running", minutes: 120 }],
			lastWrite: { run: 90, conclusion: "failure" },
			findings: [],
		});
		const running = await run.round(at(45));
		assert.deepEqual(running.wakes, []);
		assert.ok(
			run
				.notices(OWNER)
				.some(
					(item) =>
						item.key === "blocker-deploy-p2" && item.state === "running:91",
				),
		);
		run.read(OWNER);
		// Cancelled with nothing queued wakes; so does an unmirrored release.
		world.deploy.p2 = deploy({
			status: "idle",
			lastWrite: { run: 91, conclusion: "cancelled" },
			findings: [{ kind: "cancelled", detail: "最近一次写入 91 被取消。" }],
		});
		const cancelled = await run.round(at(60));
		assert.deepEqual(cancelled.wakes, [{ session: OWNER }]);
		assert.match(
			run.notices(OWNER).find((item) => item.state === "cancelled:91").text,
			/`node deploy\/release\/queue-status\.mjs --target p2` 的下一步处理/,
		);
		await turn(at(61));
		world.deploy.p2 = deploy({
			status: "idle",
			lastWrite: { run: 92, conclusion: "success" },
			images: { tag: "v0.1.30", run: 93, mirror: "failed" },
			findings: [{ kind: "mirror", detail: "镜像同步状态为 failed。" }],
		});
		const mirror = await run.round(at(75));
		assert.deepEqual(mirror.wakes, [{ session: OWNER }]);
		assert.match(
			run.notices(OWNER).find((item) => item.state === "mirror:93:failed").text,
			/`node deploy\/release\/queue-status\.mjs --target p2` 的下一步处理/,
		);
	} finally {
		run.close();
	}
});

test("a failing deploy chain is told to the session that registered it, and every waiter is woken when it recovers", async () => {
	const recent = Date.now() - HOUR;
	const SUB = "77777777-7777-4777-8777-777777777777";
	const failed = (run) => ({
		target: "p1",
		status: "chain-failed",
		active: [],
		lastWrite: { run, conclusion: "failure" },
		failure: { run },
		findings: [{ kind: "chain-failed", detail: `最近一次写入 ${run} 失败。` }],
	});
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: recent },
			[OTHER]: { mtimeMs: recent },
			[SUB]: { mtimeMs: recent },
		},
		deploy: { p1: failed(77), p2: failed(88) },
	};
	const run = harness(world);
	try {
		run.state("own", "701", "--session", OWNER);
		run.state("own", "702", "--session", OTHER);
		run.state("own", "703", "--session", OTHER);
		run.stateAs(
			OWNER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"releaser",
			"--issue",
			"701",
		);
		run.stateAs(
			OTHER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"main",
			"--issue",
			"702",
		);
		run.stateAs(
			OTHER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"main",
			"--issue",
			"703",
		);
		// A dispatched Agent owns no Issue, so the owner of the Issue it
		// registered the chain for hears.
		run.stateAs(
			SUB,
			"blocker",
			"open",
			"deploy-p2",
			"--agent",
			"releaser",
			"--issue",
			"702",
		);
		const now = new Date();
		await run.round(now);
		assert.deepEqual(
			run.notices(OWNER).map((item) => [item.key, item.state]),
			[["blocker-deploy-p1", "chain-failed:77"]],
		);
		assert.deepEqual(
			run.notices(OTHER).map((item) => [item.key, item.state]),
			[["blocker-deploy-p2", "chain-failed:88"]],
		);
		// A new failed run is a new state for the registrar only.
		world.deploy.p1 = failed(78);
		await run.round(new Date(now.getTime() + 60_000));
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.state),
			["chain-failed:78"],
		);
		assert.equal(run.notices(OTHER).length, 1);
		world.deploy.p1 = {
			target: "p1",
			status: "idle",
			active: [],
			lastWrite: { run: 79, conclusion: "success" },
			findings: [],
		};
		await run.round(new Date(now.getTime() + 120_000));
		assert.equal(run.blocker("deploy-p1").status, "resolved");
		assert.deepEqual(
			[OWNER, OTHER].filter((session) =>
				run
					.notices(session)
					.some(
						(item) =>
							item.key === "resolved-deploy-p1" &&
							item.text.includes("deploy-p1"),
					),
			),
			[OWNER, OTHER],
		);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("an uncertain rollback readback remains a deploy blocker", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		deploy: {
			p1: {
				target: "p1",
				status: "chain-failed",
				active: [],
				lastWrite: { run: 71, conclusion: "failure" },
				failure: { run: 71 },
				deployed: { run: 71, unknown: "运行 71 需通过 status 回读当前版本" },
				findings: [
					{
						kind: "status-readback",
						detail: "运行 71 需通过 status 回读当前版本",
					},
				],
			},
		},
	});
	try {
		run.state("own", "5293", "--session", OWNER);
		run.stateAs(
			OWNER,
			"blocker",
			"open",
			"deploy-p1",
			"--agent",
			"releaser",
			"--issue",
			"5293",
		);
		await run.round();
		const notices = run.notices(OWNER);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].key, "blocker-deploy-p1");
		assert.equal(notices[0].state, "status-readback:71");
		assert.match(notices[0].text, /status/);
	} finally {
		run.close();
	}
});

test("a failing chain no blocker routes reaches neither a waiter nor the user", async () => {
	const SUB = "88888888-8888-4888-8888-888888888888";
	const failing = (target, run) => ({
		target,
		status: "chain-failed",
		active: [],
		lastWrite: { run, conclusion: "failure" },
		failure: { run },
		findings: [{ kind: "chain-failed", detail: `最近一次写入 ${run} 失败。` }],
		deployed: { unknown: "没有成功的 deploy 运行" },
	});
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[SUB]: { mtimeMs: Date.now() - HOUR },
		},
		targets: ["production"],
		deploy: { p1: failing("p1", 77), production: failing("production", 88) },
	});
	try {
		run.state("own", "811", "--session", OWNER);
		// The releaser registered p1 without an Issue; no blocker names
		// production. #811 waits for its PR to reach each of them.
		run.stateAs(SUB, "blocker", "open", "deploy-p1", "--agent", "releaser");
		for (const target of ["p1", "production"])
			run.state(
				...["blocker", "open", `accept-${target}-811`, "--agent", "main"],
				...["--issue", "811", "--wait", `deployed:${target}:57`],
			);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		const routed = Object.fromEntries(
			report.findings
				.filter((item) => /deploy-/.test(item.key))
				.map((item) => [item.key, [item.sessions, item.human]]),
		);
		assert.deepEqual(routed, {
			"blocker-deploy-p1": [[], false],
			"deploy-production": [[], false],
		});
		assert.deepEqual(run.notices(OWNER), []);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("a failing chain whose registrar is gone and whose Issue is closed is told to no other waiter", async () => {
	const SUB = "99999999-9999-4999-8999-999999999999";
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
			[SUB]: { mtimeMs: Date.now() - HOUR, archived: true },
		},
		closed: [701],
		deploy: {
			p1: {
				target: "p1",
				status: "chain-failed",
				active: [],
				lastWrite: { run: 77, conclusion: "failure" },
				failure: { run: 77 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 77 失败。" }],
				deployed: { unknown: "没有成功的 deploy 运行" },
			},
		},
	});
	try {
		run.state("own", "701", "--session", OWNER);
		run.state("own", "702", "--session", OTHER);
		run.state("own", "703", "--session", OTHER);
		run.stateAs(
			...[SUB, "blocker", "open", "deploy-p1", "--agent", "releaser"],
			...["--issue", "701"],
		);
		// #702 joined the blocker and #703 waits for its PR to reach p1.
		run.stateAs(
			...[OTHER, "blocker", "open", "deploy-p1", "--agent", "main"],
			...["--issue", "702"],
		);
		run.state(
			...["blocker", "open", "accept-703", "--agent", "main"],
			...["--issue", "703", "--wait", "deployed:p1:57"],
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			report.findings.find((item) => item.key === "blocker-deploy-p1")
				?.sessions,
			[],
		);
		for (const session of [OWNER, OTHER])
			assert.deepEqual(run.notices(session), [], session);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});
