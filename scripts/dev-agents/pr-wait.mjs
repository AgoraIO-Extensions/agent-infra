#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { extractPrimaryIssueNumbers } from "../../.github/scripts/pr-gates.mjs";
import { simpleCommands } from "./shell.mjs";
import {
	addNotice,
	owner,
	ownershipStamp,
	peekNotices,
	positiveNumber,
	readOwners,
	rewriteNotices,
	stateDir,
	withLock,
} from "./state.mjs";

const REPOSITORY = "AgoraIO-Extensions/agent-infra";
const API = `repos/${REPOSITORY}`;
const HEAD = /^[a-f0-9]{40}$/;
const READ_TIMEOUT = 20_000;
const COMMENT_RUN_PAGES = 3;
const COMMENT_RUN_PAGE_SIZE = 100;
const CHECK_INTERVAL = 20 * 60_000;
const KEEP_FOR = 24 * 60 * 60_000;
const WORKFLOWS = {
	ci: "ci.yml",
	review: "pr-agent-review.yml",
	gate: "pr-gates.yml",
};
const IN_PROGRESS = new Set([
	"queued",
	"waiting",
	"requested",
	"pending",
	"in_progress",
]);
const CONCLUSIONS = new Set([
	"success",
	"failure",
	"cancelled",
	"skipped",
	"timed_out",
	"action_required",
	"neutral",
	"stale",
	"startup_failure",
]);
const terminal = (state) =>
	["completed", "attempt-changed", "head-changed", "closed"].includes(state);

function targetOf(issueArg, prArg, head, workflow, selection) {
	const run = /^run:([1-9]\d*):([1-9]\d*)$/.exec(selection);
	const comment = /^comment:([1-9]\d*)$/.exec(selection);
	const runId = positiveNumber(run?.[1]);
	const attempt = positiveNumber(run?.[2]);
	const request = positiveNumber(comment?.[1]);
	const issue = positiveNumber(issueArg);
	const pr = positiveNumber(prArg);
	if (
		!issue ||
		!pr ||
		!HEAD.test(head) ||
		!Object.hasOwn(WORKFLOWS, workflow) ||
		(!(runId && attempt) && !(workflow === "review" && request))
	)
		throw new Error(
			"用法：pr-wait.mjs <Issue> <PR> <完整 head> <ci|review|gate> <run:ID:attempt|comment:ID> [--listen|--handled conclusion]",
		);
	return {
		issue,
		pr,
		head,
		workflow,
		...(runId ? { runId, attempt } : { request }),
	};
}

const keyOf = ({ pr, head, workflow, runId, attempt, request }) =>
	`${pr}/${head}/${workflow}/${request ? `comment-${request}` : `run-${runId}-${attempt}`}`;

function matchingEntry(state, target) {
	const key = keyOf(target);
	const direct = state.targets[key];
	if (direct) return [key, direct];
	for (const [candidateKey, row] of Object.entries(state.targets)) {
		const previous = row.target;
		if (
			previous.pr !== target.pr ||
			previous.head !== target.head ||
			previous.workflow !== target.workflow
		)
			continue;
		if (
			target.request &&
			row.requestedAt &&
			row.observation?.commentId === target.request
		)
			return [candidateKey, row];
		if (
			target.runId &&
			previous.request &&
			row.binding?.runId === target.runId &&
			row.binding.attempt === target.attempt
		)
			return [candidateKey, row];
	}
	return [key, undefined];
}

function readState(dir) {
	try {
		return JSON.parse(readFileSync(join(dir, "pr-waits.json"), "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return { targets: {}, listeners: {} };
		throw error;
	}
}

const headKeyOf = ({ pr }, { currentHead }) => `${pr}/${currentHead}`;

function rememberHeadNotice(
	state,
	{ target, stamp, observation, claimPeriod },
	occurrenceKey,
) {
	const previous = state.headNotices[target.issue];
	if (previous?.stamp !== stamp || previous?.claimPeriod !== claimPeriod)
		state.headNotices[target.issue] = { stamp, claimPeriod, heads: {} };
	const { heads } = state.headNotices[target.issue];
	heads[headKeyOf(target, observation)] = true;
	if (occurrenceKey) heads[occurrenceKey] = true;
}

function restoreLegacyHeadNotices(state, dir) {
	if (state.headNotices) return;
	state.headNotices = {};
	// Older versions cleared the pending flag only after publishing a
	// head-change notice. Save those receipts before a row changes or expires.
	const delivered = Object.values(state.targets).filter(
		(row) =>
			!row.notice &&
			row.observation?.state === "head-changed" &&
			HEAD.test(row.observation.currentHead),
	);
	if (!delivered.length) return;
	const owners = readOwners({ dir });
	for (const row of delivered)
		if (row.stamp && ownershipStamp(owners[row.target.issue]) === row.stamp)
			rememberHeadNotice(state, row);
}

function changeState(dir, update) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return withLock(dir, "pr-waits", () => {
		const state = readState(dir);
		restoreLegacyHeadNotices(state, dir);
		const result = update(state);
		const path = join(dir, "pr-waits.json");
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
		renameSync(temp, path);
		return result;
	});
}

export function githubReadError(error) {
	const text =
		typeof error === "string"
			? error
			: `${error?.stderr ?? ""}\n${error?.message ?? error ?? ""}`;
	if (/HTTP 401|Bad credentials/i.test(text)) return "auth";
	if (
		error?.code === "RATE_LIMITED" ||
		/HTTP 429|rate limit|RATE_LIMITED|HTTP 403[^\n]*(?:quota|limit)|API rate/i.test(
			text,
		)
	)
		return "rate-limit";
	return null;
}

function githubPause(state, now) {
	if (!(state.githubUnavailableUntil > now)) return null;
	return {
		unavailable: true,
		githubError: state.githubError,
		checkAt: new Date(state.githubUnavailableUntil).toISOString(),
	};
}

function pauseGitHub(dir, clock, githubError) {
	changeState(dir, (state) => {
		const now = clock();
		if (githubPause(state, now)) return;
		state.githubUnavailableUntil = now + 60 * 60_000;
		state.githubError = githubError;
	});
}

async function readForWait(path, flags, { dir, clock, read }) {
	const paused = githubPause(readState(dir), clock());
	if (paused) return paused;
	const result = await read(path, flags);
	if (result?.unavailable) pauseGitHub(dir, clock, result.githubError);
	return result;
}

async function githubRead(path, { fresh = false } = {}) {
	const args = ["api", "--cache", "5m", "--hostname", "github.com", path];
	// An event or an earlier verification may have written the cache just
	// before the deadline. Require a current response for shared rereads.
	if (fresh) args.push("-H", "X-GH-CACHE-TTL: 1ns");
	try {
		const { stdout } = await promisify(execFile)("gh", args, {
			encoding: "utf8",
			timeout: READ_TIMEOUT,
			maxBuffer: 12 * 1024 * 1024,
		});
		return JSON.parse(stdout);
	} catch (error) {
		const githubError = githubReadError(error);
		if (githubError) return { unavailable: true, githubError };
		throw error;
	}
}

function identity(run, target) {
	if (
		run?.path?.split("@")[0] !==
		`.github/workflows/${WORKFLOWS[target.workflow]}`
	)
		return false;
	if (target.workflow === "ci")
		return (
			run.event === "pull_request" &&
			run.head_sha === target.head &&
			run.display_title === `PR #${target.pr} | ci | pull_request`
		);
	if (target.request)
		return (
			run.event === "issue_comment" &&
			run.display_title ===
				`PR #${target.pr} | pr-agent-review | created | comment:${target.request}`
		);
	if (run.event === "issue_comment" && target.workflow === "review") {
		// An explicit old run is a locator supplied by the caller. Its title
		// can confirm the PR number, never a comment ID or the PR head SHA.
		return (
			run.display_title === `PR #${target.pr} | pr-agent-review | created` ||
			new RegExp(
				`^PR #${target.pr} \\| pr-agent-review \\| created \\| comment:[1-9]\\d*$`,
			).test(run.display_title ?? "")
		);
	}
	if (run.event !== "pull_request_target") return false;
	if (target.workflow === "gate")
		return (
			new RegExp(
				`^PR #${target.pr} \\| pr-gates \\| (?:opened|reopened|synchronize|edited|ready_for_review)$`,
			).test(run.display_title ?? "") &&
			run.pull_requests?.some(
				(pr) => pr.number === target.pr && pr.head?.sha === target.head,
			)
		);
	const action =
		/^PR #(\d+) \| pr-agent-review \| (?:opened|reopened|ready_for_review)(?: \| head:([a-f0-9]{40}))?$/.exec(
			run.display_title ?? "",
		);
	return (
		Number(action?.[1]) === target.pr &&
		(action[2]
			? action[2] === target.head
			: run.pull_requests?.some(
					(pr) => pr.number === target.pr && pr.head?.sha === target.head,
				))
	);
}

