import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	ASK_REASONS,
	addNotice,
	assertRedacted,
	peekNotices,
	readPatrolHumanOccurrences,
	validAsk,
	withLock,
} from "./state.mjs";

const hash = (value) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
const topic = (id) => `personal|orca|${hash(id)}`;
const read = (path) => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
};
const askKey = /^human-[a-z0-9._-]{1,75}$/;
export const validActionId = (value) =>
	typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,80}$/u.test(value);
const patrolHeader = /^agent-infra 巡检(?:（[^）\r\n]+）)?需要你处理：?\r?\n/u;

// A summary can quote an outdated request. Render only the current task, never
// the surrounding status report or a command copied from the original message.
function human(dir, key, now) {
	if (!askKey.test(key)) return null;
	const row = read(join(dir, "blockers", `${key}.json`));
	if (
		row?.key !== key ||
		row.status !== "waiting" ||
		row.wait?.kind !== "person" ||
		row.answer
	)
		return null;
	const ask = validAsk(row.ask);
	if (!ask || !row.claimedAt) throw Error("待办记录不完整，请核对本地人工事项");
	const own = ask.who === "user";
	if (
		own &&
		ask.reversible &&
		ask.deadline &&
		Date.parse(ask.deadline) <= now.getTime()
	)
		return null;
	const issues = (row.waiting || [])
		.filter(Number.isSafeInteger)
		.map((n) => `#${n}`)
		.join("、");
	const request = own
		? ask.action
		: `请联系${ask.who}，协助落实以下事项。${ask.action}`;
	const deadline = ask.deadline ? `期限 ${ask.deadline}` : "无答复期限";
	const body = [
		[issues, key, request].filter(Boolean).join(" "),
		`原因 ${ASK_REASONS[ask.reason]}`,
		`建议 ${ask.recommend}`,
		`未处理的影响 ${ask.ifNot}`,
		[
			ask.reversible ? "可回退" : "不可回退",
			deadline,
			"可在对话中提及编号答复",
		].join(" · "),
	].join("\n");
	const state = hash([
		row.claimedAt,
		ask.reason,
		ask.who,
		ask.action.replace(/\s+/gu, " "),
		ask.reversible,
		ask.deadline,
	]);
	return {
		key: topic(key),
		state,
		body,
		expiresAt: (own && ask.deadline) || undefined,
	};
}

// These findings have no human-* record. Patrol already tracks each incident
// through recovery and recurrence. An informational finding has no such route.
function incident(line, occurrences) {
	let id;
	let finding;
	if (
		/^需要你：(?:确认磁盘清理清单里剩下的项能否删除|查看巡检的磁盘清理为何失败)（/u.test(
			line,
		)
	)
		id = finding = "disk";
	else if (line.startsWith("需要你：让停着的会话收到唤醒（")) {
		id = "resume";
		finding = "codex-wake";
	} else if (
		line.startsWith("GitHub：gh 返回 401") &&
		line.includes("由用户执行")
	) {
		id = "github-login";
		finding = "github";
	} else if (
		line.startsWith("Codex Desktop：") &&
		line.includes("由用户确认来源")
	) {
		id = "desktop";
		finding = "codex-bridge";
	} else if (/^会话 [\w.:-]+：已失效，.*由用户在一个主会话中/u.test(line)) {
		id = line.split("：")[0];
		finding = `takeover-${id.slice("会话 ".length)}`;
	}
	if (!id) return null;
	const key = `human|${finding}`;
	const occurrence = occurrences[key]?.id;
	return {
		key: topic(`patrol/${id}`),
		state: hash(occurrence ?? line),
		body: line,
		track: occurrence !== undefined,
		patrolOccurrence: occurrence ? { key, id: occurrence } : undefined,
	};
}

