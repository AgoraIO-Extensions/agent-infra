import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	ASK_ARGS,
	HOUR,
	harness,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

// #5347: timed wake-ups and reminders name each owner's own Issues, are kept
// per blocker and Issue rather than per session, and an external party's task
// reads as new until it first reached the user.

const event = ["--wait", "event", "--conclusion", "CI 跑完"];

test("each owner of a blocker's Issues sees only its own Issues and command", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
	});
	try {
		const now = new Date();
		run.state("own", "601", "--session", OWNER);
		run.state("own", "602", "--session", OTHER);
		run.state(
			...["blocker", "open", "ci-600", "--agent", "main", "--issue", "601"],
			...[...event, "--check-at", now.toISOString()],
		);
		run.state(
			...["blocker", "open", "ci-600", "--agent", "main", "--issue", "602"],
			...[...event, "--check-at", now.toISOString()],
		);
		// Registered before wait conditions, waited on by both owners.
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "old-600.json"),
			JSON.stringify({
				key: "old-600",
				kind: "global",
				status: "located",
				investigator: "main",
				claimedAt: now.toISOString(),
				updatedAt: now.toISOString(),
				waiting: [601, 602],
			}),
		);
		await run.round(new Date(now.getTime() + 60_000));
		const told = (session, key) =>
			run
				.notices(session)
				.map((item) => item.text)
				.find((text) => text.includes(`卡点 ${key} `));
		assert.match(told(OWNER, "ci-600"), /本会话负责的 #601 在等它/);
		assert.match(told(OTHER, "ci-600"), /本会话负责的 #602 在等它/);
		assert.match(told(OWNER, "old-600"), /--issue 601 --wait/);
		assert.match(told(OTHER, "old-600"), /--issue 602 --wait/);
	} finally {
		run.close();
	}
});

test("a timed wake-up is kept per blocker and Issue: a new owner is not woken again, and another blocker's name cannot cover it", async () => {
	const recent = Date.now() - HOUR;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: recent }, [OTHER]: { mtimeMs: recent } },
	});
	try {
		const now = new Date();
		const at = (minutes) => new Date(now.getTime() + minutes * 60_000);
		run.state("own", "611", "--session", OWNER);
		run.state(
			...["blocker", "open", "sample", "--agent", "main", "--issue", "611"],
			...[...event, "--check-at", at(10).toISOString()],
		);
		run.state(
			...["blocker", "open", "check-sample", "--agent", "main"],
			...["--issue", "611", ...event],
		);
		// The resolutions and check times each session reads at its next hook.
		const read = () =>
			[OWNER, OTHER].flatMap((session) =>
				run.read(session).map((item) => ({ session, text: item.text })),
			);
		const woken = () =>
			read()
				.map((item) => [
					item.session,
					/卡点 (\S+) (已解除|到了复查时间)/.exec(item.text)?.slice(1),
				])
				.filter(([, match]) => match)
				.map(
					([session, match]) =>
						`${session === OWNER ? "owner" : "other"} ${match.join(" ")}`,
				);
		// check-sample is resolved and its waiter woken before sample is due.
		run.state(
			"blocker",
			"update",
			"check-sample",
			"resolved",
			"--conclusion",
			"已发生",
		);
		await run.round(at(1));
		assert.deepEqual(woken(), ["owner check-sample 已解除"]);
		// sample comes due: its owner is woken all the same.
		await run.round(at(11));
		assert.deepEqual(woken(), ["owner sample 到了复查时间"]);
		// The Issue is handed over; the new owner is not woken again for the
		// same check time within the day. (Resolution wake-ups, which tell a
		// new owner what it has not seen, are not timed ones.)
		run.state("own", "611", "--session", OTHER, "--force");
		await run.round(at(20));
		await run.round(at(60));
		assert.deepEqual(
			woken().filter((line) => line.endsWith("到了复查时间")),
			[],
		);
		// The new owner also owns #612, which now waits on sample too: only
		// #612 is woken for this check time.
		run.state("own", "612", "--session", OTHER);
		const path = join(run.dir, "blockers", "sample.json");
		const record = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(path, JSON.stringify({ ...record, waiting: [611, 612] }));
		await run.round(at(70));
		const told = read().filter((item) =>
			item.text.includes("卡点 sample 到了复查时间"),
		);
		assert.deepEqual(
			told.map((item) => [
				item.session,
				/负责的 (\S+) 在等它/.exec(item.text)?.[1],
			]),
			[[OTHER, "#612"]],
		);
	} finally {
		run.close();
	}
});

test("an external party's task reads as new until it first reaches the user, then reminds 72 hours later", async () => {
	let reachable = false;
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		notify: () => (reachable ? true : "notify failed"),
	});
	try {
		run.state("own", "621", "--session", OWNER);
		run.state(
			...["blocker", "open", "human-621", "--agent", "main", "--issue", "621"],
			...["--who", "网关运行方", "--action", "回复两段请求的上游耗时"],
			...["--reason", "external", ...ASK_ARGS],
		);
		const now = new Date();
		const at = (hours) => new Date(now.getTime() + hours * HOUR);
		// The first rounds cannot reach the user; the first that can runs
		// 73 hours after the task was registered.
		await run.round(at(1));
		assert.deepEqual(run.messages, []);
		reachable = true;
		await run.round(at(73));
		assert.equal(run.messages.length, 1);
		assert.match(
			run.messages[0],
			/需要外部方 网关运行方：回复两段请求的上游耗时（#621；新登记）/,
		);
		// Not again until 72 hours after that delivery.
		await run.round(at(74));
		await run.round(at(144));
		assert.equal(run.messages.length, 1);
		await run.round(at(146));
		assert.equal(run.messages.length, 2);
		assert.match(run.messages[1], /已等 146 小时没有更新，可以去催一下/);
	} finally {
		run.close();
	}
});
