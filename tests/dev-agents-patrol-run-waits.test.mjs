import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	openBlocker,
	peekNotices,
	takeNotices,
} from "../scripts/dev-agents/state.mjs";
import {
	ASK_ARGS,
	HOUR,
	harness,
	issue,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

test("a blocker other than a built-in one must declare one wait condition", () => {
	const run = harness();
	try {
		const open = [
			"blocker",
			"open",
			"relay-501",
			"--agent",
			"main",
			"--issue",
			"501",
		];
		assert.match(
			run.rejects(...open),
			/STATE_WAIT_INVALID: relay-501 需要 --wait pr:<n>\|deployed:<production\|p1-p5>:<PR>\|issue:<n>\|blocker:<key>\|event/,
		);
		assert.match(
			run.rejects(...open, "--wait", "pr:abc"),
			/STATE_WAIT_INVALID/,
		);
		assert.match(
			run.rejects(...open, "--wait", "event"),
			/event 需要 --conclusion/,
		);
		assert.match(
			run.rejects(...open, "--wait", "blocker:missing-501"),
			/STATE_WAIT_BLOCKER_MISSING: 没有卡点 missing-501；可选 --wait pr:<n>\|deployed:<production\|p1-p5>:<PR>\|issue:<n>\|blocker:<key>\|event/,
		);
		assert.match(
			run.rejects(
				...open,
				"--wait",
				"pr:57",
				"--check-at",
				"2026-12-08T00:00:00Z",
			),
			/STATE_CHECK_AT_UNUSED/,
		);
		assert.match(
			run.rejects(
				"blocker",
				"open",
				"pr-60",
				"--agent",
				"reviewer",
				"--wait",
				"pr:60",
			),
			/STATE_WAIT_BUILTIN/,
		);
		run.state(...open, "--wait", "issue:502");
		assert.deepEqual(run.blocker("relay-501").wait, {
			kind: "issue",
			issue: 502,
		});
		assert.equal(run.blocker("relay-501").status, "waiting");
		// Declaring again replaces the condition and keeps every waiter.
		run.state(
			"blocker",
			"open",
			"relay-501",
			"--agent",
			"main",
			"--issue",
			"503",
			"--wait",
			"pr:57",
		);
		assert.deepEqual(run.blocker("relay-501").wait, { kind: "pr", pr: 57 });
		assert.deepEqual(run.blocker("relay-501").waiting, [501, 503]);
		run.state(
			...["blocker", "open", "sample-504", "--agent", "main", "--issue", "504"],
			...["--wait", "event", "--conclusion", "生产出现符合条件的样本"],
			...["--check-at", "2026-12-08T09:00:00+08:00"],
		);
		assert.deepEqual(run.blocker("sample-504").wait, { kind: "event" });
		assert.equal(run.blocker("sample-504").checkAt, "2026-12-08T01:00:00Z");
		assert.equal(
			run.blocker("sample-504").conclusion,
			"生产出现符合条件的样本",
		);
	} finally {
		run.close();
	}
});

test("pr, issue and blocker wait conditions are resolved by the patrol once met, and wake their waiters", async () => {
	const open = (number, fields = {}) => ({
		repository: { branchProtectionRules: { nodes: [] } },
		pullRequest: {
			number,
			state: "OPEN",
			isDraft: true,
			baseRefName: "main",
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
			commits: { nodes: [] },
			reviewThreads: { nodes: [] },
			...fields,
		},
	});
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		prs: {
			57: { repository: {}, pullRequest: { number: 57, state: "MERGED" } },
			58: open(58),
		},
		closed: [520],
	});
	const declare = (key, wait) =>
		run.state(
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			"511",
			"--wait",
			wait,
		);
	try {
		run.state("own", "511", "--session", OWNER);
		declare("relay-511", "pr:57");
		declare("issue-511", "issue:520");
		declare("chain-511", "blocker:relay-511");
		declare("draft-511", "pr:58");
		declare("open-511", "issue:521");
		const now = new Date();
		const first = await run.round(now);
		assert.deepEqual(first.errors, []);
		assert.deepEqual(
			first.resolutions.map((item) => [item.key, item.conclusion]),
			[
				["issue-511", "巡检：Issue #520 已关闭"],
				["relay-511", "巡检：PR #57 已 MERGED"],
			],
		);
		// The blocker waiting on relay-511 follows in the next round.
		const second = await run.round(new Date(now.getTime() + 60_000));
		assert.deepEqual(
			second.resolutions.map((item) => item.key),
			["chain-511"],
		);
		for (const key of ["draft-511", "open-511"])
			assert.equal(run.blocker(key).status, "waiting");
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.text.match(/卡点 (\S+) 已解除/)[1]),
			["issue-511", "relay-511", "chain-511"],
		);
		// One content-free wake-up for the stopped owner.
		assert.equal(run.codex.queued.length, 1);
		assert.equal(run.wakes(OWNER).length, 1);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("a person's task or an event wakes its owner at the check time, at most once a day", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		const now = new Date();
		const at = (hours) => new Date(now.getTime() + hours * HOUR);
		run.state("own", "531", "--session", OWNER);
		run.state("own", "532", "--session", OWNER);
		run.state(
			...["blocker", "open", "sample-531", "--agent", "main", "--issue", "531"],
			...["--wait", "event", "--conclusion", "生产出现符合条件的样本"],
		);
		run.state(
			...["blocker", "open", "human-532", "--agent", "main", "--issue", "532"],
			...["--who", "user", "--action", "在 Chrome 里点一次轮换并接收"],
			...["--reason", "identity", "--check-at", at(2).toISOString()],
			...ASK_ARGS,
		);
		const checked = [];
		for (const hours of [1, 3, 4, 25, 26.5, 27.5]) {
			await run.round(at(hours));
			checked.push(
				run
					.read(OWNER, at(hours))
					.map((item) => item.text.match(/卡点 (\S+) 到了复查时间/)?.[1]),
			);
		}
		// The explicit review runs once, and the natural event keeps its
		// daily fallback.
		assert.deepEqual(checked, [[], ["human-532"], [], ["sample-531"], [], []]);
		// The person's task itself reached the user in the first round, and
		// once more as a reminder a day after it was registered.
		assert.equal(run.messages.length, 2);
		assert.match(run.messages[1], /- 仍需要你：在 Chrome 里点一次轮换并接收/);
	} finally {
		run.close();
	}
});

