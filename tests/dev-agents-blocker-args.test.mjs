import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	ASK_ARGS,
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

test("the production blocker command preserves the diagnosis after a stale write", () => {
	const run = harness();
	try {
		const key = "deploy-production";
		const open = (attempt, timing, registration) => [
			"blocker",
			"open",
			key,
			"--agent",
			"releaser",
			"--failure-attempt",
			attempt,
			"--failure-window",
			timing,
			...(registration ? ["--expect-registration", registration] : []),
		];
		const oldWindow = "2026-12-02T00:00:10Z/2026-12-02T00:00:11Z";
		const newWindow = "2026-12-02T00:00:20Z/2026-12-02T00:00:21Z";
		const old = JSON.parse(run.state(...open("100/1", oldWindow))).record;
		const current = JSON.parse(
			run.state(...open("103/1", newWindow, old.registration)),
		).record;
		run.state(
			"blocker",
			"update",
			key,
			"located",
			"--failure-attempt",
			"103/1",
			"--expect-registration",
			current.registration,
			"--conclusion",
			"当前输入已复核",
		);
		assert.equal(
			JSON.parse(run.state(...open("103/1", newWindow))).investigate,
			false,
		);
		assert.match(
			run.rejects(...open("100/1", oldWindow, old.registration)),
			/STATE_BLOCKER_REGISTRATION_CHANGED/,
		);
		assert.match(
			run.rejects(
				"blocker",
				"update",
				key,
				"resolved",
				"--conclusion",
				"旧运行成功",
			),
			/STATE_BLOCKER_REGISTRATION_CHANGED/,
		);
		const actual = JSON.parse(run.state("blocker", "list"))[0];
		assert.equal(actual.failureAttempt, "103/1");
		assert.equal(actual.conclusion, "当前输入已复核");
	} finally {
		run.close();
	}
});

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
			// Read in its own order: a later word is not the missing value.
			[
				["time-5", "--agent", "main", ...event, "--check-at"],
				["--issue", "1", "2026-12-09T10:00:00Z"],
				/STATE_OPTION_VALUE_MISSING: --check-at/,
			],
			// Days and times that do not exist are not moved to others.
			[
				["time-6", "--agent", "main", "--issue", "1", ...event],
				["--check-at", "2027-02-29T10:00:00+08:00"],
				/STATE_CHECK_AT_INVALID: 2027-02-29T10:00:00\+08:00/,
			],
			[
				["time-7", "--agent", "main", "--issue", "1", ...event],
				["--check-at", "2026-12-09T24:00:00Z"],
				/STATE_CHECK_AT_INVALID/,
			],
			[
				["time-8", "--agent", "main", "--issue", "1", ...event],
				["--check-at", "2026-04-31T10:00:00Z"],
				/STATE_CHECK_AT_INVALID/,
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
			// Low disk space is cleaned by the patrol, never waited on (#5485).
			[
				["disk", "--agent", "main"],
				["--issue", "1"],
				/STATE_BLOCKER_DISK: 磁盘不作为卡点，由巡检清理/,
			],
			[
				["human-9", "--agent", "main", "--who", "user"],
				[
					"--action",
					"确认一次生产回滚演练",
					"--reason",
					"irreversible",
					...ASK_ARGS,
				],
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
		run.state(
			...["blocker", "open", "leap-ok", "--agent", "main", "--issue", "1"],
			...event,
			...["--check-at", "2028-02-29T10:00:00Z"],
		);
		assert.deepEqual(
			files(run),
			[
				...before,
				"event-ok.json",
				"leap-ok.json",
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

test("patrol registration keeps the dispatch Issue and allows production Daily dispatches without one", async () => {
	const failure = (target, id) => ({
		target,
		status: "chain-failed",
		active: [],
		lastWrite: { run: id, conclusion: "failure" },
		failure: { run: id },
		findings: [{ kind: "chain-failed", detail: `最近一次写入 ${id} 失败。` }],
	});
	const run = harness({
		targets: ["production", "p1"],
		deploy: { production: failure("production", 88), p1: failure("p1", 89) },
	});
	try {
		const report = await run.round();
		const production = report.findings.find(
			(item) => item.key === "deploy-production",
		);
		assert.equal(production.state, "chain-failed:88");
		assert.match(
			production.text,
			/带 Issue 的派单.*`state\.mjs blocker open deploy-production --agent releaser --issue <派单 Issue>`/,
		);
		assert.match(
			production.text,
			/无 Issue 的 Daily 派单.*`state\.mjs blocker open deploy-production --agent releaser`/,
		);
		assert.match(
			production.text,
			/生产发版仍须有 Daily 生产发版派单或写明原因的紧急修复派单/,
		);
		const preview = report.findings.find((item) => item.key === "deploy-p1");
		assert.equal(preview.state, "chain-failed:89");
		assert.match(
			preview.text,
			/`state\.mjs blocker open deploy-p1 --agent releaser --issue <派单 Issue>`/,
		);
		assert.doesNotMatch(preview.text, /Daily|deploy-p1 --agent releaser`/);
	} finally {
		run.close();
	}
});

// #5344 is about `blocker open`; the other commands keep their parsing.
test("the stricter parsing applies to blocker open only", () => {
	const run = harness();
	try {
		run.state("set", "80", "pr=#81");
		assert.equal(JSON.parse(run.state("show", "080")).state.pr, "#81");
		run.state("blocker", "open", "github", "--agent", "main");
		run.state(
			"blocker",
			"update",
			"github",
			"located",
			"--conclusion",
			"-- urgent",
		);
		assert.equal(run.blocker("github").conclusion, "-- urgent");
		// A value starting with dashes is still a value in blocker open.
		run.state(
			...["blocker", "open", "dash-ok", "--agent", "main", "--issue", "1"],
			...["--wait", "event", "--conclusion", "-- 生产样本"],
		);
		assert.equal(run.blocker("dash-ok").conclusion, "-- 生产样本");
	} finally {
		run.close();
	}
});

// An older state.mjs stored `pr-080`; the owner is told a command that works.
test("an old non-canonical PR blocker gets a migration its owner can run", async () => {
	const run = harness({ sessions: { [OWNER]: { mtimeMs: Date.now() } } });
	try {
		run.state("own", "801", "--session", OWNER);
		const now = new Date();
		mkdirSync(join(run.dir, "blockers"), { recursive: true });
		writeFileSync(
			join(run.dir, "blockers", "pr-080.json"),
			JSON.stringify({
				key: "pr-080",
				kind: "pr",
				status: "investigating",
				investigator: "reviewer",
				claimedAt: now.toISOString(),
				updatedAt: now.toISOString(),
				waiting: [801],
			}),
		);
		await run.round(now);
		const text = run
			.notices(OWNER)
			.find((item) => item.text.includes("pr-080"))?.text;
		assert.match(text ?? "", /旧版登记的非规范 PR key/);
		const commands = [
			...(text ?? "").matchAll(
				/`node scripts\/dev-agents\/state\.mjs ([^`]+)`|`state\.mjs ([^`]+)`/g,
			),
		].map((match) => match[1] ?? match[2]);
		const update = commands.find((item) =>
			item.startsWith("blocker update pr-080 resolved"),
		);
		const open = commands.find((item) =>
			item.startsWith("blocker open pr-80 "),
		);
		assert.ok(update && open, text);
		// Both commands run as printed, with the placeholders filled in.
		run.state(
			...update
				.replace('"<结果>"', "已改登记 pr-80")
				.replace(/ --conclusion .*$/, "")
				.split(" "),
			"--conclusion",
			"已改登记 pr-80",
		);
		assert.equal(run.blocker("pr-080").status, "resolved");
		run.state(...open.replace("<name>", "reviewer").split(" "));
		assert.deepEqual(run.blocker("pr-80").waiting, [801]);
	} finally {
		run.close();
	}
});

// #5318 AC-1: a person's task is refused until it is written for the user
// (ADR-0064). The person's tasks registered around 2026-12-07, from the local
// state records (human-5122 from the Issue's quote), with links and hosts
// redacted: as registered, and with every other field complete.
const ASKS_20261207 = [
	[
		"human-5143-sso-publisher",
		"公司SSO服务现任发布方",
		"external",
		"上线已审合 StaticSpaces !23 的 p2 OIDC discovery/JWKS 两条精确路由，保留原认证与其他路由；交回发布 source/revision 和严格 HTTPS 200、issuer/JWKS 回执。",
	],
	[
		"human-5081",
		"Connection来源配置维护方",
		"external",
		"沿EP-1210回读历史回执专用配置维护入口和已批材料保护引用，先交批准公开JWK及scope；代码/0116已发布，无需重发。私钥/DB连接/JWS全文勿贴工单。交接：https://tracker.example/browse/EP-1209",
	],
	[
		"human-3054",
		"阿里云 ECI 技术支持",
		"external",
		"确认原 ECI 实例在 UID1000、只读根、drop ALL、NoNewPrivs、RuntimeDefault 下，如何支持标准 Codex workspace-write 所需的 bubblewrap/namespace；原 unshare(0) 返回 errno1。答复实际限制及已有受支持运行方式。",
	],
	[
		"human-4351",
		"阿里云 ACK/ECI 托管网络维护方",
		"external",
		"核对#4351原M在2026-12-04 20:16:58–20:17:04 UTC的两条归档连接（7423097033），回送ECI收包、实际源/端口、策略判定与回程；或交付已有获准只读入口。无记录请明确说明；不新建日志/扩权/改网络，不断言任一连接唯一对应HTTPS。",
	],
	[
		"human-5122",
		"ACK执行器安装维护方",
		"external",
		"交付5122正式受限安装者绑定/ACK_4438_INSTALLATION及原UID具名18对象……Secret配额76/76而原清单至少80",
	],
	[
		"human-4993",
		"原AWS账号管理员",
		"external",
		"沿现有受保护供应链交付仅限已批准检查点业务前缀数据面及必要桶只读权限的运行凭据原引用，或为原供应身份开放该固定限权会话供应入口；凭据值不经Issue/日志/共享归档",
	],
	[
		"human-5214-ac6-scope",
		"user",
		"scope",
		"决定是否批准既有5214-ac6-disposition-proposal.md的单次历史流程差异处置：仅PR5218，先另票正式文档评审生效，再复核AC6；不追认角色、不改未来权限、不重评重合入，原unknown与一次测量上限保持",
	],
];

test("a person's task is refused until it is written for the user, replaying the asks of 2026-12-07", () => {
	const run = harness();
	try {
		const open = (key, who, reason, action, rest = []) => [
			...["blocker", "open", key, "--agent", "main", "--issue", "5318"],
			...["--who", who, "--action", action, "--reason", reason],
			...rest,
		];
		for (const [key, who, reason, action] of ASKS_20261207) {
			// As registered then: no recommendation, consequence, workaround or
			// reversibility, and a request the user cannot act on.
			const then = run.rejects(...open(key, who, reason, action));
			for (const missing of [
				/缺少推荐答案（--recommend）/,
				/缺少不做会怎样（--if-not）/,
				/缺少考虑过的绕过方式，以及为什么 Agent 不能自己绕过（--workaround）/,
				/写明推荐的做法是否可回退（--reversible yes\|no）/,
			])
				assert.match(then, missing, key);
			// Everything else complete, the request alone is still refused.
			const alone = run.rejects(...open(key, who, reason, action, ASK_ARGS));
			assert.match(
				alone,
				/STATE_ASK_INVALID: .*不完整[\s\S]*--action (有 \d+ 字，超过 80 字|主要由编号、哈希或运行 ID 组成)/,
				key,
			);
			assert.doesNotMatch(alone, /缺少推荐答案/, key);
		}
		assert.deepEqual(files(run), []);
		// Each missing part is named on its own.
		const good = "是否保留对模型账户维护方的依赖";
		const complete = [
			...["--recommend", "不保留，改用已有测试账户完成验证"],
			...["--if-not", "Agent 新建验证一直停着"],
			...["--workaround", "已查过现有测试账户能覆盖 AC，去掉依赖要你同意"],
			...["--reversible", "yes"],
		];
		for (const [flag, message] of [
			["--recommend", /缺少推荐答案（--recommend）/],
			["--if-not", /缺少不做会怎样（--if-not）/],
			["--workaround", /缺少考虑过的绕过方式/],
			["--reversible", /写明推荐的做法是否可回退/],
		]) {
			const index = complete.indexOf(flag);
			const without = complete.filter(
				(_, at) => at !== index && at !== index + 1,
			);
			assert.match(
				run.rejects(...open("human-5318", "user", "scope", good, without)),
				message,
				flag,
			);
		}
		// No answer deadline for a step that cannot be undone or an identity
		// action, and a deadline is a time with its zone.
		for (const [reason, rest, message] of [
			[
				"scope",
				[
					...complete.slice(0, -1),
					"no",
					"--deadline",
					"2026-12-31T10:00:00+08:00",
				],
				/没有答复期限/,
			],
			[
				"identity",
				[...complete, "--deadline", "2026-12-31T10:00:00+08:00"],
				/没有答复期限/,
			],
			[
				"scope",
				[...complete, "--deadline", "2026-12-31 10:00"],
				/不是带时区的 ISO 时间/,
			],
		])
			assert.match(
				run.rejects(...open("human-5318", "user", reason, good, rest)),
				message,
			);
		assert.deepEqual(files(run), []);
		// Complete, it is accepted; a step that can be undone gets a day.
		run.state(...open("human-5318", "user", "scope", good, complete));
		const record = run.blocker("human-5318");
		assert.deepEqual(
			{ ...record.ask, deadline: typeof record.ask.deadline },
			{
				who: "user",
				action: good,
				reason: "scope",
				recommend: "不保留，改用已有测试账户完成验证",
				ifNot: "Agent 新建验证一直停着",
				workaround: "已查过现有测试账户能覆盖 AC，去掉依赖要你同意",
				reversible: true,
				deadline: "string",
			},
		);
		const day = Date.parse(record.ask.deadline) - Date.parse(record.updatedAt);
		assert.equal(day, 24 * 3_600_000);
		// A product name with a short number, a version and an amount with its
		// unit read as business language.
		for (const [key, action] of [
			["human-5318-a", "是否允许升级到 PostgreSQL16"],
			["human-5318-b", "确认先发布 v0.1.18 再合入 PR #5218"],
			["human-5318-c", "批准删除 84 个生产 PVC（1680GiB）"],
		]) {
			run.state(...open(key, "user", "scope", action, complete));
			assert.equal(run.blocker(key).ask.action, action);
		}
	} finally {
		run.close();
	}
});
