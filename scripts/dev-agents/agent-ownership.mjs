// Runs only at a trusted origin, before the next slot. A generic Orca
// executable is NOT a projected reader. In particular the two prechecks
// have no default reader for another bot's work, chats or full receipts.
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { identityKey, remote } from "./agent-binding.mjs";
import { UUID } from "./state.mjs";

const bot = "交付协调";
const dispatch = (id) =>
	typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const targets = new Set(["local", remote]);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
export const sessionKey = (host, id) => `${host}/local/${id}`;

function checked(response) {
	if (
		response?.ok !== true ||
		!response.result ||
		response.truncated ||
		response.result.truncated ||
		response.result.nextCursor
	)
		throw new Error("source unavailable");
	return response.result;
}

function homeFolder(path, home) {
	if (typeof path !== "string" || !isAbsolute(path)) return null;
	const clean = normalize(path).replace(/\/$/, "");
	return dirname(clean) === join(home, ".orca", "bots")
		? identityKey(basename(clean))
		: false;
}

// The origin must project endpointWorktreeId from the actual endpoint at
// source. Never infer it from worker.worktreeId or the directory name.
function verifyChain(start, item, read) {
	const ids = [start.dispatchId, ...(start.followUps ?? [])];
	if (
		item?.server !== start.host ||
		!targets.has(item.server) ||
		item.truncated ||
		new Set(ids).size !== ids.length ||
		!ids.every(dispatch)
	)
		return false;
	let origin;
	for (const [index, id] of ids.entries()) {
		const receipt = read(item.server, id);
		const {
			observation,
			dispatch: task,
			worker,
			terminalResource: endpoint,
		} = checked(receipt);
		if (
			observation?.exactWorker !== true ||
			task?.id !== id ||
			worker?.dispatchId !== id ||
			(index === 0
				? task.followUpOf != null
				: task.followUpOf !== ids[index - 1]) ||
			task.processIncarnation !== `structured:${start.orcaSessionId}` ||
			endpoint?.endpointIncarnation !== task.processIncarnation ||
			worker.worktreeId !== start.worktreeId ||
			endpoint.endpointWorktreeId !== worker.worktreeId ||
			(endpoint.originDispatchId !== id &&
				(!origin || endpoint.originDispatchId !== origin))
		)
			return false;
		origin = endpoint.originDispatchId;
	}
	return true;
}