test("complete human waits skip generic checks before a deadline or while awaiting a reply", async (t) => {
	const now = new Date(Math.floor(Date.now() / 1000) * 1000);
	const at = (hours) => new Date(now.getTime() + hours * HOUR);
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: at(-1).getTime() } },
	});
	t.after(run.close);
	run.state("own", "532", "--session", OWNER);
	const register = (key, who, reason, deadline) =>
		run.stateAt(
			now,
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			"532",
			"--who",
			who,
			"--reason",
			reason,
			"--action",
			"确认验证所需的账户信息",
			...ASK_ARGS.slice(0, -1),
			deadline === "none" ? "no" : "yes",
			"--deadline",
			deadline,
		);
	register("human-532", "user", "scope", at(48).toISOString());
	register("human-533", "user", "identity", "none");
	register("human-534", "账户维护方", "external", at(48).toISOString());
	const legacy = {
		...run.blocker("human-533"),
		key: "human-535",
		checkAt: at(24).toISOString(),
	};
	delete legacy.reviewRegistration;
	delete legacy.deadlineRegistration;
	writeFileSync(
		join(run.dir, "blockers", "human-535.json"),
		JSON.stringify(legacy),
	);
	await run.round(now);
	await run.round(at(23));
	assert.deepEqual(run.read(OWNER), []);
	await run.round(at(24));
	const legacyReview = run.read(OWNER, at(24));
	assert.equal(legacyReview.length, 1);
	assert.match(legacyReview[0].text, /human-535.*到了复查时间/);
	assert.match(run.messages.at(-1), /仍需要你/);
	await run.round(at(48));
	const due = run.read(OWNER, at(48));
	assert.equal(due.length, 1);
	assert.match(due[0].text, /human-532.*已到答复期限/);
	run.stateAt(
		at(49),
		"answer",
		"human-532",
		"同意，继续验证",
		"--from",
		"user",
	);
	assert.ok(
		run.read(OWNER).some((notice) => notice.text.includes("同意，继续验证")),
	);
	await run.round(at(96));
	assert.deepEqual(run.read(OWNER), []);
});

