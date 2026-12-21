import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { renewLease } from "../scripts/dev-agents/state.mjs";
import {
	agentPull,
	HOUR,
	harness,
	OTHER,
	OWNER,
	openPull,
	provenance,
} from "./dev-agents-patrol-harness.mjs";

test("an open PR has one finding that joins the scan and its blocker's diagnosis, sent to its owner only", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
		pulls: [
			agentPull(80, 601, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		],
		prs: {
			80: openPull(80, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				threads: ["someone"],
			}),
		},
	});
	try {
		run.state("own", "601", "--session", OWNER);
		run.state("own", "602", "--session", OTHER);
		run.state(
			"blocker",
			"open",
			"pr-80",
			"--agent",
			"reviewer",
			"--issue",
			"602",
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			report.findings.map((item) => item.key),
			["pr-80"],
		);
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["pr-80"],
		);
		const [notice] = run.notices(OWNER);
		assert.match(notice.text, /与 main 有冲突/);
		// A diagnosis item for the user goes to the owner to decide on.
		assert.match(notice.text, /1 条其他作者的讨论未解决（user）/);
		assert.deepEqual(run.notices(OTHER), []);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("diagnosis items GitHub still has to settle reach nobody", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(81, 611)],
		prs: { 81: openPull(81, { pending: true }) },
	});
	try {
		run.state("own", "611", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"pr-81",
			"--agent",
			"reviewer",
			"--issue",
			"611",
		);
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.findings, []);
		assert.deepEqual(run.notices(OWNER), []);
		assert.equal(run.blocker("pr-81").status, "investigating");
	} finally {
		run.close();
	}
});

test("a PR whose diagnosis cannot be read this round keeps what was delivered", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [
			agentPull(83, 621, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		],
		prs: {
			83: openPull(83, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				threads: ["someone"],
			}),
		},
	};
	const run = harness(world);
	try {
		run.state("own", "621", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"pr-83",
			"--agent",
			"reviewer",
			"--issue",
			"621",
		);
		const now = new Date();
		await run.round(now);
		const read = world.prs[83];
		world.prs[83] = undefined;
		const failed = await run.round(new Date(now.getTime() + 60_000));
		assert.equal(failed.errors.length, 1);
		world.prs[83] = read;
		const again = await run.round(new Date(now.getTime() + 120_000));
		// The finding is the same as before the failed read, so it is not sent
		// again.
		assert.deepEqual(failed.delivery.notices, []);
		assert.deepEqual(again.delivery.notices, []);
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["pr-83"],
		);
	} finally {
		run.close();
	}
});

test("a blocker on a PR that is not an Agent PR still reaches the sessions waiting on it", async () => {
	const run = harness({
		sessions: { [OTHER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(84, 631, { labels: [] })],
		prs: { 84: openPull(84, { threads: ["someone"] }) },
	});
	try {
		run.state("own", "632", "--session", OTHER);
		run.state(
			"blocker",
			"open",
			"pr-84",
			"--agent",
			"reviewer",
			"--issue",
			"632",
		);
		await run.round();
		assert.deepEqual(
			run.notices(OTHER).map((item) => item.key),
			["pr-84"],
		);
		assert.match(run.notices(OTHER)[0].text, /其他作者的讨论未解决（user）/);
	} finally {
		run.close();
	}
});

test("without the open PR list a PR blocker is only resolved, and an older blocker-pr notice counts for the PR's finding", async () => {
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(85, 641)],
		prs: { 85: openPull(85, { threads: ["someone"] }) },
	};
	const run = harness(world);
	try {
		run.state("own", "641", "--session", OWNER);
		run.state(
			"blocker",
			"open",
			"pr-85",
			"--agent",
			"reviewer",
			"--issue",
			"641",
		);
		// What an earlier patrol delivered under the old key.
		mkdirSync(join(run.dir, "patrol"), { recursive: true });
		writeFileSync(
			join(run.dir, "patrol", "sent.json"),
			JSON.stringify({ [`${OWNER}|blocker-pr-85`]: "threads" }),
		);
		const now = new Date();
		const first = await run.round(now);
		assert.deepEqual(first.delivery.notices, []);
		const sent = () =>
			JSON.parse(readFileSync(join(run.dir, "patrol", "sent.json"), "utf8"));
		assert.deepEqual(sent(), { [`${OWNER}|pr-85`]: "threads" });
		// The list read fails: nothing is sent and nothing is forgotten.
		const pulls = world.pulls;
		world.pulls = null;
		const failed = await run.round(new Date(now.getTime() + 60_000));
		assert.match(failed.errors.join("\n"), /pulls read failed/);
		assert.deepEqual(failed.findings, []);
		world.pulls = pulls;
		const again = await run.round(new Date(now.getTime() + 120_000));
		assert.deepEqual(again.delivery.notices, []);
		assert.deepEqual(run.notices(OWNER), []);
	} finally {
		run.close();
	}
});

