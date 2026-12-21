#!/usr/bin/env node
// Periodic patrol for this repository's Codex sessions. It reads open PRs,
// unresolved blockers in local state, deploy targets and global conditions,
// writes notices for the owning main sessions, and sends one message to a
// human for items no live session can act on. A resolved blocker, a check
// time and a blocker without a wait condition are notices too; an unread
// notice whose finding went away is withdrawn. With --wake a stopped owner
// with a new notice gets one content-free wake-up. When an owning session can
// no longer work, it writes a takeover request that the heartbeat turns into
// a new Desktop thread. Low disk space is cleaned with `cleanup.mjs --apply`,
// never a reason to stop. It never writes GitHub, never dispatches work and
// never triggers deploys.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	extractAgentSessionId,
	extractPrimaryIssueNumbers,
	parseClaimBlock,
	resolveIssueClaimDiagnostics,
} from "../../.github/scripts/pr-gates.mjs";
import { apply as applyCleanup, scan as scanCleanup } from "./cleanup.mjs";
import { refreshDetachedCheckout, repositoryRoot } from "./hook.mjs";
import {
	actionsJobLocator,
	BRANCH_KINDS,
	branchBlockers,
	diagnose,
	PR_AGENT_LOGINS,
	readPullRequest,
	requiredCheckResult,
} from "./pr-blockers.mjs";
import {
	githubReadError,
	isCheckPart,
	legacyCheckPull,
	mergePrFinding,
	patrolPrWaits,
	previewPrFactDelivery,
	renderPrFinding,
	withPrFactDelivery,
} from "./pr-wait.mjs";
import {
	ASK_ACTION_MAX,
	ASK_DEADLINE_HOURS,
	ASK_REASONS,
	addNotice,
	applyOwners,
	askProblems,
	blockerExpired,
	blockerResolutionEvent,
	blockerResolutionText,
	builtinBlocker,
	codexHome,
	codexQueue,
	codexQueued,
	codexSessions,
	DELIVERY_NOTICE_PREFIX,
	dropNotices,
	eventCheckSchedule,
	eventCheckSessions,
	LEASE_HOURS,
	lastTurnAt,
	lastTurnCwd,
	legacyPersonCheck,
	listBlockers,
	markBlocked,
	moveNotices,
	NOTIFY_TTL_HOURS,
	noticeSessions,
	ordinaryDeliveryBlocker,
	ownershipStamp,
	patrolHumanOccurrencesPath,
	peekNotices,
	pendingScopedHandoff,
	personCheckSchedule,
	personCheckText,
	personReviewAt,
	positiveNumber,
	productionBlockerCanResolve,
	readEventChecks,
	readLeases,
	readOwners,
	readPatrolHumanOccurrences,
	readTransferReceipts,
	reconcileDeliveryNotice,
	reconcileOwners,
	resolutionFact,
	retryScopedHandoffs,
	rewriteNotices,
	scopedDeliveryNotice,
	sessionBlocked,
	sessionInTurn,
	sessionStatus,
	stateDir,
	transferredResolution,
	turnStartedSince,
	UUID,
	updateBlocker,
	utcNow,
	validAsk,
	WAIT_CONDITIONS,
	waitingWakes,
	waitsForPull,
	wakeForNotices,
	withLeases,
	withLock,
	writeEventCheckNotice,
	writePersonCheckNotice,
} from "./state.mjs";

export { codexHome, codexQueue };

export const REPOSITORY = "AgoraIO-Extensions/agent-infra";
export const STALE_DRAFT_HOURS = 12;
export const WAKE_WINDOW_HOURS = 24;
export const TAKEOVER_TIMEOUT_MINUTES = 60;
export const TAKEOVER_REPEAT_HOURS = 24;
// A session must stay lost this long before its replacement thread is opened,
// so a user who has just opened a session to take the Issues over is not
// raced by a second one (ADR-0064).
export const TAKEOVER_GRACE_MINUTES = 30;
// A Codex owner whose lease expired is taken over too once a notice has
// waited this long unread (#5317).
export const BACKLOG_HOURS = 2;
export const MIN_FREE_GIB = 50;
// The items left after a cleanup that the user's item lists by name.
const CLEANUP_LISTED = 10;
// A wake-up still in Codex's queue this long after a deep link opened its
// thread is told to the user (#5473).
export const DEEP_LINK_WAIT_MINUTES = 5;
export const DEPLOY_TARGETS = ["production", "p1"];
const QUEUED_ALERT_MINUTES = 60;
const RUNNING_ALERT_MINUTES = 90;
const LOCK_STALE_MINUTES = 30;
const GIB = 1024 ** 3;

const PULLS_QUERY = `query($owner:String!,$name:String!){
repository(owner:$owner,name:$name){
branchProtectionRules(first:20){nodes{pattern requiredStatusCheckContexts}}
pullRequests(states:OPEN,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
number title url isDraft updatedAt mergeable mergeStateStatus baseRefName body
headRefOid isCrossRepository
labels(first:20){nodes{name}}
headRef{compare(headRef:"main"){aheadBy}}
comments(last:30){nodes{id createdAt updatedAt body author{login}}}
reviews(last:30,states:[APPROVED,CHANGES_REQUESTED,COMMENTED]){nodes{id submittedAt body author{login} commit{oid}}}
commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename
... on CheckRun{id databaseId name status conclusion startedAt completedAt detailsUrl checkSuite{workflowRun{databaseId runAttempt createdAt workflow{id databaseId name}}}}
... on StatusContext{context state targetUrl createdAt}}}}}}}}}}}`;

function hoursSince(iso, now) {
	const time = Date.parse(iso ?? "");
	return Number.isFinite(time) ? (now.getTime() - time) / 3_600_000 : 0;
}

const SUPERSEDED = [
	/\b(?:superseded|replaced|obsoleted)\s+by\s+(?:PR\s*)?#(\d+)/i,
	/(?:被|已被|已由|由)\s*(?:PR\s*)?#(\d+)\s*(?:替代|取代|替换)/,
	/改(?:由|用)\s*(?:PR\s*)?#(\d+)/,
];

export function supersededBy(texts) {
	for (const text of texts) {
		for (const pattern of SUPERSEDED) {
			const match = pattern.exec(String(text ?? ""));
			if (match) return Number(match[1]);
		}
	}
	return null;
}

// A lost session is gone for good and gets a takeover. A session blocked by
// the service is only reported to the user, who decides what to do. A Codex
// session whose lease expired with notices unread past BACKLOG_HOURS is not
// lost, but is taken over for its backlog (reason `backlog`).
const isLost = (status) => status === "gone";
const LOST_REASON = {
	gone: "已归档或找不到",
	backlog: `租约已过期（${LEASE_HOURS} 小时以上没有 hook 事件），且有超过 ${BACKLOG_HOURS} 小时未读的通知`,
};
// The notices of a Codex session whose lease expired that have waited past
// BACKLOG_HOURS, oldest first; none for a session that can still work, is
// lost or is not a Codex thread.
export function noticeBacklog(session, { status, dir, now }) {
	if (!UUID.test(String(session ?? "")) || status !== "idle") return [];
	let notices;
	try {
		notices = peekNotices(session, { dir, now });
	} catch {
		// An unreadable notice file holds no backlog to act on.
		return [];
	}
	return notices
		.filter((item) => hoursSince(item.at, now) > BACKLOG_HOURS)
		.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
const BACKLOG_LISTED = 10;
const issueList = (issues) => issues.map((issue) => `#${issue}`).join("、");

const line = (subject, problems, next) =>
	`${subject}：${problems.join("；")}。下一步：${next.join("；")}。`;

const agentPull = (pull) =>
	pull.labels.some((label) => label.startsWith("agent:"));

// The PR number a built-in `pr-<n>` blocker names, or null.
function pullNumber(key) {
	const match = /^pr-(\d+)$/.exec(key);
	return match ? Number(match[1]) : null;
}

// A diagnosis sentence as one clause of a finding.
const clause = (text) => String(text).replace(/。$/, "");

// pullFinding() is the one finding for an open Agent PR: how it stands against
// its base, whether it is superseded or its owner is lost, and, while a
// `pr-<n>` blocker waits on it, what its diagnosis says. How it stands against
// its base comes from the detailed diagnosis when one was read; the list
// snapshot only finds the candidates. Every item goes to the owning session of
// the PR's primary Issue and none to the user (ADR-0062); items GitHub still
// has to settle go nowhere. A PR whose primary Issue is closed gets no notice:
// closed Issues take part in no notice.
function pullFinding(
	pull,
	context,
	now,
	{ blocker, detail, covered = !!blocker } = {},
) {
	if (!agentPull(pull)) return null;
	const numbers = extractPrimaryIssueNumbers(pull.body);
	const issue = numbers.length === 1 ? numbers[0] : null;
	if (issue && context.issueOpen(issue) === false) return null;
	const problems = [];
	const checkResults = Array.isArray(pull.checkResults)
		? pull.checkResults
		: [];
	const local = context.owners[issue];
	const claim = context.issueRead(issue);
	const scope = {
		issue,
		pr: pull.number,
		head: pull.headSha,
		stamp: ownershipStamp(local),
		claimPeriod:
			claim?.complete && !claim?.error && claim.claim === local?.session
				? claim.claimPeriod
				: null,
	};
	const add = (kind, text, next, check) =>
		problems.push({ kind, text, next, ...(check ? { check } : {}) });
	const addNativeChecks = (results, next, state = pull.requiredChecks) => {
		for (const check of results) {
			const fact = {
				runId: check.runId,
				attempt: check.attempt,
				checkId: check.checkId,
				conclusion: String(check.conclusion).toLowerCase(),
				workflowId: check.workflowId,
				name: check.name,
			};
			const identity = createHash("sha256")
				.update(
					JSON.stringify([
						scope,
						fact,
						check.name,
						check.nodeId,
						check.finishedAt,
					]),
				)
				.digest("hex")
				.slice(0, 20);
			const locator = check.runId
				? `，${check.workflowName ?? (check.workflowId ? `workflow ${check.workflowId}` : "workflow")} run ${check.runId}${check.attempt ? ` / attempt ${check.attempt}` : ""}`
				: "";
			add(
				`checks:${pull.headSha}:${state}:${identity}`,
				`当前 head \`${pull.headSha}\` 的必需检查 ${check.name}（${fact.conclusion}${locator}）`,
				next,
				fact,
			);
		}
	};
	const idle = Math.floor(hoursSince(pull.updatedAt, now));
	const branch = detail
		? detail.blockers.filter((item) => BRANCH_KINDS.has(item.kind))
		: branchBlockers(pull, pull.behindBy);
	for (const item of branch) {
		if (item.owner === "github") continue;
		if (item.kind === "draft") {
			if (idle >= STALE_DRAFT_HOURS)
				add(
					"stale-draft",
					`Draft 已 ${idle} 小时没有动静`,
					"代码写完就 `gh pr ready`，不再需要就关闭",
				);
			else if (blocker) add("draft", clause(item.detail), clause(item.next));
			continue;
		}
		// Conflict and behind share one state: GitHub computes mergeability
		// lazily, so a PR can flip between them without anything changing.
		add("base", clause(item.detail), `实现 Agent ${clause(item.next)}`);
	}
	for (const item of blocker ? (detail?.blockers ?? []) : []) {
		if (BRANCH_KINDS.has(item.kind) || item.owner === "github") continue;
		if (
			item.kind === "check-failed" &&
			detail.head === pull.headSha &&
			item.checkResults?.some((check) => check.runId && check.attempt)
		) {
			addNativeChecks(item.checkResults, clause(item.next), "failed");
			continue;
		}
		add(
			item.kind,
			`${clause(item.detail)}（${item.owner}）`,
			clause(item.next),
		);
	}
	if (blocker?.status === "investigating" && blockerExpired(blocker, now))
		add(
			`expired:${blocker.claimedAt}`,
			`卡点 ${blocker.key} 的排查者 ${blocker.investigator} 已超时未更新`,
			"下一个登记的会话接手排查",
		);
	const replacement = supersededBy([pull.body, ...pull.comments]);
	if (replacement && replacement !== pull.number)
		add(
			"superseded",
			`正文或评论写明已被 #${replacement} 替代，但仍未关闭`,
			"确认替代关系后关闭本 PR",
		);
	// A PR whose current head passed its required checks with no review
	// conclusion for that head waits for its owner to dispatch the independent
	// review (workflow Spec §9). Its state names the head, so each head is
	// told once; the patrol does not dispatch the review itself.
	const reviewDue =
		!pull.isDraft &&
		pull.baseRefName === "main" &&
		!pull.crossRepository &&
		pull.requiredChecks === "passed" &&
		!!pull.headSha &&
		!pull.headReviewed;
	if (reviewDue)
		add(
			`review:${pull.headSha}`,
			`当前 head \`${pull.headSha}\` 的必需检查已通过，还没有这个 head 的独立评审结论`,
			"按工作流 Spec §9 派独立评审（巡检不派评审）",
		);
	const session =
		(issue && context.owners[issue]?.session) ||
		extractAgentSessionId(pull.body) ||
		null;
	const status = context.sessionStatus(session);
	// A current terminal check is actionable even if the owner ran a hook later.
	// A blocker or a review finding may already carry it; when no blocker waits on this
	// PR, not even one this round resolved (#5376): tell it the result. A review that is due already says the
	// checks passed. Its state names the head and the result, so each is told
	// once; the owner need not declare a blocker to hear it.
	const finished = Date.parse(pull.checksFinishedAt ?? "");
	const checksDone =
		!reviewDue &&
		!covered &&
		!context.pullWaited?.(pull.number) &&
		["passed", "failed"].includes(pull.requiredChecks) &&
		!!pull.headSha &&
		Number.isFinite(finished);
	if (checksDone && checkResults.length) {
		addNativeChecks(
			checkResults,
			pull.requiredChecks === "passed"
				? "按本会话当前 goal 继续推进这个 PR"
				: "读失败 job 的日志并处理结果",
		);
	} else if (checksDone) {
		const names = (pull.checkNames ?? []).join("、") || "必需检查";
		add(
			`checks:${pull.headSha}:${pull.requiredChecks}`,
			pull.requiredChecks === "passed"
				? `当前 head \`${pull.headSha}\` 的必需检查（${names}）在 ${utcNow(new Date(finished))} 通过`
				: `当前 head \`${pull.headSha}\` 的必需检查 ${names} 在 ${utcNow(new Date(finished))} 未通过`,
			pull.requiredChecks === "passed"
				? "按本会话当前 goal 继续推进这个 PR"
				: "读失败 job 的日志并修复；全部为 CANCELLED 且没有新提交时，重跑一次即可",
		);
	}
	if (context.takingOver?.(session))
		add(
			"owner-replacing",
			`负责会话 ${session} 已失效`,
			"巡检已安排新会话接替，接手后由它处理",
		);
	else if (isLost(status) || status === "missing")
		add(
			"owner-gone",
			!session
				? "找不到负责会话"
				: `负责会话 ${session} ${LOST_REASON[status] ?? LOST_REASON.gone}`,
			issue
				? `由一个主会话接手 Issue #${issue}（按 deliver 第 3 步），或关闭本 PR`
				: "由一个主会话接手或关闭本 PR",
		);
	if (problems.length === 0) return null;
	const subject = `PR #${pull.number}（${pull.title}）${pull.url}`;
	const suffix =
		status === "idle"
			? [`负责会话 ${session} 已 ${LEASE_HOURS} 小时以上没有回合（租约过期）`]
			: [];
	return renderPrFinding(
		{
			key: `pr-${pull.number}`,
			prFinding: { scope, subject, suffix, parts: problems },
			sessions: ["active", "idle"].includes(status) ? [session] : [],
			issues: issue ? [issue] : [],
			// A stopped owner is woken for actionable review and check results.
			wake: reviewDue || checksDone || problems.some((item) => item.check),
			human: false,
		},
		problems,
	);
}

// registrarSessions() is who hears about a failing deploy chain: the session
// that registered the blocker when it owns an open Issue, otherwise (a
// dispatched Agent owns none) the owner of the Issue it registered it for.
// Only a record from before registrars were kept falls back to the owner of
// the first Issue waiting on it; other waiters hear when it is resolved.
function registrarSessions(record, context) {
	const live = (id) => ["active", "idle"].includes(context.sessionStatus(id));
	const owning = Object.values(context.owners).some(
		(item) => item?.session === record.session,
	);
	if (record.session && owning && live(record.session)) return [record.session];
	const owner = (
		record.session || record.registeredFor
			? [record.registeredFor]
			: (record.waiting ?? [])
	)
		.map((issue) => context.owners[issue]?.session)
		.find((id) => id && live(id));
	return owner ? [owner] : [];
}

function waiterSessions(record, context) {
	const sessions = new Set();
	for (const issue of record.waiting ?? []) {
		const session = context.owners[issue]?.session;
		if (session && context.sessionStatus(session) === "active")
			sessions.add(session);
	}
	return [...sessions];
}

export const EXTERNAL_REMINDER_HOURS = 72;

// deadlinePassed() is whether the user's own task that can be undone is past
// its answer deadline: its owner then goes on with the recommended answer and
// the user can veto it afterwards (ADR-0064). An external party's task keeps
// its reminders instead.
const deadlinePassed = (ask, now) =>
	ask.who === "user" &&
	ask.reversible &&
	now.getTime() >= Date.parse(ask.deadline ?? "");

// askFinding() tells the user about one person's task. The user's own task is
// sent once, and again once when it is due: past its answer deadline it says
// it was taken as recommended and can be vetoed; without a deadline it
// reminds the user a day after it was registered. An external party's is
// sent when it appears and again after every 72 hours without an update, so
// the user can chase it.
function askFinding(record, ask, now, delivered = {}) {
	const list = issueList(record.waiting ?? []);
	const since = record.updatedAt ?? record.claimedAt;
	// A task registered while this round runs is newer than the round's start.
	const hours = Math.max(0, Math.floor(hoursSince(since, now)));
	const own = ask.who === "user";
	// An external party's task is new until it first reached the user, however
	// late that is; reminders count from that delivery (#5347).
	const reached = delivered[`ask-${record.key}`];
	const first =
		Date.parse(reached ?? "") >= Date.parse(since ?? "") ? reached : null;
	const reminders = first
		? Math.floor(Math.max(0, hoursSince(first, now)) / EXTERNAL_REMINDER_HOURS)
		: 0;
	if (deadlinePassed(ask, now)) {
		const issue = (record.waiting ?? [])[0] ?? "<n>";
		return {
			key: `ask-${record.key}`,
			state: "user:due",
			text: `已按推荐执行，回复可否决：${ask.action}（${list}；答复期限 ${ask.deadline} 已过）。推荐：${clause(ask.recommend)}；负责会话按它继续，并写进 Issue 的「已定 / 不做」一节。key：${record.key}。否决方式：在任意会话说出否决，由该会话执行 \`node scripts/dev-agents/state.mjs notify ${issue} "用户否决 ${record.key} 的默认执行：<否决内容>" --from <该会话 ID>\`，负责会话按否决回退。`,
			sessions: [],
			human: true,
		};
	}
	// Re-registering keeps claimedAt, so the reminder is sent once.
	const remind =
		own &&
		!ask.deadline &&
		hoursSince(record.claimedAt ?? since, now) >= ASK_DEADLINE_HOURS;
	// The request with its Issues and why only a person can act, then the
	// recommended answer and what happens if it is not done, then the key the
	// task is registered under and how to answer it from any session
	// (ADR-0064).
	const context = own
		? remind
			? `${ASK_REASONS[ask.reason]}；已等 ${ASK_DEADLINE_HOURS} 小时以上`
			: ASK_REASONS[ask.reason]
		: reminders === 0
			? "新登记"
			: `已等 ${hours} 小时没有更新，可以去催一下`;
	const deadline = ask.deadline ? `答复期限：${ask.deadline}` : "没有答复期限";
	return {
		key: `ask-${record.key}`,
		state: own ? (remind ? "user:remind" : "user") : `external:${reminders}`,
		text: `${own ? (remind ? "仍需要你" : "需要你") : `需要外部方 ${ask.who}`}：${ask.action}（${list}；${context}）。推荐：${clause(ask.recommend)}。不做会怎样：${clause(ask.ifNot)}。可回退：${ask.reversible ? "是" : "否"}；${deadline}。key：${record.key}。答复方式：在任意会话说出答复，由该会话执行 \`node scripts/dev-agents/state.mjs answer ${record.key} "<答复>" --from user\`。`,
		sessions: [],
		human: true,
		...(own || first ? {} : { firstDelivery: true }),
	};
}

// Only a live Codex thread can be woken: `codex queue` has nothing to run for
// a Kiro session, whatever its lease says.
const wakeable = (id, sessionStatus) =>
	UUID.test(String(id ?? "")) && ["active", "idle"].includes(sessionStatus(id));

// The live Codex sessions that own the Issues a blocker waits on, each with
// the Issues it owns among them, so each is told only about its own.
function ownedWaits(record, { owners, sessionStatus }) {
	const bySession = new Map();
	for (const issue of record.waiting ?? []) {
		const session = owners[issue]?.session;
		if (!wakeable(session, sessionStatus)) continue;
		bySession.set(session, [...(bySession.get(session) ?? []), issue]);
	}
	return bySession;
}

// unclassifiedWakeups() asks, once a day, the owner of each blocker the patrol
// cannot check to declare it again: a person's task not written for the user
// (ADR-0064) or without a wait condition, or a blocker without a wait
// condition.
// A `pr-<n>` key an older state.mjs accepted with a leading zero or past the
// safe integers (#5344). It cannot be registered again under that key, so its
// owner resolves it and, still waiting on the PR, registers the canonical key.
const legacyPullKey = (key) => /^pr-\d+$/.test(key) && !builtinBlocker(key);
// A value as one shell word: the registration commands the patrol prints are
// run as they are, so text with quotes, backticks or `$(` stays a literal.
const shellWord = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
// The options of a person's task written for the user (ADR-0064).
const ASK_USAGE = `--who user|<外部方> --action "<一句请求，${ASK_ACTION_MAX} 字以内>" --reason ${Object.keys(ASK_REASONS).join("|")} --recommend "<推荐答案>" --if-not "<不做会怎样>" --workaround "<考虑过的绕过方式，为什么不能自己绕过>" --reversible yes|no`;

function legacyPullText(record, issue, resolve) {
	const number = positiveNumber(record.key.slice(3).replace(/^0+(?=\d)/, ""));
	const canonical = number === null ? null : `pr-${number}`;
	return `巡检：卡点 ${record.key} 是旧版登记的非规范 PR key，现在不能再按这个 key 登记，巡检也不按它判断。${resolve}；${
		canonical
			? `仍在等 PR #${number}，就改登记规范 key：\`node scripts/dev-agents/state.mjs blocker open ${canonical} --agent <name> --issue ${issue}\``
			: "编号超出安全整数，不是本仓库的 PR；仍在等其他仓库的 PR 时登记 `--wait event`"
	}。`;
}

export function unclassifiedWakeups(
	records,
	{ owners, sessionStatus, woken = {}, now },
) {
	const day = `${utcNow(now).slice(0, 10)}T00:00:00Z`;
	const due = [];
	for (const record of records) {
		const human = record.key.startsWith("human-");
		// One registered before wait conditions that is written for the user
		// (ADR-0064) is declared again as it is, which adds the condition; any
		// other person's task is told what it lacks.
		const ask = human ? validAsk(record.ask) : null;
		const reviewAt = ask ? personReviewAt(record) : null;
		const missing =
			human && !ask
				? record.ask
					? askProblems(record.ask)
					: ["没有写明谁、做什么、为什么只能由人做"]
				: [];
		for (const [session, owned] of ownedWaits(record, {
			owners,
			sessionStatus,
		})) {
			const id = `${session}|unclassified-${record.key}|${day}`;
			if (woken[id]) continue;
			const issue = owned[0];
			const resolve = `处理完 \`state.mjs blocker update ${record.key} resolved --conclusion "<结果>"\``;
			due.push({
				id,
				session,
				key: record.key,
				issues: owned,
				text: legacyPullKey(record.key)
					? legacyPullText(record, issue, resolve)
					: ask
						? `巡检：卡点 ${record.key} 是声明等待条件之前登记的人工事项，巡检不会把它推送给用户。仍需要人做，用 \`node scripts/dev-agents/state.mjs blocker open ${record.key} --agent main --issue ${issue} --who ${shellWord(ask.who)} --action ${shellWord(ask.action)} --reason ${ask.reason} --recommend ${shellWord(ask.recommend)} --if-not ${shellWord(ask.ifNot)} --workaround ${shellWord(ask.workaround)} --reversible ${ask.reversible ? "yes" : "no"} --deadline ${ask.deadline ?? "none"}${reviewAt ? ` --check-at ${reviewAt}` : ""}\` 重新登记；已不需要就${resolve}。`
						: human
							? `巡检：卡点 ${record.key} 没有按 ADR-0064 写给用户本人（${missing.join("；")}），巡检不会把它推送给用户。只有四种原因可以等人：${Object.values(ASK_REASONS).join("、")}。属于其中一种，用 \`node scripts/dev-agents/state.mjs blocker open ${record.key} --agent main --issue ${issue} ${ASK_USAGE}\` 重新登记，编号和细节写进 Issue 评论；不属于就自己处理，${resolve}。`
							: `巡检：卡点 ${record.key} 没有等待条件，巡检判断不了它何时解除，也不会推送给用户。用 \`node scripts/dev-agents/state.mjs blocker open ${record.key} --agent main --issue ${issue} --wait ${WAIT_CONDITIONS.join("|")}\` 补登记（event 加 \`--conclusion "<在等什么>"\`，可加 \`--check-at <带时区的 ISO 时间>\`）；已不需要就${resolve}。`,
			});
		}
	}
	return due;
}

