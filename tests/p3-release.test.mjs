import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib, { gzipSync } from "node:zlib";
import {
	at,
	firstSubmissionFixture,
	interruptedFile,
	isolatedSubmission,
	measurementFile,
	measurementFixture,
	mockMeasurementCheckout,
	networkReceipt,
	postInstallOriginFixture,
	releaseReceipt,
	reservedMeasurement,
	reviewedP3Fixture,
	sealedTestInput,
	submissionTime,
} from "./support/p3-reviewed-scope.mjs";

const isolatedScope = await isolatedSubmission();
const { pack } = await import("../deploy/ack/preflight-results.ts");
const {
	configurationArchiveBytes,
	configurationVersionBytes,
	decodePreviewConfigurationPackage,
	firstNetworkKey,
	initialRegistryKey,
	initialRegistryOperation,
	initialRegistryPublication,
	previewConfigurationArchivePath,
	previewConfigurationBindingKey,
	previewConfigurationMarker,
	previewConfigurationPackageBinding,
	previewConfigurationPackageKey,
	previewConfigurationVersionPath,
	provisionPreviewConfigurationFile,
} = await import("../deploy/ack/preview-configuration-package.ts");
const { initialInputsSha256 } = await import(
	"../deploy/ack/preview-initial-evidence.ts"
);
const { ordinaryDiffDigest, ordinaryPackageSnapshot, previewOrdinaryDiffPath } =
	await import("../deploy/ack/preview-ordinary-diff.ts");
const { currentP3Scope, readReviewedP3Scope, reviewedP3Window } = isolatedScope;
const { suppliedInitialRegistry } = await import(
	"../deploy/ack/registry-bootstrap.ts"
);
const { previewBrowserBinding } = await import(
	"../deploy/release/standard-browser.mjs"
);
const { evaluate } = await import("../scripts/checks/guard.mjs");
const { handle } = await import("../scripts/checks/hook.mjs");
const {
	dispatchFingerprint,
	issuerFingerprint,
	localSources,
	p3Deployment,
	p3Selection,
	sourceCheckPassed,
} = await import("../deploy/ack/p3-caller.mjs");
const { p3Request, readP3InstalledApply, readP3Probe, runP3 } = await import(
	"../deploy/ack/p3-release.mjs"
);
const { historyFixture } = await import("./support/p3-executor-history.mjs");
const { approvedBytes, p3Release } = await import(
	"./support/p3-preview-release.mjs"
);

const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-preview.yml";
const permit = ".github/p3-release-6045.json";
const source = "510c6e9f731700ef4689ea7ead376f42ce6974b6";
const steps = ["check-input-source", "prepare-namespace", "deploy"];
const digest =
	"8048d618e5798748d080f29590a66e26e7199ca6a756f00622d5e5a775956110";
const creator = "11111111-1111-4111-8111-111111111111";
const issuerThread = "66666666-6666-4666-8666-666666666666";
const chat = "22222222-2222-4222-8222-222222222222";
const thread = "33333333-3333-4333-8333-333333333333";
const terminal = "structworker_44444444-4444-4444-8444-444444444444";
const turn = "55555555-5555-4555-8555-555555555555";
const workspace = `repo::${realpathSync(process.cwd())}`;
const dispatch = {
	creator_orca_session_id: creator,
	run_id: "run_123abc",
	task_id: "task_abc123",
	id: "ctx_abc123",
	assignee_orca_session_id: chat,
	assignee_handle: terminal,
	dispatched_at: "2026-12-22 23:58:00",
	host_scope: JSON.stringify({ kind: "local", hostId: "local" }),
	status: "dispatched",
	depth: 1,
	creator_dispatch_id: null,
	follow_up_of_dispatch_id: null,
	retry_of_dispatch_id: null,
	completed_at: null,
	capability_revoked_at: null,
	termination_reason: null,
	failure_count: 0,
};
const start = Date.parse("2026-12-22T23:59:00Z");
const merge = "a".repeat(40);
const reviewed = "b".repeat(40);
const blob = "c".repeat(40);
const folder = ".local/state/dev-agents/agent-infra/p3-6045";
const marker = "true # agent-infra p3 6045 binding";

const bytes = approvedBytes();

const entry = "node deploy/ack/p3-release.mjs";
function command(stem, declaration = stem === "deploy" ? bytes : null) {
	return (
		`${entry} submit ${stem}` +
		(declaration === null ? "" : ` '${declaration}'`)
	);
}

function rawCommand(step, declaration = step === "deploy" ? bytes : null) {
	const field =
		declaration === null
			? ""
			: ` -f 'inputs[browser_declaration]=${declaration}'`;
	return (
		"gh api repos/" +
		repo +
		"/actions/workflows/deploy-preview.yml/dispatches" +
		" --hostname github.com -X POST -H 'X-GitHub-Api-Version: 2026-03-10' -f ref=main -f 'inputs[slot]=p3'" +
		" -f 'inputs[command]=" +
		step +
		"' -f 'inputs[branch]=main' -f 'inputs[source_sha]=" +
		source +
		"'" +
		field +
		" --jq .workflow_run_id > ~/" +
		folder +
		"/" +
		step +
		".run"
	);
}
function payload(text) {
	return {
		hook_event_name: "PreToolUse",
		tool_name: "Bash",
		tool_input: { command: text },
		session_id: thread,
		turn_id: turn,
		tool_use_id: "synthetic-call",
		cwd: process.cwd(),
	};
}
// Existing sequencing fixtures represent completed protected requests.
// New CLI tests below exercise the writer and its actual native response.
function completedRequest(dir, stem, id) {
	const raw = readFileSync(join(dir, `${stem}.intent`), "utf8");
	const hash = (text) => createHash("sha256").update(text).digest("hex");
	const ticket = JSON.stringify({
		stem,
		intent: hash(raw),
		at: JSON.parse(raw).at,
	});
	writeFileSync(join(dir, `submit.${stem}`), ticket);
	writeFileSync(
		join(dir, `response.${stem}`),
		JSON.stringify({ submission: hash(ticket), workflow_run_id: id }),
	);
	writeFileSync(join(dir, `${stem}.run`), `${id}\n`);
}

function setup(t, permitMerge = merge) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "p3-guard-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const dir = join(home, folder);
	const records = join(home, "Library/Application Support/orca");
	mkdirSync(records, { recursive: true });
	const db = new DatabaseSync(join(records, "agent-session-domain.db"));
	t.after(() => db.close());
	db.exec(
		"CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT)",
	);
	db.prepare("INSERT INTO agent_session_records VALUES(?,?,?)").run(
		chat,
		thread,
		JSON.stringify({
			provider: "codex",
			location: {
				workspaceId: workspace,
				executionHostId: "local",
				workspaceKind: "git-worktree",
			},
			createdAt: start - 120000,
		}),
	);
	db.prepare("INSERT INTO agent_session_records VALUES(?,?,?)").run(
		creator,
		issuerThread,
		JSON.stringify({
			provider: "codex",
			location: {
				workspaceId: "folder:synthetic-issuer",
				executionHostId: "local",
			},
			createdAt: start - 300000,
		}),
	);
	const place = {
		kind: "chat",
		state: "working",
		agent: "codex",
		orcaSessionId: chat,
		hostId: "local",
		worktreeId: workspace,
		paneKey: `structured-agent-session-${chat}:pane`,
	};
	const facts = {
		now: start,
		actor: chat,
		callerLive: true,
		places: [place],
		issuer: {
			kind: "chat",
			state: "working",
			agent: "codex",
			hostId: "local",
			worktreeId: "folder:synthetic-issuer",
			orcaSessionId: creator,
			paneKey: `structured-agent-session-${creator}:pane`,
		},
		dispatch: { ...dispatch },
		// These are three independent CLI responses. In particular the compact
		// view has neither the list's host/outcome nor the full projection.
		workers: [
			{
				host: "local",
				terminalState: "active",
				terminal,
				workspace,
				liveness: "live",
				state: "ready",
				outcome: "in_progress",
				taskId: dispatch.task_id,
				dispatchId: dispatch.id,
			},
		],
		compact: {
			runId: dispatch.run_id,
			taskId: dispatch.task_id,
			dispatchId: dispatch.id,
			terminal,
			workspace,
			terminalState: "active",
			state: "ready",
			liveness: "live",
			activity: "working",
			stage: "input_accepted",
		},
		full: {
			projection: {
				runId: dispatch.run_id,
				taskId: dispatch.task_id,
				dispatchId: dispatch.id,
				host: { id: "local", kind: "local" },
				workspace: { id: workspace },
			},
			dispatch: {
				runId: dispatch.run_id,
				taskId: dispatch.task_id,
				id: dispatch.id,
				assigneeHandle: terminal,
				hostScope: { kind: "local", hostId: "local" },
			},
		},
		tasks: [{ id: dispatch.task_id, status: "dispatched" }],
		branch: { name: "main", protected: true, commit: { sha: permitMerge } },
		history: [{ sha: permitMerge }],
		ci: {
			id: 123,
			run_attempt: 1,
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			path: ".github/workflows/ci.yml",
			head_branch: "main",
			event: "push",
			head_sha: source,
			status: "completed",
			conclusion: "success",
		},
		pr: {
			number: permitMerge === firstHead ? 6060 : 77,
			state: "closed",
			merged_at: "2026-12-22T23:59:00Z",
			merge_commit_sha: permitMerge,
			base: { ref: "main", repo: { full_name: repo } },
			head: { sha: reviewed, repo: { full_name: repo } },
		},
		check: {
			id: 12345,
			completed_at: "2026-12-19T23:58:01Z",
			name: "PR Gate",
			head_sha: reviewed,
			app: { id: 15368 },
			status: "completed",
			conclusion: "success",
		},
		files: [{ filename: permit, status: "added" }],
		runs: [],
		approval: {
			purpose: "6045-p3-in-place-release",
			repository: repo,
			workflow,
			ref: "refs/heads/main",
			slot: "p3",
			sourceSha: source,
			steps: [...steps],
			maxHours: 24,
			bindingSha256: dispatchFingerprint(dispatch, thread, workspace),
			browserDeclarationSha256: digest,
		},
	};
	const priorBytes = () =>
		Buffer.from(`${JSON.stringify(facts.approval, null, 2)}\n`);
	const originalBlob = createHash("sha1")
		.update(`blob ${priorBytes().length}\0`)
		.update(priorBytes())
		.digest("hex");
	facts.files[0].sha = originalBlob;
	const reads = [];
	const sources = {
		home,
		now: () => facts.now,
		orca(...args) {
			reads.push(args[0]);
			if (args[0] === "status")
				return {
					caller: {
						live: facts.callerLive,
						orcaSessionId: `orca_session_id:${facts.actor}`,
					},
				};
			if (
				args[0] === "agent" &&
				args[1] === "show" &&
				args[2] === `orca_session_id:${chat}`
			)
				return { kind: "chat", orcaSessionId: chat, places: facts.places };
			if (
				args[0] === "agent" &&
				args[1] === "show" &&
				args[2] === `orca_session_id:${creator}`
			)
				return { kind: "chat", orcaSessionId: creator, places: [facts.issuer] };
			if (args[0] !== "orchestration") throw Error();
			if (args[1] === "worker-list") {
				assert.deepEqual(args.slice(2), [
					"--terminal-state",
					"active",
					"--limit",
					"100",
				]);
				return {
					workers: facts.workers,
					nextCursor: facts.more,
					warnings: facts.workerWarnings,
				};
			}
			if (args[1] === "dispatch-show" && args[3] === facts.dispatch.task_id) {
				assert.deepEqual(args.slice(2), ["--task", facts.dispatch.task_id]);
				return { dispatch: facts.dispatch };
			}
			if (args[1] === "task-list" && args[3] === facts.dispatch.run_id) {
				assert.equal(args[2], "--run");
				if (args.length > 4)
					assert.deepEqual(args.slice(4), ["--status", "dispatched"]);
				return {
					tasks: facts.tasks,
					nextCursor: facts.taskCursor,
					truncated: facts.taskTruncated,
					warnings: facts.taskWarnings,
				};
			}
			if (args[1] === "worker-show" && args[3] === facts.dispatch.id) {
				assert.equal(args[2], "--dispatch");
				if (args.length === 4) return facts.compact;
				assert.deepEqual(args.slice(4), ["--full"]);
				return facts.full;
			}
			throw Error();
		},
		github(route) {
			reads.push(route);
			if (route === "user") return { id: 9 };
			assert(route.startsWith(`repos/${repo}/`));
			const path = route.slice(repo.length + 7);
			const head = facts.branch.commit.sha;
			if (path === "branches/main") return facts.branch;
			if (
				path ===
				`actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${source}&per_page=2`
			)
				return { total_count: 1, workflow_runs: [facts.ci] };
			if (path === `commits?sha=${head}&path=${permit}&per_page=2`)
				return facts.history;
			if (path === `commits/${permitMerge}/pulls?per_page=2`) return [facts.pr];
			if (
				path ===
				`commits/${reviewed}/check-runs?check_name=PR%20Gate&filter=all&per_page=2`
			)
				return { total_count: 1, check_runs: [facts.check] };
			if (path === `pulls/${facts.pr.number}/files?per_page=2`)
				return facts.files;
			if (
				[head, permitMerge, reviewed, historicalHead].some(
					(ref) => path === `contents/${permit}?ref=${ref}`,
				)
			)
				return {
					path: permit,
					type: "file",
					sha: originalBlob,
					encoding: "base64",
					content: priorBytes().toString("base64"),
				};
			if (path.startsWith("actions/workflows/deploy-preview.yml/runs?"))
				return { total_count: facts.runs.length, workflow_runs: facts.runs };
			if (path.startsWith("actions/runs/"))
				return facts.runs.find((r) => path === `actions/runs/${r.id}`);
			throw Error();
		},
	};
	const options = {
		dir: join(home, "test-state"),
		queued: [],
		p3Sources: sources,
	};
	const call = (text, extra = {}) =>
		handle({ ...payload(text), ...extra }, options);
	function complete(step, id = 100 + facts.runs.length) {
		completedRequest(dir, step, id);
		const created_at = new Date(facts.now + 1000).toISOString();
		facts.now += 90_000;
		facts.runs.push({
			id,
			head_sha: facts.branch.commit.sha,
			head_branch: "main",
			path: workflow,
			event: "workflow_dispatch",
			display_title: `deploy-preview | p3 | ${step}`,
			run_attempt: 1,
			actor: { id: 9 },
			status: "completed",
			conclusion: "success",
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			created_at,
			updated_at: new Date(facts.now).toISOString(),
		});
	}
	return { dir, db, reads, call, complete, facts, sources };
}

function denied(result) {
	assert.equal(result?.hookSpecificOutput?.permissionDecision, "deny");
	assert.match(result.hookSpecificOutput.permissionDecisionReason, /releaser/);
}

test("the independent issuer and root callback reproduce the same ordered identity", async (t) => {
	const expected =
		"0f305ed0ca5f98480fd3738cbf9c1907ae58402ddae4d42e80cbfe2a1a580f18";
	assert.equal(
		dispatchFingerprint(dispatch, thread, "repo::/synthetic"),
		expected,
	);
	assert.notEqual(
		dispatchFingerprint(dispatch, chat, "repo::/synthetic"),
		expected,
	);
	const f = setup(t);
	const hint = await f.call(marker);
	assert.equal(
		hint.hookSpecificOutput.additionalContext,
		`p3 binding ${f.facts.approval.bindingSha256}`,
	);
	assert.equal(hint.hookSpecificOutput.permissionDecision, undefined);
	assert(!f.reads.some((route) => route.startsWith("repos/")));
	assert(!existsSync(f.dir));
	assert.throws(() => issuerFingerprint(f.sources));
	f.facts.actor = creator;
	assert.equal(issuerFingerprint(f.sources), f.facts.approval.bindingSha256);
	f.facts.actor = chat;
	assert.equal(
		(await f.call(marker, { session_id: chat })).hookSpecificOutput
			.additionalContext,
		"p3 binding unverified",
	);
	assert.equal(await f.call(`${marker} extra`), null);
	assert.equal(await f.call(marker, { agent_type: "reviewer" }), null);
	assert.equal(
		await f.call(marker, { cwd: join(process.cwd(), "tests") }),
		null,
	);
	f.db
		.prepare(
			"UPDATE agent_session_records SET adopted_native_id=? WHERE session_id=?",
		)
		.run(chat, chat);
	denied(await f.call(command(steps[0])));
	assert.equal(
		(await f.call(marker)).hookSpecificOutput.additionalContext,
		"p3 binding unverified",
	);
	f.facts.actor = creator;
	assert.throws(() => issuerFingerprint(f.sources));
	f.db
		.prepare(
			"UPDATE agent_session_records SET adopted_native_id=? WHERE session_id=?",
		)
		.run(thread, chat);
	f.db
		.prepare(
			"INSERT INTO agent_session_records SELECT ?,adopted_native_id,record_json FROM agent_session_records WHERE session_id=?",
		)
		.run(turn, chat);
	assert.throws(() => issuerFingerprint(f.sources));
	f.facts.actor = chat;
	denied(await f.call(command(steps[0])));
});

test("active admission takes host and outcome from the list and rejects conflicting compact facts", async (t) => {
	const f = setup(t);
	const { compact, workers, places } = f.facts;
	const [worker] = workers;
	assert(!Object.hasOwn(compact, "host") && !Object.hasOwn(compact, "outcome"));
	for (const [obj, key, value] of [
		[compact, "host", "remote"],
		[compact, "host", null],
		[compact, "outcome", "failed"],
		[compact, "terminalState", "closed"],
		[compact, "liveness", "stopped"],
		[compact, "state", "stopped"],
		[compact, "stage", undefined],
		[compact, "activity", undefined],
		[compact, "activity", "idle"],
		[compact, "runId", "run_deaf"],
		[compact, "dispatchId", "ctx_deaf"],
		[worker, "host", "remote"],
		[worker, "host", undefined],
		[worker, "outcome", undefined],
		[worker, "terminalState", undefined],
		[worker, "liveness", undefined],
		[worker, "state", undefined],
		[worker, "runId", "run_deaf"],
		[places[0], "state", "idle"],
	]) {
		const saved = Object.getOwnPropertyDescriptor(obj, key);
		if (value === undefined) delete obj[key];
		else obj[key] = value;
		denied(await f.call(command(steps[0])));
		if (saved) Object.defineProperty(obj, key, saved);
		else delete obj[key];
	}
	workers.push({ ...worker, host: "remote", workspace: "other::/other" });
	denied(await f.call(command(steps[0])));
	workers.pop();
	assert(!existsSync(f.dir));
	// Changing the compact response into the full projection cannot supply
	// the active input stage or the working worker.
	f.facts.compact = f.facts.full;
	denied(await f.call(command(steps[0])));
	f.facts.compact = compact;
	assert.equal(await f.call(command(steps[0])), null);
});

test("one reviewed dispatch admits exactly three steps across midnight, with fresh native receipts", async (t) => {
	const f = setup(t);
	for (const step of steps) {
		assert.equal(await f.call(command(step)), null);
		denied(await f.call(command(step)));
		f.complete(step);
		f.facts.branch.commit.sha = createHash("sha1").update(step).digest("hex");
	}
	for (const step of steps) denied(await f.call(command(step)));
	assert(f.reads.includes(`repos/${repo}/actions/runs/101`));
});

test("unrelated commands preserve existing decisions without reading authority", async (t) => {
	const f = setup(t);
	for (const text of [
		"git status",
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=status",
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=verify",
	])
		assert.equal(await f.call(text), null);
	for (const role of [
		"implementer",
		"reviewer",
		"verifier",
		"releaser",
		"kiro",
		"",
	])
		denied(await f.call(command(steps[0]), { agent_type: role }));
	for (const extra of [
		{ agent_id: "child" },
		{ parent_tool_use_id: "child" },
		{ tool_target_is_remote: true },
		{ tool_use_id: "" },
		{ turn_id: "" },
	])
		denied(await f.call(command(steps[0]), extra));
	const accept =
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=accept";
	denied(await f.call(accept, { agent_type: "verifier" }));
	assert.equal(
		await evaluate(payload(accept), { deploymentRole: () => "verifier" }),
		null,
	);
	denied(await f.call(accept, { agent_type: "kiro" }));
	assert.equal(f.reads.length, 0);
});

test("reject any drift from the fixed API request and any use of the legacy role for p3", async (t) => {
	const f = setup(t);
	const text = rawCommand(steps[0]);
	for (const changed of [
		text,
		text.replace(repo, "other/project"),
		text.replace("github.com", "other.test"),
		text.replace("ref=main", "ref=dev"),
		text.replace("slot]=p3", "slot]=p1"),
		text.replace("branch]=main", "branch]=dev"),
		text.replace(source, reviewed),
		text.replace("slot]=p3'", "slot]=p3' -f 'inputs[slot]=p5'"),
		text.replace("slot]=p3'", "slot]=p3' -f 'inputs[command]=status'"),
		text
			.replace(" -X POST", " -XPOST")
			.replace(" -f 'inputs[command]", " -f'inputs[command]"),
		text.replace("gh api ", "gh api --silent "),
		text.replace(" -X POST", " -X POST --input data"),
		text.replace(" --jq", " -f 'inputs[replace]=true' --jq"),
		text.replace(" --jq", " -f 'inputs[recovery_target]=x' --jq"),
		`${text} && true`,
		`cd / && ${text}`,
		`TEST=1 ${text}`,
		`${text} `,
		text.replace(".run", ".other"),
		command("destroy"),
		command("sample-browser-source"),
		command(steps[0], bytes),
		command(steps[1], bytes),
		"gh workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
		"gh workflow run deploy-preview.yml -fslot=p3 -f command=status -Fcommand=deploy",
		"gh -R " +
			repo +
			" workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
	])
		denied(await f.call(changed));
	assert.equal(f.reads.length, 0);
	denied(
		await f.call(
			"gh workflow run deploy-preview.yml -f slot=p3 -f command=deploy",
			{ agent_type: "releaser" },
		),
	);
	const regular =
		"gh workflow run deploy-preview.yml -f slot=p2 -f command=deploy";
	denied(await f.call(regular, { agent_type: "releaser" }));
	assert.equal(
		await evaluate(payload(regular), { deploymentRole: () => "releaser" }),
		null,
	);
	assert.equal(
		await evaluate(payload(command(steps[0])), { p3Sources: f.sources }),
		null,
	);
});

test("incorrect identity, inactive task, ambiguity, follow-up, revoked authority and stale main all deny", async (t) => {
	const invalid = [
		{ actor: creator },
		{ callerLive: false },
		{ more: "another-page" },
		{ workerWarnings: ["incomplete"] },
		{ taskWarnings: ["incomplete"] },
		{ workers: [] },
		{ tasks: [] },
		{ history: [] },
		{ history: [{ sha: merge }, { sha: reviewed }] },
		{ approval: null },
		{ now: start - 1 },
		{ now: start + 86_400_000 },
		{ places: [{}, {}] },
		{ tasks: [{ id: dispatch.task_id, status: "completed" }] },
	];
	for (const [name, changes] of Object.entries({
		compact: [
			{ stage: "settled" },
			{ liveness: "exited" },
			{ workspace: "other" },
			{ terminal: "other" },
			{ taskId: "other" },
		],
		dispatch: [
			{ creator_orca_session_id: turn },
			{ creator_orca_session_id: null },
			{ assignee_orca_session_id: creator },
			{ run_id: "run_abc" },
			{ capability_revoked_at: "revoked" },
			{ capability_revoked_at: undefined },
			{ completed_at: "ended" },
			{ status: "stopped" },
			{ dispatched_at: "invalid" },
			{ host_scope: "{}" },
			{ follow_up_of_dispatch_id: "ctx_abc" },
			{ retry_of_dispatch_id: "ctx_abc" },
		],
		branch: [{ protected: false }],
		pr: [
			{ state: "open" },
			{ head: { sha: merge, repo: { full_name: repo } } },
			{ merge_commit_sha: reviewed },
			{ merged_at: null },
		],
		check: [{ conclusion: "failure" }, { app: { id: 1 } }],
		ci: [
			{ conclusion: "failure" },
			{ head_sha: merge },
			{ event: "pull_request" },
			{ run_attempt: 0 },
		],
		approval: [
			{ bindingSha256: dispatchFingerprint(dispatch, chat, workspace) },
			{ purpose: "read-only" },
			{ maxHours: 25 },
			{ sourceSha: merge },
			{ steps: steps.toReversed() },
			{ slot: "p4" },
			{ browserDeclarationSha256: "0".repeat(64) },
			{ replace: true },
		],
	})) {
		for (const change of changes) {
			const f = setup(t);
			Object.assign(f.facts[name], change);
			denied(await f.call(command(steps[0])));
			assert(!existsSync(f.dir));
		}
	}
	for (const change of invalid) {
		const f = setup(t);
		Object.assign(f.facts, change);
		denied(await f.call(command(steps[0])));
		assert(!existsSync(f.dir));
	}
});

test("one place, worker, owner and immutable blob are required for both lookups", async (t) => {
	const f = setup(t);
	for (const change of [
		{ agent: "kiro" },
		{ hostId: "remote" },
		{ worktreeId: "elsewhere" },
	]) {
		const original = f.facts.places;
		f.facts.places = [{ ...original[0], ...change }];
		denied(await f.call(command(steps[0])));
		f.facts.actor = creator;
		assert.throws(() => issuerFingerprint(f.sources));
		f.facts.actor = chat;
		f.facts.places = original;
	}
	f.facts.workers.push(f.facts.workers[0]);
	denied(await f.call(command(steps[0])));
	f.facts.workers.pop();
	f.facts.files[0].status = "modified";
	denied(await f.call(command(steps[0])));
	f.facts.files[0].status = "added";
	f.facts.files[0].sha = merge;
	denied(await f.call(command(steps[0])));
});

test("later Task start anchors the window, a resumed session cannot inherit it", async (t) => {
	const f = setup(t);
	f.facts.pr.merged_at = "2026-12-20T00:00:00Z";
	f.facts.now = start - 60_000 + 86400000 - 1;
	assert.equal(await f.call(command(steps[0])), null);
	const g = setup(t);
	g.facts.dispatch.task_id =
		g.facts.compact.taskId =
		g.facts.tasks[0].id =
		g.facts.workers[0].taskId =
			"task_aaaa";
	g.facts.dispatch.id =
		g.facts.compact.dispatchId =
		g.facts.workers[0].dispatchId =
			"ctx_aaaa";
	denied(await g.call(command(steps[0])));
});

test("a final read detects revocation, a main change, a timeout or expiry during verification", async (t) => {
	for (const change of [
		(x) => {
			x.dispatch.capability_revoked_at = "revoked";
		},
		(x) => {
			x.branch.commit.sha = blob;
		},
		(x) => {
			x.now += 86400000;
		},
		() => {
			throw Error("synthetic failure details");
		},
	]) {
		const f = setup(t);
		const github = f.sources.github;
		f.sources.github = (route) => {
			const value = github(route);
			if (route.includes("/runs?")) change(f.facts);
			return value;
		};
		denied(await f.call(command(steps[0])));
		assert(!existsSync(f.dir));
	}
});

test("concurrent admission, unknown result, native reconciliation and ordered recovery", async (t) => {
	const f = setup(t);
	const first = () => f.call(command(steps[0]));
	const both = await Promise.all([first(), first()]);
	assert.equal(both.filter((value) => !value).length, 1);
	denied(both.find(Boolean));
	const next = () => f.call(command(steps[1]));
	denied(await next());
	denied(await f.call(command(steps[2])));
	f.complete(steps[0]);
	const file = join(f.dir, `${steps[0]}.run`);
	for (const bad of ["", "null\n", "101\n", "100\n101\n"]) {
		writeFileSync(file, bad);
		denied(await next());
	}
	writeFileSync(file, "100\n");
	const [valid] = f.facts.runs;
	for (const extra of [
		{ run_attempt: 2 },
		{ actor: { id: 10 } },
		{ status: "queued" },
		{ conclusion: "failure" },
		{ display_title: "deploy-preview | p3 | deploy" },
		{ head_sha: reviewed },
		{ head_branch: "other" },
	]) {
		f.facts.runs = [{ ...valid, ...extra }];
		denied(await next());
	}
	f.facts.runs = [valid, valid];
	denied(await next());
	f.facts.runs = [valid];
	assert.equal(await next(), null);
	denied(await next());
});

test("a partial reservation or linked run number cannot establish the preceding result", async (t) => {
	const f = setup(t);
	assert.equal(await f.call(command(steps[0])), null);
	f.complete(steps[0]);
	const receipt = join(f.dir, `${steps[0]}.run`);
	const copy = join(f.dir, "copy");
	writeFileSync(copy, "100\n");
	rmSync(receipt);
	symlinkSync(copy, receipt);
	denied(await f.call(command(steps[1])));
	rmSync(receipt);
	writeFileSync(receipt, "100\n");
	writeFileSync(join(f.dir, `${steps[0]}.intent`), "{");
	denied(await f.call(command(steps[1])));
	denied(await f.call(command(steps[0])));
});

test("deploy requires the precise reviewed declaration and original key order", () => {
	assert.equal(Buffer.byteLength(bytes), 457);
	assert.equal(previewBrowserBinding(bytes, "p3"), digest);
	assert.equal(p3Request(command("deploy")).browserDeclarationSha256, digest);
	const { policy, ...rest } = JSON.parse(bytes);
	for (const bad of [
		null,
		"",
		` ${bytes}`,
		`${bytes}\n`,
		JSON.stringify({ policy, ...rest }),
		JSON.stringify({ ...rest, operations: ["files"], policy }),
		JSON.stringify({
			...rest,
			policy: { ...policy, allowedOrigins: ["https://example.test/"] },
		}),
	]) {
		assert.equal(p3Request(command("deploy", bad)), undefined);
	}
});

test("the real Prepare selector requires matching declaration receipts on exactly three browser images", async (t) => {
	t.mock.timers.enable({
		apis: ["Date"],
		now: Date.parse("2026-12-23T15:00:00Z"),
	});
	for (const changed of [
		"none",
		"pi",
		"claude",
		"opencode",
		"codex",
		"missing",
	]) {
		const x = p3Release(t);
		const row = x.rows.find((item) => item.name === `agent-runtime-${changed}`);
		if (row) row.browserDeclarationSha256 = "0".repeat(64);
		const previous = x.previousPrepare();
		x.files.get(previous.at(-1).id).value.run = "70";
		if (changed === "missing")
			delete x.files.get(previous[0].id).value.browserDeclarationSha256;
		if (changed !== "none" && changed !== "missing") {
			assert(row, changed);
			assert.equal(
				x.files.get(previous[0].id).value.browserDeclarationSha256,
				digest,
			);
			await assert.rejects(
				x.select(),
				{ message: "MIRROR_PREVIEW_IMAGE_MISMATCH" },
				changed,
			);
			assert.equal(x.dispatches.length, 0, changed);
			assert.equal(existsSync(x.parentFile), false, changed);
			assert.equal(
				existsSync(join(x.env.RUNNER_TEMP, "preview-prepare-51-1.json")),
				false,
				changed,
			);
			assert.deepEqual(
				x.prior.map((run) => [run.id, run.run_attempt]),
				[[70, 1]],
				changed,
			);
			continue;
		}
		await x.select();
		const parent = JSON.parse(readFileSync(x.parentFile));
		assert.equal(parent.browserDeclarationSha256, digest);
		assert.equal(parent.parentRunId, 51);
		assert.equal(parent.parentAttempt, 1);
		assert.equal(parent.prepareRunId, changed === "none" ? 70 : 71, changed);
		assert.equal(x.dispatches.length, changed === "none" ? 0 : 1, changed);
	}
});

const firstHead = "152ccd2b6226143d5b08edeb0ea856c6e2fa439f";
const failedRun = 51348330462;
const recoveredRun = 60000000001;
const recovery = "check-input-source.51348330462-1";
const resume = command(recovery);
const markerLine = `PREVIEW_INPUT_SOURCE_CHECK_OK slot=p3 run=${recoveredRun} attempt=1`;
const cutoff = Date.parse("2026-12-24T13:38:29Z");

function sourceJobs(run) {
	const failed = run.id === failedRun;
	const entries = [
		[158637135151, "namespace_source"],
		[158637138169, "invalid_slot"],
		[158637139228, "prepare"],
		[158637139328, "precheck_browser_site"],
		[158637143597, "candidate"],
		[158637241128, "status"],
		[158637290232, "write / publish_inputs"],
		[158640673927, "write / ensure_images"],
		[158640675181, "write / apply"],
		[158640676313, "write / cleanup_images"],
	];
	const jobs = entries.map(([id, name]) => ({
		id: failed ? id : id + 100000000,
		name,
		run_id: run.id,
		run_attempt: 1,
		head_sha: run.head_sha,
		status: "completed",
		conclusion: "skipped",
		steps: [],
	}));
	jobs[0].conclusion = "success";
	jobs[0].steps = [1, 2, 3, 4, 7, 8, 9].map((number) => ({
		name:
			number === 4
				? "Verify the namespace preparation or p3 input check source"
				: "fixture",
		number,
		status: "completed",
		conclusion: "success",
	}));
	jobs[6].conclusion = failed ? "failure" : "success";
	jobs[6].steps = [
		"Set up job",
		"Download trusted executor code",
		"Install kubectl and pnpm",
		"Publish selected preview inputs",
		"Check the p3 private main reference",
		"Complete job",
	].map((name, index) => ({
		name,
		number: index + 1,
		status: "completed",
		conclusion: (failed
			? ["success", "failure", "skipped", "skipped", "skipped", "success"]
			: ["success", "success", "success", "skipped", "success", "success"])[
			index
		],
	}));
	return { total_count: 10, jobs };
}

function failedCheck(t) {
	const f = setup(t, firstHead);
	const { dir, facts, sources } = f;
	facts.pr.merged_at = "2026-12-23T13:38:29Z";
	facts.branch.commit.sha = reviewed;
	facts.now = Date.parse("2026-12-23T14:05:00Z");
	const old = {
		id: failedRun,
		workflow_id: 11,
		run_attempt: 1,
		actor: { id: 9 },
		triggering_actor: { id: 9 },
		repository: { full_name: repo },
		head_repository: { full_name: repo },
		head_sha: firstHead,
		head_branch: "main",
		path: workflow,
		event: "workflow_dispatch",
		display_title: "deploy-preview | p3 | check-input-source",
		created_at: "2026-12-23T13:50:00Z",
		updated_at: "2026-12-23T13:55:31Z",
		status: "completed",
		conclusion: "failure",
	};
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const original = JSON.stringify({
		step: steps[0],
		merge: firstHead,
		head: firstHead,
		actorDigest: createHash("sha256").update("github.com/user/9").digest("hex"),
		at: Date.parse(old.created_at) - 1000,
	});
	writeFileSync(join(dir, "check-input-source.intent"), original);
	writeFileSync(join(dir, "check-input-source.run"), `${String(failedRun)}\n`);
	facts.runs.push(old);
	const jobs = sourceJobs(old);
	const attempts = new Map([[failedRun, structuredClone(old)]]);
	const baseRead = sources.github;
	const installed = "deploy/ack/p3-release.mjs";
	const github = {
		log: `2026-12-23T14:07:00.0000000Z ${markerLine}\n`,
		code: readFileSync(installed, "base64"),
		busy: [],
	};
	sources.sourceCheckPassed = (job, id) =>
		job === 158737290232 && sourceCheckPassed(github.log, id);
	sources.github = (route) => {
		const path = route.slice(repo.length + 7);
		if (path === `contents/${installed}?ref=${facts.branch.commit.sha}`)
			return {
				path: installed,
				type: "file",
				encoding: "base64",
				content: github.code,
			};
		if (
			path.startsWith(
				"actions/workflows/deploy-preview.yml/runs?branch=main&status=",
			)
		) {
			const status = new URLSearchParams(path.split("?")[1]).get("status");
			const rows = github.busy.filter((r) => r.status === status);
			return { total_count: rows.length, workflow_runs: rows };
		}
		const match =
			/^actions\/runs\/(\d+)\/attempts\/1(\/jobs\?per_page=100)?$/.exec(path);
		if (match) {
			const id = Number(match[1]);
			if (!match[2]) return attempts.get(id);
			return id === failedRun ? jobs : github.newJobs;
		}
		return baseRead(route);
	};
	function finish(
		step = steps[0],
		id = step === steps[0] ? recoveredRun : recoveredRun + 1,
		originalResponse = false,
	) {
		const run = {
			...old,
			id,
			head_sha: facts.branch.commit.sha,
			display_title: `deploy-preview | p3 | ${step}`,
			conclusion: "success",
			created_at: new Date(facts.now + 1000).toISOString(),
			updated_at: new Date(facts.now + 120_000).toISOString(),
		};
		facts.now += 130_000;
		facts.runs.unshift(run);
		attempts.set(id, structuredClone(run));
		if (step === steps[0]) github.newJobs = sourceJobs(run);
		const stem = step === steps[0] ? recovery : step;
		if (originalResponse) writeFileSync(join(dir, stem + ".run"), `${id}\n`);
		else completedRequest(dir, stem, id);
		return run;
	}
	return { ...f, old, original, attempts, jobs, github, finish };
}