// #5346: what the PR scan and the old blocker diagnosis each delivered counts
// for the PR's one finding, so the upgrade sends nothing already delivered.
test("after the upgrade, a PR problem the old scan and blocker notices delivered is not sent again", async () => {
	const fields = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		pulls: [agentPull(80, 601, fields)],
		prs: { 80: openPull(80, { ...fields, threads: ["someone"] }) },
	});
	try {
		run.state("own", "601", "--session", OWNER);
		run.state("blocker", "open", "pr-80", "--agent", "reviewer");
		mkdirSync(join(run.dir, "patrol"), { recursive: true });
		writeFileSync(
			join(run.dir, "patrol", "sent.json"),
			JSON.stringify({
				[`${OWNER}|pr-80`]: "base",
				[`${OWNER}|blocker-pr-80`]: "conflict,threads",
			}),
		);
		const report = await run.round();
		assert.deepEqual(
			report.findings.find((item) => item.key === "pr-80")?.state,
			"base,threads",
		);
		assert.deepEqual(report.delivery.notices, []);
		assert.deepEqual(run.notices(OWNER), []);
		assert.deepEqual(
			JSON.parse(readFileSync(join(run.dir, "patrol", "sent.json"), "utf8")),
			{ [`${OWNER}|pr-80`]: "base,threads" },
		);
	} finally {
		run.close();
	}
});

// #5346: the list snapshot only finds the PR; the detailed diagnosis says how
// it stands against its base.
test("a PR's finding reports the conflict, Draft, threads and behind its base that the detailed diagnosis reads", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		// The list says both PRs merge cleanly and counts no commits behind a
		// base other than main.
		pulls: [
			agentPull(81, 611),
			agentPull(82, 612, { baseRefName: "release/1.2" }),
		],
		prs: {
			81: openPull(81, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				isDraft: true,
				threads: ["someone"],
			}),
			82: { ...openPull(82, { baseRefName: "release/1.2" }), behindBy: 25 },
		},
	});
	try {
		run.state("own", "611", "--session", OWNER);
		run.state("own", "612", "--session", OWNER);
		run.state("blocker", "open", "pr-81", "--agent", "reviewer");
		run.state("blocker", "open", "pr-82", "--agent", "reviewer");
		await run.round();
		const notices = Object.fromEntries(
			run.notices(OWNER).map((item) => [item.key, item]),
		);
		assert.equal(notices["pr-81"]?.state, "base,draft,threads");
		assert.match(notices["pr-81"].text, /与 main 有冲突/);
		assert.match(notices["pr-81"].text, /PR 仍是 Draft/);
		assert.match(notices["pr-82"]?.text ?? "", /落后 release\/1\.2 25 个提交/);
	} finally {
		run.close();
	}
});

