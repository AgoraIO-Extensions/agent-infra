import assert from "node:assert/strict";
import test from "node:test";
import { HOUR, harness, OTHER, OWNER } from "./dev-agents-patrol-harness.mjs";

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
