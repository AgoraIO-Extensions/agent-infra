#!/usr/bin/env node
// Read-only diagnosis of why a pull request is not merging. One GraphQL query
// plus one compare call; results are cached briefly in the local state
// directory so parallel sessions do not repeat the same reads.

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stateDir } from "./state.mjs";

export const PR_AGENT_LOGINS = new Set(["github-actions"]);
const QUEUE_ALERT_MINUTES = 15;

const QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
branchProtectionRules(first:20){nodes{pattern requiresApprovingReviews requiredApprovingReviewCount requiresConversationResolution requiresStrictStatusChecks requiredStatusCheckContexts}}
pullRequest(number:$number){number state isDraft mergeable mergeStateStatus reviewDecision headRefOid headRefName baseRefName body
autoMergeRequest{enabledAt mergeMethod}
commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){nodes{__typename
... on CheckRun{id databaseId name status conclusion startedAt completedAt detailsUrl checkSuite{workflowRun{databaseId runAttempt createdAt workflow{id databaseId name}}}}
... on StatusContext{context state targetUrl createdAt}}}}}}}
reviewThreads(first:100){nodes{isResolved isOutdated path comments(first:1){nodes{author{login __typename} url}}}}}}}`;

const FAILED = new Set([
	"FAILURE",
	"TIMED_OUT",
	"CANCELLED",
	"ACTION_REQUIRED",
	"STARTUP_FAILURE",
	"STALE",
	"ERROR",
]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function minutesSince(iso, now) {
	const time = Date.parse(iso ?? "");
	return Number.isFinite(time)
		? Math.round((now.getTime() - time) / 60_000)
		: null;
}

function protectionFor(rules, base) {
	const toPattern = (value) =>
		value.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return (
		rules.find((rule) =>
			new RegExp(`^${toPattern(rule.pattern)}$`).test(base),
		) ?? null
	);
}

// The GraphQL databaseId fields are nullable. The native same-repository
// Actions job URL also identifies both the run and check job.
export function actionsJobLocator(url) {
	const match =
		/^https:\/\/github\.com\/AgoraIO-Extensions\/agent-infra\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)(?:\?pr=[1-9]\d*)?$/.exec(
			url ?? "",
		);
	if (!match) return {};
	const [runId, checkId] = match.slice(1).map(Number);
	return Number.isSafeInteger(runId) && Number.isSafeInteger(checkId)
		? { runId, checkId }
		: {};
}

function checkView(check) {
	const run = check.__typename === "CheckRun";
	const workflowRun = check.checkSuite?.workflowRun;
	const locator = actionsJobLocator(check.detailsUrl);
	return {
		name: run ? check.name : check.context,
		status: run ? check.status : check.state,
		conclusion: run ? check.conclusion : check.state,
		url: check.detailsUrl ?? check.targetUrl ?? "",
		createdAt:
			workflowRun?.createdAt ?? check.createdAt ?? check.startedAt ?? "",
		workflow: workflowRun?.workflow?.id ?? null,
		runId: workflowRun?.databaseId ?? locator.runId ?? null,
		attempt: workflowRun?.runAttempt ?? null,
		checkId: check.databaseId ?? locator.checkId ?? null,
		nodeId: check.id ?? null,
		workflowName: workflowRun?.workflow?.name ?? null,
		workflowId: workflowRun?.workflow?.databaseId ?? null,
		startedAt: check.startedAt ?? "",
		completed: run ? check.status === "COMPLETED" : check.state !== "PENDING",
		// When the result came in: a check run's completion, or the creation of
		// a status that is no longer pending.
		finishedAt: run
			? (check.completedAt ?? "")
			: check.state !== "PENDING"
				? (check.createdAt ?? "")
				: "",
	};
}

// Keep only the newest result per check name: reruns leave older results in the
// rollup. A newer run of the same workflow (by its stable ID; names can repeat)
// supersedes every job of the older run, even before the new run has created
// the job with the same name.
export function latestChecks(contexts) {
	const views = contexts.map(checkView);
	const newestRun = new Map();
	for (const view of views) {
		if (view.workflow && view.runId)
			newestRun.set(
				view.workflow,
				Math.max(newestRun.get(view.workflow) ?? 0, view.runId),
			);
	}
	const byName = new Map();
	for (const view of views) {
		if (
			view.workflow &&
			view.runId &&
			view.runId < newestRun.get(view.workflow)
		)
			continue;
		const previous = byName.get(view.name);
		if (!previous) {
			byName.set(view.name, view);
			continue;
		}
		const created =
			(Date.parse(view.createdAt) || 0) - (Date.parse(previous.createdAt) || 0);
		const sameRun = view.runId && view.runId === previous.runId;
		const attempt = sameRun ? (view.attempt ?? 0) - (previous.attempt ?? 0) : 0;
		const started = sameRun
			? (Date.parse(view.startedAt) || 0) -
				(Date.parse(previous.startedAt) || 0)
			: 0;
		if ((created || attempt || started) >= 0) byName.set(view.name, view);
	}
	return [...byName.values()];
}

// A PR may fall this many commits behind its base before it has to merge it.
export const MAX_BEHIND = 20;

// requiredCheckState() is how the required checks of a PR's head commit stand
// under the branch protection of its base: "passed" when each has a passing
// result, "failed" when one has failed, "pending" while one is running or has
// not reported, and "none" when the base requires no check.
export function requiredCheckState(rules, base, contexts) {
	return requiredCheckResult(rules, base, contexts).state;
}

// requiredCheckResult() is requiredCheckState() with the required checks that
// decided it (all of them when passed, the failed ones when failed) and when
// the last of those results came in (null when unknown or still pending).
export function requiredCheckResult(rules, base, contexts) {
	const required = [
		...new Set(protectionFor(rules, base)?.requiredStatusCheckContexts ?? []),
	];
	if (required.length === 0)
		return { state: "none", names: [], finishedAt: null };
	const checks = new Map(
		latestChecks(contexts).map((check) => [check.name, check]),
	);
	const results = required.map((name) => checks.get(name));
	const decided = (list) => {
		const times = list.map((check) => Date.parse(check.finishedAt));
		return {
			names: list.map((check) => check.name),
			results: list,
			finishedAt: times.every(Number.isFinite)
				? new Date(Math.max(...times)).toISOString()
				: null,
		};
	};
	const failed = results.filter(
		(check) => check?.completed && FAILED.has(check.conclusion),
	);
	if (failed.length > 0) return { state: "failed", ...decided(failed) };
	return results.every(
		(check) => check?.completed && PASSED.has(check.conclusion),
	)
		? { state: "passed", ...decided(results) }
		: { state: "pending", names: [], finishedAt: null };
}

// The kinds branchBlockers() reports.
export const BRANCH_KINDS = new Set([
	"draft",
	"conflict",
	"behind",
	"mergeability-unknown",
]);

// branchBlockers() is how a PR stands against its base: still a Draft, in
// conflict, mergeability still being computed, or too far behind. The patrol's
// PR scan and diagnose() share these rules.
export function branchBlockers(pr, behindBy = 0) {
	const blockers = [];
	const add = (kind, detail, owner, next) =>
		blockers.push({ kind, detail, owner, next });
	if (pr.isDraft)
		add(
			"draft",
			"PR 仍是 Draft；Draft 只表示代码未完成。",
			"implementer",
			"代码写完后执行 `gh pr ready`；现场 AC 不影响转为非 Draft，也不影响写 `Closes`。",
		);
	if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
		add(
			"conflict",
			`与 ${pr.baseRefName} 有冲突。`,
			"implementer",
			`\`git merge origin/${pr.baseRefName}\` 解决冲突后普通推送。`,
		);
	} else if (pr.mergeable === "UNKNOWN") {
		// GitHub computes mergeability lazily; until it answers, a conflict may
		// still be there, so the PR is not free of blockers.
		add(
			"mergeability-unknown",
			"GitHub 仍在计算可合并状态。",
			"github",
			"等 GitHub 算完后再读。",
		);
	} else if (pr.mergeStateStatus === "BEHIND" || behindBy > MAX_BEHIND) {
		add(
			"behind",
			`落后 ${pr.baseRefName} ${behindBy} 个提交。`,
			"implementer",
			`\`git merge origin/${pr.baseRefName}\` 后普通推送。`,
		);
	}
	return blockers;
}