// #5346: a PR outside the open PR list goes to its primary Issue's owner, and
// a PR whose primary Issue is closed goes to nobody.
test("a PR outside the list reaches its primary Issue's owner, and none reaches anyone once that Issue is closed", async () => {
	const recent = Date.now() - HOUR;
	const conflict = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
		closed: [653, 655],
		pulls: [
			// In the list, its primary Issue closed, created by OWNER.
			agentPull(88, 655, {
				...conflict,
				body: `Closes #655\n\n${provenance(OWNER)}`,
			}),
		],
		prs: {
			// Outside the list: primary Issue #651 is OWNER's.
			86: openPull(86, { threads: ["someone"], body: "Closes #651" }),
			// Outside the list: primary Issue #653 is closed.
			87: openPull(87, { threads: ["someone"], body: "Closes #653" }),
			88: openPull(88, { ...conflict, body: "Closes #655" }),
		},
	});
	try {
		run.state("own", "651", "--session", OWNER);
		run.state("own", "653", "--session", OWNER);
		run.state("own", "652", "--session", OTHER);
		for (const key of ["pr-86", "pr-87", "pr-88"])
			run.state(
				"blocker",
				"open",
				key,
				"--agent",
				"reviewer",
				"--issue",
				"652",
			);
		await run.round();
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.key),
			["pr-86"],
		);
		assert.deepEqual(run.notices(OTHER), []);
	} finally {
		run.close();
	}
});

// #5376 AC-4: an Agent PR whose current head passed its required checks with
// no review conclusion for that head tells its owner, once per head, to
// dispatch the independent review; a stopped owner gets one wake-up.
test("a PR whose head passed its checks without a review of that head tells its owner once per head", async () => {
	const head = "a".repeat(40);
	const due = (number, issue, fields = {}) =>
		agentPull(number, issue, {
			mergeStateStatus: "CLEAN",
			requiredChecks: "passed",
			headSha: head,
			headReviewed: false,
			...fields,
		});
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		closed: [706],
		pulls: [
			due(700, 701),
			// None of these is due: a review of the head, a Draft, checks still
			// running or failed, a closed Issue, a PR from a fork.
			due(702, 702, { headReviewed: true }),
			due(703, 703, { isDraft: true }),
			due(704, 704, { requiredChecks: "pending", mergeStateStatus: "BLOCKED" }),
			due(705, 705, { requiredChecks: "failed", mergeStateStatus: "BLOCKED" }),
			due(706, 706),
			due(707, 707, { crossRepository: true }),
		],
	};
	const run = harness(world);
	try {
		for (const issue of ["701", "702", "703", "704", "705", "706", "707"])
			run.state("own", issue, "--session", OWNER);
		await run.round();
		const notices = run.notices(OWNER);
		assert.deepEqual(
			notices.map((item) => item.key),
			["pr-700"],
		);
		assert.equal(notices[0].state, `review:${head}`);
		assert.match(notices[0].text, /PR #700/);
		assert.match(notices[0].text, new RegExp(`当前 head \`${head}\``));
		assert.match(notices[0].text, /派独立评审/);
		const wakes = () =>
			run.codex.queued.filter((item) => item.session === OWNER);
		assert.equal(wakes().length, 1);
		// The same head is not told again, and no second wake-up is queued.
		await run.round();
		assert.equal(run.notices(OWNER).length, 1);
		assert.equal(wakes().length, 1);
		// A new head is told again; the wake-up still in the queue is not
		// queued a second time.
		const next = "b".repeat(40);
		world.pulls[0].headSha = next;
		await run.round();
		const renewed = run.notices(OWNER).filter((item) => item.key === "pr-700");
		assert.deepEqual(
			renewed.map((item) => item.state),
			[`review:${next}`],
		);
		assert.equal(wakes().length, 1);
		// A review of the new head ends it: the notice is not sent again.
		world.pulls[0].headReviewed = true;
		const report = await run.round();
		assert.equal(
			report.findings.some((item) => item.key === "pr-700"),
			false,
		);
	} finally {
		run.close();
	}
});

