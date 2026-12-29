#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { resolveIssueClaim } from "../../.github/scripts/pr-gates.mjs";
import { owner, positiveNumber, stateDir, withLock } from "./state.mjs";

const REPO = "https://github.com/AgoraIO-Extensions/agent-infra";
const REPO_PATH = "repos/AgoraIO-Extensions/agent-infra";
const PROJECT = "github:agoraio-extensions/agent-infra";
const LABELS = new Map([
	["implementing", "实施"],
	["reviewing", "跟进 PR"],
	["waiting", "等待"],
	["closed", "开发关闭"],
	["field-pending", "开发关闭 · 待现场验收"],
]);
const COMMAND_OPTIONS = {
	encoding: "utf8",
	timeout: 4_000,
	killSignal: "SIGKILL",
	stdio: ["ignore", "pipe", "pipe"],
};

function localOrca(env) {
	if (!env.ORCA_AGENT_SESSION_ID && !env.ORCA_TERMINAL_HANDLE) return null;
	if (
		(env.ORCA_ENVIRONMENT && env.ORCA_ENVIRONMENT !== "local") ||
		env.ORCA_PAIRING_CODE ||
		env.ORCA_REMOTE_PAIRING ||
		env.SSH_CONNECTION ||
		env.SSH_CLIENT
	)
		return null;
	if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
	if (env.ORCA_DEV_REPO_ROOT) return "orca-dev";
	return process.platform === "linux" ? "orca-ide" : "orca";
}

function issueUrls(entry, items) {
	const urls = new Set([`${REPO}/issues/${entry}`]);
	for (const { issue, pr } of items) {
		urls.add(`${REPO}/issues/${issue}`);
		if (pr !== undefined) urls.add(`${REPO}/pull/${pr}`);
	}
	return [...urls];
}

function workspaceSelector(row, root) {
	const identity = row?.identity;
	if (
		row?.projectId !== PROJECT ||
		row.hostId !== "local" ||
		row.isArchived !== false ||
		identity?.executionHostId !== "local" ||
		typeof identity.key !== "string" ||
		!identity.key.startsWith("wt2:local:") ||
		row.address?.environment !== "local" ||
		row.address.worktree !== `identity:${identity.key}` ||
		realpathSync(row.path) !== root
	)
		return null;
	return row.address.worktree;
}

function closedPhase(entry, session) {
	// Patrol removes closed Issues from the owners cache. Re-read this entry's
	// GitHub claim, even if the last checkpoint still has a cached owner.
	// An edited comment can invalidate a handoff without changing the count.
	const endpoint = `${REPO_PATH}/issues/${entry}`;
	const issue = JSON.parse(
		execFileSync(
			"gh",
			["api", "--hostname", "github.com", endpoint],
			COMMAND_OPTIONS,
		),
	);
	if (
		issue?.number !== Number(entry) ||
		issue?.state !== "closed" ||
		issue.pull_request ||
		typeof issue.body !== "string" ||
		issue.user?.id <= 0 ||
		!Number.isSafeInteger(issue.user?.id) ||
		!Number.isSafeInteger(issue.comments) ||
		!Array.isArray(issue.labels)
	)
		return null;
	const pages = JSON.parse(
		execFileSync(
			"gh",
			[
				"api",
				"--hostname",
				"github.com",
				"--paginate",
				"--slurp",
				`${endpoint}/comments`,
			],
			COMMAND_OPTIONS,
		),
	);
	if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray))
		return null;
	const comments = pages.flat();
	if (
		comments.length !== issue.comments ||
		resolveIssueClaim(issue, comments) !== session
	)
		return null;
	return issue.labels.some(({ name }) => name === "acceptance:pending")
		? "field-pending"
		: "closed";
}

function publish({ entry, phase, items = [] }, env = process.env) {
	const executable = localOrca(env);
	if (!executable) return { status: "skipped", reason: "outside-local-orca" };
	if (
		!positiveNumber(entry) ||
		!LABELS.has(phase) ||
		phase === "field-pending" ||
		!Array.isArray(items) ||
		!items.every(
			(item) =>
				positiveNumber(item?.issue) &&
				(item.pr === undefined || positiveNumber(item.pr)),
		)
	)
		return { status: "skipped", reason: "invalid-progress" };
	const session = env.CODEX_THREAD_ID;
	const issues = [entry, ...items.map(({ issue }) => issue)];
	if (
		!session ||
		!issues.every(
			(issue) =>
				(phase === "closed" && Number(issue) === Number(entry)) ||
				owner(issue)?.session === session,
		)
	)
		return { status: "skipped", reason: "not-owner" };
	const verifiedPhase =
		phase === "closed" ? closedPhase(entry, session) : phase;
	if (!verifiedPhase)
		return { status: "skipped", reason: "entry-not-closed-by-owner" };

	const root = realpathSync(
		execFileSync(
			"git",
			["rev-parse", "--show-toplevel"],
			COMMAND_OPTIONS,
		).trim(),
	);
	function orca(...args) {
		const envelope = JSON.parse(
			execFileSync(executable, [...args, "--environment", "local", "--json"], {
				...COMMAND_OPTIONS,
				cwd: root,
			}),
		);
		if (envelope?.ok !== true || !envelope.result)
			throw new Error("Orca refused command");
		return envelope.result;
	}

	const current = orca("worktree", "current").worktree;
	const selector = workspaceSelector(current, root);
	if (!selector) return { status: "skipped", reason: "unverified-workspace" };
	const target = ["--worktree", selector];
	const urls = issueUrls(entry, items);
	function references() {
		const reply = orca("reference", "list", ...target);
		if (
			reply.worktree?.identity?.key !== current.identity.key ||
			!Array.isArray(reply.references)
		)
			throw new Error("Unverified reference list");
		return new Set(
			reply.references.flatMap(({ url }) =>
				typeof url === "string" ? [url.toLowerCase()] : [],
			),
		);
	}
	const existing = references();
	const missing = urls.filter((url) => !existing.has(url.toLowerCase()));
	if (missing.length) {
		orca("reference", "add", ...missing, ...target);
		const updated = references();
		if (!urls.every((url) => updated.has(url.toLowerCase())))
			throw new Error("References did not synchronize");
	}

	function readCard() {
		const row = orca("worktree", "show", ...target).worktree;
		if (
			workspaceSelector(row, root) !== selector ||
			typeof row.comment !== "string"
		)
			throw new Error("Unverified workspace card");
		return row.comment;
	}
	const dir = stateDir();
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const workspaceHash = createHash("sha256").update(selector).digest("hex");
	const ownComments = [...LABELS.values()].map(
		(label) => `交付 #${entry} · ${label}`,
	);
	const desired = `交付 #${entry} · ${LABELS.get(verifiedPhase)}`;
	const result = withLock(dir, `orca-card-${workspaceHash}`, () => {
		const comment = readCard();
		if (comment === desired) return "unchanged";
		if (comment && !ownComments.includes(comment)) return "occupied";
		orca("worktree", "set", ...target, "--comment", desired);
		return "updated";
	});
	if (result === "occupied")
		return { status: "references-only", reason: "card-in-use" };
	if (result === "updated" && readCard() !== desired)
		throw new Error("Card did not synchronize");
	return { status: "synced" };
}

try {
	console.log(JSON.stringify(publish(JSON.parse(readFileSync(0, "utf8")))));
} catch {
	// Orca output can contain existing comments. Only return a fixed reason.
	console.log(
		JSON.stringify({
			status: "skipped",
			reason: "unavailable-or-unsynchronized",
		}),
	);
}