// A blocker's owner is woken for its check time at most this often.
export const CHECK_REPEAT_HOURS = 24;

function eventReviewText(record, issues, heading) {
	return `巡检：卡点 ${record.key} ${heading}（自然触发：${String(record.conclusion ?? "").slice(0, 200)}）。本会话负责的 ${issueList(issues)} 在等它。核对已验证的事件和实际在途工作，推进可执行的事项。条件已满足就用 \`state.mjs blocker update ${record.key} resolved --conclusion "<结果>"\` 解除。条件未变且没有具体新触发时，用原卡点、原 Issue 和相同结论重新登记一次，省略复查时间。保留原登记，等事件或 24 小时兜底复查。有新证据时更新等待条件，只有明确复查时间或窗口才用 \`--check-at <ISO 时间>\`。`;
}

const personReviewReceipt = (key, issue, at, registration) =>
	`person-review|${key}|${issue}|${at}${registration ? `|${registration}` : ""}`;

function recentCheckReceipt(
	woken,
	prefix,
	issue,
	checkAt,
	now,
	matches = () => true,
) {
	return Object.entries(woken).find(([id, at]) => {
		if (!id.startsWith(prefix)) return false;
		const woke = Date.parse(at);
		const age = now.getTime() - woke;
		const issues = id.slice(prefix.length).split("|")[1]?.split(",") ?? [];
		return (
			woke >= checkAt &&
			age >= 0 &&
			age < CHECK_REPEAT_HOURS * 3_600_000 &&
			issues.includes(String(issue)) &&
			matches(woke)
		);
	})?.[1];
}

function personReviewReceipts(blockers, woken, now) {
	const live = new Map();
	for (const record of blockers) {
		if (record.status === "resolved" || record.wait?.kind !== "person")
			continue;
		const at = personReviewAt(record);
		if (!at) continue;
		for (const issue of record.waiting ?? []) {
			const id = personReviewReceipt(
				record.key,
				issue,
				at,
				record.reviewRegistration,
			);
			// Carry forward a recent legacy delivery before it ages out.
			// A new explicit review must earn its own receipt.
			live.set(
				id,
				record.reviewRegistration || record.checkAtExplicit
					? null
					: recentCheckReceipt(
							woken,
							`check:${record.key}|`,
							issue,
							Date.parse(at),
							now,
							(woke) =>
								legacyPersonCheck(record, new Date(woke))?.kind === "review",
						),
			);
		}
	}
	return live;
}

// Explicit human reviews wake each Issue's owner once. Events and effective
// answer deadlines keep their daily fallback. Receipts follow the Issue
// across a handoff. At an effective deadline the recommendation takes
// precedence over a review (ADR-0064).
export function checkWakeups(
	records,
	{ owners, sessionStatus, woken = {}, now },
) {
	const due = [];
	for (const record of records) {
		if (record.status === "resolved") continue;
		const eventCheck = eventCheckSchedule(record);
		const personCheck = personCheckSchedule(record, now);
		const checkAt = Date.parse(eventCheck?.checkAt ?? personCheck?.at ?? "");
		if (!(now.getTime() >= checkAt)) continue;
		const prefix = eventCheck?.registration.startsWith("v2:")
			? `check-event:${record.key}|${eventCheck.registration}|`
			: personCheck?.registration
				? `check-person:${record.key}|${personCheck.registration}|`
				: `check:${record.key}|`;
		const covered = (issue) =>
			personCheck?.kind === "review"
				? Boolean(
						woken[
							personReviewReceipt(
								record.key,
								issue,
								personCheck.at,
								personCheck.registration,
							)
						],
					)
				: Boolean(recentCheckReceipt(woken, prefix, issue, checkAt, now));
		for (const [session, owned] of ownedWaits(record, {
			owners,
			sessionStatus,
		})) {
			// Only the Issues not yet woken for this check time.
			const waiting = owned.filter((issue) => !covered(issue));
			if (waiting.length === 0) continue;
			due.push({
				checkPrefix: prefix,
				session,
				key: record.key,
				issues: waiting,
				eventCheck,
				personCheck,
				text: personCheck
					? personCheckText(
							record.key,
							validAsk(record.ask),
							personCheck,
							session,
							waiting,
						)
					: eventReviewText(record, waiting, "到了复查时间"),
			});
		}
	}
	return due;
}

// A blocker evaluate() sends back to its owner to declare again: a person's
// task not written for the user (ADR-0064) or without a wait condition, or
// another blocker without one (ADR-0062).
const unclassifiedBlocker = (record) =>
	record.key.startsWith("human-")
		? !(record.wait?.kind === "person" && validAsk(record.ask))
		: !record.wait && !builtinBlocker(record.key);

// wakeNotices() is pure: the notices a round writes for resolved blockers,
// check times and blockers without a wait condition (`due`, each with the id
// its delivery is recorded under in woken.json and the key of its notice), and
// which of these notices still hold (`live`, as `<session>|<notice key>`). One
// holds while its blocker stays in that state and the session owns an Issue
// waiting on it, so an unread one about a state that changed is withdrawn.
// `unclassified` are the records evaluate() sent back; only those still
// unresolved and without a wait condition in `blockers`, read again after the
// round's resolutions, are reminded of, so a blocker resolved meanwhile is not
// (#4405).
export function wakeNotices(blockers, unclassified, options) {
	const fresh = new Map(blockers.map((record) => [record.key, record]));
	const pending = unclassified
		.map((record) => fresh.get(record.key))
		.filter(
			(record) =>
				record && record.status !== "resolved" && unclassifiedBlocker(record),
		);
	const transfers = new Map();
	const transferReceipts = (session) => {
		if (!options.dir) return new Set();
		if (!transfers.has(session))
			transfers.set(session, readTransferReceipts(session, options));
		return transfers.get(session);
	};
	const notices = (woken, lastActive, fresh) => [
		...resolutionNotices(blockers, {
			...options,
			groupPublications: options.woken,
			transferReceipts,
			woken,
			lastActive,
			fresh,
		}),
		...unclassifiedWakeups(pending, { ...options, woken }).map((item) => ({
			...item,
			kind: "unclassified",
			notice: `unclassified-${item.key}`,
		})),
		...checkWakeups(blockers, { ...options, woken }).map((item) => ({
			...item,
			kind: "check",
			notice: `check-${item.key}`,
		})),
	];
	// A resolution remains live while the owner is active too. Its hook
	// may not have consumed the notice yet.
	const live = notices({}, () => undefined);
	const woken = { ...options.woken };
	const personReviews = personReviewReceipts(blockers, woken, options.now);
	for (const [id, at] of personReviews) if (at && !woken[id]) woken[id] = at;
	return {
		due: notices(woken, options.lastActive, true),
		personReviews,
		live: live.map((item) => `${item.session}|${item.notice}`),
		liveDelivery: live.filter(
			(item) =>
				item.notice.startsWith(DELIVERY_NOTICE_PREFIX) ||
				item.blockerResolution,
		),
	};
}

const EVENT_REMINDER_MINUTES = 30;

function eventCheckStatus(
	check,
	issue,
	session,
	blockers,
	owners,
	claims,
	now,
) {
	const blocker = blockers.get(check.key);
	const schedule = eventCheckSchedule(blocker);
	if (blocker?.status === "resolved") return "resolved";
	if (schedule && Date.parse(schedule.checkAt) > Date.parse(check.checkAt))
		return "rescheduled";
	if (!blocker) return "unavailable";
	if (schedule?.registration !== check.registration) return "changed";
	const claim = claims?.get(issue);
	if (
		!blocker.waiting?.includes(issue) ||
		owners[issue]?.session !== session ||
		!Object.hasOwn(check.owners, issue) ||
		(claim?.complete && claim.claim !== session) ||
		claim?.open === false
	)
		return "unavailable";
	const unread = check.pending.includes(issue);
	if (check.owners[issue] !== ownershipStamp(owners[issue]))
		return unread ? "unread" : "unavailable";
	// Only a recovered receipt can extend the original claim boundary.
	const received = check.received?.[issue];
	const claimBoundary = (check.recovered?.[issue] && received) || check.at;
	if (Date.parse(claim?.claimedAt ?? "") > Date.parse(claimBoundary))
		return "unavailable";
	if (check.reviewed?.[issue]) return "reviewed";
	if (check.received?.[issue]) return "received";
	if (Date.parse(check.expiresAt) <= now.getTime()) return "expired";
	return unread ? "unread" : "unavailable";
}

function eventReviews(blockers, claims, { dir, now, stopped, enabled }) {
	const byKey = new Map(blockers.map((blocker) => [blocker.key, blocker]));
	const owners = readOwners({ dir });
	const reviews = { checks: [], due: [], live: [] };
	for (const session of eventCheckSessions({ dir })) {
		for (const check of readEventChecks(session, { dir, now })) {
			const notice = `event-reminder-${check.id}`;
			const eligible = [];
			for (const issue of check.issues) {
				const state = eventCheckStatus(
					check,
					issue,
					session,
					byKey,
					owners,
					claims,
					now,
				);
				reviews.checks.push({
					session,
					key: check.key,
					issue,
					state,
					at: check.at,
					checkAt: check.checkAt,
					...(check.received?.[issue]
						? { receivedAt: check.received[issue] }
						: {}),
					...(check.reviewed?.[issue]
						? { reviewedAt: check.reviewed[issue] }
						: {}),
					...(check.remindedIssues?.includes(issue)
						? { remindedAt: check.remindedAt }
						: {}),
				});
				if (
					state !== "received" ||
					now.getTime() >= Date.parse(check.expiresAt)
				)
					continue;
				reviews.live.push(`${session}|${notice}`);
				const claim = claims?.get(issue);
				if (
					claim?.open === true &&
					claim.type === "Issue" &&
					claim.complete &&
					!claim.error &&
					claim.claim === session &&
					now.getTime() - Date.parse(check.received[issue]) >=
						EVENT_REMINDER_MINUTES * 60_000
				)
					eligible.push(issue);
			}
			if (
				enabled &&
				!check.remindedAt &&
				eligible.length > 0 &&
				stopped(session)
			)
				reviews.due.push({
					session,
					key: check.key,
					notice,
					check,
					issues: eligible,
					text: eventReviewText(
						byKey.get(check.key),
						eligible,
						"的复查通知已收件，登记仍在等待",
					),
				});
		}
	}
	return reviews;
}

function deployProblems(result) {
	const problems = [];
	for (const item of result.active ?? []) {
		if (item.state === "queued" && item.minutes >= QUEUED_ALERT_MINUTES)
			problems.push({
				state: `queued:${item.run}`,
				text: `运行 ${item.run}（${item.command}）已排队 ${item.minutes} 分钟`,
			});
		else if (item.state !== "queued" && item.minutes >= RUNNING_ALERT_MINUTES)
			problems.push({
				state: `running:${item.run}`,
				text: `运行 ${item.run}（${item.command}）已进行 ${item.minutes} 分钟`,
			});
	}
	for (const finding of result.findings ?? []) {
		// A run attempted again is a new failure, so its owner sees only the
		// latest attempt (#4664). A first attempt keeps the state it had.
		const attempt =
			result.failure?.attempt > 1 ? `:${result.failure.attempt}` : "";
		if (finding.kind === "chain-failed")
			problems.push({
				state: `chain-failed:${result.failure?.run ?? ""}${attempt}`,
				text: clause(finding.detail),
				act: true,
			});
		else if (finding.kind === "cancelled")
			problems.push({
				state: `cancelled:${result.lastWrite?.run ?? ""}`,
				text: clause(finding.detail),
				act: true,
			});
		else if (finding.kind === "mirror")
			problems.push({
				state: `mirror:${result.images?.run ?? ""}:${result.images?.mirror ?? ""}`,
				text: clause(finding.detail),
				act: true,
			});
		else if (finding.kind === "status-readback")
			problems.push({
				state: `status-readback:${result.deployed?.run ?? ""}`,
				text: clause(finding.detail),
				act: true,
			});
	}
	return problems;
}

