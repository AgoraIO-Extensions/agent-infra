#!/usr/bin/env node
// #6017 precheck. Proposals only: no worker creation, notifications or GitHub writes.
// The first run establishes a baseline. A changed round or a newly available
// slot exits 0 with JSON. Quiet rounds exit 1; held items include a reason.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	commentRejectionReason,
	extractAgentSessionId,
	extractPrimaryIssueNumbers,
	parseReviewBlock,
	resolveIssueClaimDiagnostics,
} from "../../.github/scripts/pr-gates.mjs";
import { readRemoteBinding } from "./agent-binding.mjs";
import { binding } from "./supervise-session.mjs";

const repo = "repos/AgoraIO-Extensions/agent-infra/";
const interval = 30 * 60 * 1000;
export const remote = "10.90.0.129";
const env = process.env;
const reviewBot = "独立评审";
const reviewAgent = "dsh";
const pullAgents = ["codex", "kiro", reviewAgent];
export const limits = {
	developers: { local: 10, [remote]: 5 },
};

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;

// A session slot never grants permission to run concurrent heavy jobs.
// The coordinator serializes multi-process tests and builds on each host.
export function placement(task, hosts) {
	const order =
		task.role === "dev"
			? [remote, "local"]
			: task.role === "review" ||
					(task.role === "accept" && task.readOnly === true)
				? ["local", remote]
				: ["local"];
	for (const name of order) {
		const host = hosts[name];
		if (!host) continue;
		if (
			task.role !== "dev" ||
			(nonnegative(host.developers) &&
				host.developers < limits.developers[name])
		)
			return name;
	}
	return "queue";
}

function execute(bin, args, maxBuffer = 32 * 1024 * 1024) {
	return execFileSync(bin, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 20000,
		killSignal: "SIGKILL",
		maxBuffer,
	});
}

// Serialize both first readers and checkpoint updates. A process that dies
// inside a transaction cannot leave a partial round or a stale lock behind.
function transaction(dir, fn) {
	const folder = join(
		dir ??
			env.DEV_AGENTS_STATE_DIR ??
			join(homedir(), ".local/state/dev-agents/agent-infra"),
		"coordinate",
	);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(join(folder, "rounds.sqlite"), {
		timeout: 30000,
	});
	try {
		db.exec(
			"BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS records (name TEXT PRIMARY KEY, data TEXT NOT NULL)",
		);
		const read = (name) =>
			JSON.parse(
				db.prepare("SELECT data FROM records WHERE name=?").get(name)?.data ??
					"null",
			);
		const write = (name, data) =>
			db
				.prepare("INSERT OR REPLACE INTO records VALUES (?,?)")
				.run(name, JSON.stringify(data));
		const result = fn(read, write);
		db.exec("COMMIT");
		return result;
	} finally {
		db.close();
	}
}

const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
const version = (s) =>
	typeof s === "string" &&
	s.length <= 115 &&
	/^v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/.test(s);
function check(ok) {
	if (!ok) throw new Error("missing-or-invalid-fields");
}

export function validHostScope(scope) {
	if (!scope || typeof scope !== "object") return false;
	if (
		!Array.isArray(scope.hostIds) ||
		!scope.hostIds.length ||
		!scope.hostIds.every((id) => typeof id === "string" && id)
	)
		return false;
	if (
		!Array.isArray(scope.omittedHostIds) ||
		!scope.omittedHostIds.every((id) => typeof id === "string" && id)
	)
		return false;
	return (
		scope.omittedHostSelectors === undefined ||
		(Array.isArray(scope.omittedHostSelectors) &&
			scope.omittedHostSelectors.every(
				(selector) => selector && typeof selector === "object",
			))
	);
}

// Only comments and reviews have a parent author to compare with. Issues
// and PRs may be edited and cannot authorize themselves by matching their ID.
function trusted(row, parent) {
	if (row?.user?.type !== "User") return false;
	const input = parent ? row : { author_association: row.author_association };
	return !commentRejectionReason(parent, input);
}

function localHead(head, base) {
	return (
		head?.fork === false &&
		positive(head.id) &&
		head.id === base?.id &&
		`repos/${head.full_name}/` === repo
	);
}

// The REST reviews list omits edit history. Read the verdict and edit marker
// together, once per PR, including IDs beyond GraphQL's 32-bit Int range.
const reviewQuery = `query($number: Int!, $endCursor: String) {
  repository(owner: "AgoraIO-Extensions", name: "agent-infra") {
    pullRequest(number: $number) {
      reviews(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          fullDatabaseId state body submitted_at: submittedAt lastEditedAt
          author_association: authorAssociation
          user: author { type: __typename ... on User { id: databaseId } ... on Bot { id: databaseId } }
          commit { oid }
        }
      }
    }
  }
}`;

// Memoize failures too. Two PRs can legitimately have the same head.
function github(run) {
	const results = new Map();
	let stopped = false;
	return (path, singlePage = false) => {
		if (!results.has(path)) {
			try {
				const review = /^pulls\/(\d+)\/reviews$/.exec(path);
				const suffix = singlePage
					? ""
					: `${path.includes("?") ? "&" : "?"}per_page=100`;
				if (stopped) throw new Error();
				const result = JSON.parse(
					run("gh", [
						"api",
						"--hostname",
						"github.com",
						"--cache",
						"5m",
						...(singlePage ? [] : ["--paginate", "--slurp"]),
						...(review
							? [
									"graphql",
									"-f",
									`query=${reviewQuery}`,
									"-F",
									`number=${review[1]}`,
								]
							: [repo + path + suffix]),
					]),
				);
				const pages = singlePage ? [result] : result;
				check(Array.isArray(pages) && pages.length);
				const rows = pages.flatMap((page) => {
					if (review) {
						check(!page.errors?.length);
						return page.data.repository.pullRequest.reviews.nodes.map(
							({ fullDatabaseId, commit, ...row }) => ({
								...row,
								id: Number(fullDatabaseId),
								commit_id: commit?.oid,
							}),
						);
					}
					const data = path.startsWith("actions/") ? page.workflow_runs : page;
					if (!Array.isArray(data)) {
						check(singlePage && /^issues\/\d+$/.test(path));
						return [data];
					}
					return data;
				});
				if (path.startsWith("actions/"))
					check(pages.every((page) => page.total_count === rows.length));
				results.set(path, rows);
			} catch (e) {
				if (/HTTP 401|rate limit exceeded/i.test(e.stderr)) stopped = true;
				results.set(path, null);
			}
		}
		const rows = results.get(path);
		if (!rows)
			throw new Error(stopped ? "github-auth-or-quota" : "github-unreadable");
		return rows;
	};
}

function workflow(run) {
	const { id, head_sha: head, run_attempt: attempt, status, conclusion } = run;
	return {
		id,
		head,
		attempt,
		status,
		conclusion,
		requestedAt:
			Date.parse(attempt === 1 ? run.created_at : run.run_started_at) || null,
		updatedAt: Date.parse(run.updated_at),
	};
}

function conflict(ok) {
	if (!ok) throw new Error("conflict");
}

export function verifyRun(row, prior) {
	const { id, head, attempt, status, conclusion, updatedAt } = row;
	check(positive(id) && sha(head) && positive(attempt) && positive(updatedAt));
	const ongoing = /^(queued|requested|waiting|pending|in_progress)$/.test(
		status,
	);
	const result =
		/^(success|failure|cancelled|timed_out|skipped|neutral|action_required|stale|startup_failure)$/.test(
			conclusion,
		);
	check(ongoing ? conclusion === null : status === "completed" && result);
	if (!prior) return;
	conflict(
		prior.head === head &&
			prior.attempt <= attempt &&
			prior.updatedAt <= updatedAt,
	);
	if (prior.attempt === attempt && prior.status === "completed")
		conflict(conclusion === prior.conclusion);
}

function verifyPull(row, prior) {
	check(
		positive(row.issue) &&
			sha(row.head) &&
			typeof row.draft === "boolean" &&
			pullAgents.includes(row.agent),
	);
	if (prior)
		conflict(
			prior.issue === row.issue &&
				(prior.state !== "merged" || prior.merge === row.merge),
		);
	if (row.state === "merged")
		return check(positive(row.mergedAt) && sha(row.merge));
	if (row.state === "closed") return;
	check(
		row.state === "open" &&
			row.changes.every(
				(id) =>
					positive(id) ||
					(typeof id === "string" && /^(comment|review):[1-9]\d*$/.test(id)),
			) &&
			(row.clearedRequests === undefined ||
				row.clearedRequests.every(positive)) &&
			Array.isArray(row.ci),
	);
	const old = prior?.head === row.head ? (prior.ci ?? []) : [];
	const seen = new Set();
	for (const run of row.ci) {
		conflict(!seen.has(run.id) && run.head === row.head);
		seen.add(run.id);
		verifyRun(
			run,
			old.find((r) => r.id === run.id),
		);
	}
	conflict(old.every((r) => seen.has(r.id)));
}

