// Read-only checks on the caller of a protected operation. No task state is
// inferred from prompts, role labels supplied by a child, or a missing field.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	evaluateIssueGate,
	extractAgentSessionId,
	extractPrimaryIssueNumbers,
	resolveIssueClaimDiagnostics,
} from "../../.github/scripts/pr-gates.mjs";
import {
	activeDetail,
	activeWorker,
	currentChat,
	dispatchTime,
	localChat,
	localSources,
	nativeBinding,
} from "../../deploy/ack/p3-caller.mjs";

const repository = "AgoraIO-Extensions/agent-infra";
function caller(sources, session) {
	const { home, orca, thread } = sources;
	const id = currentChat(orca);
	const bound = nativeBinding(home, id);
	const place = localChat(orca, id);
	assert(
		bound.thread === thread &&
			thread === session &&
			place.worktreeId === bound.workspace,
	);
	return { id, place, thread, workspace: bound.workspace };
}

// The active assignment and its issuer are read from Orca. Only a direct
// child of an existing release-owner chat can act in a dedicated checkout.
// P3 has its own narrower, byte-bound admission path.
export function deploymentWorker(root, session, sources = localSources()) {
	const { orca } = sources;
	const { id, place, thread, workspace } = caller(sources, session);
	const worker = activeWorker(orca, root);
	assert(root === realpathSync(root) && workspace === worker.workspace);
	const read = () =>
		orca("orchestration", "dispatch-show", "--task", worker.taskId).dispatch;
	const d = read();
	assert(
		d.id === worker.dispatchId &&
			d.task_id === worker.taskId &&
			d.depth === 1 &&
			d.creator_dispatch_id === null &&
			d.assignee_orca_session_id === id &&
			typeof d.creator_orca_session_id === "string" &&
			d.creator_orca_session_id !== id &&
			d.assignee_handle === worker.terminal &&
			d.status === "dispatched" &&
			d.completed_at === null &&
			d.capability_revoked_at === null &&
			d.termination_reason === null &&
			d.failure_count === 0,
	);
	assert(
		/^run_[0-9a-f]+$/.test(d.run_id) &&
			dispatchTime(d.dispatched_at) <= sources.now(),
	);
	if (d.expires_at != null) assert(dispatchTime(d.expires_at) > sources.now());
	assert.deepEqual(JSON.parse(d.host_scope), {
		kind: "local",
		hostId: "local",
	});
	const tasks = orca(
		"orchestration",
		"task-list",
		"--run",
		d.run_id,
		"--status",
		"dispatched",
	);
	assert(!tasks.truncated && !tasks.nextCursor && !tasks.warnings?.length);
	const matches = tasks.tasks.filter((task) => task.id === d.task_id);
	assert(
		matches.length === 1 &&
			matches[0].status === "dispatched" &&
			(!Object.hasOwn(matches[0], "dispatchId") ||
				matches[0].dispatchId === d.id) &&
			(!Object.hasOwn(matches[0], "runId") || matches[0].runId === d.run_id),
	);
	activeDetail(orca, d, worker, place, root);
	const jobs = orca("automations", "list");
	assert(!jobs.truncated && !jobs.nextCursor && !jobs.warnings?.length);
	const owners = jobs.automations.filter(
		(job) => job.name === "agent-infra 每日上线",
	);
	assert(
		owners.length === 1 &&
			owners[0].enabled === true &&
			owners[0].bot?.runsIn === "chat",
	);
	const owner = owners[0].bot.botId;
	assert(typeof owner === "string" && owner.length > 0);
	const chats = orca("bot", "chats", "--bot", owner);
	assert(
		!chats.truncated &&
			!chats.warnings?.length &&
			!chats.nextCursor &&
			chats.chats.filter(
				(chat) =>
					chat.id === d.creator_orca_session_id && chat.closed === false,
			).length === 1,
	);
	const { worktree } = orca(
		"worktree",
		"show",
		"--worktree",
		"id:" + workspace,
	);
	const name = basename(root);
	assert(
		worktree.id === workspace &&
			worktree.hostId === "local" &&
			worktree.path === root &&
			worktree.isArchived === false &&
			worktree.branch?.startsWith("refs/heads/") &&
			worktree.branch.endsWith("/" + name),
	);
	assert(/^(release|accept)-[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name));
	const again = read();
	for (const key of [
		"id",
		"run_id",
		"task_id",
		"status",
		"creator_orca_session_id",
		"assignee_orca_session_id",
		"assignee_handle",
		"capability_revoked_at",
		"completed_at",
		"termination_reason",
		"failure_count",
		"host_scope",
		"expires_at",
		"dispatched_at",
		"depth",
		"creator_dispatch_id",
	])
		assert.equal(again[key], d[key]);
	assert.equal(currentChat(orca), id);
	if (again.expires_at != null)
		assert(dispatchTime(again.expires_at) > sources.now());
	const binding = nativeBinding(sources.home, id);
	assert(binding.thread === thread && binding.workspace === workspace);
	return {
		thread,
		dispatch: d.id,
		workspace,
		role: name.startsWith("release-") ? "releaser" : "verifier",
	};
}