test("6061 uses a separate exclusive response only after the complete original pre-write failure", async (t) => {
	const f = failedCheck(t);
	const { facts, dir, call } = f;
	const retry = () => call(resume);
	denied(await call(command(steps[0])));
	denied(await call(command(steps[1])));
	denied(await call(command(steps[2])));
	const pair = await Promise.all([retry(), retry()]);
	assert.equal(pair.filter((r) => r === null).length, 1);
	denied(pair.find(Boolean));
	const intent = JSON.parse(readFileSync(join(dir, `${recovery}.intent`)));
	assert.equal(intent.previousRun, failedRun);
	assert.equal(intent.previousAttempt, 1);
	assert.equal(intent.head, reviewed);
	assert.equal(intent.merge, firstHead);
	// Starting another request after a crash or a lost response is forbidden.
	denied(await retry());
	denied(await call(command(steps[1])));
	f.finish();
	denied(await retry());
	denied(await call(command(steps[2])));
	facts.branch.commit.sha = "d".repeat(40);
	assert.equal(await call(command(steps[1])), null);
	denied(await call(command(steps[1])));
	denied(await call(command(steps[2])));
	f.finish(steps[1]);
	facts.branch.commit.sha = "e".repeat(40);
	assert.equal(await call(command(steps[2])), null);
	denied(await call(command(steps[2])));
	assert.equal(
		readFileSync(join(dir, "check-input-source.run"), "utf8"),
		`${String(failedRun)}\n`,
	);
	assert.equal(
		readFileSync(join(dir, "check-input-source.intent"), "utf8"),
		f.original,
	);
	assert.equal(f.old.conclusion, "failure");
	assert.equal(facts.runs.length, 3);
});

test("6061 rejects alternate redirects, wrong scope, foreign callers, revoked or conflicting records", async (t) => {
	const f = failedCheck(t);
	for (const text of [
		resume.replace("51348330462-1", "51348330462-2"),
		resume.replace("51348330462", "51348330463"),
		`${resume} >> file`,
		`${resume} >| file`,
		`${resume} 2>&1`,
		`${resume} && true`,
		`HOME=/tmp ${resume}`,
		resume.replace("check-input-source.513", "../check-input-source.513"),
		`${resume} --slot=p2`,
		`${resume} --source=${reviewed}`,
		`${resume} --ref=other`,
		resume.replace("check-input-source", "deploy"),
		`${resume} -f 'inputs[replace]=true'`,
	])
		denied(await f.call(text));
	for (const extra of [
		{ session_id: turn },
		{ agent_type: "releaser" },
		{ agent_type: "verifier" },
		{ tool_target_is_remote: true },
	])
		denied(await f.call(resume, extra));
	for (const suffix of [".run", ".intent"]) {
		const file = join(f.dir, recovery + suffix);
		symlinkSync(join(f.dir, "missing"), file);
		denied(await f.call(resume));
		assert(!existsSync(join(f.dir, "missing")));
		rmSync(file);
		writeFileSync(file, "unknown");
		denied(await f.call(resume));
		assert.equal(readFileSync(file, "utf8"), "unknown");
		rmSync(file);
	}
	for (const change of [
		({ facts }) => {
			facts.dispatch.capability_revoked_at = "revoked";
		},
		({ facts }) => {
			facts.dispatch.creator_orca_session_id = turn;
		},
		({ facts }) => {
			facts.approval.bindingSha256 = "0".repeat(64);
		},
		({ facts }) => {
			facts.tasks[0].status = "completed";
		},
		({ facts }) => {
			facts.now = cutoff;
			facts.pr.merged_at = "2026-12-23T13:39:00Z";
		},
		({ facts }) => {
			facts.branch.commit.sha = firstHead;
		},
		({ github }) => {
			github.code = "wrong";
		},
		({ github }) => {
			github.busy = [
				{
					status: "in_progress",
					display_title: "deploy-preview | p3 | accept",
				},
			];
		},
		({ facts }) => {
			facts.runs.push({ ...facts.runs[0], id: 999 });
		},
		({ dir }) => {
			rmSync(join(dir, "check-input-source.intent"));
		},
		({ dir }) => {
			writeFileSync(join(dir, "check-input-source.run"), "123\n");
		},
		({ dir }) => {
			writeFileSync(join(dir, "prepare-namespace.intent"), "unknown");
		},
		({ dir }) => {
			writeFileSync(join(dir, "deploy.run"), "999\n");
		},
	]) {
		const bad = failedCheck(t);
		change(bad);
		denied(await bad.call(resume));
		assert(!existsSync(join(bad.dir, `${recovery}.intent`)));
	}
});

test("6061 checks fresh evidence again before reserving, including a queue or task change", async (t) => {
	for (const change of [
		(f) => {
			f.facts.runs.push({ ...f.old, id: 999, status: "queued" });
		},
		(f) => {
			f.facts.dispatch.capability_revoked_at = "revoked";
		},
		(f) => {
			f.facts.branch.commit.sha = blob;
		},
		(f) => {
			f.facts.now = cutoff;
		},
	]) {
		const f = failedCheck(t);
		const read = f.sources.github;
		f.sources.github = (route) => {
			const result = read(route);
			if (route.includes("status=requested")) change(f);
			return result;
		};
		denied(await f.call(resume));
		assert(!existsSync(join(f.dir, `${recovery}.intent`)));
	}
});

test("6061 requires the original run and attempt, all ten jobs and all skipped operations", async (t) => {
	for (const change of [
		({ old }) => {
			old.run_attempt = 2;
		},
		({ old }) => {
			old.head_sha = reviewed;
		},
		({ old }) => {
			old.triggering_actor = { id: 10 };
		},
		({ old }) => {
			old.actor = { id: 10 };
		},
		({ old }) => {
			old.status = "queued";
		},
		({ old }) => {
			old.conclusion = "success";
		},
		({ attempts }) => {
			attempts.clear();
		},
		({ attempts }) => {
			attempts.get(failedRun).workflow_id = 12;
		},
		({ attempts }) => {
			attempts.get(failedRun).run_attempt = 2;
		},
		({ jobs }) => {
			jobs.total_count++;
		},
		({ jobs }) => {
			jobs.jobs.splice(8, 1);
		},
		({ jobs }) => {
			jobs.jobs[8].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[7].steps.push({});
		},
		({ jobs }) => {
			jobs.jobs[0].steps[3].conclusion = "skipped";
		},
		({ jobs }) => {
			jobs.jobs[6].id = 1;
		},
		({ jobs }) => {
			jobs.jobs[6].run_id = 1;
		},
		({ jobs }) => {
			jobs.jobs[6].run_attempt = 2;
		},
		({ jobs }) => {
			jobs.jobs[6].steps[1].name = "other";
		},
		({ jobs }) => {
			jobs.jobs[6].steps.pop();
		},
		({ jobs }) => {
			jobs.jobs[6].steps[2].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[6].steps[3].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[6].steps[4].conclusion = "success";
		},
		({ jobs }) => {
			jobs.jobs[3].name = jobs.jobs[2].name;
		},
		({ jobs }) => {
			jobs.jobs[6].head_sha = reviewed;
		},
	]) {
		const f = failedCheck(t);
		change(f);
		denied(await f.call(resume));
		assert(!existsSync(join(f.dir, `${recovery}.intent`)));
	}
});

function nextDeploy(id, stage) {
	return command(`deploy.${id}-1.${stage}`, bytes);
}

test("only the nine fixed p3 follow-on receipt names match the unchanged native command", () => {
	for (const stage of [
		"ordinary",
		"codex",
		"withdraw-codex",
		"claude",
		"withdraw-claude",
		"pi",
		"withdraw-pi",
		"opencode",
		"withdraw-opencode",
	]) {
		assert.deepEqual(p3Request(nextDeploy(541, stage)), {
			step: "deploy",
			previousRun: 541,
			stage,
			browserDeclarationSha256: digest,
		});
	}
	const request = nextDeploy(541, "codex");
	for (const command of [
		request.replace("541-1", "0541-1"),
		request.replace("541-1", "541-2"),
		request.replace("541-1", "0-1"),
		request + " >> file",
		request.replace(" deploy.", " other/deploy."),
		request.replace(".codex ", ".install "),
		request.replace(".codex ", ".other "),
		request + "\n",
		request.replace(".codex ", ".codex.intent "),
	])
		assert.equal(p3Request(command), undefined);
});

async function stagedInstallation(t) {
	const f = failedCheck(t);
	assert.equal(await f.call(resume), null);
	f.finish();
	assert.equal(await f.call(command("prepare-namespace")), null);
	const namespace = f.finish("prepare-namespace");
	assert.equal(await f.call(command("deploy")), null);
	const deployments = new Map();
	const jobs = new Map();
	const read = f.sources.github;
	f.sources.github = (route) => {
		const match =
			/actions\/runs\/(\d+)\/attempts\/1\/jobs\?per_page=100$/u.exec(route);
		return (match && jobs.get(Number(match[1]))) || read(route);
	};
	const results = [];
	f.sources.p3Deployment = (id) => {
		results.push(id);
		const text = JSON.stringify(deployments.get(id));
		return p3Deployment(
			"2026-12-23T14:30:01Z \u001b[36;1msetup\u001b[0m\n2026-12-23T14:31:00Z " +
				text +
				"\n",
		);
	};
	function record(stage, previous, revision, validUntil, writeMarkers = true) {
		const id = previous.id + 1;
		const run = {
			...namespace,
			id,
			display_title: "deploy-preview | p3 | deploy",
			created_at: new Date(f.facts.now + 1000).toISOString(),
			updated_at: new Date(f.facts.now + 20_000).toISOString(),
		};
		f.facts.now += 25_000;
		f.facts.runs.unshift(run);
		f.attempts.set(id, structuredClone(run));
		const entry = sourceJobs(run);
		for (const job of entry.jobs) {
			job.id += revision * 1000;
			if (job.name === "candidate") job.name = "candidate / candidate";
			const skipped = [
				"invalid_slot",
				"namespace_source",
				"status",
				"write / cleanup_images",
			].includes(job.name);
			job.conclusion = skipped ? "skipped" : "success";
			job.steps = skipped
				? []
				: [
						{
							status: "completed",
							conclusion: "success",
							name:
								job.name === "write / apply"
									? "Apply preview command"
									: "Set up job",
						},
					];
		}
		jobs.set(id, entry);
		const receipt = {
			slot: "p3",
			command: "deploy",
			passed: true,
			executor: { dispatchSha: reviewed, sha: reviewed, relation: "dispatch" },
			revision,
			sourceSha: source,
			p3: {
				stage,
				run: id,
				attempt: 1,
				previousRun: previous.id,
				configuration: String(revision).repeat(64),
				validUntil,
			},
		};
		deployments.set(entry.jobs[8].id, receipt);
		let stem = "deploy";
		if (stage !== "install" && writeMarkers) {
			stem = `deploy.${previous.id}-1.${stage}`;
			const initial = JSON.parse(readFileSync(join(f.dir, "deploy.intent")));
			writeFileSync(
				join(f.dir, stem + ".intent"),
				JSON.stringify({
					...initial,
					stage,
					previousRun: previous.id,
					previousAttempt: 1,
					at: Date.parse(run.created_at) - 500,
				}),
			);
		}
		if (writeMarkers) completedRequest(f.dir, stem, id);
		return { run, receipt, jobs: entry.jobs };
	}
	return { ...f, record, results, first: record("install", namespace, 2) };
}

test("a real-looking initial writer receipt cannot authorize a first adoption without recovery coverage", async (t) => {
	const f = await stagedInstallation(t);
	const id = f.first.run.id;
	denied(await f.call(nextDeploy(id, "codex")));
	assert.equal(f.results.length, 1);
	assert.equal(existsSync(join(f.dir, `deploy.${id}-1.codex.intent`)), false);
	denied(await f.call(nextDeploy(id, "pi")));
	denied(await f.call(nextDeploy(id + 1, "codex")));
	assert.equal(f.results.length, 1);
});

test("ordinary has one real dispatch reservation and a bounded receipt before codex", async (t) => {
	const f = await stagedInstallation(t);
	const installId = f.first.run.id;
	const ordinaryRequest = () => f.call(nextDeploy(installId, "ordinary"));
	f.sources.p3Reuse = async (head, run, stage) =>
		head === reviewed && run === installId && stage === "ordinary";
	assert.equal(await ordinaryRequest(), null);
	assert.equal(
		existsSync(join(f.dir, `deploy.${installId}-1.ordinary.intent`)),
		true,
	);
	const ordinary = f.record(
		"ordinary",
		f.first.run,
		3,
		f.facts.now + 60_000,
		false,
	);
	completedRequest(f.dir, `deploy.${installId}-1.ordinary`, ordinary.run.id);
	f.sources.p3Reuse = async (head, run, stage) =>
		head === reviewed && run === ordinary.run.id && stage === "codex";
	assert.equal(await f.call(nextDeploy(ordinary.run.id, "codex")), null);
	assert.equal(
		existsSync(join(f.dir, `deploy.${ordinary.run.id}-1.codex.intent`)),
		true,
	);
});

test("ordinary remains denied when its candidate reuse proof is absent", async (t) => {
	const f = await stagedInstallation(t);
	const installId = f.first.run.id;
	f.sources.p3Reuse = async () => false;
	denied(await f.call(nextDeploy(installId, "ordinary")));
	assert.equal(
		existsSync(join(f.dir, `deploy.${installId}-1.ordinary.intent`)),
		false,
	);
});

test("a confirmed installation with failed business acceptance can be withdrawn once, at expiry, from the exact successful attempt", async (t) => {
	const f = await stagedInstallation(t);
	const expires = f.facts.now + 40_000;
	const active = f.record("codex", f.first.run, 3, expires);
	const id = active.run.id;
	const withdrawal = () => f.call(nextDeploy(id, "withdraw-codex"));
	f.facts.now = expires - 1;
	denied(await withdrawal());
	f.facts.now = expires;
	for (const [object, key, invalid] of [
		[active.run, "run_attempt", 2],
		[active.jobs[8], "conclusion", "failure"],
		[active.jobs[6], "run_id", id + 1],
		[active.receipt, "passed", false],
		[active.receipt.p3, "stage", "pi"],
		[active.receipt.p3, "configuration", f.first.receipt.p3.configuration],
		[active.receipt.p3, "previousRun", id - 2],
		[active.receipt, "revision", 4],
		[f.facts.branch.commit, "sha", "a".repeat(40)],
		[f.facts, "now", cutoff],
	]) {
		const saved = object[key];
		object[key] = invalid;
		denied(await withdrawal());
		object[key] = saved;
	}
	denied(await withdrawal());
	f.sources.p3Reuse = async (head, run, stage) =>
		head === reviewed && run === id && stage === "withdraw-codex";
	const pair = await Promise.all([withdrawal(), withdrawal()]);
	assert.equal(pair.filter((result) => result === null).length, 1);
	denied(pair.find(Boolean));
	const path = join(f.dir, `deploy.${id}-1.withdraw-codex.intent`);
	const before = readFileSync(path);
	denied(await withdrawal());
	denied(await f.call(nextDeploy(id, "claude")));
	assert.deepEqual(readFileSync(path), before);
});

test("later responses, linked names and duplicate Apply results cannot be reconciled by renaming", async (t) => {
	const f = await stagedInstallation(t);
	const active = f.record("codex", f.first.run, 3, f.facts.now + 10_000);
	const id = active.run.id;
	const name = `deploy.${id}-1.withdraw-codex.run`;
	symlinkSync("deploy.run", join(f.dir, name));
	denied(await f.call(nextDeploy(id, "withdraw-codex")));
	assert.equal(f.results.length, 0);
	assert.throws(() =>
		p3Deployment(
			JSON.stringify(active.receipt) + "\n" + JSON.stringify(active.receipt),
		),
	);
});

test("6061 requires an independent successful check result and still checks the old failure before preparation", async (t) => {
	const f = failedCheck(t);
	assert.equal(await f.call(resume), null);
	const run = f.finish();
	const prepare = () => f.call(command(steps[1]));
	for (const log of [
		"",
		`${markerLine}\n${markerLine}`,
		markerLine.replace("p3", "p2"),
		markerLine.replace("attempt=1", "attempt=2"),
		markerLine.replace(String(recoveredRun), "1"),
		`echo ${markerLine}`,
	]) {
		f.github.log = log;
		denied(await prepare());
	}
	f.github.log = markerLine;
	for (const change of [
		{ status: "queued" },
		{ conclusion: "failure" },
		{ run_attempt: 2 },
		{ head_sha: firstHead },
		{ id: failedRun },
	]) {
		f.facts.runs[0] = { ...run, ...change };
		denied(await prepare());
	}
	f.facts.runs[0] = run;
	f.attempts.get(recoveredRun).triggering_actor.id = 10;
	denied(await prepare());
	f.attempts.get(recoveredRun).triggering_actor.id = 9;
	f.github.newJobs.jobs[6].steps[3].conclusion = "success";
	denied(await prepare());
	f.github.newJobs.jobs[6].steps[3].conclusion = "skipped";
	f.github.newJobs.jobs[6].steps[4].conclusion = "skipped";
	denied(await prepare());
	f.github.newJobs.jobs[6].steps[4].conclusion = "success";
	f.jobs.jobs[8].conclusion = "success";
	denied(await prepare());
	f.jobs.jobs[8].conclusion = "skipped";
	const path = join(f.dir, `${recovery}.intent`);
	const intent = JSON.parse(readFileSync(path));
	writeFileSync(path, JSON.stringify({ ...intent, previousAttempt: 2 }));
	denied(await prepare());
	writeFileSync(path, JSON.stringify(intent));
	assert.equal(await prepare(), null);
});

test("6061 reads ANSI-bearing native job logs privately and admits only the exact successful marker", async (t) => {
	const f = failedCheck(t);
	assert.equal(await f.call(resume), null);
	f.finish();
	const binary = "/opt/homebrew/bin/gh";
	const endpoint = `repos/${repo}/actions/jobs/158737290232/logs`;
	const flag = "--allow-escape-sequences";
	const base = ["api", "--hostname", "github.com", "--method", "GET"];
	const ansi = "2026-12-23T14:06:00.0000000Z \u001b[36;1msetup\u001b[0m\r\n";
	let log = ansi + f.github.log;
	let failure = false;
	const requests = [];
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const originalExists = fs.existsSync;
	const exec = childProcess.execFileSync;
	const run = t.mock.method(
		childProcess,
		"execFileSync",
		(program, args, options) => {
			if (program === "git") return exec(program, args, options);
			assert.equal(program, binary);
			assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
			assert.equal(options.encoding, "utf8");
			assert(options.timeout > 0 && options.timeout <= 5000);
			requests.push(args);
			if (args.at(-1) === "user") {
				assert.deepEqual(args, [...base, "user"]);
				return '{"id":9}';
			}
			if (failure || (log.includes("\u001b") && !args.includes(flag)))
				throw Error("native reader refused response");
			assert.deepEqual(args, [...base, flag, endpoint]);
			return log;
		},
	);
	const paths = t.mock.method(
		fs,
		"existsSync",
		(path) => path === binary || originalExists(path),
	);
	const user = t.mock.method(os, "userInfo", () => ({
		homedir: process.env.HOME,
	}));
	try {
		Object.defineProperty(process, "platform", { value: "darwin" });
		syncBuiltinESMExports();
		const live = localSources();
		assert.deepEqual(live.github("user"), { id: 9 });
		f.sources.sourceCheckPassed = live.sourceCheckPassed;
		const prepare = () => f.call(command(steps[1]));
		for (const line of [
			"",
			markerLine + "\n" + markerLine,
			markerLine.replace("attempt=1", "attempt=2"),
			"\u001b[32m" + markerLine + "\u001b[0m",
			markerLine + "\u001b[0m",
		]) {
			log = ansi + line + "\n";
			denied(await prepare());
		}
		log = ansi + f.github.log;
		failure = true;
		denied(await prepare());
		assert(!existsSync(join(f.dir, "prepare-namespace.intent")));
		failure = false;
		assert.equal(await prepare(), null);
		f.finish(steps[1]);
		assert.equal(await f.call(command(steps[2])), null);
		assert.equal(requests.length, 9);
	} finally {
		Object.defineProperty(process, "platform", platform);
		run.mock.restore();
		paths.mock.restore();
		user.mock.restore();
		syncBuiltinESMExports();
	}
});

// Exercise the hook and the production CLI. Substitute only process boundaries:
// an isolated Orca domain DB, the native CLI and GitHub's HTTP responses.
function nativeCaller(t, f = setup(t)) {
	const { facts, sources, dir } = f;
	const env = process.env;
	const state = {
		id: 9001,
		requests: [],
		posts: [],
		attempts: new Map(),
		jobs: new Map(),
		status: 202,
		unexpected: [],
		definition: { id: 11, name: "Deploy preview", path: workflow },
	};
	const original = {
		platform: Object.getOwnPropertyDescriptor(process, "platform"),
		home: env.HOME,
		thread: env.CODEX_THREAD_ID,
		exists: fs.existsSync,
		exec: childProcess.execFileSync,
	};
	const gh = "/opt/homebrew/bin/gh";
	const prefix = `repos/${repo}/actions/`;
	const revoke = () => {
		facts.dispatch.capability_revoked_at = new Date(facts.now).toISOString();
		facts.dispatch.status = "stopped";
		facts.tasks[0].status = "stopped";
		facts.workers = [];
		facts.compact = undefined;
	};
	const finish = (outcome) => {
		for (const row of [state.current, state.first])
			Object.assign(row, { status: "completed", conclusion: outcome });
	};
	function dispatchRun(args) {
		const step = args
			.find((a) => a.startsWith("inputs[command]="))
			.split("=")[1];
		const run = {
			id: state.id,
			workflow_id: 11,
			repository: { full_name: repo },
			head_repository: { full_name: repo },
			path: workflow,
			head_sha: facts.branch.commit.sha,
			head_branch: "main",
			event: "workflow_dispatch",
			display_title: `deploy-preview | p3 | ${step}`,
			run_attempt: 1,
			actor: { id: 9 },
			triggering_actor: { id: 9 },
			status: "in_progress",
			conclusion: null,
			created_at: new Date(facts.now).toISOString(),
			updated_at: new Date(facts.now).toISOString(),
		};
		state.current = run;
		state.first = structuredClone(run);
		facts.runs.push(run);
		state.attempts.set(run.id, state.first);
		state.jobs.set(run.id, { total_count: 0, jobs: [] });
		state.onSubmit?.();
		if (state.noReceipt) throw Error("response lost");
		return JSON.stringify(state.response ?? { workflow_run_id: run.id });
	}
	function read(path) {
		state.onRead?.(path);
		if (path === prefix + "workflows/deploy-preview.yml")
			return state.definition;
		const attempt =
			/\/actions\/runs\/(\d+)\/attempts\/1(\/jobs\?per_page=100)?$/.exec(path);
		if (attempt && state.attempts.has(Number(attempt[1]))) {
			const id = Number(attempt[1]);
			return (attempt[2] ? state.jobs : state.attempts).get(id);
		}
		if (state.additional?.has(path)) return state.additional.get(path);
		return sources.github(path);
	}
	function execute(program, args, options) {
		if (
			program === "git" &&
			(args.includes("rev-parse") || args.includes("get-url"))
		)
			return original.exec(program, args, options);
		state.requests.push({ program, args, timeout: options.timeout });
		state.observe?.(state.requests.at(-1));
		if (program === "/Applications/Orca.app/Contents/Resources/bin/orca") {
			assert.deepEqual(args.slice(-3), ["--environment", "local", "--json"]);
			state.onOrca?.(args);
			return JSON.stringify({
				ok: true,
				result: sources.orca(...args.slice(0, -3)),
			});
		}
		if (program === "gh" && state.artifacts) {
			assert(
				args[0] === "api" &&
					!args.includes("POST") &&
					options.env.HOME === sources.home,
			);
			return state.artifacts(args);
		}
		if (program === "unzip" && state.artifacts)
			return original.exec(program, args, options);
		if (
			program !== gh ||
			args[0] !== "api" ||
			options.env.HOME !== sources.home
		) {
			state.unexpected.push({ program, args });
			throw Error("unexpected external process");
		}
		assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
		assert.deepEqual(args.slice(1, 3), ["--hostname", "github.com"]);
		const path = args.at(-1);
		if (args[4] === "GET") {
			if (path.endsWith("/logs")) {
				if (!state.logs) return state.log;
				assert(state.logs.has(path));
				return state.logs.get(path);
			}
			return JSON.stringify(read(path));
		}
		assert.equal(args[4], "POST");
		state.posts.push(args);
		if (path === prefix + "workflows/deploy-preview.yml/dispatches")
			return dispatchRun(args);
		if (path !== prefix + `runs/${state.id}/cancel`) {
			state.unexpected.push(args);
			throw Error("unexpected write");
		}
		state.onCancel?.();
		const stdout = `HTTP/2.0 ${state.status} Synthetic\r\n\r\n{}`;
		if (state.status !== 202)
			throw Object.assign(Error("native failure"), {
				stdout: state.status ? stdout : "",
			});
		return stdout;
	}
	const mocks = [
		t.mock.method(childProcess, "execFileSync", execute),
		t.mock.method(
			fs,
			"existsSync",
			(path) => path === gh || original.exists(path),
		),
		t.mock.method(os, "userInfo", () => ({ homedir: sources.home })),
		t.mock.method(Date, "now", () => facts.now),
	];
	env.HOME = sources.home;
	env.CODEX_THREAD_ID = thread;
	Object.defineProperty(process, "platform", { value: "darwin" });
	syncBuiltinESMExports();
	t.after(() => {
		Object.defineProperty(process, "platform", original.platform);
		env.HOME = original.home;
		if (original.thread === undefined) delete env.CODEX_THREAD_ID;
		else env.CODEX_THREAD_ID = original.thread;
		for (const mock of mocks) mock.mock.restore();
		syncBuiltinESMExports();
		assert.deepEqual(state.unexpected, []);
	});
	const submit = (stem = steps[0]) =>
		runP3(["submit", stem, ...(stem.startsWith("deploy") ? [bytes] : [])]);
	const cancel = (id = state.id) => runP3(["cancel", String(id)]);
	const reconcile = (id = state.id) => runP3(["reconcile", String(id)]);
	const reserve = async (stem = steps[0]) => {
		assert.equal(await f.call(command(stem)), null);
		assert(existsSync(join(dir, stem + ".intent")));
	};
	return { ...f, state, revoke, finish, reserve, submit, cancel, reconcile };
}

test("the native submitter exclusively owns its response and checks the dispatch again at POST", async (t) => {
	const f = nativeCaller(t);
	const { state, dir } = f;
	await assert.rejects(f.submit());
	await f.reserve();
	const attempts = await Promise.allSettled([f.submit(), f.submit()]);
	assert.deepEqual(attempts.map((row) => row.status).sort(), [
		"fulfilled",
		"rejected",
	]);
	assert.deepEqual(attempts.find((row) => row.status === "fulfilled").value, {
		id: 9001,
		submission: "received",
	});
	assert.equal(readFileSync(join(dir, steps[0] + ".run"), "utf8"), "9001\n");
	assert.equal(state.posts.length, 1);
	assert.deepEqual(state.posts[0], [
		"api",
		"--hostname",
		"github.com",
		"--method",
		"POST",
		"-H",
		"X-GitHub-Api-Version: 2026-03-10",
		"-f",
		"ref=main",
		"-f",
		"inputs[slot]=p3",
		"-f",
		"inputs[command]=check-input-source",
		"-f",
		"inputs[branch]=main",
		"-f",
		`inputs[source_sha]=${source}`,
		`repos/${repo}/actions/workflows/deploy-preview.yml/dispatches`,
	]);
	denied(await f.call(`${entry} cancel 9001`));
	assert.equal((await f.reconcile()).current.status, "in_progress");
	assert.equal(state.posts.length, 1);
	f.finish("success");
	f.facts.now += 120_000;
	await f.reserve(steps[1]);
	f.revoke();
	await assert.rejects(f.submit(steps[1]));
	assert.equal(state.posts.length, 1);
});

for (const change of [
	"revoked",
	"expired",
	"task expired",
	"wrong main",
	"wrong thread",
	"actor changed",
	"lost Orca",
	"lost GitHub",
	"expired at POST",
	"permit changed at POST",
	"revoked at POST",
	"interrupted",
]) {
	test(`no submit after PreToolUse when ${change}`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		const { facts, state, dir } = f;
		if (change === "revoked") f.revoke();
		if (change === "expired") facts.now += 86_400_000;
		if (change === "task expired")
			facts.dispatch.expires_at = new Date(facts.now).toISOString();
		if (change === "wrong main") facts.branch.commit.sha = reviewed;
		if (change === "wrong thread") process.env.CODEX_THREAD_ID = turn;
		if (change === "actor changed")
			state.additional = new Map([["user", { id: 10 }]]);
		if (change === "lost Orca")
			state.onOrca = () => {
				throw Error("unavailable");
			};
		if (change === "lost GitHub")
			state.onRead = () => {
				throw Error("unavailable");
			};
		const ticket = join(dir, `submit.${steps[0]}`);
		if (change === "expired at POST")
			state.onOrca = () => {
				if (existsSync(ticket)) facts.now = cutoff;
			};
		if (change === "permit changed at POST")
			state.onRead = () => {
				if (existsSync(ticket)) facts.check.conclusion = "failure";
			};
		if (change === "revoked at POST")
			state.onOrca = () => {
				if (existsSync(ticket)) f.revoke();
			};
		if (change === "interrupted") writeFileSync(ticket, "");
		await assert.rejects(f.submit());
		assert.equal(state.posts.length, 0);
		assert(!existsSync(join(dir, steps[0] + ".run")));
		denied(await f.call(command(steps[0])));
	});
}

test("withdrawal during dispatch automatically cancels just the native number and 202 still requires reconciliation", async (t) => {
	const f = nativeCaller(t);
	const { state } = f;
	await f.reserve();
	state.onSubmit = f.revoke;
	const accepted = await f.submit();
	assert.equal(accepted.cancellation, "accepted");
	assert.equal(accepted.terminal, false);
	assert.deepEqual(state.posts[1], [
		"api",
		"--hostname",
		"github.com",
		"--method",
		"POST",
		"-H",
		"X-GitHub-Api-Version: 2026-03-10",
		"--include",
		`repos/${repo}/actions/runs/9001/cancel`,
	]);
	assert.equal(state.posts.length, 2);
	f.finish("cancelled");
	const result = await f.reconcile();
	assert.equal(result.original, "cancelled");
	assert.equal(result.terminal, true);
	assert.equal(result.billing, "unknown");
	assert.equal(result.helm, "unknown");
	assert.equal(state.posts.length, 2);
	denied(await f.call(command(steps[1])));
});

for (const status of [202, 409, 403, 0]) {
	test(`cancel HTTP ${status || "lost"} is single-use under races, then only reads the original attempt`, async (t) => {
		const f = nativeCaller(t);
		const { state } = f;
		await f.reserve();
		await f.submit();
		f.revoke();
		f.facts.now = cutoff + 86400000;
		state.status = status;
		assert.equal(await f.call(`${entry} cancel 9001`), null);
		const both = await Promise.all([f.cancel(), f.cancel()]);
		const outcome = {
			202: "accepted",
			409: "conflict",
			403: "refused",
			0: "unknown",
		}[status];
		assert(both.every((row) => row.cancellation === outcome && !row.terminal));
		f.finish(status === 202 ? "cancelled" : "success");
		const result = await f.cancel();
		assert(result.terminal);
		assert.equal(result.original, state.first.conclusion);
		assert.equal(result.cancellation, outcome);
		assert.equal(state.posts.length, 2);
	});
}

function asIssuer(f) {
	const place = f.facts.issuer;
	const env = process.env;
	const switchTo = (id, native) => {
		f.facts.actor = id;
		env.CODEX_THREAD_ID = native;
	};
	switchTo(creator, issuerThread);
	const hook = (text, extra = {}) =>
		handle(
			{ ...payload(text), session_id: issuerThread, ...extra },
			{
				dir: join(f.sources.home, "isolated"),
				queued: [],
			},
		);
	return { place, hook, switchTo };
}

async function stoppedWorker(t) {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	const [formerWorker] = f.facts.workers;
	f.revoke();
	f.facts.places = [];
	return { ...f, formerWorker, ...asIssuer(f) };
}

test("the original active roles use independent compact and full views at the real hook and CLI", async (t) => {
	const f = nativeCaller(t);
	const { state, facts } = f;
	const views = () =>
		state.requests
			.filter(({ args }) => args[1] === "worker-show")
			.map(({ args }) => (args.includes("--full") ? "full" : "compact"));
	const hook = (text) =>
		handle(payload(text), {
			dir: join(f.sources.home, "isolated"),
			queued: [],
		});
	assert.equal(await hook(command(steps[0])), null);
	assert.deepEqual(new Set(views()), new Set(["compact"]));
	assert.deepEqual(await f.submit(), { id: 9001, submission: "received" });
	assert.equal(views().at(-1), "full");
	assert.equal(await hook(`${entry} reconcile 9001`), null);
	denied(await hook(`${entry} cancel 9001`));
	assert.equal((await f.reconcile()).current.status, "in_progress");
	facts.tasks[0].status = "stopped";
	await assert.rejects(f.reconcile());
	facts.tasks[0].status = "dispatched";
	const issuer = asIssuer(f);
	assert.equal(await issuer.hook(`${entry} reconcile 9001`), null);
	denied(await issuer.hook(`${entry} cancel 9001`));
	assert.equal((await f.reconcile()).current.status, "in_progress");
	await assert.rejects(f.cancel());
	assert.equal(state.posts.length, 1);
	assert(!Object.hasOwn(facts.compact, "host"));
	assert(!Object.hasOwn(facts.compact, "outcome"));
	assert(!Object.hasOwn(facts.full, "host"));
});

test("pathless issuer reaches the registered guard for the stopped worker's original number only", async (t) => {
	const f = await stoppedWorker(t);
	denied(await f.hook(command(steps[1])));
	denied(await f.hook(`${entry} cancel 9001`, { session_id: thread }));
	denied(await f.hook(`${entry} cancel 9002`));
	assert.equal(await f.hook(`${entry} cancel 9001`), null);
	assert.equal(await f.hook(`${entry} reconcile 9001`), null);
	assert.equal(f.state.posts.length, 1);
});

test("pathless issuer cancels once and independently reconciles after the worker has stopped", async (t) => {
	const f = await stoppedWorker(t);
	const start = f.state.requests.length;
	assert.equal((await f.reconcile()).current.status, "in_progress");
	assert.equal(f.state.posts.length, 1);
	const first = await f.cancel();
	assert.equal(first.cancellation, "accepted");
	assert.equal(first.terminal, false);
	assert.equal(
		f.state.posts[1].at(-1),
		`repos/${repo}/actions/runs/9001/cancel`,
	);
	assert.equal((await f.cancel()).cancellation, "accepted");
	f.finish("cancelled");
	const result = await f.reconcile();
	assert.equal(result.original, "cancelled");
	assert.equal(result.terminal, true);
	assert.equal(result.billing, "unknown");
	assert.equal(f.state.posts.length, 2);
	const reads = f.state.requests.slice(start).map(({ args }) => args);
	assert(!reads.some((args) => args[1] === "worker-list"));
	assert(
		!reads.some((args) => args[1] === "task-list" && args.includes("--status")),
	);
	const details = reads.filter((args) => args[1] === "worker-show");
	assert(details.length > 1);
	for (const args of details)
		assert.deepEqual(args.slice(2, -3), ["--dispatch", dispatch.id, "--full"]);
	denied(await f.hook(command(steps[1])));
	await assert.rejects(f.submit(steps[1]));
	assert.equal(f.state.posts.length, 2);
});

