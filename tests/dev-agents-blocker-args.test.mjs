import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	agentPull,
	harness,
	OWNER,
	openPull,
} from "./dev-agents-patrol-harness.mjs";

// #5344: `state.mjs blocker open` refuses arguments it would otherwise drop,
// misread or store wrongly, and says what is missing.

const files = (run) => {
	const folder = join(run.dir, "blockers");
	return existsSync(folder) ? readdirSync(folder).sort() : [];
};

const event = ["--wait", "event", "--conclusion", "生产出现符合条件的样本"];

test("blocker open refuses what it cannot use and writes no blocker", () => {
	const run = harness();
	try {
		run.state(
			...["blocker", "open", "base-1", "--agent", "main", "--issue", "1"],
			...["--wait", "issue:2"],
		);
		const before = files(run);
		const cases = [
			// One wait condition per registration (ADR-0062).
			[
				["dup-1", "--agent", "main", "--issue", "1"],
				["--wait", "pr:5", "--wait", "issue:6"],
				/STATE_OPTION_REPEATED: --wait 只能写一次.*--wait pr:<n>\|deployed:/,
			],
			[
				["dup-2", "--agent", "main", "--issue", "1", "--issue", "2"],
				["--wait", "issue:6"],
				/STATE_OPTION_REPEATED: --issue 只能写一次/,
			],
			// A missing value is not taken from the next option.
			[
				["time-1", "--agent", "main", "--issue", "1", ...event],
				["--check-at"],
				/STATE_OPTION_VALUE_MISSING: --check-at 缺少值，写带时区的 ISO 8601 时间/,
			],
			[
				["time-2", "--agent", "main", ...event, "--check-at"],
				["--issue", "1"],
				/STATE_OPTION_VALUE_MISSING: --check-at/,
			],
			// A time without its zone would follow the machine's time zone.
			[
				["time-3", "--agent", "main", "--issue", "1", ...event],
				["--check-at", "2026-12-09T10:00:00"],
				/STATE_CHECK_AT_INVALID: 2026-12-09T10:00:00 不是带时区的 ISO 8601 时间/,
			],
			[
				["time-4", "--agent", "main", "--issue", "1", ...event],
				["--check-at", "Dec 9 2026 10:00"],
				/STATE_CHECK_AT_INVALID/,
			],
			// Refusals list the conditions to choose from.
			[
				["event-1", "--agent", "main", "--issue", "1"],
				["--wait", "event"],
				/event 需要 --conclusion.*可选 --wait pr:<n>\|deployed:/,
			],
			[
				["self-1", "--agent", "main", "--issue", "1"],
				["--wait", "blocker:self-1"],
				/self-1 不能等它自己；可选 --wait pr:<n>\|deployed:/,
			],
			// Numbers that would be stored as another number or as null.
			[
				["big-1", "--agent", "main", "--issue", "1"],
				["--wait", "deployed:p1:9007199254740993"],
				/STATE_WAIT_INVALID: .*最大 9007199254740991/,
			],
			[
				["big-2", "--agent", "main", "--issue", "1"],
				["--wait", `pr:${"9".repeat(309)}`],
				/STATE_WAIT_INVALID/,
			],
			[
				["zero-1", "--agent", "main", "--issue", "1"],
				["--wait", "issue:012"],
				/STATE_WAIT_INVALID/,
			],
			[
				["issue-1", "--agent", "main", "--issue", "1e3"],
				["--wait", "issue:2"],
				/STATE_ISSUE_INVALID: 1e3 不是 Issue 编号（十进制正整数/,
			],
			[
				["issue-2", "--agent", "main", "--issue", "9007199254740993"],
				["--wait", "issue:2"],
				/STATE_ISSUE_INVALID/,
			],
			// One key per PR.
			[
				["pr-080", "--agent", "reviewer", "--issue", "1"],
				[],
				/STATE_BLOCKER_KEY_INVALID: pr-080 不是规范的 PR key；写 pr-<编号>/,
			],
			// Without --issue the patrol cannot find who to wake or tell.
			[
				["route-1", "--agent", "main"],
				["--wait", "issue:2"],
				/STATE_ISSUE_REQUIRED: route-1 需要 --issue <n>/,
			],
			[["route-2", "--agent", "main"], event, /STATE_ISSUE_REQUIRED/],
			[
				["route-3", "--agent", "main"],
				["--wait", "deployed:p1:5"],
				/STATE_ISSUE_REQUIRED/,
			],
			[
				["human-9", "--agent", "main", "--who", "user"],
				["--action", "确认一次生产回滚演练", "--reason", "irreversible"],
				/STATE_ISSUE_REQUIRED/,
			],
		];
		for (const [head, tail, message] of cases) {
			const args = ["blocker", "open", ...head, ...tail];
			assert.match(run.rejects(...args), message, args.join(" "));
			assert.deepEqual(files(run), before, `${head[0]}: a blocker was written`);
		}
		// What is valid still registers.
		run.state(
			...["blocker", "open", "event-ok", "--agent", "main", "--issue", "1"],
			...event,
			...["--check-at", "2026-12-09T10:00:00+08:00"],
		);
		run.state(
			...["blocker", "open", "p1-ok", "--agent", "main", "--issue", "#1"],
			...["--wait", "deployed:p1:9007199254740991"],
		);
		run.state("blocker", "open", "pr-80", "--agent", "reviewer");
		run.state("blocker", "open", "disk", "--agent", "main");
		assert.deepEqual(
			files(run),
			[
				...before,
				"disk.json",
				"event-ok.json",
				"p1-ok.json",
				"pr-80.json",
			].sort(),
		);
		assert.equal(run.blocker("event-ok").checkAt, "2026-12-09T02:00:00Z");
		assert.equal(run.blocker("p1-ok").wait.pr, 9007199254740991);
		assert.deepEqual(run.blocker("p1-ok").waiting, [1]);
	} finally {
		run.close();
	}
});

test("a PR has one blocker key, so a round reports it once", async () => {
	const fields = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" };
	const run = harness({
		sessions: { [OWNER]: { mtimeMs: Date.now() } },
		pulls: [agentPull(80, 801, fields)],
		prs: { 80: openPull(80, fields) },
	});
	try {
		run.state("own", "801", "--session", OWNER);
		run.state("blocker", "open", "pr-80", "--agent", "reviewer");
		run.rejects("blocker", "open", "pr-080", "--agent", "reviewer");
		const report = await run.round();
		assert.deepEqual(
			report.findings
				.map((finding) => finding.key)
				.filter((key) => /(^|-)pr-0*80$/.test(key)),
			["pr-80"],
		);
	} finally {
		run.close();
	}
});

test("the registration commands the patrol prints name the Issue", async () => {
	const run = harness({
		targets: ["production"],
		deploy: {
			production: {
				target: "production",
				status: "chain-failed",
				active: [],
				lastWrite: { run: 88, conclusion: "failure" },
				failure: { run: 88 },
				findings: [{ kind: "chain-failed", detail: "最近一次写入 88 失败。" }],
			},
		},
	});
	try {
		const report = await run.round();
		const finding = report.findings.find(
			(item) => item.key === "deploy-production",
		);
		assert.match(
			finding?.text ?? "",
			/`state\.mjs blocker open deploy-production --agent releaser --issue <派单 Issue>`/,
		);
	} finally {
		run.close();
	}
});
