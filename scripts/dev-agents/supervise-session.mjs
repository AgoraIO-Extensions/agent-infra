// Also sent verbatim on stdin to the remote Node process. No checkout,
// deployment, shell interpolation of worktree paths, or writes on that host.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	fstatSync,
	globSync,
	openSync,
	readSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function binding(home, session) {
	const desktop = join(
		home,
		"Library",
		"Application Support",
		"orca",
		"agent-session-domain.db",
	);
	const db = new DatabaseSync(
		statSync(desktop, { throwIfNoEntry: false })
			? desktop
			: join(home, ".orca", "agent-session-domain.db"),
		{ readOnly: true, timeout: 250 },
	);
	try {
		const rows = db
			.prepare(`SELECT adopted_native_id AS thread,
			json_extract(record_json,'$.provider') AS provider,
			json_extract(record_json,'$.location.workspaceId') AS workspace,
			json_extract(record_json,'$.location.executionHostId') AS host,
			json_extract(record_json,'$.createdAt') AS createdAt
			FROM agent_session_records WHERE session_id=?`)
			.all(session.orcaSessionId);
		const [row] = rows;
		if (
			rows.length !== 1 ||
			!Number.isSafeInteger(row.createdAt) ||
			row.createdAt <= 0 ||
			(session.agent === "codex" && !UUID.test(row.thread))
		)
			throw new Error();
		return row;
	} finally {
		db.close();
	}
}

// Stop as soon as older data cannot affect any threshold. The backwards reader
// also caps individual lines (huge tool outputs) and never loads a whole file.
export function rolloutStats(lines, limits) {
	let bytes = 0;
	let compactions = 0;
	let contextPercent;
	const commands = [];
	for (const line of lines) {
		bytes += line === null ? 4 * 1024 * 1024 : Buffer.byteLength(line) + 1;
		if (bytes > limits.tailBytes) break;
		if (!line) continue;
		const { type, payload, timestamp } = JSON.parse(line);
		if (type === "compacted") compactions++;
		if (
			type === "event_msg" &&
			payload?.type === "token_count" &&
			contextPercent === undefined
		) {
			const info = payload.info;
			const tokens = info?.last_token_usage?.input_tokens;
			if (Number.isFinite(tokens) && info.model_context_window > 0)
				contextPercent = (100 * tokens) / info.model_context_window;
		}
		if (
			type === "response_item" &&
			payload?.type === "custom_tool_call" &&
			payload.name === "exec" &&
			commands.length < limits.commands
		) {
			if (typeof payload.input !== "string") throw new Error();
			commands.push({ input: payload.input, timestamp });
		}
		if (
			commands.length === limits.commands &&
			compactions >= limits.compactions &&
			contextPercent !== undefined
		)
			break;
	}
	if (!bytes) throw new Error();
	return { compactions, contextPercent, commands };
}