test("the stopped assignment requires its own full local projection, dispatch and unique task", async (t) => {
	const f = await stoppedWorker(t);
	const { facts, state } = f;
	const { full } = facts;
	const { projection, dispatch: record } = full;
	const [task] = facts.tasks;
	const reject = async () => {
		await assert.rejects(f.reconcile());
		await assert.rejects(f.cancel());
		assert(!existsSync(join(f.dir, "cancel.9001.intent")));
	};
	for (const [row, key, value] of [
		[facts, "full", undefined],
		[full, "projection", undefined],
		[full, "dispatch", undefined],
		[full, "host", "remote"],
		[projection, "host", undefined],
		[projection.host, "id", undefined],
		[projection.host, "kind", undefined],
		[projection.host, "kind", "remote"],
		[projection, "runId", "run_bbbb"],
		[projection, "workspace", undefined],
		[projection.workspace, "id", "repo::/different"],
		[projection.workspace, "id", `other::${process.cwd()}`],
		[record, "runId", "run_bbbb"],
		[record, "taskId", "task_bbbb"],
		[record, "id", "ctx_bbbb"],
		[record, "assigneeHandle", undefined],
		[record, "hostScope", undefined],
		[record.hostScope, "kind", "remote"],
		[record.hostScope, "hostId", "remote"],
		[record, "status", "dispatched"],
		[record, "assigneeOrcaSessionId", turn],
		[record, "creatorOrcaSessionId", turn],
		[facts.dispatch, "host_scope", undefined],
		[facts.dispatch, "host_scope", '{"kind":"remote","hostId":"local"}'],
		[facts.dispatch, "capability_revoked_at", undefined],
		[facts, "taskCursor", "more"],
		[facts, "taskTruncated", true],
		[facts, "taskWarnings", ["incomplete"]],
		[task, "status", "dispatched"],
		[task, "status", undefined],
		[task, "runId", "run_bbbb"],
		[task, "dispatchId", "ctx_bbbb"],
	]) {
		const saved = Object.getOwnPropertyDescriptor(row, key);
		if (value === undefined) delete row[key];
		else row[key] = value;
		await reject();
		if (saved) Object.defineProperty(row, key, saved);
		else delete row[key];
	}
	// Neither a surviving list row nor the former top-level shape may fill
	// in a missing projection. A stop alone is not positive withdrawal.
	facts.full = {
		runId: dispatch.run_id,
		taskId: dispatch.task_id,
		dispatchId: dispatch.id,
		workspace,
		terminal,
		host: "local",
	};
	facts.workers = [f.formerWorker];
	await reject();
	facts.full = full;
	facts.workers = [];
	facts.dispatch.capability_revoked_at = null;
	denied(await f.hook(`${entry} cancel 9001`));
	await assert.rejects(f.cancel());
	assert.equal((await f.reconcile()).current.status, "in_progress");
	assert.equal(state.posts.length, 1);
});

test("both local native records must still exist even when the worker is the caller", async (t) => {
	const f = nativeCaller(t);
	const { db } = f;
	const read = db.prepare(
		"SELECT * FROM agent_session_records WHERE session_id=?",
	);
	const restore = db.prepare("INSERT INTO agent_session_records VALUES(?,?,?)");
	const remove = db.prepare(
		"DELETE FROM agent_session_records WHERE session_id=?",
	);
	const changeHost = db.prepare(
		"UPDATE agent_session_records SET record_json=json_set(record_json,'$.location.executionHostId',?) WHERE session_id=?",
	);
	const reject = async () => {
		denied(await f.call(`${entry} cancel 9001`));
		await assert.rejects(f.cancel());
		await assert.rejects(f.reconcile());
	};
	for (const id of [creator, chat]) {
		changeHost.run("remote", id);
		denied(await f.call(command(steps[0])));
		changeHost.run("local", id);
	}
	await f.reserve();
	await f.submit();
	f.revoke();
	for (const id of [creator, chat]) {
		const row = read.get(id);
		remove.run(id);
		await reject();
		restore.run(id, row.adopted_native_id, row.record_json);
		for (const host of [null, "remote"]) {
			changeHost.run(host, id);
			await reject();
		}
		changeHost.run("local", id);
	}
	assert(!existsSync(join(f.dir, "cancel.9001.intent")));
	assert.equal((await f.cancel()).cancellation, "accepted");
	assert.equal((await f.reconcile()).current.status, "in_progress");
	assert.equal(f.state.posts.length, 2);
});

test("the issuer cannot reserve, use the worker's reservation or cancel before withdrawal", async (t) => {
	const f = nativeCaller(t);
	const { hook, switchTo } = asIssuer(f);
	denied(await hook(command(steps[0])));
	assert(!existsSync(f.dir));
	switchTo(chat, thread);
	await f.reserve();
	switchTo(creator, issuerThread);
	await assert.rejects(f.submit());
	assert(!existsSync(join(f.dir, "submit." + steps[0])));
	assert.equal(f.state.posts.length, 0);
	switchTo(chat, thread);
	assert.equal((await f.submit()).id, 9001);
	switchTo(creator, issuerThread);
	denied(await hook(`${entry} cancel 9001`));
	await assert.rejects(f.cancel());
	assert.equal(f.state.posts.length, 1);
	switchTo(chat, thread);
	f.revoke();
	assert.equal(await f.call(`${entry} cancel 9001`), null);
	assert.equal((await f.cancel()).cancellation, "accepted");
	switchTo(creator, issuerThread);
	assert.equal((await f.cancel()).cancellation, "accepted");
	assert.equal(f.state.posts.length, 2);
});

test("pathless issuer needs both independent unique native bindings and the exact task and dispatch", async (t) => {
	const f = await stoppedWorker(t);
	const { facts, place, db } = f;
	const rejectBoth = async () => {
		await assert.rejects(f.cancel());
		await assert.rejects(f.reconcile());
		assert(!existsSync(join(f.dir, "cancel.9001.intent")));
	};
	for (const [obj, key, value] of [
		[facts, "actor", turn],
		[facts, "callerLive", false],
		[place, "state", "idle"],
		[place, "worktreeId", workspace],
		[place, "paneKey", `structured-agent-session-${chat}:pane`],
		[place, "agent", "other"],
		[place, "hostId", "remote"],
		[facts.full.projection.workspace, "id", place.worktreeId],
		[facts.full.projection, "dispatchId", "ctx_4444"],
		[facts.full.projection, "taskId", "task_4444"],
		[facts.full.dispatch, "assigneeHandle", "structworker_4444"],
		[facts.full.projection.host, "id", "remote"],
		[facts.dispatch, "creator_orca_session_id", turn],
		[facts.dispatch, "assignee_orca_session_id", turn],
		[facts.dispatch, "follow_up_of_dispatch_id", "ctx_123"],
		[facts, "tasks", []],
		[facts, "tasks", [...facts.tasks, ...facts.tasks]],
	]) {
		const original = obj[key];
		obj[key] = value;
		await rejectBoth();
		obj[key] = original;
	}
	for (const [id, native] of [
		[creator, issuerThread],
		[chat, thread],
	]) {
		db.prepare(
			"INSERT INTO agent_session_records SELECT ?,adopted_native_id,record_json FROM agent_session_records WHERE session_id=?",
		).run(turn, id);
		denied(await f.hook(`${entry} cancel 9001`));
		await rejectBoth();
		db.prepare("DELETE FROM agent_session_records WHERE session_id=?").run(
			turn,
		);
		const replace = db.prepare(
			"UPDATE agent_session_records SET adopted_native_id=? WHERE session_id=?",
		);
		replace.run(turn, id);
		await rejectBoth();
		replace.run(native, id);
	}
	const move = db.prepare(
		"UPDATE agent_session_records SET record_json=json_set(record_json,'$.location.workspaceId',?) WHERE session_id=?",
	);
	for (const other of ["", "repo::/different"]) {
		place.worktreeId = other;
		move.run(other, creator);
		await rejectBoth();
	}
	assert.equal(f.state.posts.length, 1);
});

test("the original worker's checkout is mandatory even for byte-identical copies and a pathless issuer", async (t) => {
	const f = await stoppedWorker(t);
	const copy = join(f.sources.home, "copy");
	const scripts = "deploy/ack";
	mkdirSync(join(copy, scripts), { recursive: true });
	for (const name of ["p3-release.mjs", "p3-caller.mjs", "p3-cancel.mjs"])
		writeFileSync(join(copy, scripts, name), readFileSync(join(scripts, name)));
	const text = `${entry} cancel 9001`;
	denied(await f.hook(text, { cwd: join(process.cwd(), "tests") }));
	const callback = { ...payload(text), cwd: copy, session_id: issuerThread };
	assert.match(
		await evaluate(callback, { p3Root: copy, p3Sources: f.sources }),
		/releaser/,
	);
	const cwd = t.mock.method(process, "cwd", () => copy);
	await assert.rejects(f.cancel());
	await assert.rejects(f.reconcile());
	cwd.mock.restore();
	await assert.rejects(f.cancel(9002));
	await assert.rejects(f.reconcile(9002));
	assert(!existsSync(join(f.dir, "cancel.9001.intent")));
	assert.equal(f.state.posts.length, 1);
});

for (const [role, id, native] of [
	["issuer", creator, issuerThread],
	["worker", chat, thread],
	["issuer workspace", creator, null],
]) {
	test(`pathless issuer loses cancellation if the ${role} binding changes during the run lookup`, async (t) => {
		const f = await stoppedWorker(t);
		const original = f.place.worktreeId;
		const replace = (value) => {
			if (native)
				f.db
					.prepare(
						"UPDATE agent_session_records SET adopted_native_id=? WHERE session_id=?",
					)
					.run(value, id);
			else {
				f.place.worktreeId = value;
				f.db
					.prepare(
						"UPDATE agent_session_records SET record_json=json_set(record_json,'$.location.workspaceId',?) WHERE session_id=?",
					)
					.run(value, id);
			}
		};
		f.state.onRead = (path) => {
			if (path.endsWith("/runs/9001")) replace(native ? turn : "folder:moved");
		};
		await assert.rejects(f.cancel());
		assert.equal(f.state.posts.length, 1);
		f.state.onRead = undefined;
		replace(native ?? original);
		assert.equal((await f.cancel()).cancellation, "unknown");
		assert.equal((await f.reconcile()).current.status, "in_progress");
		assert.equal(f.state.posts.length, 1);
	});
}

for (const change of [
	"lost full view",
	"foreign projection",
	"task conflict",
	"issuer rebind",
	"changed root",
]) {
	test(`a last-read ${change} leaves the cancellation claim read-only`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		await f.submit();
		f.revoke();
		const { facts, state } = f;
		const setIssuer = f.db.prepare(
			"UPDATE agent_session_records SET adopted_native_id=? WHERE session_id=?",
		);
		let moved;
		state.onRead = (path) => {
			if (!path.endsWith("/runs/9001")) return;
			if (change === "lost full view")
				state.onOrca = (args) => {
					if (args.includes("--full")) throw Error("offline");
				};
			if (change === "foreign projection")
				facts.full.projection.host.kind = "remote";
			if (change === "task conflict") facts.tasks[0].status = "dispatched";
			if (change === "issuer rebind") setIssuer.run(turn, creator);
			if (change === "changed root")
				moved = t.mock.method(process, "cwd", () => f.sources.home);
		};
		await assert.rejects(f.cancel());
		assert(existsSync(join(f.dir, "cancel.9001.intent")));
		assert(!existsSync(join(f.dir, "cancel.9001.result")));
		state.onRead = state.onOrca = undefined;
		facts.full.projection.host.kind = "local";
		facts.tasks[0].status = "stopped";
		setIssuer.run(issuerThread, creator);
		moved?.mock.restore();
		assert.equal((await f.cancel()).cancellation, "unknown");
		assert.equal((await f.reconcile()).current.status, "in_progress");
		assert.equal(state.posts.length, 1);
	});
}

test("a standalone reconciliation cannot write a readback after losing the original full view", async (t) => {
	const f = await stoppedWorker(t);
	const { full } = f.facts;
	f.state.onRead = (path) => {
		if (path.endsWith("/attempts/1")) f.facts.full = undefined;
	};
	await assert.rejects(f.reconcile());
	assert(!fs.readdirSync(f.dir).some((file) => file.startsWith("readback.")));
	f.state.onRead = undefined;
	f.facts.full = full;
	assert.equal((await f.reconcile()).current.status, "in_progress");
	assert.equal(f.state.posts.length, 1);
});

test("a removed permit is checked at protected main but cancellation retains the original reviewed head", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	const original = f.sources.github;
	f.facts.branch.commit.sha = blob;
	const prefix = `repos/${repo}/`;
	f.sources.github = (path) => {
		if (path === prefix + `commits?sha=${blob}&path=${permit}&per_page=2`)
			return [{ sha: blob }, { sha: merge }];
		if (path === prefix + `commits/${blob}`)
			return { sha: blob, files: [{ filename: permit, status: "removed" }] };
		if (
			path === prefix + `commits?sha=${merge}&path=${permit}&per_page=2` ||
			path === prefix + `contents/${permit}?ref=${merge}`
		)
			return original(path.replace(merge, blob));
		return original(path);
	};
	assert.equal(await f.call(`${entry} cancel 9001`), null);
	assert.equal((await f.cancel()).cancellation, "accepted");
	denied(await f.call(command(steps[1])));
	assert.equal(f.state.posts.length, 2);
});

test("neither an intent nor a lost or fabricated number can be used to claim a run or dispatch again", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	f.state.noReceipt = true;
	assert.deepEqual(await f.submit(), {
		stem: steps[0],
		submission: "unconfirmed",
	});
	f.revoke();
	assert.equal((await f.reconcile(steps[0])).submission, "unconfirmed");
	assert(!existsSync(join(f.dir, steps[0] + ".run")));
	await assert.rejects(f.cancel());
	writeFileSync(join(f.dir, steps[0] + ".run"), "9001\n");
	await assert.rejects(f.cancel());
	await assert.rejects(f.submit());
	denied(await f.call(command(steps[1])));
	assert.equal(f.state.posts.length, 1);
});

test("cancel and reconciliation accept only the original task, intent and unique response, even after stop", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.revoke();
	for (const text of [
		"cancel 01",
		"cancel 9001/attempts/1",
		"cancel 9001 --force",
		"cancel 9001 && true",
		"cancel deploy",
		"reconcile ../deploy",
		"submit deploy",
		"cancel 9002",
		"cancel 9001 > result",
		"rerun 9001",
	]) {
		denied(await f.call(`${entry} ${text}`));
	}
	for (const extra of [
		{ agent_type: "releaser" },
		{ agent_type: "reviewer" },
		{ tool_target_is_remote: true },
		{ session_id: turn },
	])
		denied(await f.call(`${entry} cancel 9001`, extra));
	for (const [obj, key, value] of [
		[f.facts, "actor", turn],
		[f.facts, "callerLive", false],
		[f.facts.dispatch, "creator_orca_session_id", turn],
		[f.facts.dispatch, "id", "ctx_aca"],
		[f.facts.dispatch, "retry_of_dispatch_id", "ctx_123"],
		[f.facts.dispatch, "follow_up_of_dispatch_id", "ctx_123"],
		[f.facts.full.projection.workspace, "id", "other"],
		[f.facts, "tasks", []],
		[f.facts, "tasks", [...f.facts.tasks, ...f.facts.tasks]],
		[f.facts.approval, "bindingSha256", digest],
		[f.facts.files[0], "status", "modified"],
	]) {
		const original = obj[key];
		obj[key] = value;
		await assert.rejects(f.cancel());
		obj[key] = original;
	}
	for (const name of [
		steps[0] + ".intent",
		steps[0] + ".run",
		"submit." + steps[0],
		"response." + steps[0],
	]) {
		const file = join(f.dir, name);
		const original = readFileSync(file);
		writeFileSync(file, name.endsWith(".run") ? "9002\n" : "{}");
		await assert.rejects(f.cancel());
		writeFileSync(file, original);
	}
	const other = join(f.dir, "deploy.run");
	writeFileSync(other, "9001\n");
	await assert.rejects(f.cancel());
	rmSync(other);
	symlinkSync(steps[0] + ".run", other);
	await assert.rejects(f.cancel());
	assert.equal(f.state.posts.length, 1);
});

for (const [field, value] of [
	["run_attempt", 2],
	["head_sha", reviewed],
	["actor", { id: 10 }],
	["triggering_actor", { id: 10 }],
	["workflow_id", 10],
	["repository", { full_name: "other/project" }],
	["head_repository", { full_name: "other/project" }],
	["path", ".github/workflows/prepare-preview-images.yml"],
	["event", "workflow_run"],
	["display_title", "deploy-preview | p2 | check-input-source"],
	["display_title", "deploy-preview | p3 | deploy"],
	["head_branch", "dev"],
	["id", 9002],
	["created_at", "2020-01-01T00:00:00Z"],
]) {
	test(`mismatched current ${field}=${JSON.stringify(value)} can never trigger cancellation`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		await f.submit();
		f.revoke();
		const { current } = f.state;
		const old = current[field];
		current[field] = value;
		const outcome = await f.cancel();
		assert.equal(outcome.terminal, false);
		assert.equal(outcome.original, "in_progress");
		current[field] = old;
		await f.cancel();
		assert.equal(f.state.posts.length, 1);
	});
}

test("the attempt can advance after the run-id-only POST, but original jobs and terminal status stay separate", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.revoke();
	const { state } = f;
	state.onCancel = () => {
		f.finish("cancelled");
		Object.assign(state.current, { run_attempt: 2, conclusion: "success" });
		state.jobs.set(9001, {
			total_count: 1,
			jobs: [
				{
					id: 123,
					run_id: 9001,
					run_attempt: 1,
					head_sha: merge,
					name: "write / publish_inputs",
					status: "completed",
					conclusion: "cancelled",
					steps: [
						{
							name: "Check the p3 private main reference",
							status: "completed",
							conclusion: "success",
						},
					],
				},
			],
		});
		state.log = "PREVIEW_INPUT_SOURCE_CHECK_OK slot=p3 run=9001 attempt=1\n";
	};
	const result = await f.cancel();
	assert.equal(result.cancellation, "accepted");
	assert.equal(result.terminal, false);
	assert.deepEqual(result.current, { attempt: 2, status: "success" });
	assert.equal(result.original, "cancelled");
	assert.equal(result.jobs[0].steps[0].status, "success");
	assert.equal(result.sourceCheck, "passed");
	assert(
		!state.requests.some((r) => r.args.at(-1)?.includes("/attempts/2/jobs")),
	);
	state.jobs.get(9001).jobs[0].run_attempt = 2;
	assert.equal((await f.cancel()).jobs, "unknown");
	assert.equal(state.posts.length, 2);
});

for (const lost of [false, true]) {
	test(`p3 original time: matching conclusions with different creation times stay open ${lost ? "after a lost cancel reply" : "on reconcile"}`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		await f.submit();
		const { state } = f;
		const status = lost ? "cancelled" : "success";
		const run = `repos/${repo}/actions/runs/${state.id}`;
		const reads = [];
		f.facts.now += 2_000;
		const finish = () => {
			f.finish(status);
			// Both timestamps pass the submission floor in isolation.
			state.current.created_at = new Date(f.facts.now - 1_000).toISOString();
			state.onRead = (path) => {
				if (path.startsWith(run)) reads.push(path);
			};
		};
		if (lost) {
			f.revoke();
			state.status = 0;
			state.onCancel = finish;
		} else finish();
		const result = lost ? await f.cancel() : await f.reconcile();
		assert.equal(result.cancellation, lost ? "unknown" : "not-requested");
		assert.equal(result.original, status);
		assert.deepEqual(result.current, { attempt: 1, status });
		assert.deepEqual(reads, [
			`${run}/attempts/1`,
			`${run}/attempts/1/jobs?per_page=100`,
			run,
		]);
		assert.equal(result.terminal, false);
		state.current.created_at = state.first.created_at;
		const confirmed = await f.reconcile();
		assert.equal(confirmed.terminal, true);
		assert.equal(confirmed.cancellation, result.cancellation);
		assert.equal(state.posts.length, lost ? 2 : 1);
	});
}

for (const variant of [
	"interrupted",
	"ended",
	"lost attempt",
	"wrong original",
	"lost jobs",
	"lost status",
]) {
	test(`only reconcile on ${variant} without a second cancellation`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		await f.submit();
		f.revoke();
		const { state, dir } = f;
		if (variant === "interrupted")
			writeFileSync(join(dir, "cancel.9001.intent"), "");
		if (variant === "ended") f.finish("success");
		if (variant === "wrong original") state.first.run_attempt = 2;
		if (variant === "lost attempt")
			state.onRead = (path) => {
				if (path.endsWith("/attempts/1")) throw Error("lost");
			};
		if (variant === "lost jobs")
			state.onRead = (path) => {
				if (path.endsWith("jobs?per_page=100")) throw Error("lost");
			};
		if (variant === "lost status")
			state.onCancel = () => {
				state.onRead = (path) => {
					if (path.endsWith("/runs/9001")) throw Error("lost");
				};
			};
		const result = await f.cancel();
		if (variant === "ended") assert(result.terminal);
		else assert(!result.terminal);
		if (variant === "lost jobs") assert.equal(result.jobs, "unknown");
		if (variant === "lost status") assert.equal(result.current, "unknown");
		state.onRead = undefined;
		state.first.run_attempt = 1;
		await f.cancel();
		assert.equal(
			state.posts.length,
			["lost jobs", "lost status"].includes(variant) ? 2 : 1,
		);
	});
}

function selectedParent() {
	return {
		slot: "p3",
		previewSlot: "p3",
		p3Stage: "install",
		previousRun: 50,
		parentRunId: 51,
		parentAttempt: 1,
		branchSha256: createHash("sha256").update("main").digest("hex"),
		browserDeclarationSha256: digest,
		branchTipSha: merge,
		registry: "c".repeat(64),
		mainSha: merge,
		sourceSha: source,
		prepareRunId: 71,
		prepareAttempt: 1,
		prepareOrigin: "dispatched",
		prepareHeadSha: merge,
	};
}

test("readVerified is bound to the original install and selection, old receipts never imply attempt 1", () => {
	const owner = {
		id: 51,
		source,
		browserDeclarationSha256: digest,
		intent: { step: "deploy", namespaceRun: 50, head: merge },
	};
	const parent = selectedParent();
	const artifact = {
		id: 111,
		digest: "sha256:" + digest,
		run: { id: 51, head_sha: merge },
	};
	const reader = {
		readVerified(...args) {
			assert.deepEqual(args, [
				51,
				"preview-parent-source-1",
				"preview-parent-source.json",
			]);
			return { ...artifact, text: JSON.stringify(parent) };
		},
	};
	const read = () => p3Selection(reader, owner);
	assert.equal(read().origin, "dispatched");
	for (const [row, key, value] of [
		[artifact.run, "head_sha", reviewed],
		[artifact.run, "id", 52],
		[artifact, "digest", "bad"],
		[parent, "parentRunId", 52],
		[parent, "parentAttempt", 2],
		[parent, "slot", "p1"],
		[parent, "previewSlot", "p2"],
		[parent, "p3Stage", "ordinary"],
		[parent, "previousRun", 49],
		[parent, "branchSha256", digest],
		[parent, "mainSha", reviewed],
		[parent, "sourceSha", reviewed],
		[parent, "browserDeclarationSha256", "d".repeat(64)],
		[parent, "registry", "unknown"],
		[parent, "prepareHeadSha", undefined],
		[parent, "prepareOrigin", undefined],
		[parent, "prepareAttempt", undefined],
		[parent, "prepareHeadSha", merge.toUpperCase()],
		[parent, "prepareAttempt", 2],
		[parent, "prepareRunId", 51],
		[parent, "prepareAttempt", 0],
		[parent, "prepareOrigin", "new"],
		[parent, "prepareRunId", 0],
	]) {
		const old = row[key];
		row[key] = value;
		assert.throws(read, key);
		row[key] = old;
	}
	parent.prepareOrigin = "reused";
	parent.prepareAttempt = 4;
	assert.equal(read().attempt, 4);
	for (const key of ["prepareAttempt", "prepareOrigin", "prepareHeadSha"])
		delete parent[key];
	assert.equal(read().origin, "unknown");
	assert.equal(read().attempt, undefined);
	assert.equal(
		p3Selection({ readVerified: () => undefined }, owner),
		undefined,
	);
});

// Use real ZIP bytes, the production artifact reader and Prepare plan, with
// only the external API boundary replaced by the isolated fixture.
async function installFixture(t) {
	const x = p3Release(t);
	const now = t.mock.method(Date, "now", () => start);
	try {
		await x.select();
	} finally {
		now.mock.restore();
	}
	const parent = JSON.parse(readFileSync(x.parentFile));
	assert.equal(x.dispatches.length, 1);
	const selection = {
		...parent,
		prepareAttempt: 1,
		prepareHeadSha: x.prepare.head_sha,
		prepareOrigin: "dispatched",
	};
	assert.deepEqual(selection, selectedParent());
	const [artifact] = x.artifacts({ id: 51 }, [
		["preview-parent-source-1", "preview-parent-source.json", selection],
	]);
	const archives = new Map();
	for (const entry of [artifact, ...x.prepareArtifacts, ...x.mirrorArtifacts]) {
		const { file, value } = x.files.get(entry.id);
		writeFileSync(join(x.env.RUNNER_TEMP, file), JSON.stringify(value));
		const zip = childProcess.execFileSync("zip", ["-q", "-", file], {
			cwd: x.env.RUNNER_TEMP,
		});
		entry.size_in_bytes = zip.length;
		entry.digest = "sha256:" + createHash("sha256").update(zip).digest("hex");
		archives.set(entry.id, zip);
	}
	const f = nativeCaller(t);
	const { state } = f;
	state.id = 51;
	state.additional = new Map();
	for (const [path, value] of x.replies) {
		if (
			path.startsWith("actions/workflows/") ||
			/^actions\/runs\/(71|81)\b/.test(path)
		)
			state.additional.set(
				`repos/${repo}/${path}`,
				Array.isArray(value) ? value[0] : value,
			);
	}
	state.artifacts = (args) => {
		const path = args.at(-1).slice(repo.length + 7);
		const zip = /^actions\/artifacts\/(\d+)\/zip$/.exec(path);
		if (zip) return archives.get(Number(zip[1]));
		const named =
			/^actions\/runs\/(\d+)\/artifacts\?name=(.+)&per_page=2$/.exec(path);
		let result;
		if (named) {
			const entries = x.replies.get(
				`actions/runs/${named[1]}/artifacts?per_page=100`,
			)[0].artifacts;
			const artifacts = entries.filter((item) => item.name === named[2]);
			result = { artifacts, total_count: artifacts.length };
		} else if (path.startsWith("actions/workflows/62/runs?")) {
			result = [{ workflow_runs: x.mirrors, total_count: x.mirrors.length }];
		} else result = x.actions.api(path, args.includes("--paginate"));
		return Buffer.from(JSON.stringify(result));
	};
	await f.reserve();
	f.complete(steps[0], 49);
	await f.reserve(steps[1]);
	f.complete(steps[1], 50);
	await f.reserve("deploy");
	assert.deepEqual(await f.submit("deploy"), {
		id: 51,
		submission: "received",
	});
	assert(state.posts[0].includes(`inputs[browser_declaration]=${bytes}`));
	f.revoke();
	f.finish("cancelled");
	return { f, x, artifact, archives };
}

test("the original install reads its verified parent, twelve Prepare items and automatic Mirror separately", async (t) => {
	const { f, x, artifact, archives } = await installFixture(t);
	const { state } = f;
	const jobs = [
		["prepare", "Freeze parent source", "success"],
		["write / publish_inputs", "Publish selected preview inputs", "success"],
		["write / ensure_images", "Ensure admitted preview images", "success"],
		["write / apply", "Apply preview command", "cancelled"],
	].map(([name, operation, conclusion], index) => ({
		id: 800 + index,
		name,
		head_sha: merge,
		run_id: 51,
		run_attempt: 1,
		status: "completed",
		conclusion,
		steps: [{ name: operation, status: "completed", conclusion }],
	}));
	state.jobs.set(51, { total_count: jobs.length, jobs });
	state.log = JSON.stringify({
		slot: "p3",
		command: "deploy",
		passed: false,
		executor: { dispatchSha: merge, sha: merge, relation: "dispatch" },
		sourceSha: source,
		revision: 2,
		p3: {
			stage: "install",
			previousRun: 50,
			run: 51,
			attempt: 1,
			configuration: digest,
		},
	});
	const result = await f.cancel();
	assert.equal(result.terminal, true);
	assert.equal(result.cancellation, "not-sent");
	assert.equal(result.jobs.length, 4);
	assert.equal(result.jobs[3].steps[0].status, "cancelled");
	assert.deepEqual(result.writerReported, {
		revision: 2,
		passed: false,
		stage: "install",
	});
	assert.equal(result.helm, "unknown");
	assert.equal(result.model, "unknown");
	assert.equal(result.prepare.origin, "dispatched");
	assert.equal(result.prepare.id, 71);
	assert.equal(result.prepare.plan, "verified");
	assert.equal(result.prepare.jobs.length, 12);
	assert.equal(result.prepare.images.length, 10);
	assert(result.prepare.images.every((row) => row.status === "published"));
	assert.equal(result.mirror.id, 81);
	assert.equal(result.mirror.images.length, 10);
	assert.equal(
		result.mirror.images.filter((row) => row.status === "copied").length,
		5,
	);
	assert.equal(
		result.mirror.images.filter((row) => row.status === "present").length,
		5,
	);
	state.log = state.log.replace('"previousRun":50', '"previousRun":49');
	x.mirrorJob.name = "mirror preview 71 attempt 2";
	const changed = await f.reconcile();
	assert.equal(changed.writerReported, undefined);
	assert.equal(changed.mirror, "unknown");
	x.mirrorJob.name = "mirror preview 71 attempt 1";
	const target = x.prepareArtifacts.find(
		(entry) => entry.name === "preview-registry-target-1",
	);
	target.digest = "sha256:" + "f".repeat(64);
	const noPlan = await f.reconcile();
	assert.equal(noPlan.prepare.plan, "unknown");
	assert.equal(noPlan.mirror.images, "unknown");
	x.prepare.status = "in_progress";
	x.prepare.conclusion = null;
	const running = await f.reconcile();
	assert.equal(running.prepare.status, "in_progress");
	assert.equal(running.mirror, "unknown");
	x.prepare.run_attempt = 2;
	assert.equal((await f.reconcile()).prepare, "unknown");
	x.prepare.run_attempt = 1;
	archives.set(artifact.id, Buffer.from("not the original archive"));
	assert.equal((await f.reconcile()).prepare, "unknown");
	assert.equal(state.posts.length, 1);
});

test("the registered hook and production caller bind a recovery response, not the preceding id in the stem", async (t) => {
	const f = nativeCaller(t, failedCheck(t));
	const { state, dir } = f;
	state.id = recoveredRun;
	const hook = (text) =>
		handle(payload(text), {
			dir: join(f.sources.home, "isolated"),
			queued: [],
		});
	assert.equal(await hook(resume), null);
	assert.deepEqual(await f.submit(recovery), {
		id: recoveredRun,
		submission: "received",
	});
	assert.equal(
		readFileSync(join(dir, recovery + ".run"), "utf8"),
		`${recoveredRun}\n`,
	);
	f.revoke();
	denied(await hook(`${entry} cancel ${failedRun}`));
	await assert.rejects(f.cancel(failedRun));
	assert.equal(await hook(`${entry} cancel ${recoveredRun}`), null);
	assert.equal((await f.cancel()).cancellation, "accepted");
	assert.equal(
		state.posts[1].at(-1),
		`repos/${repo}/actions/runs/${recoveredRun}/cancel`,
	);
	assert.equal(
		readFileSync(join(dir, "check-input-source.intent"), "utf8"),
		f.original,
	);
	assert.equal(state.posts.length, 2);
});

const historicalHead = "61dfb4b85b0feb7b36d59202103a3cf1ffde0da0";
const prepared = 51381248649;

function historicalPairs(t) {
	const f = failedCheck(t);
	const { facts, dir } = f;
	const originals = new Map();
	facts.branch.commit.sha = historicalHead;
	facts.now = Date.parse("2026-12-23T16:02:00Z");
	for (const [step, stem, id] of [
		[steps[0], recovery, 51377977567],
		[steps[1], steps[1], prepared],
	]) {
		const intent = {
			step,
			...(step === steps[0] && { previousRun: failedRun, previousAttempt: 1 }),
			merge: firstHead,
			head: historicalHead,
			actorDigest: JSON.parse(f.original).actorDigest,
			at: facts.now,
		};
		const path = join(dir, stem + ".intent");
		writeFileSync(path, JSON.stringify(intent));
		f.finish(step, id, true);
		f.github.log = markerLine.replace(String(recoveredRun), "51377977567");
	}
	for (const name of fs.readdirSync(dir))
		originals.set(name, readFileSync(join(dir, name)));
	assert.equal(originals.size, 6);
	return { ...f, originals };
}

test("the three historical pairs retain their own attempts, heads and old permit without authorizing the next window", async (t) => {
	const f = historicalPairs(t);
	const { facts, dir, originals } = f;
	facts.branch.commit.sha = reviewed;
	const before = facts.now;
	facts.now = cutoff;
	denied(await f.call(command("deploy")));
	facts.now = before;
	facts.history.unshift({ sha: blob });
	denied(await f.call(command("deploy")));
	facts.history.shift();
	const run = facts.runs[0];
	for (const key of ["head_sha", "run_attempt"]) {
		const old = run[key];
		run[key] = key === "head_sha" ? blob : 2;
		denied(await f.call(command("deploy")));
		run[key] = old;
	}
	assert.equal(await f.call(command("deploy")), null);
	for (const [name, bytes] of originals)
		assert.deepEqual(readFileSync(join(dir, name)), bytes);
});

// Drive both registered handle() and runP3 through the same native process
// boundary. Only the public responses and the two original private logs are
// synthetic. Neither entry receives a grant or an identity from its arguments.
const remainingPath = ".github/p3-remaining-6045.json";
const remainingPrograms = [
	"deploy/ack/p3-release.mjs",
	"deploy/ack/p3-caller.mjs",
	"deploy/ack/p3-cancel.mjs",
	"deploy/ack/preview-p3-scope.ts",
	"deploy/ack/preview-p3-sequence.ts",
	"deploy/ack/preview-ordinary-diff.ts",
];
const namespaceUid = "70707070-7070-4070-8070-707070707070";
function remainingInstall(t, change, now, fixture = reviewedP3Fixture) {
	const f = nativeCaller(t, historicalPairs(t));
	const { facts, sources, state, originals, dir } = f;
	const review = fixture({
		bindingSha256: dispatchFingerprint(facts.dispatch, thread, workspace),
		namespaceUid,
		now,
		change,
	});
	facts.now = review.now;
	facts.branch = review.responses.get("branches/main");
	facts.history = review.responses.get(
		`commits?sha=${review.executorSha}&path=${permit}&per_page=2`,
	);
	state.id = prepared + 10;
	const jobPage = sourceJobs(facts.runs[0]);
	for (const job of jobPage.jobs) job.id += 200000000;
	const publish = jobPage.jobs[6];
	publish.steps[3].conclusion = "success";
	publish.steps[4].conclusion = "skipped";
	const apply = jobPage.jobs[8];
	apply.conclusion = "success";
	apply.steps = [
		{
			name: "Apply preview command",
			number: 6,
			status: "completed",
			conclusion: "success",
		},
	];
	state.attempts.set(prepared, f.attempts.get(prepared));
	state.jobs.set(prepared, jobPage);
	const prefix = `repos/${repo}/`;
	const log = `${prefix}actions/jobs/${apply.id}/logs`;
	state.artifacts = (args) => {
		if (
			args.at(-1) !==
			`${prefix}actions/runs/${state.id}/artifacts?name=preview-parent-source-1&per_page=2`
		) {
			state.unexpected.push(args);
			throw Error("unexpected artifact");
		}
		return Buffer.from('{"total_count":0,"artifacts":[]}');
	};
	const result = {
		slot: "p3",
		command: steps[1],
		passed: true,
		executor: {
			dispatchSha: historicalHead,
			sha: historicalHead,
			relation: "dispatch",
		},
		state: "namespace-prepared",
		namespace: "agent-infra-preview-p3",
		namespaceUid,
		sourceSha: source,
	};
	state.logs = new Map([
		[`${prefix}actions/jobs/${f.github.newJobs.jobs[6].id}/logs`, f.github.log],
		[log, `2026-12-23T16:05:55.0000000Z ${JSON.stringify(result)}\n`],
	]);
	const prior = sources.github;
	const files = new Map(
		remainingPrograms.map((path) => [
			`contents/${path}?ref=${review.executorSha}`,
			{
				path,
				type: "file",
				encoding: "base64",
				content: readFileSync(path, "base64"),
			},
		]),
	);
	sources.github = (route) => {
		const path = route.slice(prefix.length);
		if (review.responses.has(path)) return review.get(path);
		if (files.has(path)) return files.get(path);
		return prior(route);
	};
	const hook = (text, session = thread) =>
		handle(
			{ ...payload(text), session_id: session },
			{
				dir: join(sources.home, "isolated"),
				queued: [],
			},
		);
	const reserve = () => hook(command("deploy"));
	const submit = (stem = "deploy") => f.submit(stem);
	const untouched = () => {
		for (const [name, data] of originals)
			assert.deepEqual(readFileSync(join(dir, name)), data);
	};
	const noNew = () => {
		assert.deepEqual(new Set(fs.readdirSync(dir)), new Set(originals.keys()));
		untouched();
		assert.equal(state.posts.length, 0);
	};
	return {
		...f,
		review,
		files,
		hook,
		reserve,
		submit,
		prefix,
		log,
		result,
		publish,
		apply,
		untouched,
		noNew,
	};
}

