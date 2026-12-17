import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deliveryEvent } from "../scripts/dev-agents/delivery-event.mjs";
import { openBlocker, takeNotices } from "../scripts/dev-agents/state.mjs";
import {
	ASK_ARGS,
	HOUR,
	harness,
	issue,
	OTHER,
	OWNER,
} from "./dev-agents-patrol-harness.mjs";

const repo = "https://github.com/AgoraIO-Extensions/agent-infra";
const source = `${repo}/issues/41`;

function setup(t, overrides = {}) {
	const now = new Date();
	const world = {
		closed: [41],
		issues: { 42: issue(OWNER), 43: issue(OWNER) },
		sessions: { [OWNER]: { mtimeMs: now.getTime() - HOUR } },
		...overrides,
	};
	const h = harness(world);
	t.after(h.close);
	const event = (kind = "issue-closed", target = source, options = {}) =>
		deliveryEvent(kind, target, {
			dir: h.dir,
			github: h.github,
			codex: h.codex,
			now,
			...options,
		});
	const wait = (key, issueNumber, condition = "issue:41") =>
		h.state(
			"blocker",
			"open",
			key,
			"--agent",
			"main",
			"--issue",
			String(issueNumber),
			"--wait",
			condition,
		);
	h.state("own", "42", "--session", OWNER);
	h.state("own", "43", "--session", OWNER);
	return { ...h, world, now, event, wait };
}

test("a closed Issue resumes the open Issues with a shared explicit wait only once", async (t) => {
	const h = setup(t);
	h.wait("issue-dependency", 42);
	h.wait("issue-dependency", 43);
	h.wait("other-dependency", 42, "issue:44");

	const report = h.event();
	assert.equal(report.notices, 1);
	assert.equal(report.wakes, 1);
	assert.equal(h.blocker("issue-dependency").status, "resolved");
	assert.equal(h.blocker("other-dependency").status, "waiting");
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[42, 43]],
	);
	assert.equal(h.event().notices, 0);

	await h.round(new Date(h.now.getTime() + 1_000));
	assert.equal(h.notices(OWNER).length, 0);
	assert.equal(h.wakes(OWNER).length, 1);
	assert.deepEqual(h.messages, []);
});

test("only a verified same-repository merge resumes a PR wait", (t) => {
	const h = setup(t);
	const pull = `${repo}/pull/51`;
	const github = {
		...h.github,
		pull: () => ({ url: pull, number: 51, merged: false }),
	};
	h.wait("pull-dependency", 42, "pr:51");
	h.state("blocker", "open", "pr-51", "--agent", "main", "--issue", "43");
	assert.equal(h.event("pr-merged", pull, { github }).status, "unverified");
	assert.equal(
		h.event("pr-merged", "https://github.com/other/repo/pull/51", { github })
			.status,
		"invalid-event",
	);
	assert.equal(h.blocker("pull-dependency").status, "waiting");
	github.pull = () => ({
		url: "https://github.com/other/repo/pull/51",
		number: 51,
		merged: true,
	});
	assert.equal(h.event("pr-merged", pull, { github }).status, "unverified");
	github.pull = () => ({ url: pull, number: 51, merged: true });
	const report = h.event("pr-merged", pull, { github });
	assert.equal(report.resolved, 2);
	assert.equal(report.notices, 1);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[42, 43]],
	);
	assert.equal(h.blocker("pr-51").status, "resolved");
	assert.equal(h.wakes(OWNER).length, 1);
});

test("an explicitly resolved ordinary blocker resumes its direct dependent only", (t) => {
	const h = setup(t);
	h.wait("upstream", 42);
	h.wait("dependent", 43, "blocker:upstream");
	h.wait("indirect", 43, "blocker:dependent");
	assert.equal(h.event("blocker-resolved", "upstream").status, "unverified");
	h.state(
		"blocker",
		"update",
		"upstream",
		"resolved",
		"--conclusion",
		"已核对",
	);
	assert.equal(h.event("blocker-resolved", "upstream").resolved, 1);
	assert.equal(h.blocker("dependent").status, "resolved");
	assert.equal(h.blocker("indirect").status, "waiting");
	assert.deepEqual(
		h.notices(OWNER).map((notice) => notice.issues),
		[[43]],
	);
});

