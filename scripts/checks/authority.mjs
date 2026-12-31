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
export class MergeRefusal extends Error {}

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
	const ps = complete(orca("worktree", "ps"));
	assert(
		ps.truncated === false &&
			ps.hostScope.hostIds.includes("local") &&
			!ps.hostScope.omittedHostIds.includes("local") &&
			typeof ps.installationId === "string" &&
			ps.installationId,
	);
	const { tree, agent } = single(
		ps.worktrees.flatMap((tree) =>
			tree.agents
				.filter((agent) => agent.orcaSessionId === id)
				.map((agent) => ({ tree, agent })),
		),
	);
	assert(
		place.state === "working" &&
			agent.state === "working" &&
			agent.agentType === "codex" &&
			agent.paneKey === place.paneKey &&
			tree.hostId === "local" &&
			tree.isArchived === false &&
			tree.worktreeId === place.worktreeId,
	);
	// Parent and workspace provenance can outlive an active dispatch.
	if (agent.parentPaneKey || agent.restoredParent || tree.botOwner)
		throw new MergeRefusal(workerRefusal);
	return { tree, installationId: ps.installationId };
}

function mergeWorkspace(orca, who, root, launch) {
	const { id, place, workspace, kind } = who;
	const { tree, installationId } = mergePlace(orca, id, place);
	if (kind) {
		assert(
			tree.workspaceKind === "folder-workspace" &&
				tree.botHome === true &&
				typeof tree.path === "string" &&
				tree.path === who.launch &&
				(launch === root || launch === tree.path),
		);
	} else {
		assert(
			launch === root &&
				tree.workspaceKind === "git" &&
				!tree.botHome &&
				!tree.bot &&
				tree.path === root,
		);
	}
	const selector = kind ? "path:" + root : "id:" + workspace;
	const { worktree, botOwned } = orca(
		"worktree",
		"show",
		"--worktree",
		selector,
	);
	const { instanceId, repoId } = worktree;
	assert(
		typeof instanceId === "string" &&
			instanceId &&
			typeof repoId === "string" &&
			repoId &&
			worktree.hostId === "local" &&
			worktree.isArchived === false &&
			worktree.id === repoId + "::" + root &&
			worktree.path === root &&
			worktree.identity?.instanceId === instanceId &&
			worktree.identity.executionHostId === "local",
	);
	if (kind) {
		const { repo } = orca("repo", "show", "--repo", "id:" + repoId);
		assert(
			repo.id === repoId &&
				repo.kind === "git" &&
				repo.gitRemoteIdentity?.remoteName === "origin" &&
				repo.gitRemoteIdentity.canonicalKey === "github.com/" + repository,
		);
	} else {
		if (botOwned || worktree.botOwner || worktree.orchestrationProvenance)
			throw new MergeRefusal(workerRefusal);
		assert(
			worktree.id === workspace &&
				tree.repoId === repoId &&
				tree.worktreeInstanceId === instanceId &&
				tree.identity?.instanceId === instanceId &&
				tree.identity.executionHostId === "local",
		);
	}
	return {
		id,
		workspace,
		repoId,
		instanceId,
		installationId,
		pane: place.paneKey,
		kind,
		clearedAt: who.clearedAt,
	};
}

// Stable installation-local ID of the development Bot. Never select a Bot by
// display name or an argument supplied by the command.
const developmentBot = "57188aa8-c52b-4511-9f17-3add5de59c2a";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function single(rows) {
	assert(Array.isArray(rows) && rows.length === 1);
	return rows[0];
}

function complete(page) {
	assert(!page.truncated && !page.nextCursor && !page.warnings?.length);
	return page;
}