// First create the reservation with the old hook. Preserve its six originals,
// the reservation and the unfilled exclusive claim throughout the handoff.
// Only the synthetic filesystem clock for that inode is translated.
async function stoppedInstall(t, execution, completed = true) {
	return handoffNetwork(await stoppedOriginals(t, execution), completed);
}

async function stoppedOriginals(t, execution) {
	const f = remainingInstall(t, undefined, undefined, reservedMeasurement);
	const { dir, originals } = f;
	assert.equal(await f.reserve(), null);
	const old = f.review;
	const path = join(dir, "submit.deploy");
	const anchorFile = dir + "-first-anchor.json";
	const anchor = {
		uid: "item-synthetic",
		owner: "owner",
		after: "e700",
		version: 31,
	};
	writeFileSync(anchorFile, JSON.stringify(anchor) + "\n", {
		flag: "wx",
		mode: 0o600,
	});
	writeFileSync(path, "", { flag: "wx", mode: 0o600 });
	for (const name of ["deploy.intent", "submit.deploy"])
		originals.set(name, readFileSync(join(dir, name)));
	const stat = fs.fstatSync;
	const before = fs.lstatSync(path, { bigint: true });
	const fixed = fs.lstatSync(anchorFile, { bigint: true });
	const mock = t.mock.method(fs, "fstatSync", (fd, opts) => {
		const file = stat(fd, opts);
		if (
			file.dev === fixed.dev &&
			file.ino === fixed.ino &&
			file.ctimeNs === fixed.ctimeNs
		)
			file.birthtimeMs = file.ctimeMs = file.mtimeMs = 1798500666324n;
		if (
			file.dev === before.dev &&
			file.ino === before.ino &&
			file.ctimeNs === before.ctimeNs
		) {
			file.birthtimeMs = 1798500666323n;
			file.birthtimeNs = file.mtimeNs = 1798500666323247000n;
		}
		return file;
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
	await assert.rejects(f.submit());
	assert.deepEqual(await f.reconcile("deploy"), {
		stem: "deploy",
		submission: "unconfirmed",
	});
	f.noNew();
	const review = firstSubmissionFixture({
		bindingSha256: old.record.bindingSha256,
		namespaceUid,
		execution,
	});
	const scope = readReviewedP3Scope(
		review.get,
		review.executorSha,
		"deploy",
		review.now,
	);
	return { f, review, scope, anchorFile };
}

function handoffNetwork({ f, review, scope, anchorFile }, completed, sealed) {
	const { dir, state, sources, facts, review: old } = f;
	const network = networkReceipt(review, scope, undefined, false, sealed, {
		beforeSubmit: true,
	});
	const fence = dir + "-first-network";
	mkdirSync(fence, { mode: 0o700 });
	const group = {
		measurement: scope.measurement.executorSha,
		executorSha: scope.executorSha,
		reviewId: scope.reviewId,
		reservedAt: scope.measurement.reservedAt,
	};
	const { observedAt, expiresAt } = network.record;
	const save = (name, value) =>
		writeFileSync(join(fence, name), JSON.stringify(value) + "\n", {
			flag: "wx",
			mode: 0o600,
		});
	save("group", group);
	if (completed) save("complete", { ...group, observedAt, expiresAt });
	const grant = {
		...JSON.parse(review.submission.bytes),
		executor: review.executorSha,
		reviewedHead: review.reviewedHead,
		softwareCommentId: 101,
		permitCommentId: network.record.p,
		checkedAt: review.now - 1000,
		until: at(70, 15),
		release: {
			exitCode: 1,
			code: "P3_REQUEST_UNVERIFIED",
			stopped: true,
			preserved: true,
			unsent: true,
			exclusive: true,
			pending: false,
			unknown: false,
			authorize: true,
		},
		installer: {
			pairs: 30,
			sealed: true,
			configurationWritten: true,
			materialSucceeded: true,
			configurationCurrent: true,
			materialCurrent: true,
		},
		supplier: { delivery: 28, retained: true, current: true },
		...network.locked,
	};
	const authority = {
		item: {
			number: 134,
			uid: "item-synthetic",
			version: 32,
			status: "in_progress",
			owner: { botId: "owner" },
			assignee: { kind: "bot", botId: "owner" },
			chat: { kind: "chat", id: creator },
			links: [
				{ kind: "dispatch", ref: "ctx_123", latest: "completed" },
				{ kind: "dispatch", ref: facts.dispatch.id, latest: null },
				{ kind: "url", ref: "https://github.com/" + repo + "/issues/6182" },
			],
			lastEventId: "e701",
			updatedAt: review.now - 500,
		},
		events: [
			{
				id: "e701",
				at: review.now - 500,
				kind: "commented",
				actor: { kind: "bot", botId: "owner", chatId: creator },
				data: { text: JSON.stringify(grant) },
			},
		],
	};
	const comments = [];
	for (const [id, role] of [
		[101, "Software"],
		[grant.permitCommentId, "First-Submit"],
	]) {
		const stamp = new Date(review.mergedAt - 3000)
			.toISOString()
			.replace(".000Z", "Z");
		const comment = {
			id,
			user: { id: 9, type: "User" },
			issue_url:
				"https://api.github.com/repos/" +
				repo +
				"/issues/" +
				review.submission.number,
			html_url:
				"https://github.com/" +
				repo +
				"/pull/" +
				review.submission.number +
				"#issuecomment-" +
				id,
			body: "Synthetic\nP3-" + role + ": PASS " + review.reviewedHead,
			created_at: stamp,
			updated_at: stamp,
		};
		review.responses.set("issues/comments/" + id, comment);
		comments.push(comment);
	}
	for (const [route, response] of review.responses)
		old.responses.set(route, response);
	review.responses = old.responses;
	for (const [route, row] of [...f.files])
		f.files.set(route.replace(old.executorSha, review.executorSha), row);
	// The original checkout is still a historical root for reconciliation.
	const permitRoute = "contents/" + permit + "?ref=" + old.executorSha;
	old.responses.set(permitRoute, sources.github(f.prefix + permitRoute));
	facts.now = review.now;
	facts.branch = review.responses.get("branches/main");
	facts.history = review.responses.get(
		"commits?sha=" + review.executorSha + "&path=" + permit + "&per_page=2",
	);
	const native = sources.orca;
	const handoffs = [];
	sources.orca = (...args) => {
		if (args[0] !== "bot") return native(...args);
		handoffs.push(args);
		assert.deepEqual(args, ["bot", "item", "show", "134", "--after", "e700"]);
		state.beforeEvent?.(handoffs.length);
		authority.events[0].data.text = JSON.stringify(grant);
		return authority;
	};
	state.requests.length = 0;
	return {
		...f,
		review,
		old,
		network,
		authority,
		grant,
		handoffs,
		comments,
		anchorFile,
		fence,
		first: join(dir, "first.deploy"),
	};
}

test("independent measurement interlock requires the same completed installation at each gate", async (t) => {
	const f = await stoppedInstall(t);
	const { fence } = f;
	const file = join(fence, "complete");
	const complete = readFileSync(file);
	const refuse = async () => {
		denied(await f.reserve());
		await assert.rejects(f.submit());
		f.noNew();
	};
	fs.unlinkSync(file);
	await refuse();
	const save = (bytes) =>
		writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
	for (const change of [
		(v) => (v.measurement = f.review.executorSha),
		(v) => v.reservedAt++,
		(v) => (v.executorSha = f.old.executorSha),
		(v) => (v.reviewId += "x"),
		(v) => v.observedAt--,
		(v) => v.expiresAt++,
		(v) => (v.status = "closed"),
	]) {
		const value = JSON.parse(complete);
		change(value);
		save(JSON.stringify(value) + "\n");
		await refuse();
		fs.unlinkSync(file);
	}
	save(complete);
	fs.chmodSync(file, 0o640);
	await refuse();
	fs.chmodSync(file, 0o600);
	const extra = join(fence, "copy");
	fs.linkSync(file, extra);
	await refuse();
	fs.unlinkSync(extra);
	fs.renameSync(file, file + ".saved");
	symlinkSync(file + ".saved", file);
	await refuse();
	fs.unlinkSync(file);
	fs.renameSync(file + ".saved", file);
	assert.equal(await f.reserve(), null);
	const count = f.handoffs.length;
	f.state.beforeEvent = (n) => {
		if (n === count + 2) {
			fs.unlinkSync(file);
			save(complete);
		}
	};
	await assert.rejects(f.submit());
	assert.equal(f.handoffs.length, count + 2);
	f.noNew();
});

test("first receipt: signed permit ID and the complete native 1996-byte boundary precede any POST", async (t) => {
	const original = await stoppedOriginals(t);
	const f = handoffNetwork(original, true);
	const { grant, comments, review, network } = f;
	const use = (a, b, c, size, change) => {
		const next = networkReceipt(
			review,
			original.scope,
			change,
			false,
			undefined,
			{
				beforeSubmit: true,
				permit: b,
				networkId: c,
			},
		);
		for (const [i, id] of [a, b].entries()) {
			review.responses.set("issues/comments/" + id, {
				...comments[i],
				id,
				html_url:
					"https://github.com/" +
					repo +
					"/pull/" +
					review.submission.number +
					"#issuecomment-" +
					id,
			});
		}
		Object.assign(
			grant,
			{ softwareCommentId: a, permitCommentId: b },
			next.locked,
		);
		if (size) {
			assert.equal(JSON.parse(grant.networkEvidence.split("\n")[1]).p, b);
			assert.equal(Buffer.byteLength(JSON.stringify(grant)), size);
		}
		return next;
	};
	const refused = async () => {
		denied(await f.reserve());
		await assert.rejects(f.submit());
		f.noNew();
	};
	const a = 1000000101;
	const b = 1000000102;
	const c = 1000000990;
	use(a, b, c, undefined, (v) => {
		delete v.p;
	});
	await refused();
	use(a, b, c, undefined, (v) => {
		v.p++;
	});
	await refused();
	use(a, b * 10, c, 1997);
	await refused();
	use(1000000000000101, 1000000000000102, 1000000000000990, 2019);
	await refused();
	const correct = use(a, b, c, 1995);
	assert.equal(correct.issue.body.length, 1130);
	assert.equal(await f.reserve(), null);
	f.noNew();
	// Both signatures and the comment text are intact, but the holder
	// handed off a different native comment with the same body.
	grant.permitCommentId = b + 1;
	review.responses.set("issues/comments/" + (b + 1), {
		...comments[1],
		id: b + 1,
		html_url:
			"https://github.com/" +
			repo +
			"/pull/" +
			review.submission.number +
			"#issuecomment-" +
			(b + 1),
	});
	await refused();
	use(a * 10, b, c, 1996);
	assert.equal(network.baseline.route + 1, correct.baseline.route + 1);
	assert.equal(await f.reserve(), null);
	assert.equal((await f.submit()).submission, "received");
	assert.equal(f.state.posts.length, 1);
});

test("first receipt: each native handoff binds the same two fields and the current original before the sole submission", async (t) => {
	const f = await stoppedInstall(t);
	const {
		review,
		network: { locked, baseline, issue },
	} = f;
	const route = baseline.route + 1;
	const { grant } = f;
	const grantBytes = (id, body = locked.networkEvidence) =>
		Buffer.byteLength(
			JSON.stringify({
				...grant,
				softwareCommentId: id,
				permitCommentId: grant.permitCommentId,
				...locked,
				networkEvidenceId: id,
				networkEvidence: body,
			}),
		);
	assert.equal(grantBytes(1000000000, ""), 781);
	assert.equal(Buffer.byteLength(locked.networkEvidence), 1130);
	assert.equal(locked.networkEvidence.split("\n").length, 3);
	assert.equal(JSON.stringify(locked.networkEvidence).length - 2 - 1130, 84);
	assert.equal(grantBytes(1000000000), 1995);
	assert.equal(grantBytes(Number.MAX_SAFE_INTEGER), 2007);
	for (const change of [
		{},
		{ networkEvidenceId: 990 },
		{ networkEvidence: issue.body },
		{ ...locked, networkEvidenceId: 991 },
		{ ...locked, networkEvidence: issue.body + "\n" },
		{ ...locked, networkEvidenceId: "990" },
	]) {
		delete grant.networkEvidenceId;
		delete grant.networkEvidence;
		Object.assign(grant, change);
		denied(await f.reserve());
		await assert.rejects(f.submit());
		f.noNew();
	}
	Object.assign(grant, locked);
	const paths = [];
	const reader = f.sources.github;
	f.sources.github = (key) => {
		paths.push(key);
		return reader(key);
	};
	for (const rows of [
		[],
		[issue, { ...issue, id: 991 }],
		[issue, baseline.row()],
	]) {
		review.responses.set(route, rows);
		denied(await f.reserve());
		await assert.rejects(f.submit());
		f.noNew();
	}
	review.responses.set(route, [issue]);
	const address = "issues/comments/990";
	review.responses.set(address, { ...issue, body: issue.body + " " });
	await assert.rejects(f.submit());
	f.noNew();
	review.responses.set(address, issue);
	paths.length = 0;
	const calls = f.handoffs.length;
	assert.equal(await f.reserve(), null);
	assert.equal((await f.submit()).submission, "received");
	assert.equal(paths.filter((path) => path.endsWith(address)).length, 2);
	assert.equal(f.handoffs.length - calls, 3);
	assert.equal(f.state.posts.length, 1);
	await assert.rejects(f.submit());
	assert.equal(f.state.posts.length, 1);
	f.untouched();
});

test("first delivery: the original hook refuses a stopped claim and the new hook cannot spend it", async (t) => {
	const f = await stoppedInstall(t);
	assert.equal(await f.reserve(), null);
	assert.equal(f.handoffs.length, 1);
	f.noNew();
	const result = await f.submit();
	assert.deepEqual(result, { id: f.state.id, submission: "received" });
	assert.equal(f.handoffs.length, 3);
	assert.equal(f.state.posts.length, 1);
	assert.equal(
		f.state.posts[0].filter((x) => x === "inputs[browser_declaration]=" + bytes)
			.length,
		1,
	);
	assert.equal(Buffer.byteLength(bytes), 457);
	const recorded = JSON.parse(readFileSync(f.first, "utf8"));
	assert.equal(recorded.head, f.review.executorSha);
	assert.equal(recorded.at, f.facts.now);
	assert.equal(f.state.current.head_sha, recorded.head);
	const verdict = JSON.parse(readFileSync(join(f.dir, "response.deploy")));
	assert.equal(
		verdict.submission,
		createHash("sha256").update(readFileSync(f.first)).digest("hex"),
	);
	await assert.rejects(f.submit());
	denied(await f.reserve());
	assert.equal(f.state.posts.length, 1);
	f.untouched();
});

test("first delivery: both entry points reject a restored pre-migration file, old ref or wrong parent before opening", async (t) => {
	const f = await stoppedInstall(t);
	const { responses, reviewedHead, executorSha, submission } = f.review;
	const pair = [reviewedHead, executorSha].map((sha) =>
		responses.get("commits/" + sha),
	);
	const [pr] = responses.get("commits/" + executorSha + "/pulls?per_page=2");
	const reject = async () => {
		denied(await f.reserve());
		await assert.rejects(f.submit());
		f.noNew();
		assert(!existsSync(f.first));
	};
	const release = pair.map((row) =>
		row.files.find((file) => file.filename === "tests/p3-release.test.mjs"),
	);
	const fresh = release[0].sha;
	for (const file of release)
		file.sha = "537f4943ed85a5e0f452c0ad8a7c74e785c55623";
	await reject();
	for (const file of release) file.sha = fresh;
	for (const row of pair) row.parents[0].sha = submission.lastExecution;
	await reject();
	for (const row of pair) row.parents[0].sha = submission.migration;
	const active = pr.head.ref;
	assert.equal(active, "LichKing-2234/dev-6202-r2");
	for (const ref of [
		"LichKing-2234/dev-6199",
		"LichKing-2234/dev-6202",
		"LichKing-2234/dev-6202-r1",
	]) {
		pr.head.ref = ref;
		await reject();
	}
	pr.head.ref = active;
	const time = f.facts.now;
	for (const delta of [0, 1]) {
		f.facts.now = at(70, 15) + delta;
		await reject();
	}
	f.facts.now = time;
	assert.equal(await f.reserve(), null);
	f.noNew();
});

test("first delivery: a working assignment, old failure or forwarded text cannot attest a current handoff", async (t) => {
	const f = await stoppedInstall(t);
	const { authority, grant, comments } = f;
	const deny = async () => {
		denied(await f.reserve());
		await assert.rejects(f.submit());
		f.noNew();
	};
	for (const change of [
		(a) => (a.item.uid = "other"),
		(a) => a.item.number++,
		(a) => a.item.version++,
		(a) => a.item.updatedAt++,
		(a) => (a.item.status = "done"),
		(a) => (a.item.chat.id = chat),
		(a) => (a.item.assignee.kind = "user"),
		(a) => (a.item.assignee.botId = "other"),
		(a) => (a.item.owner.botId = "other"),
		(a) => (a.item.lastEventId = "e702"),
		(a) => (a.item.links[1].ref = "ctx_bbb"),
		(a) => (a.item.links[1].latest = "completed"),
		(a) => delete a.item.links[1].latest,
		(a) => (a.item.links[0].latest = null),
		(a) => a.item.links.pop(),
		(a) => (a.events[0].actor.kind = "human"),
		(a) => (a.events[0].actor.chatId = chat),
		(a) => (a.events[0].actor.botId = "replacement"),
		(a) => (a.events[0].kind = "edited"),
		(a) => a.events.push(structuredClone(a.events[0])),
		(a) => {
			while (a.events.length < 50) a.events.push(structuredClone(a.events[0]));
			a.nextCursor = "e750";
			a.item.lastEventId = "e751";
		},
		(a) => (a.nextCursor = "e702"),
		(a) => (a.nextCursor = null),
	]) {
		const previous = structuredClone(authority);
		change(authority);
		await deny();
		delete authority.nextCursor;
		Object.assign(authority, previous);
	}
	for (const change of [
		(g) => (g.purpose = "other"),
		(g) => (g.executor = g.measurement),
		(g) => (g.measurement = g.executor),
		(g) => g.reservedAt++,
		(g) => g.evidence++,
		(g) => (g.reviewedHead = g.executor),
		(g) => (g.checkedAt = f.review.mergedAt - 1),
		(g) => (g.checkedAt = f.facts.now),
		(g) => (g.until = f.facts.now),
		(g) => (g.until *= 1000),
		(g) => (g.release.stopped = false),
		(g) => (g.release.pending = true),
		(g) => (g.release.unknown = true),
		(g) => (g.release.unsent = false),
		(g) => (g.release.authorize = false),
		(g) => (g.release.preserved = false),
		(g) => (g.release.exclusive = false),
		(g) => (g.release.exitCode = 0),
		(g) => (g.release.code = "UNCONFIRMED"),
		(g) => (g.installer.pairs = 29),
		(g) => (g.installer.sealed = false),
		(g) => (g.installer.configurationWritten = false),
		(g) => (g.installer.materialSucceeded = false),
		(g) => (g.installer.materialCurrent = false),
		(g) => (g.installer.configurationCurrent = false),
		(g) => (g.supplier.delivery = 29),
		(g) => (g.supplier.retained = false),
		(g) => (g.supplier.current = false),
		(g) => (g.permitCommentId = g.softwareCommentId),
	]) {
		const previous = structuredClone(grant);
		change(grant);
		await deny();
		Object.assign(grant, previous);
	}
	for (const comment of comments) {
		for (const change of [
			(c) => (c.body += "\nOther"),
			(c) => (c.body = c.body.replace("PASS", "BLOCK")),
			(c) => (c.body = c.body.replace(grant.reviewedHead, grant.executor)),
			(c) => (c.updated_at = new Date(f.facts.now).toISOString()),
			(c) =>
				(c.created_at = c.updated_at =
					new Date(f.review.mergedAt).toISOString()),
			(c) => c.user.id++,
			(c) => (c.issue_url += "/other"),
			(c) => (c.html_url += "/other"),
			(c) => c.id++,
		]) {
			const original = structuredClone(comment);
			change(comment);
			await deny();
			Object.assign(comment, original);
		}
	}
});

test("first delivery: changed facts after independent admission prevent even the new exclusive open", async (t) => {
	for (const [name, change] of [
		["later status", (f) => f.authority.item.version++],
		[
			"repeated grant",
			(f) => {
				f.authority.item.lastEventId = f.authority.events[0].id = "e702";
				f.authority.item.version++;
			},
		],
		[
			"appended withdrawal",
			(f) => f.authority.events.push({ kind: "commented" }),
		],
		["replaced event", (f) => f.grant.checkedAt--],
		[
			"replaced claim",
			(f) => fs.chmodSync(join(f.dir, "submit.deploy"), 0o400),
		],
		[
			"missing anchor",
			(f) => fs.renameSync(f.anchorFile, f.anchorFile + ".absent"),
		],
		[
			"orphan response",
			(f) => writeFileSync(join(f.dir, "response.deploy"), "{}"),
		],
		[
			"other claim",
			(f) => {
				// A concurrent owner exits after exclusive creation and before
				// writing. Its descriptor is gone, but the claim is permanent.
				const owner = childProcess.spawnSync(
					process.execPath,
					[
						"-e",
						'require("node:fs").openSync(process.argv[1],"wx",0o600)',
						f.first,
					],
					{ env: {}, cwd: f.dir, timeout: 5000 },
				);
				f.state.otherExit = owner.status;
			},
		],
		["earlier actual end", (f) => (f.facts.now = f.grant.until)],
		["exact submit limit", (f) => (f.facts.now = at(70, 15))],
	]) {
		await t.test(name, async (t) => {
			const f = await stoppedInstall(t);
			if (name === "earlier actual end") f.grant.until = f.facts.now + 1000;
			if (name === "exact submit limit") f.grant.until += 1000;
			f.state.beforeEvent = (n) => {
				if (n === 2) change(f);
			};
			await assert.rejects(f.submit());
			assert.equal(f.handoffs.length, 2);
			assert.equal(f.state.posts.length, 0);
			assert.equal(existsSync(f.first), name === "other claim");
			if (name === "other claim") {
				assert.equal(f.state.otherExit, 0);
				await assert.rejects(f.submit());
				assert.equal(readFileSync(f.first).length, 0);
				assert.equal(f.state.posts.length, 0);
			}
			f.untouched();
		});
	}
});

test("first delivery: only one of two issuers can enter POST and the exclusive record survives process exit", async (t) => {
	const f = await stoppedInstall(t);
	const results = await Promise.allSettled([f.submit(), f.submit()]);
	assert.deepEqual(results.map((row) => row.status).sort(), [
		"fulfilled",
		"rejected",
	]);
	assert.equal(f.state.posts.length, 1);
	const record = readFileSync(f.first);
	const child = childProcess.spawnSync(
		process.execPath,
		[
			"-e",
			'try {require("node:fs").openSync(process.argv[1],"wx",0o600);process.exit(1)} catch(e){require("node:assert/strict").equal(e.code,"EEXIST")}',
			f.first,
		],
		{ env: {}, cwd: f.dir, timeout: 5000 },
	);
	assert.equal(child.status, 0);
	assert.deepEqual(readFileSync(f.first), record);
	await assert.rejects(f.submit());
	assert.equal(f.state.posts.length, 1);
	f.untouched();
});

test("first delivery: original receipt determines the run even across a later withdrawal", async (t) => {
	for (const [removed, wrongOrigin] of [
		[measurementFile, false],
		[".github/p3-first-submit-6045.json", false],
		[".github/p3-first-submit-6045.json", "F"],
		[".github/p3-first-submit-6045.json", "current execution"],
	]) {
		await t.test(
			wrongOrigin
				? "deletion followed by " + wrongOrigin + " cannot replace E"
				: removed,
			async (t) => {
				const f = await stoppedInstall(t);
				const { facts, state, review, prefix } = f;
				const path = review.submission.file;
				state.onSubmit = () => {
					facts.branch = {
						name: "main",
						protected: true,
						commit: { sha: blob },
					};
					state.additional = new Map([
						[prefix + "branches/main", facts.branch],
						[
							prefix + "commits?sha=" + blob + "&path=" + path + "&per_page=2",
							[
								...(removed === path ? [{ sha: blob }] : []),
								{
									sha:
										wrongOrigin === "F"
											? review.submission.previousExecution
											: wrongOrigin
												? review.executorSha
												: review.submission.predecessor,
								},
							],
						],
						[
							prefix +
								"commits?sha=" +
								blob +
								"&path=" +
								measurementFile +
								"&per_page=2",
							[{ sha: blob }, { sha: review.submission.measuredMerge }],
						],
						[
							prefix + "commits/" + blob,
							{ sha: blob, files: [{ filename: removed, status: "removed" }] },
						],
					]);
				};
				const result = await f.submit();
				const revoked = removed === path && !wrongOrigin;
				if (revoked) assert.equal(result.cancellation, "accepted");
				else assert.equal(result.submission, "received");
				assert.equal(state.posts.length, revoked ? 2 : 1);
				assert.equal(state.current.head_sha, review.executorSha);
				assert.notEqual(state.current.head_sha, review.submission.predecessor);
				assert.notEqual(
					state.current.head_sha,
					review.submission.previousExecution,
				);
				const current = await f.reconcile();
				assert.equal(current.original, "in_progress");
				await assert.rejects(f.cancel(state.id + 1));
				f.revoke();
				assert.equal((await f.cancel()).cancellation, "accepted");
				f.finish("cancelled");
				assert.equal((await f.reconcile()).original, "cancelled");
				assert.equal(state.posts.length, 2);
				assert.equal(
					state.posts[1].at(-1),
					prefix + "actions/runs/" + state.id + "/cancel",
				);
				f.untouched();
			},
		);
	}
});

test("first delivery: a failed record or a lost answer permits reconciliation only", async (t) => {
	for (const fault of ["write", "flush", "deadline after flush", "answer"]) {
		await t.test(fault, async (t) => {
			const f = await stoppedInstall(t);
			if (fault === "answer") {
				f.state.noReceipt = true;
				assert.equal((await f.submit()).submission, "unconfirmed");
			} else {
				if (fault === "deadline after flush") f.grant.until = at(70, 15) + 1;
				const method = fault === "write" ? "writeFileSync" : "fsyncSync";
				const perform = fs[method];
				const injected = t.mock.method(fs, method, (fd, ...args) => {
					if (
						typeof fd === "number" &&
						existsSync(f.first) &&
						fs.fstatSync(fd).ino === fs.lstatSync(f.first).ino
					) {
						if (fault !== "deadline after flush")
							throw new Error("simulated local failure");
						perform(fd, ...args);
						f.facts.now = at(70, 15);
						return;
					}
					return perform(fd, ...args);
				});
				syncBuiltinESMExports();
				try {
					await assert.rejects(f.submit());
				} finally {
					injected.mock.restore();
					syncBuiltinESMExports();
				}
			}
			const original = readFileSync(f.first);
			assert.equal(original.length === 0, fault === "write");
			assert(!existsSync(join(f.dir, "response.deploy")));
			assert(!existsSync(join(f.dir, "deploy.run")));
			assert.deepEqual(await f.reconcile("deploy"), {
				stem: "deploy",
				submission: "unconfirmed",
			});
			await assert.rejects(f.cancel());
			await assert.rejects(f.submit());
			denied(await f.reserve());
			assert.deepEqual(readFileSync(f.first), original);
			assert.equal(f.state.posts.length, fault === "answer" ? 1 : 0);
			f.untouched();
		});
	}
});

test("first delivery: final main drift after the original network comment stops both issuers", async (t) => {
	for (const phase of ["hook", "cli"]) {
		await t.test(phase, async (t) => {
			const f = await stoppedInstall(t);
			const read = f.sources.github;
			let original = false;
			let final = 0;
			f.sources.github = (path) => {
				const row = read(path);
				if (
					path.endsWith(
						"/issues/comments/" + f.network.locked.networkEvidenceId,
					)
				)
					original = true;
				if (original && path.endsWith("/branches/main")) {
					final++;
					return { ...row, commit: { sha: f.review.reviewedHead } };
				}
				return row;
			};
			if (phase === "hook") denied(await f.reserve());
			else await assert.rejects(f.submit());
			assert.equal(final, 1);
			f.noNew();
			f.untouched();
		});
	}
});

for (const [full, cost] of [
	[false, 880],
	[true, 880],
	[false, 892],
])
	test(
		"first delivery: monotonic admission has one 55s budget and verifies the complete network record " +
			(full ? "after a full page" : "on a short page") +
			" at " +
			cost +
			"ms",
		async (t) => {
			const f = await stoppedInstall(t);
			if (full) {
				const { issue, baseline } = f.network;
				const rows = Array.from({ length: 19 }, (_, i) =>
					baseline.row(i + 1, "other", f.review.now - 8000),
				);
				f.review.responses.set(baseline.route + 1, [...rows, issue]);
				f.review.responses.set(baseline.route + 2, []);
			}
			let elapsed = 0;
			let stage;
			t.mock.method(performance, "now", () => elapsed);
			const observe = ({ program, args, timeout }) => {
				if (args.includes("POST")) {
					assert(existsSync(f.first));
					stage.atPost = elapsed;
					return;
				}
				if (stage.atPost !== undefined) return;
				assert(!existsSync(f.first));
				assert(timeout > 0 && timeout <= 5000);
				if (program.endsWith("/orca")) {
					stage.local++;
					elapsed += 100;
				} else {
					stage.github++;
					elapsed += cost;
				}
			};
			f.state.observe = observe;
			for (const phase of ["hook", "cli"]) {
				elapsed = 0;
				stage = { github: 0, local: 0 };
				const call = phase === "hook" ? f.reserve() : f.submit();
				if (full || cost === 892) {
					if (phase === "hook") denied(await call);
					else await assert.rejects(call);
					t.diagnostic(
						phase + " exhausted " + JSON.stringify({ ...stage, elapsed }),
					);
					assert.equal(stage.github, full ? 61 : 60);
					assert(elapsed >= 55000);
					f.noNew();
					continue;
				}
				const result = await call;
				t.diagnostic(phase + " " + JSON.stringify({ ...stage, elapsed }));
				assert.equal(stage.local, phase === "hook" ? 17 : 18);
				assert.equal(stage.github, 60);
				assert.equal(elapsed, stage.local * 100 + stage.github * cost);
				if (phase === "hook") assert.equal(result, null);
				else {
					assert.equal(result.submission, "received");
					assert.equal(stage.atPost, elapsed);
				}
				assert(elapsed < 55000);
			}
			assert.equal(f.state.posts.length, full || cost === 892 ? 0 : 1);
			f.untouched();
		},
	);

test("first delivery: single-read timeout and cumulative expiry stop before the exclusive open", async (t) => {
	for (const fault of ["one read", "total", "submillisecond"]) {
		await t.test(fault, async (t) => {
			const f = await stoppedInstall(t);
			let elapsed = 0;
			t.mock.method(performance, "now", () => elapsed);
			f.state.observe = ({ timeout }) => {
				if (fault === "one read") {
					assert.equal(timeout, 5000);
					throw new Error("simulated timeout");
				}
				assert(timeout <= 5000 && timeout > 0);
				if (fault === "total") elapsed += 1000;
			};
			if (fault === "submillisecond")
				f.state.beforeEvent = (n) => {
					if (n === 2) elapsed = 54999.25;
				};
			await assert.rejects(f.submit());
			if (fault === "total") assert.equal(elapsed, 55000);
			if (fault === "submillisecond") assert.equal(f.handoffs.length, 2);
			f.noNew();
		});
	}
});

test("first delivery: a missing or changed last page, new work or an assignment revocation never spends the claim", async (t) => {
	const f = await stoppedInstall(t);
	const { facts, sources, state } = f;
	const read = sources.github;
	const rows = Array.from({ length: 100 }, (_, i) => ({
		id: i + 1,
		display_title: "deploy-preview | p2 | deploy",
	}));
	let defect;
	const pages = [];
	sources.github = (route) => {
		if (!route.includes("&created=")) return read(route);
		const query = new URLSearchParams(route.split("?")[1]);
		assert.equal(query.get("created"), ">=" + facts.pr.merged_at);
		const page = Number(query.get("page") ?? "1");
		const tail = facts.runs.slice();
		pages.push(page);
		if (pages.length === 4) {
			if (defect === "lost") throw Error("synthetic second page lost");
			if (defect === "duplicate") tail[1] = rows[0];
			if (defect === "short") tail.pop();
			if (defect === "changed") tail[0] = { ...tail[0], id: prepared + 5 };
			if (defect === "revoked") f.revoke();
		}
		return {
			total_count: 100 + facts.runs.length,
			workflow_runs: page === 1 ? rows : tail,
		};
	};
	for (defect of ["lost", "duplicate", "short", "changed", "revoked"]) {
		pages.length = 0;
		await assert.rejects(f.submit());
		assert.deepEqual(pages, [1, 2, 1, 2]);
		f.noNew();
	}
	assert.equal(state.posts.length, 0);
});

test("first delivery: actual writer activity, altered bytes or another head cannot authorize the old reservation", async (t) => {
	const f = await stoppedInstall(t);
	for (const status of [
		"queued",
		"in_progress",
		"waiting",
		"pending",
		"requested",
	]) {
		f.github.busy.push({
			id: 77,
			status,
			display_title: "deploy-preview | p3 | deploy",
		});
		await assert.rejects(f.submit());
		f.noNew();
		f.github.busy.length = 0;
	}
	const expected = f.facts.branch.commit.sha;
	f.facts.branch.commit.sha = f.old.executorSha;
	await assert.rejects(f.submit());
	f.facts.branch.commit.sha = expected;
	await assert.rejects(runP3(["submit", "deploy", bytes + " "]));
	f.noNew();
	for (const name of f.originals.keys()) {
		const file = join(f.dir, name);
		const original = readFileSync(file);
		fs.appendFileSync(file, " ");
		await assert.rejects(f.submit());
		assert.deepEqual(
			readFileSync(file),
			Buffer.concat([original, Buffer.from(" ")]),
		);
		assert(!existsSync(f.first));
		assert.equal(f.state.posts.length, 0);
		writeFileSync(file, original);
	}
});

// Run the actual two ends of the narrow process boundary. The pre-existing
// test Orca database and synthetic native responses never use a real account.
function probePublisher(t, independent = false) {
	const inherited = process.env;
	const originalExec = childProcess.execFileSync;
	t.after(() => {
		process.env = inherited;
		// Both transports wrap execFileSync. Reset the tracker first so its
		// final cleanup cannot reinstall the inner nativeCaller mock.
		t.mock.reset();
		childProcess.execFileSync = originalExec;
		syncBuiltinESMExports();
	});
	// nativeCaller supplies the synthetic home and original worker thread.
	process.env = { PATH: inherited.PATH };
	return independent
		? stoppedInstall(t, undefined, false).then((f) =>
				localProbeReader(t, f, inherited, originalExec),
			)
		: localProbeReader(t, remainingInstall(t), inherited, originalExec);
}

function localProbeReader(t, f, inherited, originalExec) {
	const { review, state, sources } = f;
	const history = historyFixture(sources.home, review, { standalone: true });
	mockMeasurementCheckout(
		t,
		review.previous && review.bytes,
		review.interrupted?.bytes,
	);
	const execute = childProcess.execFileSync;
	const read = fs.readFileSync;
	const requests = [];
	const probes = [];
	const child = join(process.cwd(), "deploy/ack/p3-release.mjs");
	t.mock.method(fs, "readFileSync", (file, ...args) => {
		if (file?.href?.endsWith("/" + remainingPath))
			return review.previous?.bytes ?? review.bytes;
		if (file?.href?.endsWith("/" + measurementFile)) return review.bytes;
		if (file?.href?.endsWith("/" + interruptedFile))
			return review.interrupted.bytes;
		return read(file, ...args);
	});
	t.mock.method(childProcess, "execFileSync", (program, args, options) => {
		if (program === "git") return history.run(args, options);
		if (program === process.execPath && args[0] === child) {
			assert.equal(options.cwd, process.cwd());
			assert.equal(options.env.HOME, sources.home);
			assert.equal(options.env.CODEX_THREAD_ID, thread);
			assert.deepEqual(Object.keys(options.env).sort(), [
				"CODEX_THREAD_ID",
				"HOME",
				"ORCA_AGENT_SESSION_ID",
				"ORCA_STRUCTURED_SESSION",
				"ORCA_TERMINAL_HANDLE",
			]);
			// Both entry points run here. Only the process boundary is simulated.
			const call = { mode: args[1] };
			probes.push(call);
			const reply = readP3Probe(args.slice(1));
			call.reply = reply;
			if (args[1] === "probe-review") {
				assert.deepEqual(Object.keys(reply).sort(), [
					"remaining",
					...(review.submission ? ["reservation"] : []),
					"scope",
					"stamp",
					"taskDeadline",
				]);
				assert(!JSON.stringify(reply).includes(f.facts.dispatch.task_id));
			} else assert.match(reply, /^[a-f0-9]{64}$/);
			return JSON.stringify(reply);
		}
		if (program !== "/opt/homebrew/bin/gh")
			return execute(program, args, options);
		const route = args.at(-1);
		assert.deepEqual(args, [
			"api",
			"--hostname",
			"github.com",
			"--method",
			"GET",
			"--include",
			route,
		]);
		assert.deepEqual(options.env, {
			HOME: sources.home,
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		});
		assert(options.timeout > 0 && options.timeout <= 5000);
		requests.push(route);
		const body = execute(program, args, options);
		const left = 5000 - requests.length;
		return (
			f.response?.(route, body) ??
			`HTTP/2.0 200 OK\r\nX-Ratelimit-Resource: core\r\nX-Ratelimit-Limit: 5000\r\nX-Ratelimit-Remaining: ${left}\r\n\r\n${body}`
		);
	});
	syncBuiltinESMExports();
	t.after(() => {
		assert.equal(process.env, inherited);
		assert.equal(childProcess.execFileSync, originalExec);
		assert.equal(state.posts.length, 0);
	});
	return Object.assign(f, {
		requests,
		probes,
		current: (action) => currentP3Scope(review.executorSha, action),
	});
}

test("independent measurement publisher checks the original eight and the executing review, never submits", async (t) => {
	const f = await probePublisher(t, true);
	const { review, requests } = f;
	const check = () => f.current("probe");
	const scope = check();
	assert.equal(f.probes.length, 1);
	const { mode, reply } = f.probes.shift();
	assert.equal(mode, "probe-review");
	const decoded = JSON.parse(JSON.stringify(reply));
	assert.deepEqual(decoded, reply);
	assert.deepEqual(scope, decoded.scope);
	assert.notEqual(scope, reply.scope);
	assert(isolatedScope.isFirstSuccessor(reply.scope));
	assert(!isolatedScope.isFirstSuccessor(decoded.scope));
	assert.throws(() => reviewedP3Window(decoded.scope));
	assert.equal(scope.measurement.executorSha, f.old.executorSha);
	assert.equal(scope.executorSha, review.executorSha);
	assert.equal(scope.submissionPr, review.submission.number);
	assert.equal(scope.merge, review.submission.predecessor);
	assert.notEqual(scope.executorSha, review.submission.previousExecution);
	assert.equal(scope.measurement.mergedAt, review.mergedAt);
	assert(isolatedScope.isFirstSuccessor(scope));
	assert(!isolatedScope.isFirstSuccessor(structuredClone(scope)));
	assert.deepEqual(requests.splice(0), [
		"user",
		...[
			"commits/" + review.executorSha + "/pulls?per_page=2",
			"commits/" +
				review.reviewedHead +
				"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
			"branches/main",
		].map((path) => f.prefix + path),
	]);
	const window = reviewedP3Window(scope);
	const current = { mode: "probe-current", reply: reply.stamp };
	assert.deepEqual(f.probes.splice(0), [current]);
	window.check();
	assert.deepEqual(f.probes.splice(0), [current]);
	assert.deepEqual(requests, []);
	const reject = () => {
		assert.throws(window.check, /PREVIEW_P3_SCOPE_UNVERIFIED/);
		assert.throws(check, /PREVIEW_P3_SCOPE_UNVERIFIED/);
		assert.deepEqual(
			f.probes.splice(0).map((call) => call.mode),
			["probe-current", "probe-review"],
		);
		assert.deepEqual(requests, []);
	};
	for (const path of [
		f.first,
		join(f.dir, "response.deploy"),
		join(f.fence, "complete"),
	]) {
		writeFileSync(path, "", { mode: 0o600, flag: "wx" });
		reject();
		fs.unlinkSync(path);
	}
	// A timed-out individual read cannot be retried inside the decision.
	f.response = () => {
		throw Object.assign(new Error("unavailable"), { code: "ETIMEDOUT" });
	};
	assert.throws(check, /PREVIEW_P3_SCOPE_UNVERIFIED/);
	assert.deepEqual(requests.splice(0), ["user"]);
	assert.deepEqual(f.probes.splice(0), [{ mode: "probe-review" }]);
	delete f.response;
	// Revocation after a successful public read also stops the local caller.
	window.check();
	assert.deepEqual(f.probes.splice(0), [current]);
	f.revoke();
	reject();
	f.noNew();
});

test("probe publisher binds the original account, live worker and each fixed request to the checkout", (t) => {
	const f = probePublisher(t);
	const { requests, review } = f;
	const routes = [...review.responses.keys()].slice(1);
	const expected = (paths) => [
		"user",
		...paths.map((p) => `repos/${repo}/${p}`),
	];
	const acquire = f.current("acquire");
	assert.deepEqual(requests.splice(0), expected([...routes, "branches/main"]));
	for (const action of ["probe", "retire-deny", "retire-recovery", "seal"]) {
		const scope = f.current(action);
		assert.equal(scope.reviewId, acquire.reviewId);
		reviewedP3Window(scope).check();
		assert.deepEqual(
			requests.splice(0),
			expected([routes[2], routes[3], "branches/main"]),
		);
	}
	assert.throws(() =>
		readP3Probe(["probe-review", "configuration", review.executorSha]),
	);
	assert.throws(() =>
		readP3Probe(["probe-review", "probe", review.executorSha, "user"]),
	);
	const window = reviewedP3Window(acquire);
	f.revoke();
	assert.throws(window.check, /PREVIEW_P3_SCOPE_UNVERIFIED/);
	assert.throws(() => f.current("probe"), /PREVIEW_P3_SCOPE_UNVERIFIED/);
	assert.deepEqual(requests, []);
	f.noNew();
});

test("probe publisher stops on a missing original, wrong actor, uncertain headers or revocation during review", (t) => {
	const f = probePublisher(t);
	const { requests, state, review } = f;
	const deny = () =>
		assert.throws(() => f.current("acquire"), /PREVIEW_P3_SCOPE_UNVERIFIED/);
	const file = join(f.dir, "prepare-namespace.intent");
	const original = readFileSync(file);
	fs.unlinkSync(file);
	deny();
	writeFileSync(file, original);
	assert.deepEqual(requests, []);
	for (const [header, value] of [
		["X-RateLimit-Remaining: 4999", '{"id":10}'],
		["X-RateLimit-Remaining: 43", '{"id":9}'],
		["X-RateLimit-Remaining: 5000", '{"id":9}'],
		["X-RateLimit-Remaining: 70\nX-RateLimit-Remaining: 70", '{"id":9}'],
		["", '{"id":9}'],
	]) {
		f.response = () =>
			`HTTP/2.0 200 OK\nX-RateLimit-Resource: core\nX-RateLimit-Limit: 5000\n${header}\n\n${value}`;
		deny();
		assert.deepEqual(requests.splice(0), ["user"]);
	}
	delete f.response;
	assert.deepEqual(review.reads, []);
	state.onRead = (path) => {
		if (path.endsWith("/branches/main")) f.revoke();
	};
	deny();
	assert.equal(requests.length, 9);
	f.noNew();
});

test("remaining install: only a new review can reserve and submit from all six historical originals", async (t) => {
	const f = remainingInstall(t);
	const { state, review, dir, facts } = f;
	const key = `commits?sha=${review.executorSha}&path=${remainingPath}&per_page=2`;
	const added = review.responses.get(key);
	review.responses.delete(key);
	denied(await f.reserve());
	await assert.rejects(f.submit());
	f.noNew();
	review.responses.set(key, added);
	for (const stem of [
		steps[0],
		recovery,
		steps[1],
		`deploy.${prepared}-1.ordinary`,
	]) {
		denied(
			await f.hook(command(stem, stem.startsWith("deploy") ? bytes : null)),
		);
		await assert.rejects(f.submit(stem));
	}
	f.noNew();
	assert.equal(await f.reserve(), null);
	const intent = JSON.parse(readFileSync(join(dir, "deploy.intent")));
	assert.equal(intent.namespaceRun, prepared);
	assert.equal(intent.head, review.executorSha);
	assert.equal(intent.merge, review.executorSha);
	assert.equal(intent.at, review.now);
	assert.equal(intent.until, null);
	assert(
		f.reads.includes(`${f.prefix}contents/${permit}?ref=${historicalHead}`),
	);
	assert.equal(intent.bindingSha256, review.record.bindingSha256);
	assert(!JSON.stringify(intent).includes(namespaceUid));
	assert(!JSON.stringify(intent).includes(review.record.namespaceUidSha256));
	const reads = review.reads.length;
	facts.now += 10_000;
	assert.deepEqual(await f.submit(), { id: state.id, submission: "received" });
	assert(review.reads.slice(reads).includes(key));
	assert.equal(state.posts.length, 1);
	assert.equal(
		state.posts[0].at(-1),
		`${f.prefix}actions/workflows/deploy-preview.yml/dispatches`,
	);
	assert(state.posts[0].includes("inputs[command]=deploy"));
	assert(state.posts[0].includes("inputs[slot]=p3"));
	assert(state.posts[0].includes(`inputs[source_sha]=${source}`));
	assert(state.posts[0].includes(`inputs[browser_declaration]=${bytes}`));
	assert.equal(
		JSON.parse(readFileSync(join(dir, "submit.deploy"))).at,
		facts.now,
	);
	assert.equal(readFileSync(join(dir, "deploy.run"), "utf8"), `${state.id}\n`);
	assert.equal(
		JSON.parse(readFileSync(join(dir, "response.deploy"))).workflow_run_id,
		state.id,
	);
	denied(await f.reserve());
	await assert.rejects(f.submit());
	assert.equal(state.posts.length, 1);
	f.untouched();
});

test("remaining install: no preflight approval by a different scope or a rewritten original", async (t) => {
	for (const [reason, change] of [
		[
			"overlapping window",
			(r) => {
				r.start = cutoff - 1;
			},
		],
		[
			"different dispatch",
			(r) => {
				r.bindingSha256 = digest;
			},
		],
		[
			"application changed",
			(r) => {
				r.sourceSha = historicalHead;
			},
		],
		[
			"no closeout",
			(r) => {
				r.closeoutMs = 0;
			},
		],
		[
			"new preparation",
			(r) => {
				r.prepared.run++;
			},
		],
	]) {
		await t.test(reason, async (t) => {
			const f = remainingInstall(t, change);
			denied(await f.reserve());
			f.noNew();
		});
	}
	await t.test(
		"old review, attempt, preparation and code must each match",
		async (t) => {
			const f = remainingInstall(t);
			const { facts, state, files, log, result } = f;
			const page = state.jobs.get(prepared);
			const original = state.logs.get(log);
			for (const [object, key, wrong] of [
				[facts.pr, "number", 6061],
				[facts.check, "completed_at", "2026-12-24T00:00:00Z"],
				[facts.files[0], "status", "modified"],
				[facts.approval, "bindingSha256", digest],
				[facts.branch, "protected", false],
				[facts.branch.commit, "sha", source],
				[facts.runs[0], "head_branch", "untrusted"],
				[f.attempts.get(prepared), "run_attempt", 2],
				[f.attempts.get(51377977567), "head_sha", firstHead],
				[f.jobs.jobs[6].steps[1], "conclusion", "success"],
				[f.github.newJobs.jobs[6].steps[4], "conclusion", "skipped"],
				[f.publish.steps[3], "conclusion", "skipped"],
				[f.apply, "run_id", 51377977567],
				[f.apply, "steps", [...f.apply.steps, ...f.apply.steps]],
				[page, "total_count", 11],
				...Array.from(files.values(), (file) => [file, "content", "YWJj"]),
			]) {
				const before = object[key];
				object[key] = wrong;
				denied(await f.reserve());
				object[key] = before;
				f.noNew();
			}
			for (const value of [
				"",
				original + original,
				JSON.stringify({ ...result, namespaceUid: turn }),
				JSON.stringify({
					...result,
					executor: { ...result.executor, sha: firstHead },
				}),
				JSON.stringify({ ...result, passed: false }),
			]) {
				state.logs.set(log, value);
				denied(await f.reserve());
				f.noNew();
			}
			state.logs.set(log, original);
			facts.history.push({ sha: source });
			denied(await f.reserve());
			facts.history.pop();
			f.noNew();
			assert.equal(await f.reserve(), null);
			state.logs.set(log, JSON.stringify({ ...result, namespaceUid: turn }));
			await assert.rejects(f.submit());
			assert(!existsSync(join(f.dir, "submit.deploy")));
			assert.equal(state.posts.length, 0);
		},
	);
});

test("remaining install: all pages start at the original permit, including the gap between windows", async (t) => {
	const f = remainingInstall(t);
	const { facts, sources, state, github } = f;
	const previous = sources.github;
	const rows = Array.from({ length: 100 }, (_, i) => ({
		id: i + 1,
		display_title: "deploy-preview | p2 | deploy",
	}));
	const pages = [];
	let defect;
	sources.github = (route) => {
		if (!route.includes("&created=")) return previous(route);
		const query = new URLSearchParams(route.split("?")[1]);
		assert.equal(query.get("created"), ">=" + facts.pr.merged_at);
		const page = Number(query.get("page") ?? "1");
		pages.push(page);
		const tail = facts.runs.slice();
		if (defect === "gap")
			tail.push({
				...facts.runs[0],
				id: prepared + 1,
				created_at: "2026-12-24T22:00:00Z",
			});
		if (page === 2 && defect === "lost") throw Error("page unavailable");
		if (page === 2 && defect === "duplicate") tail[1] = rows[0];
		const total = rows.length + tail.length;
		return {
			total_count: defect === "inconsistent" && page === 2 ? total - 1 : total,
			workflow_runs: page === 1 ? rows : defect === "short" ? [] : tail,
		};
	};
	for (defect of ["lost", "gap", "duplicate", "short", "inconsistent"]) {
		denied(await f.reserve());
		f.noNew();
	}
	defect = undefined;
	github.busy.push({
		id: 7,
		status: "waiting",
		display_title: "deploy-preview | p3 | deploy",
	});
	denied(await f.reserve());
	github.busy.length = 0;
	pages.length = 0;
	assert.equal(await f.reserve(), null);
	assert.deepEqual(pages, [1, 2, 1, 2]);
	state.onRead = () => {
		if (existsSync(join(f.dir, "submit.deploy"))) defect = "gap";
	};
	await assert.rejects(f.submit());
	assert.equal(state.posts.length, 0);
	assert.equal(readFileSync(join(f.dir, "submit.deploy")).length, 0);
	state.onRead = undefined;
	defect = undefined;
	await assert.rejects(f.submit());
	f.untouched();
});

test("remaining install: no hidden claims, replacement pairs, or synthesized historical submitter", async (t) => {
	const f = remainingInstall(t);
	const { dir, originals } = f;
	for (const name of [
		"submit." + recovery,
		"response." + steps[1],
		"response.deploy",
		"submit.deploy",
		"deploy.run",
		"deploy.99-1.codex.intent",
		"unknown.intent",
		"cancel.77.intent",
		"readback.77.partial",
	]) {
		const file = join(dir, name);
		writeFileSync(file, "unknown");
		denied(await f.reserve());
		assert.equal(readFileSync(file, "utf8"), "unknown");
		rmSync(file);
	}
	for (const [name, bytes] of originals) {
		const file = join(dir, name);
		rmSync(file);
		denied(await f.reserve());
		writeFileSync(
			file,
			name.endsWith(".run")
				? "7777\n"
				: JSON.stringify({ ...JSON.parse(bytes), at: cutoff }),
		);
		denied(await f.reserve());
		writeFileSync(file, bytes);
	}
	f.noNew();
	assert.equal(await f.reserve(), null);
	const name = recovery + ".intent";
	const intent = JSON.parse(originals.get(name));
	// A valid but different old timestamp must not spend this reservation.
	writeFileSync(
		join(dir, name),
		JSON.stringify({ ...intent, at: intent.at + 1 }),
	);
	await assert.rejects(f.submit());
	assert(!existsSync(join(dir, "submit.deploy")));
	writeFileSync(
		join(dir, name),
		JSON.stringify({ ...intent, previousAttempt: 2 }),
	);
	await assert.rejects(f.submit());
	assert.equal(f.state.posts.length, 0);
});

test("remaining install: the hook and POST use distinct exclusive budgets and the same review", async (t) => {
	const f = remainingInstall(t, undefined, Date.parse("2026-12-25T23:59:59Z"));
	const { facts, review, state, dir } = f;
	const { expiresAt, closeoutMs } = review.record;
	// Nine remaining steps at reserve, eight at dispatch. The final send must
	// also start before Apply's original upper bound (three steps earlier).
	const reserveEnd = expiresAt - closeoutMs - (9 + 3) * 30_000;
	const deployEnd = reserveEnd + 30_000;
	facts.now = review.mergedAt - 1;
	denied(await f.reserve());
	facts.now = reserveEnd;
	denied(await f.reserve());
	facts.now = review.now;
	facts.dispatch.expires_at = new Date(
		facts.now + closeoutMs + 9 * 30_000,
	).toISOString();
	denied(await f.reserve());
	f.noNew();
	facts.dispatch.expires_at = new Date(expiresAt).toISOString();
	assert.equal(await f.reserve(), null);
	const saved = readFileSync(join(dir, "deploy.intent"));
	delete facts.dispatch.expires_at;
	await assert.rejects(f.submit());
	facts.dispatch.expires_at = new Date(expiresAt).toISOString();
	facts.now = deployEnd;
	await assert.rejects(f.submit());
	facts.now = deployEnd - 1;
	const substitute = reviewedP3Fixture({
		now: review.now,
		bindingSha256: review.record.bindingSha256,
		namespaceUid,
		materialVersion: turn,
	});
	const old = review.get;
	review.get = substitute.get;
	await assert.rejects(f.submit());
	review.get = old;
	assert(!existsSync(join(dir, "submit.deploy")));
	assert.equal(state.posts.length, 0);
	assert.equal((await f.submit()).submission, "received");
	assert.deepEqual(readFileSync(join(dir, "deploy.intent")), saved);
	assert.equal(
		JSON.parse(readFileSync(join(dir, "submit.deploy"))).at,
		deployEnd - 1,
	);
	assert.equal(state.posts.length, 1);
	f.untouched();
});

test("remaining install: the fixed permit history is read once per review and independently after the claim", async (t) => {
	const f = remainingInstall(t);
	const { state, review, dir } = f;
	const claim = join(dir, "submit.deploy");
	const history = (path) =>
		`${f.prefix}commits?sha=${review.executorSha}&path=${path}&per_page=2`;
	const reads = [];
	state.onRead = (route) => {
		if (route === history(permit) || route === history(remainingPath))
			reads.push([route, existsSync(claim)]);
	};
	assert.equal(await f.reserve(), null);
	const round = (claimed) => [
		[history(remainingPath), claimed],
		[history(permit), claimed],
	];
	assert.deepEqual(reads, [...round(false), ...round(false)]);
	reads.length = 0;
	state.onSubmit = () => {
		reads.push("POST");
	};
	assert.equal((await f.submit()).submission, "received");
	assert.deepEqual(reads, [
		...round(false),
		...round(true),
		"POST",
		...round(true),
		// The owner also checks for withdrawal at the current main.
		[history(remainingPath), true],
	]);
	assert.equal(state.posts.length, 1);
	f.untouched();
});

test("remaining install: a changed original history after the claim still stops submission", async (t) => {
	const f = remainingInstall(t);
	const claim = join(f.dir, "submit.deploy");
	assert.equal(await f.reserve(), null);
	f.state.onRead = (route) => {
		if (existsSync(claim) && route.includes(`&path=${permit}&`))
			f.facts.history.push({ sha: source });
	};
	await assert.rejects(f.submit());
	assert.equal(f.facts.history.length, 2);
	assert.equal(readFileSync(claim).length, 0);
	assert.equal(f.state.posts.length, 0);
	f.untouched();
});

for (const [remaining, expireAfterClaim] of [
	[0, false],
	[0.75, false],
	[1, false],
	[1, true],
]) {
	test(`remaining install: read budget has ${remaining}ms before the claim${expireAfterClaim ? " and expires after it" : ""}`, async (t) => {
		const f = remainingInstall(t);
		const { state, dir } = f;
		const claim = join(dir, "submit.deploy");
		let elapsed = 0;
		t.mock.method(performance, "now", () => elapsed);
		assert.equal(await f.reserve(), null);
		const intent = readFileSync(join(dir, "deploy.intent"));
		// The CLI starts its own interval after the hook's interval has ended.
		elapsed = 55_000;
		f.facts.now += elapsed;
		const end = elapsed + 55_000;
		let actors = 0;
		let dispatches = 0;
		state.onRead = (route) => {
			if (route === "user") actors++;
			if (expireAfterClaim && existsSync(claim)) elapsed = end;
		};
		state.onOrca = ([, action]) => {
			// Finish the last local assignment read before the exclusive open.
			if (actors === 2 && action === "dispatch-show" && ++dispatches === 2)
				elapsed = end - remaining;
		};
		if (remaining < 1 || expireAfterClaim) {
			await assert.rejects(f.submit());
			assert.equal(dispatches, 2);
			if (expireAfterClaim) assert.equal(readFileSync(claim).length, 0);
			else assert(!existsSync(claim));
			assert(!existsSync(join(dir, "response.deploy")));
			assert.equal(state.posts.length, 0);
		} else {
			assert.equal((await f.submit()).submission, "received");
			assert.equal(state.posts.length, 1);
			const post = state.requests.findIndex(({ args }) => args[4] === "POST");
			assert.equal(state.requests[post - 1].timeout, 1);
			assert.equal(state.requests[post].timeout, 10_000);
		}
		assert.deepEqual(readFileSync(join(dir, "deploy.intent")), intent);
		f.untouched();
	});
}

test("remaining install: an elapsed last read, lost approval, or stopped task leaves no parent request", async (t) => {
	for (const reason of [
		"reserve time",
		"deploy time",
		"gate",
		"approval unavailable",
		"revoked",
		"main",
		"prior replaced",
	]) {
		await t.test(reason, async (t) => {
			const f = remainingInstall(t);
			const { facts, state, review, dir } = f;
			const claim = join(dir, "submit.deploy");
			const ready = () =>
				reason === "reserve time"
					? state.requests.some(({ args }) => args.at(-1) === f.log)
					: existsSync(claim);
			state.onRead = (route) => {
				if (!ready()) return;
				if (
					reason === "gate" &&
					route.includes(review.reviewedHead + "/check-runs")
				) {
					review.responses.get(
						route.slice(f.prefix.length),
					).check_runs[0].conclusion = "failure";
				}
				if (reason === "approval unavailable" && route.includes(remainingPath))
					throw Error("read lost");
				if (reason === "main") facts.branch.commit.sha = blob;
			};
			state.onOrca = () => {
				if (!ready()) return;
				if (reason === "revoked") f.revoke();
				if (reason === "prior replaced")
					writeFileSync(join(dir, steps[1] + ".run"), "22\n");
				if (reason.endsWith("time")) {
					facts.now =
						review.record.expiresAt -
						review.record.closeoutMs -
						(reason === "reserve time" ? 12 : 11) * 30_000;
				}
			};
			if (reason === "reserve time") {
				denied(await f.reserve());
				f.noNew();
				return;
			}
			assert.equal(await f.reserve(), null);
			await assert.rejects(f.submit());
			assert.equal(readFileSync(claim).length, 0);
			assert(!existsSync(join(dir, "response.deploy")));
			assert.equal(state.posts.length, 0);
		});
	}
});

test("remaining install: only the same live assigned worker may spend a reservation", async (t) => {
	const f = remainingInstall(t);
	const { facts, db, dir, state } = f;
	const { switchTo } = asIssuer(f);
	denied(await f.hook(command("deploy"), issuerThread));
	switchTo(chat, thread);
	const [one, two] = await Promise.all([f.reserve(), f.reserve()]);
	assert.equal([one, two].filter((x) => x === null).length, 1);
	denied(one ?? two);
	switchTo(creator, issuerThread);
	await assert.rejects(f.submit());
	switchTo(chat, thread);
	const rebind = db.prepare(
		"UPDATE agent_session_records SET adopted_native_id=? WHERE session_id=?",
	);
	for (const [id, native] of [
		[creator, issuerThread],
		[chat, thread],
	]) {
		rebind.run(turn, id);
		await assert.rejects(f.submit());
		rebind.run(native, id);
	}
	facts.tasks.push({ ...facts.tasks[0] });
	await assert.rejects(f.submit());
	facts.tasks.pop();
	facts.dispatch.dispatched_at = "2026-12-22 23:58:01";
	await assert.rejects(f.submit());
	facts.dispatch.dispatched_at = dispatch.dispatched_at;
	assert.equal(state.posts.length, 0);
	assert(!existsSync(join(dir, "submit.deploy")));
	const submitted = await Promise.allSettled([f.submit(), f.submit()]);
	assert.deepEqual(submitted.map((x) => x.status).sort(), [
		"fulfilled",
		"rejected",
	]);
	assert.equal(state.posts.length, 1);
	f.untouched();
});

test("remaining install: lost dispatch response is never reconstructed, cancelled, or replayed", async (t) => {
	const f = remainingInstall(t);
	const { state, facts, dir } = f;
	assert.equal(await f.reserve(), null);
	state.noReceipt = true;
	assert.equal((await f.submit()).submission, "unconfirmed");
	assert(existsSync(join(dir, "submit.deploy")));
	assert(!existsSync(join(dir, "response.deploy")));
	assert(!existsSync(join(dir, "deploy.run")));
	facts.now = f.review.record.expiresAt;
	f.revoke();
	assert.deepEqual(await f.reconcile("deploy"), {
		stem: "deploy",
		submission: "unconfirmed",
	});
	await assert.rejects(f.cancel());
	await assert.rejects(f.submit());
	denied(await f.reserve());
	f.untouched();
	assert.equal(state.posts.length, 1);
});

test("remaining install: expiry only permits reconciliation, the issuer can close the original run once after stop", async (t) => {
	const f = remainingInstall(t);
	const { facts, state, review, dir } = f;
	assert.equal(await f.reserve(), null);
	await f.submit();
	facts.now = review.record.expiresAt + 1;
	await assert.rejects(f.cancel());
	const current = await f.reconcile();
	assert.equal(current.original, "in_progress");
	assert.equal(current.cancellation, "not-requested");
	assert.equal(state.posts.length, 1);
	f.revoke();
	const { hook } = asIssuer(f);
	facts.branch.commit.sha = blob;
	assert.equal(await hook(`${entry} cancel ${state.id}`), null);
	for (const id of [failedRun, 51377977567, prepared, state.id + 1])
		await assert.rejects(f.cancel(id));
	assert.equal((await f.cancel()).cancellation, "accepted");
	f.finish("cancelled");
	const last = await f.reconcile();
	assert(last.terminal);
	assert.equal(last.original, "cancelled");
	assert.equal((await f.cancel()).cancellation, "accepted");
	denied(await hook(command("deploy")));
	await assert.rejects(f.submit());
	assert.equal(state.posts.length, 2);
	assert.equal(
		state.posts[1].at(-1),
		`${f.prefix}actions/runs/${state.id}/cancel`,
	);
	for (const name of fs.readdirSync(dir)) {
		const text = readFileSync(join(dir, name), "utf8");
		assert(
			!text.includes(namespaceUid) &&
				!text.includes(review.record.namespaceUidSha256),
		);
	}
	f.untouched();
});

test("remaining install: only deletion of the actual new scope can signal withdrawal in flight", async (t) => {
	const f = remainingInstall(t);
	const { state, review, facts, prefix } = f;
	assert.equal(await f.reserve(), null);
	state.onSubmit = () => {
		facts.branch = { name: "main", protected: true, commit: { sha: blob } };
		state.additional = new Map([
			[prefix + "branches/main", facts.branch],
			[
				prefix + `commits?sha=${blob}&path=${remainingPath}&per_page=2`,
				[{ sha: blob }, { sha: review.executorSha }],
			],
			[
				prefix + `commits/${blob}`,
				{ sha: blob, files: [{ filename: remainingPath, status: "removed" }] },
			],
		]);
	};
	const observed = await f.submit();
	assert.equal(observed.cancellation, "accepted");
	assert.equal(observed.terminal, false);
	assert.equal(state.posts.length, 2);
	await f.reconcile();
	assert.equal(state.posts.length, 2);
	f.untouched();
});

test("p3 closeout receipt: the original number can finish landing during read-only reconciliation", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.finish("success");
	const marker = join(f.dir, steps[0] + ".run");
	const original = readFileSync(marker);
	rmSync(marker);
	f.state.onRead = (path) => {
		if (path.endsWith("/attempts/1"))
			writeFileSync(marker, original, { flag: "wx" });
	};
	const result = await f.reconcile(steps[0]);
	assert.equal(result.terminal, true);
	assert.deepEqual(readFileSync(marker), original);
	assert.equal(f.state.posts.length, 1);
});

test("p3 closeout receipt: concurrent stopped-owner requests cancel once and retain both observations", async (t) => {
	const f = await stoppedWorker(t);
	f.state.onCancel = () => f.finish("cancelled");
	const results = await Promise.all([f.cancel(), f.cancel()]);
	for (const result of results) {
		assert.equal(result.cancellation, "accepted");
		assert.equal(result.terminal, true);
		assert.equal(result.authorization, "unknown");
	}
	assert.equal(
		fs.readdirSync(f.dir).filter((name) => name.startsWith("readback.9001."))
			.length,
		2,
	);
	assert.equal(f.state.posts.length, 2);
});

for (const other of ["response.deploy", "deploy.run"]) {
	test(`p3 closeout receipt: an unnumbered reply cannot share its id with ${other}`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		await f.submit();
		f.revoke();
		f.finish("success");
		const marker = join(f.dir, steps[0] + ".run");
		const duplicate = join(f.dir, other);
		fs.copyFileSync(
			other.endsWith(".run") ? marker : join(f.dir, "response." + steps[0]),
			duplicate,
		);
		rmSync(marker);
		await assert.rejects(f.reconcile(steps[0]));
		denied(await f.call(`${entry} reconcile ${steps[0]}`));
		assert(!fs.readdirSync(f.dir).some((file) => file.startsWith("readback.")));
		rmSync(duplicate);
		assert.equal((await f.reconcile(steps[0])).terminal, true);
		assert(!existsSync(marker));
		await assert.rejects(f.cancel());
		assert.equal(f.state.posts.length, 1);
	});
}

