import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	agentPull,
	HOUR,
	harness,
	OTHER,
	OWNER,
	openPull,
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