export function requireReleaseWorker(root) {
	const sources = localSources();
	const { role, ...proof } = deploymentWorker(root, sources.thread, sources);
	assert(role === "releaser", "Requires the original release Worker");
	return proof;
}

// Never forward CLI output, database errors or assertion values to the hook.
class MergeRefusal extends Error {}

export function mergeRefusal(error) {
	return error instanceof MergeRefusal ? error.message : "";
}

function checked(message, read) {
	try {
		return read();
	} catch (error) {
		if (error instanceof MergeRefusal) throw error;
		throw new MergeRefusal(message);
	}
}

const workerRefusal = "检测到 Worker 或无法完整核实派单归属。";

function mergePlace(orca, id, place) {
	const ps = orca("worktree", "ps");
	assert(
		ps.truncated === false &&
			ps.hostScope.hostIds.includes("local") &&
			!ps.hostScope.omittedHostIds.includes("local") &&
			typeof ps.installationId === "string" &&
			ps.installationId &&
			!ps.nextCursor &&
			!ps.warnings?.length,
	);
	const matches = ps.worktrees.flatMap((tree) =>
		tree.agents
			.filter((agent) => agent.orcaSessionId === id)
			.map((agent) => ({ tree, agent })),
	);
	assert.equal(matches.length, 1);
	const [{ tree, agent }] = matches;
	assert(
		place.state === "working" &&
			agent.state === "working" &&
			agent.agentType === "codex" &&
			agent.paneKey === place.paneKey &&
			tree.hostId === "local" &&
			tree.worktreeId === place.worktreeId,
	);
	// Parent and workspace provenance can outlive an active dispatch.
	if (agent.parentPaneKey || agent.restoredParent || tree.botOwner)
		throw new MergeRefusal(workerRefusal);
	return { tree, installationId: ps.installationId };
}

function mergeWorkspace(orca, { id, place, workspace }, root) {
	const { tree, installationId } = mergePlace(orca, id, place);
	assert(tree.workspaceKind === "git" && !tree.bot);
	const { worktree, botOwned } = orca(
		"worktree",
		"show",
		"--worktree",
		"id:" + workspace,
	);
	if (botOwned || worktree.botOwner || worktree.orchestrationProvenance)
		throw new MergeRefusal(workerRefusal);
	const { instanceId, repoId } = worktree;
	assert(
		typeof instanceId === "string" &&
			instanceId &&
			typeof repoId === "string" &&
			repoId &&
			worktree.hostId === "local" &&
			worktree.id === workspace &&
			workspace === repoId + "::" + root &&
			tree.repoId === repoId &&
			tree.worktreeInstanceId === instanceId &&
			tree.identity?.instanceId === instanceId &&
			tree.identity.executionHostId === "local" &&
			worktree.identity?.instanceId === instanceId &&
			worktree.identity.executionHostId === "local" &&
			tree.path === root &&
			worktree.path === root &&
			tree.isArchived === false &&
			worktree.isArchived === false,
	);
	return { id, workspace, instanceId, installationId, pane: place.paneKey };
}

