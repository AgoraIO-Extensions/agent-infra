#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// #6017 precheck. Proposals only: no worker creation, notifications or GitHub writes.
// The first run establishes a baseline. A changed round or a newly available
// slot exits 0 with JSON. Quiet rounds exit 1; held items include a reason.
import { isDeepStrictEqual } from "node:util";
import {
	commentRejectionReason,
	extractAgentSessionId,
	extractPrimaryIssueNumbers,
	parseReviewBlock,
	resolveIssueClaimDiagnostics,
} from "../../.github/scripts/pr-gates.mjs";
import { execute, identityKey, remote } from "./agent-binding.mjs";
import {
	identity,
	machineLanes,
	readMachines,
	validMachineInput,
} from "./agent-machines.mjs";
import { projectOrigins } from "./agent-ownership.mjs";
import { UUID } from "./state.mjs";

export { validHostScope } from "./agent-machines.mjs";
export { identityKey, remote };

const repo = "repos/AgoraIO-Extensions/agent-infra/";
const interval = 30 * 60 * 1000;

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
		// A rollback cannot undo a CLI request. Flush a tiny intent while the
		// same SQLite writer lock is held, before crossing an external boundary.
		// A waiting reader sees either the committed result or an unresolved
		// intent. No PID, timeout or retry can convert the latter into a miss.
		const journal = join(folder, "started");
		const intent = () => {
			if (!existsSync(journal)) return null;
			try {
				const prior = JSON.parse(readFileSync(journal, "utf8"));
				cache(
					nonnegative(prior.round) &&
						["M", "G", "review"].includes(prior.stage) &&
						Array.isArray(prior.details),
				);
				return prior;
			} catch {
				throw new Error("github-cache");
			}
		};
		const mark = (round, stage, detail) => {
			const prior = intent();
			if (detail) {
				cache(
					prior?.round === round &&
						["G", "review"].includes(prior.stage) &&
						!prior.details?.includes(detail),
				);
				writeFileSync(
					journal,
					JSON.stringify({
						...prior,
						details: [...(prior.details ?? []), detail],
					}),
					{ mode: 0o600, flush: true },
				);
				return;
			}
			if (
				prior &&
				(!nonnegative(prior.round) ||
					prior.round > round ||
					(prior.round === round && !laterStage(prior.stage, stage)))
			)
				throw new Error(stage === "G" ? "github" : "github-cache");
			writeFileSync(
				journal,
				JSON.stringify({
					round,
					stage,
					details: prior?.round === round ? prior.details : [],
				}),
				{ mode: 0o600, flush: true },
			);
		};
		const result = fn(read, write, mark, intent);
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
				if (
					/HTTP 401|rate limit exceeded|secondary rate limit/i.test(
						String(e.stderr ?? "") + e.message,
					)
				)
					stopped = true;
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
				? milestoneRank(row.milestone.title) === 0
					? "M1"
					: "Post-M1"
				: null,
		parent: positive(row.parent) ? row.parent : null,
		ready,
		updatedAt: Date.parse(row.updated_at),
	};
}

function claimFacts(issue, comments) {
	// Compare the paginated count before interpreting a negative result.
	// A duplicate ID cannot stand in for a missing page.
	const valid =
		Array.isArray(comments) &&
		(issue.comments === undefined ||
			(nonnegative(issue.comments) && comments.length === issue.comments)) &&
		comments.every(
			(c) =>
				typeof c?.body === "string" &&
				!c.truncated &&
				(!c.body.includes("agent-claim:") ||
					(positive(Date.parse(c.created_at)) &&
						positive(Date.parse(c.updated_at)) &&
						(c.node_id || positive(c.id)))),
		) &&
		new Set(comments.map((c) => c.node_id ?? c.id).filter(Boolean)).size ===
			comments.filter((c) => c.node_id || c.id).length;
	const { current, claimedAt, claimPeriod, ignored } =
		resolveIssueClaimDiagnostics(issue, valid ? comments : []);
	const safe = !current || /^[a-zA-Z0-9_.:-]{1,128}$/.test(current);
	return {
		// Keep the snapshot's existing field name for Issue Gate's current.
		claim: safe ? (current ?? null) : null,
		claimPeriod: claimPeriod ?? null,
		claimedAt: Date.parse(claimedAt) || null,
		claimComplete: !!(
			valid &&
			safe &&
			!issue.truncated &&
			(typeof issue.body === "string" || issue.body === null) &&
			typeof issue.user?.type === "string" &&
			positive(issue.user.id) &&
			(!current || (claimPeriod && positive(Date.parse(claimedAt))))
		),
		claimIgnored: ignored,
	};
}