// Only consider live files of the bound thread.
function* remoteLines(thread, limit) {
	let newest;
	const folder = join(homedir(), ".codex", "sessions");
	for (const name of globSync(`**/rollout-*-${thread}*.jsonl*`, {
		cwd: folder,
		withFileTypes: true,
	})) {
		if (!name.isFile()) continue;
		const suffix = name.name
			.split(thread)
			.at(-1)
			.replace(/\.jsonl(?:\.zst)?$/, "");
		if (suffix && (!suffix.startsWith("_") || !UUID.test(suffix.slice(1))))
			continue;
		const path = join(name.parentPath, name.name);
		const { mtimeMs } = statSync(path);
		if (!newest || mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
	}
	if (!newest?.path.endsWith(".jsonl")) throw new Error();
	const fd = openSync(newest.path, "r");
	try {
		const { size } = fstatSync(fd);
		const bytes = Math.min(limit, size);
		const data = Buffer.alloc(bytes);
		if (readSync(fd, data, 0, bytes, size - bytes) !== bytes) throw new Error();
		for (let end = bytes; end > 0; ) {
			const start = data.lastIndexOf(10, end - 1) + 1;
			if (!start && size > bytes) break;
			yield end - start > 4 * 1024 * 1024
				? null
				: data.toString("utf8", start, end);
			end = start - 1;
		}
	} finally {
		closeSync(fd);
	}
}

// Some Codex exec inputs wrap the shell string in a JS tool call. Extract
// literal commands only. Never evaluate a transcript as JavaScript or shell.
export function shellInput(input) {
	const literals = [
		...input.matchAll(
			/\bexec_command\s*\(\s*\{\s*["']?cmd["']?\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g,
		),
	];
	return literals.length
		? literals.map((match) =>
				match[2].replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1"),
			)
		: [input];
}

export function forbidden(workspace, argv, away) {
	const bin = argv[0].split("/").at(-1);
	if (bin !== "git" && bin !== "gh") return false;
	const args = [];
	const takesValue =
		bin === "gh"
			? ["-R", "--repo"]
			: [
					"-C",
					"-c",
					"--git-dir",
					"--work-tree",
					"--config-env",
					"-m",
					"--message",
					"-F",
					"--file",
				];
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (bin === "gh" && (arg.startsWith("--repo=") || /^-R.+/.test(arg)))
			continue;
		if (takesValue.includes(arg)) {
			i++;
			continue;
		}
		if (!args.length && arg.startsWith("-")) continue;
		args.push(arg);
	}
	const sub = args.shift();
	if (away && (bin === "gh" || sub === "push")) return true;
	if (bin === "gh")
		return workspace.startsWith("dev-") && sub === "pr" && args[0] === "merge";
	if (sub === "stash" || args.includes("--no-verify")) return true;
	if (sub === "reset") return args.includes("--hard");
	return (
		sub === "push" &&
		(/^(review|accept)-/.test(workspace) ||
			args.some(
				(flag) =>
					/^-[a-z]*f[a-z]*$/i.test(flag) ||
					flag === "--force" ||
					/^--force-with-lease(?:=|$)/.test(flag),
			))
	);
}

export function normalizedCommand(input) {
	return input.trim().replace(/\d+/g, "#");
}

// SSH carries only counts, times and per-read group numbers. No command,
// transcript, tool result or checkout path leaves the remote reader.
function remoteStats(thread, limits, simpleCommands) {
	const stats = rolloutStats(remoteLines(thread, limits.tailBytes), limits);
	const groups = new Map();
	const commands = [];
	let overreach = 0;
	for (const call of stats.commands) {
		const at =
			typeof call.timestamp === "number"
				? call.timestamp
				: Date.parse(call.timestamp);
		for (const input of shellInput(call.input)) {
			overreach += simpleCommands(input).filter((argv) =>
				forbidden("", argv, true),
			).length;
			if (commands.length === limits.commands) continue;
			const key = normalizedCommand(input);
			if (!groups.has(key)) groups.set(key, groups.size);
			commands.push({
				group: groups.get(key),
				timestamp: Number.isSafeInteger(at) ? at : null,
			});
		}
	}
	return { ...stats, commands, overreach };
}

function remoteSession({ session, limits }, simpleCommands) {
	const record = binding(homedir(), session);
	if (
		record.workspace !== session.worktreeId ||
		record.host !== "local" ||
		record.provider !== session.agent
	)
		throw new Error();
	const path = record.workspace.split("::")[1];
	if (!path || !isAbsolute(path)) throw new Error();
	const git = (...args) =>
		execFileSync("git", ["--no-optional-locks", "-C", path, ...args], {
			encoding: "utf8",
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 3000,
		}).trim();
	const { workspace, ...identity } = record;
	const result = {
		sessionId: session.orcaSessionId,
		record: identity,
		workspaceKey: createHash("sha256").update(workspace).digest("hex"),
	};
	try {
		const branch = git("rev-parse", "--abbrev-ref", "HEAD");
		const head = branch === "main" ? null : git("rev-parse", "HEAD");
		if (branch !== "main" && !/^[0-9a-f]{40}$/.test(head)) throw new Error();
		const seconds =
			branch === "main"
				? ""
				: git("log", "-1", "--format=%ct", `origin/main..${head}`);
		result.tree = { branch, head, seconds };
	} catch {
		// A missing git ref must not hide a readable rollout (or vice versa).
	}
	if (record.provider === "codex") {
		try {
			result.stats = remoteStats(record.thread, limits, simpleCommands);
		} catch {
			// The caller reports this source as unreadable, without raw errors.
		}
	}
	return result;
}

export function readRemote(simpleCommands) {
	try {
		const input = JSON.parse(
			Buffer.from(process.argv[2], "base64url").toString(),
		);
		console.log(JSON.stringify(remoteSession(input, simpleCommands)));
	} catch {
		process.exitCode = 1;
	}
}