// Diagnostic only. A group seat is a distinct key, even when it shares the
// Home folder. Neither a live seat nor a completed clear proves a delegation.
function rejectBot(sources, session) {
	const { orca, home, thread } = sources;
	const list = orca("bot", "list");
	assert(!list.truncated && !list.nextCursor && !list.warnings?.length);
	const bots = list.bots.filter((bot) => bot.self === true);
	if (!bots.length) return;
	assert(bots.length === 1 && typeof bots[0].id === "string" && bots[0].id);
	assert(list.bots.filter((bot) => bot.id === bots[0].id).length === 1);
	const { caller } = orca("status");
	assert(caller.live === true && thread === session);
	const id = caller.orcaSessionId.replace(/^orca_session_id:/, "");
	const chats = orca("bot", "chats", "--bot", bots[0].id);
	assert(!chats.truncated && !chats.nextCursor && !chats.warnings?.length);
	const seats = chats.chats.filter((chat) => chat.self === true);
	assert(seats.length === 1 && seats[0].id === id && seats[0].closed === false);
	assert(chats.chats.filter((chat) => chat.id === id).length === 1);
	const uuid =
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	const group = id.startsWith("bot-group-member-");
	assert(
		seats[0].home === !group &&
			uuid.test(group ? id.slice("bot-group-member-".length) : id),
	);
	assert(uuid.test(thread) && thread.toLowerCase() !== id.toLowerCase());
	const place = localChat(orca, id);
	const { tree } = mergePlace(orca, id, place);
	assert(tree.workspaceKind === "folder-workspace");
	const db = new DatabaseSync(
		join(home, "Library/Application Support/orca/agent-session-domain.db"),
		{ readOnly: true, timeout: 250 },
	);
	try {
		const rows = db
			.prepare(`SELECT session_id AS id, adopted_native_id AS thread,
			json_extract(record_json,'$.provider') AS provider,
			json_extract(record_json,'$.location.workspaceId') AS workspace,
			json_extract(record_json,'$.location.executionHostId') AS host,
			json_extract(record_json,'$.location.connectionId') AS connection,
			json_extract(record_json,'$.location.wslDistro') AS wsl,
			json_type(record_json,'$.conversationCommand') AS kind,
			json_extract(record_json,'$.conversationCommand.command') AS command,
			json_extract(record_json,'$.conversationCommand.phase') AS phase,
			json_extract(record_json,'$.conversationCommand.state') AS state,
			json_extract(record_json,'$.providerContextBoundary.clearedAt') AS clearedAt
			FROM agent_session_records
			WHERE session_id = ? COLLATE NOCASE OR adopted_native_id = ? COLLATE NOCASE`)
			.all(id, thread);
		const [row] = rows;
		assert(
			rows.length === 1 &&
				row.id === id &&
				row.thread === thread &&
				row.provider === "codex" &&
				row.workspace === place.worktreeId &&
				row.host === "local" &&
				row.connection === null &&
				row.wsl === null,
		);
		const seat = group ? "群席" : "Home";
		if (row.kind !== null || row.clearedAt !== null) {
			if (
				row.command !== "clear" ||
				row.phase !== "committed" ||
				row.state !== "completed" ||
				!Number.isSafeInteger(row.clearedAt) ||
				row.clearedAt <= 0
			)
				throw new MergeRefusal("无法确认 Bot 会话的当前代次。");
			throw new MergeRefusal(seat + " 清除后无法独立核实本代原分工和认领。");
		}
		throw new MergeRefusal(seat + " 缺少可独立核实的原分工和工程工作区绑定。");
	} finally {
		db.close();
	}
}

function checkWorkers(orca, { id, workspace }) {
	const list = orca(
		"orchestration",
		"worker-list",
		"--terminal-state",
		"active",
		"--limit",
		"100",
	);
	assert(
		list.scope?.source === "all" ||
			(list.scope?.source === "bound" &&
				/^run_[0-9a-f]+$/.test(list.scope.run)),
	);
	assert(
		!list.truncated &&
			!list.nextCursor &&
			!list.page?.hasMore &&
			!list.page?.nextCursor &&
			!list.warnings?.length &&
			Array.isArray(list.workers),
	);
	function excludeAssignee(worker) {
		const { dispatch } = orca(
			"orchestration",
			"dispatch-show",
			"--task",
			worker.taskId,
		);
		assert(
			(list.scope.source === "all" || dispatch.run_id === list.scope.run) &&
				dispatch.id === worker.dispatchId &&
				dispatch.task_id === worker.taskId &&
				typeof dispatch.assignee_orca_session_id === "string" &&
				dispatch.assignee_orca_session_id.trim().length > 0 &&
				dispatch.assignee_orca_session_id
					.replace(/^orca_session_id:/, "")
					.toLowerCase() !== id.toLowerCase(),
		);
	}
	for (const worker of list.workers) excludeAssignee(worker);
	// Active dispatches omit released or reused endpoints. Follow the native
	// cursor within the reported scope. A prior match is always a veto, never
	// infer a role outside that scope from an empty page.
	const seen = new Set();
	let cursor;
	for (;;) {
		const history = orca(
			"orchestration",
			"worker-list",
			"--limit",
			"100",
			"--full",
			...(cursor ? ["--cursor", cursor] : []),
		);
		assert.deepEqual(history.scope, list.scope);
		const { workers, page } = history;
		assert(!history.truncated && Array.isArray(workers));
		for (const worker of workers) {
			const endpoint = worker.resource?.endpointIncarnation;
			assert(endpoint?.toLowerCase() !== `structured:${id.toLowerCase()}`);
			if (
				!endpoint &&
				worker.agentTerminalHandle?.startsWith("structworker_")
			) {
				const assigned = worker.projection?.workspace?.id;
				assert(typeof assigned === "string" && assigned);
				if (assigned === workspace) excludeAssignee(worker);
			}
		}
		if (page.hasMore === false) {
			assert(!page.nextCursor && !history.warnings?.length);
			break;
		}
		cursor = page.nextCursor;
		assert(
			page.hasMore === true &&
				workers.length &&
				typeof cursor === "string" &&
				cursor &&
				!seen.has(cursor),
		);
		seen.add(cursor);
	}
	return list.scope;
}