test("repeating the same human ask keeps its review and answer deadline", async (t) => {
	for (const fixedDeadline of [false, true]) {
		await t.test(
			fixedDeadline ? "fixed deadline" : "no deadline",
			async (t) => {
				const now = new Date(Math.floor(Date.now() / 1000) * 1000);
				const at = (hours) => new Date(now.getTime() + hours * HOUR);
				const run = harness({
					sessions: { [OWNER]: { mtimeMs: now.getTime() } },
				});
				t.after(run.close);
				for (const number of ["532", "533"])
					run.stateAt(now, "own", number, "--session", OWNER);
				const register = (hour, number, ...timing) =>
					run.stateAt(
						at(hour),
						"blocker",
						"open",
						"human-532",
						"--agent",
						"main",
						"--issue",
						number,
						"--who",
						"user",
						"--reason",
						"scope",
						"--action",
						"确认是否沿用现有账户",
						...ASK_ARGS.slice(0, -1),
						"yes",
						...timing,
					);
				register(
					0,
					"532",
					"--check-at",
					at(3).toISOString(),
					"--deadline",
					fixedDeadline ? at(72).toISOString() : "none",
				);
				const original = run.blocker("human-532");
				await run.round(now);
				register(1, "532");
				register(1, "533");
				const repeated = run.blocker("human-532");
				assert.deepEqual(repeated, { ...original, waiting: [532, 533] });
				await run.round(at(3));
				assert.deepEqual(
					run.read(OWNER, at(3)).map((notice) => notice.issues),
					[[532, 533]],
				);
				await run.round(at(25));
				assert.deepEqual(run.read(OWNER), []);
				await run.round(at(72));
				const expiry = run.read(OWNER, at(72));
				assert.equal(expiry.length, Number(fixedDeadline));
				if (fixedDeadline) assert.match(expiry[0].text, /已到答复期限/);

				register(73, "532", "--deadline", at(76).toISOString());
				assert.equal(run.blocker("human-532").checkAt, original.checkAt);
				register(73, "532", "--check-at", at(74).toISOString());
				await run.round(at(74));
				assert.match(run.read(OWNER, at(74))[0].text, /到了复查时间/);
				await run.round(at(76));
				assert.match(run.read(OWNER, at(76))[0].text, /已到答复期限/);
			},
		);
	}
});

function personCheckFixture(t) {
	const now = new Date(Math.floor(Date.now() / 1000) * 1000);
	const at = (hours) => new Date(now.getTime() + hours * HOUR);
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: now.getTime() },
			[OTHER]: { mtimeMs: now.getTime() },
		},
		issues: { 532: issue(OWNER), 533: issue(OWNER) },
	};
	const run = harness(world);
	t.after(run.close);
	for (const number of ["532", "533"])
		run.stateAt(now, "own", number, "--session", OWNER);
	const register = (hour, number, action, reason, ...timing) =>
		run.stateAt(
			at(hour),
			"blocker",
			"open",
			"human-532",
			"--agent",
			"main",
			"--issue",
			number,
			"--who",
			"user",
			"--reason",
			reason,
			"--action",
			action,
			...ASK_ARGS.slice(0, -1),
			"yes",
			...timing,
		);
	const scope = (hour, number, ...timing) =>
		register(hour, number, "确认是否沿用现有验证账户", "scope", ...timing);
	const read = (hour, session = OWNER) =>
		takeNotices(session, { dir: run.dir, now: at(hour) });
	return { ...run, at, world, register, scope, read };
}

test("an unread default-action notice is withdrawn when its deadline is canceled or rescheduled", async (t) => {
	for (const update of ["canceled", "rescheduled", "answered"]) {
		await t.test(update, async (t) => {
			const run = personCheckFixture(t);
			const { at } = run;
			run.scope(
				0,
				"532",
				"--check-at",
				at(3).toISOString(),
				"--deadline",
				at(4).toISOString(),
			);
			await run.round(at(3));
			assert.match(run.read(3)[0].text, /到了复查时间/);
			await run.round(at(4));
			assert.match(run.notices(OWNER)[0].text, /按推荐执行/);
			if (update === "answered")
				run.stateAt(
					at(5),
					"answer",
					"human-532",
					"沿用现有账户",
					"--from",
					"user",
				);
			else
				run.scope(
					5,
					"532",
					"--deadline",
					update === "rescheduled" ? at(72).toISOString() : "none",
				);
			assert.ok(
				peekNotices(OWNER, { dir: run.dir, now: at(5) }).every(
					(n) => !n.text.includes("按推荐执行"),
				),
			);
			await run.round(at(6));
			assert.ok(
				run.read(6).every((notice) => !notice.text.includes("按推荐执行")),
			);
			await run.round(at(72));
			const due = run.read(72);
			assert.equal(due.length, Number(update === "rescheduled"));
			if (update === "rescheduled") assert.match(due[0].text, /按推荐执行/);
		});
	}
});

