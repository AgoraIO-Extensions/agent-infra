// Only for the designated personal inbox. The general patrol wake policy
// still requires an open pane. No changes to Orca or the repository adapter.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { orcaWake } from "./orca-wake.mjs";

const cli = "/Applications/Orca.app/Contents/Resources/bin/orca";
const store = join(
	homedir(),
	"Library/Application Support/orca/agent-session-domain.db",
);

function localWorkspace(database, thread, chatId) {
	let db;
	try {
		const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
		db = new DatabaseSync(database, { readOnly: true, timeout: 250 });
		const row = db
			.prepare(`SELECT
      json_extract(record_json, '$.location.workspaceId') AS workspace
      FROM agent_session_records WHERE session_id = ? AND adopted_native_id = ?
      AND json_extract(record_json, '$.location.executionHostId') = 'local'
      AND json_extract(record_json, '$.location.workspaceKind') = 'git-worktree'`)
			.get(chatId, thread);
		return row?.workspace;
	} catch {
		return undefined;
	} finally {
		db?.close();
	}
}

function response(result) {
	if (!result || result.error || result.signal) return null;
	try {
		return JSON.parse(result.stdout);
	} catch {
		return null;
	}
}

function matchesPath(path) {
	try {
		return realpathSync(path) === path;
	} catch {
		return false;
	}
}

export function receiver({
	thread,
	chatId,
	workspaceId,
	bin = cli,
	database = store,
	spawn = spawnSync,
	timeout = 8000,
}) {
	let status = "unverified";
	let lookup;
	let shown;
	let options;
	let wrongAddress;
	// Observe the existing read-only lookups. Never alter their responses, and
	// never issue a second lookup to guess the outcome of a failed command.
	const adapter = orcaWake({
		bin,
		database,
		timeout,
		spawn(program, args, opts) {
			const result = spawn(program, args, opts);
			if (args[0] === "agent" && args[1] === "show") {
				if (args[2] === thread) lookup = result;
				if (args[2].startsWith("orca_session_id:")) {
					wrongAddress = args[2] !== `orca_session_id:${chatId}`;
					if (!wrongAddress) {
						shown = result;
						options = opts;
					}
				}
			}
			return result;
		},
	});
	const sameWorkspace = () =>
		localWorkspace(database, thread, chatId) === workspaceId;
	const bound = (id, target) =>
		!wrongAddress &&
		id === thread &&
		target.chatId === chatId &&
		adapter.stillBound(id, target) &&
		sameWorkspace();
	const unavailable = (reason) => {
		status = reason;
		return null;
	};
	const locate = (id) => {
		lookup = shown = options = undefined;
		wrongAddress = false;
		if (id !== thread) return unavailable("binding-unverified");
		const open = adapter.locate(id);
		if (open) {
			if (!bound(id, open)) return unavailable("binding-unverified");
			status = "open";
			return open;
		}
		const first = response(lookup);
		const second = response(shown);
		if (
			!first ||
			(shown && !second) ||
			[first, second].some((x) =>
				["runtime_timeout", "runtime_unavailable"].includes(x?.error?.code),
			)
		)
			return unavailable("runtime-unreachable");

		// The adapter issues the second show only after resolving the provider ID
		// to this exact chat in a verified local runtime. A closed chat has zero
		// places. A missing, ambiguous, remote or invalid pane must never qualify.
		const runtime = first._meta?.runtimeId;
		const chat = second?.result;
		if (
			lookup?.status !== 1 ||
			first.ok !== false ||
			first.error?.code !== "agent_provider_id" ||
			first.error?.data?.effectsApplied !== false ||
			!runtime ||
			shown?.status !== 0 ||
			second?.ok !== true ||
			second._meta?.runtimeId !== runtime ||
			chat?.kind !== "chat" ||
			chat.orcaSessionId !== chatId ||
			!Array.isArray(chat.places) ||
			chat.places.length !== 0 ||
			!bound(id, { chatId })
		)
			return unavailable("chat-unverified");

		const worktree = spawn(
			bin,
			[
				"worktree",
				"show",
				"--worktree",
				`id:${workspaceId}`,
				"--environment",
				"local",
				"--json",
			],
			options,
		);
		const answer = response(worktree);
		const w = answer?.result?.worktree;
		if (
			worktree.status === 1 &&
			answer?.ok === false &&
			answer._meta?.runtimeId === runtime &&
			answer.error?.code === "selector_not_found"
		)
			return unavailable("workspace-missing");
		if (
			worktree.error ||
			worktree.signal ||
			worktree.status !== 0 ||
			answer?.ok !== true ||
			answer._meta?.runtimeId !== runtime ||
			w?.id !== workspaceId ||
			w.hostId !== "local" ||
			w.isArchived !== false ||
			`${w.repoId}::${w.path}` !== workspaceId ||
			!matchesPath(w.path) ||
			!bound(id, { chatId })
		)
			return unavailable("workspace-unverified");
		status = "closed-ready";
		return { chatId, runtime, thread, working: false, closed: true };
	};
	return {
		locate,
		stillBound: bound,
		status: () => status,
		send(target, prompt) {
			if (!bound(target.thread, target)) return { state: "not-started" };
			// agent send targets the persistent chat, not the pane. Preserve the
			// existing request ID, runtime, fence and post-send binding checks.
			return adapter.send(target, prompt);
		},
	};
}