test("the command previews without writes and skips reads when nothing matches", (t) => {
	const h = setup(t);
	const command = fileURLToPath(
		new URL("../scripts/dev-agents/delivery-event.mjs", import.meta.url),
	);
	const cli = (...args) =>
		JSON.parse(
			execFileSync(process.execPath, [command, ...args], {
				env: h.env,
				encoding: "utf8",
			}),
		);
	assert.equal(cli("issue-closed", source, "--dry-run").status, "no-match");
	h.wait("issue-dependency", 42);

	const snapshot = () =>
		readdirSync(h.dir, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => [
				entry.name,
				readFileSync(join(entry.parentPath, entry.name), "utf8"),
			]);
	const before = snapshot();
	const preview = h.event("issue-closed", source, { dryRun: true });
	assert.equal(preview.resolved, 1);
	assert.equal(preview.notices, 1);
	assert.equal(preview.wakes, 0);
	assert.deepEqual(snapshot(), before);
	assert.deepEqual(h.wakes(OWNER), []);
});

test("an open, missing, wrongly typed or unreadable source keeps the wait", (t) => {
	const h = setup(t, { closed: [] });
	h.wait("issue-dependency", 42);
	assert.equal(h.event().status, "unverified");
	for (const sourceRead of [
		{ type: "missing", open: false },
		{ type: "PullRequest", open: false },
		{ type: "Issue" },
	]) {
		h.world.issues[41] = sourceRead;
		assert.equal(h.event().status, "unverified");
	}
	const github = {
		issues: () => {
			throw new Error("arbitrary private read output");
		},
	};
	const report = h.event("issue-closed", source, { github });
	assert.equal(report.status, "deferred");
	assert.doesNotMatch(JSON.stringify(report), /private|11111111|42/);
	assert.equal(h.blocker("issue-dependency").status, "waiting");
	assert.deepEqual(h.wakes(OWNER), []);
});

test("closed, unowned, handed off, unreadable and unavailable downstream Issues keep their waits", (t) => {
	const h = setup(t, {
		issues: {
			42: { ...issue(OWNER), open: false },
			43: issue(OWNER, OTHER),
			44: issue(OWNER),
			45: { ...issue(OWNER), comments: undefined, error: "read failed" },
			46: issue(OTHER),
			47: issue(OWNER),
		},
	});
	h.state("own", "45", "--session", OWNER);
	h.state("own", "46", "--session", OTHER);
	h.state("own", "47", "--session", OWNER);
	for (const number of [42, 43, 44, 45, 46, 47])
		h.wait(`wait-${number}`, number);
	assert.equal(h.event().resolved, 1);
	for (const number of [42, 43, 44, 45, 46])
		assert.equal(h.blocker(`wait-${number}`).status, "waiting");
	assert.deepEqual(
		h.notices(OWNER).map((notice) => notice.issues),
		[[47]],
	);
});

test("a changed registration or local owner during readback keeps the wait", (t) => {
	const h = setup(t);
	h.wait("reregistered", 42);
	h.wait("reassigned", 43);
	const github = {
		issues: (numbers) => {
			h.wait("reregistered", 42);
			h.state("own", "43", "--session", OTHER, "--force");
			return h.github.issues(numbers);
		},
	};
	assert.equal(h.event("issue-closed", source, { github }).status, "deferred");
	assert.equal(h.blocker("reregistered").status, "waiting");
	assert.equal(h.blocker("reassigned").status, "waiting");
	assert.deepEqual(h.notices(OWNER), []);
	assert.deepEqual(h.notices(OTHER), []);
});

