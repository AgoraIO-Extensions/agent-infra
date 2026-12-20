import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handle } from "../scripts/dev-agents/hook.mjs";
import {
	addNotice,
	dropNotices,
	eventCheckSchedule,
	moveNotices,
	openBlocker,
	own,
	peekNotices,
	readEventChecks,
	readTransferReceipts,
	reconcileDeliveryNotice,
	transferredResolution,
	withLock,
	writeEventCheckNotice,
} from "../scripts/dev-agents/state.mjs";

const session = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const turn = "33333333-3333-4333-8333-333333333333";
const receive = "true # agent-infra inbox";
const proof = (context) => {
	const middle = context.match(/^中间回执 ([a-f0-9]{12})$/m)?.[1];
	const tail = context.match(/^末尾回执 ([a-f0-9-]+)$/m)?.[1];
	return middle && tail ? `${middle} ${tail}` : undefined;
};
const body = (context) => context.replace(/\n中间回执 [a-f0-9]+\n/, "");
const text = (result) => result?.hookSpecificOutput?.additionalContext ?? "";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "dev-agents-tool-inbox-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const transcript = join(dir, "rollout.jsonl");
	const owners = (session, since = "original") =>
		writeFileSync(
			join(dir, "owners.json"),
			JSON.stringify({ 42: { session, since } }),
		);
	owners(session);
	const metadata = (payload) =>
		writeFileSync(
			transcript,
			`${JSON.stringify({ type: "session_meta", payload })}\n`,
		);
	metadata({ id: session, source: "vscode", originator: "Codex Desktop" });
	const now = new Date("2026-12-20T01:00:00Z");
	const options = { dir, now, rules: () => "" };
	const payload = {
		hook_event_name: "PreToolUse",
		tool_name: "Bash",
		tool_use_id: "call_1",
		session_id: session,
		turn_id: turn,
		transcript_path: transcript,
		cwd: process.cwd(),
	};
	return {
		owners,
		metadata,
		options,
		tool: (command = "git status", extra = {}) =>
			handle({ ...payload, tool_input: { command }, ...extra }, options),
		toolProcess: (command) =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, ["scripts/dev-agents/hook.mjs"], {
					env: { ...process.env, DEV_AGENTS_STATE_DIR: dir },
					stdio: ["pipe", "pipe", "pipe"],
				});
				let output = "";
				let error = "";
				child.stdout.on("data", (data) => {
					output += data;
				});
				child.stderr.on("data", (data) => {
					error += data;
				});
				child.on("error", reject);
				child.on("close", (code) => {
					if (code || error) reject(new Error(error || `Hook exited ${code}`));
					else resolve(output ? JSON.parse(output) : null);
				});
				child.stdin.end(
					JSON.stringify({ ...payload, tool_input: { command } }),
				);
			}),
		drop: (key) =>
			dropNotices(session, (notice) => notice.key === key, options),
		stop: () => handle({ ...payload, hook_event_name: "Stop" }, options),
		add: (key, text, state = "notify", target = session) =>
			addNotice(target, { key, text, state, issues: [42] }, options),
		peek: (target = session) => peekNotices(target, options),
	};
}

test("guarded tool boundaries hint once and keep a batch until it is acknowledged", async (t) => {
	const h = fixture(t);
	assert.equal(await h.tool(), null);
	h.add("old", "earlier result");
	const denied = await h.tool("git push --force");
	assert.equal(denied?.hookSpecificOutput?.permissionDecision, "deny");
	assert.equal(text(denied), "");
	const attempts = await Promise.all(Array.from({ length: 4 }, () => h.tool()));
	assert.equal(attempts.map(text).filter(Boolean).length, 1);
	assert.match(attempts.map(text).join(""), /agent-infra inbox/);
	assert.doesNotMatch(attempts.map(text).join(""), /earlier result/);
	const batch = text(await h.tool(receive));
	assert.match(body(batch), /earlier result/);
	assert.ok(proof(batch));
	assert.equal(h.peek().length, 1);
	assert.equal(text(await h.tool(receive)), batch);
	h.add("new", "arrived since the batch");
	const next = text(await h.tool(`${receive} ${proof(batch)}`));
	assert.match(body(next), /arrived since the batch/);
	assert.doesNotMatch(next, /earlier result/);
	await h.tool(`${receive} ${proof(next)}`);
	assert.deepEqual(h.peek(), []);
	assert.equal(await h.tool(), null);
	assert.equal(await h.stop(), null);
});