// #5376, replaying #5001 on 2026-12-07: the owner waited on CI without a
// blocker and kept polling. A required check that ends after the owner's last
// hook event now tells it the result, once per head and result, and wakes it
// when it has stopped; it need not declare a blocker for that.
test("a PR's required checks that end after the owner's last hook event tell it the result once", async () => {
	const start = Date.now() - HOUR;
	const at = (minutes) => new Date(start + minutes * 60_000);
	const head = "c".repeat(40);
	const world = {
		sessions: { [OWNER]: { mtimeMs: start } },
		pulls: [
			agentPull(800, 801, {
				mergeStateStatus: "BLOCKED",
				requiredChecks: "pending",
				headSha: head,
				headReviewed: true,
			}),
		],
	};
	const run = harness(world);
	try {
		run.state("own", "801", "--session", OWNER);
		// The owner's last hook event: it ended its turn waiting on CI.
		renewLease(OWNER, { dir: run.dir, now: at(0) });
		await run.round(at(5));
		assert.deepEqual(run.notices(OWNER), []);
		// PR Gate fails at minute 10, after the last hook event.
		Object.assign(world.pulls[0], {
			requiredChecks: "failed",
			checkNames: ["PR Gate"],
			checksFinishedAt: at(10).toISOString(),
		});
		await run.round(at(15));
		const notices = run.notices(OWNER);
		assert.deepEqual(
			notices.map((item) => [item.key, item.state]),
			[["pr-800", `checks:${head}:failed`]],
		);
		assert.match(notices[0].text, /PR #800/);
		assert.match(notices[0].text, /必需检查 PR Gate 在 .* 未通过/);
		assert.match(notices[0].text, /读失败 job 的日志并修复/);
		const wakes = () =>
			run.codex.queued.filter((item) => item.session === OWNER);
		assert.equal(wakes().length, 1);
		// The same result is not told again.
		await run.round(at(20));
		assert.equal(run.notices(OWNER).length, 1);
		assert.equal(wakes().length, 1);
		// A new head that passes after the owner's last hook is told once more.
		const next = "d".repeat(40);
		Object.assign(world.pulls[0], {
			headSha: next,
			requiredChecks: "passed",
			checksFinishedAt: at(25).toISOString(),
		});
		await run.round(at(30));
		const passed = run.notices(OWNER).at(-1);
		assert.deepEqual(
			passed.state.split(",").sort(),
			[`checks:${head}:failed`, `checks:${next}:passed`].sort(),
		);
		assert.match(passed.text, /必需检查 PR Gate 在 .* 未通过/);
		assert.match(passed.text, /必需检查（PR Gate）在 .* 通过/);
	} finally {
		run.close();
	}
});

test("activity cannot prove a check result handled; blockers and closed Issues retain their routing", async () => {
	const start = Date.now() - HOUR;
	const at = (minutes) => new Date(start + minutes * 60_000);
	const done = (number, issue, finished, fields = {}) =>
		agentPull(number, issue, {
			mergeStateStatus: "BLOCKED",
			requiredChecks: "failed",
			checkNames: ["PR Gate"],
			headSha: "e".repeat(40),
			headReviewed: true,
			checksFinishedAt: at(finished).toISOString(),
			...fields,
		});
	const world = {
		sessions: { [OWNER]: { mtimeMs: start } },
		closed: [814],
		prs: { 812: openPull(812) },
		pulls: [
			// Ended before the owner's last hook event: activity is no receipt.
			done(811, 811, 5),
			// A built-in blocker waits on #812, another blocker on #813.
			done(812, 812, 20),
			done(813, 813, 20),
			// The PR's primary Issue is closed.
			done(814, 814, 20),
		],
	};
	const run = harness(world);
	try {
		for (const issue of ["811", "812", "813", "814"])
			run.state("own", issue, "--session", OWNER);
		run.state(
			...["blocker", "open", "pr-812", "--agent", "main", "--issue", "812"],
		);
		run.state(
			...["blocker", "open", "wait-813", "--agent", "main", "--issue", "813"],
			...["--wait", "pr:813"],
		);
		renewLease(OWNER, { dir: run.dir, now: at(10) });
		const report = await run.round(at(25));
		assert.deepEqual(
			report.findings
				.filter((item) => /checks:/.test(item.state ?? ""))
				.map((item) => item.key),
			["pr-811"],
		);
		assert.deepEqual(
			run
				.notices(OWNER)
				.filter((item) => /checks:/.test(item.state))
				.map((item) => item.key),
			["pr-811"],
		);
	} finally {
		run.close();
	}
});