function changeSubmissionBytes(dir) {
	const file = join(dir, "submit." + steps[0]);
	const bytes = readFileSync(file, "utf8") + "\n";
	writeFileSync(file, bytes);
	writeFileSync(
		join(dir, "response." + steps[0]),
		JSON.stringify({
			submission: createHash("sha256").update(bytes).digest("hex"),
			workflow_run_id: 9001,
		}),
	);
}

test("p3 closeout receipt: a different submission with the same timestamp cannot consume the cancellation", async (t) => {
	const f = await stoppedWorker(t);
	const submit = join(f.dir, "submit." + steps[0]);
	const response = join(f.dir, "response." + steps[0]);
	const raw = readFileSync(submit);
	const reply = readFileSync(response);
	f.state.onRead = (path) => {
		if (path.endsWith("/runs/9001")) {
			f.state.onRead = undefined;
			changeSubmissionBytes(f.dir);
		}
	};
	const result = await f.cancel();
	assert.equal(result.cancellation, "unknown");
	assert.equal(f.state.posts.length, 1);
	assert(existsSync(join(f.dir, "cancel.9001.intent")));
	assert(!existsSync(join(f.dir, "cancel.9001.result")));
	assert(!fs.readdirSync(f.dir).some((file) => file.startsWith("readback.")));
	writeFileSync(submit, raw);
	writeFileSync(response, reply);
	assert.equal((await f.cancel()).cancellation, "unknown");
	assert.equal(f.state.posts.length, 1);
});

for (const change of [
	"intent",
	"same-time submission",
	"reply",
	"number",
	"second reply",
	"unnumbered then conflicting number",
]) {
	test(`p3 closeout receipt: ${change} changes at the last remote read`, async (t) => {
		const f = nativeCaller(t);
		await f.reserve();
		await f.submit();
		f.revoke();
		f.finish("success");
		const stem = steps[0];
		const number = join(f.dir, stem + ".run");
		const response = join(f.dir, "response." + stem);
		const unnumbered = change.startsWith("unnumbered");
		if (unnumbered) rmSync(number);
		const originals = new Map(
			fs
				.readdirSync(f.dir)
				.map((name) => [name, readFileSync(join(f.dir, name))]),
		);
		let mutations = 0;
		f.state.onRead = (path) => {
			if (!path.endsWith("/runs/9001")) return;
			mutations++;
			if (change === "intent")
				writeFileSync(join(f.dir, stem + ".intent"), "{}");
			if (change === "reply") rmSync(response);
			if (change === "number" || unnumbered) writeFileSync(number, "9010\n");
			if (change === "second reply")
				fs.copyFileSync(response, join(f.dir, "response.deploy"));
			if (change === "same-time submission") changeSubmissionBytes(f.dir);
		};
		const target = unnumbered ? stem : 9001;
		const result = await f.reconcile(target);
		assert.equal(mutations, 1);
		assert.equal(result.terminal, false);
		assert(!fs.readdirSync(f.dir).some((file) => file.startsWith("readback.")));
		f.state.onRead = undefined;
		for (const name of fs.readdirSync(f.dir)) {
			if (!originals.has(name)) rmSync(join(f.dir, name));
		}
		for (const [name, bytes] of originals)
			writeFileSync(join(f.dir, name), bytes);
		assert.equal((await f.reconcile(target)).terminal, true);
		assert.equal(f.state.posts.length, 1);
	});
}

for (const status of [202, 0]) {
	test(`p3 closeout receipt: ${status || "lost"} cancel reply survives a late conflict without replay`, async (t) => {
		const f = await stoppedWorker(t);
		const { state, dir } = f;
		const reply = join(dir, "response." + steps[0]);
		const original = readFileSync(reply);
		state.status = status;
		state.onCancel = () => {
			f.finish("cancelled");
			state.onRead = (path) => {
				if (path.endsWith("/attempts/1")) rmSync(reply);
			};
		};
		const result = await f.cancel();
		assert.equal(result.cancellation, status ? "accepted" : "unknown");
		assert.equal(result.terminal, false);
		assert(!fs.readdirSync(dir).some((file) => file.startsWith("readback.")));
		assert(existsSync(join(dir, "cancel.9001.intent")));
		assert(existsSync(join(dir, "cancel.9001.result")));
		state.onRead = undefined;
		writeFileSync(reply, original);
		f.facts.now += 2 * 86_400_000;
		const observations = await Promise.all([f.cancel(), f.reconcile()]);
		for (const current of observations) {
			assert.equal(current.cancellation, result.cancellation);
			assert.equal(current.terminal, true);
			assert.equal(current.helm, "unknown");
			assert.equal(current.materials, "unknown");
		}
		assert.equal(state.posts.length, 2);
	});
}

test("a durable response without its number is read-only and cannot reserve or cancel", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.revoke();
	const marker = join(f.dir, steps[0] + ".run");
	rmSync(marker);
	const result = await f.reconcile(steps[0]);
	assert.equal(result.id, 9001);
	assert.equal(result.original, "in_progress");
	assert(!existsSync(marker));
	await assert.rejects(f.cancel());
	await assert.rejects(f.submit());
	assert.equal(f.state.posts.length, 1);
});

test("cancellation keeps immutable readbacks even when the workflow lookup fails after acceptance", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.revoke();
	f.state.onCancel = () => {
		f.state.onRead = (path) => {
			if (path.endsWith("/workflows/deploy-preview.yml")) throw Error("lost");
		};
	};
	const accepted = await f.cancel();
	assert.equal(accepted.cancellation, "accepted");
	assert.equal(accepted.original, "unknown");
	assert(!accepted.terminal);
	f.state.onRead = undefined;
	f.finish("success");
	const final = await f.reconcile();
	assert(final.terminal);
	const entries = fs
		.readdirSync(f.dir)
		.filter((name) => name.startsWith("readback.9001."));
	assert.equal(entries.length, 2);
	const reports = entries.map((name) => {
		const file = join(f.dir, name);
		assert.equal(fs.statSync(file).mode & 0o077, 0);
		return JSON.parse(readFileSync(file));
	});
	assert(
		reports.every(
			(row) =>
				row.id === 9001 &&
				row.cancellation === "accepted" &&
				row.ticket === reports[0].ticket,
		),
	);
	assert.deepEqual(reports.map((row) => row.original).sort(), [
		"success",
		"unknown",
	]);
	assert.equal(f.state.posts.length, 2);
});