test("a shared human review keeps an earlier unread issue through handoff without replaying reads", async (t) => {
	for (const alreadyRead of [false, true]) {
		await t.test(alreadyRead ? "read" : "unread", async (t) => {
			const run = personCheckFixture(t);
			const { at } = run;
			run.scope(
				0,
				"532",
				"--check-at",
				at(3).toISOString(),
				"--deadline",
				"none",
			);
			await run.round(at(3));
			const first = run.notices(OWNER)[0];
			if (alreadyRead) assert.deepEqual(run.read(3)[0].issues, [532]);
			run.scope(4, "533");
			await run.round(at(4));
			run.world.issues[532] = issue(OWNER, OTHER);
			run.stateAt(at(5), "own", "532", "--session", OTHER, "--force");
			const [second] = run.read(5);
			assert.deepEqual(second.issues, [533]);
			const moved = run.read(5, OTHER);
			assert.equal(moved.length, Number(!alreadyRead));
			if (!alreadyRead) {
				assert.deepEqual(moved[0].issues, [532]);
				assert.equal(moved[0].expiresAt, first.expiresAt);
			}
			await run.round(at(6));
			assert.deepEqual(run.read(6), []);
			assert.deepEqual(run.read(6, OTHER), []);
		});
	}
});

test("partial handoff keeps shared review and deadline notices scoped to each owner", async (t) => {
	for (const trigger of ["review", "deadline"]) {
		for (const joinLate of [false, true]) {
			await t.test(
				`${trigger}, ${joinLate ? "late join" : "same batch"}`,
				async (t) => {
					const run = personCheckFixture(t);
					const { at } = run;
					run.scope(
						0,
						"532",
						"--deadline",
						trigger === "deadline" ? at(3).toISOString() : "none",
						...(trigger === "review"
							? ["--check-at", at(3).toISOString()]
							: []),
					);
					if (!joinLate) run.scope(2, "533");
					await run.round(at(3));
					const [first] = run.notices(OWNER);
					if (joinLate) {
						run.scope(4, "533");
						await run.round(at(4));
					}
					run.world.issues[532] = issue(OWNER, OTHER);
					run.stateAt(at(5), "own", "532", "--session", OTHER, "--force");
					for (const [session, ownIssue, otherIssue] of [
						[OTHER, 532, 533],
						[OWNER, 533, 532],
					]) {
						const [notice] = run.read(5, session);
						assert.deepEqual(notice.issues, [ownIssue]);
						assert.ok(notice.text.includes(`#${ownIssue}`));
						assert.ok(!notice.text.includes(`#${otherIssue}`));
						if (trigger === "deadline")
							assert.ok(notice.text.includes(`--from ${session}`));
						if (!joinLate || session === OTHER)
							assert.equal(notice.expiresAt, first.expiresAt);
					}
				},
			);
		}
	}
});

test("a different human ask can use the previous ask's explicit review time", async (t) => {
	for (const reopen of [false, true]) {
		await t.test(reopen ? "reopened" : "replaced", async (t) => {
			const run = personCheckFixture(t);
			const { at } = run;
			run.scope(
				0,
				"532",
				"--check-at",
				at(3).toISOString(),
				"--deadline",
				"none",
			);
			await run.round(at(3));
			assert.match(run.read(3)[0].text, /沿用现有验证账户/);
			if (reopen)
				run.stateAt(at(4), "blocker", "update", "human-532", "resolved");
			run.register(
				4,
				"532",
				"在登录页完成企业身份确认",
				"identity",
				"--check-at",
				at(3).toISOString(),
				"--deadline",
				"none",
			);
			await run.round(at(4));
			assert.match(run.read(4)[0].text, /在登录页完成企业身份确认/);
			await run.round(at(5));
			assert.deepEqual(run.read(5), []);
		});
	}
});