function observation(run, target, binding) {
	const runId = positiveNumber(run?.id);
	const attempt = positiveNumber(run?.run_attempt);
	const suite = positiveNumber(run?.check_suite_id);
	if (
		!runId ||
		!attempt ||
		!suite ||
		!identity(run, target) ||
		(binding && binding.runId !== runId)
	)
		return { state: "unknown" };
	const commentId =
		run.event === "issue_comment"
			? positiveNumber(/ \| comment:([1-9]\d*)$/.exec(run.display_title)?.[1])
			: null;
	const known = {
		runId,
		attempt,
		suite,
		...(positiveNumber(run.workflow_id) ? { workflowId: run.workflow_id } : {}),
		...(commentId ? { commentId } : {}),
		...(Number.isFinite(Date.parse(run.run_started_at))
			? { startedAt: new Date(Date.parse(run.run_started_at)).toISOString() }
			: {}),
	};
	if (binding && binding.attempt !== attempt)
		return {
			state: attempt > binding.attempt ? "attempt-changed" : "unknown",
			...(attempt > binding.attempt ? known : {}),
		};
	if (IN_PROGRESS.has(run.status) && run.conclusion === null)
		return { state: "pending", ...known, status: run.status };
	if (run.status === "completed" && CONCLUSIONS.has(run.conclusion))
		return {
			state: "completed",
			...known,
			status: run.status,
			conclusion: run.conclusion,
		};
	return { state: "unknown" };
}

