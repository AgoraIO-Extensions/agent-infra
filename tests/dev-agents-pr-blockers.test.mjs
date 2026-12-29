import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	diagnose,
	readPullRequest,
} from "../scripts/dev-agents/pr-blockers.mjs";

const now = new Date("2026-12-02T05:00:00Z");
const rules = (overrides = {}) => ({
	branchProtectionRules: {
		nodes: [
			{
				pattern: "main",
				requiresApprovingReviews: false,
				requiredApprovingReviewCount: null,
				requiresConversationResolution: true,
				requiresStrictStatusChecks: false,
				requiredStatusCheckContexts: ["PR Gate"],
				...overrides,
			},
		],
	},
});
const check = (
	name,
	status,
	conclusion,
	createdAt = "2026-12-02T04:55:00Z",
) => ({
	__typename: "CheckRun",
	name,
	status,
	conclusion,
	detailsUrl: `https://example.test/${name}`,
	checkSuite: { workflowRun: { createdAt } },
});
const thread = (login, isResolved = false) => ({
	isResolved,
	comments: { nodes: [{ author: { login } }] },
});
function pullRequest(
	overrides = {},
	contexts = [check("PR Gate", "COMPLETED", "SUCCESS")],
	threads = [],
) {
	return {
		number: 42,
		state: "OPEN",
		isDraft: false,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		headRefOid: "abc",
		baseRefName: "main",
		autoMergeRequest: null,
		commits: {
			nodes: [
				{
					commit: {
						oid: "abc",
						statusCheckRollup: { contexts: { nodes: contexts } },
					},
				},
			],
		},
		reviewThreads: { nodes: threads },
		...overrides,
	};
}
const kinds = (result) =>
	result.blockers.map((item) => `${item.kind}:${item.owner}`);

test("a green PR goes to the main session and legacy requests are flagged for cancellation", () => {
	const result = diagnose(
		{ repository: rules(), pullRequest: pullRequest() },
		now,
	);
	assert.deepEqual(kinds(result), ["main-merge:main"]);
	assert.match(result.summary, /--squash --match-head-commit/);
	assert.match(result.summary, /PR-Agent.*讨论.*必需检查/);
	assert.doesNotMatch(result.summary, /独立评审|PASS/);
	const enrolled = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({ autoMergeRequest: { enabledAt: "x" } }),
		},
		now,
	);
	assert.deepEqual(kinds(enrolled), ["legacy-auto-merge:main"]);
	assert.match(enrolled.summary, /--disable-auto/);
});

test("drafts, conflicts and stale bases go back to the implementer", () => {
	assert.deepEqual(
		kinds(
			diagnose(
				{ repository: rules(), pullRequest: pullRequest({ isDraft: true }) },
				now,
			),
		),
		["draft:implementer"],
	);
	const dirty = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
			}),
		},
		now,
	);
	assert.deepEqual(kinds(dirty), ["conflict:implementer"]);
	const behind = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}),
			behindBy: 31,
		},
		now,
	);
	assert.deepEqual(kinds(behind), ["behind:implementer"]);
});

test("failed and queued checks are named with who acts", () => {
	const failed = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [check("PR Gate", "COMPLETED", "FAILURE")]),
		},
		now,
	);
	assert.deepEqual(kinds(failed), ["check-failed:implementer"]);
	assert.match(failed.summary, /PR Gate/);
	const queued = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [
				check("PR Gate", "QUEUED", null, "2026-12-02T04:30:00Z"),
			]),
		},
		now,
	);
	assert.deepEqual(kinds(queued), ["runner-queue:github"]);
	assert.match(queued.blockers[0].detail, /最长 30 分钟/);
	assert.match(queued.blockers[0].next, /主会话.*当前 head.*巡检/);
	assert.doesNotMatch(queued.blockers[0].next, /容量不足|全局卡点/);
	const running = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [check("PR Gate", "IN_PROGRESS", null)]),
		},
		now,
	);
	assert.deepEqual(kinds(running), ["checks-running:github"]);
	assert.match(running.blockers[0].next, /主会话/);
	assert.doesNotMatch(running.blockers[0].next, /gh pr merge/);
});

test("optional checks cannot delay waking the main session after the required check passes", () => {
	for (const optional of [
		check("Preview", "IN_PROGRESS", null),
		check("Preview", "QUEUED", null, "2026-12-02T04:30:00Z"),
		check("Preview", "COMPLETED", "FAILURE"),
	]) {
		const result = diagnose(
			{
				repository: rules(),
				pullRequest: pullRequest({ mergeStateStatus: "UNSTABLE" }, [
					check("PR Gate", "COMPLETED", "SUCCESS"),
					optional,
				]),
			},
			now,
		);
		assert.deepEqual(kinds(result), ["main-merge:main"]);
	}
	const blocked = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({ mergeStateStatus: "BLOCKED" }),
		},
		now,
	);
	assert.doesNotMatch(blocked.summary, /--match-head-commit/);
});

