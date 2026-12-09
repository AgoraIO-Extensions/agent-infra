import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	markTakeover,
	TAKEOVER_GRACE_MINUTES,
} from "../scripts/dev-agents/patrol.mjs";
import {
	addNotice,
	peekNotices,
	renewLease,
} from "../scripts/dev-agents/state.mjs";
import {
	HOUR,
	harness,
	IDLER,
	issue,
	KEEPER,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

// The thread the heartbeat opens to take OWNER's Issue over.
const REPLACEMENT = "77777777-7777-4777-8777-777777777777";

const requests = (dir) =>
	Object.fromEntries(
		["takeover-waiting.json", "takeover.json"].flatMap((name) => {
			const path = join(dir, "patrol", name);
			return existsSync(path)
				? Object.entries(JSON.parse(readFileSync(path, "utf8")))
				: [];
		}),
	);

// #5317, replaying #4666 on 2026-12-07: its owner had run no turn since the
// evening before while five main sessions queued messages for it (they had
// handed it the production release), and nobody took it over because it was
// neither archived nor gone.
test("an owner whose lease expired with notices unread for two hours is taken over, and the replacement gets the notices", async () => {
	const start = Date.now() - 4 * HOUR;
	const at = (hours) => new Date(start + hours * HOUR);
	const round = at(3);
	const run = harness({
		sessions: {
			[OWNER]: { mtimeMs: start },
			[KEEPER]: { mtimeMs: start },
			[IDLER]: { mtimeMs: start },
			[OTHER]: { mtimeMs: start },
			[REPLACEMENT]: { mtimeMs: round.getTime() },
		},
		objectives: { [OWNER]: "推进 #4666 的生产发布直到关闭" },
		issues: { 4666: issue(OWNER) },
	});
	try {
		run.state("own", "4666", "--session", OWNER);
		run.state("own", "4667", "--session", KEEPER);
		run.state("own", "4668", "--session", IDLER);
		run.state("own", "4669", "--session", OTHER);
		// OWNER, IDLER and OTHER last ran a hook at the start, so their leases
		// have expired by the round; KEEPER's is fresh.
		for (const session of [OWNER, IDLER, OTHER])
			renewLease(session, { dir: run.dir, now: at(0) });
		renewLease(KEEPER, { dir: run.dir, now: at(2.5) });
		const notify = (session, sender, hours) =>
			addNotice(
				session,
				{
					key: `notify|${sender}|#4666`,
					state: "notify",
					text: `[来自会话 ${sender}，关于 #4666] 生产发布交给你，不启动第二个写入者`,
				},
				{ dir: run.dir, now: at(hours) },
			);
		// Five senders wrote to OWNER and KEEPER three hours before the
		// round; IDLER's one notice is half an hour old (an hour and a half
		// at the last round); OTHER has none.
		for (const sender of ["s1", "s2", "s3", "s4", "s5"]) {
			notify(OWNER, sender, 0);
			notify(KEEPER, sender, 0);
		}
		notify(IDLER, "s1", 2.5);
		await run.round(round);
		assert.deepEqual(Object.keys(requests(run.dir)), [OWNER]);
		assert.equal(requests(run.dir)[OWNER].reason, "backlog");
		// After the grace period the request is listed for the heartbeat; its
		// prompt says why and lists the backlog.
		await run.round(
			new Date(round.getTime() + (TAKEOVER_GRACE_MINUTES + 1) * 60_000),
		);
		const request = run.takeover()[OWNER];
		assert.deepEqual(request.issues, [4666]);
		assert.match(request.prompt, /租约已过期.*且有超过 2 小时未读的通知/);
		assert.match(request.prompt, /原会话有 5 条积压的未读通知/);
		for (const sender of ["s1", "s2", "s3", "s4", "s5"])
			assert.match(
				request.prompt,
				new RegExp(`来自会话 ${sender}，关于 #4666`),
			);
		assert.match(request.prompt, /推进 #4666 的生产发布直到关闭/);
		// The heartbeat opens the replacement, which claims #4666; the next
		// round completes the request and hands it OWNER's notices.
		markTakeover(OWNER, REPLACEMENT, { dir: run.dir });
		run.github.issues = (numbers) =>
			new Map(
				numbers.map((number) => [
					number,
					number === 4666
						? issue(OWNER, REPLACEMENT)
						: { open: true, type: "Issue" },
				]),
			);
		run.state("own", "4666", "--session", REPLACEMENT, "--force");
		// The first transfer fails (the replacement's notice file is
		// unreadable): the notices stay with OWNER and the next round retries.
		const target = join(run.dir, "notices", `${REPLACEMENT}.json`);
		mkdirSync(join(run.dir, "notices"), { recursive: true });
		writeFileSync(target, "{");
		const failed = await run.round(new Date(round.getTime() + HOUR));
		assert.match(failed.errors.join("\n"), /的通知没有转出/);
		assert.equal(peekNotices(OWNER, { dir: run.dir }).length, 5);
		rmSync(target);
		const done = await run.round(
			new Date(round.getTime() + HOUR + 15 * 60_000),
		);
		assert.deepEqual(done.errors, []);
		assert.ok(run.takeover()[OWNER].completedAt);
		assert.deepEqual(peekNotices(OWNER, { dir: run.dir }), []);
		assert.deepEqual(
			peekNotices(REPLACEMENT, { dir: run.dir })
				.filter((item) => item.key.startsWith("notify|"))
				.map((item) => item.key)
				.sort(),
			["s1", "s2", "s3", "s4", "s5"].map((sender) => `notify|${sender}|#4666`),
		);
		// KEEPER's lease is fresh, IDLER's backlog is too young and OTHER has
		// none: none of them is taken over, and their notices stay.
		assert.equal(peekNotices(KEEPER, { dir: run.dir }).length, 5);
		assert.equal(peekNotices(IDLER, { dir: run.dir }).length, 1);
		assert.deepEqual(Object.keys(requests(run.dir)), [OWNER]);
	} finally {
		run.close();
	}
});