function verifyRecord(name, id, row, prior) {
	check(
		positive(+id) &&
			(name === "deployments" ? row.id : row.number) === +id &&
			positive(row.updatedAt) &&
			positive(row.readAt),
	);
	if (prior) conflict(row.updatedAt >= prior.updatedAt);
	if (name === "issues") {
		check(
			["open", "closed"].includes(row.state) &&
				typeof row.ready === "boolean" &&
				(row.priority === null || /^priority:P[012]$/.test(row.priority)) &&
				(row.milestone === null || typeof row.milestone === "string") &&
				(row.parent === null || positive(row.parent)) &&
				(row.claim === null || typeof row.claim === "string") &&
				typeof row.claimComplete === "boolean" &&
				(!row.ready || row.state === "open"),
		);
	} else if (name === "pulls") {
		verifyPull(row, prior);
	} else {
		check(version(row.tag) && positive(row.sequence));
		conflict(row.inputTag === undefined || row.inputTag === row.tag);
		if (prior)
			conflict(row.tag === prior.tag && row.sequence === prior.sequence);
		verifyRun(row, prior);
	}
}

function migrateIssueSnapshot(row) {
	return {
		priority: null,
		milestone: null,
		parent: null,
		claim: null,
		claimComplete: false,
		...row,
	};
}

// A known PR that no longer passes the source checks is neither missing
// nor eligible for a queued handoff. Retain genuine read failures for retry.
function priorPulls(facts, previous) {
	const pulls = { ...previous?.pulls };
	if (Array.isArray(facts.ignoredPulls)) {
		for (const number of facts.ignoredPulls)
			if (positive(number) && !facts.pulls?.[number]) delete pulls[number];
	}
	return pulls;
}

// Check the same projection on first read and on reuse. An item's source
// updated_at may be old; its observation must be from this specific round.
function validate(facts, previous, now) {
	const { round, readAt, held } = facts;
	check(
		round === Math.floor(now / interval) &&
			Math.floor(readAt / interval) === round &&
			readAt <= now,
	);
	for (const [name, prefix] of [
		["issues", "issue"],
		["pulls", "pr"],
		["deployments", "deploy"],
	]) {
		const rows = facts[name];
		if (
			!rows ||
			typeof rows !== "object" ||
			Array.isArray(rows) ||
			(previous && !previous[name])
		) {
			held.push({ item: name, reason: "missing-collection" });
			facts[name] = {};
			continue;
		}
		for (const [id, row] of Object.entries(rows)) {
			const prior = previous?.[name][id];
			try {
				if (row?.readAt !== readAt) throw new Error("stale");
				const migratedPrior =
					name === "issues" && prior ? migrateIssueSnapshot(prior) : prior;
				if (migratedPrior) verifyRecord(name, id, migratedPrior);
				verifyRecord(name, id, row, migratedPrior);
				if (name === "pulls") check(facts.issues[row.issue]);
			} catch (e) {
				delete rows[id];
				const issue =
					name === "pulls" ? (row?.issue ?? prior?.issue) : undefined;
				held.push({
					item: `${prefix}:${id}`,
					issue,
					tag:
						name === "deployments" && version(row?.tag) ? row.tag : undefined,
					reason: ["stale", "conflict"].includes(e.message)
						? e.message
						: "missing-or-invalid-fields",
				});
			}
		}
	}
	// Absence from the open list proves neither closure nor a free developer.
	for (const prior of Object.values(priorPulls(facts, previous))) {
		const item = `pr:${prior.number}`;
		if (
			prior.state !== "open" ||
			!facts.issues[prior.issue] ||
			facts.pulls[prior.number]
		)
			continue;
		if (
			!held.some(
				(h) =>
					h.item === "pulls" || (h.item === item && h.issue === prior.issue),
			)
		)
			held.push({
				item,
				issue: prior.issue,
				reason: "missing-or-conflicting-pr",
			});
	}
	return facts;
}

function rework(reviews, comments, pr) {
	const head = pr.head.sha;
	// A verdict can be posted as a regular PR comment or a submitted review.
	// Compare creation times, not pagination order or later prose edits.
	let latest;
	function consider(row, source, timestamp) {
		const block = parseReviewBlock(row.body);
		if (block?.head !== head) return;
		if (source === "review") conflict(row.commit_id === head);
		const at = Date.parse(timestamp);
		check(positive(row.id) && Number.isFinite(at));
		if (!latest || at > latest.at || (at === latest.at && row.id > latest.id))
			latest = { at, id: row.id, source, verdict: block.verdict };
	}
	const commentIds = new Set();
	for (const row of comments) {
		if (!trusted(row, pr)) continue;
		check(positive(row.id) && typeof row.body === "string");
		conflict(!commentIds.has(row.id));
		commentIds.add(row.id);
		consider(row, "comment", row.created_at);
	}
	const decisions = new Map();
	const requests = new Set();
	const seen = new Set();
	for (const row of reviews) {
		if (!trusted(row, pr)) continue;
		if (row.state === "PENDING") continue;
		if (row.state === "DISMISSED") {
			if (row.commit_id === head && positive(row.id)) requests.add(row.id);
			continue;
		}
		// Editing the body invalidates its block, not GitHub's native state.
		const readVerdict = row.lastEditedAt === null;
		if (!readVerdict && row.state === "COMMENTED") continue;
		conflict(!seen.has(row.id));
		seen.add(row.id);
		if (readVerdict) consider(row, "review", row.submitted_at);
		if (row.state === "COMMENTED") continue;
		check(
			["CHANGES_REQUESTED", "APPROVED"].includes(row.state) &&
				sha(row.commit_id),
		);
		if (row.commit_id !== head) continue;
		check(
			positive(row.id) &&
				positive(row.user?.id) &&
				Number.isFinite(Date.parse(row.submitted_at)),
		);
		if (row.state === "CHANGES_REQUESTED") requests.add(row.id);
		const prev = decisions.get(row.user.id);
		if (
			!prev ||
			Date.parse(row.submitted_at) > Date.parse(prev.submitted_at) ||
			(row.submitted_at === prev.submitted_at && row.id > prev.id)
		)
			decisions.set(row.user.id, row);
	}
	const changes = [...decisions.values()]
		.filter((row) => row.state === "CHANGES_REQUESTED")
		.map((row) => row.id)
		.sort((a, b) => a - b);
	// A previous request can resume review only if we still see it from a
	// trusted reviewer and it was dismissed or superseded by an approval.
	for (const id of changes) requests.delete(id);
	// Keep the block distinct from native numeric review IDs. PASS can
	// supersede a block but never cancels another reviewer's native request.
	if (latest?.verdict === "BLOCK")
		changes.push(`${latest.source}:${latest.id}`);
	return { changes, clearedRequests: [...requests] };
}

// Supplement the same trusted reads for supervision only. Branch and owner
// are equality keys. Never persist PR prose or offer off-map PRs to decide().
export function identityKey(value) {
	return typeof value === "string" && value
		? createHash("sha256").update(value).digest("hex")
		: null;
}

export function observedPull(pr, readAt) {
	if (!trusted(pr) || !localHead(pr.head?.repo, pr.base?.repo))
		throw new Error();
	const refs = extractPrimaryIssueNumbers(
		typeof pr.body === "string" ? pr.body : "",
	);
	return {
		number: pr.number,
		state: ["open", "closed"].includes(pr.state) ? pr.state : null,
		readAt,
		head: sha(pr.head.sha) ? pr.head.sha : null,
		repository: pr.head.repo.id,
		issue: refs.length === 1 ? refs[0] : null,
		branch: identityKey(pr.head.ref),
		owner: identityKey(extractAgentSessionId(pr.body)),
		createdAt: Date.parse(pr.created_at) || null,
		updatedAt: Date.parse(pr.updated_at) || null,
	};
}

function pullFacts(get, pr, issue) {
	const { number, state, draft } = pr;
	const head = pr.head?.sha;
	const agents = pr.labels
		.filter((l) => l.name.startsWith("agent:"))
		.map((l) => l.name.slice(6));
	check(
		positive(number) &&
			sha(head) &&
			typeof draft === "boolean" &&
			agents.length === 1 &&
			pullAgents.includes(agents[0]),
	);
	const base = {
		number,
		issue,
		head,
		agent: agents[0],
		draft,
		updatedAt: Date.parse(pr.updated_at),
	};
	if (state === "closed") {
		if (pr.merged_at === null) return { ...base, state };
		check(
			Number.isFinite(Date.parse(pr.merged_at)) && sha(pr.merge_commit_sha),
		);
		return {
			...base,
			state: "merged",
			merge: pr.merge_commit_sha,
			mergedAt: Date.parse(pr.merged_at),
		};
	}
	check(state === "open" && pr.merged_at === null);
	const reviews = rework(
		get(`pulls/${number}/reviews`),
		get(`issues/${number}/comments`),
		pr,
	);
	const runs = get(
		`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}`,
	);
	const ci = pullRuns(runs, number, head, pr.base.repo.id);
	return { ...base, state, ...reviews, ci };
}