test("changing one human schedule preserves and transfers the other legacy notice", async (t) => {
	for (const [trigger, action] of [
		["review", "receipt migrated"],
		["review", "receipt still legacy"],
		["review", "already read"],
		["review", "review itself changed"],
		["deadline", "receipt still legacy"],
	]) {
		await t.test(`${trigger}, ${action}`, async (t) => {
			const run = personCheckFixture(t);
			const { at } = run;
			run.scope(
				0,
				"532",
				"--check-at",
				at(trigger === "review" ? 3 : 24).toISOString(),
				"--deadline",
				at(trigger === "review" ? 72 : 3).toISOString(),
			);
			const legacy = run.blocker("human-532");
			delete legacy.reviewRegistration;
			delete legacy.deadlineRegistration;
			delete legacy.checkAtExplicit;
			writeFileSync(
				join(run.dir, "blockers", "human-532.json"),
				JSON.stringify(legacy),
			);
			const delivered = at(3).toISOString();
			mkdirSync(join(run.dir, "patrol"));
			writeFileSync(
				join(run.dir, "patrol", "woken.json"),
				JSON.stringify({
					[`check:human-532|${OWNER}|532|${delivered}`]: delivered,
				}),
			);
			mkdirSync(join(run.dir, "notices"));
			const expiresAt = at(27).toISOString();
			writeFileSync(
				join(run.dir, "notices", `${OWNER}.json`),
				JSON.stringify([
					{
						key: "check-human-532",
						state: "check",
						text: "旧通知",
						issues: [532],
						at: delivered,
						expiresAt,
					},
				]),
			);
			if (action === "receipt migrated") await run.round(at(4));
			if (action === "already read")
				assert.equal(run.read(3.5)[0].personCheck.kind, "review");
			const changedReview = action === "review itself changed";
			run.scope(
				5,
				"532",
				trigger === "review" && !changedReview ? "--deadline" : "--check-at",
				at(trigger === "review" && !changedReview ? 80 : 48).toISOString(),
			);
			const expected = action === "already read" || changedReview ? 0 : 1;
			const retained = peekNotices(OWNER, { dir: run.dir, now: at(5) });
			assert.equal(retained.length, expected);
			if (expected) {
				assert.equal(retained[0].personCheck.kind, trigger);
				assert.equal(retained[0].expiresAt, expiresAt);
			}
			run.world.issues[532] = issue(OWNER, OTHER);
			run.stateAt(at(5), "own", "532", "--session", OTHER, "--force");
			await run.round(at(5.5));
			assert.deepEqual(run.read(5.5), []);
			const transferred = run.read(5.5, OTHER);
			assert.equal(transferred.length, expected);
			if (expected) {
				assert.equal(transferred[0].personCheck.kind, trigger);
				assert.equal(transferred[0].expiresAt, expiresAt);
				assert.ok(!transferred[0].text.includes(OWNER));
			}
			await run.round(at(26));
			assert.deepEqual(run.read(26, OTHER), []);
		});
	}
});

test("a handoff during deadline publication records delivery only for Issues actually written", async (t) => {
	const run = personCheckFixture(t);
	const { at } = run;
	run.scope(0, "532", "--deadline", at(3).toISOString());
	run.scope(0, "533");
	await run.round(at(0));
	let handedOff = false;
	run.world.notify = () => {
		if (!handedOff) {
			handedOff = true;
			run.world.issues[532] = issue(OWNER, OTHER);
			run.stateAt(at(3), "own", "532", "--session", OTHER, "--force");
		}
		return true;
	};
	await run.round(at(3));
	assert.ok(handedOff);
	assert.deepEqual(
		run.read(3).map((notice) => notice.issues),
		[[533]],
	);
	assert.deepEqual(run.read(3, OTHER), []);
	await run.round(at(4));
	const [received] = run.read(4, OTHER);
	assert.deepEqual(received.issues, [532]);
	assert.match(received.text, /按推荐执行/);
	assert.deepEqual(run.read(4), []);
	await run.round(at(5));
	assert.deepEqual(run.read(5, OTHER), []);
});

test("an unread legacy human review survives handoff without replay and a new review still runs", async (t) => {
	const now = new Date(Math.floor(Date.now() / 1000) * 1000);
	const at = (hours) => new Date(now.getTime() + hours * HOUR);
	const world = {
		sessions: {
			[OWNER]: { mtimeMs: now.getTime() },
			[OTHER]: { mtimeMs: now.getTime() },
		},
		issues: { 532: issue(OWNER) },
	};
	const run = harness(world);
	t.after(run.close);
	run.stateAt(now, "own", "532", "--session", OWNER);
	const open = [
		"blocker",
		"open",
		"human-532",
		"--agent",
		"main",
		"--issue",
		"532",
		"--who",
		"user",
		"--reason",
		"identity",
		"--action",
		"确认验证所需的账户信息",
		...ASK_ARGS,
	];
	run.stateAt(now, ...open);
	const legacy = { ...run.blocker("human-532"), checkAt: at(24).toISOString() };
	delete legacy.checkAtExplicit;
	delete legacy.reviewRegistration;
	delete legacy.deadlineRegistration;
	writeFileSync(
		join(run.dir, "blockers", "human-532.json"),
		JSON.stringify(legacy),
	);
	mkdirSync(join(run.dir, "patrol"));
	const delivered = at(24).toISOString();
	writeFileSync(
		join(run.dir, "patrol", "woken.json"),
		JSON.stringify({
			[`check:human-532|${OWNER}|532|${delivered}`]: delivered,
		}),
	);
	mkdirSync(join(run.dir, "notices"));
	writeFileSync(
		join(run.dir, "notices", `${OWNER}.json`),
		JSON.stringify([
			{
				key: "check-human-532",
				state: "check",
				text: "旧复查",
				issues: [532],
				at: delivered,
				expiresAt: at(48).toISOString(),
			},
		]),
	);
	world.issues[532] = issue(OWNER, OTHER);
	run.stateAt(at(25), "own", "532", "--session", OTHER, "--force");
	assert.deepEqual((await run.round(at(25))).wakes, []);
	const [moved] = run.read(OTHER, at(25));
	assert.match(moved.text, /human-532 到了复查时间/);
	assert.equal(moved.expiresAt, at(48).toISOString());
	assert.deepEqual((await run.round(at(73))).wakes, []);

	run.stateAt(at(74), ...open, "--check-at", at(75).toISOString());
	assert.deepEqual((await run.round(at(74))).wakes, []);
	assert.deepEqual((await run.round(at(75))).wakes, [{ session: OTHER }]);
	assert.match(run.read(OTHER, at(75))[0].text, /到了复查时间/);
	assert.deepEqual((await run.round(at(101))).wakes, []);
});

