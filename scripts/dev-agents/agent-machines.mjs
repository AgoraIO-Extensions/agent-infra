// Shared precheck input. No titles, paths or raw agent rows cross this boundary.
import { isDeepStrictEqual } from "node:util";
import { bindSessions, identityKey, remote } from "./agent-binding.mjs";
import { ownership, sessionKey } from "./agent-ownership.mjs";
import { parseWorktrees } from "./cleanup.mjs";
import { UUID } from "./state.mjs";

export const targets = ["local", remote];
const validId = (s) => typeof s === "string" && s.length > 0;
const unique = (a) =>
	Array.isArray(a) && a.every(validId) && new Set(a).size === a.length;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const digest = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const states = ["working", "blocked", "waiting", "done", "unknown"];
const numberOrNull = (n) => (positive(n) ? n : null);
const bot = "独立评审";

// --environment selects the runtime. Its internal executing host is "local"
// for BOTH environments. Only a positively identified other omission is safe.
export function validHostScope(scope) {
	if (
		!scope ||
		Array.isArray(scope) ||
		!unique(scope.hostIds) ||
		!scope.hostIds.includes("local") ||
		!unique(scope.omittedHostIds) ||
		scope.omittedHostIds.some((h) => scope.hostIds.includes(h))
	)
		return false;
	if (scope.omittedHostSelectors === undefined) return true;
	return (
		Array.isArray(scope.omittedHostSelectors) &&
		scope.omittedHostSelectors.every((selector) => {
			const id = selector?.hostId ?? selector?.id;
			return (
				validId(id) &&
				id !== "local" &&
				scope.omittedHostIds.includes(id) &&
				(!selector.hostId || !selector.id || selector.hostId === selector.id)
			);
		})
	);
}

function role(name) {
	const dev = /^dev-([1-9]\d*)\b/.exec(name);
	if (dev && positive(+dev[1])) return dev[0];
	if (/^review-[1-9]\d*$/.test(name)) return name;
	if (
		/^(?:accept|release)-v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/.test(name) &&
		name.length <= 125
	)
		return name;
	return /^(dev|review|release|accept)-/.exec(name)?.[0] ?? "";
}

export function identity(s) {
	if (s.ambiguous || s.bindingError) return null;
	if (s.agent === "kiro") return `kiro-${s.orcaSessionId}`;
	return s.agent === "codex" ? s.thread : null;
}