test("a receipt cannot remove a replacement, another thread's notice or a transferred notice", async (t) => {
	const h = fixture(t);
	h.add("same", "old result");
	const batch = text(await h.tool(receive));
	const ack = `${receive} ${proof(batch)}`;
	for (const extra of [
		{ agent_type: "implementer" },
		{ agent_type: "unknown" },
		{ agent_id: other },
		{ tool_target_is_remote: true },
		{ session_id: other },
		{ turn_id: undefined },
		{ tool_use_id: undefined },
		{ transcript_path: undefined },
		{ tool_name: "apply_patch" },
	])
		assert.equal(await h.tool(ack, extra), null);
	h.metadata({ id: session, source: { subagent: "review" } });
	assert.equal(await h.tool(ack), null);
	h.metadata({ id: session, source: "vscode", originator: "Codex Desktop" });
	h.add("same", "corrected result", "failed");
	h.add("independent", "another issue", "check", other);
	const next = text(await h.tool(ack));
	assert.match(body(next), /corrected result/);
	assert.equal(h.peek(other).length, 1);
	h.owners(other);
	assert.doesNotMatch(
		text(await h.tool(`${receive} ${proof(next)}`)),
		/corrected result/,
	);
	assert.equal(h.peek().length, 1);
});

test("an unconfirmed or truncated retrieval falls back to Stop, with the rest of the inbox", async (t) => {
	const h = fixture(t);
	h.add("large", `${"深".repeat(5000)} tail`);
	h.add("other", "valid independent result");
	const batch = text(await h.tool(receive));
	assert.ok(Buffer.byteLength(batch) < 2000);
	assert.ok(proof(batch));
	const [, tail] = proof(batch).split(" ");
	await h.tool(`${receive} ${tail}`);
	assert.equal(text(await h.tool(receive)), batch);
	assert.equal(h.peek().length, 2);
	const stop = await h.stop();
	assert.equal(stop?.decision, "block");
	assert.match(stop.reason, /tail/);
	assert.match(stop.reason, /valid independent result/);
	assert.deepEqual(h.peek(), []);
});

test("a concurrent duplicate receipt does not redisplay the next batch", async (t) => {
	const h = fixture(t);
	for (let i = 0; i < 7; i++) h.add(`n${i}`, `result ${i}`);
	const attempts = await Promise.all(
		Array.from({ length: 4 }, () => h.toolProcess("git status")),
	);
	assert.equal(attempts.map(text).filter(Boolean).length, 1);
	h.add("independent", "new result");
	assert.match(text(await h.toolProcess("git status")), /有未读通知/);
	const first = text(await h.toolProcess(receive));
	const ack = `${receive} ${proof(first)}`;
	const results = await Promise.all(
		Array.from({ length: 4 }, () => h.toolProcess(ack)),
	);
	const next = results.map(text).filter(Boolean);
	assert.equal(next.length, 1);
	assert.equal(await h.toolProcess("git status"), null);
	assert.equal(text(await h.toolProcess(receive)), next[0]);
	assert.match(body(next[0]), /new result/);
	assert.equal(h.peek().length, 3);
});

test("withdrawing and reopening identical text in the same second invalidates the old receipt", async (t) => {
	const h = fixture(t);
	h.add("same", "same content");
	const batch = text(await h.tool(receive));
	h.drop("same");
	h.add("same", "same content");
	const next = text(await h.tool(`${receive} ${proof(batch)}`));
	assert.match(body(next), /same content/);
	assert.notEqual(proof(next), proof(batch));
	assert.equal(h.peek().length, 1);
	assert.equal(await h.tool(`${receive} ${proof(batch)}`), null);
});

