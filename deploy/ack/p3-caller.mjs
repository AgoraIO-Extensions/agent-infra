import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Keep the TypeScript reader inside the guarded operation. A missing module
// must deny this request without breaking startup of the general hook.
const require = createRequire(import.meta.url);

export function readP3Install(get, head, action, at) {
	const { readReviewedP3Scope } = require("./preview-p3-scope.ts");
	// One fresh, synchronous round per decision. Re-evaluate the full schedule
	// after the last slow read, including the shared Apply bound. No response
	// is carried from the hook to the CLI, or from submission to closeout.
	const answers = new Map();
	const scope = readReviewedP3Scope(
		(route) => {
			const response = get(route);
			answers.set(route, response);
			return response;
		},
		head,
		action,
		at,
	);
	return {
		scope,
		check(step, time, taskUntil) {
			const checked = readReviewedP3Scope(
				(route) => answers.get(route),
				head,
				step,
				time,
			);
			assert(checked.reviewId === scope.reviewId);
			// A shorter dispatch cannot fund the rest of the step sequence
			// and its closeout from time remaining only on the public review.
			if (taskUntil !== null)
				assert(
					Number.isSafeInteger(taskUntil) &&
						time < taskUntil - (checked.expiresAt - checked.deadline),
				);
		},
	};
}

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
	function readTimeout() {
		const timeout = Math.min(5000, Math.floor(deadline - performance.now()));
		assert(timeout > 0);
		return timeout;
	}
	function read(program, args, environment, parse = JSON.parse) {
		return parse(
			execFileSync(program, args, {
				env: environment,
				cwd: home,
				encoding: "utf8",
				timeout: readTimeout(),
				killSignal: "SIGKILL",
				maxBuffer: 2 * 1024 * 1024,
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
	}
	async function artifacts() {
		const { previewArtifactReader } = await import(
			"../release/preview-artifact.ts"
		);
		return previewArtifactReader(
			{ ...env, PATH: `${dirname(gh)}:${env.PATH}` },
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
	}
	return {
		home,
		gh,
		env,
		thread: context.CODEX_THREAD_ID,
		artifacts,
		readTimeout,
		now: Date.now,
		github: (path) =>
			read(
				gh,
				["api", "--hostname", "github.com", "--method", "GET", path],
				env,
			),
		async p3Reuse(head, previous, stage, proof) {
			const { existingP3Release } = await import(
				"./preview-release.ts"
			);
			const { requireDaily } = await import(
				"../release/release-candidate.mjs"
			);
			const reader = await artifacts();
			// Only the installer compares prior observations with this independent
			// selection. Tap the actual reads; never serve a reply from this map.
			const actions = {
				api(path, ...args) {
					const result = reader.json(path, ...args);
					if (
						proof &&
						/^actions\/runs\/\d+(?:\/attempts\/\d+(?:\/jobs\?per_page=100)?)?$/.test(
							path,
						)
					) {
						const answers = proof.get(path) ?? [];
						answers.push(result);
						proof.set(path, answers);
					}
					return result;
				},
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
					if (proof) {
						const { id, digest } = verified;
						const value = JSON.parse(verified.text);
						if (file === "preview-parent-source.json")
							proof.set("parent", {
								id,
								digest,
								origin: value.prepareOrigin,
								previousRun: value.previousRun,
							});
						if (file === "mirror-receipt.json")
							proof.set("mirror", {
								id,
								digest,
								images: value.images.map(({ name, status }) => ({
									name,
									status,
								})),
							});
						// The earlier reuse lookup also reads a source hint. Keep
						// only the complete plan selected after that lookup.
						if (file === "preview-source.json")
							proof.set("plan", { originals: [], images: [] });
						if (
							[
								"preview-source.json",
								"preview-registry-target.json",
								"preview-image.json",
							].includes(file)
						) {
							const plan = proof.get("plan");
							plan.originals.push([artifact.name, id, digest]);
							if (file === "preview-image.json")
								plan.images.push({ name: value.name, status: value.status });
						}
					}
					return verified.text;
				},
			};
			const selection = await existingP3Release(actions, head, {
				previous,
				stage,
			});
			const { release } = selection;
			proof?.set("selection", selection);
			requireDaily(release.source.sha, release.source.repository, {
				api: reader.json,
				reader,
				reuseOnly: true,
			});
			return true;
		},
		p3Deployment(jobId, command, expectedUidDigest) {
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
				(text) => p3Deployment(text, command, expectedUidDigest),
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
export function p3Deployment(
	text,
	command = "deploy",
	expectedUidDigest = null,
) {
	assert(["deploy", "prepare-namespace"].includes(command));
	const rows = text
		.split(/\r?\n/)
		.map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, ""))
		.filter((line) => line.startsWith(`{"slot":"p3","command":"${command}",`));
	assert(rows.length === 1);
	const row = JSON.parse(rows[0]);
	assert(row.command === command);
	const { passed, slot, sourceSha, executor, revision, p3 } = row;
	if (command === "prepare-namespace") {
		assert(
			row.state === "namespace-prepared" &&
				row.namespace === "agent-infra-preview-p3" &&
				UUID.test(row.namespaceUid),
		);
		if (expectedUidDigest !== null) {
			const {
				p3NamespaceUidSha256,
			} = require("./preview-p3-scope.ts");
			assert(p3NamespaceUidSha256(row.namespaceUid) === expectedUidDigest);
		}
		return {
			passed,
			command,
			slot,
			sourceSha,
			executor,
			state: row.state,
			...(expectedUidDigest !== null && { namespaceVerified: true }),
		};
	}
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

export function dispatchTime(value) {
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

export function activeWorker(orca, root) {
	// Decline incomplete pages rather than picking the first live terminal.
	const page = orca(
		"orchestration",
		"worker-list",
		"--terminal-state",
		"active",
		"--limit",
		"100",
	);
	assert(
		!page.nextCursor &&
			!page.truncated &&
			!page.warnings?.length &&
			Array.isArray(page.workers),
	);
	const worker = only(
		root
			? page.workers.filter((w) => w.workspace?.endsWith(`::${root}`))
			: page.workers,
	);
	// A second location for the same assignment must not disappear when
	// selecting the checkout. Other, unrelated tasks may share the page.
	assert(
		!page.workers.some(
			(other) =>
				other !== worker &&
				(other.taskId === worker.taskId ||
					other.dispatchId === worker.dispatchId ||
					other.terminal === worker.terminal),
		),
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
	consistent(worker, "agent", "codex");
	return worker;
}

export function currentChat(orca) {
	const { caller } = orca("status");
	assert(caller?.live === true && typeof caller.orcaSessionId === "string");
	const id = caller.orcaSessionId.replace(/^orca_session_id:/, "");
	assert(UUID.test(id));
	return id;
}

function originalDispatch(orca, taskId) {
	assert(/^task_[a-f0-9]+$/.test(taskId));
	const { dispatch } = orca("orchestration", "dispatch-show", "--task", taskId);
	const id = dispatch.assignee_orca_session_id;
	assert(
		UUID.test(id) &&
			/^ctx_[a-f0-9]+$/.test(dispatch.id) &&
			dispatch.task_id === taskId &&
			/^run_[a-f0-9]+$/.test(dispatch.run_id) &&
			/^structworker_[\da-f-]+$/.test(dispatch.assignee_handle) &&
			UUID.test(dispatch.creator_orca_session_id) &&
			dispatch.creator_orca_session_id !== id &&
			dispatch.depth === 1 &&
			dispatch.creator_dispatch_id === null &&
			dispatch.follow_up_of_dispatch_id === null &&
			dispatch.retry_of_dispatch_id === null,
	);
	assert.deepEqual(JSON.parse(dispatch.host_scope), {
		kind: "local",
		hostId: "local",
	});
	return dispatch;
}

export function localChat(orca, id) {
	const chat = orca("agent", "show", `orca_session_id:${id}`);
	const place = only(chat.places);
	const workspace = place.worktreeId;
	assert(
		chat.kind === "chat" &&
			chat.orcaSessionId === id &&
			place.orcaSessionId === id &&
			place.kind === "chat" &&
			typeof workspace === "string" &&
			place.hostId === "local" &&
			place.agent === "codex" &&
			place.paneKey.startsWith(`structured-agent-session-${id}:`),
	);

	return place;
}

// The CLI alias can reference a previous thread. Both directions must identify
// the same local, native chat in one read-only snapshot. Do not read messages.
export function nativeBinding(home, id) {
	assert(UUID.test(id));
	const db = new DatabaseSync(
		join(home, "Library/Application Support/orca/agent-session-domain.db"),
		{ readOnly: true, timeout: 250 },
	);
	try {
		const row = only(
			db.prepare(`SELECT session_id AS id, adopted_native_id AS thread,
				json_extract(record_json,'$.provider') AS provider,
				json_extract(record_json,'$.location.workspaceId') AS workspace,
				json_extract(record_json,'$.location.executionHostId') AS host,
				json_extract(record_json,'$.location.connectionId') AS connection,
				json_extract(record_json,'$.location.wslDistro') AS wsl,
				json_extract(record_json,'$.conversationCommand') AS command,
				json_extract(record_json,'$.createdAt') AS createdAt
				FROM agent_session_records
				WHERE session_id = ? COLLATE NOCASE OR adopted_native_id COLLATE NOCASE IN
				(SELECT adopted_native_id FROM agent_session_records WHERE session_id = ?)`)
				.all(id, id),
		);
		const { thread, workspace } = row;
		assert(
			row.id === id &&
				row.provider === "codex" &&
				row.host === "local" &&
				Number.isSafeInteger(row.createdAt) &&
				row.createdAt > 0 &&
				UUID.test(thread) &&
				thread.toLowerCase() !== id.toLowerCase() &&
				typeof workspace === "string" &&
				workspace.trim() &&
				row.connection === null &&
				row.wsl === null &&
				row.command === null,
		);
		return { thread, workspace };
	} finally {
		db.close();
	}
}

// The reviewed fingerprint covers the issuer chat and the worker's native
// identity. The issuer's current native binding is only an in-memory snapshot.
function originalBindings(home, dispatch, workspace) {
	const issuer = nativeBinding(home, dispatch.creator_orca_session_id);
	const worker = nativeBinding(home, dispatch.assignee_orca_session_id);
	assert(worker.workspace === workspace && worker.thread !== issuer.thread);
	return { issuer, worker };
}

function consistent(row, key, value) {
	if (Object.hasOwn(row, key)) assert.equal(row[key], value);
}

function activeDispatch(orca, worker) {
	const dispatch = originalDispatch(orca, worker.taskId);
	consistent(worker, "runId", dispatch.run_id);
	assert(
		dispatch.id === worker.dispatchId &&
			dispatch.status === "dispatched" &&
			dispatch.assignee_handle === worker.terminal &&
			dispatch.completed_at === null &&
			dispatch.capability_revoked_at === null &&
			dispatch.termination_reason === null &&
			dispatch.failure_count === 0,
	);
	return dispatch;
}

// Only the active list supplies the host, outcome and liveness for admission.
// The compact detail independently identifies the accepted input. Additional
// fields, when present, must agree with the list and never replace it.
export function activeDetail(orca, dispatch, worker, place, root) {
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
			current.workspace === worker.workspace &&
			current.terminal === worker.terminal &&
			current.stage === "input_accepted",
	);
	for (const key of ["host", "outcome", "terminalState", "state", "liveness"])
		consistent(current, key, worker[key]);
	consistent(current, "agent", "codex");
	consistent(worker, "stage", current.stage);
	if (root) assert(place.state === "working" && current.activity === "working");
	if (root) consistent(worker, "activity", current.activity);
}

function originalTask(orca, dispatch, active) {
	const listing = orca(
		"orchestration",
		"task-list",
		"--run",
		dispatch.run_id,
		...(active ? ["--status", "dispatched"] : []),
	);
	assert(!listing.truncated && !listing.nextCursor && !listing.warnings?.length);
	const task = only(
		active
			? listing.tasks
			: listing.tasks.filter((item) => item.id === dispatch.task_id),
	);
	assert(task.id === dispatch.task_id && task.status === dispatch.status);
	consistent(task, "runId", dispatch.run_id);
	consistent(task, "dispatchId", dispatch.id);
}

function readAssignment({ orca, home }, root) {
	const actor = currentChat(orca);
	const worker = activeWorker(orca, root);
	const dispatch = activeDispatch(orca, worker);
	const id = dispatch.assignee_orca_session_id;
	assert(actor === (root ? id : dispatch.creator_orca_session_id));
	const place = localChat(orca, id);
	const workspace = place.worktreeId;
	assert(workspace === worker.workspace);
	originalTask(orca, dispatch, true);
	activeDetail(orca, dispatch, worker, place, root);

	// The CLI's historical aliases and the environment alone cannot establish
	// which Codex thread is currently bound to this Orca chat.
	const { issuer, worker: bound } = originalBindings(home, dispatch, workspace);
	const { thread } = bound;
	if (!root) assert(localChat(orca, actor).worktreeId === issuer.workspace);
	assert(currentChat(orca) === actor);
	const latest = activeDispatch(orca, worker);
	assert(
		dispatchFingerprint(latest, thread, workspace) ===
			dispatchFingerprint(dispatch, thread, workspace) &&
			latest.expires_at === dispatch.expires_at,
	);
	return {
		dispatch,
		thread,
		workspace,
		issuer,
		start: dispatchTime(dispatch.dispatched_at),
	};
}

// The full view nests identity under projection and a separate dispatch.
// Neither a compact response nor a live listing proves a stopped assignment.
function originalWorkspace(orca, dispatch, root) {
	const full = orca(
		"orchestration",
		"worker-show",
		"--dispatch",
		dispatch.id,
		"--full",
	);
	const { projection, dispatch: record } = full;
	assert(
		projection.host.id === "local" &&
			projection.host.kind === "local" &&
			projection.runId === dispatch.run_id &&
			projection.taskId === dispatch.task_id &&
			projection.dispatchId === dispatch.id &&
			record.runId === projection.runId &&
			record.taskId === projection.taskId &&
			record.id === projection.dispatchId &&
			record.assigneeHandle === dispatch.assignee_handle,
	);
	assert.deepEqual(
		typeof record.hostScope === "string"
			? JSON.parse(record.hostScope)
			: record.hostScope,
		JSON.parse(dispatch.host_scope),
	);
	consistent(full, "host", "local");
	consistent(record, "status", dispatch.status);
	consistent(
		record,
		"assigneeOrcaSessionId",
		dispatch.assignee_orca_session_id,
	);
	consistent(record, "creatorOrcaSessionId", dispatch.creator_orca_session_id);
	const workspace = projection.workspace.id;
	assert(typeof workspace === "string" && workspace.endsWith(`::${root}`));
	return workspace;
}

// A stopped worker need no longer have an active terminal. Its immutable
// assignment, native binding and original issuer must still be recoverable.
// Neither a caller-provided worker id nor a new active assignment is evidence.
export function readP3Owner({ orca, home }, thread, root, taskId) {
	const actor = currentChat(orca);
	const dispatch = originalDispatch(orca, taskId);
	const worker = dispatch.assignee_orca_session_id;
	assert(actor === worker || actor === dispatch.creator_orca_session_id);
	// A local issuer can have an opaque workspace id. Authenticate its own
	// place and native thread independently of the checkout used to run the CLI.
	assert(realpathSync(root) === root);
	const place = localChat(orca, actor);
	assert(
		place.state === "working" &&
			place.worktreeId.trim() &&
			(!place.worktreeId.includes("::/") ||
				place.worktreeId.endsWith(`::${root}`)),
	);
	const workspace = originalWorkspace(orca, dispatch, root);
	originalTask(orca, dispatch, false);
	if (dispatch.status === "dispatched") {
		assert(
			dispatch.completed_at === null && dispatch.termination_reason === null,
		);
	} else {
		assert(
			["stopped", "completed", "failed", "abandoned"].includes(dispatch.status),
		);
	}
	assert(currentChat(orca) === actor);
	const { issuer, worker: original } = originalBindings(
		home,
		dispatch,
		workspace,
	);
	const caller = actor === worker ? original : issuer;
	assert(caller.workspace === place.worktreeId && caller.thread === thread);
	return {
		// Compared in memory across the lookup, never added to the permit or receipt.
		caller: actor,
		workspace: place.worktreeId,
		issuer,
		status: dispatch.status,
		taskId,
		bindingSha256: dispatchFingerprint(dispatch, original.thread, workspace),
		start: dispatchTime(dispatch.dispatched_at),
		revokedAt:
			dispatch.capability_revoked_at === null
				? null
				: dispatchTime(dispatch.capability_revoked_at),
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
		issuer,
		thread: bound,
		start,
	} = readAssignment(sources, realpathSync(root));
	assert(bound === thread);
	const expiresAt =
		dispatch.expires_at == null ? null : dispatchTime(dispatch.expires_at);
	if (expiresAt !== null) assert(sources.now() < expiresAt);
	return {
		issuer,
		creator: dispatch.creator_orca_session_id,
		dispatchId: dispatch.id,
		bindingSha256: dispatchFingerprint(dispatch, thread, workspace),
		taskId: dispatch.task_id,
		start,
		expiresAt,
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

export function planFingerprint(originals) {
	return createHash("sha256").update(JSON.stringify(originals)).digest("hex");
}

// Keep archive contents inside the reader. Bind even a digest-verified member
// to the original producing run and executor before using any of its fields.
export function p3Artifact(reader, run, name, member, listed) {
	const artifact = listed
		? reader.readVerified(run.id, name, member, { listed })
		: reader.readVerified(run.id, name, member);
	if (!artifact) return;
	assert(
		Number.isSafeInteger(artifact.id) &&
			artifact.id > 0 &&
			artifact.run?.id === run.id &&
			artifact.run.head_sha === run.head_sha &&
			/^sha256:[a-f0-9]{64}$/.test(artifact.digest),
	);
	return {
		id: artifact.id,
		digest: artifact.digest,
		value: JSON.parse(artifact.text),
	};
}

export function p3Selection(
	reader,
	{ id, intent, source, browserDeclarationSha256 },
	listed,
) {
	assert(intent.step === "deploy" && !intent.stage);
	const artifact = p3Artifact(
		reader,
		{ id, head_sha: intent.head },
		"preview-parent-source-1",
		"preview-parent-source.json",
		listed,
	);
	if (!artifact) return;
	const { value: parent } = artifact;
	assert(
		parent.parentRunId === id &&
			parent.parentAttempt === 1 &&
			parent.slot === "p3" &&
			parent.previewSlot === "p3" &&
			parent.mainSha === intent.head &&
			parent.sourceSha === source &&
			parent.p3Stage === "install" &&
			parent.previousRun === intent.namespaceRun &&
			parent.branchSha256 ===
				createHash("sha256").update("main").digest("hex") &&
			/^[0-9a-f]{40}$/.test(parent.branchTipSha) &&
			parent.browserDeclarationSha256 === browserDeclarationSha256 &&
			/^[0-9a-f]{64}$/.test(parent.registry) &&
			Number.isSafeInteger(parent.prepareRunId) &&
			parent.prepareRunId > 0 &&
			parent.prepareRunId !== id,
	);
	const selection = {
		id: parent.prepareRunId,
		artifactId: artifact.id,
		digest: artifact.digest,
	};
	const fields = ["prepareOrigin", "prepareAttempt", "prepareHeadSha"];
	if (fields.every((key) => !Object.hasOwn(parent, key)))
		return { ...selection, origin: "unknown" };
	assert(
		["dispatched", "reused"].includes(parent.prepareOrigin) &&
			Number.isSafeInteger(parent.prepareAttempt) &&
			parent.prepareAttempt > 0 &&
			(parent.prepareOrigin !== "dispatched" || parent.prepareAttempt === 1) &&
			/^[0-9a-f]{40}$/.test(parent.prepareHeadSha),
	);
	return {
		...selection,
		origin: parent.prepareOrigin,
		attempt: parent.prepareAttempt,
		head: parent.prepareHeadSha,
		registry: parent.registry,
	};
}
