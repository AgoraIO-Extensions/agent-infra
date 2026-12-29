// Read-only checks on the caller of a protected operation. No task state is
// inferred from prompts, role labels supplied by a child, or a missing field.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import {
	evaluateIssueGate,
	extractAgentSessionId,
	extractPrimaryIssueNumbers,
	resolveIssueClaim,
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

function checkCoordinator(sources, session) {
	const { id, place } = caller(sources, session);
	assert(place.state === "working");
	const { orca } = sources;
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
			!list.warnings?.length &&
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
				dispatch.assignee_orca_session_id.length > 0 &&
				dispatch.assignee_orca_session_id !== id,
		);
	}
	return id;
}

// The expected SHA is checked again by GitHub on merge. Branch protection,
// discussion resolution and the same-head review remain server / owner checks.
export function requireMergeOwner(
	session,
	number,
	head,
	read,
	sources = localSources(),
) {
	assert(/^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number)));
	const id = checkCoordinator(sources, session);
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
	if (head !== undefined)
		assert(pr.head.sha === head && /^[0-9a-f]{40}$/.test(head));
	const issues = extractPrimaryIssueNumbers(pr.body);
	assert(
		issues.length === 1 &&
			Number.isSafeInteger(issues[0]) &&
			issues[0] > 0 &&
			extractAgentSessionId(pr.body) === session,
	);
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
	if (head === undefined) {
		// An owner can cancel a prior registration even if ACs changed.
		assert(resolveIssueClaim(issue, comments) === session);
	} else {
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
	assert.equal(checkCoordinator(sources, session), id);
	return true;
}
