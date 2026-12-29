// Read-only in-memory adapter for a non-publishing p3 observation. It never
// invokes Orca, writes state, or participates in a guard decision.
const LOCAL_SCOPE = '{"kind":"local","hostId":"local"}';
const ACTIVE_TASK_STATES = new Set([
	"dispatched",
	"working",
	"running",
	"in-progress",
]);
const ACTIVE_WORKER_STATES = new Set(["ready", "running"]);
const ACTIVE_PLACE_STATES = new Set(["ready", "running", "working"]);
const TERMINAL_DISPATCH_STATES = new Set([
	"completed",
	"failed",
	"stopped",
	"abandoned",
	"released",
	"succeeded",
]);

function result(status, count, observedAt) {
	return { status, count, observedAt };
}

function localScope(value) {
	if (value === LOCAL_SCOPE) return true;
	if (typeof value === "string") {
		try {
			return localScope(JSON.parse(value));
		} catch {
			return false;
		}
	}
	if (!value || typeof value !== "object") return false;
	return value.kind === "local" && value.hostId === "local";
}

function time(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function terminalDispatch(dispatch) {
	return (
		TERMINAL_DISPATCH_STATES.has(dispatch?.status) ||
		TERMINAL_DISPATCH_STATES.has(dispatch?.workerState) ||
		dispatch?.completedAt != null ||
		dispatch?.terminationReason != null
	);
}

function activeTask(task) {
	return ACTIVE_TASK_STATES.has(task?.status);
}

/**
 * Compare the caller, its single Orca place, one active task and one active
 * dispatch in memory. The return value intentionally contains only status,
 * count and observation time. It does not retain or expose identifiers,
 * commands, task prose, or session content.
 */
export function observeCallerDispatch({
	caller,
	places,
	tasks,
	dispatches,
	scope,
	worktreeId,
	now = Date.now(),
} = {}) {
	const observedAt = time(now) ?? Date.now();
	if (
		scope?.repository !== "AgoraIO-Extensions/agent-infra" ||
		scope.workflow !== "deploy-preview.yml" ||
		scope.slot !== "p3" ||
		scope.command !== "status"
	)
		return result("out-of-scope", 0, observedAt);
	if (
		!caller ||
		typeof caller.orcaSessionId !== "string" ||
		!caller.orcaSessionId ||
		!Array.isArray(places) ||
		!Array.isArray(tasks) ||
		!Array.isArray(dispatches)
	)
		return result("missing", 0, observedAt);
	if (caller.live !== true) return result("inactive", 0, observedAt);
	if (places.length === 0) return result("missing", 0, observedAt);
	if (places.length !== 1)
		return result("ambiguous", places.length, observedAt);
	const [place] = places;
	if (
		place?.orcaSessionId !== caller.orcaSessionId ||
		place?.hostId !== "local" ||
		place?.agent !== "codex" ||
		!ACTIVE_PLACE_STATES.has(place?.state) ||
		(typeof worktreeId === "string" && place?.worktreeId !== worktreeId)
	)
		return result("conflict", 0, observedAt);

	const sessionDispatches = dispatches.filter(
		(dispatch) => dispatch?.assigneeOrcaSessionId === caller.orcaSessionId,
	);
	if (sessionDispatches.length === 0) return result("missing", 0, observedAt);
	if (
		sessionDispatches.some((dispatch) => dispatch?.capabilityRevokedAt != null)
	)
		return result("revoked", sessionDispatches.length, observedAt);
	if (
		sessionDispatches.some((dispatch) => {
			const expiresAt = time(dispatch?.expiresAt);
			return expiresAt !== null && expiresAt <= observedAt;
		})
	)
		return result("expired", sessionDispatches.length, observedAt);

	const taskById = new Map(
		tasks
			.filter((task) => typeof task?.id === "string")
			.map((task) => [task.id, task]),
	);
	const candidates = sessionDispatches.filter((dispatch) => {
		if (
			!dispatch ||
			!localScope(dispatch.hostScope) ||
			dispatch.status !== "dispatched" ||
			!ACTIVE_WORKER_STATES.has(dispatch.workerState ?? dispatch.state) ||
			(place?.worktreeId && dispatch.worktreeId !== place.worktreeId) ||
			terminalDispatch(dispatch)
		)
			return false;
		return activeTask(taskById.get(dispatch.taskId));
	});
	if (candidates.length > 1)
		return result("ambiguous", candidates.length, observedAt);
	if (candidates.length === 0) {
		if (
			sessionDispatches.some(
				(dispatch) => dispatch?.worktreeId !== place?.worktreeId,
			)
		)
			return result("conflict", 0, observedAt);
		if (sessionDispatches.some(terminalDispatch))
			return result("ended", sessionDispatches.length, observedAt);
		return result("missing", 0, observedAt);
	}
	return result("matched", 1, observedAt);
}