test("a patrol already reading the same wait owns delivery for that round", async (t) => {
	const h = setup(t);
	h.wait("issue-dependency", 42);
	const read = h.github.issues;
	const observed = [];
	h.github.issues = (numbers) => {
		observed.push(h.event().status);
		return read(numbers);
	};
	await h.round(h.now);
	assert.deepEqual(observed, ["busy"]);
	assert.equal(h.blocker("issue-dependency").status, "resolved");
	assert.equal(h.read(OWNER).length, 1);
	assert.equal(h.event().notices, 0);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("an unknown wake result does not replay the event or requeue the same resolution", async (t) => {
	const h = setup(t);
	h.wait("issue-dependency", 42);
	let sends = 0;
	h.codex.queue = () => {
		sends += 1;
		return "unconfirmed";
	};
	h.codex.inQueue = () => null;
	const outcome = h.event();
	assert.equal(outcome.notices, 1);
	assert.equal(outcome.wakeFailures, 1);
	assert.equal(h.read(OWNER).length, 1);
	h.event();
	await h.round(new Date(h.now.getTime() + 1_000));
	assert.equal(sends, 1);
	assert.deepEqual(h.notices(OWNER), []);
});

test("resolved human, deployment and natural events are left to their existing flows", (t) => {
	const h = setup(t);
	h.state(
		"blocker",
		"open",
		"human-1",
		"--agent",
		"main",
		"--issue",
		"42",
		"--who",
		"user",
		"--action",
		"确认这项范围调整",
		"--reason",
		"scope",
		...ASK_ARGS,
	);
	h.state("blocker", "open", "deploy-p1", "--agent", "main", "--issue", "42");
	h.state(
		"blocker",
		"open",
		"external-event",
		"--agent",
		"main",
		"--issue",
		"42",
		"--wait",
		"event",
		"--check-at",
		"2030-01-01T00:00:00Z",
		"--conclusion",
		"等待结果",
	);
	h.wait("deploy-proof", 42, "deployed:p1:51");
	for (const key of [
		"human-1",
		"deploy-p1",
		"external-event",
		"deploy-proof",
	]) {
		h.wait(`waiting-on-${key}`, 43, `blocker:${key}`);
		h.state("blocker", "update", key, "resolved");
		assert.equal(h.event("blocker-resolved", key).resolved, 0);
		assert.equal(h.blocker(`waiting-on-${key}`).status, "waiting");
	}
	assert.deepEqual(h.notices(OWNER), []);
});

test("a merge preserves contradictory built-in PR registrations", (t) => {
	const h = setup(t);
	const target = `${repo}/pull/51`;
	const github = {
		...h.github,
		pull: () => ({ number: 51, merged: true, url: target }),
	};
	h.state("blocker", "open", "pr-51", "--agent", "main", "--issue", "42");
	const registered = h.blocker("pr-51");
	rmSync(join(h.dir, "blockers", "pr-51.json"));
	const invalid = [
		{ ask: { who: "user" } },
		{ kind: "deploy" },
		{ kind: "global" },
		{ checkAt: "2030-01-01T00:00:00Z" },
		{ wait: { kind: "person" } },
		{ wait: { kind: "event" } },
		{ wait: { kind: "deployed", target: "p1", pr: 51 } },
		{ wait: { kind: "issue", issue: 51 } },
		{ wait: { kind: "blocker", key: "other" } },
		{ wait: { kind: "pr", pr: 52 } },
		{ key: "pr-52", wait: { kind: "pr", pr: 51 } },
	];
	for (const fields of invalid) {
		const record = { ...registered, ...fields };
		const file = join(h.dir, "blockers", `${record.key}.json`);
		writeFileSync(file, JSON.stringify(record));
		assert.equal(
			h.event("pr-merged", target, { github }).resolved,
			0,
			JSON.stringify(fields),
		);
		assert.deepEqual(h.blocker(record.key), record);
		rmSync(file);
	}
	assert.deepEqual(h.notices(OWNER), []);
	assert.deepEqual(h.wakes(OWNER), []);
});

test("patrol and the entry share one notification for separate waits on the same event", async (t) => {
	const h = setup(t);
	h.wait("issue-dependency-42", 42);
	h.wait("issue-dependency-43", 43);
	const read = h.github.issues;
	h.github.issues = (numbers) => {
		assert.equal(h.event().status, "busy");
		return read(numbers);
	};
	await h.round(h.now);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[42, 43]],
	);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("retries add newly verified waiters to unread notices and patrol removes stale ones", async (t) => {
	const h = setup(t);
	h.wait("issue-dependency-42", 42);
	h.wait("issue-dependency-43", 43);
	h.world.issues[43] = {
		...issue(OWNER),
		comments: undefined,
		error: "read failed",
	};
	assert.equal(h.event().resolved, 1);
	assert.deepEqual(
		h.notices(OWNER).map((notice) => notice.issues),
		[[42]],
	);
	h.world.issues[43] = issue(OWNER);
	assert.equal(h.event().resolved, 1);
	assert.deepEqual(
		h.notices(OWNER).map((notice) => notice.issues),
		[[42, 43]],
	);
	assert.equal(h.wakes(OWNER).length, 1);

	h.wait("issue-dependency-42", 42, "issue:44");
	await h.round(new Date(h.now.getTime() + 1_000));
	const notices = h.read(OWNER).filter((notice) => notice.state === "resolved");
	assert.deepEqual(
		notices.map((notice) => notice.issues),
		[[43]],
	);
	assert.doesNotMatch(notices[0].text, /#42/);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("a handoff moves only its Issue from a shared unread notification", (t) => {
	const h = setup(t);
	h.wait("issue-dependency-42", 42);
	h.wait("issue-dependency-43", 43);
	assert.equal(h.event().notices, 1);
	h.world.issues[42] = issue(OWNER, OTHER);
	h.state("own", "42", "--session", OTHER, "--force");
	const old = h.read(OWNER);
	const moved = h.read(OTHER);
	assert.deepEqual(
		old.map((notice) => notice.issues),
		[[43]],
	);
	assert.deepEqual(
		moved.map((notice) => notice.issues),
		[[42]],
	);
	assert.doesNotMatch(old[0].text, /#42/);
	assert.doesNotMatch(moved[0].text, /#43/);
});

test("a retry keeps the per-Issue receipt after the owner reads the first notification", (t) => {
	const h = setup(t);
	h.wait("issue-dependency-42", 42);
	h.wait("issue-dependency-43", 43);
	h.world.issues[43] = {
		...issue(OWNER),
		comments: undefined,
		error: "read failed",
	};
	assert.equal(h.event().notices, 1);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[42]],
	);
	h.world.issues[43] = issue(OWNER);
	assert.equal(h.event().notices, 1);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[43]],
	);
	assert.equal(h.event().notices, 0);
});

test("patrol removes a handed-off Issue even if the local cached owner remains", async (t) => {
	const h = setup(t);
	h.wait("issue-dependency-42", 42);
	h.wait("issue-dependency-43", 43);
	assert.equal(h.event().notices, 1);
	h.world.issues[42] = issue(OWNER, OTHER);
	await h.round(new Date(h.now.getTime() + 1_000));
	assert.equal(h.owners()[42].session, OWNER);
	const notices = h.read(OWNER).filter((notice) => notice.state === "resolved");
	assert.deepEqual(
		notices.map((notice) => notice.issues),
		[[43]],
	);
	assert.doesNotMatch(notices[0].text, /#42/);
});

test("delivery and patrol preserve the scheduled review receipt in either lock order", async (t) => {
	for (const first of ["delivery", "patrol"]) {
		await t.test(first, async (t) => {
			const h = setup(t);
			const at = (seconds) => new Date(h.now.getTime() + seconds * 1_000);
			for (const number of [42, 43])
				h.wait(`issue-dependency-${number}`, number);
			openBlocker("scheduled-event", {
				agent: "main",
				issue: 42,
				wait: "event",
				conclusion: "等待样本",
				checkAt: at(-1).toISOString(),
				now: at(-1),
				dir: h.dir,
			});
			const read = h.github.issues;
			if (first === "delivery") {
				let blockedPatrol;
				h.github.issues = (numbers) => {
					blockedPatrol = h.round(at(0));
					return read(numbers);
				};
				assert.equal(h.event().notices, 1);
				assert.ok((await blockedPatrol).skipped);
				h.github.issues = read;
				await h.round(at(1));
			} else {
				h.github.issues = (numbers) => {
					assert.equal(h.event().status, "busy");
					return read(numbers);
				};
				await h.round(at(0));
				h.github.issues = read;
				assert.equal(h.event().notices, 0);
			}

			const unread = h.notices(OWNER);
			assert.equal(unread.length, 2);
			const resolved = unread.find((notice) => notice.state === "resolved");
			const review = unread.find((notice) => notice.state === "check");
			assert.deepEqual(resolved.issues, [42, 43]);
			assert.equal(resolved.eventCheckId, undefined);
			assert.deepEqual(review.issues, [42]);
			assert.ok(review.eventCheckId);
			assert.equal(h.wakes(OWNER).length, 1);

			const taken = takeNotices(OWNER, { dir: h.dir, now: at(2) });
			assert.equal(
				taken.find((notice) => notice.state === "check").eventCheckId,
				review.eventCheckId,
			);
			const report = await h.round(at(3));
			assert.deepEqual(
				report.eventChecks.map(({ issue, state, receivedAt }) => ({
					issue,
					state,
					receivedAt,
				})),
				[{ issue: 42, state: "received", receivedAt: at(2).toISOString() }],
			);
			assert.deepEqual(h.notices(OWNER), []);
			assert.deepEqual(report.wakes, []);
			assert.deepEqual(h.messages, []);
		});
	}
});

test("duplicate waits on one Issue coalesce in either delivery order", async (t) => {
	const scenarios = [
		{
			kind: "issue-closed",
			path: "issues/41",
			wait: "issue:41",
			independent: "issue:44",
		},
		{ kind: "pr-merged", path: "pull/51", wait: "pr:51", independent: "pr:52" },
	];
	for (const scenario of scenarios) {
		for (const first of ["delivery", "patrol"]) {
			await t.test(`${scenario.kind}, ${first} first`, async (t) => {
				const h = setup(t, {
					closed: [41, 44],
					prs: Object.fromEntries(
						[51, 52].map((number) => [
							number,
							{ repository: {}, pullRequest: { number, state: "MERGED" } },
						]),
					),
				});
				const target = `${repo}/${scenario.path}`;
				const github = {
					...h.github,
					pull: () => ({ number: 51, merged: true, url: target }),
				};
				const event = () => h.event(scenario.kind, target, { github });
				h.wait("wait-a", 42, scenario.wait);
				if (scenario.kind === "pr-merged")
					h.state(
						"blocker",
						"open",
						"pr-51",
						"--agent",
						"main",
						"--issue",
						"42",
					);
				else h.wait("wait-b", 42, scenario.wait);
				h.wait("independent", 42, scenario.independent);

				if (first === "delivery") assert.equal(event().notices, 1);
				await h.round(h.now);
				assert.equal(event().notices, 0);
				const notices = h.read(OWNER);
				assert.deepEqual(
					notices.map((notice) => notice.issues),
					[[42], [42]],
				);
				const labels =
					scenario.kind === "pr-merged" ? [/#51/, /#52/] : [/#41/, /#44/];
				for (const label of labels)
					assert.equal(
						notices.filter((notice) => label.test(notice.text)).length,
						1,
					);
				assert.equal(h.wakes(OWNER).length, 1);

				await h.round(new Date(h.now.getTime() + 1_000));
				assert.equal(event().notices, 0);
				assert.deepEqual(h.notices(OWNER), []);
				assert.deepEqual(h.messages, []);
			});
		}
	}
});
