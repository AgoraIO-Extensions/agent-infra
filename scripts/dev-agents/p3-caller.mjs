import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { orcaWake } from "./orca-wake.mjs";
import { UUID } from "./state.mjs";
import { binding } from "./supervise-session.mjs";

// Fixed local readers. The inherited Orca locators let the runtime resolve
// the caller. Neither selects a permit or supplies the Codex thread.
export function localSources() {
	assert(process.platform === "darwin");
	const home = userInfo().homedir;
	const context = process.env;
	assert(home === context.HOME);
	const env = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
	const gh = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].find(existsSync);

	const deadline = performance.now() + 55_000;
	function read(program, args, environment, parse = JSON.parse) {
		const timeout = Math.min(5000, Math.floor(deadline - performance.now()));
		assert(timeout > 0);
		return parse(
			execFileSync(program, args, {
				env: environment,
				cwd: home,
				encoding: "utf8",
				timeout,
				killSignal: "SIGKILL",
				maxBuffer: 2 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
	}
	return {
		home,
		now: Date.now,
		github: (path) =>
			read(
				gh,
				["api", "--hostname", "github.com", "--method", "GET", path],
				env,
			),
		async p3Reuse(head, previous, stage) {
			const { previewArtifactReader } = await import(
				"../../deploy/release/preview-artifact.ts"
			);
			const { existingP3Release } = await import(
				"../../deploy/ack/preview-release.ts"
			);
			const { requireDaily } = await import(
				"../../deploy/release/release-candidate.mjs"
			);
			const reader = previewArtifactReader(
				{ ...env, PATH: dirname(gh) + ":" + env.PATH },
				undefined,
				tmpdir(),
				(limit) => {
					const ms = Math.min(
						5000,
						limit,
						Math.floor(deadline - performance.now()),
					);
					assert(ms > 0);
					return ms;
				},
			);
			const actions = {
				api: reader.json,
				read(artifact, file) {
					const verified = reader.readVerified(
						artifact.workflow_run.id,
						artifact.name,
						file,
					);
					assert(
						verified &&
							verified.id === artifact.id &&
							verified.digest === artifact.digest,
					);
					return verified.text;
				},
			};
			const { release } = await existingP3Release(actions, head, {
				previous,
				stage,
			});
			requireDaily(release.source.sha, release.source.repository, {
				api: reader.json,
				reader,
				reuseOnly: true,
			});
			return true;
		},
		p3Deployment(jobId) {
			const path = `repos/AgoraIO-Extensions/agent-infra/actions/jobs/${jobId}/logs`;
			return read(
				gh,
				[
					"api",
					"--hostname",
					"github.com",
					"--method",
					"GET",
					"--allow-escape-sequences",
					path,
				],
				env,
				p3Deployment,
			);
		},
		sourceCheckPassed(jobId, runId) {
			// Discard the entire log at the reader boundary; only a single
			// successful result for this exact first attempt may advance p3.
			const path = `repos/AgoraIO-Extensions/agent-infra/actions/jobs/${jobId}/logs`;
			return read(
				gh,
				[
					"api",
					"--hostname",
					"github.com",
					"--method",
					"GET",
					"--allow-escape-sequences",
					path,
				],
				env,
				(text) => sourceCheckPassed(text, runId),
			);
		},
		orca(...args) {
			const output = read(
				"/Applications/Orca.app/Contents/Resources/bin/orca",
				[...args, "--environment", "local", "--json"],
				{
					...env,
					ORCA_AGENT_SESSION_ID: context.ORCA_AGENT_SESSION_ID,
					ORCA_TERMINAL_HANDLE: context.ORCA_TERMINAL_HANDLE,
					ORCA_STRUCTURED_SESSION: context.ORCA_STRUCTURED_SESSION,
				},
			);
			assert(output.ok === true);
			return output.result;
		},
	};
}

// Keep the Apply job log inside the reader. Only the writer's single
// structured deployment result can describe a prior installation.
export function p3Deployment(text) {
	const rows = text
		.split(/\r?\n/)
		.map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, ""))
		.filter((line) => line.startsWith('{"slot":"p3","command":"deploy",'));
	assert(rows.length === 1);
	const { passed, command, slot, sourceSha, executor, revision, p3 } =
		JSON.parse(rows[0]);
	return { passed, command, slot, sourceSha, executor, revision, p3 };
}