// Only the merge path accepts a full group seat or a completed clear. Keep
// the ordinary caller and the stricter release binding unchanged.
function developmentCaller({ orca, home, thread }, session) {
	const { bots } = complete(orca("bot", "list"));
	const self = bots.filter((bot) => bot.self === true);
	if (!self.length) return null;
	const bot = single(self);
	assert(bot.id === developmentBot && bot.paused === false);
	single(bots.filter((row) => row.id === developmentBot));
	const { caller } = orca("status");
	assert(caller.live === true && thread === session);
	const id = caller.orcaSessionId.replace(/^orca_session_id:/, "");
	const { chats } = complete(orca("bot", "chats", "--bot", developmentBot));
	const seat = single(chats.filter((row) => row.self === true));
	assert(seat.id === id && seat.closed === false);
	single(chats.filter((row) => row.id === id));
	const group = id.startsWith("bot-group-member-");
	assert(
		seat.home === !group &&
			uuid.test(group ? id.slice("bot-group-member-".length) : id),
	);
	assert(uuid.test(thread) && thread.toLowerCase() !== id.toLowerCase());
	const place = localChat(orca, id);
	const db = new DatabaseSync(
		join(home, "Library/Application Support/orca/agent-session-domain.db"),
		{ readOnly: true, timeout: 250 },
	);
	try {
		const row = single(
			db
				.prepare(`SELECT session_id AS id, adopted_native_id AS thread,
			json_extract(record_json,'$.provider') AS provider,
			json_extract(record_json,'$.location.workspaceId') AS workspace,
			json_extract(record_json,'$.location.executionHostId') AS host,
			json_extract(record_json,'$.location.connectionId') AS connection,
			json_extract(record_json,'$.location.wslDistro') AS wsl,
			json_extract(record_json,'$.launchDirectory') AS launch,
			json_extract(record_json,'$.createdAt') AS createdAt,
			json_type(record_json,'$.conversationCommand') AS kind,
			json_extract(record_json,'$.conversationCommand.command') AS command,
			json_extract(record_json,'$.conversationCommand.phase') AS phase,
			json_extract(record_json,'$.conversationCommand.state') AS state,
			json_extract(record_json,'$.providerContextBoundary.clearedAt') AS clearedAt
			FROM agent_session_records
			WHERE session_id = ? COLLATE NOCASE OR adopted_native_id = ? COLLATE NOCASE`)
				.all(id, thread),
		);
		assert(
			row.id === id &&
				row.thread === thread &&
				row.provider === "codex" &&
				row.workspace === place.worktreeId &&
				row.host === "local" &&
				row.connection === null &&
				row.wsl === null,
		);
		assert(Number.isSafeInteger(row.createdAt) && row.createdAt > 0);
		if ((row.kind !== null && row.kind !== "null") || row.clearedAt !== null) {
			if (
				row.command !== "clear" ||
				row.phase !== "committed" ||
				row.state !== "completed" ||
				!Number.isSafeInteger(row.clearedAt) ||
				row.clearedAt < row.createdAt
			)
				throw new MergeRefusal("无法确认 Bot 会话的当前代次。");
		}
		return {
			id,
			place,
			workspace: row.workspace,
			launch: row.launch,
			clearedAt: row.clearedAt ?? 0,
			kind: group ? "chat" : "home",
		};
	} finally {
		db.close();
	}
}

