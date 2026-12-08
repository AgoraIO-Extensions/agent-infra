#!/usr/bin/env node
// Local state for Codex sessions in this repository: per-Issue current state
// and log, Issue ownership by main session, and blocker records. The state
// directory is outside the repository and holds redacted text only.

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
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
export const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The only reasons a main session may wait for a person (ADR-0062). An
// external party acts on `external`; the user acts on the others.
export const ASK_REASONS = {
	irreversible: "不可逆操作需要确认",
	identity: "只有用户本人能做的身份动作",
	scope: "需要改 AC 或产品范围的决定",
	external: "外部方的交付或回复",
};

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

// A decimal positive integer no larger than Number.MAX_SAFE_INTEGER, or null.
export function positiveNumber(text) {
	if (!/^[1-9]\d*$/.test(String(text ?? ""))) return null;
	const number = Number(text);
	return Number.isSafeInteger(number) ? number : null;
}

const NUMBER_HELP = `十进制正整数，不带前导零，最大 ${Number.MAX_SAFE_INTEGER}`;

function issueNumber(value) {
	const number = Number(String(value).replace(/^#/, ""));
	if (!Number.isSafeInteger(number) || number < 1)
		throw new Error(`STATE_ISSUE_INVALID: ${value}`);
	return number;
}

// The Issue a blocker registration names: only a decimal positive safe
// integer, so `1e3` or a number past 2^53 is not stored as another Issue.
function blockerIssue(value) {
	const number = positiveNumber(String(value).replace(/^#/, ""));
	if (number === null)
		throw new Error(
			`STATE_ISSUE_INVALID: ${value} 不是 Issue 编号（${NUMBER_HELP}）`,
		);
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
	return readOwners({ dir })[issueNumber(value)] ?? null;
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

// Ownership: which main session owns each Issue and whether that session can
// still work. The §5.3 claim chain on GitHub decides the owner; owners.json
// caches it, and the patrol reconciles the cache every round.

// A session whose lease (renewed by its hooks every turn) is older than this is
// idle: another session may take over its Issues (ADR-0064).
export const LEASE_HOURS = 2;

const ROLLOUT =
	/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl(?:\.zst)?$/i;

// A Codex thread has one or more rollout files: a continued thread writes
// `<thread>_<segment>.jsonl` and older segments may be compressed to `.zst`.
// The thread is as recent as its newest file; archiving moves files out of
// sessions/, so archived only counts when no live file remains.
export function codexSessions(codexHome) {
	const found = new Map();
	const walk = (folder, archived) => {
		if (!existsSync(folder)) return;
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isDirectory()) walk(path, archived);
			else {
				const match = ROLLOUT.exec(entry.name);
				if (!match) continue;
				const known = found.get(match[1]);
				if (known && archived) continue;
				const mtimeMs = statSync(path).mtimeMs;
				if (!known || mtimeMs > known.mtimeMs)
					found.set(match[1], { archived, mtimeMs, path });
			}
		}
	};
	walk(join(codexHome, "sessions"), false);
	walk(join(codexHome, "archived_sessions"), true);
	return found;
}

// The service ends every turn of a session it has blocked with this error and
// asks for a new session; the session cannot continue.
const SESSION_BLOCKED = /会话已被网络安全策略屏蔽|session is blocked by cyber/i;
const TAIL_BYTES = 1024 * 1024;

// readTail() reads at most the last `bytes` of a file, so rollouts and
// transcripts of any size are read in bounded time.
export function readTail(path, bytes = TAIL_BYTES) {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, bytes);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

// sessionBlocked() reads the end of a rollout: the session is blocked when its
// last finished turn ended with the service's block error.
export function sessionBlocked(path, read = readTail) {
	if (!path?.endsWith(".jsonl")) return false;
	const lines = read(path).split("\n");
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		if (!lines[index].includes('"task_complete"')) continue;
		try {
			const payload = JSON.parse(lines[index]).payload ?? {};
			if (payload.type !== "task_complete") continue;
			return SESSION_BLOCKED.test(String(payload.error?.message ?? ""));
		} catch {
			// A line cut at the start of the tail or not an event: keep looking.
		}
	}
	return false;
}

export function sessionStatus(id, sessions, now = new Date()) {
	if (!id) return "missing";
	const entry = sessions.get(id);
	const fresh = (at) => now.getTime() - at <= LEASE_HOURS * 3_600_000;
	// A non-Codex session (Kiro) is judged only by the lease it renews.
	if (!UUID.test(id)) {
		const renewed = Date.parse(entry?.renewedAt ?? "");
		if (Number.isNaN(renewed)) return "unknown";
		return fresh(renewed) ? "active" : "idle";
	}
	if (!entry || entry.archived) return "gone";
	if (entry.blocked) return "blocked";
	// Once any session holds a lease, a Codex thread is judged by its own
	// lease only (`null`: it has none), so a queued message that writes its
	// rollout does not make it active. Without any lease yet (hooks not
	// installed or not run since leases came in), the time of its last turn
	// event, which a queued message does not write; a rollout read without a
	// reliable turn time (`null`) is idle. The newest rollout write is used
	// only where the rollout was not read at all (`undefined`).
	if (entry.renewedAt === undefined) {
		if (entry.turnAt === null) return "idle";
		const turn = Number.isFinite(entry.turnAt) ? entry.turnAt : entry.mtimeMs;
		return fresh(turn) ? "active" : "idle";
	}
	const renewed = Date.parse(entry.renewedAt ?? "");
	return !Number.isNaN(renewed) && fresh(renewed) ? "active" : "idle";
}

// Leases: every hook event of a main session renews its lease, so its time is
// the session's last hook event. Each session has its own file: a renewal
// neither waits on nor rewrites another session's lease, and an expired lease
// is kept, so the session reads as idle rather than unknown.
function leasePath(dir, session) {
	if (!SESSION_ID.test(String(session ?? "")))
		throw new Error(`STATE_SESSION_INVALID: ${session}`);
	return join(dir, "leases", `${session}.json`);
}

export function readLeases({ dir = stateDir() } = {}) {
	const folder = join(dir, "leases");
	const leases = {};
	if (!existsSync(folder)) return leases;
	for (const name of readdirSync(folder)) {
		if (!name.endsWith(".json")) continue;
		try {
			const at = readJson(join(folder, name), null)?.renewedAt;
			if (typeof at === "string") leases[name.slice(0, -".json".length)] = at;
		} catch {
			// A file that is not a lease is skipped.
		}
	}
	return leases;
}

export function renewLease(
	session,
	{ dir = stateDir(), now = new Date() } = {},
) {
	const path = leasePath(dir, session);
	ensureDir(join(dir, "leases"));
	writeAtomic(path, `${JSON.stringify({ renewedAt: utcNow(now) })}\n`);
	return true;
}

// withLeases() adds each session's lease to a map of Codex sessions: once
// any lease exists, a Codex session without one gets `renewedAt: null`. A
// non-Codex session appears with its lease only.
export function withLeases(sessions, leases) {
	const merged = new Map(sessions);
	const leased = Object.keys(leases ?? {}).length > 0;
	if (leased)
		for (const [id, entry] of merged)
			if (UUID.test(id)) merged.set(id, { ...entry, renewedAt: null });
	for (const [id, renewedAt] of Object.entries(leases ?? {})) {
		const entry = merged.get(id);
		if (entry) merged.set(id, { ...entry, renewedAt });
		else if (!UUID.test(id)) merged.set(id, { renewedAt });
	}
	return merged;
}

// readOwners() is the cached owner of each Issue.
export function readOwners({ dir = stateDir() } = {}) {
	return readJson(join(dir, "owners.json"), {});
}

// markBlocked() records on each listed session's rollout entry whether the
// service has blocked it; a rollout that cannot be read counts as not blocked.
export function markBlocked(
	sessions,
	ids,
	blocked = sessionBlocked,
	turnAt = lastTurnAt,
) {
	for (const id of ids) {
		const entry = sessions.get(id);
		if (!entry || entry.archived || entry.blocked !== undefined) continue;
		try {
			entry.blocked = blocked(entry.path);
		} catch {
			entry.blocked = false;
		}
		try {
			entry.turnAt = turnAt(entry.path);
		} catch {
			entry.turnAt = null;
		}
	}
	return sessions;
}

// lastTurnAt() is the time of the last turn event (start, completion or
// abort) of a rollout, reading back from the end up to TURN_SCAN_BYTES; null
// when none is found there, so no reliable turn time exists.
const TURN_SCAN_BYTES = [1, 4, 16, 64].map((mib) => mib * 1024 * 1024);

export function lastTurnAt(
	path,
	read = readTail,
	size = (file) => statSync(file).size,
) {
	if (!path?.endsWith(".jsonl")) return null;
	const total = size(path);
	for (const bytes of TURN_SCAN_BYTES) {
		const lines = read(path, bytes).split("\n");
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index];
			if (!/"(task_started|task_complete|turn_aborted)"/.test(line)) continue;
			try {
				const record = JSON.parse(line);
				if (record.type !== "event_msg") continue;
				const at = Date.parse(record.timestamp ?? "");
				if (Number.isFinite(at)) return at;
			} catch {
				// A line cut at the start of the window or not an event.
			}
		}
		if (total <= bytes) break;
	}
	return null;
}