export function pullRuns(runs, number, head, repository) {
	return runs
		.filter((run) => {
			// A fork may run CI on this exact SHA without a linked PR.
			if (!localHead(run.head_repository, { id: repository })) return false;
			check(
				Array.isArray(run.pull_requests) &&
					run.pull_requests.every((p) => positive(p.number)),
			);
			const link = run.pull_requests.find((p) => p.number === number);
			if (link?.head) conflict(link.head.sha === head);
			return !run.pull_requests.length || link;
		})
		.map((run) => {
			conflict(run.head_sha === head);
			return workflow(run);
		})
		.sort((a, b) => a.id - b.id);
}

function issueFacts(row) {
	check(
		row.repository_url &&
			Array.isArray(row.labels) &&
			row.labels.every((l) => typeof l.name === "string"),
	);
	const labels = row.labels.map((l) => l.name);
	const blocked = row.issue_dependencies_summary?.blocked_by;
	check(Number.isSafeInteger(blocked) && blocked >= 0);
	const priorities = labels.filter((label) => /^priority:P[012]$/.test(label));
	check(priorities.length <= 1);
	const paused = [
		"needs-info",
		"needs-triage",
		"ready-for-human",
		"wontfix",
		"session-owned",
	];
	const ready =
		row.state === "open" &&
		blocked === 0 &&
		labels.includes("ready-for-agent") &&
		!paused.some((l) => labels.includes(l));
	return {
		number: row.number,
		state: row.state,
		closedAt: Date.parse(row.closed_at) || null,
		notPlanned: row.state_reason === "not_planned",
		priority: priorities[0] ?? null,
		milestone:
			row.milestone && typeof row.milestone.title === "string"
				? row.milestone.title
				: null,
		parent: positive(row.parent) ? row.parent : null,
		ready,
		updatedAt: Date.parse(row.updated_at),
	};
}

function claimFacts(issue, comments) {
	const { current, ignored } = resolveIssueClaimDiagnostics(issue, comments);
	const user = issue?.user;
	return {
		claim: current ?? null,
		claimComplete:
			typeof issue?.body === "string" &&
			typeof user?.type === "string" &&
			Number.isSafeInteger(user.id) &&
			user.id > 0 &&
			Array.isArray(comments),
		claimIgnored: ignored,
	};
}

function parentNumber(row) {
	return positiveNumber(
		/^https:\/\/api\.github\.com\/repos\/AgoraIO-Extensions\/agent-infra\/issues\/(\d+)$/.exec(
			row?.parent_issue_url,
		)?.[1],
	);
}