test("PR-Agent threads go to the main session and other threads to the user", () => {
	const result = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, undefined, [
				thread("github-actions"),
				thread("github-actions", true),
				thread("LichKing-2234"),
			]),
		},
		now,
	);
	assert.deepEqual(kinds(result), ["pr-agent-threads:main", "threads:user"]);
	assert.match(result.blockers[0].detail, /1 条 PR-Agent/);
});

test("a required approval is reported as a rule conflict, not a wait", () => {
	const result = diagnose(
		{
			repository: rules({
				requiresApprovingReviews: true,
				requiredApprovingReviewCount: 1,
			}),
			pullRequest: pullRequest({}),
		},
		now,
	);
	assert.equal(result.requiresApproval, true);
	assert.deepEqual(kinds(result), ["approval-required:user"]);
	assert.match(result.summary, /矛盾/);
});

test("closed PRs need nothing and reads are cached across sessions", () => {
	assert.match(
		diagnose(
			{ repository: rules(), pullRequest: pullRequest({ state: "MERGED" }) },
			now,
		).summary,
		/MERGED/,
	);
	const dir = mkdtempSync(join(tmpdir(), "pr-blockers-"));
	try {
		let calls = 0;
		const api = (args) => {
			calls += 1;
			return args.includes("graphql")
				? { data: { repository: { ...rules(), pullRequest: pullRequest() } } }
				: { behind_by: 3 };
		};
		const first = readPullRequest("o/r", 42, { api, dir });
		const second = readPullRequest("o/r", 42, { api, dir });
		assert.equal(first.behindBy, 3);
		assert.deepEqual(second, first);
		assert.equal(calls, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reruns, grouped failures and missing required checks", () => {
	const rerun = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [
				check("PR Gate", "COMPLETED", "CANCELLED", "2026-12-02T03:00:00Z"),
				check("PR Gate", "COMPLETED", "SUCCESS", "2026-12-02T04:00:00Z"),
			]),
		},
		now,
	);
	assert.deepEqual(kinds(rerun), ["main-merge:main"]);
	const two = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [
				check("CI", "COMPLETED", "CANCELLED"),
				check("PR Gate", "COMPLETED", "FAILURE"),
			]),
		},
		now,
	);
	assert.equal(two.blockers.length, 1);
	assert.match(two.blockers[0].detail, /^1 个检查未通过：PR Gate（FAILURE）/);
	const cancelled = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [
				check(
					"Cancel auto-merge with unresolved discussions",
					"COMPLETED",
					"CANCELLED",
				),
				check("PR Gate", "COMPLETED", "CANCELLED"),
			]),
		},
		now,
	);
	assert.match(
		cancelled.blockers[0].detail,
		/^1 个检查未通过：PR Gate（CANCELLED）/,
	);
	assert.match(cancelled.blockers[0].next, /全部被取消时.*交回主会话/);
	assert.doesNotMatch(cancelled.blockers[0].next, /重跑一次/);
	const missing = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [check("CI", "COMPLETED", "SUCCESS")]),
		},
		now,
	);
	assert.deepEqual(kinds(missing), ["required-missing:main"]);
	assert.match(missing.blockers[0].detail, /必需检查 PR Gate.*当前 head/);
	assert.match(missing.blockers[0].next, /核对当前 head.*缺失原因/);
	assert.match(missing.blockers[0].next, /主会话/);
	const run = (name, status, conclusion, databaseId, createdAt) => ({
		...check(name, status, conclusion, createdAt),
		checkSuite: {
			workflowRun: {
				databaseId,
				createdAt,
				workflow: { id: "W_ci", name: "CI" },
			},
		},
	});
	const restarted = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({}, [
				run("CI", "COMPLETED", "CANCELLED", 1, "2026-12-02T04:50:00Z"),
				run("PR Gate", "COMPLETED", "FAILURE", 1, "2026-12-02T04:50:00Z"),
				run("Backend tests", "QUEUED", null, 2, "2026-12-02T04:58:00Z"),
			]),
		},
		now,
	);
	assert.deepEqual(kinds(restarted), ["checks-running:github"]);
});

test("mergeability still being computed is not read as no blockers", () => {
	const pending = diagnose(
		{
			repository: rules(),
			pullRequest: pullRequest({
				mergeable: "UNKNOWN",
				mergeStateStatus: "UNKNOWN",
			}),
		},
		now,
	);
	assert.deepEqual(kinds(pending), ["mergeability-unknown:github"]);
	assert.match(pending.blockers[0].detail, /GitHub 仍在计算/);
});
