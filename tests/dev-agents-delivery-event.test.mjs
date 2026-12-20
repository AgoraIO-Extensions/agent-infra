import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deliveryEvent } from "../scripts/dev-agents/delivery-event.mjs";
import { wakeNotices } from "../scripts/dev-agents/patrol.mjs";
import {
	addNotice,
	consumeWake,
	moveNotices,
	openBlocker,
	own,
	peekNotices,
	readEventChecks,
	renewLease,
	takeNotices,
	toolInbox,
	updateBlocker,
} from "../scripts/dev-agents/state.mjs";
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

test("overlapping waits retry only a newly verified Issue after the first is read", async (t) => {
	for (const kind of ["issue-closed", "pr-merged"]) {
		for (const second of ["delivery", "patrol"]) {
			for (const successor of [OWNER, OTHER]) {
				await t.test(
					`${kind} via ${second}, ${successor === OWNER ? "same" : "different"} owner`,
					async (t) => {
						const h = setup(t, {
							sessions: {
								[OWNER]: { mtimeMs: Date.now() - HOUR },
								[OTHER]: { mtimeMs: Date.now() - HOUR },
							},
							prs: {
								51: {
									repository: {},
									pullRequest: { number: 51, state: "MERGED" },
								},
							},
						});
						h.state("own", "43", "--session", successor, "--force");
						h.world.issues[43] = {
							...issue(successor),
							comments: undefined,
							error: "claim read failed",
						};
						const target = kind === "issue-closed" ? source : `${repo}/pull/51`;
						const github = {
							...h.github,
							pull: () => ({ number: 51, url: target, merged: true }),
						};
						const wait = kind === "issue-closed" ? "issue:41" : "pr:51";
						const at = (seconds) => new Date(h.now.getTime() + seconds * 1_000);
						const event = (seconds) =>
							h.event(kind, target, { github, now: at(seconds) });
						if (kind === "issue-closed") h.wait("single", 42);
						else
							h.state(
								"blocker",
								"open",
								"pr-51",
								"--agent",
								"main",
								"--issue",
								"42",
							);
						h.wait("shared", 42, wait);
						h.wait("shared", 43, wait);
						assert.equal(event(0).notices, 1);
						const first = h.codex.queued.shift();
						assert.ok(
							consumeWake(OWNER, first.message, { dir: h.dir, now: at(1) }),
						);
						assert.deepEqual(
							takeNotices(OWNER, { dir: h.dir, now: at(1) }).map(
								(item) => item.issues,
							),
							[[42]],
						);
						takeNotices(OWNER, { dir: h.dir, now: at(2), ending: true });

						h.world.issues[43] = issue(successor);
						if (second === "delivery") assert.equal(event(3).notices, 1);
						else await h.round(at(3));
						assert.deepEqual(
							h
								.notices(successor)
								.filter((item) => item.state === "resolved")
								.map((item) => item.issues),
							[[43]],
						);
						if (successor !== OWNER)
							assert.deepEqual(
								h.notices(OWNER).filter((item) => item.state === "resolved"),
								[],
							);
						assert.deepEqual(
							h.codex.queued.map((item) => item.session),
							[successor],
						);
					},
				);
			}
		}
	}
});

test("patrol skips Issues handed off after reading their claims", async (t) => {
	for (const handedOff of [[42], [42, 43]]) {
		await t.test(handedOff.join(","), async (t) => {
			const h = setup(t, {
				sessions: {
					[OWNER]: { mtimeMs: Date.now() - 10_000 },
					[OTHER]: { mtimeMs: Date.now() - HOUR },
				},
			});
			h.wait("wait-a", 42);
			h.wait("wait-b", 43);
			h.codex.turnCwd = () => {
				for (const number of handedOff) {
					h.world.issues[number] = issue(OWNER, OTHER);
					h.state("own", String(number), "--session", OTHER, "--force");
				}
				return null;
			};
			await h.round(h.now);
			h.codex.turnCwd = () => null;
			const remains = [42, 43].filter((number) => !handedOff.includes(number));
			assert.deepEqual(
				h
					.notices(OWNER)
					.filter((item) => item.state === "resolved")
					.flatMap((item) => item.issues),
				remains,
			);
			assert.equal(h.wakes(OWNER).length, remains.length ? 1 : 0);
			await h.round(new Date(h.now.getTime() + 1_000));
			assert.deepEqual(
				h
					.notices(OTHER)
					.filter((item) => item.state === "resolved")
					.flatMap((item) => item.issues),
				handedOff,
			);
		});
	}
});