export function sourceCheckPassed(text, runId) {
	const results = text
		.split(/\r?\n/)
		.map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, ""))
		.filter((line) => line.startsWith("PREVIEW_INPUT_SOURCE_CHECK_"));
	return (
		results.length === 1 &&
		results[0] ===
			`PREVIEW_INPUT_SOURCE_CHECK_OK slot=p3 run=${runId} attempt=1`
	);
}

// Only this ordered digest goes into the independently reviewed permission.
// Orca stores dispatch timestamps as UTC. Hash the original, not a reformatted date.
export function dispatchFingerprint(dispatch, thread, workspace) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				dispatch.creator_orca_session_id,
				dispatch.run_id,
				dispatch.task_id,
				dispatch.id,
				dispatch.assignee_orca_session_id,
				thread,
				workspace,
				dispatch.assignee_handle,
				dispatch.dispatched_at,
			]),
		)
		.digest("hex");
}

function dispatchTime(value) {
	assert(typeof value === "string");
	const utc = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
		? `${value.replace(" ", "T")}Z`
		: value;
	const time = Date.parse(utc);
	assert(new Date(time).toISOString() === utc.replace(/(:\d\d)Z$/, "$1.000Z"));
	return time;
}

function only(rows) {
	assert(Array.isArray(rows) && rows.length === 1);
	return rows[0];
}

function activeWorker(orca, root) {
	// Decline incomplete pages rather than picking the first live terminal.
	const page = orca(
		"orchestration",
		"worker-list",
		"--terminal-state",
		"active",
		"--limit",
		"100",
	);
	assert(!page.nextCursor && !page.truncated && Array.isArray(page.workers));
	const worker = only(
		root
			? page.workers.filter((w) => w.workspace?.endsWith(`::${root}`))
			: page.workers,
	);
	assert(
		worker.host === "local" &&
			worker.terminalState === "active" &&
			worker.liveness === "live" &&
			worker.state === "ready" &&
			worker.outcome === "in_progress" &&
			/^structworker_[\da-f-]+$/.test(worker.terminal) &&
			/^task_[a-f0-9]+$/.test(worker.taskId) &&
			/^ctx_[a-f0-9]+$/.test(worker.dispatchId),
	);
	return worker;
}

function currentChat(orca) {
	const { caller } = orca("status");
	assert(caller?.live === true && typeof caller.orcaSessionId === "string");
	const id = caller.orcaSessionId.replace(/^orca_session_id:/, "");
	assert(UUID.test(id));
	return id;
}

