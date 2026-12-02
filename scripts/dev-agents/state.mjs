#!/usr/bin/env node
// Local state for Codex sessions in this repository: per-Issue current state
// and log, Issue ownership by main session, and blocker records. The state
// directory is outside the repository and holds redacted text only.

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const FIELDS = ["pr", "worktree", "waiting", "next", "skill"];
export const BLOCKER_TTL_MINUTES = { pr: 30, deploy: 90, global: 30 };

const SECRET_PATTERNS = [
	/\bgh[pousr]_[A-Za-z0-9]{20,}/,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/,
	/\bsk-[A-Za-z0-9_-]{20,}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

export function stateDir(env = process.env) {
	return (
		env.DEV_AGENTS_STATE_DIR ||
		join(homedir(), ".local", "state", "dev-agents", "agent-infra")
	);
}

export function utcNow(now = new Date()) {
	return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function assertRedacted(text) {
	for (const pattern of SECRET_PATTERNS) {
		if (pattern.test(text))
			throw new Error(
				"STATE_SECRET_REJECTED: text looks like a credential; write a location instead",
			);
	}
}

function issueNumber(value) {
	const number = Number(String(value).replace(/^#/, ""));
	if (!Number.isSafeInteger(number) || number < 1)
		throw new Error(`STATE_ISSUE_INVALID: ${value}`);
	return number;
}

function ensureDir(path) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
}

function writeAtomic(path, text) {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, text, { mode: 0o600 });
	renameSync(temp, path);
}

function withLock(dir, name, action) {
	const lock = join(dir, `.${name}.lock`);
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			mkdirSync(lock);
			try {
				return action();
			} finally {
				rmSync(lock, { recursive: true, force: true });
			}
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			if (Date.now() - statSync(lock).mtimeMs > 10_000)
				rmSync(lock, { recursive: true, force: true });
			else execFileSync("sleep", ["0.05"]);
		}
	}
	throw new Error(`STATE_LOCK_TIMEOUT: ${name}`);
}

function issuePath(dir, number) {
	return join(dir, "issues", `${number}.md`);
}

export function parseIssueFile(text) {
	const state = {};
	const log = [];
	let section = "";
	for (const line of text.split("\n")) {
		if (line.startsWith("## ")) section = line.slice(3).trim();
		else if (section === "当前状态") {
			const match = /^- ([a-z]+): ?(.*)$/.exec(line);
			if (match) state[match[1]] = match[2];
		} else if (section === "日志" && line.startsWith("- "))
			log.push(line.slice(2));
	}
	return { state, log };
}

function renderIssueFile(number, state, log) {
	const lines = [`# Issue #${number}`, "", "## 当前状态", ""];
	for (const field of [...FIELDS, "updated"])
		lines.push(`- ${field}: ${state[field] ?? ""}`);
	lines.push("", "## 日志", "", ...log.map((entry) => `- ${entry}`), "");
	return lines.join("\n");
}

export function readIssue(value, { dir = stateDir() } = {}) {
	const number = issueNumber(value);
	const path = issuePath(dir, number);
	return existsSync(path)
		? parseIssueFile(readFileSync(path, "utf8"))
		: { state: {}, log: [] };
}

export function setIssue(
	value,
	fields,
	agent,
	{ dir = stateDir(), now = new Date() } = {},
) {
	const number = issueNumber(value);
	for (const key of Object.keys(fields)) {
		if (!FIELDS.includes(key))
			throw new Error(`STATE_FIELD_INVALID: ${key} (use ${FIELDS.join(", ")})`);
		assertRedacted(String(fields[key]));
	}
	ensureDir(join(dir, "issues"));
	return withLock(dir, `issue-${number}`, () => {
		const { state, log } = readIssue(number, { dir });
		Object.assign(state, fields, {
			updated: `${utcNow(now)} by ${agent || "unknown"}`,
		});
		writeAtomic(issuePath(dir, number), renderIssueFile(number, state, log));
		return state;
	});
}

export function logIssue(
	value,
	agent,
	text,
	{ dir = stateDir(), now = new Date() } = {},
) {
	const number = issueNumber(value);
	assertRedacted(text);
	ensureDir(join(dir, "issues"));
	return withLock(dir, `issue-${number}`, () => {
		const { state, log } = readIssue(number, { dir });
		log.push(
			`${utcNow(now)} ${agent || "unknown"}：${text.replace(/\s*\n\s*/g, " ")}`,
		);
		writeAtomic(issuePath(dir, number), renderIssueFile(number, state, log));
	});
}

function readJson(path, fallback) {
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}

export function owner(value, { dir = stateDir() } = {}) {
	return readJson(join(dir, "owners.json"), {})[issueNumber(value)] ?? null;
}