test("a delivery handoff preserves the expiry of each unread Issue", (t) => {
	const h = setup(t, {
		sessions: {
			[OWNER]: { mtimeMs: Date.now() - HOUR },
			[OTHER]: { mtimeMs: Date.now() - HOUR },
		},
	});
	const at = (hours) => new Date(h.now.getTime() + hours * HOUR);
	h.state("own", "43", "--session", OTHER, "--force");
	h.world.issues[43] = issue(OTHER);
	h.wait("old", 42);
	assert.equal(h.event().notices, 1);
	h.wait("new", 43);
	assert.equal(h.event("issue-closed", source, { now: at(23) }).notices, 1);
	h.world.issues[42] = issue(OWNER, OTHER);
	assert.equal(
		own(42, OTHER, { dir: h.dir, now: at(23), force: true }).moved,
		1,
	);
	assert.deepEqual(
		peekNotices(OTHER, { dir: h.dir, now: at(23) }).map((item) => item.issues),
		[[42, 43]],
	);
	const remaining = takeNotices(OTHER, { dir: h.dir, now: at(25) });
	assert.deepEqual(
		remaining.map((item) => item.issues),
		[[43]],
	);
	assert.doesNotMatch(remaining[0].text, /#42/);
});

test("an overlapping retry retains the first Issue only while it is unread", async (t) => {
	const h = setup(t);
	h.wait("single", 42);
	h.wait("shared", 42);
	h.wait("shared", 43);
	h.world.issues[43] = {
		...issue(OWNER),
		comments: undefined,
		error: "claim read failed",
	};
	assert.equal(h.event().notices, 1);
	h.world.issues[43] = issue(OWNER);
	await h.round(new Date(h.now.getTime() + 1_000));
	assert.deepEqual(
		h.read(OWNER).map((item) => item.issues),
		[[42, 43]],
	);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("a same-second registration made before patrol writes keeps its new registration", async (t) => {
	const h = setup(t);
	const register = (key, issueNumber) =>
		openBlocker(key, {
			agent: "main",
			issue: issueNumber,
			wait: "issue:41",
			dir: h.dir,
			now: h.now,
		});
	register("wait-a", 42);
	register("wait-b", 43);
	h.codex.turnCwd = () => {
		register("wait-a", 42);
		return null;
	};
	await h.round(h.now);
	h.codex.turnCwd = () => null;
	assert.equal(h.blocker("wait-a").status, "waiting");
	assert.deepEqual(
		h.notices(OWNER).map((item) => item.issues),
		[[43]],
	);
	await h.round(new Date(h.now.getTime() + 1_000));
	assert.deepEqual(
		h.read(OWNER).map((item) => item.issues),
		[[42, 43]],
	);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("re-registering an upstream blocker permits one notification for its next resolution", async (t) => {
	for (const [first, second] of [
		["delivery", "patrol"],
		["patrol", "delivery"],
		["delivery", "delivery"],
	]) {
		await t.test(`${first} then ${second}`, async (t) => {
			const h = setup(t);
			const time = (seconds) => new Date(h.now.getTime() + seconds * 1_000);
			const from = (key, issueNumber, wait, seconds) =>
				openBlocker(key, {
					agent: "main",
					issue: issueNumber,
					wait,
					dir: h.dir,
					now: time(seconds),
				});
			const seed = (sourceIssue, seconds) => {
				from("upstream", 43, `issue:${sourceIssue}`, seconds);
				from("dependent", 42, "blocker:upstream", seconds);
				updateBlocker("upstream", {
					status: "resolved",
					dir: h.dir,
					now: time(seconds + 1),
				});
			};
			const event = (seconds) =>
				h.event("blocker-resolved", "upstream", { now: time(seconds) });
			const resolve = async (channel, seconds) => {
				if (channel === "delivery") assert.equal(event(seconds).notices, 1);
				else await h.round(time(seconds));
				assert.equal(event(seconds).notices, 0);
			};
			seed(41, 0);
			await resolve(first, 2);
			const firstItem = h.codex.queued.shift();
			assert.ok(
				consumeWake(OWNER, firstItem.message, { dir: h.dir, now: time(3) }),
			);
			const read = takeNotices(OWNER, { dir: h.dir, now: time(3) }).filter(
				(item) => item.issues.includes(42),
			);
			assert.deepEqual(
				read.map((item) => item.issues),
				[[42]],
			);
			takeNotices(OWNER, { dir: h.dir, now: time(4), ending: true });

			seed(44, 60);
			await resolve(second, 62);
			await h.round(time(63));
			const unread = h
				.notices(OWNER)
				.filter(
					(item) => item.state === "resolved" && item.issues.includes(42),
				);
			assert.deepEqual(
				unread.map((item) => item.issues),
				[[42]],
			);
			assert.notEqual(unread[0].key, read[0].key);
			assert.equal(h.wakes(OWNER).length, 1);
		});
	}
});

test("a legacy upstream uses one resolution identity across both delivery paths", async (t) => {
	const h = setup(t);
	const at = (seconds) => new Date(h.now.getTime() + seconds * 1_000);
	h.world.issues[43] = {
		...issue(OWNER),
		comments: undefined,
		error: "claim read failed",
	};
	h.wait("upstream", 43);
	h.wait("first", 42, "blocker:upstream");
	h.wait("shared", 42, "blocker:upstream");
	h.wait("shared", 43, "blocker:upstream");
	updateBlocker("upstream", { status: "resolved", dir: h.dir, now: at(0) });
	const upstream = h.blocker("upstream");
	delete upstream.registration;
	writeFileSync(
		join(h.dir, "blockers", "upstream.json"),
		JSON.stringify(upstream),
	);
	const event = (seconds) =>
		h.event("blocker-resolved", "upstream", { now: at(seconds) });
	assert.equal(event(1).notices, 1);
	const first = h.notices(OWNER).find((item) => item.issues.includes(42));
	assert.deepEqual(first.issues, [42]);
	h.world.issues[43] = issue(OWNER);
	await h.round(at(2));
	const combined = h.notices(OWNER).find((item) => item.issues.includes(42));
	assert.equal(combined.key, first.key);
	assert.deepEqual(combined.issues, [42, 43]);
	assert.equal(event(3).notices, 0);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("unread notifications from two upstream registrations stay separate", (t) => {
	const h = setup(t);
	const at = (seconds) => new Date(h.now.getTime() + seconds * 1_000);
	for (const [seconds, sourceIssue] of [
		[0, 41],
		[60, 44],
	]) {
		openBlocker("upstream", {
			agent: "main",
			issue: 43,
			wait: `issue:${sourceIssue}`,
			dir: h.dir,
			now: at(seconds),
		});
		openBlocker("dependent", {
			agent: "main",
			issue: 42,
			wait: "blocker:upstream",
			dir: h.dir,
			now: at(seconds),
		});
		updateBlocker("upstream", {
			status: "resolved",
			dir: h.dir,
			now: at(seconds + 1),
		});
		assert.equal(
			h.event("blocker-resolved", "upstream", { now: at(seconds + 2) }).notices,
			1,
		);
	}
	const unread = takeNotices(OWNER, { dir: h.dir, now: at(63) });
	assert.deepEqual(
		unread.map((item) => item.issues),
		[[42], [42]],
	);
	assert.notEqual(unread[0].key, unread[1].key);
	assert.ok(unread.every((item) => item.text.includes("卡点 upstream 已解除")));
	assert.equal(h.wakes(OWNER).length, 1);
});

test("patrol defers if the source registration changes before it writes", async (t) => {
	const h = setup(t);
	h.wait("upstream", 43);
	h.wait("dependent", 42, "blocker:upstream");
	updateBlocker("upstream", { status: "resolved", dir: h.dir, now: h.now });
	h.codex.turnCwd = () => {
		h.wait("upstream", 43, "issue:44");
		return null;
	};
	await h.round(h.now);
	assert.equal(h.blocker("dependent").status, "waiting");
	assert.deepEqual(
		h.notices(OWNER).filter((item) => item.issues.includes(42)),
		[],
	);
});

test("an exact publication receipt deduplicates only its wait registration and owner", async (t) => {
	const h = setup(t);
	h.wait("first", 42);
	assert.equal(h.event().notices, 1);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[42]],
	);

	// The identical receipt is shared by patrol and direct delivery.
	await h.round(new Date(h.now.getTime() + 1_000));
	assert.deepEqual(h.notices(OWNER), []);

	// A new wait for the same Issue, action and target still needs its result.
	h.wait("first", 42);
	assert.equal(h.event().notices, 1);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[42]],
	);

	h.wait("independent", 43);
	assert.equal(h.event().notices, 1);
	assert.deepEqual(
		h.read(OWNER).map((notice) => notice.issues),
		[[43]],
	);
});

test("a verified merge withdraws only the obsolete review for the same head and ownership", async (t) => {
	const head = "a".repeat(40);
	const pull = `${repo}/pull/51`;
	for (const [name, options] of [
		["exact", {}],
		["unknown head", { verifiedHead: null }],
		["different head", { verifiedHead: "b".repeat(40) }],
		[
			"mixed review and failure",
			{ reviewState: `checks:${head}:failed,review:${head}` },
		],
		["different issue", { number: 43 }],
		["different session", { session: OTHER }],
		["ownership changed", { changedOwner: true }],
		["preview", { dryRun: true }],
		["inbox write interrupted", { interrupted: true }],
		["failed verification", { merged: false }],
	]) {
		await t.test(name, (t) => {
			const h = setup(t);
			const {
				verifiedHead = head,
				reviewState = `review:${head}`,
				number = 42,
				session = OWNER,
				changedOwner,
				dryRun,
				interrupted,
				merged = true,
			} = options;
			h.wait("merge-dependency", 42, "pr:51");
			const notice = (target, key, state, issues) =>
				addNotice(
					target,
					{ key, state, text: key, issues },
					{ dir: h.dir, now: h.now },
				);
			notice(session, "pr-51", reviewState, [number]);
			notice(OWNER, "notify|sample|#42|handoff", "notify", [42]);
			if (changedOwner) {
				const path = join(h.dir, "owners.json");
				const owners = h.owners();
				owners[42].since = "2026-11-30T00:00:00Z";
				writeFileSync(path, JSON.stringify(owners));
			}
			const github = {
				...h.github,
				pull: () => ({ number: 51, url: pull, merged, headSha: verifiedHead }),
			};
			if (interrupted)
				mkdirSync(join(h.dir, "notices", `${OWNER}.json.${process.pid}.tmp`));
			const result = h.event("pr-merged", pull, { github, dryRun });
			if (interrupted) assert.equal(result.noticeFailures, 1);
			assert.equal(
				h.notices(session).some(({ key }) => key === "pr-51"),
				name !== "exact",
			);
			assert.ok(h.notices(OWNER).some(({ state }) => state === "notify"));
			assert.equal(
				h.notices(OWNER).some(({ key }) => key === "resolved-delivery:pr:51"),
				!dryRun && !interrupted && merged,
			);
		});
	}
});

test("legacy publication prevents replay only within the evidenced resolution and ownership", () => {
	const iso = (time) => `2026-12-19T${time}:00Z`;
	const record = {
		key: "legacy-wait",
		wait: { kind: "pr", pr: 318 },
		waiting: [27],
		status: "resolved",
		registration: "old-registration",
		claimedAt: iso("00:30"),
		updatedAt: iso("01:00"),
		resolutionEvent: "pr:318",
	};
	const owners = { 27: { session: OWNER, since: iso("00:15") } };
	const legacy = `delivery|${OWNER}|pr:318|27`;
	const woken = { [legacy]: iso("01:00") };
	const plan = (blocker = record, overrides = {}) =>
		wakeNotices([blocker], [], {
			now: new Date(iso("02:00")),
			owners,
			sessionStatus: () => "active",
			woken,
			...overrides,
		});
	for (const activity of [undefined, Date.parse(iso("01:59"))]) {
		const { due, liveDelivery } = plan(record, { lastActive: () => activity });
		assert.deepEqual(due, []);
		assert.deepEqual(
			liveDelivery.map(({ issues }) => issues),
			[[27]],
		);
	}
	assert.equal(
		plan({
			...record,
			registration: "new",
			claimedAt: iso("01:10"),
			updatedAt: iso("01:30"),
		}).due.length,
		1,
	);
	assert.equal(
		plan({
			...record,
			registration: "same-second-reopen",
			claimedAt: iso("01:00"),
		}).due.length,
		1,
	);
	assert.equal(
		plan(record, { owners: { 27: { session: OWNER, since: iso("01:22") } } })
			.due.length,
		1,
	);
	assert.equal(
		plan(record, { owners: { 27: { session: OWNER, since: iso("01:00") } } })
			.due.length,
		1,
	);
	assert.equal(
		plan(record, { owners: { 27: { session: OTHER, since: iso("00:15") } } })
			.due.length,
		1,
	);
	assert.equal(plan(record, { woken: {} }).due.length, 1);
	assert.equal(
		plan(record, { woken: { [legacy]: iso("01:30") } }).due.length,
		1,
	);
	assert.equal(
		plan({ ...record, wait: { kind: "pr", pr: 319 } }).due.length,
		1,
	);
});

test("reopening a built-in PR wait in the same second has distinct publication evidence", (t) => {
	const h = setup(t);
	const pull = `${repo}/pull/51`;
	const github = {
		...h.github,
		pull: () => ({ number: 51, url: pull, merged: true }),
	};
	const second = Math.floor(h.now.getTime() / 1000) * 1000;
	const at = (milliseconds) => new Date(second + milliseconds);
	for (const offset of [0, 500]) {
		openBlocker("pr-51", {
			agent: "main",
			issue: 42,
			dir: h.dir,
			now: at(offset),
		});
		const run = () =>
			h.event("pr-merged", pull, { github, now: at(offset + 100) });
		const report = run();
		assert.equal(report.resolved, 1);
		assert.equal(report.notices, 1);
		assert.equal(
			takeNotices(OWNER, { dir: h.dir, now: at(offset + 200) }).length,
			1,
		);
		assert.equal(run().notices, 0);
	}
});

test("patrol publishes a single explicit Issue result with same-second lease activity", async (t) => {
	const h = setup(t);
	const second = Math.floor(h.now.getTime() / 1000) * 1000;
	const before = new Date(second - 60_000);
	h.world.sessions[OWNER].mtimeMs = before.getTime();
	for (const activity of [before, new Date(second + 500)]) {
		openBlocker("issue-dependency", {
			agent: "main",
			issue: 42,
			wait: "issue:41",
			dir: h.dir,
			now: before,
		});
		renewLease(OWNER, { dir: h.dir, now: activity });
		await h.round(new Date(second + 900));
		assert.equal(h.blocker("issue-dependency").status, "resolved");
		assert.equal(
			h.notices(OWNER).find(({ key }) => key === "resolved-issue-dependency")
				?.issues[0],
			42,
		);
		takeNotices(OWNER, { dir: h.dir, now: new Date(second + 950) });
	}
	await h.round(new Date(second + 1_100));
	assert.deepEqual(h.notices(OWNER), []);
});

test("patrol preserves same-second registrations of a single built-in PR wait", async (t) => {
	const h = setup(t, {
		prs: {
			51: { repository: {}, pullRequest: { number: 51, state: "MERGED" } },
		},
	});
	const second = Math.floor(h.now.getTime() / 1000) * 1000;
	const at = (offset) => new Date(second + offset);
	for (const offset of [0, 500, 1500]) {
		openBlocker("pr-51", {
			agent: "main",
			issue: 42,
			dir: h.dir,
			now: at(offset),
		});
		renewLease(OWNER, { dir: h.dir, now: at(offset + 50) });
		await h.round(at(offset + 100));
		assert.equal(h.blocker("pr-51").status, "resolved");
		const notices = takeNotices(OWNER, { dir: h.dir, now: at(offset + 200) });
		assert.deepEqual(
			notices.map(({ key }) => key),
			["resolved-pr-51"],
		);
	}
	await h.round(at(1900));
	assert.deepEqual(h.notices(OWNER), []);
});

test("a later independent registration keeps both unread notices and one wake", async (t) => {
	const h = setup(t);
	h.wait("first-wait", 42);
	await h.round(h.now);
	h.wait("second-wait", 42);
	await h.round(new Date(h.now.getTime() + 60_000));
	assert.deepEqual(
		h
			.notices(OWNER)
			.map(({ key }) => key)
			.sort(),
		["resolved-first-wait", "resolved-second-wait"],
	);
	assert.equal(h.wakes(OWNER).length, 1);
	h.world.issues[42] = issue(OWNER, OTHER);
	own(42, OTHER, {
		dir: h.dir,
		now: new Date(h.now.getTime() + 61_000),
		force: true,
	});
	assert.deepEqual(
		h
			.notices(OTHER)
			.map(({ key }) => key)
			.sort(),
		["resolved-first-wait", "resolved-second-wait"],
	);
	assert.deepEqual(h.notices(OWNER), []);
});

test("a same-second wait declared after a grouped publication retains its own notice", async (t) => {
	const h = setup(t);
	const second = Math.floor(h.now.getTime() / 1000) * 1000;
	const at = (offset) => new Date(second + offset);
	const declare = (key, offset) =>
		openBlocker(key, {
			agent: "main",
			issue: 42,
			wait: "issue:41",
			dir: h.dir,
			now: at(offset),
		});
	declare("first-wait", 0);
	declare("second-wait", 0);
	assert.equal(h.event("issue-closed", source, { now: at(100) }).notices, 1);
	declare("later-wait", 500);
	await h.round(at(900));
	assert.deepEqual(
		h
			.notices(OWNER)
			.map(({ key }) => key)
			.sort(),
		["resolved-delivery:issue:41", "resolved-later-wait"],
	);
	assert.equal(h.wakes(OWNER).length, 1);
});

test("a shared single-wait notification splits across owners and each can receive it", async (t) => {
	const h = setup(t);
	h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
	h.wait("shared", 42);
	h.wait("shared", 43);
	await h.round(h.now);
	h.world.issues[42] = issue(OWNER, OTHER);
	const now = new Date(h.now.getTime() + 1_000);
	assert.equal(own(42, OTHER, { dir: h.dir, now, force: true }).moved, 1);
	await h.round(now);
	for (const [session, item, excluded] of [
		[OWNER, 43, 42],
		[OTHER, 42, 43],
	]) {
		const pending = h
			.notices(session)
			.find(({ key }) => key === "resolved-shared");
		assert.deepEqual(pending?.issues, [item]);
		assert.match(pending.text, new RegExp(`#${item} 在等它`));
		assert.doesNotMatch(pending.text, new RegExp(`#${excluded}`));
		const options = { dir: h.dir, now };
		const turn = "33333333-3333-4333-8333-333333333333";
		assert.match(toolInbox(session, turn, options), /有未读通知/);
		const batch = toolInbox(session, turn, { ...options, receive: true });
		const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
		const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
		assert.ok(inner && tail);
		toolInbox(session, turn, {
			...options,
			receive: true,
			receipt: `${inner} ${tail}`,
		});
		assert.deepEqual(
			h.notices(session).filter(({ key }) => key === "resolved-shared"),
			[],
		);
	}
});

test("a single wait merges later verified Issues only with its same-registration unread share", async (t) => {
	for (const initial of ["unread", "received", "registered again"]) {
		await t.test(initial, async (t) => {
			const h = setup(t);
			h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
			const takeAt = (seconds) => new Date(h.now.getTime() + seconds * 1_000);
			const unread = (target = OWNER) =>
				h.notices(target).find(({ key }) => key === "resolved-shared");
			const unavailable = {
				...issue(OWNER),
				comments: undefined,
				error: "claim read failed",
			};
			h.wait("shared", 42);
			h.wait("shared", 43);
			h.world.issues[43] = unavailable;
			await h.round(h.now);
			assert.deepEqual(unread()?.issues, [42]);
			assert.doesNotMatch(unread().text, /#43/);
			if (initial === "received")
				takeNotices(OWNER, { dir: h.dir, now: takeAt(1) });
			if (initial === "registered again") {
				h.world.issues[42] = unavailable;
				h.wait("shared", 43);
			}
			h.world.issues[43] = issue(OWNER);
			await h.round(takeAt(2));
			await h.round(takeAt(3));
			assert.deepEqual(
				unread()?.issues,
				initial === "unread" ? [42, 43] : [43],
			);
			assert.match(unread().text, /#43 在等它/);
			if (initial !== "unread") {
				assert.doesNotMatch(unread().text, /#42/);
				return;
			}
			h.world.issues[42] = issue(OWNER, OTHER);
			assert.equal(
				own(42, OTHER, { dir: h.dir, now: takeAt(4), force: true }).moved,
				1,
			);
			assert.deepEqual(unread(OTHER)?.issues, [42]);
			assert.deepEqual(unread()?.issues, [43]);
		});
	}
});

test("ordinary and old blocker notices stay readable after partial handoff", async (t) => {
	for (const kind of [
		"manual",
		"builtin",
		"legacy resolution",
		"unclassified",
		"natural event",
	]) {
		await t.test(kind, async (t) => {
			const h = setup(t);
			h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
			let key = "resolved-shared";
			if (kind.startsWith("legacy") || kind === "unclassified") {
				const state = kind === "unclassified" ? "unclassified" : "resolved";
				key = `${state}-shared`;
				const text =
					state === "resolved"
						? "巡检：卡点 shared 已解除。本会话负责的 #42、#43 在等它。"
						: "巡检：卡点 shared 没有等待条件。用 `node scripts/dev-agents/state.mjs blocker open shared --agent main --issue 42 --wait event` 补登记。";
				addNotice(
					OWNER,
					{ key, state, text, issues: [42, 43] },
					{ dir: h.dir, now: h.now },
				);
			} else if (kind === "builtin") {
				key = "resolved-github";
				for (const issue of [42, 43])
					openBlocker("github", {
						agent: "main",
						issue,
						dir: h.dir,
						now: h.now,
					});
				await h.round(h.now);
			} else {
				for (const issue of [42, 43])
					openBlocker("shared", {
						agent: "main",
						issue,
						wait: "event",
						conclusion: "等待样本",
						dir: h.dir,
						now: h.now,
					});
				updateBlocker("shared", {
					status: "resolved",
					...(kind === "natural event" && { resolvedBySession: OTHER }),
					dir: h.dir,
					now: h.now,
				});
				await h.round(h.now);
			}
			assert.deepEqual(
				h.notices(OWNER).find((notice) => notice.key === key)?.issues,
				[42, 43],
			);
			const now = new Date(h.now.getTime() + 1000);
			h.world.issues[42] = issue(OWNER, OTHER);
			assert.equal(own(42, OTHER, { dir: h.dir, now, force: true }).moved, 1);
			for (const [session, expected, excluded] of [
				[OWNER, 43, 42],
				[OTHER, 42, 43],
			]) {
				const options = { dir: h.dir, now, receive: true };
				const notice = h.notices(session).find((notice) => notice.key === key);
				assert.deepEqual(notice?.issues, [expected]);
				assert.doesNotMatch(
					notice.text,
					new RegExp(`#${excluded}|--issue ${excluded}\\b`),
				);
				const turn = "33333333-3333-4333-8333-333333333333";
				assert.match(
					toolInbox(session, turn, { dir: h.dir, now }),
					/有未读通知/,
				);
				assert.ok(toolInbox(session, turn, options));
			}
		});
	}
});

test("a transferred result already acknowledged by the new owner is not republished", async (t) => {
	for (const kind of ["single", "grouped", "ordinary"]) {
		for (const scenario of [
			"transferred",
			"original took it",
			"same-second new registration",
		]) {
			await t.test(`${kind}: ${scenario}`, async (t) => {
				const h = setup(t);
				const base = Math.floor(h.now.getTime() / 1000) * 1000;
				const at = (ms) => new Date(base + ms);
				h.world.sessions[OTHER] = { mtimeMs: base - HOUR };
				const declare = (key, issue, now) =>
					openBlocker(key, {
						agent: "main",
						issue,
						wait: kind === "ordinary" ? "event" : "issue:41",
						...(kind === "ordinary" && { conclusion: "等待样本" }),
						dir: h.dir,
						now,
					});
				declare("shared", 42, at(0));
				declare("shared", 43, at(0));
				if (kind === "grouped") declare("companion", 43, at(0));
				if (kind === "ordinary")
					updateBlocker("shared", {
						status: "resolved",
						dir: h.dir,
						now: at(100),
					});
				await h.round(at(100));
				const key =
					kind === "grouped" ? "resolved-delivery:issue:41" : "resolved-shared";
				assert.deepEqual(
					h.notices(OWNER).find((notice) => notice.key === key)?.issues,
					[42, 43],
				);
				if (scenario === "original took it")
					takeNotices(OWNER, { dir: h.dir, now: at(150) });
				h.world.issues[42] = issue(OWNER, OTHER);
				const result = own(42, OTHER, {
					dir: h.dir,
					now: at(200),
					force: true,
				});
				assert.equal(result.moved, scenario === "original took it" ? 0 : 1);
				if (result.moved) {
					const options = { dir: h.dir, now: at(250), receive: true };
					const turn = "33333333-3333-4333-8333-333333333333";
					const batch = toolInbox(OTHER, turn, options);
					const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
					const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
					assert.ok(inner && tail);
					toolInbox(OTHER, turn, { ...options, receipt: `${inner} ${tail}` });
					assert.deepEqual(h.notices(OTHER), []);
				}
				if (scenario === "same-second new registration") {
					declare("shared", 42, at(500));
					if (kind === "ordinary")
						updateBlocker("shared", {
							status: "resolved",
							dir: h.dir,
							now: at(600),
						});
				}
				await h.round(at(900));
				const received = h
					.notices(OTHER)
					.filter(({ state }) => state === "resolved");
				assert.equal(received.length, scenario === "transferred" ? 0 : 1);
				if (received.length) assert.deepEqual(received[0].issues, [42]);
			});
		}
	}
});

test("refresh keeps older unread blocker notices when version evidence is unavailable", async (t) => {
	const h = setup(t);
	h.wait("shared", 42);
	h.wait("shared", 43);
	await h.round(h.now);
	const path = join(h.dir, "notices", `${OWNER}.json`);
	const stored = JSON.parse(readFileSync(path, "utf8"));
	const legacy = stored.find(({ key }) => key === "resolved-shared");
	assert.ok(legacy);
	delete legacy.blockerResolution;
	delete legacy.resolutionFacts;
	writeFileSync(path, JSON.stringify(stored));
	await h.round(new Date(h.now.getTime() + 1000));
	const retained = h
		.notices(OWNER)
		.find(({ key }) => key === "resolved-shared");
	assert.deepEqual(retained?.issues, [42, 43]);
	assert.equal(retained?.blockerResolution, undefined);
	assert.ok(retained.text.includes("#42、#43"));
});

test("patrol recovers an unread handoff after the destination write failed", async (t) => {
	for (const kind of ["builtin", "event"]) {
		await t.test(kind, async (t) => {
			const h = setup(t);
			h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
			const key = kind === "builtin" ? "github" : "shared";
			for (const issue of [42, 43])
				openBlocker(key, {
					agent: "main",
					issue,
					dir: h.dir,
					now: h.now,
					...(kind === "event" && { wait: "event", conclusion: "等待样本" }),
				});
			if (kind === "event")
				updateBlocker(key, {
					status: "resolved",
					resolvedBySession: OTHER,
					dir: h.dir,
					now: h.now,
				});
			await h.round(h.now);
			const now = new Date(h.now.getTime() + 1000);
			h.world.issues[42] = issue(OWNER, OTHER);
			const obstacle = join(
				h.dir,
				"notices",
				`${OTHER}.json.${process.pid}.tmp`,
			);
			mkdirSync(obstacle);
			assert.ok(own(42, OTHER, { dir: h.dir, now, force: true }).moveError);
			const turn = "33333333-3333-4333-8333-333333333333";
			assert.equal(
				toolInbox(OTHER, turn, { dir: h.dir, now, receive: true }),
				"",
			);
			renewLease(OTHER, { dir: h.dir, now });
			await h.round(new Date(now.getTime() + 1000));
			assert.deepEqual(
				h.notices(OWNER).find(({ key: name }) => name === `resolved-${key}`)
					?.issues,
				[42, 43],
			);
			assert.deepEqual(
				h.notices(OTHER).filter(({ key: name }) => name === `resolved-${key}`),
				[],
			);
			rmSync(obstacle, { recursive: true });
			await h.round(new Date(now.getTime() + 2000));
			assert.deepEqual(
				h.notices(OTHER).find(({ key: name }) => name === `resolved-${key}`)
					?.issues,
				[42],
			);
			const rest = h
				.notices(OWNER)
				.find(({ key: name }) => name === `resolved-${key}`);
			assert.deepEqual(rest?.issues, [43]);
			assert.doesNotMatch(rest.text, /#42/);
		});
	}
});

test("retry only cleans the source when its prior transfer was received", async (t) => {
	const h = setup(t);
	h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
	h.wait("shared", 42);
	h.wait("shared", 43);
	await h.round(h.now);
	const now = new Date(h.now.getTime() + 1000);
	h.world.issues[42] = issue(OWNER, OTHER);
	const obstacle = join(h.dir, "notices", `${OWNER}.json.${process.pid}.tmp`);
	mkdirSync(obstacle);
	assert.ok(own(42, OTHER, { dir: h.dir, now, force: true }).moveError);
	assert.deepEqual(
		takeNotices(OTHER, { dir: h.dir, now }).find(
			({ key }) => key === "resolved-shared",
		)?.issues,
		[42],
	);
	rmSync(obstacle, { recursive: true });
	await h.round(new Date(now.getTime() + 1000));
	assert.deepEqual(
		h.notices(OTHER).filter(({ key }) => key === "resolved-shared"),
		[],
	);
	assert.deepEqual(
		h.notices(OWNER).find(({ key }) => key === "resolved-shared")?.issues,
		[43],
	);
});

test("a failed transfer receipt prepare leaves both issues available before retry", async (t) => {
	for (const grouped of [false, true]) {
		await t.test(grouped ? "grouped" : "single", async (t) => {
			const h = setup(t);
			h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
			h.wait("shared", 42);
			h.wait("shared", 43);
			if (grouped) h.wait("companion", 43);
			await h.round(h.now);
			const at = (ms) => new Date(h.now.getTime() + ms);
			h.world.issues[42] = issue(OWNER, OTHER);
			const receipts = join(h.dir, "notice-transfers");
			mkdirSync(receipts, { recursive: true });
			const obstacle = join(receipts, `${OTHER}.json.${process.pid}.tmp`);
			mkdirSync(obstacle);
			assert.ok(
				own(42, OTHER, { dir: h.dir, now: at(1000), force: true }).moveError,
			);
			const turn = "33333333-3333-4333-8333-333333333333";
			const receive = (ms, receipt) =>
				toolInbox(OTHER, turn, {
					dir: h.dir,
					now: at(ms),
					receive: true,
					receipt,
				});
			assert.equal(receive(1200), "");
			rmSync(obstacle, { recursive: true });
			await h.round(at(2000));
			const batch = receive(2200);
			const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
			const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
			assert.ok(inner && tail);
			receive(2400, `${inner} ${tail}`);
			await h.round(at(3000));
			assert.deepEqual(
				h.notices(OTHER).filter(({ state }) => state === "resolved"),
				[],
			);
		});
	}
});

test("three ownership changes in the same instant keep the last unread copy", async (t) => {
	const h = setup(t);
	h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
	h.wait("shared", 42);
	h.wait("shared", 43);
	await h.round(h.now);
	const now = new Date(h.now.getTime() + 1000);
	for (const [from, to] of [
		[OWNER, OTHER],
		[OTHER, OWNER],
		[OWNER, OTHER],
	]) {
		h.world.issues[42] = issue(from, to);
		assert.equal(own(42, to, { dir: h.dir, now, force: true }).moved, 1);
	}
	assert.deepEqual(
		h.notices(OTHER).find(({ key }) => key === "resolved-shared")?.issues,
		[42],
	);
	assert.deepEqual(
		h.notices(OWNER).find(({ key }) => key === "resolved-shared")?.issues,
		[43],
	);
});

test("a retried scoped handoff also preserves an independent due event check", async (t) => {
	const h = setup(t);
	h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
	h.wait("shared", 42);
	h.wait("shared", 43);
	const at = (ms) => new Date(h.now.getTime() + ms);
	openBlocker("independent-event", {
		agent: "main",
		issue: 42,
		wait: "event",
		conclusion: "等待样本",
		checkAt: at(0).toISOString(),
		dir: h.dir,
		now: at(0),
	});
	await h.round(at(0));
	const obstacle = join(h.dir, "notices", `${OTHER}.json.${process.pid}.tmp`);
	mkdirSync(obstacle);
	h.world.issues[42] = issue(OWNER, OTHER);
	assert.ok(
		own(42, OTHER, { dir: h.dir, now: at(1000), force: true }).moveError,
	);
	rmSync(obstacle, { recursive: true });
	await h.round(at(2000));
	assert.deepEqual(
		h.notices(OTHER).find(({ key }) => key === "resolved-shared")?.issues,
		[42],
	);
	assert.ok(
		h
			.notices(OTHER)
			.some(
				({ key, issues }) =>
					key.startsWith("event-transfer-") && issues.includes(42),
			),
	);
});

test("a later verified unread issue keeps its own expiry beyond the resolution window", async (t) => {
	for (const grouped of [false, true]) {
		await t.test(grouped ? "grouped" : "single", async (t) => {
			const h = setup(t);
			h.wait("shared", 42);
			h.wait("shared", 43);
			if (grouped) h.wait("companion", 42);
			h.world.issues[43] = {
				...issue(OWNER),
				comments: undefined,
				error: "claim read failed",
			};
			const at = (hours) => new Date(h.now.getTime() + hours * HOUR);
			await h.round(at(0));
			h.world.issues[43] = issue(OWNER);
			await h.round(at(23));
			const key = grouped ? "resolved-delivery:issue:41" : "resolved-shared";
			const late = peekNotices(OWNER, { dir: h.dir, now: at(25) }).find(
				(notice) => notice.key === key,
			);
			assert.deepEqual(late?.issues, [43]);
			await h.round(at(25));
			assert.deepEqual(
				peekNotices(OWNER, { dir: h.dir, now: at(25) }).find(
					(notice) => notice.key === key,
				),
				late,
			);
			assert.deepEqual(
				takeNotices(OWNER, { dir: h.dir, now: at(46) }).find(
					(notice) => notice.key === key,
				)?.issues,
				[43],
			);
			await h.round(at(46.1));
			assert.ok(!h.notices(OWNER).some((notice) => notice.key === key));
		});
	}
});

test("outside the resolution window a reopened wait withdraws its old unread share", async (t) => {
	const h = setup(t);
	h.wait("shared", 42);
	h.wait("shared", 43);
	h.world.issues[43] = {
		...issue(OWNER),
		comments: undefined,
		error: "claim read failed",
	};
	const at = (hours) => new Date(h.now.getTime() + hours * HOUR);
	await h.round(at(0));
	h.world.issues[43] = issue(OWNER);
	await h.round(at(23));
	assert.deepEqual(
		peekNotices(OWNER, { dir: h.dir, now: at(25) }).find(
			({ key }) => key === "resolved-shared",
		)?.issues,
		[43],
	);
	openBlocker("shared", {
		agent: "main",
		issue: 43,
		wait: "issue:44",
		dir: h.dir,
		now: at(25),
	});
	await h.round(at(25));
	assert.ok(!h.notices(OWNER).some(({ key }) => key === "resolved-shared"));
});

test("handoff retry respects ordinary notice publication and correction evidence", async (t) => {
	for (const [failedAt, correction] of [
		["source", "old received"],
		["source", "correction unread"],
		["target", "correction unread"],
		["target", "correction received"],
		["target", "no evidence"],
		["none", "old received"],
	]) {
		await t.test(`${failedAt}: ${correction}`, async (t) => {
			const h = setup(t);
			h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
			const now = new Date(Math.floor(h.now.getTime() / 1000) * 1000);
			const at = (ms) => new Date(now.getTime() + ms);
			const topic = "notify|33333333-3333-4333-8333-333333333333|#42|topic";
			const notify = (session, text, key = topic) =>
				addNotice(
					session,
					{ key, state: "notify", text, issues: [42] },
					{ dir: h.dir, now: at(300) },
				);
			h.wait("shared", 42);
			h.wait("shared", 43);
			if (correction === "no evidence")
				openBlocker("independent-event", {
					agent: "main",
					issue: 42,
					wait: "event",
					conclusion: "等待样本",
					checkAt: now.toISOString(),
					dir: h.dir,
					now,
				});
			await h.round(at(0));
			notify(OWNER, "old");
			if (correction === "no evidence")
				notify(OWNER, "independent topic", topic.replace(/topic$/, "separate"));

			h.world.issues[42] = issue(OWNER, OTHER);
			const blocker = join(
				h.dir,
				"notices",
				`${failedAt === "source" ? OWNER : OTHER}.json.${process.pid}.tmp`,
			);
			if (failedAt !== "none") mkdirSync(blocker);
			const transfer = own(42, OTHER, {
				dir: h.dir,
				now: at(400),
				force: true,
			});
			assert.equal(Boolean(transfer.moveError), failedAt !== "none");
			if (failedAt === "target") rmSync(blocker, { recursive: true });

			const turn = "44444444-4444-4444-8444-444444444444";
			const receive = (receipt) =>
				toolInbox(OTHER, turn, {
					dir: h.dir,
					now: at(800),
					receive: true,
					receipt,
				});
			if (correction.startsWith("correction")) notify(OTHER, "correction");
			if (correction.endsWith("received")) {
				const preview = receive();
				const inner = preview.match(/中间回执 ([0-9a-f]+)/)?.[1];
				const tail = preview.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
				assert.ok(inner && tail);
				receive(`${inner} ${tail}`);
				assert.deepEqual(h.notices(OTHER), []);
			}
			if (failedAt === "source") rmSync(blocker, { recursive: true });
			await h.round(at(900));
			const unread = takeNotices(OTHER, { dir: h.dir, now: at(950) });
			assert.deepEqual(
				unread.filter(({ key }) => key === topic).map(({ text }) => text),
				correction === "correction unread"
					? ["correction"]
					: correction === "no evidence"
						? ["old"]
						: [],
			);
			assert.deepEqual(
				h.notices(OWNER).find(({ key }) => key === "resolved-shared")?.issues,
				[43],
			);
			if (correction === "no evidence") {
				assert.ok(unread.some(({ text }) => text === "independent topic"));
				assert.ok(unread.some(({ key }) => key.startsWith("event-transfer-")));
			}
		});
	}
});

test("a complete scoped handoff leaves unrelated ordinary unread notices once", async (t) => {
	const h = setup(t);
	h.wait("solo", 42);
	await h.round(h.now);
	const topic = "notify|33333333-3333-4333-8333-333333333333|#43|other";
	addNotice(
		OWNER,
		{ key: topic, state: "notify", text: "other issue", issues: [43] },
		{ dir: h.dir, now: h.now },
	);
	const now = new Date(h.now.getTime() + 1000);
	h.world.issues[42] = issue(OWNER, OTHER);
	assert.equal(own(42, OTHER, { dir: h.dir, now, force: true }).moved, 1);
	assert.deepEqual(
		h.notices(OWNER).map(({ key }) => key),
		[topic],
	);
});

test("Stop at the prior owner preserves ordinary unread work from a failed handoff", async (t) => {
	for (const obstruction of ["target", "source"]) {
		await t.test(obstruction, async (t) => {
			const h = setup(t);
			h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
			h.wait("shared", 42);
			h.wait("shared", 43);
			openBlocker("independent-natural-event", {
				agent: "main",
				issue: 42,
				wait: "event",
				conclusion: "等待复查样本",
				checkAt: h.now.toISOString(),
				dir: h.dir,
				now: h.now,
			});
			await h.round(h.now);
			const key = "notify|33333333-3333-4333-8333-333333333333|#42|topic";
			addNotice(
				OWNER,
				{ key, state: "notify", text: "old", issues: [42] },
				{ dir: h.dir, now: h.now },
			);
			const at = (ms) => new Date(h.now.getTime() + ms);
			h.world.issues[42] = issue(OWNER, OTHER);
			const path = join(
				h.dir,
				"notices",
				`${obstruction === "source" ? OWNER : OTHER}.json.${process.pid}.tmp`,
			);
			mkdirSync(path);
			assert.ok(
				own(42, OTHER, { dir: h.dir, now: at(500), force: true }).moveError,
			);
			rmSync(path, { recursive: true });
			const before = takeNotices(OWNER, {
				dir: h.dir,
				now: at(700),
				ending: true,
			});
			assert.ok(!before.some((notice) => notice.key === key));
			assert.ok(h.notices(OWNER).some((notice) => notice.key === key));
			assert.ok(
				h
					.notices(OWNER)
					.some((notice) => notice.key === "check-independent-natural-event"),
			);
			await h.round(at(1000));
			const after = takeNotices(OTHER, {
				dir: h.dir,
				now: at(1200),
				ending: true,
			});
			assert.deepEqual(
				after.filter((notice) => notice.key === key).map(({ text }) => text),
				["old"],
			);
			assert.ok(after.some(({ key }) => key.startsWith("event-transfer-")));
			assert.ok(!h.notices(OWNER).some((notice) => notice.key === key));
		});
	}
});

test("the successor's own handoff message remains for the prior owner", (t) => {
	const h = setup(t);
	const key = `notify|${OTHER}|#42|handoff`;
	addNotice(
		OWNER,
		{ key, state: "notify", text: "handoff", issues: [42] },
		{ dir: h.dir, now: h.now },
	);
	const now = new Date(h.now.getTime() + 1000);
	assert.equal(own(42, OTHER, { dir: h.dir, now, force: true }).moved, 0);
	assert.equal(moveNotices(OWNER, [OTHER], { dir: h.dir, now }), 0);
	assert.deepEqual(h.notices(OTHER), []);
	const inbox = takeNotices(OWNER, { dir: h.dir, now, ending: true });
	assert.deepEqual(
		inbox.map(({ text }) => text),
		["handoff"],
	);
});

test("an observed ordinary correction remains newer across consecutive handoffs", async (t) => {
	for (const [failure, successor, correction] of [
		["target", "third", "unread"],
		["source", "third", "unread"],
		["target", "original", "unread"],
		["source", "original", "unread"],
		["target", "third", "received"],
		["source", "original", "received"],
		["none", "third", "unread"],
		["none", "original", "unread"],
		["none", "third", "received"],
		["target", "third", "absent"],
		["target", "third", "independent"],
	]) {
		await t.test(`${failure}, ${successor}, ${correction}`, async (t) => {
			const h = setup(t);
			const third = "55555555-5555-4555-8555-555555555555";
			const destination = successor === "original" ? OWNER : third;
			for (const id of [OTHER, third])
				h.world.sessions[id] = { mtimeMs: h.now.getTime() - HOUR };
			const key = "notify|33333333-3333-4333-8333-333333333333|#42|correction";
			const notice = (session, text) =>
				addNotice(
					session,
					{ key, state: "notify", text, issues: [42] },
					{ dir: h.dir, now: h.now },
				);
			h.wait("shared", 42);
			h.wait("shared", 43);
			await h.round(h.now);
			notice(OWNER, "old");
			const obstacle = join(
				h.dir,
				"notices",
				`${failure === "source" ? OWNER : OTHER}.json.${process.pid}.tmp`,
			);
			if (failure !== "none") mkdirSync(obstacle);
			const first = own(42, OTHER, { dir: h.dir, now: h.now, force: true });
			assert.equal(Boolean(first.moveError), failure !== "none");
			if (failure !== "none") rmSync(obstacle, { recursive: true });
			if (correction === "independent")
				addNotice(
					OTHER,
					{
						key: key.replace(/correction$/, "independent"),
						state: "notify",
						text: "independent",
						issues: [42],
					},
					{ dir: h.dir, now: h.now },
				);
			else if (correction !== "absent") notice(OTHER, "correction");
			if (correction === "received")
				takeNotices(OTHER, { dir: h.dir, now: h.now });
			h.world.issues[42] = issue(OTHER, destination);
			own(42, destination, { dir: h.dir, now: h.now, force: true });
			const delivered = takeNotices(destination, { dir: h.dir, now: h.now });
			if (correction === "independent")
				assert.ok(delivered.some(({ text }) => text === "independent"));
			const initial = delivered.filter((notice) => notice.key === key);
			assert.deepEqual(
				initial.map(({ text }) => text),
				correction === "unread" ? ["correction"] : [],
			);
			await h.round(new Date(h.now.getTime() + 1000));
			const remaining = takeNotices(destination, {
				dir: h.dir,
				now: h.now,
			}).filter((notice) => notice.key === key);
			assert.deepEqual(
				remaining.map(({ text }) => text),
				["absent", "independent"].includes(correction) ? ["old"] : [],
			);
		});
	}
});

test("an independent review transfer acknowledged during source cleanup failure is not replayed", async (t) => {
	for (const failure of [false, true]) {
		await t.test(
			failure ? "source cleanup failed" : "normal handoff",
			async (t) => {
				const h = setup(t);
				h.world.sessions[OTHER] = { mtimeMs: h.now.getTime() - HOUR };
				openBlocker("independent-natural-event", {
					agent: "main",
					issue: 42,
					wait: "event",
					conclusion: "等待样本",
					checkAt: h.now.toISOString(),
					dir: h.dir,
					now: h.now,
				});
				await h.round(h.now);
				const obstacle = join(
					h.dir,
					"event-checks",
					`${OWNER}.json.${process.pid}.tmp`,
				);
				if (failure) mkdirSync(obstacle);
				h.world.issues[42] = issue(OWNER, OTHER);
				const handoff = own(42, OTHER, { dir: h.dir, now: h.now, force: true });
				assert.equal(Boolean(handoff.moveError), failure);
				const turn = "44444444-4444-4444-8444-444444444444";
				const read = (receipt) =>
					toolInbox(OTHER, turn, {
						dir: h.dir,
						now: h.now,
						receive: true,
						receipt,
					});
				const batch = read();
				const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
				const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
				assert.ok(inner && tail);
				read(`${inner} ${tail}`);
				if (failure) rmSync(obstacle, { recursive: true });
				await h.round(new Date(h.now.getTime() + 1000));
				assert.ok(
					!takeNotices(OTHER, { dir: h.dir, now: h.now }).some(({ key }) =>
						key.startsWith("event-transfer-"),
					),
				);
				assert.deepEqual(
					readEventChecks(OTHER, { dir: h.dir, now: h.now }),
					[],
				);
			},
		);
	}
});

test("only the live copy of an ordinary notice follows successive handoffs", async (t) => {
	for (const [failure, successor, received] of [
		["source", "third", true],
		["source", "original", true],
		["source", "third", false],
		["source", "original", false],
		["target", "third", false],
		["target", "original", false],
		["none", "third", true],
		["none", "original", false],
	]) {
		await t.test(
			`${failure}, ${successor}, ${received ? "received" : "unread"}`,
			async (t) => {
				const h = setup(t);
				const third = "55555555-5555-4555-8555-555555555555";
				const destination = successor === "original" ? OWNER : third;
				for (const id of [OTHER, third])
					h.world.sessions[id] = { mtimeMs: h.now.getTime() - HOUR };
				const key = "notify|33333333-3333-4333-8333-333333333333|#42|only";
				addNotice(
					OWNER,
					{ key, state: "notify", text: "original", issues: [42] },
					{ dir: h.dir, now: h.now },
				);
				const obstacle = join(
					h.dir,
					"notices",
					`${failure === "source" ? OWNER : OTHER}.json.${process.pid}.tmp`,
				);
				if (failure !== "none") mkdirSync(obstacle);
				h.world.issues[42] = issue(OWNER, OTHER);
				const first = own(42, OTHER, { dir: h.dir, now: h.now, force: true });
				assert.equal(Boolean(first.moveError), failure !== "none");
				if (failure !== "none") rmSync(obstacle, { recursive: true });
				if (received)
					assert.deepEqual(
						takeNotices(OTHER, { dir: h.dir, now: h.now }).map(
							({ text }) => text,
						),
						["original"],
					);
				h.world.issues[42] = issue(OTHER, destination);
				own(42, destination, { dir: h.dir, now: h.now, force: true });
				const early = takeNotices(destination, { dir: h.dir, now: h.now });
				await h.round(new Date(h.now.getTime() + 1000));
				const late = takeNotices(destination, { dir: h.dir, now: h.now });
				assert.deepEqual(
					[...early, ...late]
						.filter((notice) => notice.key === key)
						.map(({ text }) => text),
					received ? [] : ["original"],
				);
			},
		);
	}
});

test("a natural review already transferred follows only its live copy", async (t) => {
	for (const [failure, successor, received, hook = "Stop"] of [
		["source", "third", true],
		["source", "third", false],
		["source", "original", true],
		["source", "original", false],
		["target", "third", false],
		["target", "original", false],
		["target", "original", false, "tool"],
		["none", "third", true],
	]) {
		await t.test(
			`${failure}, ${successor}, ${received ? "received" : "unread"}, ${hook}`,
			async (t) => {
				const h = setup(t);
				const third = "55555555-5555-4555-8555-555555555555";
				const destination = successor === "original" ? OWNER : third;
				for (const id of [OTHER, third])
					h.world.sessions[id] = { mtimeMs: h.now.getTime() - HOUR };
				openBlocker("one-check", {
					agent: "main",
					issue: 42,
					wait: "event",
					conclusion: "等待样本",
					checkAt: h.now.toISOString(),
					dir: h.dir,
					now: h.now,
				});
				await h.round(h.now);
				const obstacle =
					failure === "source"
						? join(h.dir, "event-checks", `${OWNER}.json.${process.pid}.tmp`)
						: join(h.dir, "notices", `${OTHER}.json.${process.pid}.tmp`);
				if (failure !== "none") mkdirSync(obstacle);
				h.world.issues[42] = issue(OWNER, OTHER);
				assert.equal(
					Boolean(
						own(42, OTHER, { dir: h.dir, now: h.now, force: true }).moveError,
					),
					failure !== "none",
				);
				if (failure !== "none") rmSync(obstacle, { recursive: true });
				if (received)
					assert.equal(
						takeNotices(OTHER, { dir: h.dir, now: h.now }).filter(({ key }) =>
							key.startsWith("event-transfer-"),
						).length,
						1,
					);
				h.world.issues[42] = issue(OTHER, destination);
				own(42, destination, { dir: h.dir, now: h.now, force: true });
				const read = (receipt) =>
					toolInbox(destination, OWNER, {
						dir: h.dir,
						now: h.now,
						receive: true,
						receipt,
					});
				const recovered = failure === "target" && successor === "original";
				if (hook === "tool") {
					const batch = read();
					assert.match(batch, /等待样本/);
					const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
					const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
					assert.ok(inner && tail);
					assert.equal(read(`${inner} ${tail}`), "");
				}
				const early = takeNotices(destination, { dir: h.dir, now: h.now });
				if (recovered) {
					const check = () =>
						readEventChecks(destination, { dir: h.dir, now: h.now }).find(
							({ key }) => key === "one-check",
						);
					assert.ok(check().received[42]);
					assert.equal(check().reviewed?.[42], undefined);
					openBlocker("one-check", {
						agent: "main",
						issue: 42,
						session: destination,
						wait: "event",
						conclusion: "等待样本",
						dir: h.dir,
						now: h.now,
					});
					assert.ok(check().reviewed[42]);
				}
				await h.round(new Date(h.now.getTime() + 1000));
				const late = takeNotices(destination, { dir: h.dir, now: h.now });
				assert.equal(
					[...early, ...late].filter(
						({ key }) =>
							key === "check-one-check" || key.startsWith("event-transfer-"),
					).length,
					received || hook === "tool" ? 0 : 1,
					JSON.stringify({ early, late }),
				);
			},
		);
	}
});

test("a new share of the same review preserves a pending handoff", async (t) => {
	const h = setup(t);
	const third = "55555555-5555-4555-8555-555555555555";
	for (const id of [OTHER, third])
		h.world.sessions[id] = { mtimeMs: h.now.getTime() - HOUR };
	for (const issue of [42, 43])
		openBlocker("shared-check", {
			agent: "main",
			issue,
			wait: "event",
			conclusion: "等待样本",
			checkAt: h.now.toISOString(),
			dir: h.dir,
			now: h.now,
		});
	await h.round(h.now);
	const handoff = (number, from, to) => {
		h.world.issues[number] = issue(from, to);
		return own(number, to, { dir: h.dir, now: h.now, force: true });
	};
	assert.equal(handoff(42, OWNER, OTHER).moved, 1);
	const obstacle = join(h.dir, "notices", `${third}.json.${process.pid}.tmp`);
	mkdirSync(obstacle);
	assert.ok(handoff(42, OTHER, third).moveError);
	rmSync(obstacle, { recursive: true });
	assert.equal(handoff(43, OWNER, OTHER).moved, 1);
	const read = (session) =>
		takeNotices(session, { dir: h.dir, now: h.now })
			.filter(({ key }) => key.startsWith("event-transfer-"))
			.flatMap(({ issues }) => issues);
	assert.deepEqual(read(OTHER), [43]);
	await h.round(new Date(h.now.getTime() + 1000));
	assert.deepEqual(read(third), [42]);
	await h.round(new Date(h.now.getTime() + 2000));
	assert.deepEqual(read(third), []);
});

test("unknown transfer evidence keeps the source until the ledger can be read", (t) => {
	const h = setup(t);
	const key = "notify|33333333-3333-4333-8333-333333333333|#42|unknown";
	addNotice(
		OWNER,
		{ key, state: "notify", text: "已转交通知", issues: [42] },
		{ dir: h.dir, now: h.now },
	);
	const sourceWrite = join(
		h.dir,
		"notices",
		`${OWNER}.json.${process.pid}.tmp`,
	);
	mkdirSync(sourceWrite);
	assert.ok(own(42, OTHER, { dir: h.dir, now: h.now, force: true }).moveError);
	rmSync(sourceWrite, { recursive: true });
	assert.ok(
		takeNotices(OTHER, { dir: h.dir, now: h.now }).some(
			(notice) => notice.key === key,
		),
	);
	own(42, OWNER, { dir: h.dir, now: h.now, force: true });
	const ledger = join(h.dir, "notice-transfers", `${OTHER}.json`);
	const contents = readFileSync(ledger, "utf8");
	writeFileSync(ledger, "{");
	const stop = () =>
		takeNotices(OWNER, { dir: h.dir, now: h.now, ending: true });
	assert.throws(
		() => toolInbox(OWNER, OWNER, { dir: h.dir, now: h.now, receive: true }),
		SyntaxError,
	);
	assert.throws(stop, SyntaxError);
	assert.ok(h.notices(OWNER).some((notice) => notice.key === key));
	writeFileSync(ledger, contents);
	assert.deepEqual(stop(), []);
	assert.equal(h.notices(OWNER).length, 0);
});

test("a legacy share keeps its transfer identity when its sibling changes", async (t) => {
	for (const [mutation, taken] of [
		["merge", true],
		["merge", false],
		["Stop", true],
		["Stop", false],
		["tool", true],
		["tool", false],
	]) {
		await t.test(`${mutation}, ${taken ? "received" : "unread"}`, async (t) => {
			const h = setup(t);
			const third = "55555555-5555-4555-8555-555555555555";
			for (const id of [OTHER, third])
				h.world.sessions[id] = { mtimeMs: h.now.getTime() - HOUR };
			for (const issue of [42, 43])
				openBlocker("legacy-check", {
					agent: "main",
					issue,
					wait: "event",
					conclusion: "等待样本",
					checkAt: h.now.toISOString(),
					dir: h.dir,
					now: h.now,
				});
			await h.round(h.now);
			const handoff = (number, from, to, seconds) => {
				h.world.issues[number] = issue(
					OWNER,
					...(from === OWNER ? [to] : [from, to]),
				);
				return own(number, to, {
					dir: h.dir,
					now: new Date(h.now.getTime() + seconds * 1000),
					force: true,
				});
			};
			const stop = (session) =>
				takeNotices(session, { dir: h.dir, now: h.now, ending: true })
					.filter(({ key }) => key.startsWith("event-transfer-"))
					.flatMap(({ issues }) => issues);
			assert.equal(handoff(42, OWNER, OTHER, 1).moved, 1);
			if (mutation !== "merge")
				assert.equal(handoff(43, OWNER, OTHER, 1).moved, 1);
			const oldInbox = join(h.dir, "notices", `${OTHER}.json`);
			const [legacy] = h.notices(OTHER);
			delete legacy.transferPlacements;
			writeFileSync(oldInbox, JSON.stringify([legacy]));
			rmSync(join(h.dir, "notice-transfers", `${OTHER}.json`));
			const obstacle = `${oldInbox}.${process.pid}.tmp`;
			mkdirSync(obstacle);
			assert.ok(handoff(42, OTHER, third, 2).moveError);
			rmSync(obstacle, { recursive: true });
			if (taken) assert.deepEqual(stop(third), [42]);
			if (mutation === "merge") {
				assert.equal(handoff(43, OWNER, OTHER, 3).moved, 1);
			} else if (mutation === "Stop") {
				assert.deepEqual(stop(OTHER), [43]);
			} else {
				const read = (receipt) =>
					toolInbox(OTHER, OTHER, {
						dir: h.dir,
						now: h.now,
						receive: true,
						receipt,
					});
				const batch = read();
				assert.match(batch, /#43/);
				assert.doesNotMatch(batch, /#42/);
				const inner = batch.match(/中间回执 ([0-9a-f]+)/)?.[1];
				const tail = batch.match(/末尾回执 ([0-9a-f-]+)/)?.[1];
				assert.ok(inner && tail);
				assert.equal(read(`${inner} ${tail}`), "");
			}
			handoff(42, third, OTHER, 4);
			assert.deepEqual(stop(OTHER).sort(), [
				...(taken ? [] : [42]),
				...(mutation === "merge" ? [43] : []),
			]);
		});
	}
});