function validReviewComment(comment, target) {
	return (
		comment?.id === target.request &&
		sameRepo(comment.issue_url) &&
		comment.issue_url.slice(apiRoot.length) === `/issues/${target.pr}` &&
		comment.user?.type === "User" &&
		["/review", "/improve"].includes(comment.body) &&
		["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association) &&
		Number.isFinite(Date.parse(comment.created_at))
	);
}

async function observe(row, read, fresh) {
	const target = row.target;
	const binding = target.runId ? target : row.binding;
	if (binding) {
		const run = await read(`${API}/actions/runs/${binding.runId}`, { fresh });
		return run?.unavailable
			? { state: "github-unavailable", githubError: run.githubError }
			: observation(run, target, binding);
	}
	let requestedAt = row.requestedAt;
	if (!requestedAt) {
		const comment = await read(`${API}/issues/comments/${target.request}`, {
			fresh,
		});
		if (comment?.unavailable)
			return { state: "github-unavailable", githubError: comment.githubError };
		if (!validReviewComment(comment, target)) return { state: "unknown" };
		requestedAt = new Date(Date.parse(comment.created_at)).toISOString();
	}
	const list = `${API}/actions/workflows/${WORKFLOWS.review}/runs?event=issue_comment&per_page=${COMMENT_RUN_PAGE_SIZE}&created=${encodeURIComponent(`>=${requestedAt}`)}`;
	for (let page = 1; page <= COMMENT_RUN_PAGES; page++) {
		const result = await read(page === 1 ? list : `${list}&page=${page}`, {
			fresh,
		});
		if (result?.unavailable)
			return {
				state: "github-unavailable",
				githubError: result.githubError,
				requestedAt,
			};
		if (!Array.isArray(result?.workflow_runs)) break;
		const matches = result.workflow_runs.filter((run) => identity(run, target));
		if (matches.length === 1)
			return { ...observation(matches[0], target), requestedAt };
		if (matches.length > 1) break;
		const count = result.total_count;
		const seen =
			(page - 1) * COMMENT_RUN_PAGE_SIZE + result.workflow_runs.length;
		if (
			Number.isSafeInteger(count)
				? seen >= count
				: result.workflow_runs.length < COMMENT_RUN_PAGE_SIZE
		)
			return { state: "request-pending", requestedAt };
		if (result.workflow_runs.length < COMMENT_RUN_PAGE_SIZE) break;
	}
	return { state: "unknown", reason: "comment-runs-incomplete", requestedAt };
}

function resultFact(target, observation, claim) {
	if (
		!claim?.claimPeriod ||
		observation.state !== "completed" ||
		!CONCLUSIONS.has(observation.conclusion)
	)
		return null;
	if (
		!positiveNumber(observation.runId) ||
		!positiveNumber(observation.attempt)
	)
		return null;
	if (target.request && target.request !== observation.commentId) return null;
	return {
		issue: target.issue,
		pr: target.pr,
		head: target.head,
		workflow: target.workflow,
		runId: observation.runId,
		attempt: observation.attempt,
		conclusion: observation.conclusion,
		...(observation.commentId ? { request: observation.commentId } : {}),
		stamp: ownershipStamp(claim),
		claimPeriod: claim.claimPeriod,
	};
}

function factKey(fact) {
	return createHash("sha256").update(JSON.stringify(fact)).digest("hex");
}

// A handled run is a completed observation for that exact old wait, not a
// reason to keep asking the current-run endpoint about later attempts.
function handledForRow(state, row) {
	const target = row.target;
	const candidates = Object.values(state.handled ?? {}).filter(
		({ fact, observation }) => {
			if (
				!observation ||
				fact.issue !== target.issue ||
				fact.pr !== target.pr ||
				fact.head !== target.head ||
				fact.workflow !== target.workflow ||
				fact.stamp !== row.stamp ||
				(row.claimPeriod && row.claimPeriod !== fact.claimPeriod)
			)
				return false;
			const binding = row.binding ?? target;
			if (target.request && fact.request !== target.request) return false;
			return (
				(!binding.runId && target.request) ||
				(binding.runId === fact.runId && binding.attempt === fact.attempt)
			);
		},
	);
	return candidates.length === 1 ? candidates[0] : null;
}

function retireHandledRow(state, row) {
	const receipt = handledForRow(state, row);
	if (!receipt) return false;
	const { fact, observation, requestedAt } = receipt;
	const previous = row.observation;
	const sameResult = (result) =>
		result?.state === "completed" &&
		result.runId === fact.runId &&
		result.attempt === fact.attempt &&
		result.conclusion === fact.conclusion &&
		(!fact.request || result.commentId === fact.request);
	if (sameResult(row.resultNotice)) delete row.resultNotice;
	// Keep a separately observed correction, a higher attempt or head/state
	// invalidation. The processed result must not consume that evidence.
	if (terminal(previous?.state) && !sameResult(previous)) return false;
	row.claimPeriod = fact.claimPeriod;
	row.binding = { runId: fact.runId, attempt: fact.attempt };
	if (fact.request && requestedAt) row.requestedAt = requestedAt;
	row.observation = observation;
	row.due = null;
	if (row.read) row.retiredRead = row.read.id;
	delete row.read;
	delete row.event;
	delete row.notice;
	return true;
}

function sameScope(a, b) {
	return (
		a &&
		b &&
		a.issue === b.issue &&
		a.pr === b.pr &&
		a.head === b.head &&
		a.stamp === b.stamp &&
		a.claimPeriod &&
		a.claimPeriod === b.claimPeriod
	);
}

function receiptFor(state, fact) {
	return fact && state.handled?.[factKey(fact)];
}

export function renderPrFinding(finding, parts) {
	if (!parts.length) return null;
	const { subject, suffix } = finding.prFinding;
	return {
		...finding,
		state: parts
			.map((part) => part.kind)
			.sort()
			.join(","),
		text: `${subject}：${[...parts.map((part) => part.text), ...suffix].join("；")}。下一步：${parts.map((part) => part.next).join("；")}。`,
		prFinding: { ...finding.prFinding, parts },
	};
}

// A newer current check must not replace an older unread terminal fact.
// Preserve its original scope, so a later confirmation removes only its own
// Issue/head/claim/run/attempt/result even when a notice contains both.
export const isCheckPart = (part) =>
	Boolean(part.check || part.kind.startsWith("checks:"));

export function legacyCheckPull(notice) {
	if (notice.prFinding) return null;
	const match = /^pr-([1-9]\d*)(?:-previous-check-[a-f0-9]{20})?$/.exec(
		notice.key,
	);
	if (
		!match ||
		!String(notice.state)
			.split(",")
			.some(
				(kind) =>
					kind === "check-failed" ||
					/^checks:[a-f0-9]{40}:(?:passed|failed)$/.test(kind),
			)
	)
		return null;
	return positiveNumber(match[1]);
}

export function mergePrFinding(previous, next) {
	const prior = previous?.prFinding;
	const current = next.prFinding;
	if (!previous || !current) return { notice: next };
	if (
		prior &&
		prior.scope.issue === current.scope.issue &&
		prior.scope.pr === current.scope.pr
	) {
		const currentKinds = new Set(current.parts.map((part) => part.kind));
		const retained = prior.parts
			.filter((part) => isCheckPart(part) && !currentKinds.has(part.kind))
			.map((part) => ({ ...part, scope: part.scope ?? prior.scope }));
		return {
			notice: retained.length
				? renderPrFinding(next, [...retained, ...current.parts])
				: next,
		};
	}
	const legacyPull = legacyCheckPull(previous);
	if (legacyPull) {
		// Give the historical result a separate key in the same PR scope.
		// Its notification state, original content and placement stay intact.
		const id = createHash("sha256")
			.update(
				JSON.stringify([
					previous.key,
					previous.revision,
					previous.at,
					previous.state,
				]),
			)
			.digest("hex")
			.slice(0, 20);
		return {
			notice: next,
			retained: [{ ...previous, key: `pr-${legacyPull}-previous-check-${id}` }],
		};
	}
	// Older unstructured check notices carry no proof for a later receipt.
	// Keep them intact instead of interpreting their text or same key as proof.
	if (prior?.parts.some(isCheckPart)) {
		const issue = previous.issues?.[0];
		const id = createHash("sha256")
			.update(
				JSON.stringify([
					previous.key,
					previous.revision,
					previous.at,
					previous.text,
				]),
			)
			.digest("hex")
			.slice(0, 20);
		return {
			notice: next,
			retained: [
				{
					...previous,
					key: `notify|pr-history|#${issue}|${id}`,
					state: "notify",
				},
			],
		};
	}
	return { notice: next };
}

function handledCheck(state, scope, check) {
	return (
		check?.runId &&
		check?.attempt &&
		check?.checkId &&
		check?.workflowId &&
		Object.values(state.handled ?? {}).some(
			({ fact, jobs, workflowId }) =>
				sameScope(scope, fact) &&
				fact.runId === check.runId &&
				fact.attempt === check.attempt &&
				workflowId === check.workflowId &&
				fact.conclusion === check.conclusion &&
				Array.isArray(jobs) &&
				jobs.some(
					(job) =>
						job.checkId === check.checkId &&
						job.conclusion === check.conclusion,
				),
		)
	);
}

function withoutHandled(state, notice, claim) {
	if (
		notice.prResult &&
		notice.prResult.issue === claim.issue &&
		notice.prResult.claimPeriod === claim.claimPeriod &&
		notice.prResult.stamp === ownershipStamp(claim) &&
		receiptFor(state, notice.prResult)
	)
		return null;
	const structured = notice.prFinding;
	if (!structured) return notice;
	const parts = structured.parts.filter((part) => {
		const scope = part.scope ?? structured.scope;
		return (
			scope.issue !== claim.issue ||
			scope.claimPeriod !== claim.claimPeriod ||
			scope.stamp !== ownershipStamp(claim) ||
			!handledCheck(state, scope, part.check)
		);
	});
	return parts.length === structured.parts.length
		? notice
		: renderPrFinding(notice, parts);
}

export function previewPrFactDelivery(dir, session, finding) {
	const scope = finding.prFinding.scope;
	if (!scope.issue || !scope.stamp) return finding;
	const claim = owner(scope.issue, { dir });
	if (claim?.session !== session || ownershipStamp(claim) !== scope.stamp)
		return null;
	return withoutHandled(readState(dir), finding, {
		...claim,
		issue: scope.issue,
		claimPeriod: scope.claimPeriod,
	});
}

export function withPrFactDelivery(dir, session, finding, write) {
	const scope = finding.prFinding.scope;
	if (!scope.issue || !scope.stamp) return write(finding);
	return withLock(dir, "owners", () => {
		const claim = owner(scope.issue, { dir });
		if (
			claim?.session !== session ||
			ownershipStamp(claim) !== finding.prFinding.scope.stamp
		)
			return false;
		return changeState(dir, (state) => {
			const verified = {
				...claim,
				issue: scope.issue,
				claimPeriod: scope.claimPeriod,
			};
			rewriteNotices(
				session,
				(notice) => withoutHandled(state, notice, verified),
				{ dir },
			);
			return write(withoutHandled(state, finding, verified));
		});
	});
}

async function currentClaim(issue, dir) {
	const { issueClaims, readIssues } = await import("./patrol.mjs");
	return issueClaims(
		readIssues([issue], { dir, fresh: true, dryRun: true, strict: true }),
	).get(issue);
}

async function readJobs(runId, attempt, read) {
	const jobs = [];
	for (let page = 1; page <= 3; page++) {
		const response = await read(
			`${API}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
			{ fresh: true },
		);
		if (response?.unavailable)
			throw new Error(`GitHub 读取已停止：${response.githubError}`);
		if (
			!Array.isArray(response?.jobs) ||
			!Number.isSafeInteger(response.total_count)
		)
			return [];
		for (const job of response.jobs) {
			const checkId = positiveNumber(
				/^https:\/\/api\.github\.com\/repos\/AgoraIO-Extensions\/agent-infra\/check-runs\/([1-9]\d*)$/.exec(
					job.check_run_url ?? "",
				)?.[1],
			);
			if (
				checkId &&
				job.run_id === runId &&
				job.run_attempt === attempt &&
				job.status === "completed" &&
				CONCLUSIONS.has(job.conclusion)
			)
				jobs.push({ checkId, conclusion: job.conclusion, name: job.name });
		}
		if ((page - 1) * 100 + response.jobs.length >= response.total_count)
			return jobs;
		if (response.jobs.length < 100) return [];
	}
	return [];
}

function sameRequestScope(row, target, stamp) {
	return (
		row.stamp === stamp &&
		row.target.issue === target.issue &&
		row.target.pr === target.pr &&
		row.target.head === target.head &&
		row.target.workflow === target.workflow
	);
}

function requestBinding(state, target, stamp, request, runId) {
	return Object.values(state.targets).find(
		(row) =>
			sameRequestScope(row, target, stamp) &&
			row.requestedAt &&
			(row.target.request ?? row.observation?.commentId) === request &&
			row.binding?.runId === runId,
	);
}

function commentAttempt(state, target, stamp, row) {
	if (row?.stamp !== stamp || !row.binding || !row.requestedAt) return null;
	const candidates = Object.values(state.targets).filter(
		(candidate) =>
			sameRequestScope(candidate, target, stamp) &&
			candidate.observation?.commentId === target.request &&
			candidate.binding?.runId === row.binding.runId &&
			candidate.binding.attempt === candidate.observation.attempt,
	);
	const attempts = new Set([
		row.binding.attempt,
		...candidates.map((candidate) => candidate.binding.attempt),
	]);
	for (const { fact } of Object.values(state.handled ?? {}))
		if (
			fact.issue === target.issue &&
			fact.pr === target.pr &&
			fact.head === target.head &&
			fact.workflow === target.workflow &&
			fact.stamp === stamp &&
			fact.request === target.request &&
			fact.runId === row.binding.runId
		)
			attempts.add(fact.attempt);
	if (attempts.size > 1)
		throw new Error(
			"评论请求存在多个尝试，请用 run:ID:attempt 明确指定已处理的尝试",
		);
	return row.binding;
}

async function acknowledge(
	target,
	conclusion,
	{
		dir = stateDir(),
		clock = Date.now,
		read = githubRead,
		readClaim = currentClaim,
		session = process.env.CODEX_THREAD_ID,
	} = {},
) {
	const claim = owner(target.issue, { dir });
	if (!ownershipStamp(claim) || claim.session !== session)
		throw new Error("只有当前负责主会话可以确认 PR 结果");
	const stamp = ownershipStamp(claim);
	if (!CONCLUSIONS.has(conclusion))
		throw new Error("必须明确给出已处理的原生运行结果");
	const get = (path, flags) => readForWait(path, flags, { dir, clock, read });
	const stateBefore = readState(dir);
	const [, row] = matchingEntry(stateBefore, target);
	const binding = target.runId
		? target
		: commentAttempt(stateBefore, target, stamp, row);
	if (!binding?.runId) throw new Error("评论请求尚无已绑定的运行");
	let run = await get(`${API}/actions/runs/${binding.runId}`, {
		fresh: true,
	});
	if (
		target.runId &&
		run?.id === binding.runId &&
		run.run_attempt > binding.attempt
	)
		run = await get(
			`${API}/actions/runs/${binding.runId}/attempts/${binding.attempt}`,
			{ fresh: true },
		);
	if (run?.unavailable)
		throw new Error(`GitHub 读取已停止：${run.githubError}`);
	const observed = observation(run, target, binding);
	if (
		run?.event === "pull_request_target" &&
		run.head_sha !== target.head &&
		!(
			target.workflow === "review" &&
			run.display_title?.endsWith(` | head:${target.head}`)
		)
	)
		throw new Error("运行没有固定到目标 head 的提交证据");
	if (
		observed.state !== "completed" ||
		observed.runId !== binding.runId ||
		observed.attempt !== binding.attempt ||
		observed.conclusion !== conclusion
	)
		throw new Error("原生运行身份、尝试或结果不匹配");
	let verifiedRequest;
	if (run.event === "issue_comment") {
		// The default-branch SHA does not establish the requested PR head.
		// An explicit rerun shares the verified request of its original run,
		// but the receipt always names the selected, current native attempt.
		const currentState = readState(dir);
		verifiedRequest = requestBinding(
			currentState,
			target,
			stamp,
			observed.commentId,
			observed.runId,
		);
		if (!observed.commentId || !verifiedRequest)
			throw new Error("评论请求没有匹配的已核实绑定");
		const conflicting =
			Object.values(currentState.targets).some(
				(candidate) =>
					candidate.target.pr === target.pr &&
					(candidate.target.request ??
						(candidate.requestedAt && candidate.observation?.commentId)) ===
						observed.commentId &&
					(candidate.target.issue !== target.issue ||
						candidate.target.head !== target.head),
			) ||
			Object.values(currentState.handled ?? {}).some(
				({ fact }) =>
					fact.pr === target.pr &&
					fact.request === observed.commentId &&
					(fact.issue !== target.issue || fact.head !== target.head),
			);
		if (conflicting) throw new Error("评论请求存在不同目标绑定");
		const comment = await get(`${API}/issues/comments/${observed.commentId}`, {
			fresh: true,
		});
		if (comment?.unavailable)
			throw new Error(`GitHub 读取已停止：${comment.githubError}`);
		if (
			!validReviewComment(comment, {
				...target,
				request: observed.commentId,
			}) ||
			new Date(Date.parse(comment.created_at)).toISOString() !==
				verifiedRequest.requestedAt
		)
			throw new Error("评论请求身份不匹配");
	}
	const jobs =
		target.workflow === "review"
			? []
			: await readJobs(observed.runId, observed.attempt, get);
	const pull = await get(`${API}/pulls/${target.pr}`, { fresh: true });
	if (pull?.unavailable)
		throw new Error(`GitHub 读取已停止：${pull.githubError}`);
	const primary = extractPrimaryIssueNumbers(pull?.body ?? "");
	if (
		pull?.number !== target.pr ||
		pull?.state !== "open" ||
		pull?.head?.sha !== target.head ||
		primary.length !== 1 ||
		primary[0] !== target.issue
	)
		throw new Error("PR 当前完整 head 或主 Issue 不匹配");
	let proof;
	try {
		proof = await readClaim(target.issue, dir);
	} catch (error) {
		const reason = githubReadError(error);
		if (reason) pauseGitHub(dir, clock, reason);
		throw error;
	}
	if (githubReadError(proof?.error)) {
		const reason = githubReadError(proof.error);
		pauseGitHub(dir, clock, reason);
		throw new Error(`GitHub 读取已停止：${reason}`);
	}
	if (
		!proof?.open ||
		proof.type !== "Issue" ||
		!proof.complete ||
		proof.error ||
		proof.claim !== session ||
		!proof.claimPeriod
	)
		throw new Error("GitHub 当前认领无法核实");
	return withLock(dir, "owners", () => {
		const current = owner(target.issue, { dir });
		if (current?.session !== session || ownershipStamp(current) !== stamp)
			throw new Error("认领期已变化");
		const result = changeState(dir, (state) => {
			const fact = resultFact(target, observed, {
				...current,
				claimPeriod: proof.claimPeriod,
			});
			const id = factKey(fact);
			state.handled ??= {};
			const previous = state.handled[id];
			if (
				previous?.workflowId &&
				observed.workflowId &&
				previous.workflowId !== observed.workflowId
			)
				throw new Error("原生 workflow 身份不匹配");
			const verifiedJobs = new Map(
				[...(Array.isArray(previous?.jobs) ? previous.jobs : []), ...jobs].map(
					(job) => [`${job.checkId}/${job.conclusion}`, job],
				),
			);
			state.handled[id] = {
				fact,
				observation: observed,
				...(verifiedRequest?.requestedAt
					? { requestedAt: verifiedRequest.requestedAt }
					: {}),
				jobs: [...verifiedJobs.values()],
				workflowId: observed.workflowId ?? previous?.workflowId,
			};
			for (const wait of Object.values(state.targets))
				if (sameRequestScope(wait, target, stamp))
					retireHandledRow(state, wait);
			for (const [key, receipt] of Object.entries(state.handled))
				if (
					ownershipStamp(owner(receipt.fact.issue, { dir })) !==
					receipt.fact.stamp
				)
					delete state.handled[key];
			return id;
		});
		const state = readState(dir);
		const receipt = state.handled?.[result];
		if (!receipt) throw new Error("处理确认未能回读");
		rewriteNotices(
			session,
			(notice) =>
				withoutHandled(state, notice, {
					...current,
					issue: target.issue,
					claimPeriod: proof.claimPeriod,
				}),
			{ dir },
		);
		return { state: "handled", ...receipt.fact, jobs: receipt.jobs.length };
	});
}

function view(row, now) {
	return {
		...row.target,
		...row.observation,
		...(row.target.workflow === "review"
			? { reviewHeadEvidence: "verify-on-pr" }
			: {}),
		...(row.read?.until > now ? { state: "reading" } : {}),
		...(row.due ? { checkAt: new Date(row.due).toISOString() } : {}),
	};
}

async function check(
	target,
	{
		dir = stateDir(),
		clock = Date.now,
		read = githubRead,
		register = true,
	} = {},
) {
	const now = clock();
	const claim = owner(target.issue, { dir });
	if (!claim) throw new Error(`Issue #${target.issue} 没有本地负责会话`);
	const stamp = ownershipStamp(claim);
	const selected = changeState(dir, (state) => {
		let [key, row] = matchingEntry(state, target);
		if (row && row.target.issue !== target.issue)
			throw new Error(`PR #${target.pr} 的这项等待已绑定到另一个 Issue`);
		if (!row || row.keepUntil <= now || row.stamp !== stamp) {
			if (!register) return {};
			key = keyOf(target);
			row = state.targets[key] = {
				target,
				stamp,
				registeredAt: now,
				due: now,
				keepUntil: now + KEEP_FOR,
			};
		}
		if (retireHandledRow(state, row)) return { row };
		const paused = githubPause(state, now);
		if (paused) return { row, ...paused };
		if (
			state.listeners[target.pr]?.starting &&
			state.listeners[target.pr]?.until > now
		)
			return { row, starting: true };
		if (
			terminal(row.observation?.state) ||
			(row.due > now && !row.event) ||
			row.read?.until > now
		)
			return { row };
		const requests =
			row.target.runId || row.binding
				? 1
				: COMMENT_RUN_PAGES + Number(!row.requestedAt);
		const work = {
			id: randomUUID(),
			until: now + requests * READ_TIMEOUT + 5_000,
		};
		const event = row.event;
		// On first binding the ordinary CLI cache may still contain the prior attempt.
		// The shared read lease also covers this initial current-run lookup.
		const fresh = Boolean(
			row.target.runId || event || row.observation || row.read,
		);
		row.read = work;
		delete row.event;
		return { key, row, work, event, fresh };
	});
	if (!selected.row) return { state: "inactive" };
	if (selected.unavailable)
		return {
			...view(selected.row, now),
			state: "github-unavailable",
			githubError: selected.githubError,
			checkAt: selected.checkAt,
		};
	if (selected.starting && !selected.row.observation)
		return { ...view(selected.row, now), state: "listening" };
	if (!selected.work) return view(selected.row, now);
	let observed;
	try {
		observed = await observe(
			selected.row,
			(path, flags) => readForWait(path, flags, { dir, clock, read }),
			selected.fresh,
		);
	} catch {
		observed = { state: "read-error" };
	}
	const finished = clock();
	const result = changeState(dir, (state) => {
		const row = state.targets[selected.key];
		if (!row || row.stamp !== stamp) return { state: "inactive" };
		if (row.read?.id !== selected.work.id) {
			if (row.retiredRead === selected.work.id) {
				delete row.retiredRead;
				// The handled attempt no longer follows a later attempt. A distinct
				// native terminal result of the same attempt remains actionable.
				const previous = row.observation;
				const fact = resultFact(row.target, observed, {
					...claim,
					claimPeriod: row.claimPeriod,
				});
				if (
					fact &&
					previous?.state === "completed" &&
					observed.runId === previous.runId &&
					observed.attempt === previous.attempt &&
					observed.commentId === previous.commentId &&
					observed.conclusion !== previous.conclusion &&
					!receiptFor(state, fact)
				) {
					row.observation = observed;
					row.notice = true;
				}
			}
			return view(row, finished);
		}
		const earlySuites = row.read.suites ?? [];
		delete row.read;
		// The PR snapshot may predate registration. Use this lookup's
		// result before a failed review hint can reuse the previous one.
		if (
			observed.state === "pending" &&
			state.openHeads?.[row.target.pr]?.head === row.target.head
		)
			row.confirmedCurrentHead = true;
		if (
			selected.event === "review-hint" &&
			["unknown", "read-error"].includes(observed.state)
		)
			observed = row.observation ?? observed;
		if (observed.requestedAt) row.requestedAt = observed.requestedAt;
		delete observed.requestedAt;
		if (observed.runId && observed.state !== "attempt-changed") {
			row.binding = { runId: observed.runId, attempt: observed.attempt };
			if (row.target.request && observed.commentId === row.target.request) {
				const alias = keyOf({ ...row.target, ...row.binding, request: null });
				const duplicate = state.targets[alias];
				if (
					duplicate?.stamp === stamp &&
					duplicate.target.issue === target.issue
				) {
					// A known terminal result outranks another path's older list row.
					if (terminal(duplicate.observation?.state)) {
						observed = duplicate.observation;
						row.headChange = duplicate.headChange;
					}
					row.notice ||= duplicate.notice;
					row.resultNotice ??= duplicate.resultNotice;
					row.keepUntil = Math.min(row.keepUntil, duplicate.keepUntil);
					delete state.targets[alias];
				}
			}
		}
		if (observed.state === "pending" && earlySuites.includes(observed.suite))
			row.event = true;
		recordObservation(row, observed);
		row.due = terminal(observed.state)
			? null
			: observed.state === "github-unavailable"
				? state.githubUnavailableUntil
				: row.due > now
					? row.due
					: finished + CHECK_INTERVAL;
		return {
			...view(row, finished),
			reread: Boolean(
				row.event &&
					!terminal(observed.state) &&
					observed.state !== "github-unavailable",
			),
		};
	});
	if (result.reread)
		return check(target, { dir, clock, read, register: false });
	delete result.reread;
	return result;
}

const EVENT_TYPES = {
	suite: "com.github.pull_request.check_suite.status.changed.v1",
	head: "com.github.pull_request.head.changed.v1",
	state: "com.github.pull_request.state.changed.v1",
};
const LISTEN_TIME = 60_000;
const apiRoot = `https://api.github.com/${API}`;
const sameRepo = (url) =>
	typeof url === "string" &&
	url.toLowerCase().startsWith(`${apiRoot.toLowerCase()}/`);

// GitHub's PR event stream can address the same repository by database ID.
const eventApiRoots = [
	apiRoot,
	"https://api.github.com/repositories/1316991471",
];

function eventObjectPath(url) {
	if (typeof url !== "string") return null;
	const lower = url.toLowerCase();
	const root = eventApiRoots.find((value) =>
		lower.startsWith(`${value.toLowerCase()}/`),
	);
	return root ? url.slice(root.length) : null;
}

async function githubListen(pr, { ready, event }) {
	const child = spawn(
		"gh",
		[
			"event",
			"listen",
			"--resource",
			`https://github.com/${REPOSITORY}/pull/${pr}`,
			"--timeout",
			"60s",
			"--follow",
			"--event",
			Object.values(EVENT_TYPES).join(","),
		],
		{ stdio: ["ignore", "pipe", "pipe"], timeout: LISTEN_TIME + 1_000 },
	);
	const done = new Promise((resolve) => {
		child.once("error", resolve);
		child.once("close", resolve);
	});
	let unavailable;
	const stderr = createInterface({ input: child.stderr });
	stderr.on("line", (line) => {
		unavailable ??= githubReadError(line);
		if (/^Listening for events(?: on a new subscription)?\.$/.test(line))
			void ready().catch(() => child.kill());
	});
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			let data;
			try {
				data = JSON.parse(line);
			} catch {
				continue;
			}
			await event(data);
		}
	} finally {
		child.kill();
		await done;
	}
	return unavailable ? { unavailable } : null;
}

function relevantEvent(pr, event) {
	if (typeof event?.id !== "string" || !event.id || event.id.length > 500)
		return null;
	const url = eventObjectPath(event.data?.api_url);
	if (!url) return null;
	const id = createHash("sha256").update(event.id).digest("hex");
	if (
		event.type === EVENT_TYPES.suite &&
		CONCLUSIONS.has(event.data.conclusion)
	) {
		const suite = positiveNumber(/^\/check-suites\/(\d+)$/.exec(url)?.[1]);
		if (suite && url === `/check-suites/${suite}`) return { id, suite };
	}
	if (
		[EVENT_TYPES.head, EVENT_TYPES.state].includes(event.type) &&
		url === `/pulls/${pr}`
	)
		return { id };
	return null;
}

const activeRows = (state, pr, now) =>
	Object.values(state.targets).filter(
		(row) => row.target.pr === pr && row.keepUntil > now,
	);

function followEvent(pr, lease, signal, { dir, clock }) {
	return changeState(dir, (state) => {
		const listener = state.listeners[pr];
		if (
			listener?.id !== lease.id ||
			listener.until <= clock() ||
			listener.events.includes(signal.id)
		)
			return [];
		const now = clock();
		const rows = activeRows(state, pr, now);
		if (!signal.suite) {
			const targets = rows.filter((row) => row.observation?.state !== "closed");
			if (targets.length)
				listener.events = [...listener.events.slice(-63), signal.id];
			return targets.map((row) => row.target);
		}
		const targets = [];
		let matched = false;
		for (const row of rows) {
			if (terminal(row.observation?.state)) continue;
			if (row.observation?.suite === signal.suite) {
				row.event = true;
				targets.push(row.target);
				matched = true;
			} else if (!row.observation?.suite && row.read?.until > now) {
				const suites = row.read.suites ?? [];
				if (!suites.includes(signal.suite))
					row.read.suites = [...suites.slice(-63), signal.suite];
				matched = true;
			}
		}
		if (matched) listener.events = [...listener.events.slice(-63), signal.id];
		return targets;
	});
}

function observeOpenHead(state, pull, readStartedAt) {
	state.openHeads ??= {};
	const previous = state.openHeads[pull.number];
	const head = pull.head.sha;
	if (previous?.readStartedAt >= readStartedAt)
		return previous.head === head ? previous.occurrence : undefined;
	const occurrence =
		previous?.head === head ? previous.occurrence : randomUUID();
	state.openHeads[pull.number] = { head, occurrence, readStartedAt };
	return occurrence;
}

function recordPullHead(
	targets,
	pull,
	dir,
	readStartedAt,
	beforeSnapshot = false,
) {
	if (!["open", "closed"].includes(pull?.state) || !HEAD.test(pull?.head?.sha))
		return;
	changeState(dir, (state) => {
		for (const target of targets) {
			if (pull.number !== target.pr) continue;
			const row = state.targets[keyOf(target)];
			if (
				!row ||
				row.registeredAt > readStartedAt ||
				(beforeSnapshot && row.registeredAt === readStartedAt) ||
				row.headReadAt >= readStartedAt
			)
				continue;
			// Compare when the authoritative read started. A slower response can
			// arrive after a later observation has already updated the same row.
			row.headReadAt = readStartedAt;
			const occurrence =
				pull.state === "open"
					? observeOpenHead(state, pull, readStartedAt)
					: undefined;
			if (pull.state === "open" && target.head === pull.head.sha) {
				if (occurrence && !terminal(row.observation?.state))
					row.confirmedCurrentHead = true;
				continue;
			}
			const next =
				pull.state === "closed"
					? { state: "closed" }
					: { state: "head-changed", currentHead: pull.head.sha };
			if (
				row.observation?.state === next.state &&
				row.observation.currentHead === next.currentHead
			)
				continue;
			if (
				next.state === "head-changed" &&
				row.notice &&
				["completed", "attempt-changed"].includes(row.observation?.state)
			)
				row.resultNotice = row.observation;
			// Reopen delivery only for an active, verified run whose own
			// head was observed as current.
			row.headChange = occurrence
				? {
						occurrence,
						invalidatedPending: Boolean(
							row.confirmedCurrentHead &&
								row.binding &&
								!terminal(row.observation?.state),
						),
					}
				: undefined;
			delete row.confirmedCurrentHead;
			delete row.read;
			delete row.event;
			row.due = null;
			recordObservation(row, next);
		}
	});
}

function recordObservation(row, value) {
	const previous = row.observation;
	row.observation = value;
	if (
		(terminal(value.state) &&
			(previous?.state !== value.state ||
				previous?.currentHead !== value.currentHead)) ||
		(["read-error", "github-unavailable", "unknown"].includes(value.state) &&
			(previous?.state !== value.state || previous?.reason !== value.reason))
	)
		row.notice = true;
}

async function watch(
	target,
	{
		dir = stateDir(),
		clock = Date.now,
		read = githubRead,
		listen = githubListen,
	} = {},
) {
	const now = clock();
	const lease = changeState(dir, (state) => {
		const previous = state.listeners[target.pr];
		if (previous?.next > now || state.githubUnavailableUntil > now) return null;
		const claim = owner(target.issue, { dir });
		if (!claim) return null;
		const [, existing] = matchingEntry(state, target);
		if (
			handledForRow(state, existing ?? { target, stamp: ownershipStamp(claim) })
		)
			return null;
		if (
			existing?.stamp === ownershipStamp(claim) &&
			terminal(existing.observation?.state)
		)
			return null;
		const listener = {
			id: randomUUID(),
			until: now + LISTEN_TIME + 5_000,
			next: now + CHECK_INTERVAL,
			events: previous?.events ?? [],
			starting: true,
		};
		state.listeners[target.pr] = listener;
		return listener;
	});
	const opts = { dir, clock, read };
	if (!lease) return check(target, opts);
	let attached;
	const ready = () =>
		(attached ??= Promise.resolve().then(() => {
			changeState(dir, (state) => {
				const current = state.listeners[target.pr];
				if (current?.id === lease.id) delete current.starting;
			});
			return check(target, opts);
		}));
	let stream;
	try {
		stream = await listen(target.pr, {
			ready,
			event: async (event) => {
				await ready();
				const signal = relevantEvent(target.pr, event);
				if (!signal) return;
				const targets = followEvent(target.pr, lease, signal, opts);
				if (!targets.length) return;
				if (signal.suite) {
					for (const candidate of targets)
						await check(candidate, { ...opts, register: false });
				} else {
					const readStartedAt = clock();
					const pull = await readForWait(
						`${API}/pulls/${target.pr}`,
						{ fresh: true },
						opts,
					);
					recordPullHead(targets, pull, dir, readStartedAt);
				}
			},
		});
	} catch {
		// A failed stream leaves each original deadline in place.
	} finally {
		changeState(dir, (state) => {
			const current = state.listeners[target.pr];
			if (current?.id === lease.id) current.until = 0;
		});
	}
	if (stream?.unavailable) pauseGitHub(dir, clock, stream.unavailable);
	const checked = await ready();
	const state = readState(dir);
	const paused = githubPause(state, clock());
	if (paused)
		return {
			...checked,
			state: "github-unavailable",
			githubError: paused.githubError,
			checkAt: paused.checkAt,
		};
	const [, row] = matchingEntry(state, target);
	return row ? view(row, clock()) : checked;
}

// Only simple, status-oriented legacy commands can be identified confidently.
const LEGACY_RUN =
	/^gh[ \t]+api[ \t]+--cache(?:[ \t]+|=)5m[ \t]+(?:"|')?\/?repos\/AgoraIO-Extensions\/agent-infra\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?:"|')?(?:[ \t]+--jq[ \t]+(['"])(\.status|\.conclusion|\{status, ?conclusion\})\3)?$/i;

function legacyPoll(payload) {
	if (payload.tool_name !== "Bash" || payload.tool_target_is_remote === true)
		return null;
	const input = payload.tool_input;
	if (typeof input?.command !== "string") return null;
	const command = input.command.trim();
	// Reject mismatched endpoint quotes and every mixed or expanded command.
	if (
		(command.split("'").length - 1) % 2 ||
		(command.split('"').length - 1) % 2
	)
		return null;
	const match = LEGACY_RUN.exec(command);
	if (!match) return null;
	const description = input.description;
	const waitDescription =
		typeof description === "string" &&
		/^(?:poll|wait(?:ing)?(?: for)?|轮询|等候|等待)(?:\b|[ \t]|(?=[\u3400-\u9fff]))/iu.test(
			description,
		);
	if (typeof description === "string" ? !waitDescription : !match[4])
		return null;
	const run = positiveNumber(match[1]);
	return run ? { run, attempt: positiveNumber(match[2]) } : null;
}

export function legacyRunWait(payload, { dir, now }) {
	const poll = legacyPoll(payload);
	if (!poll) return null;
	const { run, attempt } = poll;
	const matching = Object.values(readState(dir).targets).filter((row) => {
		const claim = owner(row.target.issue, { dir });
		return (
			claim &&
			ownershipStamp(claim) === row.stamp &&
			(claim.session === payload.session_id ||
				["implementer", "reviewer"].includes(payload.agent_type)) &&
			row.keepUntil > now &&
			row.due > now &&
			!row.event &&
			row.observation?.state === "pending" &&
			row.observation.runId === run &&
			(!attempt || row.observation.attempt === attempt)
		);
	});
	if (matching.length !== 1) return null;
	const row = matching[0];
	const target = row.target;
	const selection = target.request
		? `comment:${target.request}`
		: `run:${target.runId}:${target.attempt}`;
	return `同一运行上次读到 ${row.observation.status}，等待已共享至 ${new Date(row.due).toISOString()}。复用 node scripts/dev-agents/pr-wait.mjs ${target.issue} ${target.pr} ${target.head} ${target.workflow} ${selection}。即时取证可以显式使用 --method GET。`;
}

function matchingCiSignal(signal, binding) {
	if (signal.kind !== "ci" || signal.runId !== binding.runId) return false;
	if (signal.attempt) return signal.attempt === binding.attempt;
	return binding.startedAt
		? Date.parse(signal.at) >= Date.parse(binding.startedAt)
		: binding.attempt === 1;
}

function coveredByCheckNotice({ fact, observation, notices }) {
	if (fact?.workflow !== "ci") return false;
	return notices.some((notice) => {
		const structured = notice.prFinding;
		return structured?.parts.some(
			(part) =>
				sameScope(part.scope ?? structured.scope, fact) &&
				part.check?.name === "PR Gate" &&
				part.check?.runId === fact.runId &&
				part.check.attempt === fact.attempt &&
				part.check.conclusion === fact.conclusion &&
				part.check.checkId &&
				part.check.workflowId &&
				part.check.workflowId === observation.workflowId,
		);
	});
}

function markPatrolSignal(entry, signals, clock, dir) {
	if (!signals?.length || terminal(entry.observation?.state)) return false;
	const now = clock();
	return changeState(dir, (state) => {
		const row = state.targets[keyOf(entry.target)];
		if (
			!row ||
			row.stamp !== entry.stamp ||
			row.registeredAt !== entry.registeredAt ||
			terminal(row.observation?.state)
		)
			return false;
		const { target } = row;
		const binding = row.binding ?? target;

		const seen = row.signals ?? [];
		const singleReview =
			target.workflow === "review" &&
			activeRows(state, target.pr, now).filter(
				(candidate) =>
					candidate.target.workflow === "review" &&
					candidate.target.head === target.head &&
					!terminal(candidate.observation?.state),
			).length === 1;
		const matched = [];
		let exact = false;
		let hint = false;
		for (const signal of signals) {
			const time = Date.parse(signal.at);
			if (
				!Number.isFinite(time) ||
				time < Math.floor(row.registeredAt / 1000) * 1000 ||
				time > now
			)
				continue;
			const id = createHash("sha256")
				.update(JSON.stringify(signal))
				.digest("hex");
			if (seen.includes(id)) continue;
			if (
				signal.kind === "ci" &&
				target.workflow === "ci" &&
				matchingCiSignal(signal, {
					...binding,
					startedAt: row.observation?.startedAt,
				})
			) {
				exact = true;
			} else if (
				signal.kind === "review" &&
				target.workflow === "review" &&
				signal.head === target.head
			) {
				if (
					(signal.runId && signal.runId !== binding.runId) ||
					(signal.attempt && signal.attempt !== binding.attempt)
				)
					continue;
				if (signal.runId && signal.attempt) exact = true;
				else if (singleReview && row.due > now && row.reviewHintDue !== row.due)
					hint = true;
			} else continue;
			matched.push(id);
		}
		if (!matched.length) return false;
		row.signals = [...seen, ...matched].slice(-64);
		if (!exact && !hint) return false;
		if (hint) row.reviewHintDue = row.due;
		if (exact) row.event = true;
		else row.event ??= "review-hint";
		return true;
	});
}

function publishWaitNotice({ dir, now, target, key, claim, pullsReadAt }) {
	return withLock(dir, "owners", () =>
		changeState(dir, (state) => {
			const row = state.targets[key];
			const owners = readOwners({ dir });
			const current = owners[target.issue];
			if (
				(!row?.notice && !row?.resultNotice) ||
				row.registeredAt >= pullsReadAt ||
				current?.session !== claim.session ||
				ownershipStamp(claim) !== row.stamp ||
				ownershipStamp(current) !== row.stamp
			)
				return null;
			const field = row.resultNotice ? "resultNotice" : "notice";
			const observation = row.resultNotice ?? row.observation;
			const more = field === "resultNotice" && row.notice;
			const fact = resultFact(target, observation, claim);
			if (receiptFor(state, fact)) {
				rewriteNotices(
					claim.session,
					(notice) =>
						withoutHandled(state, notice, { ...claim, issue: target.issue }),
					{ dir },
				);
				delete row[field];
				return { more };
			}
			const headChange = observation.state === "head-changed";
			const headKey = headKeyOf(target, observation);
			const occurrenceKey =
				headChange && row.headChange
					? `${headKey}/${row.headChange.occurrence}`
					: null;
			const headNotices = state.headNotices[target.issue];
			// Keep delivery proof for the ownership period, even after the inbox
			// is read or additional waits are registered for an older head.
			if (
				headChange &&
				headNotices?.stamp === row.stamp &&
				headNotices.claimPeriod === row.claimPeriod &&
				((occurrenceKey && headNotices.heads[occurrenceKey]) ||
					(headNotices.heads[headKey] && !row.headChange?.invalidatedPending))
			) {
				delete row[field];
				return { more };
			}
			if (
				!headChange &&
				coveredByCheckNotice({
					fact,
					observation,
					notices: peekNotices(claim.session, { dir, now }),
				})
			) {
				delete row[field];
				return { more };
			}
			const noticeKey = createHash("sha256")
				.update(headChange ? `${row.stamp}/${occurrenceKey ?? headKey}` : key)
				.digest("hex")
				.slice(0, 16);
			const detail = headChange
				? `PR #${target.pr} 的旧提交等待已失效（head-changed）。当前 head ${observation.currentHead}。`
				: `PR #${target.pr} 的 ${target.workflow === "ci" ? "CI" : target.workflow === "gate" ? "PR Gates" : "PR-Agent"} 等待有变化。目标 head ${target.head}，${observation.runId ? `run ${observation.runId} / attempt ${observation.attempt}` : target.request ? `comment ${target.request}` : `run ${target.runId} / attempt ${target.attempt}`}，${observation.state}${observation.conclusion ? ` (${observation.conclusion})` : ""}。${observation.reason === "comment-runs-incomplete" ? "有限页内未能核对评论对应的运行，请检查 GitHub 的完整运行列表。" : ""}`;
			const item = {
				session: claim.session,
				key: `notify|pr-wait|#${target.issue}|${headChange ? "head-" : ""}${noticeKey}`,
				state: "notify",
				text: `${detail}按原分工交还正在负责的角色，并回读当前提交及原生结果。`,
				issues: [target.issue],
				...(fact ? { prResult: fact } : {}),
				wake: true,
			};
			const notice = addNotice(item.session, item, {
				dir,
				now,
				returnNotice: true,
			});
			item.trigger = { key: notice.key, revision: notice.revision };
			if (headChange) {
				for (const [issue, record] of Object.entries(state.headNotices))
					if (ownershipStamp(owners[issue]) !== record.stamp)
						delete state.headNotices[issue];
				rememberHeadNotice(state, row, occurrenceKey);
			}
			delete row[field];
			return {
				item,
				more,
				unavailable: observation.state === "github-unavailable",
			};
		}),
	);
}

// Existing patrol supplies the current open PR snapshots and the claim proof required by §5.3.
// Unread notices are handed back through its usual wake and inbox path.
export async function patrolPrWaits({
	dir,
	now,
	pulls,
	verifiedOwners,
	pullsReadAt = Number.POSITIVE_INFINITY,
	read = githubRead,
	request = (fetch) => fetch(),
}) {
	const started = Date.now();
	const clock = () => now.getTime() + Math.max(0, Date.now() - started);
	const rows = Object.values(readState(dir).targets);
	const byNumber = new Map(pulls.map((pull) => [pull.number, pull]));
	const notices = [];
	for (const entry of rows) {
		const target = entry.target;
		const key = keyOf(target);
		if (entry.keepUntil <= clock()) {
			changeState(dir, (state) => {
				if (state.targets[key]?.keepUntil <= clock()) {
					delete state.targets[key];
					if (
						!Object.values(state.targets).some(
							({ target: wait }) => wait.pr === target.pr,
						)
					)
						delete state.openHeads?.[target.pr];
				}
			});
			continue;
		}
		if (entry.registeredAt >= pullsReadAt) continue;
		const claim = verifiedOwners[target.issue];
		const pull = byNumber.get(target.pr);
		const primary = extractPrimaryIssueNumbers(pull?.body ?? "");
		if (
			!claim ||
			ownershipStamp(claim) !== entry.stamp ||
			!HEAD.test(pull?.headSha) ||
			primary.length !== 1 ||
			primary[0] !== target.issue
		)
			continue;
		if (claim.claimPeriod)
			changeState(dir, (state) => {
				const current = state.targets[key];
				if (
					!current ||
					current.stamp !== entry.stamp ||
					current.registeredAt !== entry.registeredAt
				)
					return;
				if (current.claimPeriod !== claim.claimPeriod) {
					if (
						current.claimPeriod &&
						["completed", "attempt-changed"].includes(
							current.observation?.state,
						)
					)
						current.notice = true;
					current.claimPeriod = claim.claimPeriod;
				}
			});
		recordPullHead(
			[target],
			{ number: target.pr, state: "open", head: { sha: pull.headSha } },
			dir,
			pullsReadAt,
			true,
		);
		if (target.head === pull.headSha) {
			const signalled = markPatrolSignal(entry, pull.waitSignals, clock, dir);
			if (
				signalled ||
				entry.event ||
				(entry.due !== null &&
					entry.due <= clock() &&
					!(entry.read?.until > clock()))
			)
				await check(target, {
					dir,
					clock,
					read: (path, flags) => request(() => read(path, flags)),
					register: false,
				});
		}
		let result;
		do {
			result = publishWaitNotice({
				dir,
				now,
				target,
				key,
				claim,
				pullsReadAt,
			});
			if (result?.item) notices.push(result.item);
		} while (result?.more);
		if (result?.unavailable) break;
	}
	return notices;
}

const STATUS_FIELDS = new Set([
	"id",
	"status",
	"conclusion",
	"updated_at",
	"run_attempt",
]);
const RUN_ENDPOINT =
	/^\/?repos\/AgoraIO-Extensions\/agent-infra\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?$/i;

function statusProjection(value) {
	if (typeof value !== "string") return false;
	const list = /^\[(.+)\]$/.exec(value)?.[1];
	const fields = list ? list.split(",").map((field) => field.trim()) : [value];
	return (
		fields.every(
			(field) => field.startsWith(".") && STATUS_FIELDS.has(field.slice(1)),
		) && fields.some((field) => field === ".status" || field === ".conclusion")
	);
}

function statusReads(command) {
	const ids = [];
	for (const argv of simpleCommands(command)) {
		if (argv[0] !== "gh" || argv[1] !== "api") continue;
		let run;
		let cached = false;
		let status = false;
		const args = argv.slice(2);
		for (let index = 0; index < args.length; index++) {
			const arg = args[index];
			if (
				arg === "--cache=5m" ||
				(arg === "--cache" && args[index + 1] === "5m")
			) {
				if (arg === "--cache") index++;
				cached = true;
			} else if (arg === "--jq" || arg === "-q") {
				status = statusProjection(args[++index]);
			} else if (RUN_ENDPOINT.test(arg) && !run) {
				run = RUN_ENDPOINT.exec(arg)[1];
			} else {
				run = null;
				break;
			}
		}
		if (run && cached && status) ids.push(run);
	}
	return [...new Set(ids)];
}

export function legacyWaitHint(payload, { dir, now }) {
	if (
		payload.tool_name !== "Bash" ||
		payload.tool_target_is_remote === true ||
		typeof payload.tool_input?.command !== "string"
	)
		return null;
	const runs = statusReads(payload.tool_input.command);
	const standalone = legacyPoll(payload);
	if (standalone && !runs.includes(String(standalone.run)))
		runs.push(String(standalone.run));
	if (!runs.length) return null;
	const active = readState(dir);
	if (runs.every((run) => active.hints?.[run] > now)) return null;
	const claimed = changeState(dir, (state) => {
		state.hints ??= {};
		for (const [run, until] of Object.entries(state.hints))
			if (until <= now) delete state.hints[run];
		const fresh = runs.filter((run) => !state.hints[run]);
		for (const run of fresh) state.hints[run] = now + KEEP_FOR;
		return fresh;
	});
	if (!claimed.length) return null;
	const selectors = claimed
		.map((run) => `run:${run}:<实际 attempt>`)
		.join("、");
	return `若后续仅等待 Actions，请在本次命令读到完整状态、核对 PR 和完整 head 后转入共享等待：node scripts/dev-agents/pr-wait.mjs <Issue> <PR> <完整 head> <ci|review> ${selectors}。原命令照常执行。`;
}

export async function main(
	argv = process.argv.slice(2),
	{ out = console.log, ...options } = {},
) {
	const [issue, pr, head, workflow, selection, ...flags] = argv;
	const handled = flags.length === 2 && flags[0] === "--handled";
	if (
		!handled &&
		flags.length &&
		(flags.length !== 1 || flags[0] !== "--listen")
	)
		throw new Error("不支持的等待参数");
	const target = targetOf(issue, pr, head, workflow, selection);
	const result = handled
		? await acknowledge(target, flags[1], options)
		: await (flags.length ? watch : check)(target, options);
	out(JSON.stringify(result));
	return 0;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	// Start the CLI after module initialization so the claim reader can import
	// patrol.mjs (which also imports this module) without a top-level await cycle.
	main()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error) => {
			console.error(error.message);
			process.exitCode = 1;
		});
}