test("oversize notifications are acknowledged only after the final segment", async (t) => {
	const h = fixture(t);
	const original = `result ${"测".repeat(815)} done`;
	h.add("oversize", original);
	let batch = text(await h.tool(receive));
	for (let index = 0; index < 2; index += 1) {
		assert.match(body(batch), /本条还有后续分段/);
		assert.ok(proof(batch));
		assert.equal(h.peek()[0].text, original);
		batch = text(await h.tool(`${receive} ${proof(batch)}`));
	}
	assert.match(body(batch), / done/);
	assert.equal(h.peek().length, 1);
	await h.tool(`${receive} ${proof(batch)}`);
	assert.deepEqual(h.peek(), []);
});

test("a tool receipt records natural event delivery separately from a repeat review", async (t) => {
	const h = fixture(t);
	const key = "outside-answer";
	const wait = {
		agent: "main",
		issue: 42,
		wait: "event",
		conclusion: "等待样本",
		session,
		...h.options,
	};
	const { record: blocker } = openBlocker(key, wait);
	const check = eventCheckSchedule(blocker);
	assert.ok(
		writeEventCheckNotice(
			session,
			{
				notice: `check-${key}`,
				text: "确认样本答复",
				issues: [42],
				check: { key, ...check },
				expiresAt: "2026-12-21T01:00:00Z",
			},
			h.options,
		),
	);
	const batch = text(await h.tool(receive));
	assert.equal(readEventChecks(session, h.options)[0].received, undefined);
	await h.tool(`${receive} ${proof(batch)}`);
	let row = readEventChecks(session, h.options)[0];
	assert.ok(row.received[42]);
	assert.equal(row.reviewed, undefined);
	openBlocker(key, wait);
	row = readEventChecks(session, h.options)[0];
	assert.ok(row.reviewed[42]);
	assert.equal(await h.stop(), null);
});

test("an interrupted receipt write leaves unread content for Stop", async (t) => {
	const h = fixture(t);
	h.add("pending", "recover after failed receipt");
	const directory = join(h.options.dir, "notice-tool-receipts");
	mkdirSync(join(directory, `${session}.json`), { recursive: true });
	await assert.rejects(h.tool(receive));
	assert.equal(h.peek().length, 1);
	assert.match((await h.stop())?.reason, /recover after failed receipt/);
});

function sharedEvent(h, issues) {
	const key = "shared-event";
	const wait = {
		agent: "main",
		wait: "event",
		conclusion: "等待样本",
		session,
		...h.options,
	};
	let record;
	for (const issue of issues)
		({ record } = openBlocker(key, { ...wait, issue }));
	assert.ok(
		writeEventCheckNotice(
			session,
			{
				notice: `check-${key}`,
				issues,
				text: `本会话负责的 ${issues.map((issue) => `#${issue}`).join("、")} 在等它`,
				check: { key, ...eventCheckSchedule(record) },
				expiresAt: "2026-12-21T01:00:00Z",
			},
			h.options,
		),
	);
	return wait;
}