function blockerFinding(record, context, now) {
	const key = record.key;
	const sessions = waiterSessions(record, context);
	const waiting = issueList(record.waiting ?? []);
	const subject = `卡点 ${key}${waiting ? `（等待的 Issue：${waiting}）` : ""}`;
	const expired =
		record.status === "investigating" && blockerExpired(record, now)
			? [`排查者 ${record.investigator} 已超时未更新，下一个登记的会话会接手`]
			: [];
	// The expiry is part of the state so a timeout is delivered even when the
	// blocker itself has not changed since the last notice.
	const withExpiry = (states) =>
		[...states, ...(expired.length ? [`expired:${record.claimedAt}`] : [])]
			.sort()
			.join(",");
	// Only `pr-<number>` names a PR in this repository; a blocker on a PR
	// elsewhere (for example in the private deployment repository) declares an
	// `event` wait condition.
	if (pullNumber(key) !== null) {
		const result = context.pullDiagnosis(pullNumber(key));
		const resolved = pullResolution(result);
		if (resolved) return { resolve: resolved };
		// Without the open PR list this round, the PR may well be open and get
		// its one finding next round; its diagnosis alone is not sent.
		if (!context.pullsRead) return null;
		const actionable = result.blockers.filter(
			(item) => item.owner !== "github",
		);
		if (actionable.length === 0) return null;
		// Not in the open PR list (for example more than 100 open PRs) or no
		// Agent PR, so the diagnosis alone goes under the PR's key: to the
		// owner of its primary Issue, to nobody when that Issue is closed, and
		// to the waiting sessions when it names no primary Issue or its owner
		// cannot be reached.
		const primary = extractPrimaryIssueNumbers(result.body ?? "");
		const issue = primary.length === 1 ? primary[0] : null;
		if (issue && context.issueOpen(issue) === false) return null;
		const owner = issue ? context.owners[issue]?.session : null;
		const reachable =
			owner && ["active", "idle"].includes(context.sessionStatus(owner));
		return {
			key,
			state: withExpiry(actionable.map((item) => item.kind)),
			text: line(
				subject,
				[
					...actionable.map(
						(item) => `${clause(item.detail)}（${item.owner}）`,
					),
					...expired,
				],
				actionable.map((item) => clause(item.next)),
			),
			sessions: reachable ? [owner] : sessions,
			issues: issue ? [issue] : (record.waiting ?? []),
			// Only a registered person's task goes to the user (ADR-0062); the
			// waiting session registers one when a step needs the user.
			human: false,
		};
	}
	const target = key.slice("deploy-".length);
	if (record.kind === "deploy" && /^(?:production|p[1-5])$/.test(target)) {
		const result = context.deployStatus(target);
		const problems = deployProblems(result);
		if (problems.length === 0) {
			if (
				(result.active ?? []).length !== 0 ||
				result.lastWrite?.conclusion !== "success"
			)
				return null;
			const write = target === "production" ? result.settledWrite : null;
			const successStartedAt =
				write?.command === "deploy" && write.run === result.lastWrite?.run
					? write.startedAt
					: undefined;
			return productionBlockerCanResolve(record, successStartedAt)
				? {
						resolve: `巡检：${target} 最近一次写入成功，没有进行中的写入`,
						successStartedAt,
					}
				: null;
		}
		return {
			key: `blocker-${key}`,
			state: withExpiry(problems.map((item) => item.state)),
			text: line(
				subject,
				[...problems.map((item) => item.text), ...expired],
				[
					`发布 Agent 按 \`node deploy/release/queue-status.mjs --target ${target}\` 的下一步处理`,
				],
			),
			sessions: registrarSessions(record, context),
			human: false,
			// A failed, cancelled or unmirrored write, or a readback to run,
			// needs the registrar (#5498): it is woken, once per state. A write
			// only queued or running long is waited for.
			...(problems.some((item) => item.act) ? { wake: true } : {}),
		};
	}
	// Low disk space is no blocker: the patrol cleans it and tells the user what
	// is left (#5485), so a `disk` blocker registered before is resolved.
	if (key === "disk") return { resolve: "巡检：磁盘不作为卡点，由巡检清理" };
	if (key === "github") {
		const cleared = !context.globalKeys.has(key);
		return cleared ? { resolve: "巡检：条件已恢复" } : null;
	}
	return null;
}

// pullResolution() says why a PR no longer blocks: it is merged or closed, or
// its diagnosis has no blocker left. Blockers GitHub still has to settle (for
// example mergeability being computed) keep it open.
function pullResolution(result, subject = "PR") {
	if (result.state && result.state !== "OPEN")
		return `巡检：${subject} 已 ${result.state}`;
	if (result.blockers.length === 0)
		return `巡检：${subject} 没有阻塞项（${result.summary}）`;
	return null;
}

// waitResolution() checks the wait condition a blocker declared. A person's
// task and an event have no condition the patrol can read; their owners are
// woken at the check time instead (checkWakeups).
function waitResolution(record, context) {
	const wait = record.wait;
	if (wait.kind === "pr") {
		return pullResolution(context.pullDiagnosis(wait.pr), `PR #${wait.pr}`);
	}
	if (wait.kind === "deployed") {
		// The Release Receipt of the last successful deploy names its source;
		// an accept, an unknown receipt or an unmerged PR leaves this waiting.
		const deployed = context.deployStatus(wait.target).deployed;
		const merge = deployed?.sourceSha ? context.mergeCommit(wait.pr) : null;
		return merge && context.includes(deployed.sourceSha, merge)
			? `巡检：PR #${wait.pr} 已部署到 ${wait.target}（运行 ${deployed.run}，源提交 ${deployed.sourceSha.slice(0, 12)}）`
			: null;
	}
	if (wait.kind === "issue") {
		// Only an Issue GitHub answered for as closed meets it; a number that
		// did not resolve, a PR or a failed read is reported and keeps waiting.
		const read = context.issueRead(wait.issue);
		if (read?.type === "Issue")
			return read.open === false ? `巡检：Issue #${wait.issue} 已关闭` : null;
		throw new Error(
			read === undefined
				? `Issue #${wait.issue} 本轮没有读到`
				: read.type === "PullRequest"
					? `#${wait.issue} 是 PR，不是 Issue；改用 --wait pr:${wait.issue}`
					: `Issue #${wait.issue} 不存在`,
		);
	}
	if (wait.kind === "blocker") {
		const status = context.blockerStatus(wait.key);
		if (status === undefined)
			throw new Error(`被引用的卡点 ${wait.key} 不存在`);
		return status === "resolved" ? `巡检：卡点 ${wait.key} 已解除` : null;
	}
	return null;
}

function globalFindings(snapshot, activeSessions) {
	const findings = [];
	const github = snapshot.github;
	if (github?.error === "auth")
		findings.push({
			key: "github",
			state: "auth",
			text: line(
				"GitHub",
				["gh 返回 401，凭证失效"],
				["所有会话暂停 GitHub 操作，由用户执行 `gh auth login`"],
			),
		});
	else if (github?.error === "quota")
		findings.push({
			key: "github",
			state: "quota",
			text: line(
				"GitHub",
				[`API 配额已用尽，${github.reset ?? "稍后"} 恢复`],
				["恢复前不要重试 gh 调用；不需要人处理"],
			),
			human: false,
		});
	const disk = snapshot.disk;
	if (disk?.cleanup && disk.freeBytes < MIN_FREE_GIB * GIB)
		findings.push(diskFinding(disk));
	// A third-party bridge points Desktop at its own app-server through this
	// launchd variable; codex_app tools and the Chrome extension then fail.
	if (snapshot.codexCliPath)
		findings.push({
			key: "codex-bridge",
			state: snapshot.codexCliPath,
			text: line(
				"Codex Desktop",
				[
					`launchd 环境设置了 CODEX_CLI_PATH=${snapshot.codexCliPath}，第三方 bridge 会借此接管 Desktop 的 app-server，codex_app 工具和 Chrome 扩展会失效`,
				],
				[
					"由用户确认来源，卸载对应的 LaunchAgent，执行 `launchctl unsetenv CODEX_CLI_PATH` 后重启 Codex Desktop",
				],
			),
			sessions: [],
		});
	const wake = snapshot.codexWake;
	if (wake && wake.waiting.length > 0)
		findings.push(wakeFinding(wake, snapshot.owners ?? {}));
	return findings.map((item) => ({
		human: true,
		...item,
		sessions: item.sessions ?? activeSessions,
	}));
}

const isoTime = (at) => {
	const time = Date.parse(at ?? "");
	return Number.isFinite(time) ? utcNow(new Date(time)) : "未知时间";
};

const gib = (bytes) => Math.floor(bytes / GIB);
const cleanupTarget = (item) => item.path ?? item.branch ?? item.namespace;
// What the patrol result says about one item of the cleanup.
const cleanupEntry = (item) => ({
	type: item.type,
	target: cleanupTarget(item),
	reason: item.reason,
	...(item.error ? { error: item.error } : {}),
});

// diskFinding() asks the user about what `cleanup.mjs --apply` left while the
// space is still low after it (#5485), or about why the cleanup itself failed:
// the cleanup removes only what is safe, and the rest needs a person. Sessions keep working, so it is written for
// the user only (ADR-0064), and goes away once the space recovers.
function diskFinding({ freeBytes, cleanup }) {
	if (cleanup.error)
		return {
			key: "disk",
			state: "cleanup-failed",
			text: `需要你：查看巡检的磁盘清理为何失败（可用空间 ${gib(freeBytes)} GiB，低于 ${MIN_FREE_GIB} GiB；\`cleanup.mjs --apply\` 失败：${cleanup.error}）。推荐：在仓库根目录运行 \`node scripts/dev-agents/cleanup.mjs\` 查看清单和报错，修复后由下一轮巡检再清理；清单之外的大文件（例如 Docker 镜像与构建缓存）也可以清理。不做会怎样：可用空间继续低于 ${MIN_FREE_GIB} GiB，本地构建、镜像与集群可能因空间不足失败；各会话照常工作，不等这一项。可回退：是，查看清单不删除任何内容；没有答复期限。处理后不用答复：可用空间回到 ${MIN_FREE_GIB} GiB 以上后巡检撤回本项。`,
			sessions: [],
		};
	const removed = cleanup.items.filter((item) => item.done === true);
	const left = [
		...cleanup.items
			.filter((item) => item.done === false)
			.map((item) => `${cleanupTarget(item)}（删除失败：${item.error}）`),
		...cleanup.items
			.filter((item) => item.action === "keep")
			.map((item) => `${cleanupTarget(item)}（${item.reason}）`),
	];
	const listed =
		left.length === 0
			? "清单里没有剩下的项"
			: `剩下 ${left.length} 项要人确认：${left.slice(0, CLEANUP_LISTED).join("、")}${left.length > CLEANUP_LISTED ? " 等" : ""}`;
	return {
		key: "disk",
		state: "after-cleanup",
		text: `需要你：确认磁盘清理清单里剩下的项能否删除（可用空间 ${gib(freeBytes)} GiB，低于 ${MIN_FREE_GIB} GiB；巡检已执行 \`cleanup.mjs --apply\`，从 ${gib(cleanup.freeBefore)} GiB 起删除 ${removed.length} 项；${listed}）。推荐：用 \`node scripts/dev-agents/cleanup.mjs [--kubeconfig <文件>]\` 查看当前清单，删除确认不再需要的项；清单之外的大文件（例如 Docker 镜像与构建缓存）也可以清理。不做会怎样：可用空间继续低于 ${MIN_FREE_GIB} GiB，本地构建、镜像与集群可能因空间不足失败；各会话照常工作，不等这一项。巡检不能自己删：\`cleanup.mjs\` 只删除没有未提交改动、3 天内没有切换或提交、PR 已合入的 worktree 与分支，剩下的项可能有未提交改动、未合入的提交或仍在使用，namespace 与 PVC 只列出。可回退：否，删除不可恢复；没有答复期限。处理后不用答复：可用空间回到 ${MIN_FREE_GIB} GiB 以上后巡检撤回本项。`,
		sessions: [],
	};
}

// wakeFinding() asks the user to let stopped sessions run their wake-ups: a
// wake-up `codex queue` could not resume the thread for, or one still queued
// after a deep link opened its Desktop thread, waits in Codex's queue until
// the thread is opened by hand (#5473). It is written for the user
// (ADR-0064) and goes away once no wake-up waits.
function wakeFinding({ waiting }, owners) {
	const sessions = [...waiting].sort((a, b) =>
		a.session.localeCompare(b.session),
	);
	const listed = sessions.map(({ session, at, opened }) => {
		const issues = Object.entries(owners)
			.filter(([, item]) => item?.session === session)
			.map(([issue]) => Number(issue))
			.sort((a, b) => a - b);
		return `${session}${issues.length > 0 ? `（${issueList(issues)}）` : ""} 自 ${isoTime(at)}，${
			opened
				? `${isoTime(opened)} 用 codex:// 打开线程后仍在队列里`
				: "线程未能 resume"
		}`;
	});
	return {
		key: "codex-wake",
		state: sessions.map((item) => item.session).join(","),
		text: `需要你：让停着的会话收到唤醒（唤醒在 Codex 队列里等：${listed.join("、")}；只有用户本人能操作 Codex Desktop 和终端，巡检不代为启动 daemon、重启 Desktop 或改写 Codex 队列）。推荐：在 Codex Desktop 打开列出的线程，排着的唤醒随即开始回合；Codex CLI 的线程在终端用 \`codex resume <线程 ID>\` 重新打开。不做会怎样：列出的会话一直停着，它们负责的 Issue 不推进。可回退：是；没有答复期限。处理后不用答复：巡检读到没有在等的唤醒后撤回本项。`,
		sessions: [],
	};
}

// Group matching waits resolved together. An independent patrol resolution
// keeps its blocker notice even when an earlier notice has the same event.
function groupPatrolResolutions(
	resolutions,
	{ blockers = [], owners = {}, issueRead },
) {
	const events = new Map();
	const records = new Map(blockers.map((record) => [record.key, record]));
	for (const { key, resolutionEvent } of resolutions) {
		if (!resolutionEvent) continue;
		for (const issue of records.get(key).waiting ?? []) {
			const session = owners[issue]?.session;
			if (!session) continue;
			const id = `${session}|${resolutionEvent}`;
			const group = events.get(id) ?? new Set();
			group.add(key);
			events.set(id, group);
		}
	}
	const grouped = new Set(
		[...events.values()]
			.filter((group) => group.size > 1)
			.flatMap((group) => [...group]),
	);
	return resolutions.map(({ resolutionEvent, ...resolution }) => {
		if (!resolutionEvent) return resolution;
		if (grouped.has(resolution.key)) return { ...resolution, resolutionEvent };
		const record = records.get(resolution.key);
		const verified =
			waitingForDelivery(record, resolutionEvent) &&
			record.waiting?.some((issue) => {
				const read = issueRead?.(issue);
				return (
					read?.open && read.complete && read.claim === owners[issue]?.session
				);
			});
		return verified
			? { ...resolution, resolutionEvent, resolutionNotice: "blocker" }
			: resolution;
	});
}

