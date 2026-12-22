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
} from "../../.github/scripts/pr-gates.mjs";

const repo = "repos/AgoraIO-Extensions/agent-infra/";
const interval = 30 * 60 * 1000;
export const remote = "10.90.0.129";
const env = process.env;
export const limits = {
	developers: { local: 10, [remote]: 5 },
	loadPerCore: 0.75,
	minAvailableRatio: 0.15,
	maxSwapRatio: 0.75,
};

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;

function validResources(host) {
	return (
		Number.isFinite(host?.load) &&
		host.load >= 0 &&
		positive(host.cores) &&
		positive(host.memoryBytes) &&
		nonnegative(host.availableBytes) &&
		host.availableBytes <= host.memoryBytes &&
		nonnegative(host.swapUsed) &&
		nonnegative(host.swapTotal) &&
		host.swapUsed <= host.swapTotal
	);
}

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
		if (
			!validResources(host) ||
			host.load >= host.cores * limits.loadPerCore ||
			host.availableBytes / host.memoryBytes < limits.minAvailableRatio ||
			// macOS can report zero allocated swap. Only an explicit 0/0 is idle.
			(host.swapTotal > 0 &&
				host.swapUsed / host.swapTotal >= limits.maxSwapRatio)
		)
			continue;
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
					check(Array.isArray(data));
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
			["kiro", "codex"].includes(row.agent),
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
				if (prior) verifyRecord(name, id, prior);
				verifyRecord(name, id, row, prior);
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
			["codex", "kiro"].includes(agents[0]),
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
		ready,
		updatedAt: Date.parse(row.updated_at),
	};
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
	for (const row of list("issues", () => get("issues/6015/sub_issues"))) {
		if (!trusted(row)) continue;
		if (
			row?.repository_url &&
			row.repository_url !== `https://api.github.com/${repo.slice(0, -1)}`
		)
			continue;
		record(issues, "issue", row?.number, () => issueFacts(row));
	}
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
export function readGitHubRound({ dir, now = Date.now(), run = execute } = {}) {
	return transaction(dir, (read, write) => {
		const last = read("github");
		const previous = read("snapshot");
		if (last) check(Number.isSafeInteger(last.round));
		if (last && last.round >= Math.floor(now / interval))
			return validate(last, previous, now);
		const facts = validate(collect(run, now, previous), previous, now);
		write("github", facts);
		return facts;
	});
}

// Normalize sysctl's two-decimal readings to hundredths of a byte so that
// the ratio stays exact at the cutoff even with mixed units.
function swapAmount(text) {
	const match = /^(\d+)(?:\.(\d{1,2}))?(B|[KMGT](?:i?B)?)$/.exec(text);
	check(match);
	const amount = Number(match[1] + (match[2] ?? "").padEnd(2, "0"));
	const step = 1024 ** "BKMGT".indexOf(match[3][0]);
	const value = amount * step;
	check(nonnegative(value));
	return { value, step };
}

function swapUsage(line) {
	const amounts =
		/^total\s*=\s*(\S+)\s+used\s*=\s*(\S+)\s+free\s*=\s*(\S+)(?:\s+\(encrypted\))?$/.exec(
			line,
		);
	check(amounts);
	const [total, used, free] = amounts.slice(1).map(swapAmount);
	// Allow a single display step for rounding of separately printed amounts.
	check(
		free.value <= total.value &&
			Math.abs(total.value - used.value - free.value) <=
				Math.max(total.step, used.step, free.step),
	);
	return { swapTotal: total.value, swapUsed: used.value };
}

// Estimate reclaimable memory from vm_stat's free, file-backed and purgeable
// pages. Inactive and speculative pages can overlap those counts. Reclaiming
// the full estimate may take time.
function availableMemory(header, lines) {
	const size =
		/^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)$/.exec(
			header,
		);
	const pageBytes = Number(size?.[1]);
	check(positive(pageBytes) && Number.isInteger(Math.log2(pageBytes)));
	function pages(label) {
		const rows = lines.filter((line) => line.startsWith(`${label}:`));
		check(rows.length === 1);
		const count = /^\s*(\d+)\.$/.exec(rows[0].slice(label.length + 1));
		check(count);
		return Number(count[1]);
	}
	return (
		(pages("Pages free") +
			pages("File-backed pages") +
			pages("Pages purgeable")) *
		pageBytes
	);
}

export function readResources(name, run = execute) {
	check(name === "local" || name === remote);
	const args = [
		"-n",
		"vm.loadavg",
		"hw.logicalcpu",
		"hw.memsize",
		"vm.swapusage",
	];
	const maxBuffer = 64 * 1024;
	const raw =
		name === "local"
			? `${run("sysctl", args, maxBuffer).trim()}\n${run("vm_stat", [], maxBuffer)}`
			: run(
					"ssh",
					[
						"-o",
						"BatchMode=yes",
						"-o",
						"ConnectTimeout=10",
						"-o",
						"StrictHostKeyChecking=yes",
						"-o",
						"UpdateHostKeys=no",
						remote,
						`sysctl ${args.join(" ")} && vm_stat`,
					],
					maxBuffer,
				);
	const [loads, cores, memory, swap, header, ...lines] = raw
		.trim()
		.split(/\r?\n/);
	check(/^\d+$/.test(cores) && /^\d+$/.test(memory));
	check(loads.startsWith("{") && loads.endsWith("}"));
	const values = loads.slice(1, -1).trim().split(/\s+/);
	check(
		values.length === 3 &&
			values.every(
				(v) => /^\d+(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v)),
			),
	);
	const resources = {
		load: Number(values[1]),
		cores: Number(cores),
		memoryBytes: Number(memory),
		availableBytes: availableMemory(header, lines),
		...swapUsage(swap),
	};
	check(validResources(resources));
	return resources;
}