function positiveNumber(value) {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function unitGraph(issues) {
	const children = new Map();
	const cycles = new Set();
	for (const row of Object.values(issues)) {
		if (!positive(row.parent) || !issues[row.parent]) continue;
		const list = children.get(row.parent) ?? [];
		list.push(row.number);
		children.set(row.parent, list);
	}
	const roots = new Map();
	const rootOf = (number) => {
		if (roots.has(number)) return roots.get(number);
		const seen = new Set();
		let current = number;
		while (issues[current]?.parent && issues[issues[current].parent]) {
			if (seen.has(current)) {
				cycles.add(current);
				for (const number of seen) cycles.add(number);
				break;
			}
			seen.add(current);
			current = issues[current].parent;
		}
		roots.set(number, current);
		return current;
	};
	const members = new Map();
	for (const number of Object.keys(issues).map(Number)) {
		const root = rootOf(number);
		const list = members.get(root) ?? [];
		list.push(number);
		members.set(root, list);
	}
	const units = {};
	for (const [root, list] of members) {
		const descendants = list.filter((number) => number !== root);
		const map = descendants.length > 0 || children.has(root);
		const source = issues[root];
		const priorities = [
			source?.priority,
			...descendants.map((n) => issues[n]?.priority),
		].filter(Boolean);
		const priority =
			source?.priority ??
			priorities.sort((a, b) => priorityRank(a) - priorityRank(b))[0] ??
			null;
		units[root] = {
			root,
			map,
			members: [...new Set(list)].sort((a, b) => a - b),
			priority,
			milestone:
				source?.milestone ??
				descendants.map((number) => issues[number]?.milestone).find(Boolean) ??
				null,
		};
	}
	return { units, rootOf, cycles };
}

const priorityRank = (value) =>
	value === "priority:P0"
		? 0
		: value === "priority:P1"
			? 1
			: value === "priority:P2"
				? 2
				: 3;
const milestoneRank = (value) => {
	if (!value) return 2;
	if (/^M1(?:\s|-|$)/i.test(value)) return 0;
	if (/^Post-M1(?:\s|-|$)/i.test(value)) return 1;
	return 1;
};

export function compareUnits(a, b) {
	const priority = priorityRank(a?.priority) - priorityRank(b?.priority);
	if (priority) return priority;
	const milestone = milestoneRank(a?.milestone) - milestoneRank(b?.milestone);
	if (milestone) return milestone;
	if (a?.milestone !== b?.milestone)
		return String(a?.milestone ?? "").localeCompare(String(b?.milestone ?? ""));
	return (a?.root ?? 0) - (b?.root ?? 0);
}

function compareIssueRows(a, b, issues, units, graph) {
	const issueA = issues[a.issue ?? a.number];
	const issueB = issues[b.issue ?? b.number];
	const rootA = graph.rootOf(a.issue ?? a.number);
	const rootB = graph.rootOf(b.issue ?? b.number);
	const unitOrder = compareUnits(units[rootA], units[rootB]);
	if (unitOrder) return unitOrder;
	const milestone =
		milestoneRank(issueA?.milestone) - milestoneRank(issueB?.milestone);
	if (milestone) return milestone;
	const priority =
		priorityRank(issueA?.priority) - priorityRank(issueB?.priority);
	if (priority) return priority;
	return (a.issue ?? a.number) - (b.issue ?? b.number);
}

function deploymentFacts(row) {
	// deploy-pilot.yml fixes run-name to this exact workflow and input.
	// Only identify the tag here. Success comes from the run's conclusion.
	const tag = /^workflow_dispatch \| deploy-pilot \| (\S+)$/.exec(
		row.display_title,
	)?.[1];
	check(
		row.event === "workflow_dispatch" &&
			row.head_branch === "main" &&
			version(tag),
	);
	return {
		...workflow(row),
		tag,
		sequence: row.run_number,
		inputTag: row.inputs?.tag,
	};
}

// Include PRs opened and merged between rounds, without fetching the entire
// history. Keep the watermark on partial reads so the next round can catch up.
function closedSince(get, since) {
	const rows = [];
	for (let page = 1; ; page++) {
		const batch = get(
			`pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
			true,
		);
		for (const pr of batch) {
			if (Date.parse(pr?.updated_at) < since) return rows;
			rows.push(pr);
		}
		if (batch.length < 100) return rows;
	}
}

function collect(run, now, previous) {
	const get = github(run);
	const facts = {
		round: Math.floor(now / interval),
		readAt: now,
		issues: {},
		pulls: {},
		observed: {},
		units: {},
		coordinatorIssues: [],
		coordinatorClaims: [],
		delegationInvalid: false,
		deployments: {},
		held: [],
	};
	const { issues, pulls, deployments, held } = facts;
	function list(name, read) {
		try {
			return read();
		} catch (e) {
			held.push({ item: name, reason: e.message });
			return [];
		}
	}
	function record(group, source, id, parse, issue) {
		if (!positive(id)) {
			held.push({ item: source, issue, reason: "invalid-id" });
			return;
		}
		const item = `${source}:${id}`;
		if (held.some((h) => h.item === item)) return;
		try {
			const data = { readAt: now, ...parse() };
			conflict(
				!group[id] || JSON.stringify(group[id]) === JSON.stringify(data),
			);
			group[id] = data;
		} catch (e) {
			delete group[id];
			held.push({
				item,
				issue,
				reason: [
					"conflict",
					"invalid-review-block",
					"github-unreadable",
					"github-auth-or-quota",
				].includes(e.message)
					? e.message
					: "missing-or-invalid-fields",
			});
		}
	}
	const rawIssues = new Map();
	const children = new Map();
	const validRepository = (row) =>
		!row?.pull_request &&
		row?.repository_url === `https://api.github.com/${repo.slice(0, -1)}`;
	const sameRepository = (row) => validRepository(row) && row?.state === "open";
	const addRaw = (row, parent = null) => {
		if (!trusted(row) || !sameRepository(row) || !positive(row?.number)) return;
		const number = Number(row.number);
		const value = parent
			? {
					...row,
					parent_issue_url:
						row.parent_issue_url ??
						`https://api.github.com/${repo.slice(0, -1)}/issues/${parent}`,
				}
			: row;
		if (!rawIssues.has(number)) rawIssues.set(number, value);
		else if (
			!parent &&
			JSON.stringify(rawIssues.get(number)) !== JSON.stringify(value)
		)
			held.push({ item: `issue:${number}`, issue: number, reason: "conflict" });
		else if (parent) {
			const existing = rawIssues.get(number);
			if (
				existing.parent_issue_url &&
				existing.parent_issue_url !== value.parent_issue_url
			)
				held.push({
					item: `issue:${number}`,
					issue: number,
					reason: "conflict",
				});
			else if (!existing.parent_issue_url)
				rawIssues.set(number, {
					...existing,
					parent_issue_url: value.parent_issue_url,
				});
		}
		if (parent) {
			const list = children.get(parent) ?? [];
			if (!list.includes(number)) list.push(number);
			children.set(parent, list);
		}
	};
	let globalIssues;
	try {
		globalIssues = get("issues?state=open");
	} catch (error) {
		held.push({
			item: "issues",
			reason:
				error?.message === "github-auth-or-quota"
					? error.message
					: "github-unreadable",
		});
		globalIssues = [];
	}
	for (const row of globalIssues) addRaw(row);
	const pending = [...rawIssues.keys()];
	for (let index = 0; index < pending.length; index++) {
		const number = pending[index];
		const rows = list(`sub_issues:${number}`, () =>
			get(`issues/${number}/sub_issues`),
		);
		for (const row of rows) {
			const before = rawIssues.has(row?.number);
			addRaw(row, number);
			if (!before && positive(row?.number)) pending.push(Number(row.number));
		}
	}
	for (const [number, row] of rawIssues) {
		const heldBeforeComments = held.length;
		const comments = list(`comments:${number}`, () =>
			get(`issues/${number}/comments`),
		);
		if (held.length !== heldBeforeComments)
			held.push({
				item: `issue:${number}`,
				issue: number,
				reason: "github-unreadable",
			});
		const claim = claimFacts(row, comments);
		record(
			issues,
			"issue",
			number,
			() => ({
				...issueFacts({ ...row, parent: parentNumber(row) }),
				...claim,
			}),
			number,
		);
		if (number === 6017 && typeof row.body === "string") {
			for (const line of row.body.split(/\r?\n/)) {
				if (!/交给交付协调调度/.test(line)) continue;
				const match =
					/^主会话\s+`([^`]+)`\s+名下的认领（#6015 地图、#6029、#6039）交给交付协调调度。$/u.exec(
						line.trim(),
					);
				if (!match) {
					facts.delegationInvalid = true;
					facts.coordinatorIssues.push(6015, 6029, 6039);
					continue;
				}
				facts.coordinatorClaims.push(match[1]);
				facts.coordinatorIssues.push(6015, 6029, 6039);
			}
		}
	}
	const graph = unitGraph(issues);
	facts.units = graph.units;
	for (const number of graph.cycles)
		held.push({ item: `issue:${number}`, issue: number, reason: "conflict" });
	const open = list("pulls", () => get("pulls?state=open"));
	const closed = list("closed", () =>
		// Allow for gh's five-minute read cache and second-resolution timestamps.
		closedSince(get, (previous?.closedSince ?? now) - 5 * 60 * 1000),
	);
	const ignored = new Set();
	for (const pr of [...open, ...closed]) {
		if (!trusted(pr) || !localHead(pr.head?.repo, pr.base?.repo)) {
			if (positive(pr?.number) && previous?.pulls?.[pr.number])
				ignored.add(pr.number);
			continue;
		}
		// Use the same machine-readable primary reference as Issue Gate.
		// Do not infer progress or review outcomes from the rest of the body.
		const refs = extractPrimaryIssueNumbers(
			typeof pr?.body === "string" ? pr.body : "",
		);
		for (const ref of refs) {
			if (!positive(ref) || issues[ref]) continue;
			try {
				const [detail] = get(`issues/${ref}`, true);
				if (!trusted(detail) || !validRepository(detail))
					throw new Error("github-unreadable");
				const comments = get(`issues/${ref}/comments`);
				record(
					issues,
					"issue",
					ref,
					() => ({
						...issueFacts({ ...detail, parent: parentNumber(detail) }),
						...claimFacts(detail, comments),
					}),
					ref,
				);
			} catch (error) {
				held.push({
					item: `issue:${ref}`,
					issue: ref,
					reason: ["github-auth-or-quota", "github-unreadable"].includes(
						error?.message,
					)
						? error.message
						: "missing-or-invalid-fields",
				});
			}
		}
		if (positive(pr.number)) {
			const row = observedPull(pr, now);
			const prior = facts.observed[pr.number];
			facts.observed[pr.number] =
				(prior === undefined ||
					JSON.stringify(prior) === JSON.stringify(row)) &&
				pr.state === (open.includes(pr) ? "open" : "closed")
					? row
					: { number: pr.number, conflict: true };
		}
		const children = refs.filter((n) => issues[n]);
		if (!children.length) continue;
		if (refs.length !== 1) {
			for (const issue of new Set(children))
				held.push({ item: `pr:${pr.number}`, issue, reason: "conflict" });
			delete pulls[pr.number];
			continue;
		}
		const [issue] = children;
		record(
			pulls,
			"pr",
			pr.number,
			() => {
				conflict(pr.state === (open.includes(pr) ? "open" : "closed"));
				return pullFacts(get, pr, issue);
			},
			issue,
		);
	}
	if (ignored.size) facts.ignoredPulls = [...ignored].filter((n) => !pulls[n]);
	const runs = list("deployments", () =>
		get(
			"actions/workflows/deploy-pilot.yml/runs?event=workflow_dispatch&branch=main",
		),
	);
	for (const row of runs)
		record(deployments, "deploy", row?.id, () => deploymentFacts(row));
	const merged = [
		...Object.values(pulls),
		...Object.values(priorPulls(facts, previous)).filter(
			(p) => p.waitTag || p.queued,
		),
	].filter((p) => p.state === "merged");
	if (merged.length) {
		const tags = list("tags", () => get("tags"));
		facts.tags = {};
		for (const pr of merged)
			facts.tags[pr.merge] = tags
				.filter((t) => t?.commit?.sha === pr.merge && version(t.name))
				.map((t) => t.name);
	}
	return facts;
}

// Shared, read-only GitHub projection. Consumers use the same half-hour slot,
// without advancing the coordinator's independent event checkpoint.
export function readGitHubRound({
	dir,
	now = Date.now(),
	run = execute,
	lanes,
	home = homedir(),
} = {}) {
	return transaction(dir, (read, write) => {
		const last = read("github");
		const previous = read("snapshot");
		if (last) check(Number.isSafeInteger(last.round));
		if (last && last.round >= Math.floor(now / interval)) {
			const cached = validate(last, previous, now);
			if (!cached.lanes) {
				cached.lanes = laneFacts(
					cached,
					lanes ?? machines(run, cached.held, previous?.lanes, home),
				);
				cached.held.push(...cached.lanes.laneHeld);
				write("github", {
					...cached,
					lanes: serializeLanes(cached.lanes),
				});
			} else {
				if (!validLanes(cached.lanes)) throw new Error("github-cache");
				cached.lanes = hydrateLanes(cached.lanes);
			}
			return cached;
		}
		const facts = validate(collect(run, now, previous), previous, now);
		facts.lanes = laneFacts(
			facts,
			lanes ?? machines(run, facts.held, previous?.lanes, home),
		);
		facts.held.push(...facts.lanes.laneHeld);
		write("github", { ...facts, lanes: serializeLanes(facts.lanes) });
		return facts;
	});
}

export function readCachedLanes({ dir, now = Date.now() } = {}) {
	return transaction(dir, (read) => {
		const facts = read("github");
		if (!facts || facts.round < Math.floor(now / interval)) return null;
		const lanes = facts.lanes;
		check(validLanes(lanes));
		return hydrateLanes(lanes);
	});
}

export function readMachineRound({
	dir,
	now = Date.now(),
	run = execute,
	home = homedir(),
	reuse = true,
	bindRemote = true,
} = {}) {
	return transaction(dir, (read, write) => {
		const round = Math.floor(now / interval);
		const saved = read("machines");
		if (
			reuse &&
			saved &&
			saved.round === round &&
			Number.isSafeInteger(saved.readAt) &&
			saved.readAt <= now &&
			validLanes(saved.lanes)
		)
			return hydrateLanes(saved.lanes);
		const github = read("github");
		if (github && github.round === round && validLanes(github.lanes)) {
			write("machines", { round, readAt: github.readAt, lanes: github.lanes });
			return hydrateLanes(github.lanes);
		}
		const previous = read("snapshot");
		const lanes = machines(run, [], previous?.lanes, home, { bindRemote });
		write("machines", { round, readAt: now, lanes: serializeLanes(lanes) });
		return lanes;
	});
}

function validLanes(lanes) {
	return (
		lanes &&
		typeof lanes === "object" &&
		Array.isArray(lanes.sessions) &&
		Array.isArray(lanes.unreadableHosts) &&
		lanes.unreadableHosts.every(
			(host) => host === "local" || host === remote,
		) &&
		(lanes.identityUnreadable === undefined ||
			(Array.isArray(lanes.identityUnreadable) &&
				lanes.identityUnreadable.every(
					(host) => host === "local" || host === remote,
				))) &&
		(lanes.missingIdentities === undefined ||
			(Array.isArray(lanes.missingIdentities) &&
				lanes.missingIdentities.every(
					(identity) => typeof identity === "string",
				))) &&
		lanes.hosts &&
		lanes.workspaces &&
		lanes.sessions.every(
			(row) =>
				row &&
				typeof row.orcaSessionId === "string" &&
				typeof row.state === "string" &&
				typeof row.workspace === "string" &&
				(row.host === "local" || row.host === remote),
		) &&
		["local", remote].every((host) => {
			const value = lanes.hosts?.[host];
			if (!value && lanes.unreadableHosts.includes(host)) return true;
			return (
				value && Number.isSafeInteger(value.developers) && value.developers >= 0
			);
		}) &&
		["local", remote].every(
			(host) =>
				Array.isArray(lanes.workspaces?.[host]) &&
				lanes.workspaces[host].every(
					(workspace) => typeof workspace === "string",
				),
		) &&
		Array.isArray(lanes.owners) &&
		lanes.owners.every((owner) => typeof owner === "string") &&
		Array.isArray(lanes.running) &&
		lanes.running.every((identity) => typeof identity === "string") &&
		Array.isArray(lanes.coordinatorSessions ?? []) &&
		Array.isArray(lanes.coordinatorWorkers ?? []) &&
		Array.isArray(lanes.coordinatorWorkerIdentities ?? []) &&
		Array.isArray(lanes.activeIssues) &&
		lanes.activeIssues.every(positive) &&
		Array.isArray(lanes.activeMaps) &&
		lanes.activeMaps.every(positive) &&
		lanes.laneOwners &&
		typeof lanes.laneOwners === "object" &&
		Object.entries(lanes.laneOwners).every(
			([number, owners]) =>
				positive(Number(number)) &&
				Array.isArray(owners) &&
				owners.every((owner) => typeof owner === "string"),
		) &&
		Array.isArray(lanes.laneHeld) &&
		lanes.laneHeld.every(
			(row) => typeof row?.item === "string" && typeof row.reason === "string",
		)
	);
}

const cli =
	env.ORCA_CLI_COMMAND ||
	(env.ORCA_DEV_REPO_ROOT
		? "orca-dev"
		: process.platform === "linux"
			? "orca-ide"
			: "orca");

const coordinatorBot = "交付协调";

function coordinatorChatSource(run, candidates) {
	const chats = JSON.parse(
		run(cli, [
			"bot",
			"chats",
			"--bot",
			coordinatorBot,
			"--environment",
			"local",
			"--json",
		]),
	);
	check(
		chats.ok === true &&
			chats.result &&
			Array.isArray(chats.result.chats) &&
			!chats.result.truncated,
	);
	const ids = new Set();
	for (const row of chats.result.chats) {
		check(typeof row?.id === "string" && row.id);
		conflict(!ids.has(row.id));
		ids.add(row.id);
	}
	const worktrees = JSON.parse(
		run(cli, ["worktree", "ps", "--environment", "local", "--json"]),
	);
	check(
		worktrees.ok === true &&
			worktrees.result &&
			Array.isArray(worktrees.result.worktrees) &&
			!worktrees.result.truncated,
	);
	const botSessions = new Map();
	for (const row of worktrees.result.worktrees) {
		if (row?.botHome !== true || row.bot !== coordinatorBot) continue;
		check(!row.hostId || row.hostId === "local");
		check(typeof row.worktreeId === "string" && row.worktreeId);
		check(Array.isArray(row.agents));
		for (const agent of row.agents) {
			check(typeof agent?.orcaSessionId === "string" && agent.orcaSessionId);
			const worktreesForSession =
				botSessions.get(agent.orcaSessionId) ?? new Set();
			conflict(!worktreesForSession.has(row.worktreeId));
			worktreesForSession.add(row.worktreeId);
			botSessions.set(agent.orcaSessionId, worktreesForSession);
		}
	}
	const coordinatorSessions = new Set(
		[...ids].filter((id) =>
			candidates.some(
				(row) =>
					row.orcaSessionId === id && botSessions.get(id)?.has(row.worktreeId),
			),
		),
	);
	const workers = new Set();
	return { coordinatorSessions, workers };
}

function coordinatorOwnership(rows, source) {
	for (const row of rows) {
		const owner = row?.botOwner;
		const handle = row?.launch?.outcome?.handle;
		if (
			typeof owner?.installationId === "string" &&
			typeof owner?.botId === "string" &&
			owner?.how === "created" &&
			source.coordinatorSessions.has(owner.originChatSessionId) &&
			handle === `orca_session_id:${row.orcaSessionId}` &&
			typeof row.worktreeId === "string"
		)
			source.workers.add(row.orcaSessionId);
	}
	return source;
}

function coordinatorDispatchSource(run, sessions, coordinatorSessions) {
	const listed = JSON.parse(
		run(cli, [
			"bot",
			"work",
			"list",
			"--bot",
			coordinatorBot,
			"--all",
			"--environment",
			"local",
			"--json",
		]),
	);
	check(
		listed.ok === true &&
			listed.result &&
			Array.isArray(listed.result.items) &&
			!listed.result.truncated,
	);
	const workers = new Set();
	for (const item of listed.result.items) {
		if (typeof item?.server !== "string" || !item.server) continue;
		const dispatchId = item.dispatchId ?? item.id;
		if (typeof dispatchId !== "string" || !dispatchId) continue;
		const output = JSON.parse(
			run("ssh", [
				"-o",
				"BatchMode=yes",
				"-o",
				"StrictHostKeyChecking=yes",
				item.server,
				"orca",
				"orchestration",
				"worker-show",
				"--full",
				"--json",
				"--id",
				dispatchId,
			]),
		);
		const observation = output.result?.observation;
		const dispatch = output.result?.dispatch;
		const worker = output.result?.worker;
		const terminal = output.result?.terminalResource;
		if (
			output.ok === true &&
			observation?.exactWorker === true &&
			dispatch?.id === dispatchId &&
			worker?.dispatchId === dispatchId &&
			terminal?.originDispatchId === dispatchId &&
			dispatch.processIncarnation === terminal.endpointIncarnation &&
			/^structured:[0-9a-f-]+$/i.test(dispatch.processIncarnation) &&
			typeof worker.worktreeId === "string"
		) {
			const [, orcaSessionId] = /^structured:(.+)$/i.exec(
				dispatch.processIncarnation,
			);
			const session = sessions.find(
				(row) =>
					row.orcaSessionId === orcaSessionId &&
					row.worktreeId === worker.worktreeId,
			);
			if (session) workers.add(session.orcaSessionId);
		}
	}
	return workers;
}

function machines(
	run,
	held,
	previous,
	home = homedir(),
	{ bindRemote = true } = {},
) {
	const hosts = {};
	const workspaces = {};
	const sessions = [];
	const unreadableHosts = [];
	const coordinatorSessions = new Set();
	const coordinatorWorkers = new Set();
	const coordinatorWorkerIdentities = new Set();
	const identityUnreadable = new Set();
	const missingIdentities = new Set();
	const endedIdentities = new Set();
	let chats;
	for (const name of Object.keys(limits.developers)) {
		let developers = 0;
		const active = new Map();
		try {
			const { ok, result } = JSON.parse(
				run(cli, ["agent", "list", "--environment", name, "--json"]),
			);
			check(
				ok && validHostScope(result.hostScope) && Array.isArray(result.agents),
			);
			for (const row of result.agents)
				if (row?.state === "done" && row.orcaSessionId)
					endedIdentities.add(row.orcaSessionId);
			for (const row of result.agents) {
				if (!row || typeof row !== "object") {
					if (!unreadableHosts.includes(name)) unreadableHosts.push(name);
					continue;
				}
				if (
					(row.state === "done" &&
						!(
							row.kind === "chat" &&
							row.agent === "codex" &&
							row.worktreeId?.startsWith?.("folder:")
						)) ||
					(row.repo !== "agent-infra" &&
						!(
							(row.worktreeId?.startsWith?.("folder:") ||
								row.worktreeId?.startsWith?.("repo::")) &&
							row.hostId === "local"
						)) ||
					(row.hostId && row.hostId !== "local")
				)
					continue;
				const match = /^(dev|review)-([1-9]\d*)\b/.exec(row.workspace);
				if (match?.[1] === "review" && match[0] !== row.workspace) continue;
				const workspace = match ? `${match[1]}-${match[2]}` : row.workspace;
				if (!row.orcaSessionId || typeof workspace !== "string") {
					if (!unreadableHosts.includes(name)) unreadableHosts.push(name);
					continue;
				}
				let thread = null;
				let bindingError = false;
				if (row.agent === "codex" && (name !== remote || bindRemote)) {
					const coordinatorChat =
						row.kind === "chat" && row.worktreeId?.startsWith?.("folder:");
					try {
						const bound =
							name === remote
								? readRemoteBinding(run, row, remote)
								: binding(home, row);
						check(
							bound.provider === row.agent &&
								bound.workspace === row.worktreeId &&
								bound.host === "local" &&
								positive(bound.createdAt),
						);
						thread = bound.thread;
					} catch {
						bindingError = true;
						if (!coordinatorChat) identityUnreadable.add(name);
					}
				}
				sessions.push({
					host: name,
					...row,
					workspace,
					thread,
					bindingError,
					namedIssue:
						Number(/\bIssue\s*#(\d+)\b/i.exec(row.title ?? "")?.[1]) || null,
					namedPr:
						Number(/\bPR\s*#(\d+)\b/i.exec(row.title ?? "")?.[1]) || null,
				});
				if (
					!match &&
					!version(/^(?:accept|release)-(.+)$/.exec(workspace)?.[1])
				)
					continue;
				conflict(
					!active.has(row.orcaSessionId) ||
						active.get(row.orcaSessionId) === workspace,
				);
				active.set(row.orcaSessionId, workspace);
			}
			check(!result.truncated);
			const coordinatorCandidates = result.agents.filter(
				(row) =>
					row.kind === "chat" &&
					row.agent === "codex" &&
					row.worktreeId?.startsWith?.("folder:"),
			);
			if (name === "local" && coordinatorCandidates.length) {
				const source = coordinatorOwnership(
					result.agents,
					coordinatorChatSource(run, coordinatorCandidates),
				);
				for (const id of coordinatorDispatchSource(
					run,
					result.agents,
					source.coordinatorSessions,
				))
					source.workers.add(id);
				for (const id of source.coordinatorSessions)
					coordinatorSessions.add(id);
				for (const id of source.workers) coordinatorWorkers.add(id);
				for (const row of sessions) {
					if (!source.workers.has(row.orcaSessionId)) continue;
					if (row.thread) coordinatorWorkerIdentities.add(row.thread);
					if (row.agent === "kiro")
						coordinatorWorkerIdentities.add(`kiro-${row.orcaSessionId}`);
				}
			}
			// agent list includes open chats even when their last turn is done.
			// Avoid bot chats, which also returns message excerpts.
			if (name === "local")
				chats = result.agents
					.filter(
						(row) =>
							row.hostId === "local" &&
							row.workspace === reviewBot &&
							row.kind === "chat" &&
							row.agent === reviewAgent,
					)
					.map((row) => row.orcaSessionId);
			workspaces[name] = [...active.values()];
			developers = workspaces[name].filter((w) => w.startsWith("dev-")).length;
		} catch {
			held.push({ item: name, reason: "agents-unreadable" });
			unreadableHosts.push(name);
			workspaces[name] = [
				...new Set([
					...active.values(),
					...(previous?.workspaces?.[name] ?? previous?.[name] ?? []),
				]),
			];
			continue;
		}
		const currentIds = new Set(
			sessions
				.filter(({ host: current }) => current === name)
				.map((row) => row.orcaSessionId),
		);
		for (const row of previous?.sessions ?? []) {
			if (
				row.host !== name ||
				!row.orcaSessionId ||
				currentIds.has(row.orcaSessionId) ||
				endedIdentities.has(row.orcaSessionId) ||
				row.state === "done"
			)
				continue;
			if (row.thread) missingIdentities.add(row.thread);
			if (row.agent === "kiro")
				missingIdentities.add(`kiro-${row.orcaSessionId}`);
		}
		hosts[name] = { developers };
	}
	return {
		hosts,
		workspaces,
		sessions,
		unreadableHosts,
		chats,
		coordinatorSessions,
		coordinatorWorkers,
		coordinatorWorkerIdentities,
		identityUnreadable,
		missingIdentities,
		owners: new Set(Object.values(workspaces).flat()),
		activeIssues: new Set(),
		activeMaps: new Set(),
		laneOwners: new Map(),
		laneHeld: [],
		running: new Set(),
	};
}

function laneFacts(facts, lanes) {
	const running = new Set();
	const runningByIdentity = new Map();
	const runningHashes = new Set();
	const runningByHash = new Map();
	const liveSessions = new Set();
	const coordinatorSession = (row) => {
		return lanes.coordinatorSessions?.has?.(row.orcaSessionId) === true;
	};
	const activeWorkspaces = new Map();
	for (const row of lanes?.sessions ?? []) {
		if (row.state === "done") continue;
		const own = coordinatorSession(row);
		const match = /^(dev|review)-([1-9]\d*)\b/.exec(row.workspace ?? "");
		if (match)
			activeWorkspaces.set(`${match[1]}-${match[2]}`, row.orcaSessionId);
		if (own) continue;
		if (typeof row.orcaSessionId === "string") {
			liveSessions.add(row.orcaSessionId);
			if (row.thread) {
				running.add(row.thread);
				runningByIdentity.set(row.thread, row.orcaSessionId);
			}
			if (row.agent === "kiro") {
				const identity = `kiro-${row.orcaSessionId}`;
				running.add(identity);
				runningByIdentity.set(identity, row.orcaSessionId);
			}
			for (const identity of [
				row.thread,
				row.agent === "kiro" ? `kiro-${row.orcaSessionId}` : null,
			].filter(Boolean)) {
				runningHashes.add(identityKey(identity));
				runningByHash.set(identityKey(identity), row.orcaSessionId);
			}
		}
	}
	const delegated = new Set(facts.coordinatorIssues ?? []);
	const coordinatorOwned = new Set([
		...(lanes.coordinatorSessions ?? []),
		...(lanes.coordinatorWorkers ?? []),
		...(lanes.coordinatorWorkerIdentities ?? []),
	]);
	const delegatedClaims = new Set(
		(facts.coordinatorClaims ?? []).filter(Boolean),
	);
	const activeIssues = new Set();
	const activeMaps = new Set();
	const laneOwners = new Map();
	const laneHeld = [];
	const graph = unitGraph(facts.issues);
	const hold = (number, reason = "agents-unreadable") => {
		if (!positive(number)) return;
		const item = `issue:${number}`;
		if (!laneHeld.some((row) => row.item === item))
			laneHeld.push({ item, issue: number, reason });
	};
	const mark = (number, sessionId) => {
		const root = graph.rootOf(number);
		const map = facts.units[root]?.map && root === number;
		const target = map ? activeMaps : activeIssues;
		target.add(map ? root : number);
		const owners = laneOwners.get(map ? root : number) ?? new Set();
		if (sessionId) owners.add(sessionId);
		laneOwners.set(map ? root : number, owners);
	};
	const unknownStatus = (lanes?.unreadableHosts ?? []).length > 0;
	const unknownIdentity =
		lanes?.identityUnreadable instanceof Set
			? lanes.identityUnreadable.size > 0
			: (lanes?.identityUnreadable ?? []).length > 0;
	const missingIdentities = new Set(lanes?.missingIdentities ?? []);
	for (const row of Object.values(facts.issues)) {
		if (facts.delegationInvalid && delegated.has(row.number)) {
			hold(row.number, "delegation-unreadable");
			continue;
		}
		if (
			!row.claim ||
			coordinatorOwned.has(row.claim) ||
			(delegated.has(row.number) && delegatedClaims.has(row.claim))
		)
			continue;
		if (running.has(row.claim)) {
			mark(row.number, runningByIdentity.get(row.claim));
		} else if (missingIdentities.has(row.claim)) {
			hold(row.number, "session-missing");
		} else if (unknownStatus || unknownIdentity) {
			const root = graph.rootOf(row.number);
			const unit = facts.units[root];
			if (unit?.map && root === row.number)
				for (const member of unit.members) hold(member);
			else hold(row.number);
		}
	}
	for (const row of Object.values(facts.observed)) {
		const owner = row?.owner;
		if (!owner || !positive(row?.issue) || coordinatorOwned.has(owner))
			continue;
		if (runningHashes.has(owner)) {
			mark(row.issue, runningByHash.get(owner));
		} else if (missingIdentities.has(owner)) hold(row.issue, "session-missing");
		else if (unknownStatus || unknownIdentity) hold(row.issue);
	}
	for (const [workspace, sessionId] of activeWorkspaces) {
		const match = /^(dev|review)-(\d+)$/.exec(workspace);
		if (!match || !liveSessions.has(sessionId)) continue;
		const number = Number(match[2]);
		const issue = workspace.startsWith("review-")
			? (facts.pulls[number]?.issue ?? facts.observed[number]?.issue)
			: number;
		if (!positive(issue)) continue;
		mark(issue, sessionId);
	}
	if (unknownStatus) {
		for (const host of lanes.unreadableHosts ?? []) {
			for (const workspace of lanes.workspaces?.[host] ?? []) {
				const match = /^(dev|review)-(\d+)\b/.exec(workspace);
				if (!match) continue;
				const number = Number(match[2]);
				const issue = workspace.startsWith("review-")
					? (facts.pulls[number]?.issue ?? facts.observed[number]?.issue)
					: number;
				if (positive(issue)) hold(issue);
			}
		}
	}
	return {
		...lanes,
		chats:
			lanes.chats ??
			(lanes.sessions ?? [])
				.filter(
					(row) =>
						row.workspace === reviewBot &&
						row.kind === "chat" &&
						row.agent === reviewAgent,
				)
				.map((row) => row.orcaSessionId),
		activeIssues,
		activeMaps,
		laneOwners,
		laneHeld,
		running,
	};
}

function serializeLanes(lanes) {
	return {
		...lanes,
		sessions: (lanes.sessions ?? []).map((row) => {
			const {
				host,
				orcaSessionId,
				agent,
				state,
				hostId,
				repo,
				workspace,
				worktreeId,
				createdAt,
				updatedAt,
				kind,
				parentSessionId,
				parent_orca_session_id,
				originChatSessionId,
				botOwner,
				namedIssue,
				namedPr,
				thread,
				bindingError,
			} = row;
			return {
				host,
				orcaSessionId,
				agent,
				state,
				hostId,
				repo,
				workspace,
				worktreeId,
				createdAt,
				updatedAt,
				kind,
				parentSessionId,
				parent_orca_session_id,
				originChatSessionId,
				botOwner,
				namedIssue,
				namedPr,
				thread,
				bindingError,
			};
		}),
		activeIssues: [...(lanes.activeIssues ?? [])],
		activeMaps: [...(lanes.activeMaps ?? [])],
		laneOwners: Object.fromEntries(
			[...(lanes.laneOwners ?? new Map())].map(([number, owners]) => [
				number,
				[...owners],
			]),
		),
		owners: [...(lanes.owners ?? [])],
		running: [...(lanes.running ?? [])],
		coordinatorSessions: [...(lanes.coordinatorSessions ?? [])],
		coordinatorWorkers: [...(lanes.coordinatorWorkers ?? [])],
		coordinatorWorkerIdentities: [...(lanes.coordinatorWorkerIdentities ?? [])],
		identityUnreadable: [...(lanes.identityUnreadable ?? [])],
		missingIdentities: [...(lanes.missingIdentities ?? [])],
	};
}

function hydrateLanes(lanes) {
	if (!lanes) return lanes;
	return {
		...lanes,
		activeIssues: new Set(lanes.activeIssues ?? []),
		activeMaps: new Set(lanes.activeMaps ?? []),
		laneOwners: new Map(
			Object.entries(lanes.laneOwners ?? {}).map(([number, owners]) => [
				Number(number),
				new Set(owners),
			]),
		),
		owners: new Set(lanes.owners ?? []),
		running: new Set(lanes.running ?? []),
		coordinatorSessions: new Set(lanes.coordinatorSessions ?? []),
		coordinatorWorkers: new Set(lanes.coordinatorWorkers ?? []),
		coordinatorWorkerIdentities: new Set(
			lanes.coordinatorWorkerIdentities ?? [],
		),
		identityUnreadable: new Set(lanes.identityUnreadable ?? []),
		missingIdentities: new Set(lanes.missingIdentities ?? []),
	};
}

// Request only this PR's items. Closed records also prevent a second offer.
function reviewItems(run, url) {
	const { ok, result } = JSON.parse(
		run(cli, [
			"bot",
			"item",
			"list",
			"--bot",
			reviewBot,
			"--all",
			"--link",
			url,
			"--environment",
			"local",
			"--json",
		]),
	);
	check(
		ok === true &&
			result.botName === reviewBot &&
			typeof result.botId === "string" &&
			result.botId &&
			Array.isArray(result.items) &&
			!result.truncated &&
			!result.nextCursor,
	);
	return result;
}

function reviewChat(result, number, url, chats, prior) {
	const ref = `AgoraIO-Extensions/agent-infra#${number}`;
	const [item] = result.items;
	const { owner, assignee, chat, links, status, closedAt } = item;
	const prs = links.filter((l) => l.kind === "pr");
	const [link] = prs;
	conflict(
		result.items.length === 1 &&
			prs.length === 1 &&
			owner.name === reviewBot &&
			owner.botId === result.botId &&
			assignee.kind === "bot" &&
			assignee.botId === result.botId &&
			assignee.name === reviewBot &&
			link.ref === ref &&
			chat.kind === "chat" &&
			(!prior?.reviewChat || prior.reviewChat === chat.id),
	);
	// The PR link owns the ref. Orca can omit its cached GitHub snapshot.
	if (link.pr != null)
		conflict(
			link.pr.ref === ref && link.pr.url === url && link.pr.number === number,
		);
	if (status === "done" || status === "canceled" || positive(closedAt))
		throw new Error("closed");
	check(
		closedAt === null &&
			["planned", "in_progress", "waiting", "needs_you"].includes(status) &&
			typeof chat.id === "string" &&
			/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(chat.id),
	);
	if (!chats.includes(chat.id)) throw new Error("missing");
	conflict(chats.indexOf(chat.id) === chats.lastIndexOf(chat.id));
	return chat.id;
}

// Resolve every candidate before emitting anything so both sides of a
// shared-chat conflict are held, regardless of PR order.
function reviewBindings(active, run, chats, owners, previous) {
	const bindings = new Map();
	const byChat = new Map();
	for (const row of active) {
		if (row.draft) continue;
		const prior = previous?.pulls[row.number];
		const reserved = prior?.reviewChat || prior?.reviewReserved;
		const binding = {};
		bindings.set(row.number, binding);
		try {
			check(chats);
			const url = `https://github.com/AgoraIO-Extensions/agent-infra/pull/${row.number}`;
			const result = reviewItems(run, url);
			if (!result.items.length) {
				if (
					reserved &&
					(prior.reviewChat ||
						prior.queued ||
						prior.handoff ||
						pullEvent(row, prior))
				)
					throw new Error("missing");
				continue;
			}
			binding.observed = true;
			conflict(row.agent !== reviewAgent);
			const id = reviewChat(result, row.number, url, chats, prior);
			const other = byChat.get(id);
			if (other) other.reason = "review-chat-conflict";
			byChat.set(id, binding);
			conflict(!other && !owners.has(`review-${row.number}`));
			binding.id = id;
		} catch (error) {
			const reason = ["conflict", "closed", "missing"].includes(error?.message)
				? error.message
				: "unreadable";
			binding.reason = `review-chat-${reason}`;
		}
	}
	return bindings;
}

function pullEvent(row, prior) {
	if (
		row.changes.length &&
		(row.head !== prior?.head ||
			row.changes.some((id) => !prior.changes?.includes(id)))
	)
		return "changes-requested";
	if (prior?.state !== "open" || prior.draft) return "pr-opened";
	if (row.head !== prior.head) return "pr-head";
	if (row.changes.length) return null;
	if (prior.changes.some((id) => row.clearedRequests?.includes(id)))
		return "review-updated";
	if (
		row.ci.some(({ id, attempt, status, conclusion }, i) => {
			const old = prior.ci[i];
			return (
				old?.id !== id ||
				old.attempt !== attempt ||
				old.status !== status ||
				old.conclusion !== conclusion
			);
		})
	)
		return "ci-changed";
	return null;
}

function deploymentHeld(held, tag) {
	return held.some(
		(h) =>
			h.item === "deployments" ||
			(h.item.startsWith("deploy:") && h.tag === tag),
	);
}

// deploy-pilot is the field delivery for #6001. Never act on it unless the
// current native map includes that Issue. A failed run permits diagnosis only.
function planDeployments(facts, previous, next, propose) {
	if (!facts.issues[6001]) return;
	const latest = new Map();
	for (const row of Object.values(facts.deployments)) {
		if (deploymentHeld(facts.held, row.tag)) continue;
		next.deployments[row.id] = { ...row };
		if ((latest.get(row.tag)?.sequence ?? 0) < row.sequence)
			latest.set(row.tag, row);
	}
	for (const row of latest.values()) {
		if (row.status !== "completed") continue;
		const prior = previous?.deployments[row.id];
		const refs = {
			issue: 6001,
			tag: row.tag,
			run: row.id,
			attempt: row.attempt,
			conclusion: row.conclusion,
		};
		const event =
			prior?.attempt === row.attempt && prior.status === "completed"
				? null
				: { type: "deploy-pilot-completed", ...refs };
		const task =
			row.conclusion === "success"
				? { role: "accept", agent: "kiro", workspace: `accept-${row.tag}` }
				: {
						role: "release",
						agent: "codex",
						workspace: `release-${row.tag}`,
						action: "investigate",
					};
		propose(next.deployments[row.id], prior, event, { ...refs, ...task });
	}
}

// A merge is observable before there is necessarily a tag. Remember it
// without inventing a release name or proposing a second deployment.
function planRelease(row, prior, facts, previous, output, propose) {
	const fresh =
		prior?.state === "open" ||
		(!prior && row.mergedAt >= previous?.closedSince);
	if (!fresh && !prior?.waitTag && !prior?.queued) return;
	const refs = { issue: row.issue, pr: row.number, merge: row.merge };
	const tags = facts.tags?.[row.merge] ?? [];
	const [tag] = Array.isArray(tags) ? tags : [];
	const bound =
		tags.length === 1 && version(tag) && (!prior?.tag || prior.tag === tag);
	if (!bound || deploymentHeld(facts.held, tag)) {
		row.waitTag = true;
		row.tag = prior?.tag;
		if (fresh) output.events.push({ type: "pr-merged", ...refs });
		if (!bound)
			output.held.push({
				item: `pr:${row.number}`,
				reason: tags.length ? "release-tag-conflict" : "release-tag-missing",
			});
		return;
	}
	if (Object.values(facts.deployments).some((d) => d.tag === tag)) {
		if (fresh) output.events.push({ type: "pr-merged", ...refs, tag });
		return;
	}
	const event =
		fresh || prior?.waitTag
			? { type: fresh ? "pr-merged" : "release-tag", ...refs, tag }
			: null;
	row.tag = tag;
	propose(row, prior, event, {
		...refs,
		role: "release",
		workspace: `release-${tag}`,
		agent: "codex",
		tag,
	});
}

function planOpenPull(row, prior, owners, propose, events) {
	const type = pullEvent(row, prior);
	// A superseded block also cancels any queued or deferred rework.
	if (!type && !row.changes.length && prior?.changes?.length) return;
	const refs = { issue: row.issue, pr: row.number, head: row.head };
	if (row.reviewChat && !row.changes.length) {
		// Re-review stays in the original chat; sessions is only for new work.
		if (
			type === "pr-head" ||
			type === "review-updated" ||
			(type === "pr-opened" && prior?.reviewChat)
		)
			events.push({
				type,
				...refs,
				changes: row.changes,
				ci: row.ci,
				bot: reviewBot,
				chat: row.reviewChat,
			});
		return;
	}
	const dev = `dev-${row.issue}`;
	const review = `review-${row.number}`;
	const task = row.changes.length
		? { role: "dev", workspace: dev, agent: "codex" }
		: {
				role: "review",
				workspace: review,
				...(row.agent === reviewAgent
					? { agent: "codex" }
					: { agent: reviewAgent, bot: reviewBot, chat: "new" }),
			};
	if (owners.has(dev) || owners.has(review)) {
		// A developer may still be finishing when the PR opens. Defer only
		// a handoff to a different role, never replay that owner's CI result.
		if (
			!owners.has(task.workspace) &&
			(prior?.handoff || prior?.queued || (type && type !== "ci-changed"))
		)
			row.handoff = true;
		return;
	}
	const event = type
		? { type, ...refs, changes: row.changes, ci: row.ci }
		: null;
	propose(row, prior, event, { ...task, ...refs });
}

function decide(facts, previous, run) {
	const { round, readAt } = facts;
	const held = [...facts.held];
	const output = { round, readAt, events: [], sessions: [], held };
	const lanes =
		facts.lanes ?? laneFacts(facts, machines(run, held, previous?.lanes));
	const { hosts, workspaces, owners, chats } = lanes;
	for (const row of lanes.laneHeld ?? [])
		if (
			!held.some(
				(entry) => entry.item === row.item && entry.reason === row.reason,
			)
		)
			held.push(row);
	const graph = unitGraph(facts.issues);
	const blocked = (number) => {
		const root = graph.rootOf(number);
		return lanes.activeMaps?.has(root) || lanes.activeIssues?.has(number);
	};
	// Carry forward only known observations when an item is unreadable.
	const next = {
		round,
		readAt,
		workspaces,
		lanes: serializeLanes(lanes),
		issues: { ...previous?.issues },
		pulls: priorPulls(facts, previous),
		deployments: { ...previous?.deployments },
		closedSince: held.some((h) => /^(issues?|closed|pr)(:|$)/.test(h.item))
			? (previous?.closedSince ?? readAt)
			: readAt,
	};
	if (
		!held.some(
			(entry) =>
				entry.item === "issues" || entry.item.startsWith("sub_issues:"),
		)
	) {
		for (const number of Object.keys(next.issues))
			if (
				!facts.issues[number] &&
				!held.some((entry) => entry.issue === Number(number))
			)
				delete next.issues[number];
	}
	function propose(row, prior, event, task) {
		if (task.issue && blocked(task.issue)) {
			if (event) output.events.push(event);
			return;
		}
		if (
			!previous ||
			!(event || prior?.queued || prior?.handoff) ||
			output.sessions.some((s) => s.workspace === task.workspace) ||
			owners.has(task.workspace)
		)
			return;
		const target = placement(task, hosts);
		if (target === "queue") {
			row.queued = true;
			if (!event && prior?.queued) return;
		} else if (task.role === "dev") hosts[target].developers++;
		else if (task.chat === "new") row.reviewReserved = true;
		output.events.push(
			event ?? {
				type: prior.handoff ? "owner-finished" : "capacity-available",
				workspace: task.workspace,
			},
		);
		output.sessions.push({ ...task, placement: target });
	}

	planDeployments(facts, previous, next, propose);
	const active = Object.values(facts.pulls).filter((p) => p.state === "open");
	const bindings = reviewBindings(active, run, chats, owners, previous);
	const pending = Object.values(next.pulls).filter(
		(p) =>
			p.state === "merged" &&
			(p.waitTag || p.queued) &&
			!facts.pulls[p.number] &&
			!held.some((h) => h.item === `pr:${p.number}`) &&
			facts.issues[p.issue],
	);
	for (const row of [...Object.values(facts.pulls), ...pending].sort((a, b) => {
		return compareIssueRows(a, b, facts.issues, facts.units, graph);
	})) {
		const prior = previous?.pulls[row.number];
		const binding = bindings.get(row.number);
		// Record a chat first seen during BLOCK, but only GitHub decides rework.
		const rework = row.changes?.length;
		const reviewError = !rework && binding?.reason;
		if (
			reviewError ||
			(rework &&
				active.some(
					(p) => p !== row && p.issue === row.issue && p.changes.length,
				))
		) {
			// Keep the last good head, but never forget a conflicting or closed
			// record just because a later lookup returns an empty list.
			if (binding?.observed)
				next.pulls[row.number] = { ...(prior ?? row), reviewReserved: true };
			held.push({
				item: `pr:${row.number}`,
				issue: row.issue,
				reason: reviewError || "conflict",
			});
			continue;
		}
		const current = {
			...row,
			queued: false,
			waitTag: false,
			reviewChat: (!binding?.reason && binding?.id) || prior?.reviewChat,
			reviewReserved: prior?.reviewReserved || binding?.observed,
		};
		next.pulls[row.number] = current;
		if (row.state === "merged")
			planRelease(current, prior, facts, previous, output, propose);
		if (row.state === "open" && !row.draft)
			planOpenPull(current, prior, owners, propose, output.events);
	}
	for (const row of Object.values(facts.issues).sort((a, b) => {
		return compareIssueRows(a, b, facts.issues, facts.units, graph);
	})) {
		if (held.some((h) => h.item === "pulls" || h.issue === row.number))
			continue;
		const prior = previous?.issues[row.number];
		next.issues[row.number] = { ...row };
		if (!row.ready || active.some((p) => p.issue === row.number)) continue;
		if (blocked(row.number)) {
			next.issues[row.number].laneBlocked = true;
			continue;
		}
		const event =
			prior?.ready && prior.state === "open" && !prior?.laneBlocked
				? null
				: { type: "issue-ready", issue: row.number };
		propose(next.issues[row.number], prior, event, {
			role: "dev",
			agent: "codex",
			workspace: `dev-${row.number}`,
			issue: row.number,
		});
	}
	return { next, output };
}

export function coordinateCheck({
	dir,
	now = Date.now(),
	run = execute,
	home = homedir(),
} = {}) {
	let facts;
	try {
		facts = readGitHubRound({ dir, now, run, home });
	} catch (error) {
		if (error?.message === "github-cache")
			return {
				round: Math.floor(now / interval),
				readAt: now,
				events: [],
				sessions: [],
				held: [{ item: "github-cache", reason: "cache-unreadable" }],
			};
		throw error;
	}
	return transaction(dir, (read, write) => {
		const previous = read("snapshot");
		const { round, readAt } = facts;
		if (previous?.round >= round)
			return { round, readAt, events: [], sessions: [], held: [] };
		const { next, output } = decide(facts, previous, run);
		write("snapshot", next);
		return output;
	});
}

if (import.meta.main) {
	try {
		const result = coordinateCheck();
		if (result.events.length || result.held.length)
			console.log(JSON.stringify(result));
		if (!result.events.length) process.exitCode = 1;
	} catch {
		console.log(
			JSON.stringify({
				events: [],
				sessions: [],
				held: [{ item: "coordinate", reason: "state-unreadable" }],
			}),
		);
		process.exitCode = 1;
	}
}