// readStarts is an independent, authorized record of creation, including
// continuity through any reopenings. No negative conclusion follows from
// absence in bot work list. Only start records explicitly covering this
// incarnation can establish an unrelated origin.
export function projectOrigins(source, home, generatedAt, round) {
	const projection = {
		version: 1,
		source: "origin",
		generatedAt,
		round,
		proofs: [],
		folders: null,
	};
	let starts;
	try {
		starts = source.readStarts();
	} catch {
		return projection;
	}
	// The caller must enforce these field selections before returning data.
	// No raw CLI fallback is available to a precheck.
	const local = (argv, fields) =>
		source.readProjected(
			"local",
			[...argv, "--environment", "local", "--json"],
			fields,
		);
	if (!Array.isArray(starts)) return projection;
	const candidates = starts.filter(
		(s) =>
			s?.complete === true &&
			targets.has(s.host) &&
			s.hostId === "local" &&
			typeof s.orcaSessionId === "string" &&
			UUID.test(s.orcaSessionId) &&
			typeof s.worktreeId === "string" &&
			s.worktreeId &&
			positive(s.createdAt) &&
			s.createdAt <= generatedAt &&
			["codex", "kiro", "dsh"].includes(s.agent),
	);
	const folders = candidates.filter(
		(s) => s.host === "local" && s.worktreeId.startsWith("folder:"),
	);
	let trees;
	let chats;
	if (folders.length) {
		try {
			const result = checked(
				local(
					["worktree", "ps"],
					[
						"hostId",
						"worktreeId",
						"path",
						"botHome",
						"bot",
						"agents.orcaSessionId",
					],
				),
			);
			if (!Array.isArray(result.worktrees)) throw new Error();
			trees = result.worktrees.filter(
				(row) => row?.hostId === "local" && typeof row.worktreeId === "string",
			);
			const selected = [...new Set(folders.map((s) => s.worktreeId))];
			projection.folders = selected.map((id) => {
				const matches = trees.filter((w) => w.worktreeId === id);
				return {
					workspaceKey: identityKey(id),
					directoryKey:
						matches.length === 1 ? homeFolder(matches[0].path, home) : null,
				};
			});
		} catch {
			trees = undefined;
		}
		if (
			trees &&
			folders.some(
				(s) => s.agent !== "dsh" && s.botName === bot && s.dispatchId == null,
			)
		) {
			try {
				const result = checked(local(["bot", "chats", "--bot", bot], ["id"]));
				if (Array.isArray(result.chats)) chats = result.chats;
			} catch {
				/* Only these directory claims remain unknown. */
			}
		}
	}
	const workers = candidates.filter(
		(s) => s.agent !== "dsh" && s.botName === bot && dispatch(s.dispatchId),
	);
	let work = [];
	if (workers.length) {
		try {
			const result = checked(
				local(
					["bot", "work", "list", "--bot", bot],
					["botName", "items.dispatchId", "items.server", "items.truncated"],
				),
			);
			if (result.botName === bot && Array.isArray(result.items))
				work = result.items;
		} catch {
			/* A missing dispatch is not evidence that the host failed. */
		}
	}
	const receipts = new Map();
	const read = (host, id) => {
		const key = `${host}/${id}`;
		if (!receipts.has(key)) {
			receipts.set(key, null);
			receipts.set(
				key,
				source.readProjected(
					host,
					[
						"orchestration",
						"worker-show",
						"--dispatch",
						id,
						"--full",
						"--json",
					],
					[
						"observation.exactWorker",
						"dispatch.id",
						"dispatch.processIncarnation",
						"dispatch.followUpOf",
						"worker.dispatchId",
						"worker.worktreeId",
						"terminalResource.originDispatchId",
						"terminalResource.endpointIncarnation",
						"terminalResource.endpointWorktreeId",
					],
				),
			);
		}
		return receipts.get(key);
	};
	for (const start of candidates) {
		const {
			host,
			orcaSessionId: id,
			agent,
			worktreeId,
			createdAt,
			dispatchId,
		} = start;
		if (
			start.agent === "dsh" ||
			starts.filter((s) => s?.host === host && s.orcaSessionId === id)
				.length !== 1
		)
			continue;
		const key = sessionKey(host, id);
		const proof = {
			key,
			workspaceKey: identityKey(worktreeId),
			createdAt,
			agent,
		};
		if (start.botName !== bot) {
			if (
				typeof start.botName === "string" &&
				start.botName.trim() &&
				start.botName.trim() !== bot
			)
				projection.proofs.push({ ...proof, role: "external" });
			continue;
		}
		if (dispatchId == null) {
			const matches = trees?.filter((w) => w.worktreeId === worktreeId);
			const tree = matches?.[0];
			if (
				host === "local" &&
				worktreeId.startsWith("folder:") &&
				matches?.length === 1 &&
				tree.botHome === true &&
				tree.bot === bot &&
				Array.isArray(tree.agents) &&
				tree.agents.filter((a) => a?.orcaSessionId === id).length === 1 &&
				chats?.filter((c) => c?.id === id).length === 1
			)
				projection.proofs.push({ ...proof, role: "chat" });
			continue;
		}
		const items = work.filter((item) => item?.dispatchId === dispatchId);
		if (
			items.length !== 1 ||
			(start.followUps !== undefined && !Array.isArray(start.followUps))
		)
			continue;
		const chain = [dispatchId, ...(start.followUps ?? [])];
		if (
			chain.some((id) =>
				starts.some(
					(s) =>
						s !== start &&
						(s?.dispatchId === id ||
							(Array.isArray(s?.followUps) && s.followUps.includes(id))),
				),
			)
		)
			continue;
		try {
			if (verifyChain(start, items[0], read))
				projection.proofs.push({
					...proof,
					role: "worker",
					dispatchKey: identityKey(dispatchId),
				});
		} catch {
			/* Fail this proof only. */
		}
	}
	return projection;
}

export function ownership(session, projection) {
	if (session.ambiguous || session.bindingError || !session.createdAt) return;
	const matches = projection?.proofs?.filter((p) => p.key === session.key);
	const proof = matches?.[0];
	if (
		matches?.length !== 1 ||
		proof.workspaceKey !== session.workspaceKey ||
		proof.agent !== session.agent ||
		proof.createdAt !== session.createdAt
	)
		return;
	return proof.role;
}