// diagnose() turns the raw reads into blockers. Each blocker names who acts
// next: implementer, reviewer, releaser, user, or github (nothing to do).
export function diagnose(
	{ repository, pullRequest, behindBy = 0 },
	now = new Date(),
) {
	const pr = pullRequest;
	const blockers = [];
	const add = (kind, detail, owner, next) =>
		blockers.push({ kind, detail, owner, next });
	if (pr.state !== "OPEN") {
		return {
			number: pr.number,
			state: pr.state,
			mergeState: pr.mergeStateStatus,
			body: pr.body ?? "",
			blockers,
			summary: `PR 已是 ${pr.state}，无需处理。`,
		};
	}
	const rule = protectionFor(
		repository.branchProtectionRules?.nodes ?? [],
		pr.baseRefName,
	);
	blockers.push(...branchBlockers(pr, behindBy));
	const commit = pr.commits.nodes[0]?.commit;
	const checks = latestChecks(commit?.statusCheckRollup?.contexts?.nodes ?? []);
	const required = new Set(rule?.requiredStatusCheckContexts ?? []);
	const requiredChecks = checks.filter((check) => required.has(check.name));
	const failed = requiredChecks.filter((check) => FAILED.has(check.conclusion));
	if (failed.length > 0) {
		const first = failed.find((check) => check.url)?.url;
		add(
			"check-failed",
			`${failed.length} 个检查未通过：${failed.map((check) => `${check.name}（${check.conclusion}）`).join("、")}。${first ? ` 日志：${first}` : ""}`,
			"implementer",
			"读失败 job 的日志，确认需要改代码时再修复。全部被取消时，记录当前 head 和运行结果后交回主会话。",
		);
		blockers.at(-1).checkResults = failed;
	}
	const queued = requiredChecks
		.filter((check) =>
			["QUEUED", "PENDING", "WAITING", "REQUESTED"].includes(check.status),
		)
		.map((check) => ({ ...check, waited: minutesSince(check.createdAt, now) }))
		.filter(
			(check) => check.waited !== null && check.waited >= QUEUE_ALERT_MINUTES,
		);
	if (queued.length > 0) {
		add(
			"runner-queue",
			`${queued.length} 个检查排队超过 ${QUEUE_ALERT_MINUTES} 分钟（最长 ${Math.max(...queued.map((check) => check.waited))} 分钟）。`,
			"github",
			"由主会话记录当前 head 和待通过的检查，结束本轮，等巡检通知结果。排队期间不要取消或重跑。",
		);
	}
	const names = new Set(requiredChecks.map((check) => check.name));
	const missing = [...required].filter((name) => !names.has(name));
	const pending = (check) =>
		!check.completed || check.conclusion === "EXPECTED";
	const running =
		requiredChecks.some(pending) ||
		(missing.length > 0 && checks.some(pending));
	if (running && queued.length === 0) {
		add(
			"checks-running",
			"仍在等待必需检查通过。",
			"github",
			"记录当前 head 和待通过的检查，由主会话等待并在通过后唤醒评审 Agent。",
		);
	} else if (!running && missing.length > 0 && failed.length === 0) {
		add(
			"required-missing",
			`必需检查 ${missing.join("、")} 没有出现在当前 head 上。`,
			"reviewer",
			"核对当前 head 上的 workflow 触发条件、运行记录和必需检查名称，查明缺失原因后交回主会话。排查时保留当前提交和权限设置，勿取消或重跑运行。",
		);
	}
	const open = pr.reviewThreads.nodes.filter((thread) => !thread.isResolved);
	const fromAgent = open.filter((thread) =>
		PR_AGENT_LOGINS.has(thread.comments.nodes[0]?.author?.login),
	);
	const fromOthers = open.length - fromAgent.length;
	if (fromAgent.length > 0)
		add(
			"pr-agent-threads",
			`${fromAgent.length} 条 PR-Agent 讨论未解决。`,
			"reviewer",
			"逐条处理：值得改的退回实现，不改的回复理由后标为已解决。",
		);
	if (fromOthers > 0)
		add(
			"threads",
			`${fromOthers} 条其他作者的讨论未解决。`,
			"user",
			"由人处理这些讨论。",
		);
	if (rule?.requiresApprovingReviews) {
		add(
			"approval-required",
			`分支保护要求 ${rule.requiredApprovingReviewCount ?? 1} 个批准，与「不需要人工审批」的约定矛盾。`,
			"user",
			"确认分支保护设置；不要停下来等待批准。",
		);
	}
	if (pr.autoMergeRequest) {
		add(
			"legacy-auto-merge",
			"存在已有的 auto-merge 登记。",
			"reviewer",
			"由主会话或评审 Agent 执行 `gh pr merge <PR> --disable-auto`，再按工作流 Spec §9 推进。",
		);
	} else if (
		blockers.length === 0 &&
		requiredChecks.every((check) => PASSED.has(check.conclusion)) &&
		["CLEAN", "UNSTABLE"].includes(pr.mergeStateStatus)
	) {
		add(
			"reviewer-merge",
			"GitHub 显示当前 PR 可合入。",
			"reviewer",
			"回读当前完整 head、独立评审 PASS、PR-Agent、讨论和全部必需检查。全部通过后执行 `gh pr merge <PR> --squash --match-head-commit <完整 head SHA>`。",
		);
	}
	const summary =
		blockers.length === 0
			? "没有检测到阻塞项。请回读 GitHub 合入状态。"
			: blockers
					.map(
						(item) =>
							`原因：${item.detail} 该谁处理：${item.owner}。下一步：${item.next}`,
					)
					.join("\n");
	return {
		number: pr.number,
		// The PR body names its primary Issue, which routes the diagnosis.
		body: pr.body ?? "",
		head: commit?.oid ?? pr.headRefOid,
		mergeState: pr.mergeStateStatus,
		autoMerge: Boolean(pr.autoMergeRequest),
		requiresApproval: Boolean(rule?.requiresApprovingReviews),
		blockers,
		summary,
	};
}