function checkWorkers(orca, { id }) {
	const list = complete(
		orca(
			"orchestration",
			"worker-list",
			"--terminal-state",
			"active",
			"--limit",
			"100",
		),
	);
	assert(
		list.scope?.source === "all" ||
			(list.scope?.source === "bound" &&
				/^run_[0-9a-f]+$/.test(list.scope.run)),
	);
	assert(
		!list.page?.hasMore &&
			!list.page?.nextCursor &&
			Array.isArray(list.workers),
	);
	for (const worker of list.workers) {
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
	return list.scope;
}

function checkCoordinator(sources, session, root, launch, head) {
	const bot = checked("无法核实当前 Bot 席位或原生线程的唯一绑定。", () =>
		developmentCaller(sources, session),
	);
	if (bot && head === undefined)
		throw new MergeRefusal("Bot 合入权限不适用于撤销自动合入。");
	const who =
		bot ??
		checked("无法核实当前会话与本机原生线程的唯一绑定。", () =>
			caller(sources, session),
		);
	const place = checked("无法核实当前主会话的本机仓库工作区和实例。", () =>
		mergeWorkspace(sources.orca, who, root, launch),
	);
	const scope = checked(workerRefusal, () => checkWorkers(sources.orca, who));
	return { ...place, scope };
}

// Links locate the current assignment. The issuer and origin come from the
// native dispatch, never from the text or title of the item.
function responsibleItem({ orca, now }, who, source, number) {
	const issue = `https://github.com/${repository}/issues/${source.issue}`;
	const pr = `${repository}#${number}`;
	const find = (ref) => {
		const page = complete(
			orca("bot", "item", "list", "--bot", developmentBot, "--link", ref),
		);
		assert(page.botId === developmentBot);
		const item = single(page.items);
		assert(
			uuid.test(item.uid) &&
				Number.isSafeInteger(item.version) &&
				item.version > 0 &&
				item.owner.botId === developmentBot &&
				item.assignee.kind === "bot" &&
				item.assignee.botId === developmentBot &&
				item.chat.id === who.id &&
				item.chat.kind === who.kind &&
				item.status === "in_progress" &&
				item.closedAt === null &&
				item.wait === null &&
				item.question === null &&
				(item.snoozedUntil === null || item.snoozedUntil <= now()),
		);
		assert(
			item.links.some((link) => link.kind === "url" && link.ref === issue) &&
				item.links.some((link) => link.kind === "pr" && link.ref === pr),
		);
		const link = single(
			item.links.filter((entry) => entry.kind === "dispatch"),
		);
		return {
			uid: item.uid,
			version: item.version,
			dispatch: link.latest ?? link.ref,
			state: link.state,
		};
	};
	const item = find(issue);
	assert.deepEqual(find("pr:" + pr), item);
	assert(/^ctx_[0-9a-f]+$/.test(item.dispatch));
	return item;
}

function currentDuty({ orca, now }, who, item, claimedAt) {
	const w = orca("orchestration", "worker-show", "--dispatch", item.dispatch);
	assert(
		w.dispatchId === item.dispatch &&
			/^task_[0-9a-f]+$/.test(w.taskId) &&
			!w.followedBy,
	);
	const { dispatch: d } = orca(
		"orchestration",
		"dispatch-show",
		"--task",
		w.taskId,
	);
	assert(
		d.id === item.dispatch &&
			d.task_id === w.taskId &&
			/^run_[0-9a-f]+$/.test(w.runId) &&
			d.run_id === w.runId &&
			d.origin_ref === "bot-item:" + item.uid &&
			d.depth === 1 &&
			d.creator_dispatch_id === null &&
			d.creator_orca_session_id === who.id &&
			uuid.test(d.assignee_orca_session_id) &&
			d.assignee_orca_session_id.toLowerCase() !== who.id.toLowerCase() &&
			/^structworker_[0-9a-f-]+$/.test(w.terminal) &&
			d.assignee_handle === w.terminal &&
			d.failure_count === 0 &&
			d.termination_reason === null,
	);
	assert.deepEqual(JSON.parse(d.host_scope), {
		kind: "local",
		hostId: "local",
	});
	assert(
		w.workspace === who.workspace || w.workspace.startsWith(who.repoId + "::"),
	);
	const started = dispatchTime(d.dispatched_at);
	const claimed = dispatchTime(claimedAt);
	assert(
		started > who.clearedAt &&
			started <= now() &&
			claimed > who.clearedAt &&
			claimed <= now(),
	);
	if (d.expires_at != null) assert(dispatchTime(d.expires_at) > now());
	// Normal settlement revokes the child's capability at completion. It does
	// not revoke the creator's still-current responsibility for the issue.
	if (d.status === "completed") {
		const finished = dispatchTime(d.completed_at);
		assert(
			(item.state === "done" ||
				item.state === w.state ||
				item.state === d.status) &&
				w.state === "succeeded" &&
				w.stage === "settled" &&
				started <= finished &&
				finished <= now() &&
				(d.capability_revoked_at === null ||
					d.capability_revoked_at === d.completed_at),
		);
	} else {
		assert(
			item.state === "working" &&
				d.status === "dispatched" &&
				w.state === "ready" &&
				w.stage === "input_accepted" &&
				d.completed_at === null &&
				d.capability_revoked_at === null,
		);
	}
	return {
		...item,
		task: d.task_id,
		run: d.run_id,
		started,
		workspace: w.workspace,
		assignee: d.assignee_orca_session_id,
		status: d.status,
	};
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
	const { current, claimPeriod, claimedAt } = resolveIssueClaimDiagnostics(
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
		claimedAt,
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
	launch = root,
) {
	assert(/^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number)));
	function snapshot() {
		const owner = checkCoordinator(sources, session, root, launch, head);
		const source = checked("无法核实 PR 来源、完整提交或本票有效认领。", () =>
			mergeSource(session, number, head, read),
		);
		if (!owner.kind) return { owner, source };
		const item = checked("无法核实本票与 PR 的唯一在办责任项和原席。", () =>
			responsibleItem(sources, owner, source, number),
		);
		const duty = checked("无法核实责任项的当前派单、主角色或本代认领。", () =>
			currentDuty(sources, owner, item, source.claimedAt),
		);
		return { owner, source, duty };
	}
	const original = snapshot();
	checked("复核时主会话、工作区、认领期或 PR 来源发生变化或无法确认。", () => {
		// A handoff away and back starts another claim period, even for the same ID.
		assert.deepEqual(snapshot(), original);
	});
	return original.source;
}
