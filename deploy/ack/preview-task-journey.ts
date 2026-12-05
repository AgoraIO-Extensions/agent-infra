import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export type TaskHandle = { conversationId: string; executionId: string; messageId?: string };
export type AdmissionProof = {
	admission: { key: string; agentSha256: string; lastHttpStatus?: number };
	sample: { agentSha256: string; sessionSha256: string; executionSha256: string };
	messageId?: string;
};
type Inputs = {
	origin: string;
	agentId: string;
	owner: string;
	key: string;
	priorTask?: TaskHandle;
	retainAdmission?: (task: TaskHandle, evidence: AdmissionProof) => void;
	verifyImage: (conversationId: string, executionId: string) => Promise<boolean>;
	retainControl?: (read: () => Promise<boolean>) => void;
	request?: typeof fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	intervalMs?: number;
};
type JourneyResult = {
	passed: boolean; stage: string; persistedReply: boolean; modelCompleted: boolean; releaseImage: boolean;
	admission?: AdmissionProof["admission"]; sample?: AdmissionProof["sample"]; cancelRequested?: boolean;
};

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const safeId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(value);

function taskEvents(snapshot: any, task: TaskHandle): any[] {
	if (!Array.isArray(snapshot.events)) return [];
	return snapshot.events.filter(
		(event: any) =>
			event?.kind === "event" &&
			event.conversationId === task.conversationId &&
			event.executionId === task.executionId,
	);
}

function completedModelReply(snapshot: any, task: TaskHandle) {
	if (
		snapshot?.schemaVersion !== 1 ||
		snapshot.status !== "completed" ||
		snapshot.conversationId !== task.conversationId ||
		snapshot.executionId !== task.executionId ||
		typeof snapshot.output !== "string" ||
		snapshot.output.trim() !== "READY" ||
		!Array.isArray(snapshot.events)
	)
		return false;
	const events = taskEvents(snapshot, task);
	return (
		events.some(
			(event: any) =>
				event.type === "execution.operation" &&
				event.payload?.kind === "model" &&
				event.payload.phase === "completed" &&
				!!event.payload.operationRef &&
				!!event.payload.attemptRef &&
				!!event.payload.model?.modelId,
		) &&
		events
			.filter((event: any) => event.type === "text.delta")
			.map((event: any) => event.payload.text)
			.join("")
			.trim() === "READY"
	);
}

export async function runTaskJourney({
	origin,
	agentId,
	owner,
	key,
	priorTask,
	retainAdmission,
	verifyImage,
	retainControl,
	request = fetch,
	signal,
	timeoutMs = 12 * 60_000,
	intervalMs = 3_000,
}: Inputs): Promise<JourneyResult> {
	const deadline = AbortSignal.timeout(timeoutMs);
	const journey = signal ? AbortSignal.any([signal, deadline]) : deadline;
	let path: string | undefined;
	let terminal = false;
	const call = (method: string, path: string, token: string, body?: object, idempotency?: string, control = journey) =>
		request(new URL(path, origin), {
			method,
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.any([control, AbortSignal.timeout(25_000)]),
			headers: {
				authorization: "Bearer " + token,
				...(body && { "Content-Type": "application/json" }),
				...(idempotency && { "Idempotency-Key": idempotency }),
			},
			...(body && { body: JSON.stringify(body) }),
		});
	const result: JourneyResult = {
		passed: false,
		stage: "admission",
		persistedReply: false,
		modelCompleted: false,
		releaseImage: false,
	};
	try {
		journey.throwIfAborted();
		let task = priorTask;
		result.stage = priorTask ? "read-original-task" : "admission-unknown";
		const admission: AdmissionProof["admission"] = { key, agentSha256: sha256(agentId) };
		result.admission = admission;
		if (!task) {
			try {
				const response = await call(
					"POST",
					"/api/v1/agents/" + encodeURIComponent(agentId) + "/tasks",
					owner,
					{ schemaVersion: 1, text: "Reply with exactly READY and no other text." },
					key,
					deadline,
				);
				admission.lastHttpStatus = response.status;
				if (response.status === 202) {
					const accepted = await response.json();
					if (
						accepted.schemaVersion === 1 &&
						accepted.status === "accepted" &&
						[accepted.conversationId, accepted.executionId, accepted.messageId].every(safeId)
					) task = accepted;
				} else if (response.status >= 400 && response.status < 500) {
					result.stage = "admission-rejected";
				}
			} catch {
				// Keep the original key when no Task handle can be confirmed.
			}
		}
		if (!task) return result;
		const admitted = task;
		const sample = {
			agentSha256: sha256(agentId),
			sessionSha256: sha256(task.conversationId),
			executionSha256: sha256(task.executionId),
		};
		result.sample = sample;
		const taskPath =
			"/api/v1/conversations/" +
			encodeURIComponent(task.conversationId) +
			"/tasks/" +
			encodeURIComponent(task.executionId);
		path = taskPath;
		retainAdmission?.({ conversationId: task.conversationId, executionId: task.executionId }, {
			admission, sample, messageId: admitted.messageId,
		});
		result.stage = "persisted-reply";
		while (!journey.aborted) {
			const response = await call("GET", taskPath, owner);
			if (response.status === 200) {
				const snapshot = await response.json();
				if (
					snapshot.schemaVersion !== 1 ||
					snapshot.conversationId !== task.conversationId ||
					snapshot.executionId !== task.executionId
				)
					return result;
				if (["completed", "failed", "cancelled"].includes(snapshot.status)) terminal = true;
				if (completedModelReply(snapshot, task)) {
					result.persistedReply = true;
					result.modelCompleted = true;
					retainControl?.(async () => {
						const own = await call(
							"GET",
							taskPath,
							owner,
							undefined,
							undefined,
							signal ?? AbortSignal.timeout(25_000),
						);
						return own.status === 200 && completedModelReply(await own.json(), admitted);
					});
					break;
				}
				if (snapshot.status === "completed") {
					// Runtime completion may arrive before its ordered archive, including the model and text events.
					const archiveComplete = taskEvents(snapshot, task).some(
						(event: any) => event.type === "execution.status" && event.payload?.status === "completed",
					);
					if (archiveComplete) return result;
				} else if (!["waiting", "submitted", "processing", "unknown"].includes(snapshot.status)) return result;
			} else if (![502, 503, 504].includes(response.status)) return result;
			await delay(intervalMs, undefined, { signal: journey });
		}
		if (!result.persistedReply) return result;
		result.stage = "release-image";
		result.releaseImage = await verifyImage(task.conversationId, task.executionId);
		if (!result.releaseImage) return result;
		result.passed = true;
		result.stage = "completed";
		return result;
	} catch {
		return result;
	} finally {
		if (!priorTask && path && !terminal) {
			// Stop only the fresh Execution accepted under this idempotency key.
			const cancellation = await call(
				"POST",
				path + "/cancel",
				owner,
				{ schemaVersion: 1 },
				key + "-cancel",
				AbortSignal.timeout(5_000),
			).catch(() => undefined);
			result.cancelRequested = cancellation?.status === 202;
		}
	}
}