// evaluate() is pure: it turns one snapshot into findings and blocker
// resolutions. Each finding names the sessions to notify and whether a human
// must be told.
export function evaluate(snapshot, now = new Date()) {
	const sessions = snapshot.sessions ?? new Map();
	const context = {
		owners: snapshot.owners ?? {},
		sessionStatus: (id) => sessionStatus(id, sessions, now),
		takingOver: (id) => !!id && (snapshot.takingOver?.has(id) ?? false),
		pullDiagnosis: snapshot.pullDiagnosis,
		pullsRead: Array.isArray(snapshot.pulls),
		mergeCommit: snapshot.mergeCommit ?? (() => null),
		includes: snapshot.includes ?? (() => false),
		deployStatus: snapshot.deployStatus,
		issueOpen: snapshot.issueOpen ?? (() => undefined),
		issueRead: snapshot.issueRead ?? (() => undefined),
		// When a session last ran a hook event (its lease), or its newest
		// rollout write without leases; undefined when unknown.
		lastActive: snapshot.lastActive ?? (() => undefined),
		// Whether an unresolved blocker waits on PR `number` (`pr:<n>`).
		pullWaited: (number) =>
			(snapshot.blockers ?? []).some(
				(record) =>
					record.status !== "resolved" &&
					record.wait?.kind === "pr" &&
					record.wait.pr === number,
			),
		blockerStatus: (key) =>
			(snapshot.blockers ?? []).find((record) => record.key === key)?.status,
	};
	const activeSessions = [
		...new Set(
			Object.values(context.owners)
				.map((item) => item.session)
				.filter((id) => context.sessionStatus(id) === "active"),
		),
	];
	const findings = globalFindings(snapshot, activeSessions);
	context.globalKeys = new Set(findings.map((item) => item.key));
	// Low disk space with no cleanup this round (a dry run, GitHub unavailable
	// or a failed cleanup after the user was told) leaves what was delivered
	// for the next round.
	const evaluated = new Set(
		snapshot.disk?.freeBytes < MIN_FREE_GIB * GIB && !snapshot.disk.cleanup
			? []
			: ["disk"],
	);
	if (snapshot.codexCliPath !== undefined) evaluated.add("codex-bridge");
	if (snapshot.codexWake !== undefined) evaluated.add("codex-wake");
	const unsettled = [];
	const unclassified = [];
	const errors = [...(snapshot.errors ?? [])];
	if (snapshot.github && snapshot.github.error !== "network")
		evaluated.add("github");
	const resolutions = [];
	// Each resolution names the registration it was about, so one declared
	// again before it is written keeps its new condition (updateBlocker).
	const resolve = (record, conclusion, successStartedAt) => {
		const wait = record.wait;
		let resolutionEvent;
		if (wait?.kind === "issue") resolutionEvent = `issue:${wait.issue}`;
		else if (wait?.kind === "blocker") {
			const upstream = snapshot.blockers?.find((item) => item.key === wait.key);
			resolutionEvent = blockerResolutionEvent(upstream);
		} else if (/^巡检：PR(?: #\d+)? 已 MERGED$/.test(conclusion)) {
			const pr = wait?.pr ?? pullNumber(record.key);
			if (pr) resolutionEvent = `pr:${pr}`;
		}
		resolutions.push({
			key: record.key,
			conclusion,
			updatedAt: record.updatedAt,
			wait: record.wait,
			registration: record.registration,
			successStartedAt,
			...(resolutionEvent && { resolutionEvent }),
		});
	};
	// A `pr-<n>` blocker on an open Agent PR joins that PR's one finding.
	const pullBlockers = new Map(
		(snapshot.blockers ?? [])
			.filter(
				(record) =>
					record.status !== "resolved" && pullNumber(record.key) !== null,
			)
			.map((record) => [pullNumber(record.key), record]),
	);
	const handled = new Set();
	let diagnosed = true;
	if (snapshot.pulls) {
		evaluated.add("pulls");
		for (const pull of snapshot.pulls) {
			const blocker = agentPull(pull) ? pullBlockers.get(pull.number) : null;
			if (blocker) handled.add(blocker.key);
			// GitHub computes mergeability lazily and answers UNKNOWN meanwhile.
			// Such a PR is skipped this round and keeps what was delivered, so a
			// conflict that is still there is not sent again next round.
			if (pull.mergeable === "UNKNOWN") {
				unsettled.push(`pr-${pull.number}`);
				continue;
			}
			// A PR a `pr-<n>` blocker waits on is read in detail, and the detailed
			// diagnosis is what its finding says; the list snapshot is only how
			// the PR was found.
			let detail = null;
			let waiting = blocker;
			if (blocker)
				try {
					detail = context.pullDiagnosis(pull.number);
					const resolved = pullResolution(detail);
					if (resolved) {
						resolve(blocker, resolved);
						waiting = undefined;
					}
				} catch (error) {
					// Without the diagnosis the finding is incomplete; skip it this
					// round and keep what was delivered, as for UNKNOWN.
					diagnosed = false;
					unsettled.push(`pr-${pull.number}`);
					errors.push(
						`${blocker.key}: ${error instanceof Error ? error.message : String(error)}`,
					);
					continue;
				}
			if (
				detail?.blockers.some((item) => item.kind === "mergeability-unknown")
			) {
				unsettled.push(`pr-${pull.number}`);
				continue;
			}
			const finding = pullFinding(pull, context, now, {
				blocker: waiting,
				detail,
				covered: !!blocker,
			});
			if (finding) findings.push(finding);
		}
	}
	if (snapshot.blockers) {
		let complete = diagnosed;
		const deployBlocked = new Set();
		for (const record of snapshot.blockers) {
			if (record.status === "resolved" || handled.has(record.key)) continue;
			if (record.kind === "deploy") deployBlocked.add(record.key.slice(7));
			// A person's task goes to the user only when it says who does what and
			// why; an older one without that goes back to its main session.
			// A person's task registered before wait conditions has an ask but
			// no declared wait; it goes back to its owner too (ADR-0062).
			if (record.key.startsWith("human-")) {
				const ask =
					record.wait?.kind === "person" ? validAsk(record.ask) : null;
				if (ask)
					findings.push(
						askFinding(record, ask, now, snapshot.askDelivered ?? {}),
					);
				else unclassified.push(record);
				continue;
			}
			// A blocker without a wait condition goes back to its owner to declare
			// one; it does not reach the user (ADR-0062).
			if (!record.wait && !builtinBlocker(record.key)) {
				unclassified.push(record);
				continue;
			}
			try {
				if (record.wait) {
					const resolved = waitResolution(record, context);
					if (resolved) resolve(record, resolved);
					continue;
				}
				const result = blockerFinding(record, context, now);
				if (result?.resolve)
					resolve(record, result.resolve, result.successStartedAt);
				else if (result) findings.push(result);
			} catch (error) {
				complete = false;
				if (pullNumber(record.key) !== null) unsettled.push(record.key);
				errors.push(
					`${record.key}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (complete) evaluated.add("blockers");
		evaluated.add("asks");
		context.deployBlocked = deployBlocked;
	}
	for (const target of snapshot.deployTargets ?? []) {
		if (context.deployBlocked?.has(target)) {
			evaluated.add(`deploy-${target}`);
			continue;
		}
		try {
			const result = context.deployStatus(target);
			evaluated.add(`deploy-${target}`);
			const problems = deployProblems(result);
			if (problems.length === 0) continue;
			const register = `state.mjs blocker open deploy-${target} --agent releaser`;
			const next = [
				`主会话派发布 Agent 排查。带 Issue 的派单先用 \`${register} --issue <派单 Issue>\` 登记`,
			];
			if (target === "production")
				next.push(
					`无 Issue 的 Daily 派单按 release 第 2 步用 \`${register}\` 登记`,
					"生产发版仍须有 Daily 生产发版派单或写明原因的紧急修复派单",
				);
			next.push(
				`再看 \`node deploy/release/queue-status.mjs --target ${target}\``,
			);
			findings.push({
				key: `deploy-${target}`,
				state: problems.map((item) => item.state).join(","),
				text: line(
					`部署目标 ${target}`,
					problems.map((item) => item.text),
					next,
				),
				// No blocker names who hears about this target, so the finding
				// stays in the patrol's result: only a registered person's task
				// reaches the user (ADR-0062), and a waiter hears when its own
				// condition is met.
				sessions: [],
				human: false,
			});
		} catch (error) {
			errors.push(
				`deploy-${target}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return {
		findings,
		resolutions: groupPatrolResolutions(resolutions, snapshot),
		evaluated: [...evaluated],
		unsettled,
		unclassified,
		errors,
	};
}

function readJson(path, fallback) {
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}

function writeJson(path, value) {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, path);
}

const scopeOf = (key) =>
	key.startsWith("pr-")
		? "pulls"
		: key.startsWith("blocker-")
			? "blockers"
			: key.startsWith("takeover-")
				? "takeover"
				: key.startsWith("ask-")
					? "asks"
					: key.startsWith("claim-")
						? "claims"
						: key.startsWith("blocked-")
							? "blocked"
							: key.startsWith("workdir-")
								? "workdir"
								: /^(?:resolved|check|unclassified|event-reminder)-/.test(key)
									? "wakes"
									: key;

// mergedPullState() is the state a PR's one finding has when it reports what
// the old PR scan (`scan`) and the old blocker diagnosis (`diagnosis`) had
// each delivered.
export function mergedPullState(scan, diagnosis) {
	const kinds = new Set();
	for (const state of [scan, diagnosis])
		for (const kind of String(state ?? "")
			.split(",")
			.filter(Boolean))
			kinds.add(kind === "conflict" || kind === "behind" ? "base" : kind);
	return [...kinds].sort().join(",");
}

// deliver() sends each (channel, key, state) once. Sessions get a notice in
// local state; human items are batched into one message through `notify`.
// Entries for findings that disappeared are forgotten, but only for scopes
// evaluated in this run and keys not left unsettled, so a failed or pending
// read does not cause a repeat later. Under the same rule an unread notice
// whose finding disappeared is withdrawn from each session that can still read
// it (`reads`); `kept` lists the `<session>|<key>` of notices written outside
// deliver() that still hold. A session that cannot read keeps its notices for
// whoever takes its Issues over.
function effectiveFinding(finding, original, sentState) {
	if (!finding) return null;
	const previous = new Set(String(sentState ?? "").split(","));
	const parts = finding.prFinding?.parts.filter(
		(part) => !previous.has(part.kind),
	);
	const checkContext =
		original.prFinding?.parts.some(isCheckPart) ||
		[...previous].some((kind) => isCheckPart({ kind }));
	if (parts && checkContext && !parts.length) return null;
	const waking = parts?.filter(
		(part) =>
			part.check ||
			part.kind.startsWith("checks:") ||
			part.kind.startsWith("review:"),
	);
	return {
		state: finding.state,
		wake: waking ? waking.length > 0 : finding.wake === true,
		...(waking?.length ? { parts: waking.map((part) => part.kind) } : {}),
	};
}

export function deliver(
	{ findings, evaluated, unsettled = [], kept = [], openPulls },
	{
		dir = stateDir(),
		now = new Date(),
		notify = null,
		dryRun = false,
		reads = () => true,
	} = {},
) {
	const folder = join(dir, "patrol");
	const sentPath = join(folder, "sent.json");
	const sent = readJson(sentPath, {});
	// When each external party's task first reached the user (#5347).
	const asksPath = join(folder, "asks.json");
	const asks = readJson(asksPath, {});
	const occurrencesPath = patrolHumanOccurrencesPath(dir);
	// A PR blocker used to have its own finding; what was delivered under it
	// and under the PR scan counts for the PR's one finding, in its terms: the
	// diagnosis' conflict and behind are the finding's `base`.
	for (const id of Object.keys(sent)) {
		const match = /^(.*)\|blocker-(pr-\d+)$/.exec(id);
		if (!match) continue;
		const merged = `${match[1]}|${match[2]}`;
		sent[merged] = mergedPullState(sent[merged], sent[id]);
		delete sent[id];
	}
	const seen = new Set();
	const notices = [];
	const observedHuman = [];
	for (const finding of findings) {
		for (const session of finding.sessions ?? []) {
			const id = `${session}|${finding.key}`;
			seen.add(id);
			if (
				!finding.prFinding?.parts.some((part) => part.check) &&
				sent[id] === finding.state
			)
				continue;
			if (dryRun && finding.prFinding) {
				const effective = previewPrFactDelivery(dir, session, finding);
				const planned = effectiveFinding(effective, finding, sent[id]);
				if (!planned || sent[id] === planned.state) continue;
				notices.push({
					session,
					finding: { ...effective, wake: planned.wake },
					id,
				});
			} else notices.push({ session, finding, id });
		}
		if (finding.human) {
			const id = `human|${finding.key}`;
			seen.add(id);
			observedHuman.push({ finding, id });
		}
	}
	const occurred = readPatrolHumanOccurrences(dir);
	let occurrencesChanged = false;
	const human = [];
	for (const item of observedHuman) {
		const { id, finding } = item;
		const state = createHash("sha256")
			.update(String(finding.state))
			.digest("hex");
		const previous = occurred[id];
		const sameOccurrence = previous?.state === state;
		const legacySent = sent[id] === finding.state;
		// The old sent file can seed a receipt during migration. After an
		// observed transition, the new occurrence must earn its own receipt.
		const delivered = sameOccurrence
			? (previous.delivered ?? legacySent)
			: !previous && legacySent;
		if (!delivered) human.push(item);
		if (dryRun || (sameOccurrence && previous.delivered !== undefined))
			continue;
		occurred[id] = {
			state,
			id: sameOccurrence ? previous.id : randomUUID(),
			delivered,
		};
		occurrencesChanged = true;
	}
	const result = {
		notices: notices.map((item) => ({
			session: item.session,
			key: item.finding.key,
			...(item.finding.wake === true ? { wake: true } : {}),
		})),
		human: human.map((item) => item.finding.key),
		humanSent: false,
		humanError: null,
		withdrawn: [],
	};
	// Patrol notices only: another session's notice (`notify|…`) has a "|" in
	// its key, which no patrol key has.
	const holds = new Set([...seen, ...kept]);
	const scopes = new Set(evaluated);
	const unsettledKeys = new Set(unsettled);
	const owners = readOwners({ dir });
	const retainedFindings = new Set();
	const gone = (session) => (item) =>
		!String(item.key).includes("|") &&
		pendingScopedHandoff(item, session, owners, now).length === 0 &&
		!holds.has(`${session}|${item.key}`) &&
		!retainedFindings.has(`${session}|${item.key}`) &&
		scopes.has(scopeOf(item.key)) &&
		!unsettledKeys.has(item.key);
	const withdrawErrors = [];
	for (const session of noticeSessions({ dir })) {
		if (!reads(session)) continue;
		try {
			// A pending rerun may remove the current finding. Its earlier unread
			// terminal check results still belong to the same responsible session.
			if (openPulls) {
				const retain = (notice) => {
					const legacyPull = legacyCheckPull(notice);
					if (legacyPull && gone(session)(notice)) {
						const pull = openPulls.get(legacyPull);
						const primary = extractPrimaryIssueNumbers(pull?.body ?? "");
						if (
							primary.length === 1 &&
							(notice.issues?.length
								? notice.issues.length === 1 && notice.issues[0] === primary[0]
								: true) &&
							owners[primary[0]]?.session === session
						)
							retainedFindings.add(`${session}|${notice.key}`);
						return notice;
					}
					const structured = notice.prFinding;
					if (
						!structured ||
						!gone(session)(notice) ||
						!openPulls.has(structured.scope.pr) ||
						owners[structured.scope.issue]?.session !== session
					)
						return notice;
					const parts = structured.parts.filter(isCheckPart);
					if (!parts.length) return notice;
					retainedFindings.add(`${session}|${notice.key}`);
					return parts.length === structured.parts.length
						? notice
						: renderPrFinding(notice, parts);
				};
				if (dryRun) peekNotices(session, { dir, now }).forEach(retain);
				else rewriteNotices(session, retain, { dir });
			}
			const dropped = dryRun
				? peekNotices(session, { dir, now }).filter(gone(session))
				: dropNotices(session, gone(session), { dir, now });
			for (const item of dropped)
				result.withdrawn.push({ session, key: item.key });
		} catch (error) {
			withdrawErrors.push(
				`withdraw ${session}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (dryRun) return result;
	result.errors = withdrawErrors;
	result.written = [];
	for (const item of notices) {
		try {
			const write = (finding) => {
				const effective = effectiveFinding(
					finding,
					item.finding,
					sent[item.id],
				);
				if (!effective) return false;
				const notice = addNotice(
					item.session,
					{
						key: finding.key,
						state: finding.state,
						text: finding.text,
						issues: finding.issues,
						prFinding: finding.prFinding,
					},
					{
						dir,
						now,
						...(finding.prFinding ? { mergeUnread: mergePrFinding } : {}),
						returnNotice: true,
					},
				);
				return {
					state: effective.state,
					wake: effective.wake,
					trigger: {
						key: notice.key,
						revision: notice.revision,
						...(effective.parts ? { parts: effective.parts } : {}),
					},
				};
			};
			const written = item.finding.prFinding
				? withPrFactDelivery(dir, item.session, item.finding, write)
				: write(item.finding);
			if (written) {
				sent[item.id] = written.state;
				const planned = result.notices.find(
					({ session, key }) =>
						session === item.session && key === item.finding.key,
				);
				if (planned && !written.wake) delete planned.wake;
				result.written.push({
					session: item.session,
					key: item.finding.key,
					wake: written.wake,
					trigger: written.trigger,
				});
			} else
				result.notices = result.notices.filter(
					({ session, key }) =>
						session !== item.session || key !== item.finding.key,
				);
		} catch (error) {
			result.errors.push(
				`${item.finding.key}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const done = new Set(evaluated);
	const pending = new Set(unsettled);
	const disappeared = (id) => {
		const key = id.slice(id.indexOf("|") + 1);
		return (
			!seen.has(id) &&
			!retainedFindings.has(id) &&
			done.has(scopeOf(key)) &&
			!pending.has(key)
		);
	};
	for (const id of Object.keys(occurred)) {
		if (!disappeared(id)) continue;
		delete occurred[id];
		occurrencesChanged = true;
	}
	if (occurrencesChanged) {
		// A failed call can still leave a notice for the local hook. Persist
		// the occurrence before calling the notifier so that a retry can
		// recognize it, even if the human has already seen the notice.
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		writeJson(occurrencesPath, occurred);
	}
	if (human.length > 0) {
		if (!notify) result.humanError = "没有配置 --notify，未发送";
		else {
			const message = [
				`agent-infra 巡检（${utcNow(now)}）需要你处理：`,
				...human.map((item) => `- ${item.finding.text}`),
			].join("\n");
			const outcome = notify(message);
			if (outcome === true) {
				result.humanSent = true;
				for (const item of human) {
					occurred[item.id].delivered = true;
					sent[item.id] = item.finding.state;
					if (item.finding.firstDelivery) asks[item.finding.key] = utcNow(now);
				}
				writeJson(occurrencesPath, occurred);
			} else result.humanError = String(outcome);
		}
	}
	for (const id of Object.keys(sent)) if (disappeared(id)) delete sent[id];
	// Tasks no longer open forget when they reached the user.
	if (done.has("asks"))
		for (const key of Object.keys(asks))
			if (!findings.some((finding) => finding.key === key)) delete asks[key];
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	writeJson(sentPath, sent);
	writeJson(asksPath, asks);
	return result;
}

// wakeups() is pure: for each blocker resolved within the window, one wake-up
// per owner session of the still-open Issues that waited on it. Ordinary
// notices keep the existing activity heuristic. Verified delivery results
// use exact publication receipts in resolutionNotices.
export function wakeups(
	blockers,
	{
		owners,
		sessionStatus,
		lastActive = () => undefined,
		woken = {},
		now,
		live = false,
	},
) {
	const due = [];
	for (const record of blockers) {
		if (record.status !== "resolved") continue;
		const at = Date.parse(record.updatedAt ?? "");
		// An issue published near the end of the trigger window may still
		// have its own unread lifetime. The live pass never creates a notice.
		const hours = WAKE_WINDOW_HOURS + (live ? NOTIFY_TTL_HOURS : 0);
		if (!(now.getTime() - at <= hours * 3_600_000)) continue;
		const issues = new Map();
		for (const issue of record.waiting ?? []) {
			const session = owners[issue]?.session;
			if (!wakeable(session, sessionStatus)) continue;
			if (!record.resolutionEvent && lastActive(session) >= at) continue;
			issues.set(session, [...(issues.get(session) ?? []), issue]);
		}
		for (const [session, waited] of issues) {
			const registration =
				record.wait?.kind === "event" && !record.resolutionEvent
					? record.eventResolution?.registration
					: undefined;
			const id = [
				session,
				record.key,
				...(registration ? [registration] : []),
				record.updatedAt,
			].join("|");
			if (!record.resolutionEvent && woken[id]) continue;
			const conclusion = String(record.conclusion ?? "").slice(0, 200);
			due.push({
				id,
				session,
				key: record.key,
				issues: waited,
				text: blockerResolutionText(record.key, conclusion, waited),
			});
		}
	}
	return due;
}

function deliveryReceiptId(record, event, owner, issue) {
	// A publication covers this particular wait and ownership period. The
	// event alone is shared by distinct registrations, including a re-open.
	const version = createHash("sha256")
		.update(
			JSON.stringify([
				record.key,
				record.wait ?? null,
				record.registration ?? [record.claimedAt, record.updatedAt],
				ownershipStamp(owner),
			]),
		)
		.digest("hex");
	return `delivery|${owner.session}|${event}|${issue}|${version}`;
}

function deliveryGroupId(record, event, owner, issue) {
	return `delivery-group${deliveryReceiptId(record, event, owner, issue).slice("delivery".length)}`;
}

function deliveredIssue(woken, id, now) {
	const at = woken?.[id];
	return Boolean(at) && hoursSince(at, now) <= WAKE_WINDOW_HOURS;
}

function waitingForDelivery(record, event) {
	if (record.status === "resolved" && record.resolutionEvent !== event)
		return false;
	const wait = record.wait;
	if (event.startsWith("pr:"))
		return waitsForPull(record, positiveNumber(event.slice(3)));
	if (!ordinaryDeliveryBlocker(record)) return false;
	if (wait.kind === "issue") return event === `issue:${wait.issue}`;
	return wait.kind === "blocker" && event.startsWith(`blocker:${wait.key}:`);
}

function hasLegacyDeliveryReceipt(record, event, owner, issue, { woken, now }) {
	const id = `delivery|${owner.session}|${event}|${issue}`;
	// Old receipts name the action, recipient and Issue. Reuse one only
	// when it also dates to this resolution and both relationships predate
	// it. Old timestamps have second precision, so equality can't order a
	// re-registration or handoff within that second.
	const resolved = Date.parse(record.updatedAt);
	return (
		woken?.[id] === record.updatedAt &&
		deliveredIssue(woken, id, now) &&
		waitingForDelivery(record, event) &&
		Date.parse(record.claimedAt) < resolved &&
		Date.parse(owner.since) < resolved
	);
}

// Several declared waits can be satisfied by one confirmed delivery event.
// Keep each wait's receipt, but publish one notice per event and session.
function resolutionNotices(blockers, options) {
	const records = new Map(blockers.map((record) => [record.key, record]));
	const notices = new Map();
	for (const item of wakeups(blockers, { ...options, live: !options.fresh })) {
		const record = records.get(item.key);
		const event = record.resolutionEvent;
		// Skip new delivery to the session that resolved this event. Keep an
		// already unread notice live through the normal reconciliation.
		if (
			options.fresh &&
			!event &&
			record.wait?.kind === "event" &&
			record.eventResolution?.session === item.session
		)
			continue;
		const fact = resolutionFact(record);
		if (options.fresh && fact) {
			const transfers = options.transferReceipts(item.session);
			item.issues = item.issues.filter(
				(issue) =>
					!transferredResolution(transfers, issue, options.owners[issue], fact),
			);
			if (!item.issues.length) continue;
		}
		const grouped =
			event &&
			(record.resolutionNotice !== "blocker" ||
				item.issues.some((issue) =>
					deliveredIssue(
						options.groupPublications,
						deliveryGroupId(record, event, options.owners[issue], issue),
						options.now,
					),
				));
		// Group membership is distinct from publication. It lets a known
		// registration finish a partial group without covering an independent
		// registration first declared in a later round.
		const groupReceipts = [];
		if (grouped && record.resolutionNotice !== "blocker") {
			for (const candidate of options.deliveryWaits ?? blockers) {
				if (
					!candidate.registration ||
					candidate.resolutionNotice === "blocker" ||
					!waitingForDelivery(candidate, event)
				)
					continue;
				for (const issue of candidate.waiting ?? []) {
					const owner = options.owners[issue];
					if (owner?.session === item.session)
						groupReceipts.push(deliveryGroupId(candidate, event, owner, issue));
				}
			}
		}
		const receipts = {};
		if (event) {
			item.issues = item.issues.filter((issue) => {
				if (
					options.deliveryOwner &&
					!options.deliveryOwner(issue, item.session, options.fresh)
				)
					return false;
				const owner = options.owners[issue];
				const receipt = deliveryReceiptId(record, event, owner, issue);
				if (
					options.fresh &&
					(deliveredIssue(options.woken, receipt, options.now) ||
						hasLegacyDeliveryReceipt(record, event, owner, issue, options))
				)
					return false;
				// This verified Issue already receives the source fact. Include
				// matching registrations known at publication, even if another
				// Issue kept their shared wait from being resolved this round.
				receipts[issue] = [receipt];
				for (const candidate of options.deliveryWaits ?? blockers) {
					if (
						candidate === record ||
						!candidate.registration ||
						!candidate.waiting?.includes(issue) ||
						!waitingForDelivery(candidate, event)
					)
						continue;
					receipts[issue].push(
						deliveryReceiptId(candidate, event, owner, issue),
					);
				}
				return true;
			});
			if (!item.issues.length) continue;
		}
		const notice = grouped
			? `${DELIVERY_NOTICE_PREFIX}${event}`
			: `resolved-${item.key}`;
		const blockerResolution = !grouped
			? {
					version:
						fact ??
						JSON.stringify([
							record.registration ?? record.claimedAt,
							record.updatedAt,
							event,
						]),
					conclusion: String(record.conclusion ?? "").slice(0, 200),
				}
			: undefined;
		const resolutionFacts = fact
			? Object.fromEntries(item.issues.map((issue) => [issue, [fact]]))
			: {};
		const identity = `${item.session}|${notice}`;
		const existing = notices.get(identity);
		if (existing) {
			existing.issues = [...new Set([...existing.issues, ...item.issues])];
			for (const issue of item.issues)
				if (resolutionFacts[issue])
					existing.resolutionFacts[issue] = [
						...(existing.resolutionFacts[issue] ?? []),
						...resolutionFacts[issue],
					];
			if (event) {
				existing.groupReceipts.push(...groupReceipts);
				for (const issue of item.issues) {
					existing.receipts[issue] ??= [];
					existing.receipts[issue].push(...receipts[issue]);
				}
			}
		} else
			notices.set(identity, {
				...item,
				kind: "resolved",
				notice,
				resolutionFacts,
				...(event && { event, receipts, groupReceipts }),
				...(blockerResolution && { blockerResolution }),
			});
	}
	return [...notices.values()];
}

// withResolutions() shows blockers as a round's resolutions would leave them,
// for a dry run that does not write them.
export function withResolutions(blockers, resolutions, now) {
	const resolved = new Map(resolutions.map((item) => [item.key, item]));
	return blockers.map((record) =>
		resolved.has(record.key)
			? {
					...record,
					status: "resolved",
					conclusion: resolved.get(record.key).conclusion,
					resolutionEvent: resolved.get(record.key).resolutionEvent,
					resolutionNotice: resolved.get(record.key).resolutionNotice,
					updatedAt: utcNow(now),
				}
			: record,
	);
}

// wake() sends each due item through `run` (the patrol writes it as a notice
// of `item.notice`) and records it in local state, so a failed send is retried
// next round and a sent one is not repeated.
export function readWakeReceipts(dir) {
	return readJson(join(dir, "patrol", "woken.json"), {});
}

export function wake(
	due,
	{
		dir = stateDir(),
		now = new Date(),
		dryRun = false,
		run,
		personReviews,
	} = {},
) {
	const list = (items) =>
		items.map(({ session, key, issues, notice }) => ({
			session,
			key,
			issues,
			...(notice ? { notice } : {}),
		}));
	if (dryRun) return { woken: list(due), errors: [] };
	const folder = join(dir, "patrol");
	const path = join(folder, "woken.json");
	const woken = readWakeReceipts(dir);
	for (const [id, at] of personReviews ?? [])
		if (at && !woken[id]) woken[id] = at;
	const sent = [];
	const errors = [];
	for (const item of due) {
		const outcome = run(item.session, item.text, item);
		if (outcome === true) {
			const ids =
				item.personCheck?.kind === "review"
					? item.issues.map((issue) =>
							personReviewReceipt(
								item.key,
								issue,
								item.personCheck.at,
								item.personCheck.registration,
							),
						)
					: item.event
						? [
								...item.issues.flatMap((issue) => item.receipts[issue]),
								...item.groupReceipts,
							]
						: item.checkPrefix
							? [
									`${item.checkPrefix}${item.session}|${item.issues.join(",")}|${utcNow(now)}`,
								]
							: [item.id];
			const at =
				item.eventCheck || item.personCheck ? now.toISOString() : utcNow(now);
			for (const id of ids) woken[id] = at;
			sent.push(item);
		} else if (outcome !== null)
			errors.push(`wake ${item.key} → ${item.session}: ${outcome}`);
	}
	for (const id of Object.keys(woken)) {
		if (id.startsWith("person-review|")) {
			if (personReviews && !personReviews.has(id)) delete woken[id];
			continue;
		}
		const at = Date.parse(
			id.startsWith("delivery|") || id.startsWith("delivery-group|")
				? woken[id]
				: id.slice(id.lastIndexOf("|") + 1),
		);
		if (!(now.getTime() - at <= WAKE_WINDOW_HOURS * 3_600_000))
			delete woken[id];
	}
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	writeJson(path, woken);
	return { woken: list(sent), errors };
}

function currentResolutionIssues(item, expected, current) {
	return item.issues.filter(
		(issue) =>
			expected[issue]?.session === item.session &&
			current[issue]?.session === item.session &&
			ownershipStamp(expected[issue]) === ownershipStamp(current[issue]),
	);
}

export function writeWakeNotices(
	due,
	{
		dir,
		now,
		dryRun,
		liveDelivery = [],
		resolutionOwners,
		personReviews,
		mergedPull,
	},
) {
	const id = (item) => `${item.session}|${item.notice}`;
	const live = new Map(liveDelivery.map((item) => [id(item), item]));
	const refreshed = new Set(due.map(id));
	const refreshErrors = [];
	const withCurrentOwner = (item, write) => {
		if (!resolutionOwners || item.kind !== "resolved")
			return write(item.issues);
		return withLock(dir, "owners", () =>
			write(
				currentResolutionIssues(item, resolutionOwners, readOwners({ dir })),
			),
		);
	};
	if (!dryRun) {
		for (const item of liveDelivery) {
			if (refreshed.has(id(item))) continue;
			try {
				withCurrentOwner(item, (issues) =>
					reconcileDeliveryNotice(item.session, item.notice, {
						live: issues,
						blockerResolution: item.blockerResolution,
						dir,
						now,
					}),
				);
			} catch (error) {
				refreshErrors.push(`refresh ${item.notice}: ${error.message}`);
			}
		}
	}
	const expiresAt = utcNow(
		new Date(now.getTime() + NOTIFY_TTL_HOURS * 3_600_000),
	);
	const result = wake(due, {
		dir,
		now,
		dryRun,
		personReviews,
		run: (session, text, item) => {
			try {
				if (item.eventCheck) {
					const written = writeEventCheckNotice(
						session,
						{
							notice: item.notice,
							check: { key: item.key, at: utcNow(now), ...item.eventCheck },
							issues: item.issues,
							text,
							expiresAt,
						},
						{ dir, now },
					);
					return written || null;
				}
				if (item.personCheck) {
					const issues = writePersonCheckNotice(
						session,
						{
							key: item.notice,
							state: item.kind,
							text,
							issues: item.issues,
							expiresAt,
							personCheck: item.personCheck,
						},
						{ dir, now },
					);
					if (!issues.length) return null;
					item.issues = issues;
					return true;
				}
				return withCurrentOwner(item, (issues) => {
					if (!issues.length) return null;
					if (
						item.kind === "resolved" &&
						scopedDeliveryNotice({ key: item.notice, state: item.kind })
					) {
						let stillLive = live.get(id(item))?.issues ?? item.issues;
						if (resolutionOwners)
							stillLive = currentResolutionIssues(
								{ ...item, issues: stillLive },
								resolutionOwners,
								readOwners({ dir }),
							);
						const written = reconcileDeliveryNotice(session, item.notice, {
							dir,
							now,
							expiresAt,
							due: issues,
							live: stillLive,
							mergedPull,
							blockerResolution: item.blockerResolution,
							resolutionFacts: item.resolutionFacts,
						});
						if (!written.length) return null;
						item.issues = written;
						return true;
					}
					addNotice(
						session,
						{
							key: item.notice,
							state: item.kind,
							text: text.replace(
								`本会话负责的 ${issueList(item.issues)} 在等它`,
								`本会话负责的 ${issueList(issues)} 在等它`,
							),
							issues,
							expiresAt,
						},
						{ dir, now },
					);
					item.issues = issues;
					return true;
				});
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		},
	});
	return { ...result, errors: [...refreshErrors, ...result.errors] };
}

// takeoverPrompt() is the first message of the replacement thread: who it
// replaces and why, the goal to keep and how to claim the Issues.
export function takeoverPrompt({
	session,
	reason,
	issues,
	objective,
	checkout,
	backlog = [],
}) {
	const skill = `${checkout}/.agents/skills/deliver/SKILL.md`;
	const list = issueList(issues);
	const why = LOST_REASON[reason] ?? LOST_REASON.gone;
	const waiting =
		backlog.length > 0
			? [
					"",
					`原会话有 ${backlog.length} 条积压的未读通知，本会话接手后由巡检转给本会话：`,
					...backlog
						.slice(0, BACKLOG_LISTED)
						.map(
							(item) =>
								`- ${item.at} ${String(item.text).replace(/\s+/g, " ").slice(0, 200)}`,
						),
					...(backlog.length > BACKLOG_LISTED
						? [`- 另有 ${backlog.length - BACKLOG_LISTED} 条`]
						: []),
				]
			: [];
	return [
		`[$deliver](${skill}) 接替会话 ${session}。`,
		"",
		`原会话${why}，不能再推进。巡检按用户授权开启本会话，接手它负责的未关闭 Issue：${list}。`,
		...waiting,
		"",
		"1. 用 create_goal 设定本会话的 goal，objective 原样使用下面这段：",
		"",
		"```text",
		objective || `[$deliver](${skill}) 推进 ${list} 直到关闭`,
		"```",
		"",
		`2. 按 deliver 第 3 步接手上面每个 Issue：发交接评论（\`Handoff-From\` 填 §5.3 计算出的当前认领会话，通常是 ${session}），再执行 \`node scripts/dev-agents/state.mjs own <Issue 编号> --session <本会话 ID> --force\`。`,
		"3. 进度以 GitHub 当前状态和 `node scripts/dev-agents/state.mjs show <Issue 编号>` 为准，不读取或重放原会话的对话；然后按 deliver 继续推进。",
	].join("\n");
}

// takeovers() is pure. A Codex session that can no longer work (archived or
// gone from disk), or whose lease expired with a notice backlog (`backlog`
// lists the notices unread past BACKLOG_HOURS), and still owns open Issues
// gets one request for a replacement thread. The heartbeat opens the thread and
// records it with --takeover-done; the replacement then claims the Issues,
// which completes the request. A request not taken up in time, or a second
// takeover of the same Issue within a day, goes to a human instead.
export function takeovers(
	owners,
	{
		sessionStatus,
		previous = {},
		objective = () => null,
		claimedAt = () => Number.NaN,
		backlog = () => [],
		checkout,
		now,
	},
) {
	const creatingIssues = new Set(
		Object.values(previous)
			.filter(creationPending)
			.flatMap((request) => request.issues),
	);
	const lost = new Map();
	for (const [issue, owner] of Object.entries(owners)) {
		if (creatingIssues.has(Number(issue))) continue;
		const status = sessionStatus(owner?.session);
		const stalled = !isLost(status) && backlog(owner?.session).length > 0;
		if (!isLost(status) && !stalled) continue;
		// An Issue claimed in the last TAKEOVER_GRACE_MINUTES (often by a session
		// the user just opened) is left out until the claim is older, unless a
		// takeover thread is already working on the session's Issues.
		const opened =
			previous[owner.session]?.dispatchedAt &&
			!previous[owner.session]?.completedAt;
		if (!opened && claimedRecently(claimedAt(Number(issue)), now)) continue;
		const entry = lost.get(owner.session) ?? {
			reason: stalled ? "backlog" : status,
			issues: [],
		};
		entry.issues.push(Number(issue));
		lost.set(owner.session, entry);
	}
	const requests = {};
	for (const [session, request] of Object.entries(previous)) {
		// Completed requests stay a day as history for the repeat rule, even
		// when the same session is lost again.
		if (request.completedAt) {
			if (
				request.dispatchedAt &&
				hoursSince(request.completedAt, now) < TAKEOVER_REPEAT_HOURS
			)
				requests[session] = request;
			continue;
		}
		// Keep unresolved creation available for write-back across claim changes.
		if (creationPending(request)) requests[session] = request;
		// Only a takeover that was opened counts toward the repeat rule; a request
		// whose session stopped being lost before that is dropped.
		if (!lost.has(session) && request.dispatchedAt)
			requests[session] = { ...request, completedAt: utcNow(now) };
	}
	const findings = [];
	for (const [session, { reason, issues }] of lost) {
		issues.sort((a, b) => a - b);
		const list = issueList(issues);
		const history = requests[session];
		if (history && creationPending(history)) continue;
		const old =
			history || previous[session]?.completedAt ? undefined : previous[session];
		const repeated =
			!!history ||
			(!old &&
				Object.values(requests).some(
					(request) =>
						request.dispatchedAt &&
						request.issues?.some((issue) => issues.includes(issue)),
				));
		if (repeated) {
			findings.push({
				key: `takeover-${session}`,
				state: "repeat",
				text: line(
					`会话 ${session}`,
					[
						`已失效，负责 ${list}；这些 Issue ${TAKEOVER_REPEAT_HOURS} 小时内已自动接替过一次，不再自动开新会话`,
					],
					["由用户在一个主会话中按 deliver 第 3 步接手，或决定暂停这些 Issue"],
				),
				sessions: [],
				human: true,
			});
			continue;
		}
		// A goal that cannot be read this round (null) keeps the one an earlier
		// round wrote into the request; only a new request falls back to the
		// default goal.
		const goal = objective(session) ?? old?.objective ?? null;
		const request = {
			...(old ?? { listedAt: utcNow(now) }),
			reason,
			issues,
			...(goal ? { objective: goal } : {}),
		};
		request.prompt = takeoverPrompt({
			session,
			reason,
			issues,
			objective: goal,
			checkout,
			backlog: backlog(session),
		});
		requests[session] = request;
		const since = request.dispatchedAt ?? request.listedAt;
		const allowed =
			TAKEOVER_TIMEOUT_MINUTES +
			(request.dispatchedAt ? 0 : TAKEOVER_GRACE_MINUTES);
		if (hoursSince(since, now) * 60 < allowed) continue;
		findings.push({
			key: `takeover-${session}`,
			state: request.dispatchedAt ? `stalled:${request.thread}` : "unopened",
			text: line(
				`会话 ${session}`,
				[
					request.dispatchedAt
						? `已失效，接替对话 ${request.thread} 开出 ${TAKEOVER_TIMEOUT_MINUTES} 分钟后仍未接手 ${list}`
						: `已失效，接替请求列出 ${TAKEOVER_GRACE_MINUTES + TAKEOVER_TIMEOUT_MINUTES} 分钟后仍没有开出对话（${list}）`,
				],
				[
					request.dispatchedAt
						? "查看接替对话是否在运行；不行就由用户在一个主会话中按 deliver 第 3 步接手"
						: "检查巡检 heartbeat 是否在运行、能否调用 create_thread；不行就由用户在一个主会话中按 deliver 第 3 步接手",
				],
			),
			sessions: [],
			human: true,
		});
	}
	return { requests, findings };
}

// blockedFindings() tells the user once about each session the service has
// blocked, with the open Issues it owns; nothing else is done for it.
export function blockedFindings(owners, { sessionStatus }) {
	const sessions = new Map();
	for (const [issue, owner] of Object.entries(owners)) {
		if (sessionStatus(owner?.session) !== "blocked") continue;
		sessions.set(owner.session, [
			...(sessions.get(owner.session) ?? []),
			Number(issue),
		]);
	}
	return [...sessions].map(([session, issues]) => {
		issues.sort((a, b) => a - b);
		return {
			key: `blocked-${session}`,
			state: issues.join(","),
			text: `会话 ${session} 已被服务端封禁，它负责 ${issueList(issues)}。`,
			sessions: [],
			human: true,
		};
	});
}

// workdirFindings() is pure: a Codex session that owns open Issues and can
// still work, but whose last turn ran in a directory that no longer exists
// (its worktree was cleaned up), is told where to go on, once per directory
// (#5454). Its hooks run from their own checkout meanwhile.
export function workdirFindings(owners, { sessionStatus, cwdOf, exists }) {
	const sessions = new Map();
	for (const [issue, owner] of Object.entries(owners)) {
		const session = owner?.session;
		if (!UUID.test(String(session ?? ""))) continue;
		if (!["active", "idle"].includes(sessionStatus(session))) continue;
		sessions.set(session, [...(sessions.get(session) ?? []), Number(issue)]);
	}
	const findings = [];
	for (const [session, issues] of sessions) {
		const cwd = cwdOf(session);
		if (typeof cwd !== "string" || exists(cwd)) continue;
		issues.sort((a, b) => a - b);
		findings.push({
			key: `workdir-${session}`,
			state: cwd,
			text: `巡检：本会话最近一个回合的工作目录 ${cwd} 已不存在（例如所在的 worktree 已被清理），本会话负责 ${issueList(issues)}。hook 改按它自己所在的 checkout 为本会话续租约、注入通知。下一步：\`cd\` 到仍存在的 worktree 继续，或按开发 Harness 用 \`node scripts/dev-preflight.mjs worktree <目录> <分支>\` 从最新 main 新建一个；不要在已删除的目录里运行命令。`,
			sessions: [session],
			human: false,
		});
	}
	return findings;
}

const claimedRecently = (at, now) =>
	now.getTime() - Number(at) < TAKEOVER_GRACE_MINUTES * 60_000;

// splitTakeovers() decides which requests takeover.json lists, the file the
// heartbeat opens threads for; the rest wait in takeover-waiting.json. A
// request whose thread is not open yet waits while it is younger than the
// grace period, and unless `recheck`, the claims and local ownership read
// again just before writing, still gives each of its Issues to the lost
// session with no claim in the last TAKEOVER_GRACE_MINUTES. Without that read
// (null), nothing new is listed this round.
export function splitTakeovers(requests, now, recheck = null) {
	const ready = {};
	const waiting = {};
	const confirmed = (session, issues) =>
		!!recheck &&
		(issues ?? []).every((issue) => {
			const local = recheck.owners[issue]?.session;
			const read = recheck.claims.get(Number(issue));
			return (
				(local === undefined || local === session) &&
				read?.open === true &&
				read.complete === true &&
				(!read.claim || read.claim === session) &&
				!claimedRecently(Date.parse(read.claimedAt ?? ""), now)
			);
		});
	for (const [session, request] of Object.entries(requests ?? {})) {
		const hold =
			!request.dispatchedAt &&
			!request.completedAt &&
			(creationPending(request) ||
				hoursSince(request.listedAt, now) * 60 < TAKEOVER_GRACE_MINUTES ||
				!confirmed(session, request.issues));
		(hold ? waiting : ready)[session] = request;
	}
	return { ready, waiting };
}

const creationPending = (request) =>
	!!request?.creation && !request.dispatchedAt;

// A move can leave both copies if interrupted. A returned ID takes precedence
// over the reservation, which in turn takes precedence over an unstarted copy.
const takeoverRequest = (ready, waiting) =>
	ready?.dispatchedAt || !creationPending(waiting)
		? (ready ?? waiting)
		: waiting;

function takeoverRecovery(session, { id, startedAt }) {
	return `会话 ${session} 的创建结果待核对（${id}，${startedAt}）。在原巡检回合核对 create_thread 的调用和结果。确认创建用 --takeover-done ${session} <对话 ID> ${id}。确认未创建用 --takeover-not-created ${session} ${id}。仍未知则保留原操作，不再调用 create_thread。`;
}

// The Issues of the requests that can still be listed for creation.
const unopenedIssues = (requests) =>
	Object.values(requests ?? {})
		.filter(
			(request) =>
				!request.dispatchedAt &&
				!request.completedAt &&
				!creationPending(request),
		)
		.flatMap((request) => request.issues ?? []);

const pendingTakeovers = (requests) =>
	Object.entries(requests ?? {})
		.filter(([, request]) => !request.completedAt)
		.map(([session, request]) => ({ session, ...request }));

// markTakeover() records that the heartbeat opened the replacement thread.
export function markTakeover(
	session,
	thread,
	{ dir = stateDir(), now = new Date(), creationId } = {},
) {
	if (typeof thread !== "string" || !thread.trim())
		throw new Error("缺少接替对话的 threadId");
	const release = acquireLock(dir);
	if (!release) throw new Error("巡检正在运行，稍后重试");
	try {
		const path = join(dir, "patrol", "takeover.json");
		const waitingPath = join(dir, "patrol", "takeover-waiting.json");
		const requests = readJson(path, {});
		const waiting = readJson(waitingPath, {});
		const held = waiting[session];
		const request = takeoverRequest(
			requests[session],
			creationPending(held) ? held : undefined,
		);
		if (!request || (creationId && request.creation?.id !== creationId))
			throw new Error(`没有会话 ${session} 的待接替请求`);
		if (request.dispatchedAt && request.thread === thread) return request;
		if (request.completedAt)
			throw new Error(`没有会话 ${session} 的待接替请求`);
		if (request.dispatchedAt)
			throw new Error(`会话 ${session} 已记录接替对话 ${request.thread}`);
		requests[session] = { ...request, dispatchedAt: utcNow(now), thread };
		// Patrol prefers the ready file if interrupted between these writes.
		writeJson(path, requests);
		if (held?.creation) {
			delete waiting[session];
			writeJson(waitingPath, waiting);
		}
		return requests[session];
	} finally {
		release();
	}
}

// Release only the named operation once the creator confirms it had no effect.
// The next patrol rechecks ownership before listing the request again.
export function markTakeoverNotCreated(
	session,
	creationId,
	{ dir = stateDir() } = {},
) {
	const release = acquireLock(dir);
	if (!release) throw new Error("巡检正在运行，稍后重试");
	try {
		const path = join(dir, "patrol", "takeover-waiting.json");
		const waiting = readJson(path, {});
		const request = waiting[session];
		const readyPath = join(dir, "patrol", "takeover.json");
		const ready = readJson(readyPath, {});
		if (
			!creationId ||
			ready[session]?.dispatchedAt ||
			!creationPending(request) ||
			request.creation.id !== creationId
		)
			throw new Error(`没有会话 ${session} 匹配的待核对创建结果`);
		if (ready[session]) {
			delete ready[session];
			writeJson(readyPath, ready);
		}
		delete request.creation;
		writeJson(path, waiting);
	} finally {
		release();
	}
}

// checkTakeover() runs right before the heartbeat opens a thread for a
// listed request: it reads the claims (without the comment cache) and the
// local ownership of the request's Issues again. Only a request that still
// gives every Issue to the lost session, with no claim in the last
// TAKEOVER_GRACE_MINUTES, may be opened, with the prompt returned here (the
// request may have changed since the heartbeat read takeover.json); otherwise,
// or when the read fails, it goes back to takeover-waiting.json for the next
// patrol round.
export async function checkTakeover(
	session,
	{ dir = stateDir(), github = null, now = new Date() } = {},
) {
	const release = acquireLock(dir);
	if (!release) return { ok: false, reason: "巡检正在运行，稍后重试" };
	try {
		const path = join(dir, "patrol", "takeover.json");
		const waitingPath = join(dir, "patrol", "takeover-waiting.json");
		const requests = readJson(path, {});
		const waiting = readJson(waitingPath, {});
		const request = takeoverRequest(requests[session], waiting[session]);
		if (creationPending(request))
			return { ok: false, reason: takeoverRecovery(session, request.creation) };
		if (!requests[session] || request.completedAt || request.dispatchedAt)
			return { ok: false, reason: `没有会话 ${session} 待开出的接替请求` };
		let recheck = null;
		let reason = "";
		try {
			github ??= await githubAdapter({ dir });
			recheck = {
				owners: readOwners({ dir }),
				claims: issueClaims(
					github.issues(request.issues, {
						fresh: true,
						request: roundReads().request,
					}),
				),
			};
		} catch (error) {
			reason = `读取失败：${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
		}
		const { ready } = splitTakeovers(
			{ [session]: { ...request, listedAt: utcNow(new Date(0)) } },
			now,
			recheck,
		);
		const creation = ready[session]
			? { id: randomUUID(), startedAt: utcNow(now) }
			: null;
		// Preserve the original deadline if the move is interrupted. Grant
		// creation only after both the waiting record and the public list agree.
		waiting[session] = creation ? { ...request, creation } : request;
		writeJson(waitingPath, waiting);
		delete requests[session];
		writeJson(path, requests);
		if (creation)
			return {
				ok: true,
				issues: request.issues,
				prompt: request.prompt,
				creationId: creation.id,
				recovery: takeoverRecovery(session, creation),
			};
		return {
			ok: false,
			reason:
				reason ||
				`${issueList(request.issues)} 已有新认领或负责关系变化，请求退回等待`,
		};
	} finally {
		release();
	}
}

// The goal of a Codex thread lives in the Desktop goals database.
export async function threadObjective(home, id) {
	const name = existsSync(home)
		? readdirSync(home)
				.filter((file) => /^goals_\d+\.sqlite$/.test(file))
				.sort(
					(a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]),
				)[0]
		: undefined;
	if (!name) return null;
	try {
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(join(home, name), { readOnly: true });
		try {
			return (
				db
					.prepare("SELECT objective FROM thread_goals WHERE thread_id = ?")
					.get(id)?.objective ?? null
			);
		} finally {
			db.close();
		}
	} catch {
		return null;
	}
}

// launchdCodexCliPath() reads the variable a bridge sets to take over Desktop;
// undefined where launchd does not exist or cannot be read.
export function launchdCodexCliPath(run = spawnSync, os = platform()) {
	if (os !== "darwin") return undefined;
	const result = run("launchctl", ["getenv", "CODEX_CLI_PATH"], {
		encoding: "utf8",
		timeout: 10_000,
	});
	return result.status === 0 ? String(result.stdout ?? "").trim() : undefined;
}

// roundReads() runs each distinct read once per patrol round: a repeat gets
// the first answer or the first failure again. After a read returns 401 or an
// exhausted quota, no further read runs in the round.
export function roundReads() {
	const results = new Map();
	const failures = new Map();
	let stopped = null;
	const rememberStop = (error) => {
		const reason = githubReadError(error);
		if (!stopped && reason) {
			const text = `${error?.stderr ?? ""}${error instanceof Error ? error.message : String(error)}`;
			stopped = {
				githubError: reason,
				message: `GitHub 读取本轮已停止：${text.split("\n").find(Boolean)?.slice(0, 160) ?? ""}`,
			};
		}
		return reason;
	};
	const request = (fetch) => {
		if (stopped) throw new Error(stopped.message);
		try {
			return fetch();
		} catch (error) {
			rememberStop(error);
			throw error;
		}
	};
	return {
		get stopped() {
			return Boolean(stopped);
		},
		request,
		async requestAsync(fetch) {
			if (stopped)
				return { unavailable: true, githubError: stopped.githubError };
			try {
				const result = await request(fetch);
				if (result?.unavailable && !stopped)
					stopped = {
						githubError: result.githubError,
						message: "GitHub 读取本轮已停止",
					};
				return result;
			} catch (error) {
				const githubError = rememberStop(error);
				if (githubError) return { unavailable: true, githubError };
				throw error;
			}
		},
		read(key, fetch) {
			if (results.has(key)) return results.get(key);
			if (failures.has(key)) throw failures.get(key);
			try {
				const value = request(fetch);
				results.set(key, value);
				return value;
			} catch (error) {
				failures.set(key, error);
				throw error;
			}
		},
	};
}

function graphqlRateLimited(output) {
	if (!output?.includes('"RATE_LIMITED"')) return false;
	try {
		const { errors } = JSON.parse(output);
		return (
			Array.isArray(errors) &&
			errors.some(
				(error) =>
					error?.type === "RATE_LIMITED" ||
					error?.extensions?.code === "RATE_LIMITED",
			)
		);
	} catch {
		return false;
	}
}

function gh(args, timeout = 60_000) {
	const graphql = args[0] === "api" && args[1] === "graphql";
	const rateLimited = () =>
		Object.assign(new Error("GitHub GraphQL: RATE_LIMITED"), {
			code: "RATE_LIMITED",
		});
	let output;
	try {
		output = execFileSync("gh", args, {
			encoding: "utf8",
			timeout,
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		if (graphql && graphqlRateLimited(error?.stdout?.toString()))
			throw rateLimited();
		throw error;
	}
	if (graphql && graphqlRateLimited(output)) throw rateLimited();
	return output;
}

export function githubStatus(run = gh, attempts = 3) {
	let last = "";
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const resources = JSON.parse(run(["api", "rate_limit"])).resources;
			const empty = ["core", "graphql"].filter(
				(name) => resources?.[name]?.remaining === 0,
			);
			if (empty.length === 0) return {};
			const reset = Math.max(
				...empty.map((name) => resources[name].reset ?? 0),
			);
			return {
				error: "quota",
				reset: reset ? utcNow(new Date(reset * 1000)) : null,
			};
		} catch (error) {
			last = `${error?.stderr ?? ""}${error instanceof Error ? error.message : String(error)}`;
			if (/HTTP 401|Bad credentials|gh auth login|authentication/i.test(last))
				return { error: "auth" };
		}
	}
	return { error: "network", detail: last.split("\n")[0].slice(0, 200) };
}

function pullWaitSignals(pull, contexts) {
	const signals = [];
	for (const check of contexts) {
		const runId =
			check.checkSuite?.workflowRun?.databaseId ??
			actionsJobLocator(check.detailsUrl).runId;
		if (
			check.name === "PR Gate" &&
			check.status === "COMPLETED" &&
			Number.isSafeInteger(runId) &&
			check.completedAt
		)
			signals.push({
				kind: "ci",
				runId,
				...(positiveNumber(check.checkSuite?.workflowRun?.runAttempt)
					? { attempt: check.checkSuite.workflowRun.runAttempt }
					: {}),
				id: check.id,
				at: check.completedAt,
				conclusion: check.conclusion,
			});
	}
	const recordReview = ({ body, author, head, id, at }) => {
		if (!PR_AGENT_LOGINS.has(author?.login) || !id || !head || !at) return;
		const link =
			/https:\/\/github\.com\/AgoraIO-Extensions\/agent-infra\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?=[)>"'\s]|$)/i.exec(
				body ?? "",
			);
		// A review without a run link is a lead for a bounded verification.
		const runId = positiveNumber(link?.[1]);
		const attempt = positiveNumber(link?.[2]);
		signals.push({
			kind: "review",
			head,
			id,
			at,
			...(runId ? { runId } : {}),
			...(attempt ? { attempt } : {}),
		});
	};
	for (const review of pull.reviews?.nodes ?? []) {
		recordReview({
			body: review.body,
			author: review.author,
			head: review.commit?.oid,
			id: review.id,
			at: review.submittedAt,
		});
	}
	for (const comment of pull.comments?.nodes ?? []) {
		if (
			!/^#{1,3} (?:PR Reviewer Guide|PR Code Suggestions)\b/m.test(
				comment.body ?? "",
			)
		)
			continue;
		const head = /(?:\/commit\/|\bcommit[ :`]+)([0-9a-f]{40})\b/i.exec(
			comment.body,
		)?.[1];
		recordReview({
			body: comment.body,
			author: comment.author,
			head,
			id: comment.id,
			at: comment.updatedAt ?? comment.createdAt,
		});
	}
	return signals;
}

export function openPulls(run = gh) {
	const [owner, name] = REPOSITORY.split("/");
	const data = JSON.parse(
		run([
			"api",
			"graphql",
			"-f",
			`query=${PULLS_QUERY}`,
			"-F",
			`owner=${owner}`,
			"-F",
			`name=${name}`,
		]),
	).data;
	const rules = data.repository.branchProtectionRules?.nodes ?? [];
	// Reviews and comments by PR-Agent are not the independent review.
	const human = (item) => !PR_AGENT_LOGINS.has(item.author?.login);
	return {
		pulls: data.repository.pullRequests.nodes.map((pull) => {
			const contexts =
				pull.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ??
				[];
			const checks = requiredCheckResult(rules, pull.baseRefName, contexts);
			return {
				number: pull.number,
				title: pull.title,
				url: pull.url,
				isDraft: pull.isDraft,
				updatedAt: pull.updatedAt,
				mergeable: pull.mergeable,
				mergeStateStatus: pull.mergeStateStatus,
				baseRefName: pull.baseRefName,
				body: pull.body ?? "",
				labels: pull.labels.nodes.map((label) => label.name),
				behindBy:
					pull.baseRefName === "main"
						? (pull.headRef?.compare?.aheadBy ?? 0)
						: 0,
				comments: pull.comments.nodes.map((comment) => comment.body ?? ""),
				headSha: pull.headRefOid ?? null,
				waitSignals: pullWaitSignals(pull, contexts),
				crossRepository: pull.isCrossRepository === true,
				requiredChecks: checks.state,
				// The required checks that decided the state, and when the last of
				// their results came in.
				checkNames: checks.names,
				checkResults: checks.results,
				checksFinishedAt: checks.finishedAt,
				// The current head has a review conclusion: a review of that commit,
				// or a comment naming its full SHA.
				headReviewed:
					!!pull.headRefOid &&
					((pull.reviews?.nodes ?? []).some(
						(review) => human(review) && review.commit?.oid === pull.headRefOid,
					) ||
						pull.comments.nodes.some(
							(comment) =>
								human(comment) &&
								String(comment.body ?? "").includes(pull.headRefOid),
						)),
			};
		}),
	};
}

// readIssues() reads the given Issues for ownership, 50 to a GraphQL request:
// whether each is open and, for an open Issue, its body, its author and its
// §5.3 claim comments. gh exits non-zero when one number does not resolve but
// still prints the rest, so that partial answer is used. A number GitHub did
// not answer for without saying it does not exist is left out (not read this
// round), and an Issue whose claim comments could not be read carries the
// error instead of them, so one failure does not hide what else was read.
// A dry run writes no cache.
export function readIssues(
	numbers,
	{
		run = gh,
		dir = stateDir(),
		fresh = false,
		dryRun = false,
		strict = false,
	} = {},
) {
	const valid = [...new Set(numbers.map(Number))].filter(
		(number) => Number.isInteger(number) && number > 0,
	);
	const issues = new Map();
	for (let start = 0; start < valid.length; start += ISSUES_PER_READ) {
		const batch = valid.slice(start, start + ISSUES_PER_READ);
		const cached = new Map(
			batch.map((number) => [number, fresh ? null : cachedClaims(dir, number)]),
		);
		const ids = [
			...new Set(
				[...cached.values()]
					.flatMap(
						(entry) => entry?.comments.map((comment) => comment.id) ?? [],
					)
					.filter((id) => typeof id === "string" && NODE_ID.test(id)),
			),
		];
		const { items, missing, updated } = issueBatch(
			batch,
			ids.slice(0, NODES_PER_READ),
			run,
		);
		// Keep both the node count and the query text bounded. Missing or
		// unread nodes leave only the affected Issues to the REST fallback.
		for (
			let offset = NODES_PER_READ;
			offset < ids.length;
			offset += NODES_PER_READ
		) {
			try {
				const fields = claimNodeFields(
					ids.slice(offset, offset + NODES_PER_READ),
				);
				const answer = readIssueGraphql(fields, run);
				for (const [id, updatedAt] of claimNodeUpdates(answer))
					updated.set(id, updatedAt);
			} catch {
				// An unavailable chunk provides no evidence for its IDs.
			}
		}
		// A number GitHub said it cannot resolve (deleted, transferred, or never
		// an Issue here) has nothing to route to: it counts as not open.
		for (const number of missing)
			issues.set(number, { open: false, type: "missing" });
		for (const item of items) {
			const type = item.__typename ?? (strict ? undefined : "Issue");
			const open =
				strict && type === "Issue" && !["OPEN", "CLOSED"].includes(item.state)
					? undefined
					: item.state === "OPEN";
			if (!open || item.comments === undefined) {
				issues.set(item.number, { open, type });
				continue;
			}
			const entry = {
				open,
				type,
				issue: {
					body: item.body,
					created_at: item.createdAt,
					user: { type: item.author?.__typename, id: item.author?.databaseId },
				},
			};
			try {
				if (!Number.isSafeInteger(item.comments?.totalCount))
					throw new Error("评论数没有读到");
				entry.comments = claimComments(
					item.number,
					{
						count: item.comments.totalCount,
						latest: item.comments.nodes?.[0]?.id ?? null,
					},
					{ run, dir, cached: cached.get(item.number), updated, dryRun },
				);
			} catch (error) {
				entry.error = `Issue #${item.number} 的认领评论读取失败：${
					String(error instanceof Error ? error.message : error)
						.split("\n")
						.find(Boolean)
						?.slice(0, 200) ?? ""
				}`;
			}
			issues.set(item.number, entry);
		}
	}
	return issues;
}

const ISSUES_PER_READ = 50;
// GitHub answers at most 100 node IDs in one `nodes` field.
const NODES_PER_READ = 100;
// A GraphQL node ID as GitHub writes it; anything else is not put in a query.
const NODE_ID = /^[A-Za-z0-9_=+/-]{1,100}$/;

// issueBatch() reads one batch of Issues, and when given the node IDs of
// cached claim comments, when each was last updated (`updated`; a deleted
// comment is absent). `missing` holds the numbers GitHub said do not resolve.
function issueBatch(numbers, ids, run) {
	const [owner, name] = REPOSITORY.split("/");
	const fields = numbers
		.map(
			(number) =>
				`i${number}:issueOrPullRequest(number:${number}){__typename ... on Issue{number state body createdAt author{__typename ... on User{databaseId} ... on Bot{databaseId}} comments(last:1){totalCount nodes{id}}} ... on PullRequest{number state}}`,
		)
		.join(" ");
	const answer = readIssueGraphql(
		`repository(owner:"${owner}",name:"${name}"){${fields}}${claimNodeFields(ids)}`,
		run,
	);
	// An error body (5xx, secondary rate limit) has no repository; treating it
	// as "nothing is open" would drop every owner, takeover and wake-up.
	const repository = answer.data?.repository;
	if (!repository || typeof repository !== "object")
		throw new Error(
			`Issue 状态读取失败：${JSON.stringify(answer.errors ?? {}).slice(0, 200)}`,
		);
	const missing = new Set(
		(Array.isArray(answer.errors) ? answer.errors : [])
			.filter(
				(error) =>
					error?.type === "NOT_FOUND" &&
					error.path?.length === 2 &&
					error.path[0] === "repository",
			)
			.map((error) => Number(String(error.path[1]).slice(1)))
			.filter((number) => numbers.includes(number)),
	);
	return {
		items: Object.values(repository).filter((item) =>
			Number.isInteger(item?.number),
		),
		missing,
		updated: claimNodeUpdates(answer),
	};
}

function claimNodeFields(ids) {
	return ids.length > 0
		? ` claims:nodes(ids:[${ids.map((id) => `"${id}"`).join(",")}]){... on IssueComment{id updatedAt}}`
		: "";
}

function claimNodeUpdates(answer) {
	return new Map(
		(Array.isArray(answer.data?.claims) ? answer.data.claims : [])
			.filter((node) => typeof node?.id === "string")
			.map((node) => [node.id, node.updatedAt]),
	);
}

function readIssueGraphql(fields, run) {
	let output;
	try {
		output = run(["api", "graphql", "-f", `query=query{${fields}}`]);
	} catch (error) {
		output = error?.stdout?.toString?.() ?? "";
		// The command line holds the whole query; report what gh said instead.
		if (!output.trim())
			throw new Error(
				`Issue 读取失败：${
					String(error?.stderr ?? error?.message ?? error)
						.split("\n")
						.find(Boolean)
						?.slice(0, 200) ?? ""
				}`,
			);
	}
	return JSON.parse(output);
}

// The claim cache holds only what §5.3 decides with, and what tells it is
// current: the Issue's comment count and newest comment's node ID, and per
// claim comment its node ID, the two values of its claim block (null when
// malformed), its author's association, type and ID, and when it was created
// and last updated. Comment text is never written.
const CLAIM_CACHE_VERSION = 2;

function cachedClaims(dir, number) {
	try {
		const cached = readJson(join(dir, "cache", `claims-${number}.json`), null);
		return cached?.version === CLAIM_CACHE_VERSION &&
			Array.isArray(cached.comments)
			? cached
			: null;
	} catch {
		return null;
	}
}

// dropOldClaimCaches() deletes claim caches written before this format, which
// held comment text, including those of Issues no longer read.
function dropOldClaimCaches(dir) {
	const folder = join(dir, "cache");
	if (!existsSync(folder)) return;
	for (const name of readdirSync(folder)) {
		const number = /^claims-(\d+)\.json$/.exec(name)?.[1];
		if (number && !cachedClaims(dir, number))
			rmSync(join(folder, name), { force: true });
	}
}

// A cached claim comment as §5.3 reads it: its body rebuilt from the two
// values, and a malformed block left malformed.
const asClaimComment = ({ claim, id, ...comment }) => ({
	id,
	body: claim
		? `<!-- agent-claim:start -->\nClaimed-By-Session: ${claim.claimed}\nHandoff-From: ${claim.from}\n<!-- agent-claim:end -->`
		: "agent-claim:",
	...comment,
});

// claimComments() returns an Issue's §5.3 claim comments. The cached ones are
// used while the Issue's comment count and newest comment are the same and the
// batch read found every cached comment with the update time it had: a new
// comment (also one posted after another was deleted), an edit (which voids a
// claim) or a deletion reads them again through REST. A fresh read (before a
// takeover is listed or opened) passes no cache.
function claimComments(
	number,
	{ count, latest },
	{ run, dir, cached, updated, dryRun },
) {
	if (
		cached?.count === count &&
		cached.latest === latest &&
		cached.comments.every(
			(comment) =>
				typeof comment.updated_at === "string" &&
				updated.get(comment.id) === comment.updated_at,
		)
	)
		return cached.comments.map(asClaimComment);
	const pages = JSON.parse(
		run([
			"api",
			"--paginate",
			"--slurp",
			`repos/${REPOSITORY}/issues/${number}/comments?per_page=100`,
		]),
	);
	const comments = pages
		.flat()
		.filter((comment) => String(comment?.body ?? "").includes("agent-claim:"))
		.map((comment) => ({
			id: comment.node_id,
			claim: parseClaimBlock(comment.body),
			author_association: comment.author_association,
			user: { type: comment.user?.type, id: comment.user?.id },
			created_at: comment.created_at,
			updated_at: comment.updated_at,
		}));
	if (!dryRun) {
		mkdirSync(join(dir, "cache"), { recursive: true, mode: 0o700 });
		writeJson(join(dir, "cache", `claims-${number}.json`), {
			version: CLAIM_CACHE_VERSION,
			count,
			latest,
			comments,
		});
	}
	return comments.map(asClaimComment);
}

export function acquireLock(dir) {
	const folder = join(dir, "patrol");
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const lock = join(folder, ".lock");
	try {
		mkdirSync(lock);
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
		const observed = statSync(lock, { throwIfNoEntry: false });
		if (
			!observed ||
			Date.now() - observed.mtimeMs < LOCK_STALE_MINUTES * 60_000
		)
			return null;
		rmSync(lock, { recursive: true, force: true });
		mkdirSync(lock);
	}
	return () => rmSync(lock, { recursive: true, force: true });
}

// githubAdapter() is everything one patrol round reads from GitHub. Tests pass
// a fake with the same methods.
export async function githubAdapter({ dir = stateDir() } = {}) {
	const [queue, { github: deployApi }] = await Promise.all([
		import("../../deploy/release/queue-status.mjs"),
		import("../../deploy/release/pr-gate-receipt.mjs"),
	]);
	return {
		status: () => githubStatus(),
		pulls: () => openPulls(),
		issues: (numbers, { request = (fetch) => fetch(), ...options } = {}) =>
			readIssues(numbers, {
				dir,
				run: (args) => request(() => gh(args)),
				...options,
			}),
		pullRequest: (number) =>
			readPullRequest(REPOSITORY, number, {
				dir,
				api: (args) => JSON.parse(gh(args)),
			}),
		deployStatus: (target, { reads = roundReads(), now } = {}) =>
			queue.patrolTargetStatus(target, {
				api: (path, options = []) =>
					reads.read(`deploy-api:${JSON.stringify([path, options])}`, () =>
						deployApi(path, options),
					),
				request: reads.request,
				now,
			}),
		// The merge commit of a merged PR, or null.
		mergeCommit: (number) => {
			const pull = JSON.parse(
				gh(["api", "--cache", "5m", `repos/${REPOSITORY}/pulls/${number}`]),
			);
			return pull.merged ? pull.merge_commit_sha : null;
		},
		// Whether `source` contains `commit` in its history.
		includes: (source, commit) =>
			["ahead", "identical"].includes(
				JSON.parse(
					gh([
						"api",
						"--cache",
						"5m",
						`repos/${REPOSITORY}/compare/${commit}...${source}`,
						"--jq",
						"{status}",
					]),
				).status,
			),
	};
}

// codexDesktopAdapter() is everything one patrol round reads from or sends to this
// machine's Codex Desktop: rollouts, goals, the launchd environment, free disk
// space, the cleanup of local leftovers and `codex queue` (which opens a
// Desktop thread it could not resume through its deep link). Tests pass a fake
// with the same methods.
export function codexDesktopAdapter() {
	const home = codexHome();
	return {
		sessions: () => codexSessions(home),
		blocked: (path) => sessionBlocked(path),
		turnAt: (path) => lastTurnAt(path),
		// The working directory of the rollout's last turn; null when unknown.
		turnCwd: (path) => lastTurnCwd(path),
		objective: (id) => threadObjective(home, id),
		cliPath: () => launchdCodexCliPath(),
		freeBytes: (path) => {
			const free = statfsSync(path);
			return free.bavail * free.bsize;
		},
		// `cleanup.mjs --apply` from the checkout: every item of its list, the
		// ones it applied with `done` (and `error` when that failed).
		cleanup: (cwd) => {
			const items = scanCleanup({ cwd });
			return [
				...applyCleanup(items, cwd),
				...items.filter((item) => item.action === "keep"),
			];
		},
		queue: codexQueue({ home }),
		// Whether Codex's queue holds a wake-up for the thread; null when the
		// queue cannot be read.
		inQueue: codexQueued({ home }),
		inTurn: (path) => sessionInTurn(path),
	};
}

export function shellNotifier(command) {
	if (!command) return null;
	return (message) => {
		const result = spawnSync("sh", ["-c", command], {
			input: message,
			encoding: "utf8",
			timeout: 60_000,
		});
		return result.status === 0
			? true
			: `通知命令退出码 ${result.status ?? result.signal}：${(result.stderr ?? "").split("\n")[0].slice(0, 200)}`;
	};
}

// ownershipIssues() lists the Issues a round reads: those in the cache, those
// blockers wait on (unresolved, or resolved recently enough to wake their
// waiters), those an `issue:` wait condition names, and the primary Issue of
// each open Agent PR.
function ownershipIssues(cache, snapshot, now) {
	const numbers = new Set(Object.keys(cache).map(Number));
	for (const record of snapshot.blockers ?? []) {
		const recent =
			hoursSince(record.updatedAt ?? record.claimedAt, now) <=
			WAKE_WINDOW_HOURS;
		if (record.status !== "resolved" || recent)
			for (const issue of record.waiting ?? []) numbers.add(Number(issue));
		if (record.status !== "resolved" && record.wait?.kind === "issue")
			numbers.add(record.wait.issue);
	}
	for (const pull of snapshot.pulls ?? []) {
		if (!pull.labels.some((label) => label.startsWith("agent:"))) continue;
		const primary = extractPrimaryIssueNumbers(pull.body);
		if (primary.length === 1) numbers.add(primary[0]);
	}
	return [...numbers];
}

// issueClaims() turns the Issues read from GitHub into whether each is open,
// its §5.3 claimed session and when that claim took effect.
export function issueClaims(issues) {
	return new Map(
		[...issues].map(([number, item]) => {
			const { current, claimedAt, claimPeriod } = item.issue
				? resolveIssueClaimDiagnostics(item.issue, item.comments)
				: { current: null, claimedAt: null, claimPeriod: null };
			// Only a read with the Issue body, its author's type and id, and its
			// claim comments settles the claim; an open state alone does not.
			// Without the author's id a handoff the author posted is not
			// authorized, so an older claim would look current.
			const author = item.issue?.user;
			const complete =
				typeof item.issue?.body === "string" &&
				typeof author?.type === "string" &&
				Number.isSafeInteger(author.id) &&
				author.id > 0 &&
				Array.isArray(item.comments);
			return [
				number,
				{
					open: item.open,
					type: item.type,
					claim: current,
					claimedAt,
					claimPeriod,
					complete,
					...(item.error ? { error: item.error } : {}),
				},
			];
		}),
	);
}

// claimFindings() asks the session that keeps an Issue against its §5.3
// claim, or that keeps an Issue nobody holds under §5.3, to post the handoff
// comment.
function claimFindings(mismatches) {
	return mismatches.map(({ issue, claimed, status, cached }) => ({
		key: `claim-${issue}`,
		state: `${claimed ?? "none"}:${status ?? ""}`,
		text: line(
			`Issue #${issue}`,
			[
				claimed
					? `§5.3 认领的会话是 ${claimed}（${status}），本地记录的负责会话是本会话。巡检暂按本地记录发通知，不发起接替`
					: "§5.3 下没有有效认领，本地记录的负责会话是本会话。巡检暂按本地记录发通知，不发起接替",
			],
			[
				`仍由本会话推进就按 deliver 第 3 步发交接评论（\`Handoff-From: ${claimed ?? "none"}\`，\`Claimed-By-Session\` 填本会话 ID）；已交给对方就忽略本条`,
			],
		),
		sessions: [cached],
		issues: [issue],
		human: false,
	}));
}

export async function patrol({
	dir = stateDir(),
	github = null,
	codex = null,
	orca,
	checkout = repositoryRoot(fileURLToPath(new URL("../..", import.meta.url))),
	diskPath = homedir(),
	targets = DEPLOY_TARGETS,
	notify = null,
	wake: wakeSessions = false,
	dryRun = false,
	now = new Date(),
} = {}) {
	const release = dryRun ? () => {} : acquireLock(dir);
	if (!release) return { skipped: "上一轮巡检仍在运行" };
	try {
		// Requests and their failures are shared only within this round.
		const reads = roundReads();
		const started = Date.now();
		github ??= await githubAdapter({ dir });
		codex ??= codexDesktopAdapter();
		const errors = [];
		const cache = readOwners({ dir });
		const snapshot = {
			owners: cache,
			sessions: withLeases(codex.sessions(), readLeases({ dir })),
			deployTargets: [],
			codexCliPath: codex.cliPath(),
			errors,
		};
		const status = (id) => sessionStatus(id, snapshot.sessions, now);
		// The session's last hook event once leases exist, else its newest
		// rollout write.
		snapshot.lastActive = (id) => {
			const entry = snapshot.sessions.get(id);
			if (entry?.renewedAt === undefined) return entry?.mtimeMs;
			return Date.parse(entry.renewedAt ?? "") || undefined;
		};
		snapshot.disk = { freeBytes: codex.freeBytes(diskPath) };
		snapshot.github = github.status();
		// Low disk space is cleaned, never a reason to stop (#5485): the round
		// runs `cleanup.mjs --apply` once, and the user hears what it left. A dry
		// run does not clean, nor does a round GitHub cannot answer: the cleanup
		// reads the PRs.
		let cleanup = null;
		if (snapshot.disk.freeBytes < MIN_FREE_GIB * GIB) {
			const before = snapshot.disk.freeBytes;
			cleanup = { before: gib(before) };
			if (dryRun) cleanup.skipped = "dry-run 不执行清理";
			else if (snapshot.github.error)
				cleanup.skipped = "GitHub 本轮不可用，没有执行清理";
			else
				try {
					const items = codex.cleanup(checkout);
					const entries = (keep) => items.filter(keep).map(cleanupEntry);
					Object.assign(cleanup, {
						removed: entries((item) => item.done === true),
						failed: entries((item) => item.done === false),
						kept: entries((item) => item.action === "keep"),
					});
					const after = codex.freeBytes(diskPath);
					cleanup.after = gib(after);
					snapshot.disk = {
						freeBytes: after,
						cleanup: { freeBefore: before, items },
					};
				} catch (error) {
					const message = (
						error instanceof Error
							? error.message.split("\n")[0]
							: String(error)
					).slice(0, 200);
					if (!cleanup.removed) cleanup.skipped = `清理失败：${message}`;
					errors.push(`cleanup: ${message}`);
					// A cleanup that fails before the user heard of the low space
					// tells the user, since nothing else will clean it. Once an
					// item was delivered, a failed round leaves it as it is, as a
					// round without a cleanup does.
					const delivered = readJson(join(dir, "patrol", "sent.json"), {});
					if (!Object.hasOwn(delivered, "human|disk")) {
						let after = before;
						try {
							after = codex.freeBytes(diskPath);
						} catch {
							// Keep the space read before the cleanup.
						}
						snapshot.disk = {
							freeBytes: after,
							cleanup: { freeBefore: before, items: [], error: message },
						};
					}
				}
		}
		snapshot.askDelivered = readJson(join(dir, "patrol", "asks.json"), {});
		if (snapshot.github.error === "network")
			errors.push(`github: ${snapshot.github.detail}`);
		let claims = null;
		let pullsReadAt;
		if (!snapshot.github.error) {
			try {
				pullsReadAt = now.getTime() + Math.max(0, Date.now() - started);
				Object.assign(
					snapshot,
					reads.read("pulls", () => github.pulls()),
				);
			} catch (error) {
				errors.push(
					`pulls: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			snapshot.deployStatus = (target) =>
				reads.read(`deploy/${target}`, () =>
					github.deployStatus(target, { reads, now }),
				);
			snapshot.pullDiagnosis = (number) =>
				diagnose(reads.read(`pr/${number}`, () => github.pullRequest(number)));
			snapshot.mergeCommit = (number) =>
				reads.read(`merge/${number}`, () => github.mergeCommit(number));
			snapshot.includes = (source, commit) =>
				reads.read(`compare/${commit}...${source}`, () =>
					github.includes(source, commit),
				);
			snapshot.blockers = listBlockers({ dir });
			snapshot.deployTargets = targets;
			try {
				const numbers = ownershipIssues(cache, snapshot, now);
				claims = issueClaims(
					reads.read("issues", () =>
						github.issues(numbers, { dryRun, request: reads.request }),
					),
				);
				// An Issue not read, or read without its claim comments, keeps its
				// cached owner this round.
				for (const number of numbers) {
					const read = claims.get(number);
					if (!read) errors.push(`owners: Issue #${number} 本轮没有读到`);
					else if (read.error) errors.push(`owners: ${read.error}`);
				}
			} catch (error) {
				errors.push(
					`owners: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
				);
			}
		}
		// Only owner sessions are taken over or told apart as blocked, so only
		// their rollouts are read.
		const owning = new Set([
			...Object.values(cache).map((item) => item?.session),
			...[...(claims?.values() ?? [])].map((item) => item.claim),
		]);
		// A turn time this round cannot read is the one read the round before,
		// so a read error leaves the session's status as it was (#5435).
		const turnsPath = join(dir, "patrol", "turns.json");
		let turns = {};
		try {
			turns = readJson(turnsPath, {});
		} catch {
			// A corrupt file holds no earlier turn times.
		}
		markBlocked(snapshot.sessions, owning, codex.blocked, codex.turnAt, (id) =>
			Object.hasOwn(turns, id) ? turns[id] : undefined,
		);
		if (!dryRun) {
			const read = {};
			for (const id of owning) {
				const entry = snapshot.sessions.get(id);
				if (entry?.turnUnread && Object.hasOwn(turns, id)) read[id] = turns[id];
				else if (!entry?.turnUnread && entry?.turnAt !== undefined)
					read[id] = entry.turnAt;
			}
			writeJson(turnsPath, read);
		}
		// With the Issues read, routing uses only open Issues and their §5.3
		// owners; without them, the cache as it is.
		const reconciled = claims ? reconcileOwners(cache, claims, status) : null;
		if (reconciled) snapshot.owners = reconciled.owners;
		snapshot.issueOpen = (issue) => claims?.get(Number(issue))?.open;
		snapshot.issueRead = (issue) => claims?.get(Number(issue));
		const takeoverPath = join(dir, "patrol", "takeover.json");
		const waitingPath = join(dir, "patrol", "takeover-waiting.json");
		const readTakeovers = () => {
			const ready = readJson(takeoverPath, {});
			const waiting = readJson(waitingPath, {});
			return {
				...ready,
				...Object.fromEntries(
					Object.entries(waiting).map(([session, request]) => [
						session,
						takeoverRequest(ready[session], request),
					]),
				),
			};
		};
		let takeover = null;
		let retainedCreations = [];
		let blocked = null;
		if (reconciled) {
			try {
				const backlogs = new Map();
				const backlog = (id) => {
					if (!backlogs.has(id))
						backlogs.set(
							id,
							noticeBacklog(id, { status: status(id), dir, now }),
						);
					return backlogs.get(id);
				};
				const lost = Object.values(snapshot.owners).filter(
					(owner) =>
						isLost(status(owner?.session)) ||
						backlog(owner?.session).length > 0,
				);
				blocked = blockedFindings(snapshot.owners, { sessionStatus: status });
				const objectives = new Map();
				for (const owner of lost)
					if (!objectives.has(owner.session))
						objectives.set(owner.session, await codex.objective(owner.session));
				takeover = takeovers(snapshot.owners, {
					sessionStatus: status,
					previous: readTakeovers(),
					objective: (id) => objectives.get(id),
					claimedAt: (issue) => Date.parse(claims.get(issue)?.claimedAt ?? ""),
					backlog,
					checkout,
					now,
				});
				snapshot.takingOver = new Set(
					pendingTakeovers(takeover.requests).map((item) => item.session),
				);
			} catch (error) {
				errors.push(
					`takeover: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
				);
			}
		}
		if (!takeover) {
			// Keep the requests already in progress so a failed read neither
			// completes them nor sends their findings to a human. A request whose
			// thread is not open yet goes back to waiting: without this round's
			// claims nothing confirms its Issues are still the lost session's.
			let previous = {};
			try {
				previous = readTakeovers();
			} catch {
				// A corrupt file leaves nothing in progress.
			}
			const pending = pendingTakeovers(previous);
			retainedCreations = pending.filter(creationPending);
			snapshot.takingOver = new Set(pending.map((item) => item.session));
			if (!dryRun && Object.keys(previous).length > 0) {
				const { ready, waiting } = splitTakeovers(previous, now, null);
				writeJson(takeoverPath, ready);
				writeJson(waitingPath, waiting);
			}
		}
		// Wake-ups that wait in Codex's queue while a live owner's thread does
		// not run: one `codex queue` could not resume the thread for, and one a
		// deep link opened the thread for at least DEEP_LINK_WAIT_MINUTES ago
		// (#5473).
		try {
			const settled = now.getTime() - DEEP_LINK_WAIT_MINUTES * 60_000;
			snapshot.codexWake = {
				waiting: waitingWakes({ dir }).filter((item) => {
					if (!wakeable(item.session, status)) return false;
					if (item.unresumed) return codex.inQueue(item.session) !== false;
					return (
						Date.parse(item.opened) <= settled &&
						codex.inQueue(item.session) === true
					);
				}),
			};
		} catch (error) {
			errors.push(
				`codex-wake: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
			);
		}
		const outcome = evaluate(snapshot, now);
		// The report counts only the corrections written: a session's own `own`
		// since the read keeps its entry.
		let corrected = reconciled
			? [
					...reconciled.corrections.map((item) => item.issue),
					...reconciled.released.map((item) => item.issue),
				].sort((a, b) => a - b)
			: [];
		if (reconciled) {
			outcome.findings.push(...claimFindings(reconciled.mismatches));
			outcome.evaluated.push("claims");
			if (!dryRun) {
				corrected = applyOwners(reconciled, { dir, now });
				for (const issue of reconciled.closed)
					rmSync(join(dir, "cache", `claims-${issue}.json`), { force: true });
				dropOldClaimCaches(dir);
			}
		}
		const resolutionOwners = readOwners({ dir });
		let verifiedOwners = null;
		if (reconciled && !dryRun) {
			verifiedOwners = Object.fromEntries(
				Object.entries(resolutionOwners)
					.filter(([issue, owner]) => {
						const read = claims.get(Number(issue));
						return (
							read?.open &&
							read.complete &&
							!read.error &&
							read.claim === owner.session
						);
					})
					.map(([issue, owner]) => [
						issue,
						{ ...owner, claimPeriod: claims.get(Number(issue))?.claimPeriod },
					]),
			);
			outcome.errors.push(
				...retryScopedHandoffs({ dir, now, owners: verifiedOwners }),
			);
		}
		if (blocked) {
			outcome.findings.push(...blocked);
			outcome.evaluated.push("blocked");
		}
		{
			const cwds = new Map();
			outcome.findings.push(
				...workdirFindings(snapshot.owners, {
					sessionStatus: status,
					cwdOf: (id) => {
						if (!cwds.has(id)) {
							const entry = snapshot.sessions.get(id);
							let cwd = null;
							try {
								cwd = entry?.path ? codex.turnCwd(entry.path) : null;
							} catch {
								// An unreadable rollout says nothing about the directory.
							}
							cwds.set(id, cwd);
						}
						return cwds.get(id);
					},
					exists: (path) => existsSync(path),
				}),
			);
			outcome.evaluated.push("workdir");
		}
		if (takeover) {
			outcome.findings.push(...takeover.findings);
			outcome.evaluated.push("takeover");
			if (!dryRun) {
				// Claims and handoffs may have landed while the objectives were read:
				// read them again for the Issues about to be listed.
				const issues = unopenedIssues(takeover.requests);
				let recheck = null;
				if (issues.length > 0)
					try {
						recheck = {
							owners: readOwners({ dir }),
							claims: issueClaims(
								reads.read(`issues-fresh/${issues.join(",")}`, () =>
									github.issues(issues, {
										fresh: true,
										request: reads.request,
									}),
								),
							),
						};
					} catch (error) {
						outcome.errors.push(
							`takeover: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
						);
					}
				const { ready, waiting } = splitTakeovers(
					takeover.requests,
					now,
					recheck,
				);
				writeJson(takeoverPath, ready);
				writeJson(waitingPath, waiting);
				// A completed takeover: the replacement now owns the Issues, so the
				// old session's unread notices go to it (#5317). Completed requests
				// stay a day, so a transfer that failed is retried next round; one
				// that succeeded left nothing to move.
				for (const [session, request] of Object.entries(takeover.requests)) {
					if (!request.completedAt) continue;
					const replacements = [
						...new Set(
							(request.issues ?? [])
								.map((issue) => snapshot.owners[issue]?.session)
								.filter((id) => id && id !== session),
						),
					];
					if (replacements.length === 0) continue;
					try {
						moveNotices(session, replacements, { dir, now });
					} catch (error) {
						outcome.errors.push(
							`takeover: ${session} 的通知没有转出：${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
						);
					}
				}
			}
		}
		// A blocker declared again since it was read keeps its new condition:
		// this round's result was about the old one. The report lists only the
		// resolutions written.
		const writeResolution = (item) => {
			const write = () =>
				updateBlocker(item.key, {
					status: "resolved",
					conclusion: item.conclusion,
					resolutionEvent: item.resolutionEvent,
					resolutionNotice: item.resolutionNotice,
					expect: {
						updatedAt: item.updatedAt,
						wait: item.wait,
						registration: item.registration,
					},
					successStartedAt: item.successStartedAt,
					dir,
					now,
				}) !== null;
			const upstreamKey = item.wait?.kind === "blocker" && item.wait.key;
			const upstream = snapshot.blockers?.find(
				(record) => record.key === upstreamKey,
			);
			const event = blockerResolutionEvent(upstream);
			if (!event) return write();
			return withLock(dir, `blocker-${upstreamKey}`, () => {
				const current = listBlockers({ dir }).find(
					(record) => record.key === upstreamKey,
				);
				return blockerResolutionEvent(current) === event && write();
			});
		};
		const resolutions = dryRun
			? outcome.resolutions
			: outcome.resolutions.filter(writeResolution);
		// Blockers are re-read so resolutions made in this round, and those a
		// session recorded since the last round, both reach their waiters. A dry
		// run did not write this round's resolutions, so they are overlaid.
		const blockers = dryRun
			? withResolutions(listBlockers({ dir }), outcome.resolutions, now)
			: listBlockers({ dir });
		// A resolution, a check time and a blocker without a wait condition are
		// notices for the owners of open Issues, so they wait for the read.
		let timed = { due: [], live: [] };
		if (reconciled) {
			timed = wakeNotices(blockers, outcome.unclassified, {
				owners: snapshot.owners,
				sessionStatus: status,
				lastActive: snapshot.lastActive,
				deliveryOwner: (issue, session, fresh) => {
					const read = claims.get(issue);
					return (
						!(fresh && read?.error) &&
						(!read?.complete || read.claim === session)
					);
				},
				woken: readWakeReceipts(dir),
				dir,
				now,
			});
			outcome.evaluated.push("wakes");
		}
		// With --wake, a stopped owner of a new notice that asks it to act gets
		// one content-free wake-up, as notify does: its hooks inject the notices
		// current at its turn, so a wake-up that waited in the queue brings no
		// stale state (#5316).
		const path = (id) => snapshot.sessions.get(id)?.path;
		// null when the rollout cannot be read: the session is woken, and a
		// marker whose turn may still run is kept (#5595).
		const inTurn = (id) => {
			try {
				return codex.inTurn(path(id));
			} catch {
				return null;
			}
		};
		const stopped = (id) => {
			if (
				!wakeable(id, status) ||
				snapshot.takingOver?.has(id) ||
				inTurn(id) !== false
			)
				return false;
			try {
				return codex.inQueue(id) === false;
			} catch {
				return false;
			}
		};
		const reviews = eventReviews(blockers, claims, {
			dir,
			now,
			stopped,
			enabled: wakeSessions,
		});
		const delivery = deliver(
			{
				...outcome,
				kept: [...timed.live, ...reviews.live],
				openPulls: snapshot.pulls
					? new Map(snapshot.pulls.map((pull) => [pull.number, pull]))
					: null,
			},
			{
				dir,
				now,
				notify,
				dryRun,
				// A lost or blocked session's notices wait for its takeover.
				reads: (id) => ["active", "idle"].includes(status(id)),
			},
		);
		let prWaitNotices = [];
		if (verifiedOwners && !reads.stopped) {
			try {
				prWaitNotices = await patrolPrWaits({
					dir,
					now: new Date(now.getTime() + Math.max(0, Date.now() - started)),
					pulls: snapshot.pulls ?? [],
					pullsReadAt,
					verifiedOwners,
					request: reads.requestAsync,
				});
			} catch (error) {
				outcome.errors.push(
					`PR 等待: ${error instanceof Error ? error.name : "Error"}`,
				);
			}
		}
		const queuedWakes = new Map();
		const wakeErrors = [];
		const wakeUp = (session, triggers) => {
			let unread = 1;
			try {
				unread = peekNotices(session, { dir, now }).length;
				if (!unread) return;
			} catch {
				// The count is only shown in the wake-up.
			}
			const result = wakeForNotices(session, {
				dir,
				now,
				send: codex.queue,
				queued: codex.inQueue,
				startedSince: (id, since) => {
					try {
						return turnStartedSince(path(id), since);
					} catch {
						return true;
					}
				},
				status,
				inTurn,
				unread,
				requireUnread: true,
				triggers,
				rollout: path,
				orca,
			});
			if (result.woke)
				queuedWakes.set(session, {
					session,
					...(result.transport === "orca"
						? { transport: result.transport, requestId: result.requestId }
						: {}),
				});
			else if (result.failed)
				wakeErrors.push(`wake → ${session}: ${result.reason}`);
		};
		// A persisted notice counts as sent even when waking its owner fails.
		const timedWrites = writeWakeNotices(timed.due, {
			dir,
			now,
			dryRun,
			liveDelivery: timed.liveDelivery,
			resolutionOwners,
			personReviews: timed.personReviews,
		});
		const toWake = new Map();
		const addWake = (session, trigger) => {
			const triggers = toWake.get(session) ?? [];
			triggers.push(trigger);
			toWake.set(session, triggers);
		};
		for (const item of prWaitNotices) addWake(item.session, item.trigger);
		for (const item of timedWrites.woken) {
			if (
				!item.notice.startsWith("resolved-") ||
				currentResolutionIssues(item, resolutionOwners, readOwners({ dir }))
					.length
			)
				addWake(item.session, { key: item.notice });
		}
		for (const item of delivery.written ?? [])
			if (item.wake) addWake(item.session, item.trigger);
		const reminders = [];
		const reminderSessions = new Set();
		for (const item of reviews.due) {
			try {
				const written =
					dryRun ||
					writeEventCheckNotice(
						item.session,
						{
							...item,
							expiresAt: item.check.expiresAt,
							followUp: true,
						},
						{ dir, now },
					);
				if (!written) continue;
				reminders.push({
					session: item.session,
					key: item.notice,
					issues: item.issues,
					wake: true,
				});
				reminderSessions.add(item.session);
			} catch (error) {
				wakeErrors.push(
					`event reminder ${item.key} → ${item.session}: ${error.message}`,
				);
			}
		}
		const notices = [
			...delivery.notices,
			...prWaitNotices.map(({ session, key, issues, wake }) => ({
				session,
				key,
				issues,
				wake,
			})),
			...reminders,
			...timedWrites.woken.map(({ session, notice, issues }) => ({
				session,
				key: notice,
				issues,
				wake: true,
			})),
		];
		// Each session is woken once, after all its notices are written. A dry
		// run lists the Codex owners it would wake: live, not in a turn and with
		// no wake-up already in the queue.
		if (wakeSessions && !dryRun) {
			for (const session of reminderSessions)
				if (
					stopped(session) &&
					peekNotices(session, { dir, now }).some(
						(notice) => notice.state === "event-reminder",
					)
				)
					for (const reminder of reminders.filter(
						(item) => item.session === session,
					))
						addWake(session, { key: reminder.key });
			for (const [session, triggers] of toWake) wakeUp(session, triggers);
		}
		if (wakeSessions && dryRun)
			for (const { session, wake: wakes } of notices)
				if (
					wakes &&
					UUID.test(session) &&
					["active", "idle"].includes(status(session)) &&
					!inTurn(session) &&
					codex.inQueue(session) !== true
				)
					queuedWakes.set(session, { session });
		const report = {
			at: utcNow(now),
			dryRun,
			findings: outcome.findings.map(
				({ key, state, text, sessions, human }) => ({
					key,
					state,
					text,
					sessions,
					human,
				}),
			),
			resolutions,
			eventChecks: dryRun
				? reviews.checks
				: eventReviews(listBlockers({ dir }), claims, {
						dir,
						now,
						enabled: false,
					}).checks,
			cleanup,
			delivery: { ...delivery, notices },
			wakes: [...queuedWakes.values()],
			takeover: (takeover
				? pendingTakeovers(takeover.requests)
				: retainedCreations
			).map(({ session, reason, issues, dispatchedAt, thread, creation }) => ({
				session,
				reason,
				issues,
				...(dispatchedAt ? { dispatchedAt, thread } : {}),
				...(creation && !dispatchedAt ? { creation } : {}),
			})),
			owners: reconciled
				? {
						corrected,
						mismatched: reconciled.mismatches.map((item) => item.issue),
						closed: reconciled.closed,
					}
				: null,
			evaluated: outcome.evaluated,
			errors: [
				...outcome.errors,
				...(delivery.errors ?? []),
				...timedWrites.errors,
				...wakeErrors,
			],
		};
		if (!dryRun) writeJson(join(dir, "patrol", "last.json"), report);
		return report;
	} finally {
		release();
	}
}

export function formatReport(report) {
	if (report.skipped) return report.skipped;
	const pendingCreations = (report.takeover ?? []).filter(creationPending);
	const recoveries = pendingCreations.length
		? `；${pendingCreations.length} 项接替创建结果待核对，本轮按下方指引核对原调用`
		: "";
	const lines = [
		`巡检 ${report.at}${report.dryRun ? "（dry-run，未写入）" : ""}：${report.findings.length} 项发现${recoveries}`,
	];
	for (const item of report.findings) {
		const to = [
			...item.sessions.map((session) => `会话 ${session}`),
			...(item.human ? ["人"] : []),
		];
		lines.push(`- [${to.join("、") || "仅记录"}] ${item.text}`);
	}
	for (const item of report.resolutions)
		lines.push(`- 已解决卡点 ${item.key}：${item.conclusion}`);
	const eventStates = {
		unread: "待收件",
		received: "已收件，登记仍待处理",
		reviewed: "已复核，仍在等原条件",
		resolved: "已解除",
		rescheduled: "已更新复查时间",
		changed: "登记已变更",
		expired: "已过期",
		unavailable: "原通知或负责关系已不可用",
	};
	for (const item of report.eventChecks ?? [])
		lines.push(
			`- #${item.issue} 卡点 ${item.key}（${item.checkAt}） ${eventStates[item.state]}`,
		);
	const cleanup = report.cleanup;
	const targets = (entries) =>
		entries.length > 0
			? `（${entries.map((item) => `${item.target}${item.error ? `：${item.error}` : ""}`).join("、")}）`
			: "";
	if (cleanup?.skipped)
		lines.push(
			`- 磁盘：可用空间 ${cleanup.before} GiB，低于 ${MIN_FREE_GIB} GiB；${cleanup.skipped}`,
		);
	else if (cleanup)
		lines.push(
			`- 磁盘清理：可用空间 ${cleanup.before} GiB，低于 ${MIN_FREE_GIB} GiB，已执行 cleanup.mjs --apply：删除 ${cleanup.removed.length} 项${targets(cleanup.removed)}${
				cleanup.failed.length > 0
					? `，失败 ${cleanup.failed.length} 项${targets(cleanup.failed)}`
					: ""
			}；清理后可用空间 ${cleanup.after ?? "未知"} GiB，剩下要人确认 ${cleanup.kept.length + cleanup.failed.length} 项`,
		);
	const owners = report.owners;
	if (
		owners &&
		owners.corrected.length + owners.mismatched.length + owners.closed.length >
			0
	)
		lines.push(
			`- 负责关系：按 §5.3 修正 ${owners.corrected.length} 个（${issueList(owners.corrected) || "无"}），待补交接评论 ${owners.mismatched.length} 个（${issueList(owners.mismatched) || "无"}），移出已关闭 Issue ${owners.closed.length} 个`,
		);
	for (const item of report.wakes ?? [])
		lines.push(
			`- ${report.dryRun ? "将唤醒" : item.transport === "orca" ? "Orca 已受理唤醒" : "已排唤醒"}会话 ${item.session}（不带内容，通知由它的 hook 注入）`,
		);
	for (const item of report.delivery.withdrawn ?? [])
		lines.push(
			`- ${report.dryRun ? "将撤回" : "已撤回"}会话 ${item.session} 的未读通知 ${item.key}（发现已消失）`,
		);
	for (const item of report.takeover ?? [])
		lines.push(
			`- 待接替：会话 ${item.session}${LOST_REASON[item.reason] ?? LOST_REASON.gone}，负责 ${issueList(item.issues)}；${
				item.dispatchedAt
					? `接替对话 ${item.thread} 已开出，等它接手`
					: item.creation
						? takeoverRecovery(item.session, item.creation)
						: "按 patrol/takeover.json 新开接替对话"
			}`,
		);
	lines.push(
		`通知：会话 ${report.delivery.notices.length} 条；撤回 ${(report.delivery.withdrawn ?? []).length} 条；唤醒 ${(report.wakes ?? []).length} 个会话；需要人处理 ${report.delivery.human.length} 项${
			report.delivery.human.length
				? report.delivery.humanSent
					? "，已发送"
					: `，${report.delivery.humanError ?? "未发送"}`
				: ""
		}。`,
	);
	for (const error of report.errors) lines.push(`- 未完成：${error}`);
	return lines.join("\n");
}

const usage = `用法：node scripts/dev-agents/patrol.mjs [--refresh] [--wake] [--notify '<shell 命令>'] [--targets production,p1] [--dry-run] [--json]
       node scripts/dev-agents/patrol.mjs --takeover-check <原会话 ID>
       node scripts/dev-agents/patrol.mjs --takeover-done <原会话 ID> <接替对话 ID> [创建操作 ID]
       node scripts/dev-agents/patrol.mjs --takeover-not-created <原会话 ID> <创建操作 ID>
  --refresh  先按开发 Harness 的刷新规则刷新脚本所在的 checkout（干净且停在 detached HEAD 或本地 main 时切到最新 main 的 detached HEAD），供下一轮使用。
  --wake     负责会话停着且有新通知需要处理时排一条不带内容的唤醒，由 hook 注入。已核实的本机 Orca chat 用 \`orca agent send\`；其余用 \`codex queue --resume\`。未能 resume 的 Codex Desktop 线程用 \`open "codex://threads/<线程 ID>"\` 打开一次。\`CODEX_BIN\` 可指定 codex 路径，\`CODEX_OPEN_BIN\` 可替换 \`open\`。
  --notify   需要人处理的事项通过该命令发送，消息从 stdin 传入；同一事项同一状态只发送一次。
  --dry-run  只输出发现、将写入与撤回的通知和将唤醒的会话，不写通知、不发送、不唤醒、不更新卡点和接替请求，也不执行磁盘清理。
  --takeover-check 开接替对话前重新核对认领与本地负责关系；退出码 0 时登记一次创建操作并输出 JSON（prompt、issues、creationId、recovery），只用其中的 prompt 开对话，未取得对话 ID 时按 recovery 核对原调用。
  --takeover-done  使用原调用确认的 threadId 回写；待核对结果可带创建操作 ID 校验。
  --takeover-not-created  仅在确认原调用没有开出对话时释放，其它情况沿原调用核对。`;

export async function main(argv = process.argv.slice(2), out = console.log) {
	if (argv.includes("--help")) {
		out(usage);
		return 0;
	}
	const value = (name) => {
		const index = argv.indexOf(name);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const check = argv.indexOf("--takeover-check");
	if (check >= 0) {
		const result = await checkTakeover(argv[check + 1]);
		// The heartbeat opens the thread with this prompt, the one just
		// confirmed, never with one it read from takeover.json earlier.
		out(
			result.ok
				? JSON.stringify({
						prompt: result.prompt,
						issues: result.issues,
						creationId: result.creationId,
						recovery: result.recovery,
					})
				: `不开出：${result.reason}`,
		);
		return result.ok ? 0 : 1;
	}
	const done = argv.indexOf("--takeover-done");
	if (done >= 0) {
		const request = markTakeover(argv[done + 1], argv[done + 2], {
			creationId: argv[done + 3],
		});
		out(
			`已记录：会话 ${argv[done + 1]} 的接替对话 ${request.thread}（${issueList(request.issues)}）`,
		);
		return 0;
	}
	const notCreated = argv.indexOf("--takeover-not-created");
	if (notCreated >= 0) {
		markTakeoverNotCreated(argv[notCreated + 1], argv[notCreated + 2]);
		out("已记录：原操作未开出接替对话，等待下一轮复查");
		return 0;
	}
	if (argv.includes("--refresh")) {
		const root = repositoryRoot(
			fileURLToPath(new URL("../..", import.meta.url)),
		);
		if (root) refreshDetachedCheckout(root);
	}
	const targets = value("--targets")
		?.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	const report = await patrol({
		notify: shellNotifier(value("--notify")),
		wake: argv.includes("--wake"),
		targets: targets ?? DEPLOY_TARGETS,
		dryRun: argv.includes("--dry-run"),
	});
	out(
		argv.includes("--json")
			? JSON.stringify(report, null, 2)
			: formatReport(report),
	);
	return report.errors?.length ? 2 : 0;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		process.exitCode = await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