export function own(
	value,
	session,
	{ dir = stateDir(), now = new Date(), force = false } = {},
) {
	const number = issueNumber(value);
	if (!session) throw new Error("STATE_SESSION_REQUIRED");
	ensureDir(dir);
	return withLock(dir, "owners", () => {
		const path = join(dir, "owners.json");
		const owners = readJson(path, {});
		const current = owners[number];
		if (current && current.session !== session && !force) {
			return { ok: false, owner: current };
		}
		owners[number] = {
			session,
			since: current?.session === session ? current.since : utcNow(now),
		};
		writeAtomic(path, `${JSON.stringify(owners, null, 2)}\n`);
		return { ok: true, owner: owners[number] };
	});
}

function blockerPath(dir, key) {
	if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(key))
		throw new Error(`STATE_BLOCKER_KEY_INVALID: ${key}`);
	return join(dir, "blockers", `${key}.json`);
}

function blockerKind(key) {
	if (key.startsWith("pr-")) return "pr";
	if (key.startsWith("deploy-")) return "deploy";
	return "global";
}

export function blockerExpired(record, now = new Date()) {
	const ttl = BLOCKER_TTL_MINUTES[record.kind] ?? 30;
	return now.getTime() - Date.parse(record.claimedAt) > ttl * 60_000;
}

export function openBlocker(
	key,
	{ agent, issue, dir = stateDir(), now = new Date() } = {},
) {
	ensureDir(join(dir, "blockers"));
	const path = blockerPath(dir, key);
	return withLock(dir, `blocker-${key}`, () => {
		const record = readJson(path, null);
		const waiter = issue ? issueNumber(issue) : null;
		if (
			record &&
			record.status !== "resolved" &&
			!blockerExpired(record, now)
		) {
			if (waiter && !record.waiting.includes(waiter))
				record.waiting.push(waiter);
			writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
			return { investigate: false, record };
		}
		const next = {
			key,
			kind: blockerKind(key),
			status: "investigating",
			investigator: agent || "unknown",
			claimedAt: utcNow(now),
			conclusion:
				record?.status === "resolved" ? "" : (record?.conclusion ?? ""),
			waiting: [
				...new Set([...(record?.waiting ?? []), ...(waiter ? [waiter] : [])]),
			],
		};
		writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
		return { investigate: true, record: next };
	});
}

export function updateBlocker(
	key,
	{ status, conclusion, dir = stateDir(), now = new Date() } = {},
) {
	if (!["located", "waiting", "resolved"].includes(status))
		throw new Error(`STATE_BLOCKER_STATUS_INVALID: ${status}`);
	if (conclusion) assertRedacted(conclusion);
	const path = blockerPath(dir, key);
	return withLock(dir, `blocker-${key}`, () => {
		const record = readJson(path, null);
		if (!record) throw new Error(`STATE_BLOCKER_MISSING: ${key}`);
		Object.assign(
			record,
			{ status, updatedAt: utcNow(now) },
			conclusion ? { conclusion } : {},
		);
		writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
		return record;
	});
}

export function listBlockers({ dir = stateDir() } = {}) {
	const folder = join(dir, "blockers");
	if (!existsSync(folder)) return [];
	return readdirSync(folder)
		.filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")));
}

function noticePath(dir, session) {
	if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(String(session ?? "")))
		throw new Error(`STATE_SESSION_INVALID: ${session}`);
	return join(dir, "notices", `${session}.json`);
}

// Notices are written by the patrol for one main session and read once by
// that session's hooks. A newer notice for the same key replaces an unread one.
export function addNotice(
	session,
	{ key, state, text },
	{ dir = stateDir(), now = new Date() } = {},
) {
	assertRedacted(text);
	const path = noticePath(dir, session);
	ensureDir(join(dir, "notices"));
	return withLock(dir, `notices-${session}`, () => {
		const notices = readJson(path, []).filter((item) => item.key !== key);
		notices.push({ key, state, text, at: utcNow(now) });
		writeAtomic(path, `${JSON.stringify(notices, null, 2)}\n`);
		return notices.length;
	});
}

export function takeNotices(session, { dir = stateDir() } = {}) {
	const path = noticePath(dir, session);
	if (!existsSync(path)) return [];
	return withLock(dir, `notices-${session}`, () => {
		const notices = readJson(path, []);
		if (notices.length > 0) writeAtomic(path, "[]\n");
		return notices;
	});
}

export function renderNotices(notices) {
	if (notices.length === 0) return "";
	return [
		"巡检通知（来自 `node scripts/dev-agents/patrol.mjs`，每条只送达一次）：",
		...notices.map((item) => `- ${item.text}`),
		"按每条的「下一步」处理：需要 Agent 的派给对应 Agent，需要人的告诉用户；不处理时说明原因。",
	].join("\n");
}