function gh(args) {
	return JSON.parse(
		execFileSync("gh", args, {
			encoding: "utf8",
			timeout: 60_000,
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		}),
	);
}

export function readPullRequest(
	repository,
	number,
	{ api = gh, dir = stateDir(), ttlSeconds = 60, now = new Date() } = {},
) {
	const [owner, name] = repository.split("/");
	const cache = join(dir, "cache", `pr-${owner}-${name}-${number}.json`);
	if (
		existsSync(cache) &&
		now.getTime() - statSync(cache).mtimeMs < ttlSeconds * 1000
	) {
		return JSON.parse(readFileSync(cache, "utf8"));
	}
	const data = api([
		"api",
		"graphql",
		"-f",
		`query=${QUERY}`,
		"-F",
		`owner=${owner}`,
		"-F",
		`name=${name}`,
		"-F",
		`number=${number}`,
	]).data;
	const pr = data.repository.pullRequest;
	let behindBy = 0;
	if (pr.state === "OPEN") {
		behindBy =
			api([
				"api",
				`repos/${repository}/compare/${pr.baseRefName}...${pr.headRefOid}`,
				"--jq",
				"{behind_by}",
			]).behind_by ?? 0;
	}
	const result = { repository: data.repository, pullRequest: pr, behindBy };
	mkdirSync(join(dir, "cache"), { recursive: true, mode: 0o700 });
	const temp = `${cache}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(result), { mode: 0o600 });
	renameSync(temp, cache);
	return result;
}

export function main(argv = process.argv.slice(2), out = console.log) {
	const args = [...argv];
	const json = args.includes("--json");
	const repoIndex = args.indexOf("--repo");
	const repository =
		repoIndex >= 0 ? args[repoIndex + 1] : "AgoraIO-Extensions/agent-infra";
	const number = Number(
		String(args.find((value) => /^#?\d+$/.test(value)) ?? "").replace("#", ""),
	);
	if (!Number.isSafeInteger(number) || number < 1) {
		out(
			"用法：node scripts/dev-agents/pr-blockers.mjs <PR 编号> [--repo owner/name] [--json]",
		);
		return 1;
	}
	const result = diagnose(readPullRequest(repository, number));
	out(
		json
			? JSON.stringify(result, null, 2)
			: `PR #${result.number}（${result.mergeState}）\n${result.summary}`,
	);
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