// #5445: deliver re-declares a timed blocker with a later check time after
// each check; the owner is woken again at that time, not a day later.
test("a timed blocker declared again with a later check time wakes its owner again at that time", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		const now = new Date();
		const at = (minutes) => new Date(now.getTime() + minutes * 60_000);
		run.state("own", "5423", "--session", OWNER);
		const declare = (minutes) =>
			run.state(
				...["blocker", "open", "ci-5426", "--agent", "main", "--issue", "5423"],
				...["--wait", "event", "--conclusion", "CI 跑完"],
				...["--check-at", at(minutes).toISOString()],
			);
		declare(20);
		const woken = [];
		const round = async (minutes) => {
			await run.round(at(minutes));
			woken.push(
				run
					.read(OWNER)
					.filter((item) => item.text.includes("卡点 ci-5426 到了复查时间"))
					.length,
			);
		};
		await round(25); // due at +20: woken
		declare(45); // the owner checked and asks again for +45
		await round(30); // not due yet
		await round(50); // due at +45: woken again
		await round(65); // same check time, already woken
		assert.deepEqual(woken, [1, 0, 1, 0]);
	} finally {
		run.close();
	}
});

test("a blocker without a wait condition goes back to its owner once a day, never to the user", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
	});
	try {
		run.state("own", "541", "--session", OWNER);
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "sdk-codex-tools.json"),
			JSON.stringify({
				key: "sdk-codex-tools",
				kind: "global",
				status: "located",
				investigator: "root",
				claimedAt: "2026-12-02T08:01:41Z",
				conclusion: "等上游注册动态工具",
				waiting: [541],
			}),
		);
		// Rounds at 01:00 and 02:00 UTC one day, then 01:00 the next.
		const day = new Date();
		day.setUTCHours(25, 0, 0, 0);
		const texts = [];
		for (const hours of [0, 1, 24]) {
			await run.round(new Date(day.getTime() + hours * HOUR));
			texts.push(...run.read(OWNER).map((item) => item.text));
		}
		assert.deepEqual(run.messages, []);
		assert.equal(texts.length, 2);
		assert.match(
			texts[0],
			/卡点 sdk-codex-tools 没有等待条件.*--wait pr:<n>\|deployed:<production\|p1-p5>:<PR>\|issue:<n>\|blocker:<key>\|event/,
		);
		assert.equal(run.blocker("sdk-codex-tools").status, "located");
	} finally {
		run.close();
	}
});

test("a deployed wait condition names a deploy target and a PR", () => {
	const run = harness();
	try {
		const open = [
			"blocker",
			"open",
			"accept-801",
			"--agent",
			"main",
			"--issue",
			"801",
		];
		run.state(...open, "--wait", "deployed:p1:57");
		assert.deepEqual(run.blocker("accept-801").wait, {
			kind: "deployed",
			target: "p1",
			pr: 57,
		});
		for (const wait of [
			"deployed:staging:57",
			"deployed:p1:x",
			"deployed:p6:57",
			"deployed:p1",
		])
			assert.match(run.rejects(...open, "--wait", wait), /STATE_WAIT_INVALID/);
	} finally {
		run.close();
	}
});