function branchIssue(cwd) {
	try {
		const branch = execFileSync(
			"git",
			["-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
		const match = /(?:^|\/)(\d{3,})(?:-|$)/.exec(branch);
		return match ? Number(match[1]) : null;
	} catch {
		return null;
	}
}

export function taskCard({ session, cwd, dir = stateDir() } = {}) {
	const owners = readJson(join(dir, "owners.json"), {});
	const issues = new Set(
		Object.entries(owners)
			.filter(([, value]) => session && value.session === session)
			.map(([number]) => Number(number)),
	);
	const fromBranch = cwd ? branchIssue(cwd) : null;
	if (fromBranch) issues.add(fromBranch);
	const lines = [];
	for (const number of [...issues].sort((a, b) => a - b)) {
		const { state, log } = readIssue(number, { dir });
		const filled = FIELDS.filter((field) => state[field]);
		if (filled.length === 0 && log.length === 0) continue;
		lines.push(
			`- Issue #${number}：${filled.map((field) => `${field}=${state[field]}`).join("；") || "（无当前状态）"}`,
		);
		for (const entry of log.slice(-3)) lines.push(`  - ${entry}`);
	}
	const blockers = listBlockers({ dir }).filter(
		(record) =>
			record.status !== "resolved" &&
			record.waiting.some((number) => issues.has(number)),
	);
	for (const record of blockers) {
		lines.push(
			`- 卡点 ${record.key}：${record.status}，排查者 ${record.investigator}${record.conclusion ? `，结论：${record.conclusion}` : ""}`,
		);
	}
	if (lines.length === 0) return "";
	return [
		"任务卡（来自本地状态 `node scripts/dev-agents/state.mjs`，compact 后据此接续）：",
		...(session ? [`- 本会话 ID：${session}`] : []),
		...lines,
	].join("\n");
}

const usage = `用法（状态目录默认 ~/.local/state/dev-agents/agent-infra，可用 DEV_AGENTS_STATE_DIR 覆盖）：
  state.mjs set <issue> <field>=<value>... --agent <name>   更新当前状态（${FIELDS.join("、")}）
  state.mjs log <issue> <text> --agent <name>               追加一条日志
  state.mjs show <issue>                                    查看当前状态与日志
  state.mjs own <issue> --session <id> [--force]            登记负责的主会话
  state.mjs owner <issue>                                   查看负责的主会话
  state.mjs card [--session <id>] [--cwd <dir>]             输出任务卡
  state.mjs blocker open <key> --agent <name> [--issue <n>] 开始排查或登记在等（key 以 pr-、deploy- 开头，其余为全局卡点）
  state.mjs blocker update <key> <located|waiting|resolved> [--conclusion <text>]
  state.mjs blocker list`;

function option(args, name) {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	args.splice(index, 2);
	return value;
}

export function main(argv = process.argv.slice(2), out = console.log) {
	const args = [...argv];
	const agent = option(args, "--agent");
	const session = option(args, "--session");
	const cwd = option(args, "--cwd");
	const issue = option(args, "--issue");
	const conclusion = option(args, "--conclusion");
	const force = args.includes("--force");
	const rest = args.filter((value) => value !== "--force");
	const [command, ...params] = rest;
	if (command === "set") {
		const fields = Object.fromEntries(
			params.slice(1).map((pair) => {
				const index = pair.indexOf("=");
				if (index < 1) throw new Error(`STATE_FIELD_INVALID: ${pair}`);
				return [pair.slice(0, index), pair.slice(index + 1)];
			}),
		);
		out(JSON.stringify(setIssue(params[0], fields, agent)));
	} else if (command === "log")
		out(
			JSON.stringify(
				logIssue(params[0], agent, params.slice(1).join(" ")) ?? { ok: true },
			),
		);
	else if (command === "show")
		out(JSON.stringify(readIssue(params[0]), null, 2));
	else if (command === "own")
		out(JSON.stringify(own(params[0], session, { force })));
	else if (command === "owner") out(JSON.stringify(owner(params[0])));
	else if (command === "card")
		out(taskCard({ session, cwd: cwd ?? process.cwd() }) || "（无任务卡）");
	else if (command === "blocker" && params[0] === "open")
		out(JSON.stringify(openBlocker(params[1], { agent, issue })));
	else if (command === "blocker" && params[0] === "update") {
		out(
			JSON.stringify(
				updateBlocker(params[1], { status: params[2], conclusion }),
			),
		);
	} else if (command === "blocker" && params[0] === "list")
		out(JSON.stringify(listBlockers(), null, 2));
	else {
		out(usage);
		return command === "--help" || command === "help" || command === undefined
			? 0
			: 1;
	}
	return 0;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		process.exitCode = main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