function checkCoordinator(sources, session, root) {
	checked("无法核实当前 Bot 席位或原生线程的唯一绑定。", () =>
		rejectBot(sources, session),
	);
	const who = checked("无法核实当前会话与本机原生线程的唯一绑定。", () =>
		caller(sources, session),
	);
	const place = checked("无法核实当前主会话的本机仓库工作区和实例。", () =>
		mergeWorkspace(sources.orca, who, root),
	);
	const scope = checked(workerRefusal, () => checkWorkers(sources.orca, who));
	return { place, scope };
}

function mergeSource(session, number, head, read) {
	const base = "repos/" + repository;
	const pr = read(["api", base + "/pulls/" + number]);
	assert(
		pr.number === Number(number) &&
			pr.base?.repo?.full_name === repository &&
			pr.head?.repo?.full_name === repository &&
			pr.base.ref === "main" &&
			pr.state === "open" &&
			/^[0-9a-f]{40}$/.test(pr.head.sha) &&
			(head === undefined || pr.draft === false),
	);
	if (
		head !== undefined &&
		(pr.head.sha !== head || !/^[0-9a-f]{40}$/.test(head))
	)
		throw new MergeRefusal("指定提交与 PR 当前完整头不一致。");
	const issues = extractPrimaryIssueNumbers(pr.body);
	assert(
		issues.length === 1 && Number.isSafeInteger(issues[0]) && issues[0] > 0,
	);
	if (extractAgentSessionId(pr.body) !== session)
		throw new MergeRefusal("无法核实 PR 来源与当前线程一致。");
	const issuePath = base + "/issues/" + issues[0];
	const issue = read(["api", issuePath]);
	const pages = read([
		"api",
		"--paginate",
		"--slurp",
		issuePath + "/comments?per_page=100",
	]);
	assert(pages.length > 0 && pages.every(Array.isArray));
	const comments = pages.flat();
	assert(
		issue.number === issues[0] &&
			!issue.pull_request &&
			comments.length === issue.comments &&
			["open", "closed"].includes(issue.state),
	);
	const { current, claimPeriod } = resolveIssueClaimDiagnostics(
		issue,
		comments,
	);
	if (current !== session || !claimPeriod)
		throw new MergeRefusal("无法核实本票有效认领与当前线程、认领期一致。");
	// An owner can cancel a prior registration even if ACs changed.
	if (head !== undefined) {
		// Closed Issues can have follow-up PRs. Reuse the current Issue Gate.
		assert(
			Array.isArray(issue.labels) &&
				Array.isArray(pr.labels) &&
				pr.labels.filter((label) => label.name?.startsWith("agent:")).length ===
					1,
		);
		const gate = evaluateIssueGate({
			issueNumbers: issues,
			issue,
			pullRequestCreatedAt: pr.created_at,
			pullRequestBody: pr.body,
			pullRequestLabels: pr.labels,
			issueComments: comments,
		});
		assert(gate.ok);
	}
	return {
		issue: issue.number,
		claimPeriod,
		head: pr.head.sha,
		branch: pr.head.ref,
	};
}

// The expected SHA is checked again by GitHub on merge. Branch protection,
// discussion resolution and the same-head review remain server / owner checks.
export function requireMergeOwner(
	root,
	session,
	number,
	head,
	read,
	sources = localSources(),
) {
	assert(/^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number)));
	const owner = checkCoordinator(sources, session, root);
	const original = checked("无法核实 PR 来源、完整提交或本票有效认领。", () =>
		mergeSource(session, number, head, read),
	);
	checked("复核时主会话、工作区、认领期或 PR 来源发生变化或无法确认。", () => {
		// A handoff away and back starts another claim period, even for the same ID.
		assert.deepEqual(mergeSource(session, number, head, read), original);
		assert.deepEqual(checkCoordinator(sources, session, root), owner);
	});
	return true;
}
