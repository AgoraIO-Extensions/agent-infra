import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { observeCallerDispatch } from "./caller-observation.mjs";
import { optionValues, shellCommands } from "./shell.mjs";

const WORKFLOW = "deploy-preview.yml";
const CLI_TIMEOUT_MS = 5_000;
const FIELD_FLAGS = ["-f", "-F", "--field", "--raw-field"];
const DIAGNOSTIC_ENVIRONMENT_KEYS = [
	"HOME",
	"PATH",
	"ORCA_AGENT_SESSION_ID",
	"ORCA_CLI_COMMAND",
	"ORCA_ENVIRONMENT",
	"ORCA_STRUCTURED_SESSION",
	"ORCA_TERMINAL_HANDLE",
	"ORCA_USER_DATA",
	"ORCA_USER_DATA_PATH",
];

function cli(env) {
	return env?.ORCA_CLI_COMMAND || "orca";
}

function diagnosticEnvironment(env) {
	return Object.fromEntries(
		DIAGNOSTIC_ENVIRONMENT_KEYS.filter(
			(key) => typeof env?.[key] === "string",
		).map((key) => [key, env[key]]),
	);
}

function jsonRead(executable, args, env) {
	try {
		const output = execFileSync(executable, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: CLI_TIMEOUT_MS,
			killSignal: "SIGKILL",
			maxBuffer: 4 * 1024 * 1024,
			env,
		});
		const envelope = JSON.parse(output);
		return envelope?.ok === true ? (envelope.result ?? null) : null;
	} catch {
		return null;
	}
}

function field(argv, key) {
	const values = optionValues(argv, FIELD_FLAGS);
	return (
		values
			.find((value) => value.startsWith(`${key}=`))
			?.slice(key.length + 1) ?? ""
	);
}

export function isP3StatusCommand(command) {
	if (typeof command !== "string") return false;
	const commands = shellCommands(command);
	if (commands.length !== 1 || commands[0].script || commands[0].compound)
		return false;
	const [program, group, action, workflow] = commands[0].argv;
	return (
		program === "gh" &&
		group === "workflow" &&
		action === "run" &&
		workflow?.toLowerCase().split("@")[0].split("/").at(-1) === WORKFLOW &&
		field(commands[0].argv, "slot") === "p3" &&
		field(commands[0].argv, "command") === "status"
	);
}

function localWorktree(value, cwd) {
	if (typeof value !== "string" || typeof cwd !== "string") return false;
	try {
		return (
			realpathSync(
				value.endsWith(`::${cwd}`) ? cwd : value.slice(value.indexOf("::") + 2),
			) === realpathSync(cwd)
		);
	} catch {
		return false;
	}
}

function workerCandidates(workers, terminal, cwd) {
	if (!Array.isArray(workers) || typeof terminal !== "string" || !terminal)
		return [];
	return workers.filter(
		(worker) =>
			worker?.terminal === terminal &&
			worker?.host === "local" &&
			worker?.liveness === "live" &&
			["ready", "running"].includes(worker?.state) &&
			localWorktree(worker?.workspace, cwd),
	);
}

function unknown(now) {
	return { status: "unverified", count: 0, observedAt: now };
}

function normalizeCaller(caller) {
	if (!caller || typeof caller !== "object") return caller;
	const value =
		typeof caller.orcaSessionId === "string"
			? caller.orcaSessionId.replace(/^orca_session_id:/, "")
			: caller.orcaSessionId;
	return { ...caller, orcaSessionId: value };
}

/**
 * Run one read-only p3 status comparison after the synchronous guard has
 * completed. The CLI records are held in memory and reduced to status/count.
 */
export function observeP3Caller(
	{ command, cwd, env = process.env, now = Date.now() } = {},
	read = jsonRead,
) {
	if (!isP3StatusCommand(command)) return null;
	if (env?.ORCA_ENVIRONMENT && env.ORCA_ENVIRONMENT !== "local")
		return unknown(now);
	if (
		typeof env?.ORCA_TERMINAL_HANDLE !== "string" ||
		!env.ORCA_TERMINAL_HANDLE
	)
		return null;
	const safeRead = (...args) => {
		try {
			return read(...args);
		} catch {
			return null;
		}
	};
	const executable = cli(env);
	const childEnv = diagnosticEnvironment(env);
	const status = safeRead(
		executable,
		["status", "--environment", "local", "--json"],
		childEnv,
	);
	const caller = normalizeCaller(status?.caller);
	if (caller?.live !== true || typeof caller?.orcaSessionId !== "string")
		return unknown(now);
	const shown = safeRead(
		executable,
		["agent", "show", caller.orcaSessionId, "--environment", "local", "--json"],
		childEnv,
	);
	const places = shown?.places;
	const workersResult = safeRead(
		executable,
		["orchestration", "worker-list", "--environment", "local", "--json"],
		childEnv,
	);
	const workers = workerCandidates(
		workersResult?.workers,
		env.ORCA_TERMINAL_HANDLE,
		cwd,
	);
	if (!Array.isArray(places) || places.length !== 1 || workers.length !== 1) {
		if (workers.length > 1)
			return { status: "ambiguous", count: workers.length, observedAt: now };
		return observeCallerDispatch({
			caller,
			places: Array.isArray(places) ? places : [],
			tasks: [],
			dispatches: [],
			scope: {
				repository: "AgoraIO-Extensions/agent-infra",
				workflow: WORKFLOW,
				slot: "p3",
				command: "status",
			},
			worktreeId: places?.[0]?.worktreeId,
			now,
		});
	}
	const [worker] = workers;
	const dispatchView = safeRead(
		executable,
		[
			"orchestration",
			"dispatch-show",
			"--task",
			worker.taskId,
			"--environment",
			"local",
			"--json",
		],
		childEnv,
	);
	const dispatch = dispatchView?.dispatch;
	const workerView = safeRead(
		executable,
		[
			"orchestration",
			"worker-show",
			"--dispatch",
			worker.dispatchId,
			"--environment",
			"local",
			"--json",
		],
		childEnv,
	);
	if (
		!dispatch ||
		!workerView ||
		workerView.dispatchId !== worker.dispatchId ||
		(dispatch.id && dispatch.id !== worker.dispatchId) ||
		(dispatch.task_id && dispatch.task_id !== worker.taskId) ||
		(workerView.taskId && workerView.taskId !== worker.taskId) ||
		(workerView.workspace && worker.workspace !== workerView.workspace)
	)
		return unknown(now);
	return observeCallerDispatch({
		caller,
		places,
		tasks: [{ id: worker.taskId, status: dispatch.status }],
		dispatches: [
			{
				taskId: worker.taskId,
				assigneeOrcaSessionId: dispatch.assignee_orca_session_id,
				hostScope: dispatch.host_scope,
				status: dispatch.status,
				workerState: workerView.state,
				worktreeId: workerView.workspace,
				capabilityRevokedAt: dispatch.capability_revoked_at,
				completedAt: dispatch.completed_at,
				terminationReason: dispatch.termination_reason,
				expiresAt: dispatch.expires_at,
			},
		],
		scope: {
			repository: "AgoraIO-Extensions/agent-infra",
			workflow: WORKFLOW,
			slot: "p3",
			command: "status",
		},
		worktreeId: workerView.workspace,
		now,
	});
}

export function renderCallerObservation(observation) {
	if (!observation) return "";
	const match = observation.status === "matched" ? "true" : "unverified";
	const count =
		Number.isSafeInteger(observation.count) && observation.count >= 0
			? observation.count
			: 0;
	return `p3 caller observation match=${match} count=${count}`;
}