// ownedBy() lists the Issues the cache records for a session.
export function ownedBy(session, { dir = stateDir() } = {}) {
	if (!session) return [];
	return Object.entries(readOwners({ dir }))
		.filter(([, value]) => value?.session === session)
		.map(([number]) => Number(number));
}

// ownerStatus() is the owner of an Issue with the state of its session.
export function ownerStatus(
	value,
	{ dir = stateDir(), home = codexHome(), now = new Date() } = {},
) {
	const record = owner(value, { dir });
	if (!record) return null;
	const sessions = withLeases(
		markBlocked(codexSessions(home), [record.session]),
		readLeases({ dir }),
	);
	return { ...record, status: sessionStatus(record.session, sessions, now) };
}

// How able a session is to work: an active one more than an idle one, and an
// idle one more than one that is blocked, gone or not a Codex session.
const ABILITY = { active: 2, idle: 1 };
const ability = (status) => ABILITY[status] ?? 0;

// reconcileOwners() is pure. `issues` maps the Issues GitHub answered for to
// { open, claim }, claim being the §5.3 claimed session. An open Issue routes
// to its claimed session, and the cache follows, except while the cached
// session can work and is more able to than the claimed one (it took the Issue
// over without posting the handoff comment): the cached session then keeps
// the Issue and is asked to post the comment, so no second writer is started.
// Closed Issues leave routing and the cache; Issues GitHub did not answer for
// keep their cached owner.
export function reconcileOwners(cache, issues, status) {
	const owners = {};
	const corrections = [];
	const mismatches = [];
	const closed = [];
	const numbers = new Set([
		...Object.keys(cache).map(Number),
		...[...issues.keys()].map(Number),
	]);
	for (const number of [...numbers].sort((a, b) => a - b)) {
		const cached = cache[number];
		const read = issues.get(number);
		if (!read) {
			if (cached) owners[number] = cached;
			continue;
		}
		if (!read.open) {
			if (cached) closed.push(number);
			continue;
		}
		const claimed = read.claim;
		if (!claimed || claimed === cached?.session) {
			if (cached) owners[number] = cached;
			continue;
		}
		const kept = ability(status(cached?.session));
		if (kept > 0 && kept > ability(status(claimed))) {
			owners[number] = cached;
			mismatches.push({
				issue: number,
				claimed,
				status: status(claimed),
				cached: cached.session,
			});
			continue;
		}
		owners[number] = { session: claimed };
		corrections.push({ issue: number, from: cached?.session, to: claimed });
	}
	return { owners, corrections, mismatches, closed };
}

