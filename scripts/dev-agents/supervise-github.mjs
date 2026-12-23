// Supplement the shared round only with data the coordinator doesn't read.
// No coordinator checkpoint, session proposals, or state changes on GitHub.

import {
	identityKey,
	observedPull,
	pullRuns,
	readDetail,
	readGitHubRound,
	verifyRun,
} from "./coordinate-check.mjs";
import { positiveNumber } from "./state.mjs";

function check(ok) {
	if (!ok) throw new Error();
}

const positive = (value) => Number.isSafeInteger(value) && value > 0;

const repo = "repos/AgoraIO-Extensions/agent-infra/";
function documentation(files) {
	let docLines = 0;
	let sections = 0;
	for (const { filename, status, additions, patch } of files) {
		if (typeof filename !== "string" || !Number.isSafeInteger(additions))
			throw new Error();
		if (!/^docs\/|\.(?:mdx?|rst|adoc)$/i.test(filename)) continue;
		docLines += additions;
		if (!/^docs\/adr\/|(?:^|\/)(?:ADR|HLD|SPEC)(?:[-_.]|$)/i.test(filename))
			continue;
		if (status === "added") sections++;
		else if (additions) {
			if (typeof patch !== "string") throw new Error();
			const added = patch.match(/^\+ {0,3}#{1,6}\s/gm)?.length ?? 0;
			const removed = patch.match(/^- {0,3}#{1,6}\s/gm)?.length ?? 0;
			sections += Math.max(0, added - removed);
		}
	}
	return { docLines, sections };
}

// Select only data needed for cross-scan GitHub caching.
function project(route, rows) {
	if (route.endsWith("/files")) return documentation(rows);
	if (route.endsWith("/commits"))
		return rows.map(({ sha, commit }) => {
			check(typeof commit.message === "string" && /^[0-9a-f]{40}$/.test(sha));
			const at = Date.parse(commit.committer.date);
			check(positive(at));
			return {
				sha,
				at,
				fix: /^fix(?:\([^\n)]*\))?!?(?:[:\s]|$)/i.test(commit.message),
			};
		});
	if (route.endsWith("/jobs?filter=all"))
		return rows.map(({ name, run_id, head_sha, run_attempt, conclusion }) => ({
			name: identityKey(name),
			run_id,
			head_sha,
			run_attempt,
			conclusion,
		}));
	check(route.startsWith("actions/workflows/ci.yml/runs?"));
	return rows.map(
		({
			id,
			head_sha,
			head_repository,
			run_attempt,
			status,
			conclusion,
			created_at,
			run_started_at,
			updated_at,
			pull_requests,
		}) => ({
			id,
			head_sha,
			head_repository: head_repository && {
				id: head_repository.id,
				fork: head_repository.fork,
				full_name: head_repository.full_name,
			},
			run_attempt,
			status,
			conclusion,
			created_at,
			run_started_at,
			updated_at,
			pull_requests: pull_requests.map(({ number, head }) => ({
				number,
				head: head && { sha: head.sha },
			})),
		}),
	);
}

export function github(run, dir, now, findings, home) {
	const facts = readGitHubRound({ dir, now, home, run });
	const get = (route, many = false) => {
		const flags = many ? ["--paginate", "--slurp"] : [];
		const query = many ? `${route.includes("?") ? "&" : "?"}per_page=100` : "";
		return JSON.parse(
			run("gh", [
				"api",
				"--hostname",
				"github.com",
				"--cache",
				"5m",
				...flags,
				repo + route + query,
			]),
		);
	};
	const all = (route, field) =>
		readDetail(dir, now, route, () => {
			const pages = get(route, true);
			check(Array.isArray(pages) && pages.length);
			const items = pages.flatMap((page) => {
				const rows = field ? page[field] : page;
				check(Array.isArray(rows));
				return rows;
			});
			if (field)
				check(
					pages.every(
						(page) =>
							page.total_count === undefined ||
							page.total_count === items.length,
					),
				);
			return project(route, items);
		});
	const held = new Set(facts.githubHeld.map((h) => h.item));
	// Missing claim evidence cannot invalidate unrelated PR files, jobs or closure.
	const incompleteLanes = new Set();
	for (const failure of facts.lanes.laneHeld) {
		if (failure.source === "github-round") incompleteLanes.add(failure.item);
		else if (!["orca-list", "remote-list"].includes(failure.source))
			findings.push({
				signal: "supervisor-unreadable",
				source: failure.source,
				...(failure.sessionId ? { sessionId: failure.sessionId } : {}),
				issues: [failure.issue],
			});
	}
	const affected = new Set(
		facts.held.map((h) => h.issue).filter(positiveNumber),
	);
	const pulls = new Map();
	const sharedHeads = new Set();
	for (const row of Object.values(facts.issues)) {
		if (
			typeof row.notPlanned !== "boolean" ||
			(row.state === "closed"
				? !positive(row.closedAt) || row.closedAt > row.updatedAt
				: row.closedAt !== null || row.notPlanned)
		)
			held.add(`issue:${row.number}`);
	}
	function inspect(number, row, shared) {
		check(
			row &&
				row.number === number &&
				positive(number) &&
				row.readAt === facts.readAt,
		);
		check(
			["open", "closed"].includes(row.state) &&
				/^[0-9a-f]{40}$/.test(row.head) &&
				positive(row.repository) &&
				positive(row.createdAt) &&
				positive(row.updatedAt) &&
				row.createdAt <= row.updatedAt &&
				(row.issue === null || positive(row.issue)) &&
				/^[0-9a-f]{64}$/.test(row.branch) &&
				(row.owner === null || /^[0-9a-f]{64}$/.test(row.owner)),
		);
		if (shared) {
			check(
				shared.head === row.head &&
					shared.issue === row.issue &&
					shared.updatedAt === row.updatedAt &&
					(shared.state === "open") === (row.state === "open"),
			);
		} else if (row.state === "open") check(!facts.issues[row.issue]);
		return { ...row, ci: shared?.ci };
	}
	for (const [id, row] of Object.entries(facts.observed)) {
		const number = Number(id);
		const shared = facts.pulls[id];
		if (facts.issues[row?.issue] && row.state === "open")
			sharedHeads.add(row.head);
		try {
			check(!held.has(`pr:${id}`) && !held.has(`issue:${row?.issue}`));
			pulls.set(number, inspect(number, row, shared));
		} catch {
			held.add(`pr:${id}`);
			if (positiveNumber(row?.issue)) affected.add(row.issue);
			if (shared) affected.add(shared.issue);
		}
	}
	for (const row of Object.values(facts.pulls)) {
		if (row.state === "open") sharedHeads.add(row.head);
		if (!pulls.has(row.number)) {
			held.add(`pr:${row.number}`);
			affected.add(row.issue);
		}
	}
	const diagnostics = new Set([...held, ...incompleteLanes]);
	if (diagnostics.size) {
		const numbers = (name) =>
			[...diagnostics]
				.filter((k) => k.startsWith(`${name}:`))
				.map((k) => positiveNumber(k.split(":")[1]))
				.filter(Boolean);
		findings.push({
			signal: "supervisor-unreadable",
			source: "github-round",
			issues: numbers("issue"),
			prs: numbers("pr"),
			deployments: numbers("deploy"),
		});
	}
	function incomplete(issues, requested) {
		return (
			held.has("issues") ||
			held.has("pulls") ||
			[...issues].some((n) => affected.has(n) || held.has(`issue:${n}`)) ||
			[...requested].some((n) => held.has(`pr:${n}`))
		);
	}
	function pull(number) {
		if (pulls.has(number)) return pulls.get(number);
		if (held.has("pulls") || held.has("closed") || held.has(`pr:${number}`))
			return null;
		// A requested PR older than the coordinator's closed watermark may
		// still be known to an existing review workspace.
		const route = `pulls/${number}`;
		const row = readDetail(dir, now, route, () =>
			observedPull(get(route), facts.readAt),
		);
		check(row.state === "closed");
		return inspect(number, row);
	}
	function issue(number) {
		if (held.has(`issue:${number}`) || held.has("issues")) return null;
		if (facts.issues[number]) return { ...facts.issues[number], child: true };
		const route = `issues/${number}`;
		return readDetail(dir, now, route, () => {
			const row = get(route);
			check(
				row.number === number &&
					!row.pull_request &&
					["open", "closed"].includes(row.state),
			);
			const updatedAt = Date.parse(row.updated_at);
			const closedAt = Date.parse(row.closed_at) || null;
			// Use only GitHub's same-repository parent relation.
			const parent = positiveNumber(
				/^https:\/\/api\.github\.com\/repos\/AgoraIO-Extensions\/agent-infra\/issues\/(\d+)$/.exec(
					row.parent_issue_url,
				)?.[1],
			);
			check(parent !== number && !held.has(`issue:${parent}`));
			check(
				positive(updatedAt) &&
					(row.state === "closed"
						? positive(closedAt) && closedAt <= updatedAt
						: !closedAt && row.state_reason !== "not_planned"),
			);
			return {
				number,
				child: Boolean(parent && facts.issues[parent]),
				state: row.state,
				updatedAt,
				closedAt,
				notPlanned: row.state_reason === "not_planned",
			};
		});
	}
	function runs(pr, head) {
		let runs = pr.ci && head === pr.head ? pr.ci : null;
		// A different PR's filtered run list cannot justify this one's wait.
		if (!runs) {
			check(!sharedHeads.has(head) && /^[0-9a-f]{40}$/.test(head));
			const rows = all(
				`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}`,
				"workflow_runs",
			);
			runs = pullRuns(rows, pr.number, head, pr.repository);
		}
		const seen = new Set();
		for (const row of runs) {
			verifyRun(row);
			check(row.head === head && !seen.has(row.id));
			seen.add(row.id);
			if (row.status !== "completed")
				check(
					positive(row.requestedAt) &&
						row.requestedAt <= row.updatedAt &&
						row.requestedAt <= now,
				);
		}
		return runs;
	}
	const active = (number, sessionId, at = now) => {
		const issue = facts.issues[number];
		if (!issue) return false;
		const root =
			Object.values(facts.units ?? {}).find((unit) =>
				unit.members?.includes(number),
			)?.root ?? number;
		const self = facts.lanes.sessions.filter(
			(s) => s.key === sessionId || s.orcaSessionId === sessionId,
		);
		if (self.length !== 1 || self[0].ambiguous) return false;
		const claims = new Set();
		for (const n of [root, number]) {
			if (facts.issues[n]?.claimedAt > at) continue;
			for (const owner of facts.lanes.laneOwners.get(n) ?? [])
				claims.add(owner);
		}
		return [...claims].some((key) => key !== self[0].key);
	};
	return {
		all,
		active,
		lanes: facts.lanes,
		issue,
		pull,
		runs,
		incomplete,
		open: [...pulls.values()].filter((p) => p.state === "open"),
	};
}