function project(host, row, lookup) {
	const { hostId, orcaSessionId, worktreeId, workspace } = row;
	const agent = ["kiro", "codex", "dsh"].includes(row.agent)
		? row.agent
		: "other";
	const folder = worktreeId.startsWith("folder:");
	const delimiter = worktreeId.indexOf("::");
	const path = delimiter > 0 ? worktreeId.slice(delimiter + 2) : null;
	const project =
		row.repo === "agent-infra" ||
		(!row.repo && host === "local" && path?.startsWith("/") && lookup(path));
	const chat = row.kind === "chat";
	return {
		host,
		hostId,
		orcaSessionId,
		key: sessionKey(host, orcaSessionId),
		agent,
		state: states.includes(row.state) ? row.state : "unknown",
		workspace: project ? role(workspace) : "",
		workspaceKey: identityKey(worktreeId),
		pathKey: path?.startsWith("/") ? identityKey(path) : null,
		folder,
		project: !!project,
		inScope: !!(project || (folder && host === "local" && !row.repo)),
		reviewChat:
			host === "local" && workspace === bot && chat && agent === "dsh",
		namedIssue: numberOrNull(
			Number(/\bIssue\s*#(\d+)\b/i.exec(row.title ?? "")?.[1]),
		),
		namedPr: numberOrNull(
			Number(/\bPR\s*#(\d+)\b/i.exec(row.title ?? "")?.[1]),
		),
		createdAt: agent === "codex" ? null : numberOrNull(row.createdAt),
		thread: null,
		bindingError: null,
		ambiguous: false,
	};
}

function list(host, run, cli) {
	const source = { ok: true, uncertain: [], sessions: [], batch: [] };
	const index = new Map();
	let paths;
	const lookup = (path) => {
		if (!paths) {
			paths = new Set();
			try {
				for (const tree of parseWorktrees(
					run("git", ["worktree", "list", "--porcelain"]),
				))
					paths.add(tree.path);
			} catch {
				source.ok = false;
			}
		}
		return paths.has(path);
	};
	try {
		const response = JSON.parse(
			run(cli, ["agent", "list", "--environment", host, "--json"]),
		);
		const result = response?.result;
		if (response.ok !== true || !Array.isArray(result?.agents))
			throw new Error();
		if (
			!validHostScope(result.hostScope) ||
			result.truncated ||
			response.truncated ||
			result.nextCursor
		)
			source.ok = false;
		for (const row of result.agents) {
			if (
				row?.hostId !== "local" ||
				!validId(row.orcaSessionId) ||
				!UUID.test(row.orcaSessionId) ||
				!validId(row.agent) ||
				!validId(row.worktreeId) ||
				!validId(row.workspace)
			) {
				source.ok = false;
				if (
					row?.repo === "agent-infra" &&
					typeof row.workspace === "string" &&
					role(row.workspace)
				)
					source.uncertain.push(role(row.workspace));
				continue;
			}
			const session = project(host, row, lookup);
			const prior = index.get(session.key);
			if (prior) {
				prior.ambiguous = true;
				source.ok = false;
				if (session.workspace) source.uncertain.push(session.workspace);
				continue;
			}
			index.set(session.key, session);
			source.sessions.push(session);
		}
	} catch {
		source.ok = false;
	}
	return source;
}

export function readMachines(run, cli, home, previous, projection) {
	const sources = Object.fromEntries(
		targets.map((host) => [host, list(host, run, cli)]),
	);
	const seen = new Map();
	for (const source of Object.values(sources))
		for (const session of source.sessions) {
			const prior = seen.get(session.orcaSessionId);
			if (prior) {
				prior.ambiguous = true;
				session.ambiguous = true;
			}
			seen.set(session.orcaSessionId, session);
		}
	for (const [host, source] of Object.entries(sources)) {
		source.batch = source.sessions
			.filter((s) => s.inScope && s.agent === "codex" && !s.ambiguous)
			.map((s) => s.orcaSessionId);
		bindSessions(host, source.sessions, run, home);
		if (!source.ok) {
			const old =
				previous?.workspaces?.[host] ??
				previous?.lanes?.workspaces?.[host] ??
				[];
			source.uncertain = [
				...new Set([...source.uncertain, ...old.map(role).filter(Boolean)]),
			];
		}
	}
	// A native thread must point back to a single execution session.
	// Keep all workspace occupants, but never open either history on ambiguity.
	const byThread = new Map();
	for (const source of Object.values(sources))
		for (const session of source.sessions) {
			if (!session.thread) continue;
			const prior = byThread.get(session.thread);
			if (!prior) byThread.set(session.thread, session);
			else
				for (const row of [prior, session]) {
					row.bindingError = "orca-binding";
					row.thread = null;
					row.createdAt = null;
				}
		}
	return { sources, projection };
}

export function machineLanes({ sources, projection }) {
	const hosts = {};
	const workspaces = {};
	const sessions = [];
	const unreadableHosts = [];
	const coordinatorSessions = new Set();
	const coordinatorWorkers = new Set();
	const external = new Set();
	const chats = [];
	const held = [];
	for (const host of targets) {
		const source = sources[host];
		const active = [];
		for (const s of source.sessions) {
			sessions.push(s);
			if (s.reviewChat && !s.ambiguous) chats.push(s.orcaSessionId);
			if (s.state !== "done" && s.workspace && !s.workspace.endsWith("-"))
				active.push(s.workspace);
			const owner = ownership(s, projection);
			if (owner === "chat") coordinatorSessions.add(s.key);
			if (owner === "worker") coordinatorWorkers.add(s.key);
			if (owner === "external") external.add(s.key);
		}
		workspaces[host] = [...active, ...source.uncertain];
		if (source.ok)
			hosts[host] = {
				developers: active.filter((w) => w.startsWith("dev-")).length,
			};
		else {
			unreadableHosts.push(host);
			held.push({ item: host, reason: "agents-unreadable" });
		}
	}
	return {
		hosts,
		workspaces,
		sessions,
		unreadableHosts,
		held,
		chats: sources.local.ok ? chats : null,
		coordinatorSessions,
		coordinatorWorkers,
		external,
		owners: new Set(Object.values(workspaces).flat()),
		folders: projection?.folders ?? null,
	};
}

function validSession(s, host) {
	return (
		s.host === host &&
		s.hostId === "local" &&
		UUID.test(s.orcaSessionId) &&
		s.key === sessionKey(host, s.orcaSessionId) &&
		["codex", "kiro", "dsh", "other"].includes(s.agent) &&
		states.includes(s.state) &&
		digest(s.workspaceKey) &&
		(s.pathKey === null || digest(s.pathKey)) &&
		typeof s.workspace === "string" &&
		role(s.workspace) === s.workspace &&
		[s.project, s.inScope, s.folder, s.reviewChat, s.ambiguous].every(
			(v) => typeof v === "boolean",
		) &&
		(!s.project || s.inScope) &&
		(!s.inScope || s.project || s.folder) &&
		[s.namedIssue, s.namedPr, s.createdAt].every(
			(v) => v === null || positive(v),
		) &&
		(s.agent === "codex" && s.inScope && !s.ambiguous
			? s.bindingError === null
				? UUID.test(s.thread) && positive(s.createdAt)
				: ["orca-db", "orca-binding"].includes(s.bindingError) &&
					s.thread === null
			: s.thread === null && s.bindingError === null)
	);
}

export function validMachineInput(machine) {
	if (
		!isDeepStrictEqual(Object.keys(machine.sources).sort(), [...targets].sort())
	)
		return false;
	const ids = new Map();
	const threads = new Set();
	for (const host of targets) {
		const { ok, batch, sessions, uncertain } = machine.sources[host];
		if (
			typeof ok !== "boolean" ||
			!Array.isArray(sessions) ||
			!Array.isArray(uncertain) ||
			!uncertain.every((w) => validId(w) && role(w) === w) ||
			(ok && uncertain.length)
		)
			return false;
		const keys = new Set();
		for (const s of sessions) {
			if (!validSession(s, host) || keys.has(s.key)) return false;
			keys.add(s.key);
			if (s.thread) {
				if (threads.has(s.thread)) return false;
				threads.add(s.thread);
			}
			const prior = ids.get(s.orcaSessionId);
			if (prior && !(s.ambiguous && prior.ambiguous)) return false;
			ids.set(s.orcaSessionId, s);
		}
		if (
			!isDeepStrictEqual(
				batch,
				sessions
					.filter((s) => s.inScope && s.agent === "codex" && !s.ambiguous)
					.map((s) => s.orcaSessionId),
			)
		)
			return false;
	}
	return true;
}