export function selectActions(text, { dir, now, action }) {
	if (action !== undefined) {
		if (!validActionId(action)) throw Error("待办编号格式无效");
		if (action.startsWith("human-"))
			return [human(dir, action, now)].filter(Boolean);
		// A one-off, non-blocking task (e.g. participation in a field check).
		// The sender supplies a stable ID per request, independent of wording.
		if (/^需要你[：:]\s*(?:无需|不用|不必|没有待办|0\s*项)/u.test(text))
			return [];
		if (!/^需要你[：:]\s*\S/u.test(text))
			throw Error("本人操作请用“需要你：”开头，只写该项操作、地点、期限和风险");
		return [{ key: topic(action), state: hash(action), body: text }];
	}
	if (!patrolHeader.test(text)) return [];
	const occurrences = readPatrolHumanOccurrences(dir);
	const entries = new Map();
	for (const raw of text.replace(patrolHeader, "").split(/\r?\n-\s+/u)) {
		const line = raw.replace(/^-\s+/u, "").trim();
		const finding = incident(line.split(/\r?\n/u, 1)[0], occurrences);
		if (finding) {
			entries.set(finding.key, finding);
			continue;
		}
		// A bare issue number or mention of a blocker is not a request.
		for (const match of line.matchAll(
			/\bkey\s*[：:]\s*[`"]?(human-[a-z0-9._-]{1,75})(?![a-zA-Z0-9._-])/gu,
		)) {
			const item = human(dir, match[1], now);
			if (item) entries.set(item.key, item);
		}
	}
	return [...entries.values()];
}

const receipts = (dir) => join(dir, "orca-mobile", "action-receipts.json");
const previous = (dir) => read(receipts(dir)) ?? {};
const known = (seen, item) =>
	item.track !== false && seen[item.key]?.state === item.state;
export function heldCount(dir) {
	return Object.values(previous(dir)).filter((x) => x.pending && x.held).length;
}
export function unseen(items, dir) {
	if (!items.length) return [];
	const seen = previous(dir);
	return items.filter((item) => !known(seen, item) || seen[item.key].pending);
}

// Hold this lock only around local receipt/inbox changes, never the Orca CLI.
// The receipt file stores hashes only. A pending item can retry the wake while
// unread, and a hook that consumed it during an outage must not see it twice.
function change(dir, fn) {
	const path = receipts(dir);
	mkdirSync(join(dir, "orca-mobile"), { recursive: true, mode: 0o700 });
	return withLock(dir, "orca-action-receipts", () => {
		const seen = previous(dir);
		const result = fn(seen);
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify(seen, null, 2)}\n`, { mode: 0o600 });
		renameSync(temp, path);
		return result;
	});
}
export function enqueue(items, { thread, dir, now, prefix }) {
	for (const item of items) assertRedacted(item.body);
	return change(dir, (seen) => {
		const current = peekNotices(thread, { dir, now });
		const batch = [];
		let unread = current.length;
		for (const item of items) {
			const { key, state, body, expiresAt, patrolOccurrence } = item;
			const waiting = current.find((n) => n.key === key && n.state === state);
			// The one-time recovery set aside unconfirmed historic actions before
			// restoring this inbox. Only a fresh request from their source can
			// queue the current wording. Never replay a saved message body.
			if (
				known(seen, item) &&
				(!seen[key].pending || (!waiting && !seen[key].held))
			) {
				seen[key] = { state };
				continue;
			}
			const text = `${prefix}\n${body}`;
			if (waiting?.text !== text) {
				const remaining = addNotice(
					thread,
					{ key, state, expiresAt, text, patrolOccurrence },
					{ dir, now, replaceUnread: Boolean(waiting) },
				);
				if (remaining === null) {
					if (item.track !== false) seen[key] = { state };
					continue;
				}
				unread = remaining;
			}
			if (item.track !== false) seen[key] = { state, pending: true };
			batch.push(item);
		}
		return { batch, unread };
	});
}
export function acknowledge(items, dir) {
	change(dir, (seen) => {
		for (const item of items)
			if (known(seen, item)) seen[item.key] = { state: item.state };
	});
}