const delegatedNumbers = [6015, 6029, 6039];
function delegation(issue) {
	if (typeof issue?.body !== "string" || issue.truncated) return null;
	const sections = issue.body
		.replace(/```[\s\S]*?```/g, "")
		.split(/^#{1,6}[ \t]+/m)
		.slice(1)
		.filter((section) =>
			/^已定\s*\/\s*不做\s*$/u.test(section.split(/\r?\n/)[0]),
		);
	if (sections.length !== 1) return null;
	// Keep the terminator to distinguish a complete sentence from a
	// truncated clause. References in neighboring sentences grant nothing.
	const sentences = sections[0]
		.split(/(?<=[。！？；：])|[\r\n]/u)
		.map((p) => p.trim().replace(/^[-*]\s+/, ""));
	const relevant = sentences.filter(
		(p) => p.includes("交给交付协调调度") && /#(?:6015|6029|6039)\b/.test(p),
	);
	if (relevant.length !== 1) return null;
	const id =
		/^主会话\s+`(kiro-[a-fA-F0-9-]+)`\s+名下的认领（#6015 地图、#6029、#6039）交给交付协调调度(?:，不算活跃\s+lane)?[。；]$/u.exec(
			relevant[0],
		)?.[1];
	return id && UUID.test(id.slice(5)) ? id : null;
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
			...descendants
				.filter((n) => issues[n]?.state === "open")
				.map((n) => issues[n]?.priority),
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
		delegatedClaim: null,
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
		const claim = claimFacts(
			row,
			held.length === heldBeforeComments ? comments : null,
		);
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
		if (number === 6017) facts.delegatedClaim = delegation(row);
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
			(p) => p.waitTag || p.queued || p.handoff,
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

const cli =
	env.ORCA_CLI_COMMAND ||
	(env.ORCA_DEV_REPO_ROOT
		? "orca-dev"
		: process.platform === "linux"
			? "orca-ide"
			: "orca");

// One record advances M -> G. A pre-dispatch proof is published only by an
// authorized source for the NEXT slot, never by a supervisor reading M.
const schema = 2;
const slot = (time) => Math.floor(time / interval);
const clean = (value) => JSON.parse(JSON.stringify(value));
const fingerprint = (value) => identityKey(JSON.stringify(value));
const laterStage = (previous, next) =>
	(previous === "M" && next === "G") || (previous === "G" && next === "review");
const object = (value) =>
	value && typeof value === "object" && !Array.isArray(value);
function cache(ok) {
	if (!ok) throw new Error("github-cache");
}
function validTime(row, now) {
	return (
		row.round === slot(now) &&
		positive(row.readAt) &&
		row.readAt <= now &&
		slot(row.readAt) === row.round
	);
}
function envelope({ round, readAt, held }) {
	return fingerprint({ round, readAt, held });
}
function validHeld(held) {
	return (
		Array.isArray(held) &&
		held.every(
			(h) =>
				typeof h?.item === "string" &&
				h.item &&
				typeof h.reason === "string" &&
				h.reason &&
				(h.issue === undefined || positive(h.issue)),
		)
	);
}

export function publishOrigins({
	dir,
	now = Date.now(),
	home = homedir(),
	source,
}) {
	const round = slot(now) + 1;
	return (
		transaction(dir, (read, write) => {
			const prior = read("origin");
			if (prior?.round >= round) return false;
			// Publishing for the next slot can precede this slot's first
			// precheck. Keep its already-committed proof through that race.
			if (prior?.round === round - 1 && !prior.pending)
				write("origin-current", prior);
			// Refuse a second private query even when the source timed out.
			write("origin", { round, version: 1, pending: true });
			return true;
		}) &&
		transaction(dir, (read, write) => {
			const prior = read("origin");
			if (prior?.round !== round || !prior.pending) return false;
			const record = projectOrigins(source, home, now, round);
			write("origin", { ...record, checksum: fingerprint(record) });
			return true;
		})
	);
}

function eligibleProjection(record, round) {
	return (
		record?.version === 1 &&
		record.source === "origin" &&
		record.round === round &&
		positive(record.generatedAt) &&
		slot(record.generatedAt) === round - 1 &&
		Array.isArray(record.proofs) &&
		(record.folders === null || Array.isArray(record.folders))
	);
}
function projection(read, round) {
	try {
		const latest = read("origin");
		const { checksum, ...record } =
			latest?.round === round + 1 ? read("origin-current") : latest;
		if (eligibleProjection(record, round) && checksum === fingerprint(record))
			return record;
	} catch {
		/* A private record failure has no bearing on public listing. */
	}
	return null;
}

function serializeLanes(lanes) {
	const {
		owners,
		coordinatorSessions,
		coordinatorWorkers,
		external,
		running,
		activeIssues,
		activeMaps,
		laneOwners,
		...rest
	} = lanes;
	const base = {
		...rest,
		owners: [...owners],
		coordinatorSessions: [...coordinatorSessions],
		coordinatorWorkers: [...coordinatorWorkers],
		external: [...external],
	};
	if (!laneOwners) return base;
	return {
		...base,
		running: [...running],
		activeIssues: [...activeIssues],
		activeMaps: [...activeMaps],
		laneOwners: Object.fromEntries(
			[...laneOwners].map(([n, ids]) => [n, [...ids]]),
		),
	};
}

// Verify before constructing any supervisor candidate. Return fresh sets and
// maps recomputed exclusively from the recorded facts. Never hydrate defaults.
function inspectRound(read, now) {
	const round = slot(now);
	const row = read("github");
	const legacy = read("machines");
	if (legacy && (!nonnegative(legacy.round) || legacy.round >= round))
		cache(false);
	if (!row) return null;
	if (row.slot === undefined) {
		cache(
			nonnegative(row.round) &&
				row.round < round &&
				positive(row.readAt) &&
				slot(row.readAt) === row.round,
		);
		return null;
	}
	cache(nonnegative(row.slot) && row.slot <= round);
	const m = row.machine;
	if (row.slot < round) {
		cache(m?.round === row.slot && slot(m.readAt) === row.slot);
		return null;
	}
	cache(
		row.version === schema &&
			["M", "G"].includes(row.stage) &&
			m?.version === schema &&
			m.stage === "M" &&
			validTime(m, now) &&
			(m.projection === null || eligibleProjection(m.projection, round)) &&
			row.machineKey === fingerprint(m) &&
			validMachineInput(m) &&
			validHeld(m.held),
	);
	const lanes = machineLanes(m);
	cache(isDeepStrictEqual(m.held, lanes.held));
	if (row.stage === "M") {
		cache(
			validTime(row, now) &&
				m.readAt === row.readAt &&
				isDeepStrictEqual(row.held, m.held) &&
				isDeepStrictEqual(row.lanes, serializeLanes(lanes)),
		);
		return { row, lanes };
	}
	// Damage confined to G's envelope must leave local evidence usable.
	if (
		!validTime(row, now) ||
		row.readAt < m.readAt ||
		!validHeld(row.held) ||
		row.envelope !== envelope(row)
	)
		return { row, lanes, githubError: true };
	cache(
		[
			row.issues,
			row.observed,
			row.pulls,
			row.deployments,
			row.units,
			row.history?.known,
			row.history?.refs,
			row.history?.parents,
		].every(object),
	);
	cache(row.historyKey === fingerprint(row.history));
	cache(isDeepStrictEqual(row.units, unitGraph(row.issues).units));
	const computed = laneFacts(row, lanes);
	cache(isDeepStrictEqual(row.lanes, serializeLanes(computed)));
	return { row, lanes: computed };
}

function inspect(read, now) {
	try {
		return inspectRound(read, now);
	} catch {
		throw new Error("github-cache");
	}
}

function checkPrevious(previous, round) {
	if (previous)
		cache(
			nonnegative(previous.round) &&
				previous.round <= round &&
				[previous.issues, previous.pulls, previous.deployments].every(object),
		);
}

function shared(
	{ dir, now = Date.now(), run = execute, home = homedir() },
	mode,
) {
	return transaction(dir, (read, write, mark, intent) => {
		const round = slot(now);
		let current = inspect(read, now);
		if (!current) {
			const previous = read("snapshot");
			checkPrevious(previous, round);
			cache(!previous || previous.round < round);
			const prior = intent();
			cache(!prior || (nonnegative(prior.round) && prior.round < round));
			if (mode === "cached") return null;
			cache(mode === "machines");
			mark(round, "M");
			const input = readMachines(
				run,
				cli,
				home,
				previous,
				projection(read, round),
			);
			const lanes = machineLanes(input);
			const machine = {
				version: schema,
				stage: "M",
				round,
				readAt: now,
				held: lanes.held,
				...input,
			};
			write("github", {
				version: schema,
				stage: "M",
				slot: round,
				round,
				readAt: now,
				machine,
				machineKey: fingerprint(machine),
				held: lanes.held,
				lanes: serializeLanes(lanes),
			});
			current = inspect(read, now);
		}
		if (mode === "machines")
			return current.githubError
				? { ...current.lanes, githubError: true }
				: current.lanes;
		if (current.githubError) throw new Error("github");
		if (mode === "cached") return current.lanes;
		const previous = read("snapshot");
		checkPrevious(previous, round);
		if (current.row.stage === "M") {
			cache(!previous || previous.round < round);
			mark(round, "G");
			const facts = validate(clean(collect(run, now, previous)), previous, now);
			facts.units = unitGraph(facts.issues).units;
			const { machine, machineKey } = current.row;
			const history = historyOf(previous);
			const row = {
				...facts,
				version: schema,
				stage: "G",
				slot: round,
				machine,
				machineKey,
				checkpoint: fingerprint(previous),
				history,
				historyKey: fingerprint(history),
				envelope: envelope(facts),
			};
			write("github", {
				...row,
				lanes: serializeLanes(laneFacts(row, current.lanes)),
			});
			current = inspect(read, now);
		}
		return verifiedFacts(current, previous, now);
	});
}

function verifiedFacts(current, previous, now) {
	if (current.githubError) throw new Error("github");
	const { row, lanes } = current;
	cache(
		row.stage === "G" &&
			(previous?.round === row.round ||
				row.checkpoint === fingerprint(previous)),
	);
	const factsKey = fingerprint(row);
	const facts = validate(row, previous, now);
	const githubHeld = [...facts.held];
	const held = [...githubHeld, ...lanes.held];
	for (const h of lanes.laneHeld)
		if (
			!held.some(
				(entry) =>
					entry.item === h.item &&
					entry.issue === h.issue &&
					entry.reason === h.reason,
			)
		)
			held.push(h);
	return { ...facts, githubHeld, held, lanes, factsKey };
}

export function readMachineRound(options = {}) {
	return shared(options, "machines");
}
export function readCachedLanes(options = {}) {
	return shared(options, "cached");
}
export function readGitHubRound(options = {}) {
	const now = options.now ?? Date.now();
	const input = { ...options, now };
	readMachineRound(input);
	return shared(input, "github");
}

// Supplemental GitHub reads use stable API keys. Only reduced facts are
// eligible here, never raw files, commit messages or supervisor evidence.
export function readDetail(dir, now, route, fetch) {
	const key = identityKey(route);
	const result = transaction(dir, (read, write, mark) => {
		const current = inspect(read, now);
		cache(current?.row.stage === "G" && !current.githubError);
		const { round, machineKey } = current.row;
		const saved = read("details");
		const details =
			saved?.round === round ? saved : { round, machineKey, values: {} };
		cache(details.machineKey === machineKey);
		if (Object.hasOwn(details.values, key)) return details.values[key];
		if (
			details.stopped ||
			current.row.held.some((h) => h.reason === "github-auth-or-quota")
		)
			return null;
		mark(round, "detail", key);
		try {
			details.values[key] = clean(fetch());
		} catch (error) {
			if (
				/HTTP 401|rate limit exceeded|secondary rate limit/i.test(
					String(error.stderr ?? "") + error.message,
				)
			)
				details.stopped = true;
			details.values[key] = null;
		}
		write("details", details);
		return details.values[key];
	});
	if (result === null) throw new Error("github-unreadable");
	return result;
}

// A previous association can locate a missing subject. It cannot prove
// current activity, completion, or a coordinator exemption.
function historyOf(previous) {
	const known = { ...previous?.lanes?.associations };
	const refs = { ...previous?.lanes?.refs };
	for (const pr of Object.values(previous?.pulls ?? {}))
		if (positive(pr.issue)) refs[pr.number] = pr.issue;
	const parents = {};
	for (const row of Object.values(previous?.issues ?? {})) {
		if (positive(row.parent)) parents[row.number] = row.parent;
		if (!row.claim || known[`issue:${row.number}`]) continue;
		const sessions = (previous?.lanes?.sessions ?? []).filter(
			(s) => identity(s) === row.claim,
		);
		if (sessions.length !== 1) continue;
		const [s] = sessions;
		known[`issue:${row.number}`] = {
			issue: row.number,
			subject: identityKey(row.claim),
			period: row.claimPeriod ?? null,
			key: s.key ?? `${s.host}/local/${s.orcaSessionId}`,
			createdAt: s.createdAt ?? null,
			workspaceKey: s.workspaceKey ?? identityKey(s.worktreeId),
		};
	}
	return { known, refs, parents };
}

function laneFacts(facts, lanes) {
	const { issues, units, observed, history } = facts;
	const graph = unitGraph(issues);
	const running = new Set();
	const activeIssues = new Set();
	const activeMaps = new Set();
	const laneOwners = new Map();
	const laneHeld = [];
	const associations = {};
	const refs = { ...history.refs };
	for (const pr of Object.values(facts.pulls))
		if (positive(pr?.issue)) refs[pr.number] = pr.issue;
	const byIdentity = new Map();
	const byKey = new Map();
	for (const session of lanes.sessions) {
		byKey.set(session.key, session);
		const id = identity(session);
		if (!id) continue;
		const hash = identityKey(id);
		const matches = byIdentity.get(hash) ?? [];
		matches.push(session);
		byIdentity.set(hash, matches);
		if (["working", "waiting", "blocked"].includes(session.state))
			running.add(id);
	}
	const hold = (number, reason, source = "lane", sessionId = null) => {
		const affected = units[number]?.members ?? [number];
		for (const issue of affected) {
			if (
				!issues[issue] ||
				laneHeld.some(
					(h) =>
						h.issue === issue && h.reason === reason && h.source === source,
				)
			)
				continue;
			laneHeld.push({
				item: `issue:${issue}`,
				issue,
				reason,
				source,
				...(sessionId ? { sessionId } : {}),
			});
		}
	};
	const block = (number, owner) => {
		if (!issues[number]) return;
		if (owner) {
			const owners = laneOwners.get(number) ?? new Set();
			owners.add(owner.key);
			laneOwners.set(number, owners);
			if (units[number]?.map) {
				activeMaps.add(number);
				return;
			}
		}
		activeIssues.add(number);
	};
	const resolve = (name, number, subject, period, claim) => {
		const prior = history.known[name];
		const last =
			prior?.subject === subject &&
			prior.issue === number &&
			prior.period === period
				? prior
				: null;
		if (last) associations[name] = last;
		const matches = byIdentity.get(subject) ?? [];
		const session = matches.length === 1 ? matches[0] : null;
		if (!session || (claim && identity(session) !== claim)) {
			const uncertain = last
				? byKey.get(last.key)
				: claim?.startsWith("kiro-")
					? lanes.sessions.find(
							(s) => `kiro-${s.orcaSessionId}` === claim && s.ambiguous,
						)
					: lanes.sessions.find((s) => s.bindingError || s.ambiguous);
			if (matches.length > 1 || uncertain) {
				const source = uncertain?.bindingError || "orca-binding";
				hold(number, "binding-unreadable", source, uncertain?.orcaSessionId);
			} else if (lanes.unreadableHosts.length) {
				const host =
					lanes.unreadableHosts.find((host) =>
						last?.key.startsWith(`${host}/`),
					) ?? lanes.unreadableHosts[0];
				hold(
					number,
					"agents-unreadable",
					host === remote ? "remote-list" : "orca-list",
				);
			} else hold(number, "session-missing");
			return;
		}
		const { key, workspaceKey, createdAt, state, orcaSessionId } = session;
		if (
			!createdAt ||
			state === "unknown" ||
			(last &&
				(last.key !== key ||
					(last.createdAt && last.createdAt !== createdAt) ||
					(last.workspaceKey && last.workspaceKey !== workspaceKey)))
		) {
			hold(number, "session-unreadable", "lane", orcaSessionId);
			return;
		}
		if (state === "done") {
			if (lanes.unreadableHosts.includes(session.host)) {
				hold(
					number,
					"agents-unreadable",
					session.host === remote ? "remote-list" : "orca-list",
				);
				return;
			}
			delete associations[name];
			return;
		}
		associations[name] = {
			issue: number,
			subject,
			period,
			key,
			workspaceKey,
			createdAt,
		};
		if (!claim) {
			block(number);
			return;
		}
		if (lanes.coordinatorSessions.has(key) || lanes.coordinatorWorkers.has(key))
			return;
		if (!lanes.external.has(key)) {
			hold(number, "ownership-unreadable", "ownership", orcaSessionId);
			return;
		}
		block(number, session);
	};

	for (const row of Object.values(issues)) {
		const { number, claim, claimPeriod } = row;
		if (!row.claimComplete) {
			hold(number, "claim-unreadable", "github-round");
			const last = history.known[`issue:${number}`];
			if (last) associations[`issue:${number}`] = last;
			continue;
		}
		if (!claim) continue;
		if (delegatedNumbers.includes(number) && claim === facts.delegatedClaim)
			continue;
		if (
			delegatedNumbers.includes(number) &&
			!facts.delegatedClaim &&
			claim.startsWith("kiro-") &&
			!claimPeriod?.startsWith("handoff:")
		) {
			const matches = byIdentity.get(identityKey(claim));
			const actor = matches?.length === 1 ? matches[0] : null;
			if (
				!actor ||
				(actor.state !== "done" &&
					!lanes.coordinatorSessions.has(actor.key) &&
					!lanes.coordinatorWorkers.has(actor.key))
			) {
				hold(number, "delegation-unreadable", "github-round");
				const last = history.known[`issue:${number}`];
				if (last) associations[`issue:${number}`] = last;
				continue;
			}
		}
		resolve(`issue:${number}`, number, identityKey(claim), claimPeriod, claim);
	}
	for (const [id, pr] of Object.entries(observed)) {
		if (!pr || pr.conflict || !positive(pr.issue)) {
			if (refs[id]) hold(refs[id], "pr-unreadable", "github-round");
			delete refs[id];
			continue;
		}
		refs[id] = pr.issue;
		if (pr.owner && issues[pr.issue])
			resolve(`pr:${id}`, pr.issue, pr.owner, null, null);
	}
	// A closed PR can fall below the query watermark while its owner is
	// still working. Preserve the association until an explicit end.
	for (const [name, prior] of Object.entries(history.known)) {
		if (
			name.startsWith("pr:") &&
			!observed[name.slice(3)] &&
			issues[prior.issue]
		)
			resolve(name, prior.issue, prior.subject, null, null);
	}
	function workspaceIssue(name) {
		const match = /^(dev|review)-(\d+)$/.exec(name);
		return match && (match[1] === "dev" ? Number(match[2]) : refs[match[2]]);
	}
	for (const session of lanes.sessions) {
		const issue = workspaceIssue(session.workspace);
		if (!issue || session.state === "done") continue;
		if (
			session.ambiguous ||
			session.bindingError ||
			session.state === "unknown"
		)
			hold(
				issue,
				"session-unreadable",
				session.bindingError || "lane",
				session.orcaSessionId,
			);
		else block(issue);
	}
	for (const host of lanes.unreadableHosts) {
		for (const name of lanes.workspaces[host]) {
			const issue = workspaceIssue(name);
			if (issue)
				hold(
					issue,
					"agents-unreadable",
					host === remote ? "remote-list" : "orca-list",
				);
		}
	}
	for (const entry of facts.held) {
		const number = Number(
			/^(?:sub_issues|issue|comments):(\d+)$/.exec(entry.item)?.[1],
		);
		if (
			!positive(number) ||
			(entry.item.startsWith("comments:") && issues[number])
		)
			continue;
		if (units[number]?.map || entry.item.startsWith("sub_issues:"))
			hold(number, entry.reason, "github-round");
		for (const row of Object.values(issues)) {
			const visited = new Set();
			let parent = row.parent ?? history.parents[row.number];
			while (parent && !visited.has(parent)) {
				if (parent === number) hold(row.number, entry.reason, "github-round");
				visited.add(parent);
				parent = issues[parent]?.parent ?? history.parents[parent];
			}
		}
	}
	// A missing issue object must not erase a known identity. The first
	// later complete claim revalidates its own period before using it.
	for (const [name, prior] of Object.entries(history.known))
		if (
			!issues[prior.issue] &&
			facts.held.some((h) => h.item === "issues" || h.issue === prior.issue)
		)
			associations[name] = prior;
	for (const number of graph.cycles) hold(number, "conflict", "github-round");
	return {
		...lanes,
		running,
		activeIssues,
		activeMaps,
		laneOwners,
		laneHeld,
		associations,
		refs,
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
	if (!fresh && !prior?.waitTag && !prior?.queued && !prior?.handoff) return;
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

function decide(facts, previous, bindings) {
	const { round, readAt } = facts;
	const held = [...facts.held];
	const output = { round, readAt, events: [], sessions: [], held };
	const { lanes } = facts;
	const { workspaces, owners } = lanes;
	const hosts = structuredClone(lanes.hosts);
	const graph = unitGraph(facts.issues);
	const blocked = (number) => {
		const root = graph.rootOf(number);
		return (
			lanes.activeMaps.has(root) ||
			lanes.activeIssues.has(number) ||
			held.some((h) => h.issue === number)
		);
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
	// Decide eligibility first. A rework request and new ready work share
	// both the same unit ordering and the same limited development slots.
	const proposals = [];
	function propose(row, prior, event, task) {
		if (previous) proposals.push({ row, prior, event, task });
	}
	function reserve({ row, prior, event, task }) {
		if (task.issue && blocked(task.issue)) {
			if (event) output.events.push(event);
			if (event || prior?.handoff || prior?.queued) row.handoff = true;
			return;
		}
		if (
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
	const pending = Object.values(next.pulls).filter(
		(p) =>
			p.state === "merged" &&
			(p.waitTag || p.queued || p.handoff) &&
			!facts.pulls[p.number] &&
			!held.some((h) => h.item === `pr:${p.number}`) &&
			facts.issues[p.issue],
	);
	for (const row of [...Object.values(facts.pulls), ...pending].sort((a, b) => {
		return compareIssueRows(a, b, facts.issues, facts.units, graph);
	})) {
		const prior = previous?.pulls[row.number];
		if (
			held.some((h) => h.issue === row.issue && h.item === `issue:${row.issue}`)
		)
			continue;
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
	proposals.sort((a, b) =>
		compareIssueRows(a.task, b.task, facts.issues, facts.units, graph),
	);
	for (const proposal of proposals) reserve(proposal);
	return { next, output };
}

export function coordinateCheck({
	dir,
	now = Date.now(),
	run = execute,
	home = homedir(),
} = {}) {
	try {
		const { round, readAt, machineKey, checkpoint, factsKey } = readGitHubRound(
			{ dir, now, run, home },
		);
		const quiet = { round, readAt, events: [], sessions: [], held: [] };
		function load(read) {
			const previous = read("snapshot");
			const current = inspect(read, now);
			cache(
				current?.row.machineKey === machineKey &&
					current.row.checkpoint === checkpoint &&
					current.row.readAt === readAt &&
					fingerprint(current.row) === factsKey,
			);
			if (previous?.round >= round) return null;
			return { previous, facts: verifiedFacts(current, previous, now) };
		}
		// A failed snapshot write must not issue a second review item lookup.
		const decisions = transaction(dir, (read, write, mark) => {
			const state = load(read);
			if (!state) return null;
			const { facts, previous } = state;
			const active = Object.values(facts.pulls).filter(
				(p) => p.state === "open" && !p.draft,
			);
			if (!active.length) return [];
			const saved = read("review");
			if (saved?.round === round) {
				cache(
					saved.checkpoint === checkpoint &&
						saved.machineKey === machineKey &&
						saved.key === fingerprint(saved.entries),
				);
				return saved.entries;
			}
			mark(round, "review");
			const entries = clean([
				...reviewBindings(
					active,
					run,
					facts.lanes.chats,
					facts.lanes.owners,
					previous,
				),
			]);
			write("review", {
				round,
				machineKey,
				checkpoint,
				entries,
				key: fingerprint(entries),
			});
			return entries;
		});
		if (!decisions) return quiet;
		return transaction(dir, (read, write) => {
			const state = load(read);
			if (!state) return quiet;
			const { next, output } = decide(
				state.facts,
				state.previous,
				new Map(decisions),
			);
			write("snapshot", next);
			return output;
		});
	} catch (error) {
		if (!["github-cache", "github"].includes(error?.message)) throw error;
		return {
			round: slot(now),
			readAt: now,
			events: [],
			sessions: [],
			held: [{ item: error.message, reason: "cache-unreadable" }],
		};
	}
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