test("namespace preparation is a separate writer report and never implies deployment or billing evidence", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	f.complete(steps[0]);
	await f.reserve(steps[1]);
	await f.submit(steps[1]);
	f.revoke();
	f.finish("cancelled");
	f.state.jobs.set(9001, {
		total_count: 1,
		jobs: [
			{
				id: 123,
				head_sha: merge,
				run_id: 9001,
				run_attempt: 1,
				status: "completed",
				conclusion: "success",
				name: "write / apply",
				steps: [
					{
						name: "Apply preview command",
						status: "completed",
						conclusion: "success",
					},
				],
			},
		],
	});
	f.state.log = JSON.stringify({
		slot: "p3",
		command: "prepare-namespace",
		state: "namespace-prepared",
		namespace: "agent-infra-preview-p3",
		namespaceUid: turn,
		passed: true,
		sourceSha: source,
		executor: { sha: merge, dispatchSha: merge, relation: "dispatch" },
	});
	const result = await f.cancel();
	assert.deepEqual(result.writerReported, { state: "namespace-prepared" });
	assert(!JSON.stringify(result).includes(turn));
	assert.equal(result.helm, "unknown");
	assert.equal(result.billing, "unknown");
	assert.equal(result.prepare, undefined);
	f.state.log = f.state.log.replace("preview-p3", "preview-p2");
	assert.equal((await f.reconcile()).writerReported, undefined);
	assert.equal(f.state.posts.length, 1);
});

test("a concurrent replacement of the numeric response cannot redirect a cancellation", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.revoke();
	f.state.onRead = (path) => {
		if (path.endsWith("/runs/9001"))
			writeFileSync(join(f.dir, steps[0] + ".run"), "9010\n");
	};
	const result = await f.cancel();
	assert.equal(result.cancellation, "unknown");
	assert.equal(f.state.posts.length, 1);
	await assert.rejects(f.cancel(9010));
});

test("an original response id cannot be rebound to a second intent even when the second number was lost", async (t) => {
	const f = nativeCaller(t);
	await f.reserve();
	await f.submit();
	f.revoke();
	fs.copyFileSync(
		join(f.dir, "response." + steps[0]),
		join(f.dir, "response.deploy"),
	);
	await assert.rejects(f.cancel());
	assert.equal(f.state.posts.length, 1);
});

function deploymentJobs(run, revision) {
	const entry = sourceJobs(run);
	for (const job of entry.jobs) {
		job.id += revision * 1000;
		if (job.name === "candidate") job.name = "candidate / candidate";
		const skipped = [
			"invalid_slot",
			"namespace_source",
			"status",
			"write / cleanup_images",
		].includes(job.name);
		job.conclusion = skipped ? "skipped" : "success";
		job.steps = skipped
			? []
			: [
					{
						status: "completed",
						conclusion: "success",
						name:
							job.name === "write / apply"
								? "Apply preview command"
								: "Set up job",
					},
				];
		if (job.name === "prepare")
			job.steps = [
				"Freeze parent source",
				"Upload parent source receipt",
				"Resolve preview images",
				"Upload resolved preview release",
			].map((name, i) => ({
				name,
				number: i + 3,
				status: "completed",
				conclusion: "success",
			}));
	}
	return entry;
}

// Use the real prior release selector and Daily reader. The fixture resolves
// its own synthetic parent once and serves the original members from ZIP.
async function installerSelector(t, dispatched) {
	const x = p3Release(t);
	if (!dispatched) x.prior.push(x.prepare);
	x.mirrorJob.steps.unshift({
		name: "Copy manifests to the internal registry",
		status: "completed",
		conclusion: "success",
	});
	const clock = t.mock.method(Date, "now", () => start);
	try {
		await x.execute();
	} finally {
		clock.mock.restore();
	}
	const parent = JSON.parse(readFileSync(x.parentFile));
	const release = JSON.parse(readFileSync(x.output));
	const exec = childProcess.execFileSync;
	if (dispatched) x.prior.push(x.prepare);
	t.after(() => {
		if (dispatched) assert.equal(x.dispatches.length, 1);
		else assert.deepEqual(x.dispatches, []);
		assert.deepEqual(x.mirrorDispatches, []);
	});
	return (state, branch) => {
		const prior = { ...state.current, name: "Deploy preview" };
		if (dispatched) {
			const when = (seconds) =>
				new Date(Date.parse(prior.created_at) + seconds * 1000).toISOString();
			for (const [child, start, end] of [
				[x.prepare, 1, 3],
				[x.mirror, 4, 5],
			]) {
				Object.assign(child, {
					created_at: when(start),
					run_started_at: when(start),
					updated_at: when(end),
				});
				const [page] = x.replies.get(
					"actions/runs/" + child.id + "/attempts/1/jobs?per_page=100",
				);
				for (const job of page.jobs)
					Object.assign(job, {
						started_at: when(start),
						completed_at: when(end),
					});
			}
		}
		x.replies.get("git/ref/heads/main").object.sha = branch.commit.sha;
		x.replies.set("compare/" + prior.head_sha + "..." + branch.commit.sha, {
			status: "ahead",
		});
		x.replies.set("actions/workflows/deploy-preview.yml", {
			id: prior.workflow_id,
			name: prior.name,
			path: workflow,
		});
		const route = "actions/runs/" + prior.id;
		x.replies.set(route, prior);
		x.replies.set(route + "/attempts/1", structuredClone(prior));
		const jobs = structuredClone(state.jobs.get(prior.id).jobs);
		const preparedAt = new Date(
			Date.parse(prior.run_started_at) + (dispatched ? 6000 : 1000),
		).toISOString();
		Object.assign(
			jobs.find((job) => job.name === "prepare"),
			{
				started_at: prior.run_started_at,
				completed_at: preparedAt,
			},
		);
		Object.assign(
			jobs.find((job) => job.name === "write / apply"),
			{
				started_at: preparedAt,
				completed_at: prior.updated_at,
			},
		);
		x.replies.set(route + "/attempts/1/jobs?per_page=100", x.jobs(jobs));
		Object.assign(parent, { parentRunId: prior.id, previousRun: prepared });
		const receipts = x.artifacts(prior, [
			["preview-parent-source-1", "preview-parent-source.json", parent],
			["preview-release-1", "preview-release.json", release],
		]);
		const daily = {
			id: 63,
			name: "Daily Gate",
			path: ".github/workflows/daily-gate.yml",
		};
		const run = x.run(
			42,
			daily,
			"workflow_dispatch",
			"main | daily-gate | " + source,
			1,
		);
		x.replies.set("actions/workflows/daily-gate.yml", daily);
		x.replies.set("actions/workflows/63/runs?branch=main&per_page=100", {
			workflow_runs: [run],
		});
		x.replies.set("actions/runs/42", run);
		const admitted = x.artifacts(run, [
			[
				"daily-gate-" + source + "-1",
				"daily.json",
				{
					sourceSha: source,
					validatorSha: run.head_sha,
					result: "success",
					run: "42",
					attempt: "1",
				},
			],
		]);
		const archives = new Map();
		for (const item of [
			...receipts,
			...x.prepareArtifacts,
			...x.mirrorArtifacts,
			...admitted,
		]) {
			const { file, value } = x.files.get(item.id);
			writeFileSync(join(x.env.RUNNER_TEMP, file), JSON.stringify(value));
			const zip = exec("zip", ["-q", "-", file], { cwd: x.env.RUNNER_TEMP });
			item.size_in_bytes = zip.length;
			item.digest = "sha256:" + createHash("sha256").update(zip).digest("hex");
			archives.set(item.id, zip);
		}
		const paths = [];
		state.artifacts = (args) => {
			const path = args.at(-1).slice(repo.length + 7);
			paths.push(path);
			const zip = /^actions\/artifacts\/(\d+)\/zip$/.exec(path);
			if (zip) return archives.get(Number(zip[1]));
			const named =
				/^actions\/runs\/(\d+)\/artifacts\?name=(.+)&per_page=2$/.exec(path);
			if (named) {
				const artifacts = x.replies
					.get("actions/runs/" + named[1] + "/artifacts?per_page=100")[0]
					.artifacts.filter((row) => row.name === named[2]);
				return Buffer.from(
					JSON.stringify({ artifacts, total_count: artifacts.length }),
				);
			}
			assert(!path.includes("dispatches"));
			if (
				path.startsWith("actions/workflows/62/runs?") &&
				path.includes("created=")
			)
				return Buffer.from(
					JSON.stringify([
						{ workflow_runs: x.mirrors, total_count: x.mirrors.length },
					]),
				);
			return Buffer.from(
				JSON.stringify(x.actions.api(path, args.includes("--paginate"))),
			);
		};
		const includeChildren = () => {
			state.additional = new Map();
			for (const [path, value] of x.replies) {
				if (
					/^actions\/(?:runs\/(?:71|81)\b|workflows\/(?:prepare-preview-images|mirror-images)\.yml$)/.test(
						path,
					)
				)
					state.additional.set(
						"repos/" + repo + "/" + path,
						Array.isArray(value) ? value[0] : value,
					);
			}
		};
		includeChildren();
		return { paths, run, prior, includeChildren, x };
	};
}

// This fixture cannot supply a run, select an issuer, replace the ledger or
// approve a package through the CLI. Only the missing release-holder observation
// is supplied in process at the same boundary as the authenticated result.
function isolateCurrent(t) {
	const url = new URL("../deploy/ack/p3-release.mjs", import.meta.url).href;
	const adapter =
		"data:text/javascript," +
		encodeURIComponent(
			`import { readP3InstalledApply as original } from ${JSON.stringify(url)};
		export function readP3InstalledApply(seen){
			const confirmed=original(seen);
			return confirmed && globalThis.testP3Decision ? Object.freeze({...confirmed,readCurrent:globalThis.testP3Decision}) : confirmed;
		}`,
		);
	const hooks = registerHooks({
		resolve(s, c, next) {
			if (
				c.parentURL?.endsWith("/preview-p3-post-install.ts") &&
				s.endsWith("/p3-release.mjs")
			)
				return next(adapter, c);
			return next(s, c);
		},
	});
	t.after(() => hooks.deregister());
}

async function currentSource(
	t,
	{
		stage = "ordinary",
		delay = 25000,
		dispatched = false,
		trial,
		large = false,
		measured = false,
		submitted = false,
		historicalOnly = false,
		beforeOrigin,
	} = {},
) {
	isolateCurrent(t);
	const originalExec = childProcess.execFileSync;
	const attach = await installerSelector(t, dispatched);
	const installedAt = submitted
		? submissionTime
		: Date.parse(measured ? "2026-12-29T09:00:00Z" : "2026-12-25T23:59:30Z");
	const original = submitted
		? await stoppedOriginals(t, "a".repeat(40))
		: remainingInstall(
				t,
				measured
					? undefined
					: (record) => {
							record.expiresAt = installedAt + 900000;
						},
				installedAt,
				measured ? measurementFixture : reviewedP3Fixture,
			);
	const { review } = original;
	const { installationId, clusterUid, record, executorSha } = review;
	const { materialVersion, configurationVersion, namespace } = record;
	const { reviewId, creation } = readReviewedP3Scope(
		review.get,
		executorSha,
		submitted ? "deploy" : "reserve",
		installedAt,
	);
	const submitAt = installedAt + 1000;
	const completedAt = submitAt + 8000;
	const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
	const digestOf = (values) => hash(JSON.stringify(values));
	const b64 = (value) =>
		Buffer.from(
			typeof value === "string" ? value : JSON.stringify(value),
		).toString("base64");
	const material = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		namespaceUid,
		version: materialVersion,
	};
	const materialFiles = { "material/pull.json": "json" };
	const relay = hash("synthetic original");
	let initialTrial;
	let initialTrialSha256;
	const templates = {};
	if (trial) {
		materialFiles["material/relay-key"] = "text";
		// The issuer's original order is neither lexical nor the installation loop's.
		const selections = ["pi", "opencode", "codex", "claude"].map(
			(templateId) => {
				const settings = {
					modelId: "test-" + templateId,
					modelOptionId: "choice-" + templateId,
					runtimeConfigVersion: "v1",
					reasoningLevel: "high",
				};
				templates[templateId] = settings;
				return {
					templateId,
					...settings,
					validFrom: installedAt - 100,
					expiresAt: completedAt + 500,
				};
			},
		);
		const record = {
			schemaVersion: 1,
			transport: "native",
			reference: "material/relay-key",
			configurationVersion,
			materialVersion,
			clusterUid,
			namespaceUid,
			installationId,
			purpose: "isolated-template-validation",
			subject: hash("test subject"),
			payer: hash("test payer"),
			keyVersion: hash("test version"),
			keySha256: hash(relay),
			templates: selections,
		};
		trial(record);
		initialTrial = b64(record);
		initialTrialSha256 = hash(Buffer.from(initialTrial, "base64"));
	}
	const capacity = b64({ sessions: 1 });
	const identities = ".secrets/p3/config/api/deployment-identities.json";
	const before = {
		schemaVersion: 1,
		slot: "p3",
		namespace,
		installationId,
		namespaceUid,
		sourceSha: source,
		version: configurationVersion,
		files: {
			"values-p3.yaml": b64("slot: p3"),
			"values-generic-chart-p3.yaml": b64("{}"),
			"environments/p3/lane.json": b64({
				environment: "p3",
				namespace,
				release: "agent-infra",
				cluster: { kubeSystemUid: clusterUid },
				images: { pullSecret: "test-pull" },
			}),
			"environments/p3/certificate.json": b64({}),
			"environments/p3/deploy-materials.json": b64({
				...material,
				files: materialFiles,
				initialTrialSha256,
			}),
			".secrets/p3/material/installation.json": b64({
				schemaVersion: 1,
				environment: "p3",
				namespace,
				installationId,
				namespaceUid,
			}),
			".secrets/p3/secrets.json": b64({
				items: {
					"test-pull": { keys: { ".dockerconfigjson": "material/pull.json" } },
				},
			}),
			".secrets/p3/evidence.json": b64({}),
			".secrets/p3/config/worker/session-capacity.json": capacity,
			[identities]: b64({ subjects: {} }),
		},
	};
	if (trial)
		before.files["environments/p3/template-preflight.json"] = b64({
			schemaVersion: 1,
			templates,
		});
	if (large) {
		for (const path of ["values-p3.yaml", "values-generic-chart-p3.yaml"]) {
			before.files[path] = b64(
				"#" +
					randomBytes(270 * 1024).toString("base64") +
					"\n" +
					Buffer.from(before.files[path], "base64"),
			);
		}
	}
	if (measured)
		before.files[".secrets/p3/evidence.json"] = b64({
			namespace: {
				initialNetwork: {
					applicationSha: source,
					executorSha: review.submission?.measuredMerge ?? executorSha,
					inputsSha256: initialInputsSha256(before),
				},
			},
		});
	const archived = gzipSync(JSON.stringify(before), { level: 1 });
	const originalBinding = previewConfigurationPackageBinding(before, archived);
	const configuration = originalBinding.packageSha256;
	// Seal the exact historical package before the handoff. The material
	// registration stays at RV0 even when source and target both carry RV1.
	const registration = {
		uid: "11111111-1111-4111-8111-111111111111",
		resourceVersion: "10",
	};
	const seal = submitted
		? sealedTestInput(review, original.scope, {
				configuration: originalBinding,
				uid: registration.uid,
				rv0: registration.resourceVersion,
				rv1: "11",
			})
		: undefined;
	const f = submitted ? handoffNetwork(original, true, seal) : original;
	const { facts, state } = f;
	assert.equal(await f.reserve(), null);
	facts.now = submitAt;
	assert.deepEqual(await f.submit(), { id: state.id, submission: "received" });
	const handover = seal && !historicalOnly;
	const sourceIdentity = handover ? seal.input.source : registration;
	let firstReceipt;
	if (handover) {
		const receipt = releaseReceipt(
			{ ...review, received: state.current, now: submitAt + 5000 },
			original.scope,
			(r) => {
				r.purpose = "6045-p3-first-submit-receipt-v2";
				r.networkEvidenceId = f.network.locked.networkEvidenceId;
			},
		);
		firstReceipt = receipt.raw;
		review.responses.set(receipt.route + 1, [f.network.issue, receipt.row()]);
	}
	f.finish("success");
	const run = state.id;
	const revision = 9;
	for (const row of [state.current, state.first]) {
		row.run_started_at = row.created_at;
		row.updated_at = new Date(completedAt).toISOString();
		row.workflow_id = facts.runs[0].workflow_id;
	}
	const jobs = deploymentJobs(state.current, revision);
	state.jobs.set(run, jobs);
	const apply = jobs.jobs.find((job) => job.name === "write / apply");
	const deployment = {
		slot: "p3",
		command: "deploy",
		passed: true,
		executor: {
			dispatchSha: executorSha,
			sha: executorSha,
			relation: "dispatch",
		},
		revision,
		sourceSha: source,
		p3: {
			stage: "install",
			run,
			attempt: 1,
			previousRun: prepared,
			configuration,
		},
	};
	const log = f.prefix + "actions/jobs/" + apply.id + "/logs";
	state.logs.set(log, JSON.stringify(deployment));
	const control = "agent-infra-preview-control";
	const prefix = "agent-infra.agora.io/";
	const object = (
		name,
		digit,
		resourceVersion,
		data,
		annotations = {},
		ns = control,
	) => ({
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			namespace: ns,
			uid: digit.repeat(8) + "-1111-4111-8111-111111111111",
			resourceVersion,
			annotations,
		},
		data,
	});
	const old = object(
		"p3-input-source",
		"1",
		sourceIdentity.resourceVersion,
		{
			...(handover && { [firstNetworkKey]: seal.input.encoded }),
			[previewConfigurationPackageKey]: archived.toString("base64"),
			[previewConfigurationBindingKey]: b64(originalBinding),
		},
		{ [previewConfigurationMarker]: installationId },
	);
	assert.equal(old.metadata.uid, sourceIdentity.uid);
	const files = {
		...before.files,
		[previewConfigurationArchivePath]: configurationArchiveBytes(
			before,
			archived,
		).toString("base64"),
		[previewConfigurationVersionPath]: configurationVersionBytes(
			before,
			archived,
		).toString("base64"),
	};
	const packed = gzipSync(JSON.stringify(files));
	const binding = {
		slot: "p3",
		p3Stage: "install",
		commit: source,
		run: String(run),
		attempt: "1",
		previousRun: prepared,
		previousAttempt: 1,
		previousVersion: "55555555-5555-4555-8555-555555555555",
		configurationVersion,
		configurationSha256: configuration,
		sha256: hash(packed),
		reviewId,
		sourceIdentity,
		...(handover && { firstReceipt, ...f.network.locked }),
	};
	const supplied = Buffer.from(JSON.stringify({ synthetic: true }));
	const operation = initialRegistryOperation(
		before,
		sourceIdentity.uid,
		creation?.reviewId ?? reviewId,
		creation?.executorSha ?? executorSha,
		binding.previousVersion,
	);
	const receipt = hash("test create receipt");
	const retained = b64({
		reviewId: creation?.reviewId ?? reviewId,
		executorSha: creation?.executorSha ?? executorSha,
		previousVersion: binding.previousVersion,
		operation,
		receipt,
		supplied: suppliedInitialRegistry(operation, receipt, supplied),
	});
	old.data[initialRegistryKey] = retained;
	binding.initialRegistrySha256 = initialRegistryPublication(
		sourceIdentity,
		configuration,
		retained,
		String(run),
		"1",
	);
	const target = object("p3-deploy-input", "2", "20", {
		...(handover && { [firstNetworkKey]: seal.input.encoded }),
		"inputs.gz": packed.toString("base64"),
		"binding.json": b64(binding),
	});
	const status = object(
		"preview-slot-status",
		"3",
		"30",
		Object.fromEntries(
			Object.entries({
				state: "deployed",
				slot: "p3",
				branch: "main",
				sourceSha: source,
				namespaceUid,
				configurationVersion,
				revision: String(revision),
				runId: String(run),
				attempt: "1",
			}).map(([name, value]) => [name, b64(value)]),
		),
		{},
		namespace,
	);
	const materialBinding = JSON.stringify({
		initialRegistry: { source: registration, encoded: retained },
		initialTrial,
		...material,
		configSha256: digestOf({
			files: Object.entries(materialFiles),
			keys: [
				JSON.stringify([
					"test-pull",
					".dockerconfigjson",
					"material/pull.json",
				]),
			],
			initialTrialSha256,
		}),
		clusterUid,
	});
	const delivery = JSON.stringify({
		"material/pull.json": supplied.toString("base64"),
		"material/relay-key": trial ? b64(relay) : undefined,
	});
	const materials = object(
		"p3-deploy-material-source",
		"4",
		"40",
		{ "binding.json": b64(materialBinding), "material.json": b64(delivery) },
		{ [prefix + "preview-deploy-material-source"]: "p3" },
	);
	const active = {
		metadata: {
			name: namespace,
			uid: namespaceUid,
			labels: {
				[prefix + "environment"]: "p3",
				[prefix + "preview-status"]: "ready",
				[prefix + "bootstrap-id"]: installationId,
			},
		},
	};
	const cluster = { metadata: { name: "kube-system", uid: clusterUid } };
	const userInfo = {
		username: "synthetic-installer",
		groups: ["test-installers"],
	};
	const auth = {
		kind: "SelfSubjectReview",
		apiVersion: "authentication.k8s.io/v1",
		status: { userInfo },
	};
	const values = {
		previewSlot: {
			slot: "p3",
			sourceSha: source,
			branch: "main",
			runId: String(run),
			attempt: "1",
		},
		postgres: { bootstrapInstallationId: installationId },
		agentWorkloadScheduling: {
			enabled: true,
			compute: "eci",
			architecture: "amd64",
		},
		sessionRuntimeScheduling: {
			enabled: true,
			compute: "eci",
			architecture: "amd64",
		},
		configuration: {
			api: {},
			worker: {
				"session-capacity.json": capacity,
				"execution-capacity-profiles.json": b64({}),
			},
		},
	};
	const snapshot = {
		source,
		capacity: hash(Buffer.from(capacity, "base64")),
		files: {
			"worker/execution-capacity-profiles.json": b64({}),
			["evidence/capacity/" + hash("{}") + ".json"]: b64({}),
		},
	};
	for (const id of ["codex", "claude", "opencode", "pi"]) {
		const name = "template-validation-" + id + ".json";
		values.configuration.api[name] = b64({ id });
		snapshot.files["api/" + name] = b64({ id });
		snapshot.files["evidence/template-validation/" + id + "/candidate.json"] =
			b64({
				templateId: id,
				validatedAt: installedAt,
				validUntil: installedAt + 3600000,
			});
		snapshot.files["evidence/template-validation/" + id + "/preflight.json"] =
			b64({ id });
	}
	values.deploymentPreflightResults = pack(snapshot, []);
	const now = installedAt + delay;
	facts.now = now;
	const start = now - 1000;
	const expiresAt = now + 1200000;
	const next = structuredClone(before);
	next.version = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	next.files[identities] = b64({
		subjects: { owner: { userId: "synthetic-login" } },
	});
	const descriptor = {
		schemaVersion: 1,
		kind: "p3-ordinary-diff",
		previousApply: {
			run,
			attempt: 1,
			creator: { run, attempt: 1 },
			source: sourceIdentity,
			snapshot: ordinaryPackageSnapshot(before, revision),
		},
		diffDigest: ordinaryDiffDigest(before, next),
		purpose: "record the first login",
		startsAt: start,
		expiresAt,
	};
	next.files[previewOrdinaryDiffPath] = b64(descriptor);
	const proposed = ordinaryPackageSnapshot(next, revision);
	const bytes = gzipSync(JSON.stringify(next), { level: 9 });
	const objectHash = ({ metadata }) =>
		digestOf([metadata.uid, metadata.resourceVersion]);
	const approval = {
		stage,
		taskId: facts.dispatch.task_id,
		revokedAt: null,
		bindingSha256: record.bindingSha256,
		installerSha256: hash(userInfo.username),
		installerGroupsSha256: digestOf(userInfo.groups),
		previousApply: {
			materialsSha256: descriptor.previousApply.snapshot.materialsSha256,
			manifestSha256: descriptor.previousApply.snapshot.manifestSha256,
			run,
			attempt: 1,
			executorSha,
			completedAt,
			revision,
			reviewId,
			sourceSha256: objectHash(old),
			targetSha256: objectHash(target),
			statusSha256: objectHash(status),
			archiveSha256: hash(
				Buffer.from(values.deploymentPreflightResults, "base64"),
			),
			configurationVersion,
			packageSha256: configuration,
			materialVersion,
			materialSha256: digestOf([
				objectHash(materials),
				hash(materialBinding),
				hash(delivery),
			]),
		},
		ordinary: {
			descriptorSha256: digestOf(descriptor),
			purposeSha256: hash(descriptor.purpose),
			diffDigest: descriptor.diffDigest,
			configurationVersion: next.version,
			packageSha256: hash(bytes),
			ordinaryPackageSha256: proposed.ordinaryPackageSha256,
			materialVersion,
			materialsSha256: proposed.materialsSha256,
			manifestSha256: proposed.manifestSha256,
		},
		start,
		expiresAt,
		businessUntil: now + 900000,
		closeoutMs: 60000,
		workMs: {
			configuration: 10000,
			materials: 10000,
			reserve: 10000,
			deploy: 10000,
			precheck: 10000,
			prepare: 10000,
			publish: 10000,
			apply: 10000,
		},
	};

	const native = childProcess.execFileSync;
	const initial = { ...review, responses: structuredClone(review.responses) };
	const provider = stage === "ordinary" ? undefined : stage;
	const rule = provider
		? { purpose: "6045-p3-post-install-pair", provider }
		: { purpose: "6045-p3-post-install-ordinary" };
	// Neither static document contains the run, the approved change nor its window.
	const reviewed = postInstallOriginFixture(
		t,
		Buffer.from(JSON.stringify(rule, null, 2) + "\n"),
		{ advance: true, now: installedAt + 5000, initial, provider, beforeOrigin },
	);
	const path =
		".github/p3-post-install-6045-" +
		(provider ? "pair-" + provider : "ordinary") +
		".json";
	const { pr, gate, base, merge, reviewedHead, blob, mergedAt } = reviewed;
	approval.executorSha = reviewed.executorSha;
	approval.reviewId = digestOf([
		repo,
		path,
		String(pr.number),
		base,
		reviewedHead,
		String(gate.id),
		String(Date.parse(gate.completed_at)),
		merge,
		String(mergedAt),
		blob,
	]);
	if (provider) delete approval.ordinary;
	const selected = attach(state, reviewed.branch);
	const priorPath = "contents/" + permit + "?ref=" + executorSha;
	review.responses.set(priorPath, f.sources.github(f.prefix + priorPath));
	facts.branch = reviewed.branch;
	review.responses.set("branches/main", reviewed.branch);
	const publicRead = childProcess.execFileSync;
	const environment = process.env;
	const config = join(f.sources.home, "synthetic-config");
	const releases = [
		{
			name: "agent-infra",
			namespace,
			status: "deployed",
			revision: String(revision),
		},
	];
	const io = {
		puts: [],
		reads: [],
		current: structuredClone(old),
		archiveReads: 0,
		rights: "yes",
	};
	t.mock.method(childProcess, "execFileSync", (bin, args, opts) => {
		if (bin === "git" || bin === "/usr/bin/curl") {
			if (bin === "/usr/bin/curl") io.beforePublic?.(reviewed.reads.length + 1);
			const answer = publicRead(bin, args, opts);
			return bin === "git" && io.gitReply ? io.gitReply(args, answer) : answer;
		}
		if (bin === "kubectl") {
			assert.deepEqual(args.slice(0, 3), [
				"--kubeconfig",
				config,
				"--request-timeout=20s",
			]);
			return kube(args.slice(3), opts.input);
		}
		if (bin === "helm") {
			assert.deepEqual(args.slice(0, 2), ["--kubeconfig", config]);
			assert.deepEqual(args.slice(-4), [
				"--namespace",
				namespace,
				"-o",
				"json",
			]);
			const list = args[2] === "list";
			assert.deepEqual(
				args.slice(2, -4),
				list
					? ["list", "--all", "--filter", "^agent-infra$"]
					: ["get", "values", "agent-infra", "--revision", String(revision)],
			);
			if (!list) io.archiveReads++;
			return JSON.stringify(list ? releases : values);
		}
		return native(bin, args, opts);
	});
	syncBuiltinESMExports();
	t.after(() => {
		process.env = environment;
		// Both original transports wrap execFileSync. Clear the nested
		// trackers before the next case builds its own independent graph.
		t.mock.reset();
		childProcess.execFileSync = originalExec;
		syncBuiltinESMExports();
		assert.equal(state.posts.length, 1);
	});
	// Both concurrent calls share one local installer until the subtest ends.
	const installerEnv = { ...environment, AGENT_INFRA_KUBECONFIG: config };
	delete installerEnv.GITHUB_ACTIONS;
	process.env = installerEnv;
	const expected = {
		version: before.version,
		resourceVersion: sourceIdentity.resourceVersion,
	};
	const kube = (args, body) => {
		const cmd = args.join(" ");
		if (args[0] === "replace") {
			assert.equal(cmd, "replace -f - -o name");
			const replacement = JSON.parse(body);
			io.puts.push(structuredClone(replacement));
			assert.deepEqual(replacement.metadata, old.metadata);
			if (io.interrupt) throw Error("interrupted before response");
			io.current = replacement;
			io.current.metadata.resourceVersion = "51";
			io.afterPut?.();
			if (io.lost) throw Error("response lost");
			return io.reply ?? "secret/p3-input-source";
		}
		io.reads.push(cmd);
		io.onRead?.(cmd);
		const objects = new Map([
			["get namespace kube-system -o json", cluster],
			["get namespace " + namespace + " -o json", active],
			[
				"get secret p3-input-source -n " +
					control +
					" --ignore-not-found -o json",
				io.current,
			],
			["get secret p3-deploy-input -n " + control + " -o json", target],
			["get secret preview-slot-status -n " + namespace + " -o json", status],
			[
				"get secret p3-deploy-material-source -n " + control + " -o json",
				materials,
			],
			["auth whoami -o json", auth],
		]);
		if (cmd === "auth can-i update secret/p3-input-source -n " + control)
			return io.rights;
		assert(objects.has(cmd), "unexpected installer read");
		return JSON.stringify(objects.get(cmd));
	};
	const inbox = join(f.sources.home, ".local/state/agent-infra/private/inbox");
	mkdirSync(inbox, { recursive: true, mode: 0o700 });
	const file = join(inbox, "package.gz");
	writeFileSync(file, bytes, { mode: 0o600 });
	const argv = process.argv;
	t.after(() => {
		process.argv = argv;
		delete globalThis.testP3Decision;
	});
	const provision = async () => {
		process.argv = [
			argv[0],
			"deploy/ack/preview-configuration-package.ts",
			"provision",
			"p3",
			file,
			expected.version,
			expected.resourceVersion,
		];

		try {
			return await provisionPreviewConfigurationFile();
		} finally {
			f.untouched();
		}
	};
	const deadline =
		approval.businessUntil -
		approval.closeoutMs -
		Object.values(approval.workMs).reduce((sum, ms) => sum + ms, 0);
	io.currentReads = 0;
	globalThis.testP3Decision = () => {
		io.currentReads++;
		io.onCurrent?.();
		return approval;
	};
	const journal = () =>
		fs
			.readdirSync(join(f.dir, ".."))
			.filter((name) => name.startsWith("p3-6045-ordinary-"));
	return {
		...f,
		now,
		io,
		file,
		selected,
		reviewed,
		values,
		auth,
		binding,
		target,
		materials,
		old,
		apply,
		approval,
		next,
		descriptor,
		b64,
		provision,
		deadline,
		journal,
	};
}

test("installer source readback: the two returns decode the exact acknowledged bytes", async (t) => {
	const f = await currentSource(t);
	const proposal = readFileSync(f.file);
	const unzip = zlib.gunzipSync;
	const observations = [];
	t.mock.method(zlib, "gunzipSync", (input, options) => {
		if (proposal.equals(input)) observations.push(f.journal().length);
		return unzip(input, options);
	});
	syncBuiltinESMExports();
	const written = await f.provision();
	assert.equal(written.packageSha256, f.approval.ordinary.packageSha256);
	fs.unlinkSync(f.file);
	assert.deepEqual(await f.provision(), written);
	assert.deepEqual(observations, [0, 2, 2]);
	assert.equal(f.io.puts.length, 1);
	assert.equal(
		f.io.reads.filter((s) => s.startsWith("get secret p3-input-source "))
			.length,
		4,
	);
	// Public callers cannot select the post-install grammar, even with the right digest.
	assert.throws(() =>
		decodePreviewConfigurationPackage(
			proposal.toString("base64"),
			f.approval.ordinary,
		),
	);
});

test("installer source readback: a package larger than a single file can be read again without the proposal", async (t) => {
	const f = await currentSource(t, { large: true });
	assert(readFileSync(f.file).length > 512 * 1024);
	const written = await f.provision();
	fs.unlinkSync(f.file);
	assert.deepEqual(await f.provision(), written);
	assert.equal(f.io.puts.length, 1);
});

test("installer source readback: an expired issuance in original order is history at both checks", async (t) => {
	const f = await currentSource(t, { trial: () => {} });
	const prior = structuredClone(f.materials);
	const written = await f.provision();
	assert.equal(written.packageSha256, f.approval.ordinary.packageSha256);
	assert.equal(
		f.io.reads.filter((r) =>
			r.startsWith("get secret p3-deploy-material-source "),
		).length,
		2,
	);
	assert.equal(f.io.puts.length, 1);
	assert.deepEqual(f.materials, prior);
	fs.unlinkSync(f.file);
	assert.deepEqual(await f.provision(), written);
	assert.equal(f.io.puts.length, 1);
});

test("installer source readback: a decoding failure cannot turn a recorded reply into an unknown write", async (t) => {
	const f = await currentSource(t);
	const raw = readFileSync(f.file);
	const unzip = zlib.gunzipSync;
	let fail = true;
	t.mock.method(zlib, "gunzipSync", (input, options) => {
		if (fail && raw.equals(input) && f.journal().length === 2)
			throw new Error("synthetic readback failure");
		return unzip(input, options);
	});
	syncBuiltinESMExports();
	await assert.rejects(f.provision(), /PREVIEW_ORDINARY_SOURCE_INVALID/);
	assert.equal(f.journal().length, 2);
	fs.unlinkSync(f.file);
	await assert.rejects(f.provision(), /PREVIEW_ORDINARY_SOURCE_INVALID/);
	fail = false;
	assert.equal(
		(await f.provision()).packageSha256,
		f.approval.ordinary.packageSha256,
	);
	assert.equal(f.io.puts.length, 1);
});

