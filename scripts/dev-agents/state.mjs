#!/usr/bin/env node
// Local state for Codex sessions in this repository: per-Issue current state
// and log, Issue ownership by main session, and blocker records. The state
// directory is outside the repository and holds redacted text only.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { orcaWake } from "./orca-wake.mjs";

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

function writeAtomic(path, text, target = path) {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, text, { mode: 0o600 });
	renameSync(temp, target);
}

export function withLock(dir, name, action) {
	const lock = join(dir, `.${name}.lock`);
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			mkdirSync(lock);
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			const held = statSync(lock, { throwIfNoEntry: false });
			if (!held) continue;
			if (Date.now() - held.mtimeMs > 10_000)
				rmSync(lock, { recursive: true, force: true });
			else execFileSync("sleep", ["0.05"]);
			continue;
		}
		try {
			return action();
		} finally {
			rmSync(lock, { recursive: true, force: true });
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
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return fallback;
		throw error;
	}
}

export function owner(value, { dir = stateDir() } = {}) {
	return readOwners({ dir })[issueNumber(value)] ?? null;
}

function newOwnership(session, now) {
	return { session, since: utcNow(now), period: randomUUID() };
}

// Older records retain their original time-based identity until a handoff.
export function ownershipStamp(claim) {
	return claim?.period
		? `${claim.since}|${claim.period}`
		: (claim?.since ?? null);
}

export function own(
	value,
	session,
	{ dir = stateDir(), now = new Date(), force = false } = {},
) {
	const number = issueNumber(value);
	if (!session) throw new Error("STATE_SESSION_REQUIRED");
	ensureDir(dir);
	const result = withLock(dir, "owners", () => {
		const path = join(dir, "owners.json");
		const owners = readJson(path, {});
		const current = owners[number];
		if (current && current.session !== session && !force) {
			return { ok: false, owner: current };
		}
		owners[number] =
			current?.session === session ? current : newOwnership(session, now);
		writeAtomic(path, `${JSON.stringify(owners, null, 2)}\n`);
		return { ok: true, owner: owners[number], previous: current?.session };
	});
	const { previous, ...outcome } = result;
	// The old owner's unread notices about this Issue go to the new owner
	// (#5316). The ownership stands even when they cannot be moved.
	if (!outcome.ok || !previous || previous === session) return outcome;
	try {
		return {
			...outcome,
			moved: moveNotices(previous, [session], {
				dir,
				now,
				issues: [number],
			}),
		};
	} catch (error) {
		return {
			...outcome,
			moveError: error instanceof Error ? error.message : String(error),
		};
	}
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

// sessionInTurn() reads the end of a rollout, widening the window up to
// TURN_SCAN_BYTES: the session is running a turn when its last turn event is
// a start. A turn that wrote more than that without a turn event is taken as
// still running, so no wake-up is queued into it; a shorter file without any
// turn event has never run one.
const TURN_SCAN_BYTES = [1, 4, 16, 64].map((mib) => mib * 1024 * 1024);

export function sessionInTurn(
	path,
	read = readTail,
	size = (file) => statSync(file).size,
) {
	if (!path?.endsWith(".jsonl")) return false;
	const total = size(path);
	for (const bytes of TURN_SCAN_BYTES) {
		const lines = read(path, bytes).split("\n");
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index];
			if (!/"(task_started|task_complete|turn_aborted)"/.test(line)) continue;
			try {
				const record = JSON.parse(line);
				const type = record.payload?.type;
				if (record.type !== "event_msg") continue;
				if (type === "task_started") return true;
				if (type === "task_complete" || type === "turn_aborted") return false;
			} catch {
				// A line cut at the start of the window or not an event.
			}
		}
		if (total <= bytes) return false;
	}
	return true;
}

// turnStartedSince() tells whether a rollout records a turn starting after
// `since`, reading back from the end until a record from before it. When the
// rollout cannot tell, a turn counts as started.
export function turnStartedSince(
	path,
	since,
	read = readTail,
	size = (file) => statSync(file).size,
) {
	if (!path?.endsWith(".jsonl")) return true;
	const after = Date.parse(since);
	const total = size(path);
	for (const bytes of TURN_SCAN_BYTES) {
		const lines = read(path, bytes).split("\n");
		for (let index = lines.length - 1; index >= 0; index -= 1) {
			const line = lines[index];
			const time = Date.parse(
				/"timestamp":"([^"]+)"/.exec(line.slice(0, 200))?.[1] ?? "",
			);
			if (!Number.isFinite(time)) continue;
			if (time <= after) return false;
			if (!line.includes('"task_started"')) continue;
			try {
				const record = JSON.parse(line);
				if (
					record.type === "event_msg" &&
					record.payload?.type === "task_started"
				)
					return true;
			} catch {
				// A line cut at the start of the window.
			}
		}
		if (total <= bytes) return false;
	}
	return true;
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
	previous = () => undefined,
) {
	for (const id of ids) {
		const entry = sessions.get(id);
		if (!entry || entry.archived || entry.blocked !== undefined) continue;
		try {
			entry.blocked = blocked(entry.path);
		} catch {
			entry.blocked = false;
		}
		// A turn time that cannot be read is the one `previous` read before,
		// so a failed read does not change the session's status; with none,
		// the newest rollout write stands in for it (`undefined`).
		try {
			entry.turnAt = turnAt(entry.path);
		} catch {
			entry.turnAt = previous(id);
			entry.turnUnread = true;
		}
	}
	return sessions;
}

// lastTurnAt() is the time of the last turn event (start, completion or
// abort) of a rollout, reading back from the end up to TURN_SCAN_BYTES; null
// when none is found there, so no reliable turn time exists.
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