test("a deployed wait condition is met only when the last deploy's receipt contains the PR's merge commit", async () => {
	const source = "5".repeat(40);
	const merge = (digit) => digit.repeat(40);
	const deployed = (fields) => ({
		target: "p1",
		status: "idle",
		active: [],
		lastWrite: { run: 90, conclusion: "success" },
		findings: [],
		deployed: fields,
	});
	const world = {
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		merges: { 57: merge("a"), 58: merge("b") },
		histories: { [source]: [merge("a")] },
		deploy: {
			p1: deployed({
				run: 90,
				version: null,
				sourceSha: source,
				receipt: "release-candidate-p1-1",
			}),
			production: deployed({
				run: 91,
				unknown: "运行 91 没有 deploy-apply-receipt-1",
			}),
			// Only an accept has succeeded on p2: nothing is deployed.
			p2: {
				...deployed(null),
				target: "p2",
				lastWrite: { run: 92, command: "accept", conclusion: "success" },
			},
			// p3 was destroyed after its last deploy, so no source is named (#5348).
			p3: {
				...deployed({ run: 93, destroyed: true }),
				target: "p3",
				lastWrite: { run: 93, conclusion: "success" },
			},
		},
	};
	const run = harness(world);
	const declare = (key, wait) =>
		run.state(
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			"801",
			"--wait",
			wait,
		);
	try {
		run.state("own", "801", "--session", OWNER);
		declare("p1-has-57", "deployed:p1:57");
		declare("p1-lacks-58", "deployed:p1:58");
		declare("p1-unmerged-59", "deployed:p1:59");
		declare("production-unknown-57", "deployed:production:57");
		declare("p2-accept-only-57", "deployed:p2:57");
		declare("p3-destroyed-57", "deployed:p3:57");
		const report = await run.round();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(
			report.resolutions.map(({ key, conclusion }) => ({ key, conclusion })),
			[
				{
					key: "p1-has-57",
					conclusion: `巡检：PR #57 已部署到 p1（运行 90，源提交 ${source.slice(0, 12)}）`,
				},
			],
		);
		for (const key of [
			"p1-lacks-58",
			"p1-unmerged-59",
			"production-unknown-57",
			"p2-accept-only-57",
			"p3-destroyed-57",
		])
			assert.equal(run.blocker(key).status, "waiting");
		assert.deepEqual(
			run.notices(OWNER).map((item) => item.text.match(/卡点 (\S+) 已解除/)[1]),
			["p1-has-57"],
		);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

test("a blocker declared again within the second the patrol read it keeps its new condition", async () => {
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		closed: [611],
	});
	try {
		run.state("own", "610", "--session", OWNER);
		// Both registrations fall within one second, so they share updatedAt.
		// state.mjs reads the clock itself; openBlocker takes it as an argument.
		const second = Math.floor(Date.now() / 1000) * 1000;
		const declare = (issue, ms) =>
			openBlocker("relay-610", {
				agent: "main",
				issue: 610,
				wait: `issue:${issue}`,
				dir: run.dir,
				now: new Date(second + ms),
			});
		declare(611, 100);
		// The round reads the blocker waiting on the closed #611; the session
		// then declares it again on the open #612 before the round writes.
		const issues = run.github.issues;
		run.github.issues = (numbers) => {
			declare(612, 900);
			return issues(numbers);
		};
		const report = await run.round(new Date(second + 950));
		run.github.issues = issues;
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.resolutions, []);
		assert.equal(run.blocker("relay-610").status, "waiting");
		assert.deepEqual(run.blocker("relay-610").wait, {
			kind: "issue",
			issue: 612,
		});
		assert.deepEqual(run.codex.queued, []);
		// The next round checks #612, which is still open.
		await run.round(new Date(second + 60_000));
		assert.equal(run.blocker("relay-610").status, "waiting");
		assert.deepEqual(run.codex.queued, []);
		assert.deepEqual(run.messages, []);
	} finally {
		run.close();
	}
});

// Every GitHub read of a round in call order, with what it was called with.
function countReads(run) {
	const calls = [];
	for (const method of Object.keys(run.github)) {
		const read = run.github[method];
		run.github[method] = (...args) => {
			calls.push(`${method}(${args.join(",")})`);
			return read(...args);
		};
	}
	return calls;
}