test("installer source readback: preserve registration, issuance and complete material bytes", async (t) => {
	const decode = (encoded) => JSON.parse(Buffer.from(encoded, "base64"));
	const hash = (raw) => createHash("sha256").update(raw).digest("hex");
	const signed = () => {};
	const invalid = /PREVIEW_ORDINARY_SOURCE_INVALID/;
	const missing = /PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE/;
	// Recommit the outer material to isolate checks against the sealed install.
	function alter(f, change) {
		const {
			metadata: { uid, resourceVersion },
			data,
		} = f.materials;
		const binding = decode(data["binding.json"]);
		const delivery = decode(data["material.json"]);
		change(binding, delivery, f.b64);
		data["binding.json"] = f.b64(binding);
		data["material.json"] = f.b64(delivery);
		f.approval.previousApply.materialSha256 = hash(
			JSON.stringify([
				hash(JSON.stringify([uid, resourceVersion])),
				hash(JSON.stringify(binding)),
				hash(JSON.stringify(delivery)),
			]),
		);
	}
	for (const [label, trial, change] of [
		["no issuance for a pinned package", signed, (b) => delete b.initialTrial],
		[
			"uncommitted issuance on a legacy package",
			undefined,
			(b, _, b64) => {
				b.initialTrial = b64({});
			},
		],
		[
			"unexpected registration field",
			signed,
			(b) => {
				b.other = true;
			},
		],
		[
			"changed registration",
			signed,
			(b) => {
				b.configSha256 = hash("other");
			},
		],
		[
			"same entries reordered",
			signed,
			(b, _, b64) => {
				const r = decode(b.initialTrial);
				r.templates.reverse();
				b.initialTrial = b64(r);
			},
		],
		[
			"same issuance parsed from different bytes",
			signed,
			(b, _, b64) => {
				b.initialTrial = b64(JSON.stringify(decode(b.initialTrial)) + "\n");
			},
		],
		[
			"another delivered key",
			signed,
			(_, d, b64) => {
				d["material/relay-key"] = b64(hash("different"));
			},
		],
		[
			"pinned to another installation version",
			(r) => {
				r.configurationVersion = r.materialVersion;
			},
		],
		[
			"a repeated template under the committed digest",
			(r) => {
				r.templates[0] = r.templates[1];
			},
		],
		[
			"a different model under the committed digest",
			(r) => {
				r.templates[0].modelId = "other";
			},
		],
	])
		await t.test(label, async (t) => {
			const f = await currentSource(t, { trial });
			if (change) alter(f, change);
			fs.unlinkSync(f.file);
			await assert.rejects(f.provision(), missing);
			assert.deepEqual(f.io.puts, []);
			assert.deepEqual(f.journal(), []);
		});
	for (const [label, iteration, field, reason] of [
		["changed outer delivery bytes", 1, "material.json", invalid],
		["changed outer binding bytes on final read", 2, "binding.json", invalid],
		["issuance removed on final read", 2, "", missing],
	])
		await t.test(label, async (t) => {
			const f = await currentSource(t, { trial: signed });
			let reads = 0;
			f.io.onRead = (cmd) => {
				if (
					!cmd.startsWith("get secret p3-deploy-material-source ") ||
					++reads !== iteration
				)
					return;
				const data = f.materials.data;
				if (field)
					data[field] = f.b64(JSON.stringify(decode(data[field])) + "\n");
				else {
					const b = decode(data["binding.json"]);
					delete b.initialTrial;
					data["binding.json"] = f.b64(b);
				}
			};
			await assert.rejects(f.provision(), reason);
			assert.equal(reads, iteration);
			assert.deepEqual(f.io.puts, []);
			assert.deepEqual(f.journal(), []);
		});
});

test("installer current decision: confirmed Apply, selection and the same live decision precede the private read and replace", async (t) => {
	const missing = /PREVIEW_P3_CURRENT_DECISION_UNAVAILABLE/;
	const unconfirmed = /PREVIEW_ORDINARY_WRITE_UNCONFIRMED/;
	const invalid = /PREVIEW_ORDINARY_SOURCE_INVALID/;
	const prior = /PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/;
	const stage = /PREVIEW_ORDINARY_STAGE_UNAVAILABLE/;
	const auth = /PREVIEW_P3_SCOPE_UNVERIFIED/;
	const readCount = (f, name) =>
		f.io.reads.filter((row) => row.startsWith("get secret " + name + " "))
			.length;
	const original = (f) =>
		f.selected.paths.filter((p) => p === "actions/runs/42").length;
	const noWrite = (f) => {
		assert.deepEqual(f.io.puts, []);
		assert.deepEqual(f.journal(), []);
	};
	const environment = process.env;
	const argv = process.argv;
	const restored = () => {
		assert(process.env === environment);
		assert(process.argv === argv);
	};
	t.beforeEach(restored);
	t.after(restored);
	await t.test(
		"the installer CLI refuses Actions before any lookup",
		async (t) => {
			const f = await currentSource(t);
			assert(process.env !== environment);
			process.env.GITHUB_ACTIONS = "true";
			const requests = f.state.requests.length;
			await assert.rejects(f.provision(), { code: "ERR_ASSERTION" });
			assert.equal(f.state.requests.length, requests);
			assert.equal(f.io.currentReads, 0);
			assert.deepEqual(f.reviewed.reads, []);
			assert.deepEqual(f.io.reads, []);
			noWrite(f);
		},
	);
	await t.test(
		"ordinary after main advances, acknowledged once and read back on reentry",
		async (t) => {
			const f = await currentSource(t);
			const written = await f.provision();
			assert.equal(written.packageSha256, f.approval.ordinary.packageSha256);
			assert.equal(f.io.puts.length, 1);
			assert.equal(f.reviewed.reads.length, 6);
			assert.equal(original(f), 2);
			assert.equal(readCount(f, "p3-input-source"), 3);
			assert.equal(readCount(f, "p3-deploy-input"), 2);
			assert.equal(readCount(f, "p3-deploy-material-source"), 2);
			assert.equal(f.journal().length, 2);
			assert.equal(
				f.io.current.data[initialRegistryKey],
				f.old.data[initialRegistryKey],
			);
			fs.unlinkSync(f.file);
			assert.deepEqual(await f.provision(), written);
			assert.equal(f.io.puts.length, 1);
			assert.equal(readCount(f, "p3-input-source"), 4);
			f.io.current.metadata.resourceVersion = "52";
			await assert.rejects(f.provision(), unconfirmed);
			assert.equal(f.io.puts.length, 1);
		},
	);
	await t.test(
		"no ordinary change checks only the Codex pair and retains the recovery stop",
		async (t) => {
			const f = await currentSource(t, { stage: "codex" });
			fs.unlinkSync(f.file);
			await assert.rejects(f.provision(), /PREVIEW_P3_RECOVERY_UNPROVEN/);
			assert.equal(f.reviewed.reads.length, 3);
			assert.equal(original(f), 1);
			assert.deepEqual(f.io.reads, []);
			noWrite(f);
		},
	);
	for (const [label, change, error] of [
		[
			"no holder observation despite a confirmed Apply",
			() => {
				delete globalThis.testP3Decision;
			},
			missing,
		],
		[
			"response absent from the original submit",
			(f) => fs.unlinkSync(join(f.dir, "response.deploy")),
			prior,
		],
		[
			"prior attempt time moved",
			(f) => {
				f.state.first.run_started_at = new Date(f.now).toISOString();
			},
			prior,
		],
		[
			"different Apply job",
			(f) => {
				f.apply.conclusion = "failure";
			},
			prior,
		],
		[
			"different issuance",
			(f) => {
				f.approval.bindingSha256 = "b".repeat(64);
			},
			missing,
		],
		[
			"wrong review",
			(f) => {
				f.approval.reviewId = "a".repeat(64);
			},
			auth,
		],
		[
			"already revoked",
			(f) => {
				f.approval.revokedAt = f.now;
			},
			missing,
		],
		[
			"equal remaining time",
			(f) => {
				f.facts.now = f.deadline;
			},
			missing,
		],
		[
			"wrong previous revision",
			(f) => {
				f.approval.previousApply.revision++;
			},
			missing,
		],
		[
			"Daily no longer reusable",
			(f) => {
				f.selected.run.conclusion = "failure";
			},
			/Daily Gate reuse unavailable/,
		],
		[
			"selection no longer successful",
			(f) => {
				f.selected.prior.conclusion = "failure";
			},
			/PREVIEW_CHILD_FAILED/,
		],
	])
		await t.test(
			label +
				" denies before even opening the file or reading the control source",
			async (t) => {
				const f = await currentSource(t);
				change(f);
				fs.unlinkSync(f.file);
				await assert.rejects(f.provision(), error);
				assert.deepEqual(f.io.reads, []);
				noWrite(f);
			},
		);
	for (const [label, change, error] of [
		[
			"no update privilege",
			(f) => {
				f.io.rights = "no";
			},
			invalid,
		],
		[
			"other installer",
			(f) => {
				f.auth.status.userInfo.username = "other";
			},
			invalid,
		],
		[
			"wrong delivered receipt",
			(f) => {
				f.target.data["binding.json"] = f.b64({
					...f.binding,
					initialRegistrySha256: "0".repeat(64),
				});
			},
			stage,
		],
		[
			"different material registration",
			(f) => {
				f.materials.metadata.resourceVersion = "41";
			},
			invalid,
		],
		...["normal", "abort"].map((mode) => [
			"already recorded " + mode + " decision",
			(f) => {
				const meta = f.io.current.metadata;
				meta.annotations["agent-infra.agora.io/p3-ordinary-reclaim"] =
					JSON.stringify({
						schemaVersion: 1,
						mode,
						uid: meta.uid,
						resourceVersion: meta.resourceVersion,
						creator: f.descriptor.previousApply.creator,
						complete: true,
					});
			},
			invalid,
		]),
		[
			"wrong installer receipt",
			(f) => {
				delete f.io.current.data[initialRegistryKey];
			},
			stage,
		],
		[
			"same UID but new control version",
			(f) => {
				f.io.current.metadata.resourceVersion = "11";
			},
			invalid,
		],
		[
			"wrong Helm revision owner",
			(f) => {
				f.values.previewSlot.runId = String(prepared);
			},
			/PREVIEW_PREFLIGHT_ARCHIVE_MISMATCH/,
		],
	])
		await t.test(
			label + " prevents decoding even a matching proposal",
			async (t) => {
				const f = await currentSource(t);
				change(f);
				fs.unlinkSync(f.file);
				await assert.rejects(f.provision(), error);
				noWrite(f);
			},
		);
	for (const [label, change, error] of [
		[
			"different compressed bytes for identical JSON",
			(f) => {
				writeFileSync(f.file, gzipSync(JSON.stringify(f.next), { level: 1 }));
			},
			invalid,
		],
		[
			"unreviewed purpose",
			(f) => {
				f.approval.ordinary.purposeSha256 = "a".repeat(64);
			},
			/PREVIEW_ORDINARY_DIFF_UNAVAILABLE/,
		],
		[
			"second origin is no longer protected",
			(f) => {
				f.io.beforePublic = (n) => {
					if (n === 4) f.reviewed.branch.protected = false;
				};
			},
			auth,
		],
		[
			"second release check revoked",
			(f) => {
				f.io.beforePublic = (n) => {
					if (n === 4) f.approval.revokedAt = f.now;
				};
			},
			missing,
		],
		[
			"lost issuer during last read",
			(f) => {
				f.io.onRead = () => {
					if (readCount(f, "p3-input-source") === 2)
						f.io.onCurrent = () => {
							throw Error("lost issuer");
						};
				};
			},
			missing,
		],
		[
			"late source drift",
			(f) => {
				f.io.onRead = () => {
					if (readCount(f, "p3-input-source") === 2)
						f.io.current.metadata.resourceVersion = "20";
				};
			},
			stage,
		],
	])
		await t.test(label + " cannot create a write intent", async (t) => {
			const f = await currentSource(t);
			change(f);
			await assert.rejects(f.provision(), error);
			noWrite(f);
		});
	await t.test(
		"two matching requests across UTC midnight compete for one original intent",
		async (t) => {
			const f = await currentSource(t, { delay: 65000 });
			assert.notEqual(
				new Date(f.approval.previousApply.completedAt).getUTCDate(),
				new Date(f.now).getUTCDate(),
			);
			const decisions = await Promise.allSettled([
				f.provision(),
				f.provision(),
			]);
			const accepted = decisions.filter((r) => r.status === "fulfilled");
			assert.equal(accepted.length, 1);
			assert.equal(accepted[0].value.version, f.next.version);
			const denied = decisions.find((r) => r.status === "rejected");
			assert.match(
				denied.reason.message,
				/PREVIEW_ORDINARY_(WRITE_UNCONFIRMED|STAGE_UNAVAILABLE)/,
			);
			assert.equal(f.io.puts.length, 1);
			assert.equal(f.journal().length, 2);
		},
	);
	await t.test(
		"interruption before claiming can resume only after the original reads",
		async (t) => {
			const f = await currentSource(t);
			f.io.beforePublic = (n) => {
				if (n === 4) throw Error("interrupted");
			};
			await assert.rejects(f.provision(), auth);
			noWrite(f);
			delete f.io.beforePublic;
			assert.equal((await f.provision()).version, f.next.version);
			assert.equal(f.reviewed.reads.length, 9);
			assert.equal(f.io.puts.length, 1);
		},
	);
	await t.test(
		"time reaches the exclusive bound after claiming and before sending",
		async (t) => {
			const f = await currentSource(t);
			f.io.onCurrent = () => {
				if (f.journal().length) f.facts.now = f.deadline;
			};
			await assert.rejects(f.provision(), missing);
			assert.equal(f.journal().length, 1);
			delete f.io.onCurrent;
			f.facts.now = f.now;
			await assert.rejects(f.provision(), unconfirmed);
			assert.deepEqual(f.io.puts, []);
		},
	);
	await t.test(
		"timely send with a late original reply records only the observed replacement",
		async (t) => {
			const f = await currentSource(t);
			f.facts.now = f.deadline - 1;
			f.io.afterPut = () => {
				f.facts.now = f.deadline;
			};
			assert.equal((await f.provision()).version, f.next.version);
			assert.equal(f.journal().length, 2);
			await assert.rejects(f.provision(), missing);
			assert.equal(f.io.puts.length, 1);
		},
	);
	for (const [label, change] of [
		[
			"no response before mutation",
			(f) => {
				f.io.interrupt = true;
			},
		],
		[
			"lost response after mutation",
			(f) => {
				f.io.lost = true;
			},
		],
		[
			"wrong original object name",
			(f) => {
				f.io.reply = "secret/other";
			},
		],
		[
			"mismatched readback",
			(f) => {
				f.io.afterPut = () => {
					f.io.current.metadata.resourceVersion = "10";
				};
			},
		],
	])
		await t.test(
			label + " reads back once, stays unknown and never resends",
			async (t) => {
				const f = await currentSource(t);
				change(f);
				await assert.rejects(f.provision(), unconfirmed);
				assert.equal(readCount(f, "p3-input-source"), 3);
				assert.equal(f.journal().length, 1);
				await assert.rejects(f.provision(), unconfirmed);
				assert.equal(readCount(f, "p3-input-source"), 4);
				assert.equal(f.journal().length, 1);
				assert.equal(f.io.puts.length, 1);
			},
		);
});

function ongoing(row, status = "in_progress") {
	Object.assign(row, { status, conclusion: null });
}

// Observe the actual closeout entry point at an earlier instant. Keep the
// independently verified final run, jobs and deployment log for the installer.
async function observeInstall(f, change, elapsed = 3000) {
	const { state, facts } = f;
	const before = new Set(fs.readdirSync(f.dir));
	const first = { ...state.first };
	const current = { ...state.current };
	const page = state.jobs.get(state.id);
	const jobs = structuredClone(page.jobs);
	const now = facts.now;
	const artifacts = state.artifacts;
	const at = Date.parse(first.created_at) + elapsed;
	const additional = state.additional;
	const reader = state.onRead;
	const logs = state.logs;
	try {
		state.logs = new Map(logs);
		state.additional = new Map(
			[...additional].map(([key, value]) => [key, structuredClone(value)]),
		);
		facts.now = at;
		ongoing(state.first);
		ongoing(state.current);
		change(jobs);
		state.jobs.set(state.id, { total_count: jobs.length, jobs });
		const result = await f.reconcile();
		assert(!Object.hasOwn(result, "evidence"));
		const added = fs.readdirSync(f.dir).filter((name) => !before.has(name));
		assert.equal(added.length, 1);
		const path = join(f.dir, added[0]);
		return { result, path, row: JSON.parse(readFileSync(path)) };
	} finally {
		facts.now = now;
		Object.assign(state.first, first);
		Object.assign(state.current, current);
		state.jobs.set(state.id, page);
		state.artifacts = artifacts;
		state.additional = additional;
		state.onRead = reader;
		state.logs = logs;
	}
}

test("installer history: a verified empty queue followed by the same successful Apply", async (t) => {
	const f = await currentSource(t);
	const { result, path } = await observeInstall(f, (jobs) => {
		ongoing(f.state.first, "queued");
		ongoing(f.state.current, "queued");
		jobs.length = 0;
		f.state.artifacts = (args) => {
			assert.match(
				args.at(-1),
				/artifacts\?name=preview-parent-source-1&per_page=2$/,
			);
			return Buffer.from('{"total_count":0,"artifacts":[]}');
		};
	});
	assert.equal(result.original, "queued");
	assert.deepEqual(result.current, { attempt: 1, status: "queued" });
	assert.deepEqual(result.jobs, []);
	assert.equal(result.terminal, false);
	const bytes = readFileSync(path);
	const running = await observeInstall(
		f,
		(jobs) => {
			jobs.length = 0;
			interceptArchive(f, parentList, emptyArtifacts);
		},
		4000,
	);
	assert.equal(running.result.original, "in_progress");
	assert.equal(running.result.current.status, "in_progress");
	assert.deepEqual(running.result.jobs, []);
	assert.equal(running.row.evidence.parent, "empty");
	const prefix = readFileSync(running.path);
	await recordInstallReadback(f);
	const holder = readP3InstalledApply();
	assert.equal(holder.facts.run, f.state.id);
	assert.deepEqual(readFileSync(path), bytes);
	assert.deepEqual(readFileSync(running.path), prefix);
	delete globalThis.testP3Decision;
	await assert.rejects(
		f.provision(),
		/PREVIEW_P3_CURRENT_DECISION_UNAVAILABLE/,
	);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.io.puts, []);
	assert.deepEqual(f.journal(), []);
});

const invalidHistory = /PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/;

// The jobs page precedes the optional log read, which precedes the current
// parent. Count the actual log calls independently of the recorded evidence.
function applyLogReads(f, start) {
	const log = f.prefix + "actions/jobs/" + f.apply.id + "/logs";
	return f.state.requests.slice(start).filter(({ args }) => args.at(-1) === log)
		.length;
}

async function observeApply(f, change, elapsed = 6500) {
	const log = f.prefix + "actions/jobs/" + f.apply.id + "/logs";
	const start = f.state.requests.length;
	const observation = await observeInstall(
		f,
		(jobs) => {
			const apply = jobs.find((job) => job.id === f.apply.id);
			change(apply, log, jobs);
		},
		elapsed,
	);
	return { ...observation, reads: applyLogReads(f, start) };
}

test("installer history: a queued Apply and an unstarted command can precede the same successful writer", async (t) => {
	const f = await currentSource(t, { dispatched: true, delay: 45000 });
	const run = f.state.id;
	const jobsPath = "actions/runs/" + run + "/attempts/1/jobs?per_page=100";
	const selected = f.selected.x.replies.get(jobsPath)[0].jobs;
	// Give both independent final reads the same real step order.
	f.apply.steps = [
		"Set up job",
		"Download trusted executor code",
		"Install deploy tools",
		"Record preview destroy target",
		"Upload preview destroy target",
		"Apply preview command",
	].map((name, i) => ({
		name,
		number: i + 1,
		status: "completed",
		conclusion: name.includes("destroy") ? "skipped" : "success",
	}));
	selected.find((job) => job.id === f.apply.id).steps = structuredClone(
		f.apply.steps,
	);
	const queued = await observeApply(
		f,
		(job, log) => {
			ongoing(job, "queued");
			job.steps = [];
			f.state.logs.delete(log);
		},
		6200,
	);
	const pending = await observeApply(f, (job, log) => {
		ongoing(job);
		ongoing(job.steps[2]);
		for (const step of job.steps.slice(3)) ongoing(step, "pending");
		f.state.logs.delete(log);
	});
	const reported = await observeApply(
		f,
		(job) => {
			ongoing(job);
			ongoing(job.steps.at(-1));
		},
		7100,
	);
	const originals = [queued, pending, reported].map((item) =>
		readFileSync(item.path),
	);
	await recordInstallReadback(f);
	const counts = [queued.reads, pending.reads, reported.reads];
	assert.deepEqual(counts, [0, 0, 1]);
	const start = f.state.requests.length;
	const holder = readP3InstalledApply();
	assert.equal(applyLogReads(f, start), 1);
	for (const [observation, phase] of [
		[queued, "queued"],
		[pending, "command-pending"],
	]) {
		assert.deepEqual(observation.row.evidence.apply, {
			job: f.apply.id,
			phase,
			log: "unread",
		});
		assert(!Object.hasOwn(observation.row, "writerReported"));
		assert(!Object.hasOwn(observation.row.evidence, "configuration"));
	}
	assert.equal(reported.result.writerReported.passed, true);
	assert.equal(
		reported.row.evidence.configuration,
		f.approval.previousApply.packageSha256,
	);
	assert(!Object.hasOwn(reported.row.evidence, "apply"));
	assert.equal(holder.facts.run, run);
	await holder.select("ordinary");
	delete globalThis.testP3Decision;
	await assert.rejects(
		f.provision(),
		/PREVIEW_P3_CURRENT_DECISION_UNAVAILABLE/,
	);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.io.puts, []);
	assert.deepEqual(f.journal(), []);
	assert.equal(f.state.posts.length, 1);
	assert.deepEqual(
		[queued, pending, reported].map((item) => readFileSync(item.path)),
		originals,
	);
});

function pendingCommand(job) {
	ongoing(job);
	ongoing(job.steps[0], "pending");
}

test("installer history: the current run can finish after an unstarted Apply snapshot", async (t) => {
	const f = await currentSource(t);
	const holder = readP3InstalledApply();
	const early = await observeApply(f, (job, log) => {
		pendingCommand(job);
		f.state.logs.delete(log);
		f.state.onRead = (path) => {
			if (path === f.prefix + "actions/runs/" + f.state.id) {
				f.facts.now = f.approval.previousApply.completedAt;
				Object.assign(f.state.current, {
					status: "completed",
					conclusion: "success",
				});
			}
		};
	});
	assert.equal(early.reads, 0);
	assert.equal(early.row.original, "in_progress");
	assert.equal(early.row.current.status, "success");
	assert.equal(early.row.terminal, false);
	assert.equal(early.row.evidence.apply.log, "unread");
	assert(early.row.evidence.firstAt < early.row.evidence.currentAt);
	holder.checkAssignment();
	await recordInstallReadback(f);
	holder.checkAssignment();
	await holder.select("ordinary");
	assert.deepEqual(f.io.reads, []);
});

test("installer history: an unstarted Apply requires both the original steps and the decision not to read", async (t) => {
	const f = await currentSource(t);
	const first = await observeApply(f, pendingCommand);
	assert.equal(first.reads, 0);
	const report = JSON.parse(
		f.state.logs.get(f.prefix + "actions/jobs/" + f.apply.id + "/logs"),
	);
	const issued = structuredClone(first.row);
	delete issued.evidence.apply;
	issued.evidence.configuration = report.p3.configuration;
	issued.writerReported = {
		passed: true,
		revision: report.revision,
		stage: "install",
	};
	// Older callers could get a genuine report after an earlier pending
	// snapshot. A later identical job page cannot make that report disappear.
	writeFileSync(first.path, JSON.stringify(issued));
	assert.equal(readP3InstalledApply().facts.run, f.state.id);
	const next = await observeApply(f, pendingCommand, 6800);
	assert.equal(next.reads, 0);
	await recordInstallReadback(f);
	assert.throws(readP3InstalledApply, invalidHistory);
	writeFileSync(first.path, JSON.stringify(first.row));
	assert.equal(readP3InstalledApply().facts.run, f.state.id);
	for (const [label, change] of [
		[
			"ambiguous old record",
			(v) => {
				delete v.evidence.apply;
			},
		],
		[
			"no read disposition",
			(v) => {
				delete v.evidence.apply.log;
			},
		],
		[
			"already attempted",
			(v) => {
				v.evidence.apply.log = "unavailable";
			},
		],
		[
			"wrong phase",
			(v) => {
				v.evidence.apply.phase = "queued";
			},
		],
		[
			"wrong Apply",
			(v) => {
				v.evidence.apply.job++;
			},
		],
		[
			"not waiting",
			(_v, job) => {
				job.steps[0].status = "in_progress";
			},
		],
		[
			"command missing",
			(_v, job) => {
				job.steps = [];
			},
		],
		[
			"missing upstream",
			(v) => {
				v.jobs = v.jobs.filter((job) => job.name !== "write / ensure_images");
			},
		],
		[
			"reported and unread",
			(v) => {
				v.writerReported = issued.writerReported;
			},
		],
		[
			"configuration and unread",
			(v) => {
				v.evidence.configuration = issued.evidence.configuration;
			},
		],
	])
		await t.test(label, () => {
			const v = structuredClone(first.row);
			change(
				v,
				v.jobs.find((job) => job.job === f.apply.id),
			);
			writeFileSync(first.path, JSON.stringify(v));
			try {
				assert.throws(readP3InstalledApply, invalidHistory);
			} finally {
				writeFileSync(first.path, JSON.stringify(first.row));
			}
		});
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.journal(), []);
});

test("installer history: no attempted Apply log read can become an unread command", async (t) => {
	for (const [label, change] of [
		["empty", () => ""],
		["startup only", () => "Starting deployment"],
		["partial", (text) => text.slice(0, -2)],
		["multiple", (text) => text + "\n" + text],
		["different run", (text) => text.replace('"run":', '"run":1')],
		[
			"other configuration",
			(text) => {
				const result = JSON.parse(text);
				result.p3.configuration = "a".repeat(64);
				return JSON.stringify(result);
			},
		],
		[
			"other revision",
			(text) => {
				const result = JSON.parse(text);
				result.revision++;
				return JSON.stringify(result);
			},
		],
		[
			"explicit failure",
			(text) => text.replace('"passed":true', '"passed":false'),
		],
		["completed command during job teardown, log unavailable", () => undefined],
	])
		await t.test(label, async (t) => {
			const f = await currentSource(t);
			const { row, reads } = await observeApply(f, (job, log) => {
				ongoing(job);
				const answer = change(f.state.logs.get(log));
				if (answer === undefined) f.state.logs.delete(log);
				else {
					ongoing(job.steps[0]);
					f.state.logs.set(log, answer);
				}
			});
			assert.equal(reads, 1);
			assert(!Object.hasOwn(row.evidence, "apply"));
			if (label === "explicit failure") {
				assert.equal(row.writerReported.passed, false);
				assert.equal(
					row.evidence.configuration,
					f.approval.previousApply.packageSha256,
				);
			} else if (
				label === "other configuration" ||
				label === "other revision"
			) {
				assert.equal(row.writerReported.passed, true);
				if (label === "other configuration")
					assert.notEqual(
						row.evidence.configuration,
						f.approval.previousApply.packageSha256,
					);
				else
					assert.notEqual(
						row.writerReported.revision,
						f.approval.previousApply.revision,
					);
			} else {
				assert(!Object.hasOwn(row, "writerReported"));
				assert(!Object.hasOwn(row.evidence, "configuration"));
			}
			await recordInstallReadback(f);
			assert.throws(readP3InstalledApply, invalidHistory);
			assert.equal(f.state.posts.length, 1);
			assert.equal(f.io.currentReads, 0);
			assert.deepEqual(f.io.reads, []);
			assert.deepEqual(f.journal(), []);
		});
});

test("installer history: ambiguous Apply timing, ancestry or assignment never skips a required read", async (t) => {
	for (const [label, change, expected = 1] of [
		[
			"queue with a completed step",
			(job) => {
				job.status = "queued";
				job.steps[0].status = "completed";
				job.steps[0].conclusion = "success";
			},
		],
		[
			"missing steps",
			(job) => {
				delete job.steps;
			},
		],
		[
			"running without steps",
			(job) => {
				job.steps = [];
			},
		],
		[
			"a later step already running",
			(job) => {
				job.steps.push({
					name: "Complete job",
					status: "in_progress",
					conclusion: null,
				});
			},
		],
		[
			"command already started",
			(job) => {
				job.steps[0].started_at = "2026-12-25T23:59:35Z";
			},
		],
		[
			"unfinished image check",
			(_job, jobs) =>
				ongoing(jobs.find((j) => j.name === "write / ensure_images")),
		],
		[
			"attempt not identified",
			(job) => {
				delete job.run_attempt;
			},
		],
		[
			"different attempt",
			(job) => {
				job.run_attempt = 2;
			},
			0,
		],
		[
			"truncated page",
			(_job, _jobs, f) => {
				f.state.onRead = (path) => {
					if (path.endsWith("/" + f.state.id + "/attempts/1/jobs?per_page=100"))
						f.state.jobs.get(f.state.id).total_count++;
				};
			},
			0,
		],
		["withdrawn assignment", (_job, _jobs, f) => f.revoke()],
		["unresolved cancellation", () => {}],
	])
		await t.test(label, async (t) => {
			const f = await currentSource(t);
			if (label === "unresolved cancellation")
				writeFileSync(join(f.dir, "cancel." + f.state.id + ".intent"), "", {
					mode: 0o600,
				});
			const { reads, row } = await observeApply(f, (job, log, jobs) => {
				pendingCommand(job);
				f.state.logs.delete(log);
				change(job, jobs, f);
			});
			assert.equal(reads, expected);
			assert(!Object.hasOwn(row.evidence, "apply"));
			if (label === "withdrawn assignment")
				assert.equal(row.evidence.assigned, false);
			if (label === "unresolved cancellation")
				assert.equal(row.cancellation, "unknown");
			assert.throws(readP3InstalledApply, invalidHistory);
			assert.deepEqual(f.io.reads, []);
			assert.equal(f.state.posts.length, 1);
		});
});

test("installer history: a complete empty Mirror list cannot undo Resolve or an earlier match", async (t) => {
	for (const phase of [
		"candidate queued",
		"Resolve finished",
		"Mirror already seen",
	])
		await t.test(phase, async (t) => {
			const f = await currentSource(t, { dispatched: true });
			const empty = () =>
				interceptArchive(f, automaticList, () => [
					{ total_count: 0, workflow_runs: [] },
				]);
			if (phase === "Mirror already seen") {
				const prior = await observeInstall(
					f,
					(jobs) => {
						preparing(jobs);
						copyingImages(f, "copy");
					},
					4100,
				);
				assert.equal(prior.row.evidence.automatic, "unique");
			}
			const { row } = await observeInstall(
				f,
				(jobs) => {
					if (phase === "candidate queued") {
						const candidate = jobs.find(
							(job) => job.name === "candidate / candidate",
						);
						jobs.splice(jobs.indexOf(candidate) + 1);
						ongoing(candidate, "queued");
						candidate.steps = [];
					} else if (phase === "Resolve finished") {
						const parent = jobs.find((job) => job.name === "prepare");
						jobs.splice(
							0,
							jobs.length,
							jobs.find((job) => job.name === "precheck_browser_site"),
							parent,
						);
						ongoing(parent);
						ongoing(parent.steps.at(-1));
					} else preparing(jobs);
					empty();
				},
				phase === "Mirror already seen" ? 4300 : 6300,
			);
			assert.equal(row.current.status, "in_progress");
			assert.equal(row.prepare.status, "success");
			assert.equal(row.prepare.plan, "verified");
			assert.equal(row.evidence.automatic, "empty");
			assert.equal(row.evidence.receipt, "unread");
			await recordInstallReadback(f);
			assert.throws(readP3InstalledApply, invalidHistory);
			assert.equal(f.io.currentReads, 0);
			assert.deepEqual(f.io.reads, []);
			assert.equal(f.state.posts.length, 1);
		});
});

function preparing(jobs, upload = true) {
	const parent = jobs.find((job) => job.name === "prepare");
	const site = jobs.find((job) => job.name === "precheck_browser_site");
	jobs.splice(0, jobs.length, site, parent);
	ongoing(parent);
	parent.steps.length = upload ? 3 : 2;
	ongoing(parent.steps.at(-1));
}

function childrenAt(f, id) {
	const path = f.prefix + "actions/runs/" + id;
	const first = path + "/attempts/1";
	return {
		run: f.state.additional.get(path),
		first: f.state.additional.get(first),
		page: f.state.additional.get(first + "/jobs?per_page=100"),
	};
}

function interceptArchive(f, match, reply) {
	const original = f.state.artifacts;
	f.state.artifacts = (args) => {
		if (!match.test(args.at(-1))) return original(args);
		return Buffer.from(JSON.stringify(reply()));
	};
}

function preparingImages(f, count) {
	const { run, first, page } = childrenAt(f, 71);
	const status = count ? "in_progress" : "queued";
	ongoing(first, status);
	ongoing(run, status);
	page.jobs.length = count;
	page.total_count = count;
	if (count === 1) ongoing(page.jobs[0]);
	if (count === 12)
		for (const job of page.jobs)
			if (job.name.startsWith("build (")) ongoing(job);
}

const automaticList = /workflows\/62\/runs\?/;
const parentList = /artifacts\?name=preview-parent-source-1&/;
const receiptList = /artifacts\?name=mirror-receipt-1&/;
const emptyArtifacts = () => ({ total_count: 0, artifacts: [] });

function copyingImages(f, step) {
	const { run, first, page } = childrenAt(f, 81);
	ongoing(run);
	ongoing(first);
	const [job] = page.jobs;
	ongoing(job);
	if (step === "copy") ongoing(job.steps[0]);
	if (step !== "uploaded")
		ongoing(job.steps[1], step === "copy" ? "pending" : "in_progress");
	interceptArchive(f, automaticList, () => [
		{ total_count: 1, workflow_runs: [run] },
	]);
}

test("installer history: original Prepare and Mirror prefixes advance to one independently selected Apply", async (t) => {
	const f = await currentSource(t, { dispatched: true });
	const expected = readP3InstalledApply().facts;
	const originals = new Map();
	// The original jobs page is complete at each observation. There is no
	// attempt to recover, dispatch or poll a missing child.
	for (const [stage, elapsed] of [
		["queue", 1100],
		["plan", 1500],
		["build", 2200],
		["scheduled", 3500],
		["copy", 4100],
		["upload", 4500],
		["uploaded", 4900],
		["writer", 7400],
	]) {
		await t.test(stage, async () => {
			const count = { queue: 0, plan: 1, build: 12 }[stage];
			const start = f.state.requests.length;
			const { result, path, row } = await observeInstall(
				f,
				(jobs) => {
					if (stage === "writer") return;
					preparing(jobs);
					if (count !== undefined) preparingImages(f, count);
					else if (stage === "scheduled")
						interceptArchive(f, automaticList, () => [
							{ total_count: 0, workflow_runs: [] },
						]);
					else copyingImages(f, stage);
				},
				elapsed,
			);
			assert.equal(result.terminal, false);
			assert.equal(result.prepare.origin, "dispatched");
			assert.equal(result.prepare.id, 71);
			const paths = f.state.requests
				.slice(start)
				.filter(({ program }) => program === "gh")
				.map(({ args }) => args.at(-1));
			assert.equal(paths.filter((path) => parentList.test(path)).length, 1);
			assert.equal(
				paths.filter((path) => automaticList.test(path)).length,
				count === undefined ? 1 : 0,
			);
			const uploaded = ["uploaded", "writer"].includes(stage);
			assert.equal(
				paths.filter((path) => receiptList.test(path)).length,
				uploaded ? 1 : 0,
			);
			if (count !== undefined) {
				assert.equal(result.prepare.jobs.length, count);
				assert.equal(row.evidence.plan, "unread");
				assert.equal(row.evidence.automatic, "unread");
			} else {
				assert.equal(result.prepare.plan, "verified");
				if (stage === "scheduled")
					assert.equal(row.evidence.automatic, "empty");
				else assert.equal(result.mirror.id, 81);
			}
			if (uploaded) assert.equal(result.mirror.images.length, 10);
			else assert.equal(row.evidence.receipt, "unread");
			assert.equal(!!result.writerReported, stage === "writer");
			originals.set(path, readFileSync(path));
			assert.deepEqual(readP3InstalledApply().facts, expected);
		});
	}
	await recordInstallReadback(f, "deploy");
	const holder = readP3InstalledApply();
	assert.deepEqual(holder.facts, expected);
	await holder.select("ordinary");
	assert.equal(f.io.currentReads, 0);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.journal(), []);
	for (const [path, bytes] of originals)
		assert.deepEqual(readFileSync(path), bytes);
});

test("installer history: a completed second read preserves the earlier nonterminal prefix", async (t) => {
	const f = await currentSource(t);
	const route = f.prefix + "actions/runs/" + f.state.id;
	const reads = [];
	const { result, row } = await observeInstall(f, (jobs) => {
		preparing(jobs);
		f.state.onRead = (path) => {
			if (!path.startsWith(route)) return;
			reads.push(path);
			if (path === route) {
				f.facts.now = f.approval.previousApply.completedAt;
				Object.assign(f.state.current, {
					status: "completed",
					conclusion: "success",
				});
			}
		};
	});
	assert.deepEqual(reads, [
		route + "/attempts/1",
		route + "/attempts/1/jobs?per_page=100",
		route,
	]);
	assert.equal(result.original, "in_progress");
	assert.equal(result.current.status, "success");
	assert.equal(result.terminal, false);
	assert(row.evidence.firstAt < row.evidence.currentAt);
	assert.equal(row.evidence.created, row.evidence.currentCreated);
	assert(!Object.hasOwn(result, "writerReported"));
	await recordInstallReadback(f);
	const holder = readP3InstalledApply();
	await holder.select("codex");
	assert.equal(holder.facts.run, f.state.id);
	assert.equal(f.io.currentReads, 0);
	assert.deepEqual(f.io.reads, []);
});