// lastTurnCwd() is the working directory of the last turn of a rollout (its
// last turn_context event), reading back from the end up to TURN_SCAN_BYTES;
// null when none is found there.
export function lastTurnCwd(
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
			if (!line.includes('"turn_context"')) continue;
			try {
				const record = JSON.parse(line);
				if (record.type !== "turn_context") continue;
				const cwd = record.payload?.cwd;
				if (typeof cwd === "string" && cwd.startsWith("/")) return cwd;
			} catch {
				// A line cut at the start of the window.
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
// { open, claim, complete }, claim being the §5.3 claimed session. An open
// Issue routes to its claimed session, and the cache follows, except while the
// cached session can work and is more able to than the claimed one (it took
// the Issue over without posting the handoff comment): the cached session then
// keeps the Issue and is asked to post the comment, so no second writer is
// started. An Issue nobody holds under §5.3 stays with a cached session that
// can work, which is asked for the first handoff comment; any other cached
// session is released, so it is not taken over. Closed Issues leave routing
// and the cache; Issues GitHub did not answer for, or answered without the
// body, author or claim comments the claim needs, keep their cached owner.
export function reconcileOwners(cache, issues, status) {
	const owners = {};
	const corrections = [];
	const mismatches = [];
	const closed = [];
	const released = [];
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
		if (read.complete === false || (claimed && claimed === cached?.session)) {
			if (cached) owners[number] = cached;
			continue;
		}
		const kept = ability(status(cached?.session));
		if (!claimed) {
			if (!cached) continue;
			if (kept > 0) {
				owners[number] = cached;
				mismatches.push({
					issue: number,
					claimed: null,
					cached: cached.session,
				});
			} else released.push({ issue: number, from: cached.session });
			continue;
		}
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
	return { owners, corrections, mismatches, closed, released };
}

// applyOwners() writes a reconciliation back to the cache and returns the
// Issues whose entry it corrected or released. A correction or release is
// skipped when the entry changed since it was read, for example because a
// session claimed the Issue in the meantime.
export function applyOwners(
	{ corrections, closed, released = [] },
	{ dir = stateDir(), now = new Date() } = {},
) {
	if (corrections.length === 0 && closed.length === 0 && released.length === 0)
		return [];
	ensureDir(dir);
	return withLock(dir, "owners", () => {
		const path = join(dir, "owners.json");
		const owners = readJson(path, {});
		const applied = [];
		for (const number of closed) delete owners[number];
		for (const { issue, from } of released)
			if (owners[issue]?.session === from) {
				delete owners[issue];
				applied.push(issue);
			}
		for (const { issue, from, to } of corrections)
			if (owners[issue]?.session === from) {
				owners[issue] = newOwnership(to, now);
				applied.push(issue);
			}
		writeAtomic(path, `${JSON.stringify(owners, null, 2)}\n`);
		return applied.sort((a, b) => a - b);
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
// and `github` is a global condition. Every other blocker declares one wait
// condition (ADR-0062). Low disk space is no blocker (#5485): `disk` can no
// longer be registered, and the patrol resolves one registered before.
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
// The conditions that accept an explicit owner review time.
export const TIMED_WAITS = new Set(["person", "event"]);
// Events use this fallback when no review time is given.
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

// Keep fractional schedules and the established whole-second representation.
const checkTime = (value) =>
	new Date(value).toISOString().replace(/\.000Z$/, "Z");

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
				`${key} 需要 ${WAIT_HELP}；编号写${NUMBER_HELP}；只有 pr-<n>、deploy-<目标>、github 不带 --wait`,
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
		failureAttempt,
		failureWindow,
		expectRegistration,
		session = process.env.CODEX_THREAD_ID,
		dir = stateDir(),
		now = new Date(),
	} = {},
) {
	checkFailureAttempt(key, failureAttempt);
	const window =
		failureAttempt === undefined ? undefined : readFailureWindow(failureWindow);
	if (
		(failureAttempt !== undefined && !window) ||
		(failureAttempt === undefined &&
			(failureWindow !== undefined || expectRegistration !== undefined))
	)
		throw new Error(
			"STATE_FAILURE_WINDOW_INVALID: 生产失败登记需要实际 attempt 的开始和结束时间",
		);
	// Low disk space is cleaned by the patrol, never waited on (#5485).
	if (key === "disk")
		throw new Error(
			"STATE_BLOCKER_DISK: 磁盘不作为卡点，由巡检清理：可用空间低于 50 GiB 时巡检执行 `cleanup.mjs --apply`，剩下要人确认的项由巡检交给用户；照常工作，不为磁盘登记卡点或人工事项",
		);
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
			`STATE_ISSUE_REQUIRED: ${key} 需要 --issue <n>：巡检按这个 Issue 找到负责会话；只有 pr-<n>、deploy-<目标>、github 可以不带`,
		);
	if (issue !== undefined) blockerIssue(issue);
	// A person's task must be written for the user (ADR-0064); anything else
	// stays with the main session.
	let task = null;
	if (key.startsWith("human-")) {
		const problems = askProblems(ask);
		if (problems.length > 0)
			throw new Error(
				`STATE_ASK_INVALID: ${key} 不完整，人工事项按 ADR-0064 写给用户本人：\n- ${problems.join("\n- ")}\n不属于四种可以等人的原因就由主会话自己处理`,
			);
		const valid = validAsk(ask);
		assertRedacted(
			[
				valid.who,
				valid.action,
				valid.recommend,
				valid.ifNot,
				valid.workaround,
			].join(" "),
		);
		task = valid;
	}
	if (conclusion) assertRedacted(conclusion);
	const condition = blockerCondition(key, {
		task,
		wait,
		conclusion,
		checkAt,
		dir,
	});
	// A declared condition replaces the previous one.
	const declared = condition
		? {
				wait: condition,
				...(!TIMED_WAITS.has(condition.kind) && { registration: randomUUID() }),
				status: "waiting",
				updatedAt: utcNow(now),
				...(conclusion ? { conclusion } : {}),
				...(condition.kind === "event" && {
					checkAt:
						checkAt === undefined
							? utcNow(new Date(now.getTime() + CHECK_HOURS * 3_600_000))
							: checkTime(checkAt),
				}),
			}
		: {};
	return withLock(dir, `blocker-${key}`, () => {
		const record = readJson(path, null);
		const schedule = eventCheckSchedule(record);
		const unchangedEvent =
			condition?.kind === "event" &&
			schedule &&
			record.conclusion === conclusion &&
			(checkAt === undefined ||
				Date.parse(schedule.checkAt) === Date.parse(checkAt));
		// The version distinguishes registrations whose older check receipts
		// were keyed only by blocker, so their existing dedup stays readable.
		if (condition?.kind === "event" && !unchangedEvent)
			declared.eventRegistration = `v2:${randomUUID()}`;
		let unchangedPerson = false;
		if (task) {
			const previous =
				record?.wait?.kind === "person" && record.status !== "resolved"
					? validAsk(record.ask)
					: null;
			const sameAsk =
				previous &&
				Object.entries(task).every(
					([field, value]) => field === "deadline" || previous[field] === value,
				);
			const deadline =
				sameAsk && task.deadline === undefined
					? (previous.deadline ?? null)
					: askDeadline(task, now);
			const reviewAt = checkAt === undefined ? null : checkTime(checkAt);
			const reviewChanged =
				!sameAsk ||
				(reviewAt !== null &&
					Date.parse(reviewAt) !== Date.parse(record.checkAt));
			const deadlineChanged =
				!sameAsk || deadline !== (previous.deadline ?? null);
			const conclusionChanged = conclusion && record?.conclusion !== conclusion;
			if (!sameAsk && record?.legacyPersonTiming)
				declared.legacyPersonTiming = null;
			if (sameAsk && (reviewChanged || deadlineChanged || conclusionChanged)) {
				const timing = legacyPersonTiming(record, previous);
				if (timing) declared.legacyPersonTiming = timing;
			}
			declared.ask = { ...task, deadline };
			if (reviewChanged) {
				declared.checkAt = reviewAt;
				declared.checkAtExplicit = reviewAt !== null;
				declared.reviewRegistration = randomUUID();
			}
			if (deadlineChanged) declared.deadlineRegistration = randomUUID();
			unchangedPerson =
				!reviewChanged && !deadlineChanged && !conclusionChanged;
		}
		const waiter = issue ? blockerIssue(issue) : null;
		const recordedFailure = blockerFailureAttempt(record);
		const sameFailure =
			failureAttempt !== undefined && failureAttempt === recordedFailure;
		if (window && !(sameFailure && record.failureWindow === failureWindow)) {
			requireRegistration(record, expectRegistration);
			const recordedWindow = readFailureWindow(record?.failureWindow);
			if (
				recordedFailure &&
				(sameFailure
					? recordedWindow
					: !(window.started > recordedWindow?.ended))
			)
				throw new Error(
					"STATE_FAILURE_ORDER_UNPROVEN: 生产失败 attempt 的执行时序无法确认",
				);
			if (sameFailure) {
				Object.assign(record, {
					failureAttempt,
					failureWindow,
					registration: randomUUID(),
				});
			}
		}
		if (
			record &&
			((recordedFailure && (failureAttempt === undefined || sameFailure)) ||
				(record.status !== "resolved" &&
					failureAttempt === undefined &&
					(condition || !blockerExpired(record, now))))
		) {
			if (waiter && !record.waiting.includes(waiter))
				record.waiting.push(waiter);
			if (!unchangedEvent && !unchangedPerson) Object.assign(record, declared);
			writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
			if (
				unchangedEvent &&
				checkAt === undefined &&
				waiter &&
				SESSION_ID.test(session ?? "")
			)
				reviewUnchangedEvent(record, waiter, session, { dir, now });
			return { investigate: false, record: withProductionRegistration(record) };
		}
		const next = {
			key,
			kind: blockerKind(key),
			status: "investigating",
			investigator: agent || "unknown",
			...(!condition &&
			(key === "github" || (/^pr-[1-9]\d*$/.test(key) && builtinBlocker(key)))
				? { registration: randomUUID() }
				: {}),
			...(failureAttempt && {
				failureAttempt,
				failureWindow,
				registration: randomUUID(),
			}),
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
				record?.status === "resolved" || (failureAttempt && !sameFailure)
					? ""
					: (record?.conclusion ?? ""),
			waiting: [
				...new Set([...(record?.waiting ?? []), ...(waiter ? [waiter] : [])]),
			],
			...declared,
		};
		writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
		return {
			investigate: !condition,
			record: withProductionRegistration(next),
		};
	});
}

function checkFailureAttempt(key, failureAttempt) {
	if (
		failureAttempt !== undefined &&
		(key !== "deploy-production" ||
			!/^[1-9]\d*\/[1-9]\d*$/u.test(failureAttempt))
	)
		throw new Error(
			"STATE_FAILURE_ATTEMPT_INVALID: 生产卡点的失败标识写为 --failure-attempt <run>/<attempt>",
		);
}

function blockerFailureAttempt(record) {
	if (record?.key !== "deploy-production") return undefined;
	return (
		record?.failureAttempt ??
		/^已修正生产 (?:Plan|Apply) ([1-9]\d*\/[1-9]\d*) /u.exec(
			record?.conclusion ?? "",
		)?.[1]
	);
}

function readFailureWindow(value) {
	const [start, end, extra] = String(value ?? "").split("/");
	const started = githubTime(start);
	const ended = githubTime(end);
	if (extra === undefined && started <= ended) return { started, ended };
}

function githubTime(value) {
	return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value ?? "")
		? Date.parse(value)
		: Number.NaN;
}

function withProductionRegistration(record) {
	if (record?.key !== "deploy-production" || record.registration) return record;
	return {
		...record,
		registration: createHash("sha256")
			.update(JSON.stringify(record))
			.digest("hex"),
	};
}

function requireRegistration(record, expected) {
	if (withProductionRegistration(record)?.registration !== expected)
		throw new Error(
			"STATE_BLOCKER_REGISTRATION_CHANGED: 生产卡点登记已变更，请重新读回",
		);
}

export function productionBlockerCanResolve(record, successStartedAt) {
	return (
		!blockerFailureAttempt(record) ||
		githubTime(successStartedAt) >
			readFailureWindow(record.failureWindow)?.ended
	);
}

// updateBlocker() sets a blocker's status. With `expect`, the registration
// the patrol read (its updatedAt and wait condition), it leaves a blocker
// declared again since then alone and returns null: the patrol's result was
// about the registration it read. Declared ordinary waits carry a unique
// registration so re-registering within the same second can still be detected.
export function updateBlocker(
	key,
	{
		status,
		conclusion,
		resolutionEvent,
		resolutionNotice,
		resolvedBySession,
		expect,
		failureAttempt,
		expectRegistration,
		successStartedAt,
		dir = stateDir(),
		now = new Date(),
	} = {},
) {
	checkFailureAttempt(key, failureAttempt);
	if (!["located", "waiting", "resolved"].includes(status))
		throw new Error(`STATE_BLOCKER_STATUS_INVALID: ${status}`);
	if (conclusion) assertRedacted(conclusion);
	const path = blockerPath(dir, key);
	return withLock(dir, `blocker-${key}`, () => {
		const record = readJson(path, null);
		if (!record) throw new Error(`STATE_BLOCKER_MISSING: ${key}`);
		const recordedFailure = blockerFailureAttempt(record);
		const registration = withProductionRegistration(record).registration;
		if (
			expect &&
			Object.hasOwn(expect, "registration") &&
			expect.registration !== registration
		)
			return null;
		if (recordedFailure && !expect)
			requireRegistration(record, expectRegistration);
		if (failureAttempt !== undefined && failureAttempt !== recordedFailure)
			throw new Error(
				"STATE_FAILURE_ATTEMPT_CHANGED: 生产卡点已登记其他失败 attempt，请重新核对完整队列",
			);
		if (
			recordedFailure &&
			(expect
				? !Object.hasOwn(expect, "registration")
				: failureAttempt === undefined)
		)
			throw new Error(
				"STATE_BLOCKER_REGISTRATION_CHANGED: 更新生产卡点需要登记和失败 attempt",
			);
		if (
			status === "resolved" &&
			!productionBlockerCanResolve(record, successStartedAt)
		)
			throw new Error(
				"STATE_FAILURE_ORDER_UNPROVEN: 需要确认失败之后另起的成功生产写入",
			);
		if (
			expect &&
			((Object.hasOwn(expect, "status") && record.status !== expect.status) ||
				(Object.hasOwn(expect, "waiting") &&
					JSON.stringify(record.waiting) !== JSON.stringify(expect.waiting)) ||
				(Object.hasOwn(expect, "failureAttempt") &&
					record.failureAttempt !== expect.failureAttempt) ||
				(record.updatedAt ?? null) !== (expect.updatedAt ?? null) ||
				JSON.stringify(record.wait ?? null) !==
					JSON.stringify(expect.wait ?? null))
		)
			return null;
		delete record.resolutionEvent;
		delete record.resolutionNotice;
		delete record.eventResolution;
		if (
			status === "resolved" &&
			record.wait?.kind === "event" &&
			!resolutionEvent
		)
			record.eventResolution = {
				// Stamp new resolutions so older ones keep their original receipt IDs.
				registration: record.eventRegistration,
				...(typeof resolvedBySession === "string" &&
					UUID.test(resolvedBySession) && { session: resolvedBySession }),
			};
		Object.assign(
			record,
			{ status, updatedAt: utcNow(now) },
			resolutionEvent
				? { resolutionEvent, ...(resolutionNotice && { resolutionNotice }) }
				: {},
			conclusion ? { conclusion } : {},
			failureAttempt ? { failureAttempt } : {},
			key === "deploy-production" ? { registration: randomUUID() } : {},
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
		.map((name) =>
			withProductionRegistration(
				JSON.parse(readFileSync(join(folder, name), "utf8")),
			),
		);
}

export function codexHome(env = process.env) {
	return env.CODEX_HOME || join(homedir(), ".codex");
}

// Without a server to resume the thread, `codex queue` still queues the
// message and exits 0, saying so on stderr.
const UNRESUMED_WARNING = /message was queued, but could not resume thread/i;
const HEAD_CHUNK = 64 * 1024;
const HEAD_MAX_BYTES = 4 * 1024 * 1024;

// The first line names the client and, for subagents, their parent.
export function rootThreadMeta(path) {
	if (!path?.endsWith(".jsonl")) return null;
	let fd;
	try {
		fd = openSync(path, "r");
		let head = Buffer.alloc(0);
		while (head.length < HEAD_MAX_BYTES && !head.includes(10)) {
			const chunk = Buffer.alloc(HEAD_CHUNK);
			const read = readSync(fd, chunk, 0, HEAD_CHUNK, head.length);
			if (read === 0) break;
			head = Buffer.concat([head, chunk.subarray(0, read)]);
		}
		const end = head.indexOf(10);
		const meta = JSON.parse(
			head.subarray(0, end < 0 ? head.length : end).toString("utf8"),
		);
		const source = meta.payload?.source;
		return meta.type === "session_meta" &&
			!(source && typeof source === "object" && "subagent" in source)
			? meta.payload
			: null;
	} catch {
		// An unreadable rollout or one cut before its first line ends.
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function desktopThread(path) {
	return rootThreadMeta(path)?.originator === "Codex Desktop";
}

// codexOpen() asks Codex Desktop to open a thread through its deep link, so
// Desktop subscribes to the thread and takes the wake-up queued for it.
// CODEX_OPEN_BIN replaces macOS `open`.
export function codexOpen({
	bin = process.env.CODEX_OPEN_BIN || "open",
	timeout = 30_000,
} = {}) {
	return (session) => {
		const link = `codex://threads/${session}`;
		const result = spawnSync(bin, [link], { encoding: "utf8", timeout });
		return result.status === 0
			? true
			: `深链接 ${link} 未能打开（${bin} 退出码 ${result.status ?? result.signal ?? result.error?.code}：${
					String(result.stderr ?? "")
						.split("\n")
						.find(Boolean)
						?.slice(0, 200) ?? ""
				}）`;
	};
}

// codexQueue() sends one message: true once queued and the thread resumed,
// { unresumed: <warning> } when queued without resuming the thread, else why
// it failed. A root thread of Codex Desktop that was not resumed is opened
// once through its deep link: { opened: true } when that worked, else
// { unresumed } with the warning and why the link failed. The Desktop app
// server answers on the control socket; without it, codex falls back to its
// local daemon.
export function codexQueue({
	home = codexHome(),
	bin = process.env.CODEX_BIN || "codex",
	timeout = 120_000,
	open = codexOpen(),
	desktop = (session) => desktopThread(codexSessions(home).get(session)?.path),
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
		const result = spawnSync(bin, args, { encoding: "utf8", timeout });
		const lines = String(result.stderr ?? "").split("\n");
		if (result.status !== 0)
			return `codex queue 退出码 ${result.status ?? result.signal ?? result.error?.code}：${lines.find(Boolean)?.slice(0, 200) ?? ""}`;
		const warning = lines
			.find((text) => UNRESUMED_WARNING.test(text))
			?.trim()
			.slice(0, 200);
		if (!warning) return true;
		let root = false;
		try {
			root = desktop(session);
		} catch {
			// Without its rollout the thread's client is unknown: no deep link.
		}
		if (!root) return { unresumed: warning };
		const opened = open(session);
		return opened === true
			? { opened: true }
			: { unresumed: `${warning}；${opened}` };
	};
}

// codexQueued() reads the Codex Desktop queue read-only and tells whether a
// notice wake-up still waits in a thread: true or false, or null when the
// queue cannot be read (no database, a Node without node:sqlite, a changed
// schema). The CLI can only add to the queue, so this is the one place that
// sees what is still in it; nothing here writes it.
export function codexQueued({ home = codexHome() } = {}) {
	const path = join(home, "queue_1.sqlite");
	return (session) => {
		const sqlite = process.getBuiltinModule?.("node:sqlite");
		if (!sqlite || !existsSync(path)) return null;
		let db;
		try {
			db = new sqlite.DatabaseSync(path, { readOnly: true, timeout: 1_000 });
			return db
				.prepare("SELECT payload_json FROM queued_items WHERE thread_id = ?")
				.all(session)
				.some((row) =>
					String(
						JSON.parse(row.payload_json)?.UserInput?.content?.[0]?.text ?? "",
					).startsWith(NOTICE_WAKE_PREFIX),
				);
		} catch {
			return null;
		} finally {
			db?.close();
		}
	};
}

// A human-* blocker is a person's task: who does what, and why no Agent can.
// A person's task is written for the user (ADR-0064): one request in business
// language of at most ASK_ACTION_MAX characters that is not mostly numbers,
// hashes or run IDs, the recommended answer, what happens if it is not done,
// the workarounds considered and why no Agent can take them, whether the
// recommended step can be undone, and the answer deadline (none when it cannot
// be undone, or for an identity action or an irreversible operation).
export const ASK_ACTION_MAX = 80;
const ASK_TEXT_MAX = 200;
export const ASK_DEADLINE_HOURS = 24;
const NO_DEADLINE = new Set(["irreversible", "identity"]);

// How much of a request is numbers, hashes or run IDs: the characters of its
// words (letters, digits and `#_./:-` runs) that hold a digit, except a
// version (v0.1.18), an amount with its unit (1680GiB, 30%) and a name with a
// number of one or two digits (PostgreSQL16, Node24, AC6), which read as
// business language.
const ID_EXCEPTIONS = [
	/^v?\d+(\.\d+)+$/i,
	/^\d+(\.\d+)?(%|[KMGT]i?B|ms|s|min|h)$/i,
	/^[A-Za-z]+[-.]?\d{1,2}$/,
];
function idShare(text) {
	const visible = text.replace(/\s+/g, "");
	if (!visible) return 0;
	let ids = 0;
	for (const [word] of text.matchAll(/[A-Za-z0-9#_./:-]+/g))
		if (/\d/.test(word) && !ID_EXCEPTIONS.some((pattern) => pattern.test(word)))
			ids += word.length;
	return ids / visible.length;
}

// askProblems() lists what a person's task lacks, in the user's words; an
// empty list means it is complete. It reads both a command line's values and
// a stored record (reversible as a boolean, deadline as a time or null).
export function askProblems(ask) {
	const text = (name) => String(ask?.[name] ?? "").trim();
	const problems = [];
	const reason = text("reason");
	const who = text("who");
	const action = text("action");
	if (!Object.hasOwn(ASK_REASONS, reason))
		problems.push(`--reason 只能是 ${Object.keys(ASK_REASONS).join("|")}`);
	if (!who || who.length > 60)
		problems.push("--who 写 user 或外部方名称（60 字以内）");
	else if (
		Object.hasOwn(ASK_REASONS, reason) &&
		(who === "user") === (reason === "external")
	)
		problems.push("外部方只配 --reason external，用户本人配其余三种");
	if (action.length < 6)
		problems.push("--action 缺少或太短：写一句给用户的请求");
	else if ([...action].length > ASK_ACTION_MAX)
		problems.push(
			`--action 有 ${[...action].length} 字，超过 ${ASK_ACTION_MAX} 字：改写成一句业务语言，细节写进 Issue 评论`,
		);
	else if (idShare(action) >= 0.4)
		problems.push(
			"--action 主要由编号、哈希或运行 ID 组成：改写成业务语言，编号写进 Issue 评论",
		);
	for (const [name, flag, label] of [
		["recommend", "--recommend", "推荐答案"],
		["ifNot", "--if-not", "不做会怎样"],
		[
			"workaround",
			"--workaround",
			"考虑过的绕过方式，以及为什么 Agent 不能自己绕过",
		],
	]) {
		const value = text(name);
		if (!value) problems.push(`缺少${label}（${flag}）`);
		else if ([...value].length > ASK_TEXT_MAX)
			problems.push(`${flag} 超过 ${ASK_TEXT_MAX} 字`);
	}
	const reversible = ask?.reversible;
	if (![true, false, "yes", "no"].includes(reversible))
		problems.push("写明推荐的做法是否可回退（--reversible yes|no）");
	const deadline = ask?.deadline;
	if (deadline !== undefined && deadline !== null && deadline !== "none") {
		if (!validCheckAt(deadline))
			problems.push(
				`--deadline ${deadline} 不是带时区的 ISO 时间，也不是 none`,
			);
		else if (
			reversible === false ||
			reversible === "no" ||
			NO_DEADLINE.has(reason)
		)
			problems.push(
				"不可回退的做法、身份动作和不可逆操作没有答复期限：写 --deadline none 或不写",
			);
	}
	return problems;
}

// validAsk() is a complete person's task, normalized: reversible as a
// boolean and deadline as given (`none` is null); null when incomplete.
export function validAsk(ask) {
	if (askProblems(ask).length > 0) return null;
	const text = (name) => String(ask[name]).trim();
	return {
		who: text("who"),
		action: text("action"),
		reason: text("reason"),
		recommend: text("recommend"),
		ifNot: text("ifNot"),
		workaround: text("workaround"),
		reversible: ask.reversible === true || ask.reversible === "yes",
		...(ask.deadline === undefined
			? {}
			: {
					deadline:
						ask.deadline === null || ask.deadline === "none"
							? null
							: checkTime(ask.deadline),
				}),
	};
}

// The answer deadline a person's task gets when none was given: a day for a
// step that can be undone, none for the others (ADR-0064).
function askDeadline(task, now) {
	if (task.deadline !== undefined) return task.deadline;
	return task.reversible && !NO_DEADLINE.has(task.reason)
		? utcNow(new Date(now.getTime() + ASK_DEADLINE_HOURS * 3_600_000))
		: null;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export function personReviewAt(record) {
	// Older records used the same field for explicit and default times.
	// Honor a stored time once because its origin cannot be recovered.
	return validCheckAt(record?.checkAt) ? record.checkAt : null;
}

function personCheckTimes(record, ask) {
	return {
		reviewAt: personReviewAt(record),
		deadlineAt:
			ask.who === "user" && ask.reversible ? (ask.deadline ?? null) : null,
	};
}

function duePersonCheck({ reviewAt, deadlineAt }, now) {
	if (now.getTime() >= Date.parse(deadlineAt))
		return { kind: "deadline", at: deadlineAt };
	if (now.getTime() >= Date.parse(reviewAt))
		return { kind: "review", at: reviewAt };
	return null;
}

export function personCheckSchedule(record, now) {
	if (record?.wait?.kind !== "person" || record.status === "resolved")
		return null;
	const ask = validAsk(record.ask);
	if (!ask) return null;
	const check = duePersonCheck(personCheckTimes(record, ask), now);
	if (!check) return null;
	const registration =
		check.kind === "deadline"
			? record.deadlineRegistration
			: record.reviewRegistration;
	return { ...check, registration: registration ?? null };
}

function legacyPersonTiming(record, ask) {
	if (record.legacyPersonTiming) return record.legacyPersonTiming;
	if (record.reviewRegistration || record.deadlineRegistration) return null;
	return {
		...personCheckTimes(record, ask),
		since: record.updatedAt ?? record.claimedAt,
	};
}

// Recover a legacy notice or receipt's trigger from its original structured
// timing. Changing one schedule leaves the other schedule's evidence intact.
export function legacyPersonCheck(record, now) {
	if (record?.wait?.kind !== "person" || record.status === "resolved")
		return null;
	const ask = validAsk(record.ask);
	if (!ask) return null;
	const timing = legacyPersonTiming(record, ask);
	if (!timing || !(now.getTime() >= Date.parse(timing.since))) return null;
	const check = duePersonCheck(timing, now);
	return check ? { ...check, registration: null } : null;
}

export function personCheckText(key, ask, check, session, owned) {
	const issues = owned.map((issue) => `#${issue}`).join("、");
	if (check.kind === "review")
		return `巡检：卡点 ${key} 到了复查时间（人工事项：${ask.action}）。本会话负责的 ${issues} 在等它。核对实际答复或交付，仍在等就保留登记，依答复或有效的答复期限继续。`;
	const recommendation = ask.recommend.replace(/。$/, "");
	const answer = `按推荐默认执行：${ask.recommend}`.replaceAll("'", "'\\''");
	return `巡检：人工事项 ${key}（${ask.action}）已到答复期限，按推荐执行：${recommendation}（答复期限 ${ask.deadline}）。本会话负责的 ${issues} 在等它；巡检同时告诉用户已按推荐执行、回复可否决。执行后用 \`node scripts/dev-agents/state.mjs answer ${key} '${answer}' --from ${session}\` 记下，并当轮写进 ${issues} 正文的「已定 / 不做」一节，标明用户可以否决。`;
}

export function eventCheckSchedule(record) {
	if (record?.wait?.kind !== "event" || record.status === "resolved")
		return null;
	const checkAt =
		record.checkAt ??
		new Date(
			Date.parse(record.updatedAt ?? record.claimedAt ?? "") +
				CHECK_HOURS * 3_600_000,
		).toJSON();
	if (!Number.isFinite(Date.parse(checkAt))) return null;
	// Older registrations have no UUID. The first new registration gets one,
	// even when it is written in the same second with the same check time.
	const registration =
		record.eventRegistration ??
		[record.claimedAt, record.updatedAt, checkAt].join("|");
	return { checkAt, registration };
}

function noticePath(dir, session) {
	if (!SESSION_ID.test(String(session ?? "")))
		throw new Error(`STATE_SESSION_INVALID: ${session}`);
	return join(dir, "notices", `${session}.json`);
}

const eventChecksPath = (dir, session) =>
	join(dir, "event-checks", `${session}.json`);

const takeMarker = (path) => `${path}.take`;
const takeStage = (path) => `${path}.taking`;
const transferredPath = (dir, session) =>
	join(dir, "notice-transfers", `${session}.json`);

function takeCompanion(dir, session, kind) {
	return kind === "transfer"
		? transferredPath(dir, session)
		: eventChecksPath(dir, session);
}

// The inbox rename commits both the inbox and its staged receipt record.
function readNoticeReceipts(dir, session, kind, fallback) {
	const path = noticePath(dir, session);
	const receipts = takeCompanion(dir, session, kind);
	const journal = readJson(takeMarker(path), null);
	if (
		journal &&
		(journal.kind ?? "event") === kind &&
		!existsSync(takeStage(path))
	) {
		const staged = readJson(takeStage(receipts), null);
		const latest = readJson(takeMarker(path), null);
		if (
			staged &&
			latest &&
			latest.id === journal.id &&
			!existsSync(takeStage(path))
		)
			return staged;
	}
	return readJson(receipts, fallback);
}

const readEventRows = (dir, session) =>
	readNoticeReceipts(dir, session, "event", []);

// Run under the session's notice lock before a new receipt operation.
function finishNoticeTake(dir, session) {
	const path = noticePath(dir, session);
	const marker = takeMarker(path);
	const journal = readJson(marker, null);
	if (!journal) return;
	const receipts = takeCompanion(dir, session, journal.kind);
	if (existsSync(takeStage(path))) {
		// Discard a prepare whose inbox rename did not commit.
		rmSync(marker, { force: true });
		rmSync(takeStage(path), { force: true });
		rmSync(takeStage(receipts), { force: true });
		return;
	}
	if (existsSync(takeStage(receipts)))
		renameSync(takeStage(receipts), receipts);
	rmSync(marker, { force: true });
}

function commitPreparedInbox(dir, session, contents, kind) {
	const path = noticePath(dir, session);
	writeAtomic(path, contents, takeStage(path));
	writeAtomic(
		takeMarker(path),
		`${JSON.stringify({ kind, id: randomUUID() })}\n`,
	);
	renameSync(takeStage(path), path);
	try {
		finishNoticeTake(dir, session);
	} catch {
		// The inbox rename committed. Readers can use the staged receipts,
		// and the next locked read retries finalization.
	}
}

function readInbox(dir, session, { locked = false } = {}) {
	if (locked) finishNoticeTake(dir, session);
	return {
		eventChecks: readEventRows(dir, session),
		notices: readJson(noticePath(dir, session), []),
	};
}

function writeEventChecks(dir, session, checks, now, { staged = false } = {}) {
	const path = eventChecksPath(dir, session);
	// Keep evidence through the next daily check, so a later round can report
	// an expired notice or the disposition of its registration.
	const recent = checks.filter(
		(check) =>
			Date.parse(check.expiresAt) + NOTIFY_TTL_HOURS * 3_600_000 >
			now.getTime(),
	);
	if (recent.length > 0 || staged) {
		ensureDir(join(dir, "event-checks"));
		writeAtomic(
			path,
			`${JSON.stringify(recent, null, 2)}\n`,
			staged ? takeStage(path) : path,
		);
	} else rmSync(path, { force: true });
}

const current = (now) => (item) =>
	!item.expiresAt || Date.parse(item.expiresAt) > now.getTime();

function currentEventWait(check, issue, session, blocker, owners) {
	return (
		eventCheckSchedule(blocker)?.registration === check.registration &&
		blocker.waiting?.includes(issue) &&
		owners[issue]?.session === session
	);
}

function eventNoticeCurrent(check, issue, session, blocker, owners) {
	return (
		currentEventWait(check, issue, session, blocker, owners) &&
		Object.hasOwn(check.owners, issue) &&
		ownershipStamp(owners[issue]) === check.owners[issue]
	);
}

// Called under the blocker lock. A repeat registration can confirm only a
// receipt for this Issue, this owner and the current wait.
function reviewUnchangedEvent(blocker, issue, session, { dir, now }) {
	withLock(dir, `notices-${session}`, () => {
		const owners = readOwners({ dir });
		finishNoticeTake(dir, session);
		const checks = readEventRows(dir, session);
		let changed = false;
		for (const check of checks) {
			if (
				check.key !== blocker.key ||
				!current(now)(check) ||
				!check.received?.[issue] ||
				check.reviewed?.[issue] ||
				!eventNoticeCurrent(check, issue, session, blocker, owners)
			)
				continue;
			check.reviewed ??= {};
			check.reviewed[issue] = now.toISOString();
			changed = true;
		}
		if (changed) writeEventChecks(dir, session, checks, now);
	});
}

function eventNoticeWithIssues(notice, issues) {
	const clause = (numbers) =>
		`本会话负责的 ${numbers.map((issue) => `#${issue}`).join("、")} 在等它`;
	const previous = clause(notice.issues);
	const offset = notice.text.lastIndexOf(previous);
	return {
		...notice,
		issues,
		...(notice.eventTransfer &&
			issues.length !== notice.issues.length && {
				transferPlacements: noticeSharePlacements(notice, issues),
			}),
		text:
			offset < 0
				? notice.text
				: notice.text.slice(0, offset) +
					clause(issues) +
					notice.text.slice(offset + previous.length),
	};
}

export const patrolHumanOccurrencesPath = (dir) =>
	join(dir, "patrol", "human-occurrences.json");

export function readPatrolHumanOccurrences(dir) {
	return readJson(patrolHumanOccurrencesPath(dir), {}) ?? {};
}

// Person notices are valid only for the current trigger and current owners.
function currentPersonNotice(notice, session, dir, now) {
	const key = notice.key.slice("check-".length);
	const blocker = readJson(blockerPath(dir, key), null);
	const check = personCheckSchedule(blocker, now);
	if (!check) return null;
	const recorded =
		notice.personCheck ?? legacyPersonCheck(blocker, new Date(notice.at));
	if (
		check.kind !== recorded?.kind ||
		check.at !== recorded.at ||
		check.registration !== recorded.registration
	)
		return null;
	const owners = readOwners({ dir });
	const issues = notice.issues.filter(
		(issue) =>
			blocker.waiting?.includes(issue) && owners[issue]?.session === session,
	);
	if (!issues.length) return null;
	return {
		...notice,
		personCheck: check,
		issues,
		text: personCheckText(key, validAsk(blocker.ask), check, session, issues),
	};
}

const isPersonNotice = (notice) =>
	notice.state === "check" &&
	notice.key.startsWith("check-human-") &&
	Array.isArray(notice.issues);

// The inbox keeps transferred checks tied to their original schedule.
// Only checks written directly to this session can record its receipt.
function activeInboxEntries(inbox, session, dir, now) {
	let occurrences;
	let resolutionOwners;
	let proofs;
	const active = (notice) => {
		if (notice.patrolOccurrence) {
			try {
				occurrences ??= readPatrolHumanOccurrences(dir);
			} catch {
				// Continue to deliver other inbox entries if patrol state cannot be read.
				occurrences = {};
			}
			const { key, id } = notice.patrolOccurrence;
			if (!id || occurrences[key]?.id !== id) return null;
		}
		if (scopedDeliveryNotice(notice)) {
			let issues = liveDeliveryIssues(notice, now);
			resolutionOwners ??= readOwners({ dir });
			issues = issues.filter(
				(issue) => resolutionOwners[issue]?.session === session,
			);
			return issues.length ? deliveryNoticeWithIssues(notice, issues) : null;
		}
		const ordinaryIssue = ordinaryNoticeIssue(notice);
		if (ordinaryIssue) {
			proofs ??= noticeVersionProofs(dir, now);
			if (
				proofs.has(ordinarySupersessionId(notice)) ||
				proofs.has(forwardedShareId(session, notice, ordinaryIssue))
			)
				return null;
			resolutionOwners ??= readOwners({ dir });
			if (pendingScopedHandoff(notice, session, resolutionOwners, now).length)
				return null;
		}
		if (isPersonNotice(notice)) {
			const live = currentPersonNotice(notice, session, dir, now);
			return live;
		}
		if (!notice.eventCheckId && !notice.eventTransfer) return notice;
		const check =
			notice.eventTransfer ??
			inbox.eventChecks.find((row) => row.id === notice.eventCheckId);
		if (!check) return null;
		const blocker = readJson(blockerPath(dir, check.key), null);
		const owners = readOwners({ dir });
		proofs ??= noticeVersionProofs(dir, now);
		const issues = notice.issues.filter((issue) => {
			if (proofs.has(forwardedShareId(session, notice, issue))) return false;
			if (!currentEventWait(check, issue, session, blocker, owners))
				return false;
			if (notice.eventTransfer) return true;
			if (!Object.hasOwn(check.owners, issue) || check.reviewed?.[issue])
				return false;
			if (notice.state === "event-reminder")
				return ownershipStamp(owners[issue]) === check.owners[issue];
			// An unread original can still reach its session after a failed
			// handoff and return. A successful forward already hid that share.
			return !check.received?.[issue];
		});
		return issues.length > 0 ? eventNoticeWithIssues(notice, issues) : null;
	};
	return inbox.notices.filter(current(now)).flatMap((raw) => {
		const notice = active(raw);
		return notice ? [{ raw, notice }] : [];
	});
}

function activeInboxNotices(inbox, session, dir, now) {
	return activeInboxEntries(inbox, session, dir, now).map(
		({ notice }) => notice,
	);
}

export function eventCheckSessions({ dir = stateDir() } = {}) {
	return sessionFiles(join(dir, "event-checks"));
}

export function readEventChecks(
	session,
	{ dir = stateDir(), now = new Date() } = {},
) {
	const inbox = readInbox(dir, session);
	const pending = new Set(
		activeInboxNotices(inbox, session, dir, now)
			.filter((notice) => notice.state === "check")
			.flatMap((notice) =>
				notice.issues.map((issue) => `${notice.eventCheckId}|${issue}`),
			),
	);
	return inbox.eventChecks
		.filter(
			(check) =>
				Date.parse(check.expiresAt) + NOTIFY_TTL_HOURS * 3_600_000 >
				now.getTime(),
		)
		.map((check) => ({
			...check,
			pending: check.issues.filter((issue) =>
				pending.has(`${check.id}|${issue}`),
			),
		}));
}

function appendNotice(inbox, notice, now) {
	inbox.notices = inbox.notices.filter(
		(item) => item.key !== notice.key && current(now)(item),
	);
	inbox.notices.push(notice);
}

// Different Issues can become due in different rounds for the same wait.
// Keep the unread portion of earlier reviews with its own receipt and expiry.
function appendCheckNotice(inbox, notice, now) {
	inbox.notices = inbox.notices.filter(current(now)).flatMap((item) => {
		if (item.key !== notice.key) return [item];
		const remaining = (item.issues ?? []).filter(
			(issue) => !notice.issues.includes(issue),
		);
		return remaining.length ? [eventNoticeWithIssues(item, remaining)] : [];
	});
	inbox.notices.push(notice);
}

// Notices are written for one main session and consumed by its hooks.
// A newer notice for the same key replaces an unread one.
export function addNotice(
	session,
	{
		key,
		state,
		text,
		expiresAt,
		issues,
		patrolOccurrence,
		personCheck,
		prResult,
		prFinding,
	},
	{
		dir = stateDir(),
		now = new Date(),
		replaceUnread = false,
		mergeUnread,
		returnNotice = false,
	} = {},
) {
	assertRedacted(text);
	const path = noticePath(dir, session);
	ensureDir(join(dir, "notices"));
	return withLock(dir, `notices-${session}`, () => {
		const inbox = {
			notices: mergeUnread
				? readInbox(dir, session, { locked: true }).notices
				: readJson(path, []),
		};
		// Retrying a notice with new wording must not requeue a notice taken
		// by the hook after the caller read its inbox.
		if (
			replaceUnread &&
			!inbox.notices.some(
				(notice) =>
					notice.key === key && notice.state === state && current(now)(notice),
			)
		)
			return null;
		const reviewOwner =
			/^pr-[1-9]\d*$/.test(key) &&
			/^review:[0-9a-f]{40}$/.test(state) &&
			issues?.length === 1
				? owner(issues[0], { dir })
				: null;
		const append = isPersonNotice({ key, state, issues })
			? appendCheckNotice
			: appendNotice;
		const notice = {
			key,
			state,
			text,
			at: utcNow(now),
			revision: randomUUID(),
			// The legacy field accepts the time-based stamp for older owners.
			...(reviewOwner?.session === session &&
			typeof reviewOwner.since === "string"
				? { reviewOwnerSince: ownershipStamp(reviewOwner) }
				: {}),
			...(expiresAt ? { expiresAt } : {}),
			...(issues?.length ? { issues } : {}),
			...(patrolOccurrence ? { patrolOccurrence } : {}),
			...(personCheck ? { personCheck } : {}),
			...(prResult ? { prResult } : {}),
			...(prFinding ? { prFinding } : {}),
		};
		const previous = inbox.notices.find(
			(item) => item.key === key && current(now)(item),
		);
		const merged = mergeUnread?.(previous, notice);
		const persisted = merged?.notice ?? notice;
		append(inbox, persisted, now);
		if (merged?.retained?.length) inbox.notices.push(...merged.retained);
		const contents = `${JSON.stringify(inbox.notices, null, 2)}\n`;
		const issue = ordinaryNoticeIssue(persisted);
		const claim = issue && owner(issue, { dir });
		const superseded =
			claim?.session === session
				? supersededOrdinaryNotices(persisted, dir, now)
				: [];
		if (superseded.length) {
			finishNoticeTake(dir, session);
			const receipts = Object.fromEntries(
				currentTransferEntries(session, dir, now),
			);
			for (const previous of superseded)
				receipts[ordinarySupersessionId(previous)] = previous.expiresAt ?? null;
			stageTransferEntries(session, dir, receipts);
			commitPreparedInbox(dir, session, contents, "transfer");
		} else writeAtomic(path, contents);
		return returnNotice ? persisted : inbox.notices.length;
	});
}

export function writePersonCheckNotice(session, notice, { dir, now }) {
	const key = notice.key.slice("check-".length);
	return withLock(dir, "owners", () =>
		withLock(dir, `blocker-${key}`, () => {
			const live = currentPersonNotice(notice, session, dir, now);
			if (!live) return [];
			addNotice(session, live, { dir, now });
			return live.issues;
		}),
	);
}

// Reserve the tracking record before publishing its notice, under the same
// lock used by hooks. If publication fails, the reservation alone cannot prove
// receipt or authorize a second follow-up.
export function writeEventCheckNotice(
	session,
	{ notice, check, issues, text, expiresAt, followUp = false },
	{ dir = stateDir(), now = new Date() } = {},
) {
	assertRedacted(text);
	const path = noticePath(dir, session);
	ensureDir(join(dir, "notices"));
	return withLock(dir, "owners", () =>
		withLock(dir, `blocker-${check.key}`, () =>
			withLock(dir, `notices-${session}`, () => {
				const inbox = readInbox(dir, session, { locked: true });
				const blocker = readJson(blockerPath(dir, check.key), null);
				const owners = readOwners({ dir });
				const row = followUp
					? inbox.eventChecks.find((entry) => entry.id === check.id)
					: {
							...check,
							id: randomUUID(),
							issues,
							expiresAt,
							owners: Object.fromEntries(
								issues.map((issue) => [issue, ownershipStamp(owners[issue])]),
							),
						};
				if (
					!row ||
					!issues.every((issue) =>
						eventNoticeCurrent(row, issue, session, blocker, owners),
					)
				)
					return false;
				if (followUp) {
					if (
						row.remindedAt ||
						!current(now)(row) ||
						!issues.every(
							(issue) => row.received?.[issue] && !row.reviewed?.[issue],
						)
					)
						return false;
					row.remindedAt = now.toISOString();
					row.remindedIssues = issues;
				} else inbox.eventChecks.push(row);
				const append = followUp ? appendNotice : appendCheckNotice;
				append(
					inbox,
					{
						key: notice,
						state: followUp ? "event-reminder" : "check",
						text,
						at: utcNow(now),
						expiresAt,
						issues,
						eventCheckId: row.id,
					},
					now,
				);
				writeEventChecks(dir, session, inbox.eventChecks, now);
				writeAtomic(path, `${JSON.stringify(inbox.notices, null, 2)}\n`);
				return true;
			}),
		),
	);
}

export function ordinaryDeliveryBlocker(record) {
	return Boolean(
		record &&
			!builtinBlocker(record.key) &&
			!/^(?:human|deploy)-/.test(record.key) &&
			!record.ask &&
			["pr", "issue", "blocker"].includes(record.wait?.kind),
	);
}

export function waitsForPull(record, number) {
	const matches = record.wait?.kind === "pr" && record.wait.pr === number;
	if (!builtinBlocker(record.key))
		return ordinaryDeliveryBlocker(record) && matches;
	// Built-in PR waits normally carry only the key. Contradictory legacy
	// conditions cannot be routed by the key alone.
	return (
		record.key === `pr-${number}` &&
		record.kind === "pr" &&
		record.ask == null &&
		record.checkAt == null &&
		(record.wait == null || matches)
	);
}

export function blockerResolutionEvent(record) {
	if (!ordinaryDeliveryBlocker(record) || record.status !== "resolved")
		return null;
	// Old state lacks a registration token. Its recorded declaration and
	// resolution timestamps give both delivery paths the same fallback.
	const registration = record.registration
		? [record.registration]
		: [record.claimedAt, record.updatedAt, record.wait];
	const identity = createHash("sha256")
		.update(JSON.stringify(registration))
		.digest("hex");
	return `blocker:${record.key}:${identity}`;
}

export const DELIVERY_NOTICE_PREFIX = "resolved-delivery:";

export function scopedDeliveryNotice({ key, state }) {
	return (
		(state === "resolved" && key.startsWith("resolved-")) ||
		(state === "unclassified" && key.startsWith("unclassified-"))
	);
}

export function resolutionFact(record) {
	const registration =
		record.eventResolution?.registration ?? record.registration;
	if (!registration) return null;
	return createHash("sha256")
		.update(
			JSON.stringify([
				record.key,
				record.wait ?? null,
				registration,
				record.updatedAt,
				record.resolutionEvent ?? null,
				record.conclusion ?? "",
			]),
		)
		.digest("hex");
}

const transferReceipt = (issue, period, fact) =>
	JSON.stringify([issue, period, fact]);

function currentTransferEntries(session, dir, now) {
	return Object.entries(
		readNoticeReceipts(dir, session, "transfer", {}),
	).filter(([, expiresAt]) => current(now)({ expiresAt }));
}

export function readTransferReceipts(session, { dir, now }) {
	return new Set(currentTransferEntries(session, dir, now).map(([id]) => id));
}

export function transferredResolution(receipts, issue, claim, fact) {
	const period = ownershipStamp(claim);
	return Boolean(
		fact && period && receipts.has(transferReceipt(issue, period, fact)),
	);
}

function stageTransferEntries(session, dir, entries) {
	const path = transferredPath(dir, session);
	ensureDir(join(dir, "notice-transfers"));
	writeAtomic(path, `${JSON.stringify(entries, null, 2)}\n`, takeStage(path));
}

function ordinaryNoticeIssue(notice) {
	const match = /^notify\|[^|]+\|#([1-9][0-9]*)(?:\|[^|]+)?$/.exec(notice.key);
	const issue = match && positiveNumber(match[1]);
	return notice.state === "notify" &&
		notice.issues?.length === 1 &&
		notice.issues[0] === issue
		? issue
		: null;
}

function ordinaryNoticeVersion(notice) {
	return (
		notice.revision ??
		createHash("sha256")
			.update(
				JSON.stringify([notice.key, notice.at, notice.text, notice.expiresAt]),
			)
			.digest("hex")
	);
}

const ordinarySupersessionId = (notice) =>
	`superseded:${JSON.stringify([notice.key, ordinaryNoticeVersion(notice)])}`;

// Record only concrete predecessors observed before the new publication.
// The evidence follows the version regardless of which session later owns it.
function supersededOrdinaryNotices(notice, dir, now) {
	const issue = ordinaryNoticeIssue(notice);
	return noticeSessions({ dir }).flatMap((session) =>
		readJson(noticePath(dir, session), []).filter(
			(previous) =>
				previous.key === notice.key &&
				ordinaryNoticeIssue(previous) === issue &&
				current(now)(previous),
		),
	);
}

function noticeSharePlacement(notice, issue) {
	return (
		notice.transferPlacements?.[issue] ??
		notice.eventCheckId ??
		ordinaryNoticeVersion(notice)
	);
}

// Preserve the legacy placement before changing the text or time it hashes.
function noticeSharePlacements(notice, issues) {
	return Object.fromEntries(
		issues.map((issue) => [issue, noticeSharePlacement(notice, issue)]),
	);
}

// A forwarded proof identifies a source inbox placement, not the topic or
// logical version. A copy delivered back to that inbox has a new placement.
function forwardedShareId(session, notice, issue) {
	return `forwarded:${JSON.stringify([session, issue, notice.key, noticeSharePlacement(notice, issue)])}`;
}

function noticeVersionProofs(dir, now) {
	const sessions = new Set([
		...noticeSessions({ dir }),
		...sessionFiles(join(dir, "notice-transfers")),
	]);
	const ids = new Set();
	for (const session of sessions)
		for (const [id] of currentTransferEntries(session, dir, now))
			if (id.startsWith("superseded:") || id.startsWith("forwarded:"))
				ids.add(id);
	return ids;
}

function transferOrdinaryNotice(from, session, notice, issue, dir, now) {
	const path = noticePath(dir, session);
	ensureDir(join(dir, "notices"));
	return withLock(dir, `notices-${session}`, () => {
		const claim = owner(issue, { dir });
		const period = claim?.session === session && ownershipStamp(claim);
		if (!period) return false;
		const inbox = readInbox(dir, session, { locked: true });
		const receipts = readTransferReceipts(session, { dir, now });
		const version = ordinaryNoticeVersion(notice);
		const fact = JSON.stringify(["notify", notice.key, version]);
		const proofs = noticeVersionProofs(dir, now);
		if (
			proofs.has(forwardedShareId(from, notice, issue)) ||
			proofs.has(ordinarySupersessionId(notice))
		)
			return true;
		if (!transferredResolution(receipts, issue, claim, fact)) {
			const pending = inbox.notices.find(
				(entry) => entry.key === notice.key && current(now)(entry),
			);
			if (
				pending &&
				ordinaryNoticeVersion(pending) !== version &&
				!proofs.has(ordinarySupersessionId(pending))
			)
				return false;
			appendNotice(
				inbox,
				{
					...notice,
					transferPlacements: { [issue]: randomUUID() },
				},
				now,
			);
		}
		const evidence = { ...notice, resolutionFacts: { [issue]: [fact] } };
		if (
			!stageNoticeTransfer(session, dir, evidence, [issue], now, {
				from,
				notice,
			})
		)
			return false;
		commitPreparedInbox(
			dir,
			session,
			`${JSON.stringify(inbox.notices, null, 2)}\n`,
			"transfer",
		);
		return true;
	});
}

// A transfer is publication to the successor, independent of when they take it.
function stageNoticeTransfer(session, dir, notice, issues, now, source) {
	const receipts = Object.fromEntries(
		currentTransferEntries(session, dir, now),
	);
	const owners = readOwners({ dir });
	let changed = false;
	for (const issue of issues) {
		const owner = owners[issue];
		const period = ownershipStamp(owner);
		if (owner?.session !== session || !period) continue;
		const expiresAt = deliveryIssueExpiry(notice, issue) ?? null;
		for (const fact of notice.resolutionFacts?.[issue] ?? []) {
			receipts[transferReceipt(issue, period, fact)] = expiresAt;
			changed = true;
		}
		if (source) {
			receipts[forwardedShareId(source.from, source.notice, issue)] = expiresAt;
			changed = true;
		}
	}
	if (changed) stageTransferEntries(session, dir, receipts);
	return changed;
}

export function blockerResolutionText(key, conclusion, issues) {
	const detail = conclusion ? `（${conclusion}）` : "";
	const waiting = issues.map((issue) => `#${issue}`).join("、");
	return `巡检：卡点 ${key} 已解除${detail}。本会话负责的 ${waiting} 在等它。请按本会话当前 goal 继续推进；已在推进或不再需要就忽略本条。`;
}

function deliveryNoticeText(key, issues) {
	const [kind, target] = key.slice(DELIVERY_NOTICE_PREFIX.length).split(":");
	const conclusion = {
		issue: `Issue #${target} 已关闭`,
		pr: `PR #${target} 已合入`,
		blocker: `卡点 ${target} 已解除`,
	}[kind];
	if (!conclusion) throw new Error("STATE_DELIVERY_NOTICE_INVALID");
	const waiting = issues.map((issue) => `#${issue}`).join("、");
	return `交付接续：${conclusion}。本会话负责的 ${waiting} 在等它。按当前 goal 回读原生依赖及在途状态，再计算可推进批次。`;
}

function deliveryIssueExpiry(notice, issue) {
	return notice.issueExpiresAt?.[issue] ?? notice.expiresAt;
}

function liveDeliveryIssues(notice, now) {
	return (notice.issues ?? []).filter((issue) =>
		current(now)({ expiresAt: deliveryIssueExpiry(notice, issue) }),
	);
}

function transferableEventCheck(notice) {
	return (
		notice.state === "check" &&
		Boolean(notice.eventCheckId || notice.eventTransfer)
	);
}

export function pendingScopedHandoff(notice, session, owners, now) {
	const ordinary = ordinaryNoticeIssue(notice);
	if (
		!scopedDeliveryNotice(notice) &&
		!ordinary &&
		!transferableEventCheck(notice)
	)
		return [];
	return liveDeliveryIssues(notice, now).filter((issue) => {
		const successor = owners[issue]?.session;
		return (
			successor &&
			successor !== session &&
			(!ordinary || !notice.key.startsWith(`notify|${successor}|`))
		);
	});
}

// A failed move leaves the unread source in place. The regular patrol can
// retry using the already-read current ownership, including after a restart.
export function retryScopedHandoffs({ dir, now, owners }) {
	const errors = [];
	for (const source of noticeSessions({ dir })) {
		try {
			const scopes = new Map();
			for (const notice of readJson(noticePath(dir, source), [])) {
				for (const issue of pendingScopedHandoff(notice, source, owners, now)) {
					const destination = owners[issue].session;
					const issues = scopes.get(destination) ?? new Set();
					issues.add(issue);
					scopes.set(destination, issues);
				}
			}
			for (const [destination, issues] of scopes)
				moveNotices(source, [destination], {
					dir,
					now,
					issues: [...issues],
				});
		} catch (error) {
			errors.push(`转交 ${source}: ${error.message}`);
		}
	}
	return errors;
}

function scopedNoticeText(notice, issues) {
	if (notice.blockerResolution)
		return blockerResolutionText(
			notice.key.slice("resolved-".length),
			notice.blockerResolution.conclusion,
			issues,
		);
	if (notice.key.startsWith(DELIVERY_NOTICE_PREFIX))
		return deliveryNoticeText(notice.key, issues);
	if (
		notice.issues.length === issues.length &&
		notice.issues.every((issue) => issues.includes(issue))
	)
		return notice.text;
	// Legacy records retain their original wording and use only the
	// structured Issue list to rewrite the known issue-list or CLI slot.
	if (notice.state === "unclassified")
		return notice.text.replace(
			new RegExp(`--issue ${notice.issues[0]}(?=\\D|$)`, "g"),
			`--issue ${issues[0]}`,
		);
	const scoped = eventNoticeWithIssues(notice, issues);
	return scoped.text !== notice.text
		? scoped.text
		: blockerResolutionText(notice.key.slice("resolved-".length), "", issues);
}

function deliveryNoticeWithIssues(notice, issues) {
	const issueExpiresAt = Object.fromEntries(
		issues.map((issue) => [issue, deliveryIssueExpiry(notice, issue)]),
	);
	const resolutionFacts = Object.fromEntries(
		issues.flatMap((issue) =>
			notice.resolutionFacts?.[issue]?.length
				? [[issue, notice.resolutionFacts[issue]]]
				: [],
		),
	);
	const text = scopedNoticeText(notice, issues);
	assertRedacted(text);
	return {
		...notice,
		issues,
		text,
		issueExpiresAt,
		resolutionFacts,
		expiresAt: Object.values(issueExpiresAt).sort().at(-1),
	};
}

// A hook can consume a notice between rounds. Carry forward only its unread
// matching Issues and preserve the expiry recorded for each.
export function reconcileDeliveryNotice(
	session,
	key,
	{
		live,
		due = [],
		expiresAt,
		issueExpiresAt = {},
		mergedPull,
		blockerResolution,
		resolutionFacts,
		transfer,
		dir = stateDir(),
		now = new Date(),
	},
) {
	const path = noticePath(dir, session);
	if (!due.length && !existsSync(path)) return [];
	ensureDir(join(dir, "notices"));
	return withLock(dir, `notices-${session}`, () => {
		finishNoticeTake(dir, session);
		const alreadyTransferred = [];
		if (resolutionFacts && due.length) {
			const receipts = readTransferReceipts(session, { dir, now });
			const owners = readOwners({ dir });
			due = due.filter((issue) => {
				const facts = resolutionFacts[issue] ?? [];
				const covered =
					facts.length &&
					facts.every((fact) =>
						transferredResolution(receipts, issue, owners[issue], fact),
					);
				if (covered && transfer) alreadyTransferred.push(issue);
				return !covered;
			});
		}
		if (transfer && !due.length) return alreadyTransferred;
		const notices = readJson(path, []).filter(current(now));
		const stored = notices.find((item) => item.key === key);
		const version = blockerResolution?.version ?? transfer?.legacyVersion;
		const preserveLegacy =
			!due.length && stored && !stored.blockerResolution && blockerResolution;
		const previous =
			preserveLegacy ||
			(stored?.blockerResolution?.version ?? stored?.legacyVersion) === version
				? stored
				: null;
		if (transfer && stored && !previous) return alreadyTransferred;
		const facts = { ...previous?.resolutionFacts };
		const expiries = {};
		if (previous) {
			const pending = live
				? pendingScopedHandoff(previous, session, readOwners({ dir }), now)
				: [];
			for (const issue of liveDeliveryIssues(previous, now))
				if (!live || live.includes(issue) || pending.includes(issue))
					expiries[issue] = deliveryIssueExpiry(previous, issue);
		}
		for (const issue of due) {
			facts[issue] = [
				...new Set([
					...(facts[issue] ?? []),
					...(resolutionFacts?.[issue] ?? []),
				]),
			];
			expiries[issue] = [expiries[issue], issueExpiresAt[issue] ?? expiresAt]
				.filter(Boolean)
				.sort()
				.at(-1);
		}
		const issues = Object.keys(expiries)
			.map(Number)
			.sort((a, b) => a - b);
		if (
			!due.length &&
			(!stored ||
				(previous &&
					JSON.stringify(previous.issues) === JSON.stringify(issues)))
		)
			return [];
		// Replace the exact obsolete review together with the necessary merge
		// notification. A failed write leaves both prior inbox entries intact.
		const obsoleteReview =
			due.length &&
			mergedPull &&
			key === `${DELIVERY_NOTICE_PREFIX}pr:${mergedPull.number}` &&
			/^[0-9a-f]{40}$/.test(mergedPull.headSha ?? "")
				? notices.find((notice) => {
						const [issue] = notice.issues ?? [];
						if (
							notice.key !== `pr-${mergedPull.number}` ||
							notice.state !== `review:${mergedPull.headSha}` ||
							notice.issues?.length !== 1 ||
							!due.includes(issue) ||
							!notice.reviewOwnerSince
						)
							return false;
						const claim = owner(issue, { dir });
						return (
							claim?.session === session &&
							ownershipStamp(claim) === notice.reviewOwnerSince
						);
					})
				: null;
		const next = notices.filter(
			(item) => item.key !== key && item !== obsoleteReview,
		);
		const notice = issues.length
			? deliveryNoticeWithIssues(
					{
						...(transfer ?? previous),
						key,
						state: transfer?.state ?? previous?.state ?? "resolved",
						at: previous?.at ?? utcNow(now),
						revision: due.length ? randomUUID() : previous?.revision,
						issueExpiresAt: expiries,
						resolutionFacts: facts,
						...(blockerResolution && !preserveLegacy && { blockerResolution }),
					},
					issues,
				)
			: null;
		if (notice) next.push(notice);
		const contents = `${JSON.stringify(next, null, 2)}\n`;
		if (
			transfer &&
			notice &&
			due.length &&
			stageNoticeTransfer(session, dir, notice, due, now)
		)
			commitPreparedInbox(dir, session, contents, "transfer");
		else writeAtomic(path, contents);
		return [...alreadyTransferred, ...due];
	});
}

// peekNotices() lists a session's unread notices without consuming them.
export function peekNotices(
	session,
	{ dir = stateDir(), now = new Date() } = {},
) {
	return activeInboxNotices(readInbox(dir, session), session, dir, now);
}

// The sessions that have a notice file.
export function noticeSessions({ dir = stateDir() } = {}) {
	return sessionFiles(join(dir, "notices"));
}

function sessionFiles(folder) {
	if (!existsSync(folder)) return [];
	return readdirSync(folder)
		.filter((name) => name.endsWith(".json"))
		.map((name) => name.slice(0, -".json".length))
		.filter((session) => SESSION_ID.test(session));
}

// dropNotices() withdraws the unread notices of a session that `drop` picks,
// for example a patrol finding that went away before the session read it.
export function dropNotices(
	session,
	drop,
	{ dir = stateDir(), now = new Date() } = {},
) {
	const path = noticePath(dir, session);
	if (!existsSync(path)) return [];
	return withLock(dir, `notices-${session}`, () => {
		const inbox = { notices: readJson(path, []) };
		const dropped = inbox.notices.filter(
			(item) => current(now)(item) && drop(item),
		);
		if (dropped.length > 0) {
			inbox.notices = inbox.notices.filter((item) => !dropped.includes(item));
			writeAtomic(path, `${JSON.stringify(inbox.notices, null, 2)}\n`);
		}
		return dropped;
	});
}

// Replace only the exact structured notice components selected by a verified
// result receipt. A concurrent inbox take and rewrite share the same lock.
export function rewriteNotices(session, rewrite, { dir = stateDir() } = {}) {
	const path = noticePath(dir, session);
	if (!existsSync(path)) return;
	withLock(dir, `notices-${session}`, () => {
		const previous = readInbox(dir, session, { locked: true }).notices;
		const next = previous.flatMap((notice) => {
			const replacement = rewrite(notice);
			return replacement
				? [
						replacement === notice
							? notice
							: { ...replacement, revision: randomUUID() },
					]
				: [];
		});
		if (JSON.stringify(previous) !== JSON.stringify(next))
			writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
	});
}

function transferEventNotice(from, item, check, session, scope, dir, now) {
	const blocker = readJson(blockerPath(dir, check.key), null);
	if (eventCheckSchedule(blocker)?.registration !== check.registration)
		return [];
	return withLock(dir, `notices-${session}`, () => {
		const owners = readOwners({ dir });
		const owned = (issue) =>
			blocker.waiting?.includes(issue) && owners[issue]?.session === session;
		const issues = item.issues.filter(
			(issue) =>
				owned(issue) &&
				(!scope || scope.includes(issue)) &&
				(!item.eventCheckId || Object.hasOwn(check.owners, issue)),
		);
		if (issues.length === 0) return [];
		const key = item.eventTransfer ? item.key : `event-transfer-${check.id}`;
		const inbox = readInbox(dir, session, { locked: true });
		const fact = JSON.stringify([
			"event-check",
			key,
			check.key,
			check.registration,
		]);
		const receipts = readTransferReceipts(session, { dir, now });
		const proofs = noticeVersionProofs(dir, now);
		const unsettled = issues.filter(
			(issue) => !proofs.has(forwardedShareId(from, item, issue)),
		);
		const pending = unsettled.filter(
			(issue) => !transferredResolution(receipts, issue, owners[issue], fact),
		);
		if (!unsettled.length) return issues;
		const previous = inbox.notices.find(
			(notice) => notice.key === key && current(now)(notice),
		);
		// The old share can still be waiting for an outgoing handoff.
		const waiting = [...new Set([...(previous?.issues ?? []), ...pending])];
		const notice = eventNoticeWithIssues(item, waiting);
		delete notice.eventCheckId;
		const transferred = {
			...notice,
			key,
			at: utcNow(now),
			eventTransfer: { key: check.key, registration: check.registration },
			transferPlacements: {
				...(previous && noticeSharePlacements(previous, previous.issues)),
				...Object.fromEntries(pending.map((issue) => [issue, randomUUID()])),
			},
		};
		if (pending.length) appendNotice(inbox, transferred, now);
		const contents = `${JSON.stringify(inbox.notices, null, 2)}\n`;
		const evidence = {
			...transferred,
			resolutionFacts: Object.fromEntries(
				unsettled.map((issue) => [issue, [fact]]),
			),
		};
		if (
			!stageNoticeTransfer(session, dir, evidence, unsettled, now, {
				from,
				notice: item,
			})
		)
			return issues.filter((issue) => !unsettled.includes(issue));
		commitPreparedInbox(dir, session, contents, "transfer");
		return issues;
	});
}

// moveNotices() hands a session's unread notices to the sessions that took
// its Issues over: each gets them as new notices (same key, state, text and
// Issues, replacing an unread one with the same key). Without `issues` all of
// them move and the old session keeps none (a takeover). With `issues` only
// those about any of these Issues move, and one also about another Issue
// stays with the old session too. A session's own message to the old session
// is not handed back to it.
export function moveNotices(
	from,
	to,
	{ dir = stateDir(), now = new Date(), issues = null } = {},
) {
	const path = noticePath(dir, from);
	if (!existsSync(path)) return 0;
	const about = (item) =>
		!issues || (item.issues ?? []).some((issue) => issues.includes(issue));
	const sentBy = (item, session) =>
		String(item.key).startsWith(`notify|${session}|`);
	return withLock(dir, `notices-${from}`, () => {
		const inbox = readInbox(dir, from, { locked: true });
		const unread = inbox.notices.filter(current(now));
		const moving = unread.filter(
			(notice) => notice.state !== "event-reminder" && about(notice),
		);
		const handed = new Set();
		const handedIssues = new Map();
		const completeShare = (item, moved) => {
			if (!moved.length) return;
			const transferred = handedIssues.get(item) ?? new Set();
			for (const issue of moved) transferred.add(issue);
			handedIssues.set(item, transferred);
			handed.add(item);
		};
		for (const session of to) {
			if (session === from) continue;
			for (const item of moving) {
				if (sentBy(item, session)) continue;
				if (item.eventCheckId || item.eventTransfer) {
					const check =
						item.eventTransfer ??
						inbox.eventChecks.find((row) => row.id === item.eventCheckId);
					if (check)
						completeShare(
							item,
							transferEventNotice(from, item, check, session, issues, dir, now),
						);
					continue;
				}
				if (isPersonNotice(item)) {
					const scoped = issues
						? eventNoticeWithIssues(
								item,
								item.issues.filter((issue) => issues.includes(issue)),
							)
						: item;
					const live = currentPersonNotice(scoped, session, dir, now);
					if (live) {
						addNotice(session, live, { dir, now });
						handed.add(item);
					}
					continue;
				}
				const ordinaryIssue = ordinaryNoticeIssue(item);
				if (ordinaryIssue) {
					if (
						transferOrdinaryNotice(from, session, item, ordinaryIssue, dir, now)
					)
						handed.add(item);
					continue;
				}
				const { key, state, text, expiresAt } = item;
				if (scopedDeliveryNotice(item)) {
					const currentOwners = readOwners({ dir });
					const due = liveDeliveryIssues(item, now).filter(
						(issue) =>
							currentOwners[issue]?.session === session &&
							(!issues || issues.includes(issue)),
					);
					if (due.length) {
						const issueExpiresAt = Object.fromEntries(
							due.map((issue) => [issue, deliveryIssueExpiry(item, issue)]),
						);
						const legacyVersion =
							item.blockerResolution || key.startsWith(DELIVERY_NOTICE_PREFIX)
								? undefined
								: (item.legacyVersion ??
									item.revision ??
									createHash("sha256")
										.update(JSON.stringify([key, state, item.at, item.text]))
										.digest("hex"));
						const moved = reconcileDeliveryNotice(session, key, {
							dir,
							now,
							due,
							issueExpiresAt,
							blockerResolution: item.blockerResolution,
							resolutionFacts: item.resolutionFacts,
							transfer: { ...item, ...(legacyVersion && { legacyVersion }) },
						});
						completeShare(item, moved);
					}
					continue;
				}
				addNotice(
					session,
					{ key, state, text, expiresAt, issues: item.issues },
					{ dir, now },
				);
				handed.add(item);
			}
		}
		const remaining = issues
			? unread.flatMap((item) => {
					const transferred = handedIssues.get(item);
					if (scopedDeliveryNotice(item)) {
						if (!transferred) return [item];
						const waiting = liveDeliveryIssues(item, now).filter(
							(issue) => !transferred.has(issue),
						);
						return waiting.length
							? [deliveryNoticeWithIssues(item, waiting)]
							: [];
					}
					if (transferableEventCheck(item)) {
						const waiting = item.issues.filter(
							(issue) => !transferred?.has(issue),
						);
						return waiting.length ? [eventNoticeWithIssues(item, waiting)] : [];
					}
					if (ordinaryNoticeIssue(item) && about(item))
						return handed.has(item) ? [] : [item];
					if (
						about(item) &&
						item.issues.every((issue) => issues.includes(issue)) &&
						!to.some((session) => sentBy(item, session))
					)
						return [];
					if (!handed.has(item) || !isPersonNotice(item)) return [item];
					return [
						eventNoticeWithIssues(
							item,
							item.issues.filter((issue) => !issues.includes(issue)),
						),
					];
				})
			: unread.filter((item) => ordinaryNoticeIssue(item) && !handed.has(item));
		for (const [item, transferred] of handedIssues) {
			if (!item.eventCheckId) continue;
			const check = inbox.eventChecks.find(
				(row) => row.id === item.eventCheckId,
			);
			if (check) for (const issue of transferred) delete check.owners[issue];
		}
		if (inbox.eventChecks.length > 0)
			writeEventChecks(dir, from, inbox.eventChecks, now);
		writeAtomic(path, `${JSON.stringify(remaining, null, 2)}\n`);
		return handed.size;
	});
}

function commitNoticeTake(inbox, unread, delivered, session, dir, now) {
	const path = noticePath(dir, session);
	const contents = `${JSON.stringify(unread, null, 2)}\n`;
	let received = false;
	let owners;
	for (const notice of delivered) {
		if (notice.state !== "check" || !notice.eventCheckId) continue;
		const row = inbox.eventChecks.find(
			(check) => check.id === notice.eventCheckId,
		);
		row.received ??= {};
		owners ??= readOwners({ dir });
		for (const issue of notice.issues) {
			row.received[issue] = now.toISOString();
			const owner = owners[issue];
			const period = ownershipStamp(owner);
			if (owner?.session === session && period !== row.owners[issue]) {
				row.owners[issue] = period;
				row.recovered ??= {};
				row.recovered[issue] = true;
			}
		}
		received = true;
	}
	if (!received) {
		writeAtomic(path, contents);
		return;
	}

	// Stage both writes before taking anything. A failed prepare leaves the
	// original notice and event check readable for retry by either hook.
	writeEventChecks(dir, session, inbox.eventChecks, now, { staged: true });
	commitPreparedInbox(dir, session, contents, "event");
}

export const TOOL_INBOX_COMMAND = "true # agent-infra inbox";

function toolInboxEntries(inbox, session, dir, now) {
	const owners = readOwners({ dir });
	return activeInboxEntries(inbox, session, dir, now).flatMap((entry) => {
		const issues = (entry.notice.issues ?? []).map((issue) => owners[issue]);
		// Structured notices are already scoped to live Issues. Unscoped
		// notices with an in-flight handoff are left for the transfer path.
		if (issues.some((claim) => claim?.session !== session)) return [];
		return [
			{
				...entry,
				version: createHash("sha256")
					.update(JSON.stringify([entry.raw, entry.notice, issues]))
					.digest("hex"),
			},
		];
	});
}

const NOTICE_BATCH_BYTES = 1200;
const NOTICE_BATCH_COUNT = 5;

function safeTextBoundary(text, index) {
	return /^[\uD800-\uDBFF]$/.test(text[index - 1]) ? index - 1 : index;
}

function noticeBatch(entries, progress) {
	const batch = [];
	let bytes = 0;
	for (const entry of entries) {
		const offset = progress?.version === entry.version ? progress.offset : 0;
		const text = entry.notice.text.slice(offset);
		bytes += Buffer.byteLength(text) + 4;
		if (bytes > NOTICE_BATCH_BYTES) {
			if (batch.length) break;
			// Leave room for the receipt following the last byte of the context.
			const end = safeTextBoundary(entry.notice.text, offset + 390);
			return {
				batch: [
					{
						...entry,
						notice: {
							...entry.notice,
							text: `（分段）${entry.notice.text.slice(offset, end)}`,
						},
					},
				],
				progress: { version: entry.version, offset: end },
			};
		}
		batch.push({ ...entry, notice: { ...entry.notice, text } });
		if (batch.length === NOTICE_BATCH_COUNT) break;
	}
	return { batch };
}

// The command itself is a no-op. Only the guarded Hook can issue or accept a
// receipt, and the receipt appears after the complete bounded response.
export function toolInbox(session, turn, { dir, now, receive, receipt }) {
	const path = noticePath(dir, session);
	if (!existsSync(path) || statSync(path).size <= 3) return "";
	if (!ownedBy(session, { dir }).length) return "";
	const ledgerPath = join(dir, "notice-tool-receipts", `${session}.json`);
	return withLock(dir, "owners", () =>
		withLock(dir, `notices-${session}`, () => {
			const inbox = readInbox(dir, session, { locked: true });
			let entries = toolInboxEntries(inbox, session, dir, now);
			const saved = readJson(ledgerPath, null);
			const ledger = saved?.turn === turn ? saved : { turn };
			const save = () => {
				ensureDir(join(dir, "notice-tool-receipts"));
				writeAtomic(ledgerPath, `${JSON.stringify(ledger)}\n`);
			};
			if (receive && receipt && receipt !== ledger.batch?.receipt) return "";
			if (receive && receipt) {
				const previous = ledger.batch;
				if (previous.progress) {
					ledger.progress = previous.progress;
				} else {
					const acknowledged = entries.filter(({ version }) =>
						previous.versions.includes(version),
					);
					if (acknowledged.length) {
						const taken = new Map(
							acknowledged.map(({ raw, notice }) => [raw, notice]),
						);
						const unread = inbox.notices.flatMap((raw) => {
							const delivered = taken.get(raw);
							if (!delivered) return [raw];
							// Leave the other Issues available for an in-flight handoff.
							const remaining = (raw.issues ?? []).filter(
								(issue) => !delivered.issues.includes(issue),
							);
							if (!remaining.length) return [];
							return [
								scopedDeliveryNotice(raw)
									? deliveryNoticeWithIssues(raw, remaining)
									: eventNoticeWithIssues(raw, remaining),
							];
						});
						commitNoticeTake(
							inbox,
							unread,
							acknowledged.map(({ notice }) => notice),
							session,
							dir,
							now,
						);
						entries = entries.filter(({ raw }) => !taken.has(raw));
					}
					delete ledger.progress;
				}
				delete ledger.batch;
				save();
			}
			if (!entries.length) return "";
			if (!receive) {
				const alreadyHinted = new Set(ledger.hinted);
				const versions = entries.map(({ version }) => version);
				if (versions.every((version) => alreadyHinted.has(version))) return "";
				ledger.hinted = versions;
				save();
				return `本会话有未读通知。用 Bash 执行 \`${TOOL_INBOX_COMMAND}\` 取件，按回执提示确认后继续核对。`;
			}
			const { batch, progress } = noticeBatch(entries, ledger.progress);
			const versions = batch.map(({ version }) => version);
			if (
				JSON.stringify([ledger.batch?.versions, ledger.batch?.progress]) !==
				JSON.stringify([versions, progress])
			) {
				ledger.hinted = entries.map(({ version }) => version);
				ledger.batch = {
					receipt: `${randomUUID().slice(-12)} ${randomUUID()}`,
					versions,
					progress,
				};
				save();
			}
			const body = batch.map(({ notice }) => `- ${notice.text}`).join("\n");
			const middle = safeTextBoundary(body, Math.floor(body.length / 2));
			const [inner, tail] = ledger.batch.receipt.split(" ");
			return [
				"本会话未读通知",
				body.slice(0, middle),
				`中间回执 ${inner}`,
				body.slice(middle),
				progress ? "本条还有后续分段，收齐后核对。" : "",
				`末尾回执 ${tail}`,
				`正文完整时用 Bash 执行 \`${TOOL_INBOX_COMMAND} <中间回执> <末尾回执>\` 确认收件并取下一批。若只收到预览，沿原命令重新取件。确认只表示收件，按当前交付授权核对并继续。`,
			]
				.filter(Boolean)
				.join("\n");
		}),
	);
}

// takeNotices() hands a session its unread notices once. It leaves a queued
// wake-up marked: the wake-up is still in the Codex queue until consumeWake()
// sees it start a turn. A Stop hook that lets the turn end passes `ending`:
// with nothing left to inject, the session is marked stopped under the same
// lock that notices are written under, so a notice written after it wakes the
// session instead of waiting for a Stop that will not come. Any other call
// is made in a running turn and clears that mark.
export function takeNotices(
	session,
	{ dir = stateDir(), now = new Date(), ending = false } = {},
) {
	const stopped = stopPath(dir, session);
	ensureDir(dir);
	return withLock(dir, `notices-${session}`, () => {
		const inbox = readInbox(dir, session, { locked: true });
		const active = activeInboxEntries(inbox, session, dir, now);
		const unread = active.map(({ notice }) => notice);
		const delivered = new Map(active.map(({ raw, notice }) => [raw, notice]));
		let owners;
		const remaining = inbox.notices.flatMap((raw) => {
			if (scopedDeliveryNotice(raw)) {
				const taken = delivered.get(raw)?.issues ?? [];
				const issues = liveDeliveryIssues(raw, now).filter(
					(issue) => !taken.includes(issue),
				);
				return issues.length ? [deliveryNoticeWithIssues(raw, issues)] : [];
			}
			if (!ordinaryNoticeIssue(raw) && !transferableEventCheck(raw)) return [];
			owners ??= readOwners({ dir });
			const pending = pendingScopedHandoff(raw, session, owners, now);
			if (!pending.length) return [];
			return transferableEventCheck(raw)
				? [eventNoticeWithIssues(raw, pending)]
				: [raw];
		});
		if (inbox.notices.length > 0)
			commitNoticeTake(inbox, remaining, unread, session, dir, now);
		if (ending && unread.length === 0) {
			ensureDir(join(dir, "notice-stops"));
			writeAtomic(stopped, `${JSON.stringify({ at: now.toISOString() })}\n`);
		} else rmSync(stopped, { force: true });
		return unread;
	});
}

// The stopped mark of a session whose last Stop hook let its turn end.
function stopPath(dir, session) {
	noticePath(dir, session);
	return join(dir, "notice-stops", `${session}.json`);
}

// Wake-up markers live apart from notice files, so no session ID can name
// another session's marker.
function wakePath(dir, session) {
	noticePath(dir, session);
	return join(dir, "notice-wakes", `${session}.json`);
}

// A wake-up stays marked until the turn it starts runs its hook, so a thread
// never holds two. The marker is "sending" while `codex queue` runs, "queued"
// once it reported success or a deep link opened the thread it could not
// resume, "unresumed" when it queued the wake-up but could not resume the
// thread, and "unconfirmed" when it failed, timed out or was
// killed, since the wake-up may have reached the queue anyway. A "sending"
// marker older than this belongs to a send that died (`codex queue` times out
// sooner) and counts as unconfirmed.
const WAKE_SEND_STALE_MINUTES = 5;
const WAKE_UNRESUMED =
	"已排过唤醒，但 codex queue 未能 resume 线程；它留在 Codex 队列里，等用户在 Codex Desktop 或 CLI 打开线程";

const sendingNow = (marker, now) =>
	marker.state === "sending" &&
	now.getTime() - Date.parse(marker.at ?? "") <
		WAKE_SEND_STALE_MINUTES * 60_000;

// The wake-up carries no notice text: the hook injects the notices current at
// the turn, so a wake-up that waited in the queue cannot deliver a stale state.
// It carries its marker's token, so the hook of its turn clears that marker
// and no other.
export const NOTICE_WAKE_PREFIX = "[agent-infra] 通知唤醒";
export const noticeWake = (token, unread) =>
	`${NOTICE_WAKE_PREFIX} ${token}：入队时有 ${unread} 条未读通知，由 hook 在本回合注入；本回合没有注入通知，说明已在上一回合送达，忽略本条。`;
const WAKE_TOKEN = /^\[agent-infra\] 通知唤醒 ([0-9a-f-]{36})：/;

export function noticeWakeToken(prompt) {
	if (typeof prompt !== "string") return null;
	const token = WAKE_TOKEN.exec(prompt)?.[1];
	const unread = /：入队时有 ([1-9]\d*) 条未读通知，/.exec(prompt)?.[1];
	return token && unread && prompt === noticeWake(token, unread) ? token : null;
}

// A chat may have been cleared after sending started. Only a known Orca wake
// for another thread is blocked. Ordinary prompts and legacy queue prompts
// still enter the usual hook flow.
export function isForeignOrcaWake(session, prompt, { dir = stateDir() } = {}) {
	if (typeof prompt !== "string" || !prompt.startsWith(NOTICE_WAKE_PREFIX))
		return false;
	const token = noticeWakeToken(prompt);
	if (!token) return false;
	const folder = join(dir, "notice-wakes");
	if (!existsSync(folder)) return false;
	return readdirSync(folder, { withFileTypes: true }).some((entry) => {
		if (!entry.isFile() || !entry.name.endsWith(".json")) return false;
		const owner = entry.name.slice(0, -".json".length);
		if (!UUID.test(owner) || owner === session) return false;
		try {
			const marker = readJson(wakePath(dir, owner), null);
			return marker?.transport === "orca" && marker.token === token;
		} catch {
			return false;
		}
	});
}

// consumeWake() runs in the UserPromptSubmit hook. A wake-up's own turn clears
// its marker; a wake-up with another token is an older one, and its turn
// leaves a newer marker alone. A turn started by any other prompt clears a
// Codex marker whose wake-up is confirmed gone from the queue: turns run one at a
// time, so a wake-up that had started a turn was cleared by that turn's hook,
// and this one was removed in Codex Desktop or never queued. Orca markers
// can only be consumed by a matching prompt.
export function consumeWake(
	session,
	prompt,
	{ dir = stateDir(), now = new Date(), queued = codexQueued() } = {},
) {
	const path = wakePath(dir, session);
	if (!existsSync(path)) return false;
	const text = String(prompt ?? "");
	const wake = text.startsWith(NOTICE_WAKE_PREFIX);
	return withLock(dir, `notices-${session}`, () => {
		const marker = readJson(path, null);
		if (!marker) return false;
		if (wake) {
			const token =
				marker.transport === "orca"
					? noticeWakeToken(text)
					: WAKE_TOKEN.exec(text)?.[1];
			if (marker.token !== token) return false;
		} else if (
			marker.transport === "orca" ||
			sendingNow(marker, now) ||
			queued(session) !== false
		)
			return false;
		rmSync(path, { force: true });
		return true;
	});
}

// queueWake() queues one wake-up for a session unless one is already queued
// or being sent. An Orca attempt remains reserved even when its outcome is
// unknown. A Codex wake-up that is no longer in its queue either started
// a turn, whose hook clears the marker, or is lost (removed in Codex Desktop,
// or never queued); it is lost when the session's rollout records no turn
// starting since the marker was written. A turn that started since then and
// has ended without its hook clearing the marker left it stale, and it is
// replaced too (#5595); while that turn runs, or the rollout cannot tell, its
// hook is waited for. When the queue cannot be read, no marker is replaced.
// The marker is written before sending so the lock is not held while codex
// runs; afterwards only this send's own marker is updated, so a marker that a
// consumed wake-up removed or a later send replaced stays.
export function queueWake(
	session,
	{
		dir = stateDir(),
		now = new Date(),
		send = codexQueue(),
		queued = codexQueued(),
		startedSince = rolloutStartedSince,
		inTurn = rolloutInTurn,
		unread = 1,
		requireUnread = false,
		triggers,
		locateOrca = () => null,
		orca,
	} = {},
) {
	const path = wakePath(dir, session);
	const token = randomUUID();
	const hasWakeTrigger = () =>
		activeInboxNotices(
			readInbox(dir, session, { locked: true }),
			session,
			dir,
			now,
		).some(
			(notice) =>
				!triggers ||
				triggers.some(
					(trigger) =>
						notice.key === trigger.key &&
						(trigger.parts?.length
							? notice.prFinding?.parts.some((part) =>
									trigger.parts.includes(part.kind),
								)
							: !trigger.revision || notice.revision === trigger.revision),
				),
		);
	const pending = withLock(dir, `notices-${session}`, () => {
		if ((requireUnread || triggers) && !hasWakeTrigger())
			return "没有本轮待处理通知";
		const marker = readJson(path, null);
		if (marker) {
			if (sendingNow(marker, now)) return "另一条通知正在排唤醒";
			if (marker.transport === "orca")
				return marker.state === "accepted"
					? "Orca 已受理唤醒，等同一 token 的 hook"
					: "上次 Orca 唤醒仍待核查，见 notice-wakes 标记";
			// An unresumed wake-up reached the queue: it waits there until the
			// thread is opened, and the patrol tells the user.
			const unresumed = marker.state === "unresumed";
			const waiting = queued(session);
			if (waiting === true) {
				if (marker.state !== "queued" && !unresumed)
					writeAtomic(
						path,
						`${JSON.stringify({ ...marker, state: "queued" })}\n`,
					);
				return unresumed ? WAKE_UNRESUMED : "已排过唤醒，等它开始一个回合";
			}
			if (waiting !== false)
				return marker.state === "queued"
					? "已排过唤醒，等它开始一个回合"
					: unresumed
						? WAKE_UNRESUMED
						: "读不到 Codex 队列，无法确认上一次排唤醒的结果，不再排第二条";
			if (startedSince(session, marker.at) && inTurn(session) !== false)
				return "唤醒已开始一个回合，等该回合的 hook";
		}
		ensureDir(join(dir, "notice-wakes"));
		writeAtomic(
			path,
			`${JSON.stringify({ token, state: "sending", at: now.toISOString() })}\n`,
		);
		return null;
	});
	if (pending) return { woke: false, reason: pending };
	const target = locateOrca();
	if (target) {
		const selected = withLock(dir, `notices-${session}`, () => {
			const marker = readJson(path, null);
			if (marker?.token !== token) return false;
			if ((requireUnread || triggers) && !hasWakeTrigger()) {
				rmSync(path, { force: true });
				return false;
			}
			const stop = readJson(stopPath(dir, session), null);
			const running = inTurn(session);
			const newerTurn = stop
				? running !== false && startedSince(session, stop.at)
				: running || target.working;
			if (newerTurn) {
				rmSync(path, { force: true });
				return false;
			}
			writeAtomic(
				path,
				`${JSON.stringify({
					...marker,
					transport: "orca",
					chatId: target.chatId,
				})}\n`,
			);
			return true;
		});
		if (!selected)
			return { woke: false, reason: "会话正在跑回合或唤醒标记已变更" };
		const result = sendOrcaWake({
			dir,
			session,
			token,
			path,
			orca,
			target,
			unread,
		});
		if (result) return result;
	}
	if (
		(requireUnread || triggers) &&
		!withLock(dir, `notices-${session}`, () => {
			const marker = readJson(path, null);
			if (marker?.token !== token) return false;
			if (hasWakeTrigger()) return true;
			rmSync(path, { force: true });
			return false;
		})
	)
		return { woke: false, reason: "没有本轮待处理通知" };
	const outcome = send(session, noticeWake(token, unread));
	const warning = outcome?.unresumed;
	const opened = outcome?.opened === true;
	withLock(dir, `notices-${session}`, () => {
		const marker = readJson(path, null);
		if (marker?.token !== token) return;
		const state =
			outcome === true || opened
				? "queued"
				: warning
					? "unresumed"
					: "unconfirmed";
		// A wake-up a deep link opened the thread for keeps when that was, so
		// the patrol can tell one that still waits afterwards.
		const link = opened ? { opened: now.toISOString() } : {};
		writeAtomic(path, `${JSON.stringify({ ...marker, state, ...link })}\n`);
	});
	if (outcome === true) return { woke: true };
	if (opened) return { woke: true, opened: true };
	if (warning) return { woke: false, unresumed: true, reason: warning };
	return { woke: false, failed: true, reason: String(outcome) };
}

function sendOrcaWake({ dir, session, token, path, orca, target, unread }) {
	let outcome;
	try {
		outcome = orca.send(target, noticeWake(token, unread));
		if (
			outcome.state !== "not-started" &&
			outcome.state !== "unconfirmed" &&
			!orca.stillBound(session, target)
		)
			outcome = { ...outcome, state: "unconfirmed" };
	} catch {
		outcome = { state: "unconfirmed" };
	}
	const fallback = outcome.state === "not-started";
	const updated = withLock(dir, `notices-${session}`, () => {
		const marker = readJson(path, null);
		if (marker?.token !== token) return false;
		const next = fallback
			? { token, state: "sending", at: marker.at }
			: { ...marker, ...outcome };
		writeAtomic(path, `${JSON.stringify(next)}\n`);
		return true;
	});
	if (fallback)
		return updated ? null : { woke: false, reason: "唤醒标记已变更" };
	const result = {
		transport: "orca",
		...(outcome.requestId ? { requestId: outcome.requestId } : {}),
	};
	if (outcome.state === "accepted") return { woke: true, ...result };
	return {
		woke: false,
		...result,
		failed: true,
		reason:
			outcome.state === "refused"
				? "Orca 拒绝唤醒，见 notice-wakes 标记"
				: "Orca 唤醒结果未确认，见 notice-wakes 标记",
	};
}

// waitingWakes() lists the wake-ups that may wait in Codex's queue without
// their thread running: those `codex queue` queued without resuming the
// thread ("unresumed"), and those whose thread a deep link opened (with when
// that was). Each comes with when it was sent.
export function waitingWakes({ dir = stateDir() } = {}) {
	const folder = join(dir, "notice-wakes");
	if (!existsSync(folder)) return [];
	return readdirSync(folder)
		.filter((name) => name.endsWith(".json"))
		.map((name) => ({
			session: name.slice(0, -".json".length),
			marker: readJson(join(folder, name), null),
		}))
		.filter(
			({ session, marker }) =>
				SESSION_ID.test(session) &&
				(marker?.state === "unresumed" ||
					(marker?.state === "queued" && marker.opened)),
		)
		.map(({ session, marker }) => ({
			session,
			at: marker.at,
			...(marker.state === "unresumed"
				? { unresumed: true }
				: { opened: marker.opened }),
		}));
}

function rolloutStartedSince(id, since) {
	try {
		return turnStartedSince(codexSessions(codexHome()).get(id)?.path, since);
	} catch {
		return true;
	}
}

// Whether the session runs a turn now; null when its rollout cannot be read.
function rolloutInTurn(id) {
	try {
		return sessionInTurn(codexSessions(codexHome()).get(id)?.path);
	} catch {
		return null;
	}
}

// wakeForNotices() wakes a stopped owner for a new notice. A session running
// a turn gets none: its Stop hook injects the notice. A session whose last
// Stop hook let the turn end is stopped, even while its rollout has not yet
// recorded the turn's end. Archived or missing threads and non-Codex sessions
// get none either: nothing would run them, and the notice waits for their
// next owner. `inTurn` is null when the rollout cannot tell.
export function wakeForNotices(
	session,
	{
		dir,
		now,
		send,
		queued,
		startedSince,
		status,
		inTurn,
		unread,
		requireUnread = false,
		triggers,
		rollout = (id) => codexSessions(codexHome()).get(id)?.path,
		orca = orcaWake(),
	},
) {
	if (!UUID.test(session)) return { woke: false, reason: "不是 Codex 会话" };
	const state = status(session);
	if (!["active", "idle"].includes(state))
		return { woke: false, reason: `会话已归档或找不到（${state}）` };
	if (!existsSync(stopPath(dir, session)) && inTurn(session))
		return { woke: false, reason: "会话正在跑回合，回合结束时由 hook 注入" };
	return queueWake(session, {
		dir,
		now,
		send,
		queued,
		startedSince,
		inTurn,
		unread,
		requireUnread,
		triggers,
		orca,
		locateOrca: () => {
			const meta = rootThreadMeta(rollout(session));
			return meta?.id === session &&
				meta.originator === "orca_desktop" &&
				typeof meta.source === "string"
				? orca.locate(session)
				: null;
		},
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

// notifyOwner() hands a message to the main session that owns an Issue as a
// notice its hooks inject. The latest message from one sender about one Issue
// (and topic) replaces an unread earlier one, and expires after `ttl` hours;
// a stopped owner gets one content-free wake-up until it runs a turn.
export const NOTIFY_TTL_HOURS = 24;
const NOTIFY_MAX_TTL_HOURS = 168;
const TOPIC = /^[A-Za-z0-9._-]{1,40}$/;

export function notifyOwner(
	issue,
	text,
	{
		from = process.env.CODEX_THREAD_ID,
		key: topic,
		ttl = NOTIFY_TTL_HOURS,
		dir = stateDir(),
		now = new Date(),
		send = codexQueue(),
		queued = codexQueued(),
		startedSince = rolloutStartedSince,
		status = (id) =>
			sessionStatus(id, markBlocked(codexSessions(codexHome()), [id]), now),
		inTurn = rolloutInTurn,
		rollout,
		orca,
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
	if (topic !== undefined) {
		// The topic is stored and printed by `inbox`, so it is checked like the
		// text, and an invalid one is not echoed back.
		assertRedacted(String(topic));
		if (!TOPIC.test(String(topic)))
			throw new Error(
				"STATE_NOTIFY_KEY_INVALID: 话题只用字母、数字、. _ -，最长 40",
			);
	}
	const hours = Number(ttl);
	if (!(hours > 0 && hours <= NOTIFY_MAX_TTL_HOURS))
		throw new Error(
			`STATE_NOTIFY_TTL_INVALID: ${ttl}（小时，0 到 ${NOTIFY_MAX_TTL_HOURS} 之间）`,
		);
	assertRedacted(text);
	const target = owner(number, { dir })?.session;
	if (!target) throw new Error(`STATE_OWNER_MISSING: #${number} 没有负责会话`);
	if (from && target === from)
		throw new Error(`STATE_NOTIFY_SELF: #${number} 由本会话负责`);
	// "|" occurs in no session ID, Issue number or topic, so different
	// (sender, Issue, topic) combinations never share a key.
	const unread = addNotice(
		target,
		{
			key: ["notify", from, `#${number}`, ...(topic ? [topic] : [])].join("|"),
			state: "notify",
			text: `[来自会话 ${from}，关于 #${number}] ${text}`,
			expiresAt: utcNow(new Date(now.getTime() + hours * 3_600_000)),
			issues: [number],
		},
		{ dir, now },
	);
	return {
		delivered: "notice",
		session: target,
		...wakeForNotices(target, {
			dir,
			now,
			send,
			queued,
			startedSince,
			status,
			inTurn,
			rollout,
			orca,
			unread,
		}),
	};
}

// answerAsk() records the answer to a person's task from any session (the
// caller, or `user`), resolves it, and tells the owner of each Issue that
// waits on it, which writes the answer into the Issue's 「已定 / 不做」 section
// (ADR-0064). A key that is not a person's task, does not exist or is
// already resolved is refused.
export function answerAsk(
	key,
	text,
	{
		from = process.env.CODEX_THREAD_ID || "user",
		dir = stateDir(),
		now = new Date(),
		notify = notifyOwner,
	} = {},
) {
	if (!/^human-[A-Za-z0-9._-]+$/.test(String(key ?? "")))
		throw new Error(
			`STATE_ANSWER_KEY_INVALID: ${key} 不是人工事项；只有 human-* 卡点可以答复`,
		);
	const answer = String(text ?? "").trim();
	if (!answer) throw new Error("STATE_ANSWER_EMPTY: 写明答复原文");
	assertRedacted(answer);
	if (!SESSION_ID.test(String(from ?? "")))
		throw new Error(`STATE_ANSWER_FROM_INVALID: ${from}`);
	// A Codex session answers as itself, or records that the user answered
	// (`--from user`); the notice comes from the session either way.
	const self = process.env.CODEX_THREAD_ID;
	if (self && from !== self && from !== "user")
		throw new Error(`STATE_ANSWER_FROM_MISMATCH: 本会话是 ${self}`);
	const sender = self || from;
	const path = blockerPath(dir, key);
	const record = withLock(dir, `blocker-${key}`, () => {
		const current = readJson(path, null);
		if (!current)
			throw new Error(
				`STATE_ANSWER_MISSING: 没有人工事项 ${key}；用 \`state.mjs blocker list\` 查看未解决的 human-*`,
			);
		if (current.status === "resolved")
			throw new Error(
				`STATE_ANSWER_RESOLVED: ${key} 已在 ${current.updatedAt ?? "之前"} 解决，不再记录答复`,
			);
		Object.assign(current, {
			status: "resolved",
			updatedAt: utcNow(now),
			answer: { text: answer, from, at: utcNow(now) },
			conclusion: `${from === "user" ? "用户" : `会话 ${from}`}答复：${answer}`,
		});
		writeAtomic(path, `${JSON.stringify(current, null, 2)}\n`);
		return current;
	});
	const notified = [];
	const errors = [];
	// One notice topic per task, so answers to two tasks of the same Issue do
	// not replace each other; a key too long for a topic is hashed.
	const topic =
		`answer-${key}`.length <= 40
			? `answer-${key}`
			: `answer-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
	for (const issue of record.waiting ?? []) {
		const target = owner(issue, { dir })?.session;
		// The owner answering its own task needs no notice.
		if (!target || target === sender) continue;
		try {
			notify(
				issue,
				`人工事项 ${key} 已由${from === "user" ? "用户" : `会话 ${from} `}答复：${answer}。下一步：按 ADR-0064 当轮把答复写进 #${issue} 正文的「已定 / 不做」一节，再按答复继续推进。`,
				{ from: sender, key: topic, dir, now },
			);
			notified.push({ issue, session: target });
		} catch (error) {
			errors.push(
				`#${issue}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
			);
		}
	}
	return { answered: key, from, notified, errors };
}

const DELIVERY_REVIEW_GUIDANCE =
	"交付接续时按当前授权范围回读 GitHub 的开放状态、原生依赖、有效认领及在途工作。逐项推进已授权且可执行的下一步。实际卡住时记录等待条件、责任方和下一触发，同时继续独立事项。只读、仅列计划、暂停、延期和取消仍按原指令执行。本地清单、空闲、标签和缺少卡点记录都不能作为授权或可执行证据。";

function ownedNoticeIssues(notice, session, owners) {
	return (notice.issues ?? []).filter(
		(issue) => positiveNumber(issue) && owners[issue]?.session === session,
	);
}

const issueRefs = (issues) => issues.map((issue) => `#${issue}`).join("、");

function noticeReviewScope(notices, session, dir) {
	const owners = readOwners({ dir });
	const triggered = [
		...new Set(
			notices.flatMap((notice) => ownedNoticeIssues(notice, session, owners)),
		),
	];
	const other = Object.keys(owners)
		.map(positiveNumber)
		.filter(
			(issue) =>
				issue &&
				owners[issue]?.session === session &&
				!triggered.includes(issue),
		);
	const listed = other.slice(0, 8);
	return triggered.length
		? [
				`本会话通知触发项 ${issueRefs(triggered)}。`,
				`同一负责人其他待核对项 ${issueRefs(listed) || "无"}${other.length > listed.length ? "，其余见本会话任务卡" : ""}。`,
			]
		: [];
}

export function renderNotices(notices, { session, dir = stateDir() } = {}) {
	if (notices.length === 0) return "";
	let scope = [];
	try {
		scope = noticeReviewScope(notices, session, dir);
	} catch {
		// The local owner cache adds context. It cannot prevent delivery.
	}
	return [
		"未读通知（来自巡检 `node scripts/dev-agents/patrol.mjs` 或其他主会话的 `state.mjs notify`，每条只送达一次，同一来源只保留最新一条）：",
		...notices.map((item) => `- ${item.text}`),
		...scope,
		DELIVERY_REVIEW_GUIDANCE,
	].join("\n");
}

// A state set/log atomically replaces the Issue file. Track that write even
// when the displayed status and second-precision timestamps are unchanged.
function issueVersion(dir, issue) {
	const stat = statSync(issuePath(dir, issue), {
		bigint: true,
		throwIfNoEntry: false,
	});
	return stat ? `${stat.ino}:${stat.mtimeNs}` : null;
}

function issueWaitVersions(blockers, issue) {
	// A recorded resolution is also work on this Issue. Comparing versions
	// keeps a resolution already present at delivery from counting again.
	return blockers
		.filter(
			(record) =>
				(record.wait || builtinBlocker(record.key)) &&
				record.waiting?.includes(issue),
		)
		.map((record) =>
			JSON.stringify([
				record.key,
				record.wait,
				record.status,
				record.updatedAt,
				record.registration,
				record.eventRegistration,
				record.checkAt,
			]),
		);
}

function wakeReviewPath(dir, session) {
	noticePath(dir, session);
	return join(dir, "notice-reviews", `${session}.json`);
}

// Only a prompt that matched its own wake marker can arm the first Stop.
// Save identifiers and state versions, never the received notice body.
export function startWakeReview(
	session,
	turn,
	notices,
	{ dir = stateDir() } = {},
) {
	const path = wakeReviewPath(dir, session);
	if (!SESSION_ID.test(turn ?? "") || !notices.length) {
		rmSync(path, { force: true });
		return;
	}
	const owners = readOwners({ dir });
	const blockers = listBlockers({ dir });
	const checks = readEventRows(dir, session);
	const issues = {};
	for (const notice of notices) {
		const check =
			notice.eventTransfer ??
			checks.find((record) => record.id === notice.eventCheckId);
		for (const issue of ownedNoticeIssues(notice, session, owners)) {
			issues[issue] ??= {
				since: ownershipStamp(owners[issue]),
				version: issueVersion(dir, issue),
				waits: issueWaitVersions(blockers, issue),
				notices: [],
			};
			issues[issue].notices.push({
				expiresAt: deliveryIssueExpiry(notice, issue),
				...(check && {
					check: {
						id: check.id,
						key: check.key,
						registration: check.registration,
					},
				}),
			});
		}
	}
	if (Object.keys(issues).length === 0) {
		rmSync(path, { force: true });
		return;
	}
	ensureDir(join(dir, "notice-reviews"));
	writeAtomic(path, JSON.stringify({ turn, issues }));
}

export function finishWakeReview(
	session,
	turn,
	{ dir = stateDir(), now = new Date(), repeated = false } = {},
) {
	const path = wakeReviewPath(dir, session);
	if (!turn || !existsSync(path)) return "";
	const review = withLock(dir, `notice-review-${session}`, () => {
		const record = readJson(path, null);
		if (record?.turn !== turn) return null;
		rmSync(path, { force: true });
		return record;
	});
	if (!review || repeated) return "";
	const owners = readOwners({ dir });
	const blockers = listBlockers({ dir });
	const checks = readEventRows(dir, session);
	const pending = Object.entries(review.issues)
		.filter(([issue, receipt]) => {
			const claim = owners[issue];
			if (claim?.session !== session || ownershipStamp(claim) !== receipt.since)
				return false;
			if (issueVersion(dir, issue) !== receipt.version) return false;
			const number = Number(issue);
			if (
				issueWaitVersions(blockers, number).some(
					(wait) => !receipt.waits.includes(wait),
				)
			)
				return false;
			return receipt.notices.filter(current(now)).some(({ check }) => {
				if (!check) return true;
				if (
					check.id &&
					checks.some((row) => row.id === check.id && row.reviewed?.[issue])
				)
					return false;
				const blocker = blockers.find((record) => record.key === check.key);
				return (
					eventCheckSchedule(blocker)?.registration === check.registration &&
					blocker?.waiting?.includes(number)
				);
			});
		})
		.map(([issue]) => issue);
	if (!pending.length) return "";
	return `本轮还没有处理记录，核对 ${issueRefs(pending)}。${DELIVERY_REVIEW_GUIDANCE}`;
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
	const owned = ownedBy(session, { dir });
	const issues = new Set(owned);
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
	if (lines.length === 0 && owned.length === 0) return "";
	return [
		"任务卡（来自本地状态 `node scripts/dev-agents/state.mjs`，compact 后据此接续）：",
		...(session ? [`- 本会话 ID：${session}`] : []),
		...(owned.length
			? [
					`- 本会话负责的待核对项 ${issueRefs(owned)}。`,
					DELIVERY_REVIEW_GUIDANCE,
				]
			: []),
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
  state.mjs blocker open <pr-<n>|deploy-<目标>|github> --agent <name> [--issue <n>]
  state.mjs blocker open deploy-production --agent releaser --failure-attempt <run>/<attempt> --failure-window <开始>/<结束> [--expect-registration <登记标识>]
                                                            开始排查或登记在等内置卡点，等待条件由 key 决定；磁盘不作为卡点，由巡检清理
  state.mjs blocker open <key> --agent <name> --issue <n> --wait <pr:<n>|deployed:<目标>:<PR>|issue:<n>|blocker:<key>|event> [--conclusion <在等什么>] [--check-at <带时区的 ISO 时间>]
                                                            其余卡点必须声明一个等待条件；pr 只指本仓库的 PR，其他仓库的 PR 用 event；
                                                            event 要写 --conclusion，到复查时间（缺省 24 小时后）巡检叫回负责会话
  state.mjs blocker open human-<n> --agent <name> --issue <n> --who user|<外部方> --action "<一句请求，80 字以内>" --reason <irreversible|identity|scope|external>
            --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>"
            --reversible yes|no [--deadline <带时区的 ISO 时间>|none] [--check-at <带时区的 ISO 时间>]
                                                            登记人工事项（ADR-0064）；只有这四种原因可以等人，巡检会推送给用户，并在复查时间叫回负责会话。
                                                            可回退时答复期限缺省 24 小时；不可回退、身份动作和不可逆操作没有期限
  state.mjs blocker update <key> <located|waiting|resolved> [--conclusion <text>]
  state.mjs blocker update deploy-production <located|waiting|resolved> --failure-attempt <run>/<attempt> --expect-registration <登记标识> [--success-started-at <成功写入的开始时间>] [--conclusion <text>]
  state.mjs blocker list
  state.mjs answer <human-key> <答复> [--from <本会话 ID>|user]
                                                            在任意会话记下人工事项的答复（答复原文与来源，缺省取 CODEX_THREAD_ID，
                                                            不在 Codex 会话里为 user），把它标为 resolved，并通知等它的 Issue 的负责会话
  state.mjs notify <issue> <text> [--from <本会话 ID>] [--key <话题>] [--ttl <小时>]
                                                            把消息交给该 Issue 的负责会话（代替会话间消息工具；默认取 CODEX_THREAD_ID）。
                                                            同一发送方关于同一 Issue（和话题）只保留最新一条，内容写当前完整状态；
                                                            缺省 ${NOTIFY_TTL_HOURS} 小时过期；负责会话停着时只排一条不带内容的唤醒
  state.mjs inbox [--session <id>]                          列出该会话未读、未过期的通知（不标记已读；默认取 CODEX_THREAD_ID）`;

function option(args, name) {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	args.splice(index, 2);
	return value;
}

// claimUncached() reads the §5.3 claim of an Issue the cache does not know,
// once, and caches the claimed session, so an Issue handed over only on
// GitHub has an owner for `owner` and `notify`. The patrol reconciles the
// entry every round after that.
export async function claimUncached(
	value,
	{ dir = stateDir(), read = readClaim } = {},
) {
	const number = issueNumber(value);
	if (owner(number, { dir })) return null;
	const claim = await read(number, { dir });
	if (!claim?.open || claim.complete !== true || !claim.claim) return null;
	return own(number, claim.claim, { dir }).owner;
}

async function readClaim(number, { dir }) {
	const { issueClaims, readIssues } = await import("./patrol.mjs");
	const read = issueClaims(readIssues([number], { dir })).get(number);
	if (read?.error) throw new Error(read.error);
	return read;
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
	"--recommend",
	"--if-not",
	"--workaround",
	"--reversible",
	"--deadline",
	"--from",
	"--wait",
	"--check-at",
	"--failure-attempt",
	"--failure-window",
	"--expect-registration",
	"--success-started-at",
];

// checkBlockerOptions() reads a blocker command line in its own
// order (#5344): an option given twice, or followed by nothing or by another
// option, is refused, since the first one would otherwise win silently or a
// later word would be taken as the value. Other commands keep their parsing.
function checkBlockerOptions(argv) {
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
	if (positional[0] === "blocker" && ["open", "update"].includes(positional[1]))
		checkBlockerOptions(argv);
	const agent = option(args, "--agent");
	const session = option(args, "--session");
	const cwd = option(args, "--cwd");
	const issue = option(args, "--issue");
	const conclusion = option(args, "--conclusion");
	const failureAttempt = option(args, "--failure-attempt");
	const failureWindow = option(args, "--failure-window");
	const expectRegistration = option(args, "--expect-registration");
	const successStartedAt = option(args, "--success-started-at");
	const ask = {
		who: option(args, "--who"),
		action: option(args, "--action"),
		reason: option(args, "--reason"),
		recommend: option(args, "--recommend"),
		ifNot: option(args, "--if-not"),
		workaround: option(args, "--workaround"),
		reversible: option(args, "--reversible"),
		deadline: option(args, "--deadline"),
	};
	const from = option(args, "--from");
	const topic = option(args, "--key");
	const ttl = option(args, "--ttl");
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
					failureAttempt,
					failureWindow,
					expectRegistration,
				}),
			),
		);
	else if (command === "blocker" && params[0] === "update") {
		out(
			JSON.stringify(
				updateBlocker(params[1], {
					status: params[2],
					resolvedBySession: process.env.CODEX_THREAD_ID,
					conclusion,
					failureAttempt,
					expectRegistration,
					successStartedAt,
				}),
			),
		);
	} else if (command === "blocker" && params[0] === "list")
		out(JSON.stringify(listBlockers(), null, 2));
	else if (command === "answer")
		out(
			JSON.stringify(
				answerAsk(params[0], params.slice(1).join(" "), {
					...(from ? { from } : {}),
				}),
			),
		);
	else if (command === "notify")
		out(
			JSON.stringify(
				notifyOwner(params[0], params.slice(1).join(" "), {
					...(from ? { from } : {}),
					...(topic !== undefined ? { key: topic } : {}),
					...(ttl !== undefined ? { ttl } : {}),
				}),
			),
		);
	else if (command === "inbox") {
		const target = session ?? process.env.CODEX_THREAD_ID;
		if (!target)
			throw new Error(
				"STATE_SESSION_REQUIRED: inbox 需要 --session <id>，或在 Codex 会话里运行",
			);
		out(JSON.stringify(peekNotices(target), null, 2));
	} else {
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
	// `owner <n>` and `notify <n> …` first look up an Issue the cache lacks. The
	// lookup runs after this module has loaded, since patrol.mjs imports it.
	const [command, number] = process.argv.slice(2);
	const lookup =
		["owner", "notify"].includes(command) && /^#?\d+$/.test(number ?? "")
			? claimUncached(number).catch((error) =>
					console.error(
						`STATE_CLAIM_READ_FAILED: #${number.replace(/^#/, "")} 的 §5.3 认领没有读到：${
							String(error instanceof Error ? error.message : error).split(
								"\n",
							)[0]
						}`,
					),
				)
			: Promise.resolve();
	lookup.then(() => {
		try {
			process.exitCode = main();
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	});
}