test("a wait read is sent once per round, even when it fails", async () => {
	const source = "5".repeat(40);
	const draft = {
		repository: {},
		pullRequest: {
			number: 622,
			state: "OPEN",
			isDraft: true,
			baseRefName: "main",
			mergeable: "MERGEABLE",
			mergeStateStatus: "BLOCKED",
			commits: { nodes: [] },
			reviewThreads: { nodes: [] },
		},
	};
	const deployed = (target) => ({
		target,
		status: "idle",
		active: [],
		lastWrite: { run: 90, conclusion: "success" },
		findings: [],
		deployed: { run: 90, version: null, sourceSha: source, receipt: "r" },
	});
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
		prs: { 622: draft },
		deploy: { p1: deployed("p1"), p2: deployed("p2") },
	});
	const missing = () => {
		throw Object.assign(new Error("Command failed: gh api"), {
			stderr: "HTTP 404: Not Found",
		});
	};
	const pullRequest = run.github.pullRequest;
	run.github.pullRequest = (number) =>
		number === 620 ? missing() : pullRequest(number);
	run.github.mergeCommit = missing;
	const calls = countReads(run);
	const declare = (key, wait) =>
		run.state(
			...["blocker", "open", key, "--agent", "main", "--issue", "620"],
			...["--wait", wait],
		);
	try {
		run.state("own", "620", "--session", OWNER);
		declare("relay-a-620", "pr:620");
		declare("relay-b-620", "pr:620");
		declare("draft-a-622", "pr:622");
		declare("draft-b-622", "pr:622");
		declare("p1-621", "deployed:p1:621");
		declare("p2-621", "deployed:p2:621");
		const report = await run.round();
		const reads = calls.filter(
			(call) => !/^(status|pulls|issues)\(/.test(call),
		);
		assert.deepEqual(
			reads.filter((call) => call.startsWith("pullRequest")).sort(),
			["pullRequest(620)", "pullRequest(622)"],
		);
		assert.deepEqual(
			reads.filter((call) => call.startsWith("mergeCommit")),
			["mergeCommit(621)"],
		);
		// Each blocker whose read failed reports it and keeps waiting.
		assert.deepEqual(report.errors.map((error) => error.split(":")[0]).sort(), [
			"p1-621",
			"p2-621",
			"relay-a-620",
			"relay-b-620",
		]);
		for (const error of report.errors) assert.match(error, /Command failed/);
		assert.deepEqual(report.resolutions, []);
		for (const key of [
			"relay-a-620",
			"relay-b-620",
			"draft-a-622",
			"draft-b-622",
			"p1-621",
			"p2-621",
		])
			assert.equal(run.blocker(key).status, "waiting");
	} finally {
		run.close();
	}
});

test("after a GitHub read returns 401 or an exhausted quota, the round sends no further read", async () => {
	const source = "5".repeat(40);
	for (const stderr of [
		"HTTP 401: Bad credentials (https://api.github.com/graphql)",
		"HTTP 403: API rate limit exceeded for user ID 1.",
	]) {
		const run = harness({
			sessions: { [OWNER]: { mtimeMs: Date.now() - HOUR } },
			prs: {
				57: { repository: {}, pullRequest: { number: 57, state: "MERGED" } },
				58: { repository: {}, pullRequest: { number: 58, state: "MERGED" } },
			},
			merges: { 59: "a".repeat(40) },
			histories: { [source]: ["a".repeat(40)] },
			deploy: {
				p1: {
					target: "p1",
					status: "idle",
					active: [],
					lastWrite: { run: 90, conclusion: "success" },
					findings: [],
					deployed: { run: 90, version: null, sourceSha: source, receipt: "r" },
				},
			},
		});
		// Whichever wait read comes first in the round fails.
		let failed = null;
		for (const method of [
			"pullRequest",
			"deployStatus",
			"mergeCommit",
			"includes",
		]) {
			const read = run.github[method];
			run.github[method] = (...args) => {
				if (failed) return read(...args);
				failed = `${method}(${args.join(",")})`;
				throw Object.assign(new Error("Command failed: gh api"), { stderr });
			};
		}
		const calls = countReads(run);
		const declare = (key, wait) =>
			run.state(
				...["blocker", "open", key, "--agent", "main", "--issue", "630"],
				...["--wait", wait],
			);
		try {
			run.state("own", "630", "--session", OWNER);
			declare("relay-57", "pr:57");
			declare("relay-58", "pr:58");
			declare("p1-59", "deployed:p1:59");
			const report = await run.round();
			assert.equal(calls.at(-1), failed, `${stderr}: ${calls.join(" ")}`);
			assert.deepEqual(report.resolutions, []);
			for (const key of ["relay-57", "relay-58", "p1-59"])
				assert.equal(run.blocker(key).status, "waiting");
			// The failed read and each read the round did not send are reported.
			assert.equal(report.errors.length, 3);
			assert.equal(
				report.errors.filter((error) =>
					error.includes(`GitHub 读取本轮已停止：${stderr}`),
				).length,
				2,
			);
			// The stop holds for one round only.
			const next = await run.round(new Date(Date.now() + 60_000));
			assert.deepEqual(next.errors, []);
			assert.deepEqual(next.resolutions.map((item) => item.key).sort(), [
				"p1-59",
				"relay-57",
				"relay-58",
			]);
		} finally {
			run.close();
		}
	}
});