test("installer history: original reads distinguish absence, ambiguity, loss and conflict", async (t) => {
	const lost = () => {
		throw Error("synthetic reply lost");
	};
	const absent = { total_count: 0, workflow_runs: [] };
	const parentJobs = (f) =>
		f.prefix + "actions/runs/" + f.state.id + "/attempts/1/jobs?per_page=100";
	for (const [label, change, field, expected] of [
		[
			"different current creation",
			(f) => {
				f.state.current.created_at = new Date(
					Date.parse(f.state.first.created_at) + 1000,
				).toISOString();
			},
		],
		[
			"different first creation",
			(f) => {
				f.state.first.created_at = new Date(
					Date.parse(f.state.current.created_at) + 1000,
				).toISOString();
			},
		],
		[
			"wrong current attempt",
			(f) => {
				f.state.current.run_attempt = 2;
			},
		],
		[
			"parent jobs missing",
			(f) => {
				f.state.onRead = (path) => {
					if (path === parentJobs(f)) lost();
				};
			},
		],
		[
			"parent already uploaded but absent",
			(f) => interceptArchive(f, parentList, emptyArtifacts),
			"parent",
			"empty",
		],
		[
			"parent not yet due but lookup lost",
			(f, jobs) => {
				preparing(jobs, false);
				interceptArchive(f, parentList, lost);
			},
			"parent",
			"unavailable",
		],
		[
			"parent multiple",
			(f) =>
				interceptArchive(f, parentList, () => ({
					total_count: 2,
					artifacts: [{}, {}],
				})),
			"parent",
			"multiple",
		],
		[
			"parent incomplete listing",
			(f) =>
				interceptArchive(f, parentList, () => ({
					total_count: 1,
					artifacts: [],
				})),
			"parent",
			"conflict",
		],
		[
			"lost Prepare job page",
			(f) => {
				preparingImages(f, 0);
				f.state.additional.delete(
					f.prefix + "actions/runs/71/attempts/1/jobs?per_page=100",
				);
			},
		],
		[
			"unrecognized Prepare job",
			(f) => {
				preparingImages(f, 1);
				childrenAt(f, 71).page.jobs[0].name = "another plan";
			},
		],
		[
			"failed Prepare",
			(f) => {
				const { run, first } = childrenAt(f, 71);
				run.conclusion = first.conclusion = "failure";
			},
		],
		[
			"Prepare state disagrees with the plan lookup",
			(f) => {
				childrenAt(f, 71).page.jobs[0].id += 100;
			},
			"plan",
			"conflict",
		],
		[
			"Prepare starts to build without a successful plan",
			(f) => {
				preparingImages(f, 12);
				ongoing(childrenAt(f, 71).page.jobs[0]);
			},
		],
		[
			"plan source absent",
			(f) =>
				interceptArchive(
					f,
					/artifacts\?name=preview-source-1&/,
					emptyArtifacts,
				),
			"plan",
			"empty",
		],
		[
			"plan lost",
			(f) =>
				interceptArchive(f, /artifacts\?name=preview-registry-target-1&/, lost),
			"plan",
			"unavailable",
		],
		[
			"automatic list lost",
			(f) => interceptArchive(f, automaticList, lost),
			"automatic",
			"unavailable",
		],
		[
			"automatic list truncated",
			(f) =>
				interceptArchive(f, automaticList, () => [
					{ ...absent, total_count: 1 },
				]),
			"automatic",
			"conflict",
		],
		[
			"automatic ambiguous",
			(f) => {
				const { run } = childrenAt(f, 81);
				interceptArchive(f, automaticList, () => [
					{ total_count: 2, workflow_runs: [run, { ...run, id: 82 }] },
				]);
			},
			"automatic",
			"multiple",
		],
		[
			"automatic origin mismatch",
			(f) => {
				childrenAt(f, 81).page.jobs[0].name = "mirror preview 71 attempt 2";
			},
			"automatic",
			"conflict",
		],
		[
			"automatic has no job binding",
			(f) => {
				Object.assign(childrenAt(f, 81).page, { jobs: [], total_count: 0 });
			},
			"automatic",
			"conflict",
		],
		[
			"lost steps during copy",
			(f) => {
				copyingImages(f, "copy");
				delete childrenAt(f, 81).page.jobs[0].steps;
			},
			"receipt",
			"unread",
		],
		[
			"copy failed before successful upload",
			(f) => {
				childrenAt(f, 81).page.jobs[0].steps[0].conclusion = "failure";
			},
		],
		[
			"upload successful but receipt absent",
			(f) => interceptArchive(f, receiptList, emptyArtifacts),
			"receipt",
			"empty",
		],
		[
			"upload successful but receipt read lost",
			(f) => {
				copyingImages(f, "uploaded");
				interceptArchive(f, receiptList, lost);
			},
			"receipt",
			"unavailable",
		],
		[
			"valid receipt without a complete listing",
			(f) => {
				const read = f.state.artifacts;
				f.state.artifacts = (args) => {
					const answer = read(args);
					if (!receiptList.test(args.at(-1))) return answer;
					const { artifacts } = JSON.parse(answer);
					return Buffer.from(JSON.stringify({ artifacts }));
				};
			},
			"receipt",
			"unavailable",
		],
		[
			"duplicate upload",
			(f) => {
				const { steps } = childrenAt(f, 81).page.jobs[0];
				steps.push({ ...steps[1] });
			},
			"receipt",
			"unread",
		],
		[
			"upload before copy",
			(f) => {
				childrenAt(f, 81).page.jobs[0].steps.reverse();
			},
		],
		["Apply seen but log lost", (f) => f.state.logs.clear()],
	])
		await t.test(label, async (t) => {
			const f = await currentSource(t);
			const { row, path } = await observeInstall(f, (jobs) => {
				if (!label.startsWith("Apply")) preparing(jobs);
				change(f, jobs);
			});
			if (field) assert.equal(row.evidence[field], expected);
			if (label === "different current creation")
				assert.notEqual(row.evidence.created, row.evidence.currentCreated);
			if (label === "parent jobs missing") assert.equal(row.jobs, "unknown");
			if (label === "lost Prepare job page")
				assert.equal(row.prepare.jobs, "unknown");
			if (label === "unrecognized Prepare job") {
				assert.deepEqual(row.prepare.jobs, []);
				assert.equal(row.evidence.prepare.jobs, 1);
			}
			const bytes = readFileSync(path);
			await recordInstallReadback(f);
			assert.throws(readP3InstalledApply, invalidHistory);
			assert.deepEqual(readFileSync(path), bytes);
			assert.equal(f.io.currentReads, 0);
			assert.deepEqual(f.io.reads, []);
			assert.deepEqual(f.journal(), []);
		});
});

test("installer history: a proven partial job can cross midnight, never a contradiction or a changed owner", async (t) => {
	const f = await currentSource(t, { delay: 45000 });
	const { row, path } = await observeInstall(f, (jobs) => {
		preparing(jobs, false);
		interceptArchive(f, parentList, emptyArtifacts);
	});
	assert.equal(row.evidence.parent, "empty");
	assert.equal(row.evidence.plan, "unread");
	const later = await recordInstallReadback(f);
	const original = readFileSync(later);
	const completed = JSON.parse(original);
	assert(new Date(row.at).getUTCDate() !== new Date(completed.at).getUTCDate());
	const apply = readP3InstalledApply().facts;
	assert.equal(apply.run, f.state.id);
	for (const [label, change] of [
		[
			"old ambiguous in-flight bytes",
			(v) => {
				delete v.evidence;
			},
		],
		[
			"both earlier creation times shifted",
			(v) => {
				v.evidence.created = v.evidence.currentCreated = new Date(
					v.at,
				).toISOString();
			},
		],
		[
			"unowned observation",
			(v) => {
				v.evidence.assigned = false;
			},
		],
		[
			"before creation",
			(v) => {
				v.evidence.firstAt = Date.parse(v.evidence.created) - 1;
			},
		],
		[
			"after final update",
			(v) => {
				v.at = v.evidence.currentAt = apply.completedAt + 1;
			},
		],
		[
			"active observation saved after completion",
			(v) => {
				v.at = apply.completedAt + 1;
			},
		],
		[
			"reversed sample times",
			(v) => {
				v.evidence.firstAt++;
			},
		],
		[
			"state reversal",
			(v) => {
				v.current.status = "queued";
			},
		],
		[
			"cancelled",
			(v) => {
				v.original = v.current.status = "cancelled";
			},
		],
		[
			"earlier cancellation request",
			(v) => {
				v.cancellation = "unknown";
			},
		],
		[
			"wrong job",
			(v) => {
				v.jobs[0].job++;
			},
		],
		[
			"wrong step",
			(v) => {
				v.jobs[1].steps[0].number++;
			},
		],
		[
			"earlier step failed",
			(v) => {
				v.jobs[1].steps[0].status = "failure";
			},
		],
		[
			"unread parent",
			(v) => {
				v.evidence.parent = "unread";
			},
		],
		[
			"premature reported write",
			(v) => {
				v.writerReported = completed.writerReported;
			},
		],
		[
			"extra proof",
			(v) => {
				v.evidence.approved = true;
			},
		],
	])
		await t.test(label, () => {
			const altered = structuredClone(row);
			change(altered);
			writeFileSync(path, JSON.stringify(altered));
			assert.throws(readP3InstalledApply, invalidHistory);
		});
	writeFileSync(path, JSON.stringify(row));
	assert.deepEqual(readP3InstalledApply().facts, apply);
	// Legacy double-success records remain useful only on their established
	// terminal path. Neither these nor newly written rows grant permission.
	const saved = join(f.sources.home, "saved-before-legacy");
	fs.renameSync(path, saved);
	delete completed.evidence;
	writeFileSync(later, JSON.stringify(completed));
	assert.deepEqual(readP3InstalledApply().facts, apply);
	writeFileSync(later, original);
	fs.renameSync(saved, path);
	assert.deepEqual(f.io.reads, []);
});

test("installer history: an earlier result cannot regress, disappear or be reordered on reentry", async (t) => {
	const f = await currentSource(t);
	const first = await observeInstall(f, (jobs) => {
		preparing(jobs);
		copyingImages(f, "upload");
	});
	const second = await observeInstall(
		f,
		(jobs) => {
			preparing(jobs);
			copyingImages(f, "uploaded");
		},
		4000,
	);
	const installed = readP3InstalledApply().facts;
	for (const [label, change] of [
		["job removed", (v) => v.jobs.shift()],
		["step lost", (v) => v.jobs[1].steps.pop()],
		[
			"Prepare job changed",
			(v) => {
				v.prepare.jobs[0].job += 200;
			},
		],
		[
			"Prepare changed",
			(v) => {
				v.prepare.id++;
			},
		],
		[
			"different parent original",
			(v) => {
				v.prepare.artifactId++;
			},
		],
		[
			"different plan",
			(v) => {
				v.evidence.plan = "f".repeat(64);
			},
		],
		[
			"different Mirror job",
			(v) => {
				v.mirror.job++;
			},
		],
		[
			"copy step reversed",
			(v) => {
				v.evidence.mirror.steps[0].status = "in_progress";
			},
		],
		[
			"upload instead returns to copy",
			(v) => {
				v.mirror.images = "unknown";
				v.evidence.receipt = "unread";
				v.evidence.mirror.steps[0].status = "in_progress";
				v.evidence.mirror.steps[1].status = "pending";
			},
		],
		[
			"automatic list returned empty",
			(v) => {
				v.mirror = "unknown";
				delete v.evidence.mirror;
				v.evidence.automatic = "empty";
				v.evidence.receipt = "unread";
			},
		],
		[
			"ambiguous same millisecond",
			(v) => {
				v.at = v.evidence.firstAt = v.evidence.currentAt = first.row.at;
			},
		],
	])
		await t.test(label, () => {
			const value = structuredClone(second.row);
			change(value);
			writeFileSync(second.path, JSON.stringify(value));
			assert.throws(readP3InstalledApply, invalidHistory);
		});
	writeFileSync(second.path, JSON.stringify(second.row));
	const early = join(f.sources.home, "prior");
	fs.renameSync(first.path, early);
	const current = readP3InstalledApply();
	assert.deepEqual(current.facts, installed);
	fs.renameSync(early, first.path);
	assert.throws(current.checkAssignment, invalidHistory);
	assert.deepEqual(readP3InstalledApply().facts, installed);
});

test("installer history: a withdrawn holder may report the original result but cannot reuse it", async (t) => {
	const f = await currentSource(t);
	const holder = readP3InstalledApply();
	f.revoke();
	const path = await recordInstallReadback(f);
	const value = JSON.parse(readFileSync(path));
	assert.equal(value.evidence.assigned, false);
	assert.throws(holder.checkAssignment, invalidHistory);
	assert.throws(readP3InstalledApply, invalidHistory);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.journal(), []);
});

test("installer history: the live selector must confirm the child originals before private use", async (t) => {
	const f = await currentSource(t);
	const path = await recordInstallReadback(f);
	const row = JSON.parse(readFileSync(path));
	for (const [label, change] of [
		[
			"Prepare job number",
			(v) => {
				v.prepare.jobs[0].job += 200;
			},
		],
		[
			"parent ZIP",
			(v) => {
				v.prepare.digest = "sha256:" + "c".repeat(64);
			},
		],
		[
			"plan members",
			(v) => {
				v.evidence.plan = "a".repeat(64);
			},
		],
		[
			"automatic run",
			(v) => {
				v.mirror.id++;
			},
		],
		[
			"receipt ZIP",
			(v) => {
				v.evidence.receipt.id++;
			},
		],
		[
			"Mirror job",
			(v) => {
				v.mirror.job++;
			},
		],
		[
			"Mirror item status",
			(v) => {
				const image = v.mirror.images[0];
				image.status = image.status === "present" ? "copied" : "present";
			},
		],
	])
		await t.test(label, async () => {
			const value = structuredClone(row);
			change(value);
			writeFileSync(path, JSON.stringify(value));
			const holder = readP3InstalledApply();
			await assert.rejects(holder.select("ordinary"), invalidHistory);
			assert.deepEqual(f.io.reads, []);
		});
	writeFileSync(path, JSON.stringify(row));
	await t.test("Prepare jobs differ on the second selector read", async () => {
		const read = f.state.artifacts;
		let pages = 0;
		try {
			f.state.artifacts = (args) => {
				const answer = read(args);
				if (
					!args
						.at(-1)
						.endsWith("actions/runs/71/attempts/1/jobs?per_page=100") ||
					++pages !== 1
				)
					return answer;
				const copy = JSON.parse(answer);
				copy[0].jobs[0].id += 200;
				return Buffer.from(JSON.stringify(copy));
			};
			await assert.rejects(
				readP3InstalledApply().select("ordinary"),
				invalidHistory,
			);
			assert.equal(pages, 2);
			assert.deepEqual(f.io.reads, []);
		} finally {
			f.state.artifacts = read;
		}
	});
	await t.test("same run, different Apply in the final selector", async () => {
		const [page] = f.selected.x.replies.get(
			"actions/runs/" + f.state.id + "/attempts/1/jobs?per_page=100",
		);
		const apply = page.jobs.find((job) => job.name === "write / apply");
		const id = apply.id;
		try {
			apply.id++;
			await assert.rejects(
				readP3InstalledApply().select("ordinary"),
				invalidHistory,
			);
			assert.deepEqual(f.io.reads, []);
		} finally {
			apply.id = id;
		}
	});
	await readP3InstalledApply().select("ordinary");
	assert.deepEqual(f.io.puts, []);
});

async function recordInstallReadback(f, target = f.state.id) {
	const existing = new Set(fs.readdirSync(f.dir));
	const result = await f.reconcile(target);
	assert.equal(result.id, f.state.id);
	assert.equal(result.terminal, true);
	assert.equal(result.original, "success");
	assert.deepEqual(result.current, { attempt: 1, status: "success" });
	assert.equal(result.cancellation, "not-requested");
	assert.deepEqual(result.writerReported, {
		revision: f.approval.previousApply.revision,
		passed: true,
		stage: "install",
	});
	const added = fs.readdirSync(f.dir).filter((name) => !existing.has(name));
	assert.equal(added.length, 1);
	assert(added[0].startsWith("readback." + f.state.id + "."));
	return join(f.dir, added[0]);
}

test("installer readbacks: successful reconciliation can follow or precede the same confirmed Apply", async (t) => {
	const f = await currentSource(t);
	const first = await recordInstallReadback(f);
	const bytes = readFileSync(first);
	const original = readP3InstalledApply();
	assert.equal(original.facts.run, f.state.id);
	assert(!Object.hasOwn(original, "readCurrent"));
	f.selected.includeChildren();
	const second = await recordInstallReadback(f, "deploy");
	const full = JSON.parse(readFileSync(second));
	assert.equal(full.prepare.id, 71);
	assert.equal(full.prepare.plan, "verified");
	assert.equal(full.mirror.id, 81);
	assert.equal(full.mirror.images.length, 10);
	assert.notEqual(first, second);
	original.checkAssignment();
	assert.deepEqual(readP3InstalledApply().facts, original.facts);
	assert.deepEqual(readFileSync(first), bytes);
	const replacement = join(f.sources.home, "replaced-observation");
	writeFileSync(replacement, bytes, { mode: 0o600 });
	fs.renameSync(replacement, first);
	assert.throws(
		original.checkAssignment,
		/PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/,
	);
	assert.equal(f.io.currentReads, 0);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.io.puts, []);
	assert.deepEqual(f.journal(), []);
});

test("installer readbacks: a later success cannot erase an unknown observation", async (t) => {
	const f = await currentSource(t);
	const holder = readP3InstalledApply();
	f.state.onRead = (path) => {
		if (path === f.prefix + "actions/runs/" + f.state.id)
			throw Error("lost current status");
	};
	const unknown = await f.reconcile();
	assert.equal(unknown.terminal, false);
	assert.equal(unknown.current, "unknown");
	delete f.state.onRead;
	await recordInstallReadback(f);
	assert.throws(
		holder.checkAssignment,
		/PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/,
	);
	await assert.rejects(f.provision(), /PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/);
	assert.equal(f.io.currentReads, 0);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.journal(), []);
});

test("installer readbacks: the second independent lookup admits additions, never a lost or replaced original", async (t) => {
	for (const change of [
		"append",
		"delete",
		"replace",
		"advance",
		"alter progress",
	]) {
		await t.test(change, async (t) => {
			const f = await currentSource(t);
			const progress = ["advance", "alter progress"].includes(change);
			const first = progress
				? (await observeInstall(f, preparing)).path
				: await recordInstallReadback(f);
			f.facts.now++;
			const next = await recordInstallReadback(f, "deploy");
			const pending = join(f.sources.home, "later-observation");
			fs.renameSync(next, pending);
			let moved = false;
			f.io.onRead = (command) => {
				if (!command.startsWith("get secret p3-input-source ") || moved) return;
				moved = true;
				if (change === "delete") fs.unlinkSync(first);
				else
					fs.renameSync(
						pending,
						change === "replace" || change === "alter progress" ? first : next,
					);
			};
			if (change === "append" || change === "advance") {
				assert.equal((await f.provision()).version, f.next.version);
				assert.equal(f.io.puts.length, 1);
				assert.equal(f.journal().length, 2);
			} else {
				await assert.rejects(
					f.provision(),
					/PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/,
				);
				assert.deepEqual(f.io.puts, []);
				assert.deepEqual(f.journal(), []);
			}
			assert(moved);
		});
	}
});

test("installer readbacks: later reconciliation never supplies a missing configuration reply", async (t) => {
	for (const phase of ["confirmed", "lost", "interrupt"]) {
		await t.test(phase, async (t) => {
			const f = await currentSource(t);
			const unconfirmed = /PREVIEW_ORDINARY_WRITE_UNCONFIRMED/;
			let acknowledged;
			if (phase === "confirmed") acknowledged = await f.provision();
			else {
				f.io[phase] = true;
				await assert.rejects(f.provision(), unconfirmed);
			}
			fs.unlinkSync(f.file);
			const before = f
				.journal()
				.map((name) => readFileSync(join(f.dir, "..", name)));
			assert.equal(before.length, acknowledged ? 2 : 1);
			assert.equal(
				f.io.current.metadata.resourceVersion,
				phase === "interrupt" ? "10" : "51",
			);
			const original = await recordInstallReadback(f);
			const bytes = readFileSync(original);
			if (acknowledged) assert.deepEqual(await f.provision(), acknowledged);
			else await assert.rejects(f.provision(), unconfirmed);
			assert.equal(f.io.puts.length, 1);
			assert.deepEqual(
				f.journal().map((name) => readFileSync(join(f.dir, "..", name))),
				before,
			);
			assert.deepEqual(readFileSync(original), bytes);
		});
	}
});

test("installer readbacks: every local observation has to match the original successful receipt", async (t) => {
	const f = await currentSource(t);
	const first = await recordInstallReadback(f);
	const second = await recordInstallReadback(f, "deploy");
	const original = readFileSync(second);
	const value = JSON.parse(original);
	const invalid = /PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/;
	assert(original.length > 512);
	assert.equal(readP3InstalledApply().facts.run, f.state.id);
	for (const [label, patch] of [
		["wrong ticket", { ticket: "0".repeat(64) }],
		["other run", { id: value.id + 1 }],
		["other attempt", { attempt: 2 }],
		["other current attempt", { current: { attempt: 2, status: "success" } }],
		["current lookup lost", { current: "unknown" }],
		["original lookup lost", { original: "unknown" }],
		["not terminal", { terminal: false }],
		["cancellation accepted", { cancellation: "accepted" }],
		["before completion", { at: f.approval.previousApply.completedAt - 1 }],
		["future observation", { at: f.facts.now + 1 }],
		["unknown jobs", { jobs: "unknown" }],
		[
			"wrong job",
			{ jobs: value.jobs.map((job, i) => (i ? job : { ...job, job: 99 })) },
		],
		["missing Apply result", { writerReported: undefined }],
		[
			"wrong revision",
			{ writerReported: { ...value.writerReported, revision: 10 } },
		],
		[
			"failed writer",
			{ writerReported: { ...value.writerReported, passed: false } },
		],
		["false effect", { authorization: "granted" }],
		["broken child", { prepare: { id: value.id } }],
		["unrecognised addition", { permission: true }],
	]) {
		await t.test(label, () => {
			writeFileSync(second, JSON.stringify({ ...value, ...patch }));
			assert.throws(readP3InstalledApply, invalid);
		});
	}
	await t.test("truncated, duplicate keys, oversized or unprotected", () => {
		for (const raw of [
			original.subarray(0, -1),
			'{"attempt":1,' + original.toString().slice(1),
			Buffer.alloc(2 * 1024 * 1024 + 1),
		]) {
			writeFileSync(second, raw);
			assert.throws(readP3InstalledApply, invalid);
		}
		writeFileSync(second, original);
		fs.chmodSync(second, 0o644);
		assert.throws(readP3InstalledApply, invalid);
		fs.chmodSync(second, 0o600);
	});
	await t.test("wrong filename, additional link or symlink", () => {
		for (const file of [
			second.replace("readback." + value.id + ".", "readback.21."),
			second + ".partial",
		]) {
			fs.renameSync(second, file);
			assert.throws(readP3InstalledApply, invalid);
			fs.renameSync(file, second);
		}
		const extra = join(f.sources.home, "alias");
		fs.linkSync(second, extra);
		assert.throws(readP3InstalledApply, invalid);
		fs.unlinkSync(extra);
		fs.renameSync(second, extra);
		symlinkSync(extra, second);
		assert.throws(readP3InstalledApply, invalid);
		fs.unlinkSync(second);
		fs.renameSync(extra, second);
	});
	assert(existsSync(first));
	assert.equal(readP3InstalledApply().facts.run, f.state.id);
	for (const name of [
		"deploy.run",
		"response.deploy",
		"submit.deploy",
		"deploy.intent",
	]) {
		await t.test("no reconstruction of " + name, () => {
			const file = join(f.dir, name);
			const moved = join(f.sources.home, name);
			fs.renameSync(file, moved);
			assert.throws(readP3InstalledApply, invalid);
			assert(!existsSync(file));
			fs.renameSync(moved, file);
		});
	}
	assert.equal(f.io.currentReads, 0);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.journal(), []);
});

test("installer readbacks: a genuine later readback is never part of the initial ledger", async (t) => {
	let observation;
	await t.test("obtain the original reconcile output", async (t) => {
		const f = await currentSource(t);
		const file = await recordInstallReadback(f);
		observation = {
			name: file.slice(f.dir.length + 1),
			bytes: readFileSync(file),
		};
	});
	for (const action of ["reserve", "submit"]) {
		await t.test(action, async (t) => {
			const f = remainingInstall(t);
			if (action === "submit") assert.equal(await f.reserve(), null);
			const file = join(f.dir, observation.name);
			writeFileSync(file, observation.bytes, { mode: 0o600 });
			if (action === "reserve") denied(await f.reserve());
			else await assert.rejects(f.submit());
			assert.equal(f.state.posts.length, 0);
			assert(
				!existsSync(
					join(f.dir, action === "reserve" ? "deploy.intent" : "submit.deploy"),
				),
			);
			assert.deepEqual(readFileSync(file), observation.bytes);
			f.untouched();
		});
	}
});

for (const removed of [remainingPath, interruptedFile, measurementFile]) {
	test(
		"6178 cancellation follows only the live addition: " + removed,
		async (t) => {
			const f = remainingInstall(t, undefined, undefined, measurementFixture);
			const { state, review, facts, prefix } = f;
			assert.equal(await f.reserve(), null);
			state.onSubmit = () => {
				facts.branch = { name: "main", protected: true, commit: { sha: blob } };
				state.additional = new Map([
					[prefix + "branches/main", facts.branch],
					[
						prefix +
							"commits?sha=" +
							blob +
							"&path=" +
							remainingPath +
							"&per_page=2",
						[{ sha: blob }, { sha: review.previous.executorSha }],
					],
					[
						prefix +
							"commits?sha=" +
							blob +
							"&path=" +
							interruptedFile +
							"&per_page=2",
						[{ sha: blob }, { sha: review.interrupted.executorSha }],
					],
					[
						prefix +
							"commits?sha=" +
							blob +
							"&path=" +
							measurementFile +
							"&per_page=2",
						[
							...(removed === measurementFile ? [{ sha: blob }] : []),
							{ sha: review.executorSha },
						],
					],
					[
						prefix + "commits/" + blob,
						{ sha: blob, files: [{ filename: removed, status: "removed" }] },
					],
				]);
			};
			const observed = await f.submit();
			if (removed === measurementFile)
				assert.equal(observed.cancellation, "accepted");
			else assert.equal(observed.submission, "received");
			await assert.rejects(f.submit());
			await f.reconcile();
			assert.equal(state.posts.length, removed === measurementFile ? 2 : 1);
			f.untouched();
		},
	);
}

const successorInstall = { measured: true, submitted: true, trial: () => {} };

function postInstallReads(f) {
	const { reviewed, review } = f;
	assert.deepEqual(reviewed.reads, [
		"commits/" + reviewed.merge + "/pulls?per_page=2",
		"commits/" +
			reviewed.reviewedHead +
			"/check-runs?check_name=PR%20Gate&filter=all&per_page=2",
		"branches/main",
	]);
	assert.equal(f.state.current.head_sha, review.executorSha);
	assert.equal(f.approval.previousApply.executorSha, review.executorSha);
	assert.notEqual(review.executorSha, review.submission.predecessor);
	assert.notEqual(review.executorSha, review.submission.previousExecution);
	const calls = reviewed.history.calls.map(({ args }) => args);
	assert(calls.some((args) => args.at(-1) === review.executorSha + "^@"));
	return calls;
}

test("first delivery: installed Apply requires its live decision before reading a successor origin", async (t) => {
	const f = await currentSource(t, successorInstall);
	delete globalThis.testP3Decision;
	await assert.rejects(
		f.provision(),
		/PREVIEW_P3_CURRENT_DECISION_UNAVAILABLE/,
	);
	assert.deepEqual(f.reviewed.reads, []);
	assert.deepEqual(f.selected.paths, []);
	assert.equal(f.io.archiveReads, 0);
	assert.deepEqual(f.io.reads, []);
	assert.deepEqual(f.io.puts, []);
	assert.deepEqual(f.journal(), []);
	f.untouched();
});

test("first delivery: installed Apply rejects a substituted E, F or execution before selection", async (t) => {
	for (const fault of [
		"wrong parent",
		"two parents",
		"wrong K parent",
		"wrong L parent",
		"wrong H parent",
		"wrong G parent",
		"wrong K object",
		"wrong L object",
		"wrong H object",
		"wrong G object",
		"wrong F parent",
		"two F parents",
		"execution skips F",
		"execution not an ancestor",
		"F not an ancestor",
		"wrong E object",
		"wrong F object",
		"wrong execution object",
		"wrong current object",
		"mode",
		"changed and restored",
		"merged side branch restored",
	]) {
		await t.test(fault, async (t) => {
			const path = ".github/p3-first-submit-6045.json";
			const f = await currentSource(t, {
				...successorInstall,
				beforeOrigin({ history, run, commit }) {
					if (fault.endsWith("not an ancestor")) {
						const fork =
							fault === "F not an ancestor"
								? history.ids.predecessor
								: history.ids.previousExecution;
						run("checkout", "-qb", "sibling", fork);
						assert.equal(run("merge-base", "HEAD", history.ids.merge), fork);
					}
					if (!fault.endsWith("restored")) return;
					const side = fault.startsWith("merged");
					if (side) run("checkout", "-qb", "side");
					const name = join(history.source, path);
					const original = readFileSync(name);
					writeFileSync(name, "changed");
					commit("change permit");
					writeFileSync(name, original);
					commit("restore permit");
					if (side) {
						run("checkout", "-q", "main");
						run("merge", "--no-ff", "-qm", "integrate side branch", "side");
					}
					assert.equal(
						run("rev-parse", "HEAD:" + path),
						run("rev-parse", history.ids.predecessor + ":" + path),
					);
					assert(
						run("rev-list", "--full-history", "HEAD", "--", path).split("\n")
							.length > 1,
					);
				},
			});
			const {
				predecessor,
				previousExecution,
				stoppedExecution,
				install,
				lastExecution,
				migration,
				base,
				blob,
			} = f.review.submission;
			const executor = f.review.executorSha;
			const current = f.reviewed.executorSha;
			const target = {
				"wrong E object": predecessor,
				"wrong H object": install,
				"wrong K object": lastExecution,
				"wrong L object": migration,
				"wrong G object": stoppedExecution,
				"wrong F object": previousExecution,
				"wrong execution object": executor,
				"wrong current object": current,
				mode: current,
			}[fault];
			let hits = 0;
			f.io.gitReply = (args, answer) => {
				let changed;
				if (args.at(-1) === executor + "^@") {
					if (fault === "wrong parent") changed = base + "\n";
					if (fault === "execution skips F") changed = predecessor + "\n";
					if (fault === "two parents")
						changed = previousExecution + "\n" + predecessor + "\n";
				}
				if (args.at(-1) === migration + "^@" && fault === "wrong L parent")
					changed = install + "\n";
				if (args.at(-1) === lastExecution + "^@" && fault === "wrong K parent")
					changed = stoppedExecution + "\n";
				if (args.at(-1) === install + "^@" && fault === "wrong H parent")
					changed = previousExecution + "\n";
				if (
					args.at(-1) === stoppedExecution + "^@" &&
					fault === "wrong G parent"
				)
					changed = predecessor + "\n";
				if (args.at(-1) === previousExecution + "^@") {
					if (fault === "wrong F parent") changed = base + "\n";
					if (fault === "two F parents")
						changed = predecessor + "\n" + base + "\n";
				}
				if (
					target &&
					args.includes("ls-tree") &&
					args.at(-3) === target &&
					args.at(-1) === path
				)
					changed =
						fault === "mode"
							? answer.replace("100644", "100755")
							: answer.replace(blob, base);
				if (!changed) return answer;
				assert.notEqual(changed, answer);
				hits++;
				return changed;
			};
			await assert.rejects(
				f.provision(),
				/PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/,
			);
			const calls = postInstallReads(f);
			if (fault.endsWith("restored"))
				assert(
					calls.some(
						(args) => args.includes("--full-history") && args.at(-1) === path,
					),
				);
			else if (fault.endsWith("not an ancestor"))
				assert(
					calls.some(
						(args) =>
							args.includes("merge-base") &&
							args.at(-2) === executor &&
							args.at(-1) === current,
					),
				);
			else assert.equal(hits, 1);
			assert.equal(f.io.currentReads, 1);
			assert.deepEqual(f.selected.paths, []);
			assert.deepEqual(f.io.reads, []);
			assert.equal(f.io.archiveReads, 0);
			assert.deepEqual(f.io.puts, []);
			assert.deepEqual(f.journal(), []);
			f.untouched();
		});
	}
});

test("first delivery: installed Apply refuses the historical two-key target without the current handover", async (t) => {
	const f = await currentSource(t, {
		measured: true,
		submitted: true,
		historicalOnly: true,
		trial: () => {},
	});
	assert.deepEqual(Object.keys(f.target.data).sort(), [
		"binding.json",
		"inputs.gz",
	]);
	await assert.rejects(f.provision(), /PREVIEW_ORDINARY_PREVIOUS_RUN_INVALID/);
	assert.equal(f.io.archiveReads, 0);
	assert.deepEqual(f.io.puts, []);
	assert.deepEqual(f.journal(), []);
	f.untouched();
});

test("first delivery: installed Apply verifies the v2 handover before preserving the protected attachment", async (t) => {
	const f = await currentSource(t, {
		measured: true,
		submitted: true,
		trial: () => {},
	});
	const material = JSON.parse(
		Buffer.from(f.materials.data["binding.json"], "base64"),
	);
	const [title, body] = f.binding.firstReceipt.split("\n");
	const receipt = JSON.parse(body);
	assert.equal(title, "P3-First-Submit-Receipt-v2");
	assert.equal(receipt.run, f.state.current.id);
	assert.equal(receipt.executor, f.review.executorSha);
	assert.equal(receipt.measurement, f.review.submission.measuredMerge);
	assert.equal(receipt.networkEvidenceId, f.network.issue.id);
	assert.equal(f.binding.networkEvidence, f.network.issue.body);
	assert.equal(f.target.data[firstNetworkKey], f.old.data[firstNetworkKey]);
	assert.deepEqual(material.initialRegistry.source, {
		uid: f.binding.sourceIdentity.uid,
		resourceVersion: "10",
	});
	assert.equal(f.binding.sourceIdentity.resourceVersion, "11");
	assert.equal(f.target.metadata.resourceVersion, "20");
	// Only the historical inspection is authorized. A source update cannot
	// discard, rewrite or implicitly retain the protected attachment.
	await assert.rejects(f.provision(), /PREVIEW_P3_PROTECTED_SOURCE_UNVERIFIED/);
	assert(
		f.io.reads.some((cmd) =>
			cmd.startsWith("get secret p3-deploy-material-source "),
		),
	);
	const calls = postInstallReads(f);
	for (const ref of [
		f.review.submission.predecessor,
		f.review.submission.previousExecution,
		f.review.submission.stoppedExecution,
		f.review.submission.install,
		f.review.submission.lastExecution,
		f.review.submission.migration,
		f.review.executorSha,
		f.reviewed.executorSha,
	])
		assert(
			calls.some(
				(args) =>
					args.includes("ls-tree") &&
					args.at(-3) === ref &&
					args.at(-1) === f.review.submission.file,
			),
		);
	assert(f.selected.paths.includes("actions/runs/42"));
	assert.equal(f.io.archiveReads, 1);
	assert.deepEqual(f.io.current, f.old);
	assert.deepEqual(f.io.puts, []);
	assert.deepEqual(f.journal(), []);
	f.untouched();
});

test("6178 installed Apply keeps the original create, stopped review and new review separate", async (t) => {
	const f = await currentSource(t, { measured: true, trial: () => {} });
	const origin = JSON.parse(
		Buffer.from(f.old.data[initialRegistryKey], "base64"),
	);
	assert.equal(origin.executorSha, f.review.previous.executorSha);
	assert.notEqual(origin.executorSha, f.review.interrupted.executorSha);
	assert.notEqual(origin.executorSha, f.review.executorSha);
	const written = await f.provision();
	assert.equal(written.packageSha256, f.approval.ordinary.packageSha256);
	assert.equal(
		f.io.current.data[initialRegistryKey],
		f.old.data[initialRegistryKey],
	);
	assert.deepEqual(await f.provision(), written);
	assert.equal(f.io.puts.length, 1);
	f.untouched();
});