test("a failed inbox removal leaves event receipts pending until a tool retry or Stop", async (t) => {
	for (const retry of ["tool", "Stop"])
		await t.test(retry, async (t) => {
			const h = fixture(t);
			const wait = sharedEvent(h, [42]);
			const batch = text(await h.tool(receive));
			const ack = `${receive} ${proof(batch)}`;
			const obstacle = join(
				h.options.dir,
				"notices",
				`${session}.json.${process.pid}.tmp`,
			);
			mkdirSync(obstacle);
			await assert.rejects(h.tool(ack));
			openBlocker("shared-event", { ...wait, issue: 42 });
			let row = readEventChecks(session, h.options)[0];
			assert.deepEqual(row.pending, [42]);
			assert.equal(row.received, undefined);
			assert.equal(row.reviewed, undefined);
			rmSync(obstacle, { recursive: true });
			if (retry === "tool") await h.tool(ack);
			else assert.match((await h.stop()).reason, /#42/);
			row = readEventChecks(session, h.options)[0];
			assert.deepEqual(row.pending, []);
			assert.ok(row.received[42]);
			assert.equal(row.reviewed, undefined);
		});
});

test("a partial event handoff keeps both Issues available to their owners", async (t) => {
	for (const transfer of ["before receipt", "after receipt"])
		await t.test(transfer, async (t) => {
			const h = fixture(t);
			own(43, session, h.options);
			sharedEvent(h, [42, 43]);
			const old = text(await h.tool(receive));
			assert.match(body(old), /#42、#43/);
			const handoff = () => {
				assert.equal(own(43, other, { ...h.options, force: true }).moved, 1);
			};
			if (transfer === "before receipt") handoff();
			else {
				const path = join(h.options.dir, "owners.json");
				const owners = JSON.parse(readFileSync(path, "utf8"));
				owners[43] = { session: other, since: "handoff" };
				writeFileSync(path, JSON.stringify(owners));
			}
			assert.match(text(await h.tool()), /有未读通知/);
			const retained = text(await h.tool(`${receive} ${proof(old)}`));
			assert.match(body(retained), /#42/);
			assert.doesNotMatch(body(retained), /#43/);
			await h.tool(`${receive} ${proof(retained)}`);
			const received = readEventChecks(session, h.options)[0].received;
			assert.ok(received[42]);
			assert.equal(received[43], undefined);
			if (transfer === "after receipt") {
				assert.equal(
					moveNotices(session, [other], { ...h.options, issues: [43] }),
					1,
				);
			}
			h.metadata({ id: other, source: "vscode", originator: "Codex Desktop" });
			const successor = (command) => h.tool(command, { session_id: other });
			const moved = text(await successor(receive));
			assert.match(body(moved), /#43/);
			assert.doesNotMatch(body(moved), /#42/);
			await successor(`${receive} ${proof(moved)}`);
			assert.deepEqual(h.peek(other), []);
		});
});

test("a failed event receipt write can be retried from either inbox hook", async (t) => {
	for (const path of ["tool", "Stop"]) {
		await t.test(path, async (t) => {
			const h = fixture(t);
			const wait = sharedEvent(h, [42]);
			const batch =
				path === "tool" ? text(await h.tool(receive)) : text(await h.tool());
			const read =
				path === "tool" ? () => h.tool(`${receive} ${proof(batch)}`) : h.stop;
			const obstacle = join(
				h.options.dir,
				"event-checks",
				`${session}.json.${process.pid}.tmp`,
			);
			mkdirSync(obstacle);
			await assert.rejects(read);
			let row = readEventChecks(session, h.options)[0];
			assert.deepEqual(row.pending, [42]);
			assert.equal(row.received, undefined);
			rmSync(obstacle, { recursive: true });
			const response = await read();
			if (path === "Stop") assert.match(response.reason, /#42/);
			openBlocker("shared-event", { ...wait, issue: 42 });
			row = readEventChecks(session, h.options)[0];
			assert.deepEqual(row.pending, []);
			assert.ok(row.received[42]);
			assert.ok(row.reviewed[42]);
			assert.equal(await h.stop(), null);
		});
	}
});

test("the inbox rename decides recovery after an interrupted event take", async (t) => {
	for (const committed of [false, true]) {
		await t.test(committed ? "committed" : "prepared", async (t) => {
			const h = fixture(t);
			const wait = sharedEvent(h, [42]);
			const inbox = join(h.options.dir, "notices", `${session}.json`);
			const checks = join(h.options.dir, "event-checks", `${session}.json`);
			const rows = JSON.parse(readFileSync(checks, "utf8"));
			rows[0].received = { 42: h.options.now.toISOString() };
			writeFileSync(`${checks}.taking`, JSON.stringify(rows));
			writeFileSync(`${inbox}.taking`, "[]");
			writeFileSync(`${inbox}.take`, "{}");
			if (committed) renameSync(`${inbox}.taking`, inbox);
			const row = readEventChecks(session, h.options)[0];
			assert.deepEqual(row.pending, committed ? [] : [42]);
			assert.equal(Boolean(row.received?.[42]), committed);
			const response = await h.stop();
			if (committed) assert.equal(response, null);
			else assert.match(response.reason, /#42/);
			openBlocker("shared-event", { ...wait, issue: 42 });
			assert.ok(readEventChecks(session, h.options)[0].reviewed[42]);
		});
	}
});

test("Stop returns committed notices even when final receipt publication fails", async (t) => {
	const h = fixture(t);
	const wait = sharedEvent(h, [42]);
	const checks = join(h.options.dir, "event-checks", `${session}.json`);
	const rename = fs.renameSync;
	const receiptRename = t.mock.method(fs, "renameSync", (from, to) => {
		if (from === `${checks}.taking` && to === checks) {
			const error = new Error("injected EIO during final publication");
			error.code = "EIO";
			throw error;
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const response = await h.stop();
		assert.match(response.reason, /#42/);
		const row = readEventChecks(session, h.options)[0];
		assert.deepEqual(row.pending, []);
		assert.ok(row.received[42]);
		assert.ok(
			receiptRename.mock.calls.some(
				({ arguments: [from] }) => from === `${checks}.taking`,
			),
		);
	} finally {
		receiptRename.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(await h.stop(), null);
	openBlocker("shared-event", { ...wait, issue: 42 });
	assert.ok(readEventChecks(session, h.options)[0].reviewed[42]);
});

test("a lock released between mkdir and stat is retried and acquired once", (t) => {
	const h = fixture(t);
	const lock = join(h.options.dir, ".race.lock");
	mkdirSync(lock);
	const mkdir = fs.mkdirSync;
	let contested = false;
	let callbacks = 0;
	const replacement = t.mock.method(fs, "mkdirSync", (path, ...options) => {
		if (path === lock && !contested) {
			contested = true;
			try {
				mkdir(path, ...options);
			} finally {
				rmSync(lock, { recursive: true });
			}
		}
		return mkdir(path, ...options);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(
			withLock(h.options.dir, "race", () => ++callbacks),
			1,
		);
		assert.equal(callbacks, 1);
		assert.ok(contested);
	} finally {
		replacement.mock.restore();
		syncBuiltinESMExports();
	}
});

test("EEXIST thrown inside a lock callback is propagated unchanged", (t) => {
	const h = fixture(t);
	const error = Object.assign(new Error("callback from fixture"), {
		code: "EEXIST",
	});
	let callbacks = 0;
	assert.throws(
		() =>
			withLock(h.options.dir, "race", () => {
				callbacks += 1;
				throw error;
			}),
		(actual) => actual === error,
	);
	assert.equal(callbacks, 1);
	assert.equal(
		withLock(h.options.dir, "race", () => "released"),
		"released",
	);
});

test("a committed transfer exposes its staged receipt if finalization fails", async (t) => {
	const h = fixture(t);
	own(43, session, h.options);
	reconcileDeliveryNotice(session, "resolved-shared", {
		...h.options,
		due: [42, 43],
		expiresAt: "2026-12-21T01:00:00Z",
		blockerResolution: { version: "sample", conclusion: "等待样本" },
		resolutionFacts: { 42: ["fixture-fact"], 43: ["fixture-fact"] },
	});
	const checks = join(h.options.dir, "notice-transfers", `${other}.json`);
	const rename = fs.renameSync;
	const replacement = t.mock.method(fs, "renameSync", (from, to) => {
		if (from === `${checks}.taking` && to === checks) {
			throw Object.assign(new Error("injected final publication failure"), {
				code: "EIO",
			});
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const result = own(42, other, { ...h.options, force: true });
		assert.equal(result.moved, 1);
		const receipts = readTransferReceipts(other, h.options);
		assert.ok(
			transferredResolution(receipts, 42, result.owner, "fixture-fact"),
		);
		assert.ok(
			replacement.mock.calls.some(
				({ arguments: [from] }) => from === `${checks}.taking`,
			),
		);
	} finally {
		replacement.mock.restore();
		syncBuiltinESMExports();
	}
	h.metadata({ id: other, source: "vscode", originator: "Codex Desktop" });
	assert.match(body(text(await h.tool(receive, { session_id: other }))), /#42/);
});