// applyOwners() writes a reconciliation back to the cache. A correction is
// skipped when the entry changed since it was read, for example because a
// session claimed the Issue in the meantime.
export function applyOwners(
	{ corrections, closed },
	{ dir = stateDir(), now = new Date() } = {},
) {
	if (corrections.length === 0 && closed.length === 0) return;
	ensureDir(dir);
	withLock(dir, "owners", () => {
		const path = join(dir, "owners.json");
		const owners = readJson(path, {});
		for (const number of closed) delete owners[number];
		for (const { issue, from, to } of corrections)
			if (owners[issue]?.session === from)
				owners[issue] = { session: to, since: utcNow(now) };
		writeAtomic(path, `${JSON.stringify(owners, null, 2)}\n`);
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

// Built-in blockers carry their condition in the key: `pr-<n>` waits on that
// PR, `deploy-<target>` is the releaser's record of a failing deploy chain,
// and `disk` and `github` are global conditions. Every other blocker declares
// one wait condition (ADR-0062).
export function builtinBlocker(key) {
	return (
		(/^pr-\d+$/.test(key) && positiveNumber(key.slice(3)) !== null) ||
		/^deploy-(?:production|p[1-5])$/.test(key) ||
		key === "disk" ||
		key === "github"
	);
}

export const WAIT_CONDITIONS = [
	"pr:<n>",
	"deployed:<production|p1-p5>:<PR>",
	"issue:<n>",
	"blocker:<key>",
	"event",
];
// The conditions the patrol cannot read; their owner checks them at checkAt.
export const TIMED_WAITS = new Set(["person", "event"]);
// A person's task or an event is first checked this long after it was
// registered, unless --check-at says otherwise.
export const CHECK_HOURS = 24;
// --check-at takes an ISO 8601 date and time with its zone, so the time
// does not depend on the machine's time zone.
const ISO_WITH_ZONE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
// validCheckAt() accepts only a real calendar date and time with its zone:
// Date.parse() would move 2027-02-29 to March 1st.
export function validCheckAt(text) {
	const match = ISO_WITH_ZONE.exec(String(text ?? ""));
	if (!match) return false;
	const [year, month, day, hour, minute, second] = match
		.slice(1, 7)
		.map((part) => Number(part ?? 0));
	const date = new Date(Date.UTC(year, month - 1, day));
	const zone =
		match[7] === "Z" ? [0, 0] : match[7].slice(1).split(":").map(Number);
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day &&
		hour <= 23 &&
		minute <= 59 &&
		second <= 59 &&
		zone[0] <= 14 &&
		zone[1] <= 59 &&
		Number.isFinite(Date.parse(text))
	);
}

const CHECK_AT_HELP =
	"带时区的 ISO 8601 时间，例如 2026-12-09T02:00:00Z 或 2026-12-09T10:00:00+08:00";
const WAIT_HELP = `--wait ${WAIT_CONDITIONS.join("|")}（pr 只指本仓库的 PR，其他仓库的 PR 用 event；event 用 --conclusion 写明在等什么，可加 --check-at <带时区的 ISO 时间>）`;

// parseWait() reads one --wait value, or returns null when it is none.
export function parseWait(text) {
	const value = String(text ?? "").trim();
	const numbered = /^(pr|issue):#?(\d+)$/.exec(value);
	if (numbered) {
		const number = positiveNumber(numbered[2]);
		return number === null
			? null
			: { kind: numbered[1], [numbered[1]]: number };
	}
	const deployed = /^deployed:(production|p[1-5]):#?(\d+)$/.exec(value);
	if (deployed) {
		const pr = positiveNumber(deployed[2]);
		return pr === null ? null : { kind: "deployed", target: deployed[1], pr };
	}
	const blocker = /^blocker:([a-z0-9][a-z0-9._-]{0,80})$/.exec(value);
	if (blocker) return { kind: "blocker", key: blocker[1] };
	return value === "event" ? { kind: "event" } : null;
}

// blockerCondition() is the wait condition a registration declares: none for
// a built-in key, `person` for a person's task, otherwise the --wait value.
function blockerCondition(key, { task, wait, conclusion, checkAt, dir }) {
	const reject = (code, text) => {
		throw new Error(`${code}: ${text}`);
	};
	let condition = null;
	if (builtinBlocker(key)) {
		if (wait)
			reject("STATE_WAIT_BUILTIN", `${key} 的等待条件由 key 决定，不带 --wait`);
	} else if (task) {
		if (wait)
			reject(
				"STATE_WAIT_PERSON",
				"人工事项的等待条件是人做完这件事，不带 --wait",
			);
		condition = { kind: "person" };
	} else {
		condition = parseWait(wait);
		if (!condition)
			reject(
				"STATE_WAIT_INVALID",
				`${key} 需要 ${WAIT_HELP}；编号写${NUMBER_HELP}；只有 pr-<n>、deploy-<目标>、disk、github 不带 --wait`,
			);
		if (condition.kind === "blocker") {
			if (condition.key === key)
				reject("STATE_WAIT_INVALID", `${key} 不能等它自己；可选 ${WAIT_HELP}`);
			if (!existsSync(blockerPath(dir, condition.key)))
				reject(
					"STATE_WAIT_BLOCKER_MISSING",
					`没有卡点 ${condition.key}；可选 ${WAIT_HELP}`,
				);
		}
		if (condition.kind === "event" && !String(conclusion ?? "").trim())
			reject(
				"STATE_WAIT_INVALID",
				`event 需要 --conclusion "<在等什么>"；可选 ${WAIT_HELP}`,
			);
	}
	if (checkAt === undefined) return condition;
	if (!TIMED_WAITS.has(condition?.kind))
		reject("STATE_CHECK_AT_UNUSED", "只有人工事项和 event 带 --check-at");
	if (!validCheckAt(checkAt))
		reject("STATE_CHECK_AT_INVALID", `${checkAt} 不是${CHECK_AT_HELP}`);
	return condition;
}

export function openBlocker(
	key,
	{
		agent,
		issue,
		ask,
		wait,
		checkAt,
		conclusion,
		session = process.env.CODEX_THREAD_ID,
		dir = stateDir(),
		now = new Date(),
	} = {},
) {
	ensureDir(join(dir, "blockers"));
	const path = blockerPath(dir, key);
	if (/^pr-\d+$/.test(key) && !builtinBlocker(key))
		throw new Error(
			`STATE_BLOCKER_KEY_INVALID: ${key} 不是规范的 PR key；写 pr-<编号>，编号为${NUMBER_HELP}`,
		);
	// Only the global and per-PR or per-target built-in blockers route without
	// an Issue; everything else reaches its owner through the Issue it waits on.
	if (!builtinBlocker(key) && (issue === undefined || issue === ""))
		throw new Error(
			`STATE_ISSUE_REQUIRED: ${key} 需要 --issue <n>：巡检按这个 Issue 找到负责会话；只有 pr-<n>、deploy-<目标>、disk、github 可以不带`,
		);
	if (issue !== undefined) blockerIssue(issue);
	// A person's task must say who does what and why no Agent can (ADR-0062);
	// anything else stays with the main session.
	const task = key.startsWith("human-") ? validAsk(ask) : null;
	if (key.startsWith("human-")) {
		if (!task)
			throw new Error(
				`STATE_ASK_INVALID: ${key} 需要 --who user|<外部方> --action "<做什么>" --reason ${Object.keys(ASK_REASONS).join("|")}；外部方只配 external，用户本人配其余三种。不属于这四种原因就由主会话自己处理`,
			);
		assertRedacted(`${task.who} ${task.action}`);
	}
	if (conclusion) assertRedacted(conclusion);
	const condition = blockerCondition(key, {
		task,
		wait,
		conclusion,
		checkAt,
		dir,
	});
	// A declared condition replaces the previous one; a person's task and an
	// event are checked again at checkAt.
	const declared = condition
		? {
				wait: condition,
				status: "waiting",
				updatedAt: utcNow(now),
				...(task ? { ask: task } : {}),
				...(conclusion ? { conclusion } : {}),
				...(TIMED_WAITS.has(condition.kind)
					? {
							checkAt: utcNow(
								checkAt === undefined
									? new Date(now.getTime() + CHECK_HOURS * 3_600_000)
									: new Date(checkAt),
							),
						}
					: {}),
			}
		: {};
	return withLock(dir, `blocker-${key}`, () => {
		const record = readJson(path, null);
		const waiter = issue ? blockerIssue(issue) : null;
		if (
			record &&
			record.status !== "resolved" &&
			(condition || !blockerExpired(record, now))
		) {
			if (waiter && !record.waiting.includes(waiter))
				record.waiting.push(waiter);
			Object.assign(record, declared);
			writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
			return { investigate: false, record };
		}
		const next = {
			key,
			kind: blockerKind(key),
			status: "investigating",
			investigator: agent || "unknown",
			// Who registered a deploy chain blocker, and for which Issue: they hear
			// about the failing chain.
			...(/^deploy-/.test(key) && builtinBlocker(key)
				? {
						...(SESSION_ID.test(String(session ?? "")) ? { session } : {}),
						...(waiter ? { registeredFor: waiter } : {}),
					}
				: {}),
			claimedAt: utcNow(now),
			conclusion:
				record?.status === "resolved" ? "" : (record?.conclusion ?? ""),
			waiting: [
				...new Set([...(record?.waiting ?? []), ...(waiter ? [waiter] : [])]),
			],
			...declared,
		};
		writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
		return { investigate: !condition, record: next };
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

export function codexHome(env = process.env) {
	return env.CODEX_HOME || join(homedir(), ".codex");
}

// The Desktop app server answers on the control socket; without it, codex
// falls back to its local daemon.
export function codexQueue({
	home = codexHome(),
	bin = process.env.CODEX_BIN || "codex",
} = {}) {
	const socket = join(home, "app-server-control", "app-server-control.sock");
	return (session, message) => {
		const args = [
			"queue",
			"--thread",
			session,
			"--resume",
			"--message",
			message,
		];
		if (existsSync(socket))
			args.push("--remote", `unix://${realpathSync(socket)}`);
		const result = spawnSync(bin, args, { encoding: "utf8", timeout: 120_000 });
		return result.status === 0
			? true
			: `codex queue 退出码 ${result.status ?? result.signal ?? result.error?.code}：${(result.stderr ?? "").split("\n").find(Boolean)?.slice(0, 200) ?? ""}`;
	};
}

// A human-* blocker is a person's task: who does what, and why no Agent can.
export function validAsk(ask) {
	const who = String(ask?.who ?? "").trim();
	const action = String(ask?.action ?? "").trim();
	const reason = String(ask?.reason ?? "").trim();
	if (!Object.hasOwn(ASK_REASONS, reason)) return null;
	if (!who || who.length > 60 || action.length < 6 || action.length > 200)
		return null;
	if ((who === "user") !== (reason !== "external")) return null;
	return { who, action, reason };
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

function noticePath(dir, session) {
	if (!SESSION_ID.test(String(session ?? "")))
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

// ownedAsks() lists the open person's tasks (for the user or an external
// party, both pushed to the user) that wait on Issues the session owns.
export function ownedAsks(session, { dir = stateDir() } = {}) {
	const owned = ownedBy(session, { dir });
	const asks = listBlockers({ dir }).filter(
		(record) =>
			record.status !== "resolved" &&
			validAsk(record.ask) &&
			(record.waiting ?? []).some((number) => owned.includes(number)),
	);
	return { owned, asks };
}

// notifyOwner() hands a message to the main session that owns an Issue:
// queued into a Codex thread right away, or kept as a notice its hooks show.
export function notifyOwner(
	issue,
	text,
	{
		from = process.env.CODEX_THREAD_ID,
		dir = stateDir(),
		now = new Date(),
		send = codexQueue(),
	} = {},
) {
	const number = issueNumber(issue);
	// The sender is the calling session: a Codex session cannot name another.
	const self = process.env.CODEX_THREAD_ID;
	if (!SESSION_ID.test(String(from ?? "")))
		throw new Error(`STATE_NOTIFY_FROM_INVALID: ${from}`);
	if (self && from !== self)
		throw new Error(`STATE_NOTIFY_FROM_MISMATCH: 本会话是 ${self}`);
	if (!String(text ?? "").trim()) throw new Error("STATE_NOTIFY_EMPTY");
	assertRedacted(text);
	const target = owner(number, { dir })?.session;
	if (!target) throw new Error(`STATE_OWNER_MISSING: #${number} 没有负责会话`);
	if (from && target === from)
		throw new Error(`STATE_NOTIFY_SELF: #${number} 由本会话负责`);
	const message = `[来自会话 ${from}，关于 #${number}] ${text}`;
	const outcome = UUID.test(target) ? send(target, message) : "不是 Codex 会话";
	if (outcome === true) return { delivered: "queue", session: target };
	addNotice(
		target,
		{
			key: `notify-${utcNow(now)}-${randomUUID().slice(0, 8)}`,
			state: "notify",
			text: message,
		},
		{ dir, now },
	);
	return { delivered: "notice", session: target, error: String(outcome) };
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
	const issues = new Set(ownedBy(session, { dir }));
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
  state.mjs owner <issue>                                   查看负责的主会话及其状态（active、idle、blocked、gone、unknown）
  state.mjs renew --session <id>                            为非 Codex 主会话（例如 Kiro）续约；Codex 会话由 hook 续约
  state.mjs card [--session <id>] [--cwd <dir>]             输出任务卡
  state.mjs blocker open <pr-<n>|deploy-<目标>|disk|github> --agent <name> [--issue <n>]
                                                            开始排查或登记在等内置卡点，等待条件由 key 决定
  state.mjs blocker open <key> --agent <name> --issue <n> --wait <pr:<n>|deployed:<目标>:<PR>|issue:<n>|blocker:<key>|event> [--conclusion <在等什么>] [--check-at <带时区的 ISO 时间>]
                                                            其余卡点必须声明一个等待条件；pr 只指本仓库的 PR，其他仓库的 PR 用 event；
                                                            event 要写 --conclusion，到复查时间（缺省 24 小时后）巡检叫回负责会话
  state.mjs blocker open human-<n> --agent <name> --issue <n> --who user|<外部方> --action "<做什么>" --reason <irreversible|identity|scope|external> [--check-at <带时区的 ISO 时间>]
                                                            登记人工事项；只有这四种原因可以等人，巡检会推送给用户，并在复查时间叫回负责会话
  state.mjs blocker update <key> <located|waiting|resolved> [--conclusion <text>]
  state.mjs blocker list
  state.mjs notify <issue> <text> [--from <本会话 ID>]        把消息交给该 Issue 的负责会话（代替会话间消息工具；默认取 CODEX_THREAD_ID）`;

function option(args, name) {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	args.splice(index, 2);
	return value;
}

const VALUE_OPTIONS = [
	"--agent",
	"--session",
	"--cwd",
	"--issue",
	"--conclusion",
	"--who",
	"--action",
	"--reason",
	"--from",
	"--wait",
	"--check-at",
];

// checkBlockerOpenOptions() reads a `blocker open` command line in its own
// order (#5344): an option given twice, or followed by nothing or by another
// option, is refused, since the first one would otherwise win silently or a
// later word would be taken as the value. Other commands keep their parsing.
function checkBlockerOpenOptions(argv) {
	const seen = new Set();
	for (let index = 0; index < argv.length; index += 1) {
		const name = argv[index];
		if (!VALUE_OPTIONS.includes(name)) continue;
		if (seen.has(name))
			throw new Error(
				name === "--wait"
					? `STATE_OPTION_REPEATED: --wait 只能写一次，每次登记只声明一个等待条件：${WAIT_HELP}`
					: `STATE_OPTION_REPEATED: ${name} 只能写一次`,
			);
		seen.add(name);
		const value = argv[index + 1];
		if (
			value === undefined ||
			VALUE_OPTIONS.includes(value) ||
			value === "--force"
		)
			throw new Error(
				name === "--check-at"
					? `STATE_OPTION_VALUE_MISSING: --check-at 缺少值，写${CHECK_AT_HELP}`
					: `STATE_OPTION_VALUE_MISSING: ${name} 缺少值`,
			);
		index += 1;
	}
}

export function main(argv = process.argv.slice(2), out = console.log) {
	const args = [...argv];
	const positional = argv.filter(
		(value, index) =>
			!VALUE_OPTIONS.includes(value) &&
			!VALUE_OPTIONS.includes(argv[index - 1]),
	);
	if (positional[0] === "blocker" && positional[1] === "open")
		checkBlockerOpenOptions(argv);
	const agent = option(args, "--agent");
	const session = option(args, "--session");
	const cwd = option(args, "--cwd");
	const issue = option(args, "--issue");
	const conclusion = option(args, "--conclusion");
	const ask = {
		who: option(args, "--who"),
		action: option(args, "--action"),
		reason: option(args, "--reason"),
	};
	const from = option(args, "--from");
	const wait = option(args, "--wait");
	const checkAt = option(args, "--check-at");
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
	else if (command === "owner") out(JSON.stringify(ownerStatus(params[0])));
	else if (command === "renew")
		out(JSON.stringify({ renewed: renewLease(session), session }));
	else if (command === "card")
		out(taskCard({ session, cwd: cwd ?? process.cwd() }) || "（无任务卡）");
	else if (command === "blocker" && params[0] === "open")
		out(
			JSON.stringify(
				openBlocker(params[1], {
					agent,
					issue,
					ask,
					wait,
					checkAt,
					conclusion,
				}),
			),
		);
	else if (command === "blocker" && params[0] === "update") {
		out(
			JSON.stringify(
				updateBlocker(params[1], { status: params[2], conclusion }),
			),
		);
	} else if (command === "blocker" && params[0] === "list")
		out(JSON.stringify(listBlockers(), null, 2));
	else if (command === "notify")
		out(
			JSON.stringify(
				notifyOwner(params[0], params.slice(1).join(" "), from ? { from } : {}),
			),
		);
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