function readAssignment({ orca, home }, root) {
	const actor = currentChat(orca);
	const worker = activeWorker(orca, root);
	const { dispatch } = orca(
		"orchestration",
		"dispatch-show",
		"--task",
		worker.taskId,
	);
	const id = dispatch.assignee_orca_session_id;
	assert(
		UUID.test(id) && actor === (root ? id : dispatch.creator_orca_session_id),
	);
	assert(
		dispatch.id === worker.dispatchId &&
			dispatch.task_id === worker.taskId &&
			/^run_[a-f0-9]+$/.test(dispatch.run_id) &&
			dispatch.status === "dispatched" &&
			dispatch.assignee_handle === worker.terminal &&
			UUID.test(dispatch.creator_orca_session_id) &&
			dispatch.creator_orca_session_id !== id &&
			dispatch.depth === 1 &&
			dispatch.creator_dispatch_id === null &&
			dispatch.follow_up_of_dispatch_id === null &&
			dispatch.retry_of_dispatch_id === null &&
			dispatch.completed_at === null &&
			dispatch.capability_revoked_at === null &&
			dispatch.termination_reason === null &&
			dispatch.failure_count === 0,
	);
	assert.deepEqual(JSON.parse(dispatch.host_scope), {
		kind: "local",
		hostId: "local",
	});
	const chat = orca("agent", "show", `orca_session_id:${id}`);
	const place = only(chat.places);
	const workspace = place.worktreeId;
	assert(
		chat.kind === "chat" &&
			chat.orcaSessionId === id &&
			place.orcaSessionId === id &&
			place.kind === "chat" &&
			workspace === worker.workspace &&
			place.hostId === "local" &&
			place.agent === "codex" &&
			place.paneKey.startsWith(`structured-agent-session-${id}:`),
	);

	const listing = orca(
		"orchestration",
		"task-list",
		"--run",
		dispatch.run_id,
		"--status",
		"dispatched",
	);
	assert(!listing.truncated && !listing.nextCursor);
	const task = only(listing.tasks);
	assert(task.id === dispatch.task_id && task.status === "dispatched");
	const current = orca(
		"orchestration",
		"worker-show",
		"--dispatch",
		dispatch.id,
	);
	assert(
		current.runId === dispatch.run_id &&
			current.taskId === dispatch.task_id &&
			current.dispatchId === dispatch.id &&
			current.workspace === workspace &&
			current.terminal === worker.terminal &&
			current.terminalState === "active" &&
			current.state === worker.state &&
			current.stage === "input_accepted" &&
			current.liveness === "live",
	);
	if (root) assert(place.state === "working" && current.activity === "working");

	// The CLI's historical aliases and the environment alone cannot establish
	// which Codex thread is currently bound to this Orca chat.
	const database = join(
		home,
		"Library/Application Support/orca/agent-session-domain.db",
	);
	const {
		thread,
		provider,
		workspace: boundWorkspace,
		host,
	} = binding(home, place);
	assert(
		provider === "codex" &&
			host === "local" &&
			boundWorkspace === workspace &&
			thread !== id,
	);
	assert(orcaWake({ database }).stillBound(thread, { chatId: id }));
	assert(currentChat(orca) === actor);
	return {
		dispatch,
		thread,
		workspace,
		start: dispatchTime(dispatch.dispatched_at),
	};
}

export function workerCallback(payload) {
	return (
		payload.hook_event_name === "PreToolUse" &&
		payload.tool_name === "Bash" &&
		!Object.hasOwn(payload, "agent_type") &&
		!Object.hasOwn(payload, "agent_id") &&
		!payload.parent_tool_use_id &&
		!payload.tool_target_is_remote &&
		UUID.test(payload.session_id) &&
		UUID.test(payload.turn_id) &&
		typeof payload.tool_use_id === "string" &&
		payload.tool_use_id.length > 0 &&
		typeof payload.cwd === "string"
	);
}

export function readP3Caller(sources, thread, root) {
	const {
		dispatch,
		workspace,
		thread: bound,
		start,
	} = readAssignment(sources, realpathSync(root));
	assert(bound === thread);
	return {
		bindingSha256: dispatchFingerprint(dispatch, thread, workspace),
		start,
	};
}

export function bindingHint(payload, root, sources) {
	if (
		payload.tool_input?.command !== "true # agent-infra p3 6045 binding" ||
		!workerCallback(payload) ||
		payload.cwd !== root
	)
		return "";
	try {
		return (
			"p3 binding " +
			readP3Caller(sources ?? localSources(), payload.session_id, root)
				.bindingSha256
		);
	} catch {
		return "p3 binding unverified";
	}
}

// The issuer independently looks up its single active worker. No identifier,
// digest or session content is accepted from the worker or from the CLI.
export function issuerFingerprint(sources) {
	const { dispatch, thread, workspace } = readAssignment(sources);
	return dispatchFingerprint(dispatch, thread, workspace);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href &&
	process.argv.length === 3 &&
	process.argv[2] === "--verify-source"
) {
	try {
		console.log(issuerFingerprint(localSources()));
	} catch {
		console.log("unverified");
		process.exitCode = 1;
	}
}