function machines(run, held, previous) {
	const cli =
		env.ORCA_CLI_COMMAND ||
		(env.ORCA_DEV_REPO_ROOT
			? "orca-dev"
			: process.platform === "linux"
				? "orca-ide"
				: "orca");
	const hosts = {};
	const workspaces = {};
	for (const name of Object.keys(limits.developers)) {
		let developers = 0;
		const active = new Map();
		try {
			const { ok, result } = JSON.parse(
				run(cli, ["agent", "list", "--environment", name, "--json"]),
			);
			check(ok && Array.isArray(result.agents));
			for (const row of result.agents) {
				if (
					row.state === "done" ||
					row.repo !== "agent-infra" ||
					(row.hostId && row.hostId !== "local")
				)
					continue;
				const match = /^(dev|review)-([1-9]\d*)\b/.exec(row.workspace);
				const workspace = match ? `${match[1]}-${match[2]}` : row.workspace;
				if (
					!match &&
					!version(/^(?:accept|release)-(.+)$/.exec(workspace)?.[1])
				)
					continue;
				check(row.orcaSessionId && typeof workspace === "string");
				conflict(
					!active.has(row.orcaSessionId) ||
						active.get(row.orcaSessionId) === workspace,
				);
				active.set(row.orcaSessionId, workspace);
			}
			check(!result.truncated);
			workspaces[name] = [...active.values()];
			developers = workspaces[name].filter((w) => w.startsWith("dev-")).length;
		} catch {
			held.push({ item: name, reason: "agents-unreadable" });
			workspaces[name] = [
				...new Set([...active.values(), ...(previous?.[name] ?? [])]),
			];
			continue;
		}
		try {
			hosts[name] = { developers, ...readResources(name, run) };
		} catch {
			held.push({ item: name, reason: "resources-unreadable" });
		}
	}
	return {
		hosts,
		workspaces,
		owners: new Set(Object.values(workspaces).flat()),
	};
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

function planOpenPull(row, prior, owners, propose) {
	const type = pullEvent(row, prior);
	// A superseded block also cancels any queued or deferred rework.
	if (!type && !row.changes.length && prior?.changes?.length) return;
	const refs = { issue: row.issue, pr: row.number, head: row.head };
	const dev = `dev-${row.issue}`;
	const review = `review-${row.number}`;
	const task = row.changes.length
		? { role: "dev", workspace: dev, agent: "codex" }
		: {
				role: "review",
				workspace: review,
				agent: row.agent === "kiro" ? "codex" : "kiro",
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
	const { hosts, workspaces, owners } = machines(
		run,
		held,
		previous?.workspaces,
	);
	// Carry forward only known observations when an item is unreadable.
	const next = {
		round,
		readAt,
		workspaces,
		issues: { ...previous?.issues },
		pulls: priorPulls(facts, previous),
		deployments: { ...previous?.deployments },
		closedSince: held.some((h) => /^(issues?|closed|pr)(:|$)/.test(h.item))
			? (previous?.closedSince ?? readAt)
			: readAt,
	};
	function propose(row, prior, event, task) {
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
			(p.waitTag || p.queued) &&
			!facts.pulls[p.number] &&
			!held.some((h) => h.item === `pr:${p.number}`) &&
			facts.issues[p.issue],
	);
	for (const row of [...Object.values(facts.pulls), ...pending]) {
		const prior = previous?.pulls[row.number];
		if (
			row.changes?.length &&
			active.some((p) => p !== row && p.issue === row.issue && p.changes.length)
		) {
			held.push({
				item: `pr:${row.number}`,
				issue: row.issue,
				reason: "conflict",
			});
			continue;
		}
		const current = { ...row, queued: false, waitTag: false };
		next.pulls[row.number] = current;
		if (row.state === "merged")
			planRelease(current, prior, facts, previous, output, propose);
		if (row.state === "open" && !row.draft)
			planOpenPull(current, prior, owners, propose);
	}
	for (const row of Object.values(facts.issues)) {
		if (held.some((h) => h.item === "pulls" || h.issue === row.number))
			continue;
		const prior = previous?.issues[row.number];
		next.issues[row.number] = { ...row };
		if (!row.ready || active.some((p) => p.issue === row.number)) continue;
		const event = prior?.ready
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

export function coordinateCheck({ dir, now = Date.now(), run = execute } = {}) {
	const facts = readGitHubRound({ dir, now, run });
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
