// Supplement the shared round only with data the coordinator doesn't read.
// No coordinator checkpoint, session proposals, or state changes on GitHub.

import {
	observedPull,
	pullRuns,
	readGitHubRound,
	verifyRun,
} from "./coordinate-check.mjs";
import { roundReads } from "./patrol.mjs";
import { positiveNumber } from "./state.mjs";

function check(ok) {
	if (!ok) throw new Error();
}

const positive = (value) => Number.isSafeInteger(value) && value > 0;

const repo = "repos/AgoraIO-Extensions/agent-infra/";
export function github(run, dir, now, findings, lanes, home) {
	const reads = roundReads();
	const facts = readGitHubRound({
		dir,
		now,
		lanes,
		home,
		run: (...args) => reads.request(() => run(...args)),
	});
	if (
		!Array.isArray(facts.held) ||
		!facts.observed ||
		Array.isArray(facts.observed) ||
		typeof facts.observed !== "object"
	)
		throw new Error();
	const stopped = facts.held.some((h) => h.reason === "github-auth-or-quota");
	const get = (route, many = false) =>
		reads.read(route, () => {
			if (stopped) throw new Error();
			const flags = many ? ["--paginate", "--slurp"] : [];
			const query = many
				? `${route.includes("?") ? "&" : "?"}per_page=100`
				: "";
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
		});
	const all = (route, field) => {
		const pages = get(route, true);
		if (!Array.isArray(pages) || !pages.length) throw new Error();
		const items = pages.flatMap((page) => {
			const rows = field ? page[field] : page;
			if (!Array.isArray(rows)) throw new Error();
			return rows;
		});
		if (field && pages[0].total_count > items.length) throw new Error();
		return items;
	};

	const held = new Set(facts.held.map((h) => h.item));
	for (const host of facts.lanes?.unreadableHosts ?? [])
		findings.push({
			signal: "supervisor-unreadable",
			source: host === "10.90.0.129" ? "remote-list" : "orca-list",
		});
	for (const host of facts.lanes?.identityUnreadable ?? [])
		findings.push({
			signal: "supervisor-unreadable",
			source: "orca-binding",
			host,
		});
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
	if ([...held].some((item) => item !== "local" && item !== "10.90.0.129")) {
		const numbers = (name) =>
			[...held]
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
		const row = observedPull(get(`pulls/${number}`), facts.readAt);
		check(row.state === "closed");
		return inspect(number, row);
	}
	function issue(number) {
		if (held.has(`issue:${number}`) || held.has("issues")) return null;
		if (facts.issues[number]) return { ...facts.issues[number], child: true };
		const row = get(`issues/${number}`);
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
	const active = (number, sessionId) => {
		const issue = facts.issues[number];
		if (!issue) return false;
		const root =
			Object.values(facts.units ?? {}).find((unit) =>
				unit.members?.includes(number),
			)?.root ?? number;
		const owners =
			facts.lanes?.laneOwners?.get?.(root) ??
			facts.lanes?.laneOwners?.get?.(number);
		if (owners?.size && [...owners].some((owner) => owner !== sessionId))
			return true;
		if (facts.lanes?.activeMaps?.has(root)) return !owners?.has(sessionId);
		if (facts.lanes?.activeIssues?.has(number)) return !owners?.has(sessionId);
		return false;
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
