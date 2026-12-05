import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { type createPreflightAttemptStore, type MeasurementTuple } from "./preflight-attempts.ts";

type AttemptStore = ReturnType<typeof createPreflightAttemptStore>;
const submitMessage = "production-template-preflight-submit-v1";
const submitResponse = "production-template-preflight-result-v1";

export function protectedPreflightChildEnvironment(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const child = { ...parent };
	for (const name of [
		"AGENT_INFRA_RELAY_KEY_FILE", "AGENT_INFRA_TASK_ACCEPTANCE_FILE",
		"AGENT_INFRA_PREFLIGHT_PROTECTION_FILE", "GH_TOKEN", "GITHUB_TOKEN",
	]) delete child[name];
	return child;
}

export function requestProtectedPreflightSubmit(body: Record<string, unknown>): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const unavailable = () => fail(new Error("PREFLIGHT_PROTECTED_PARENT_UNAVAILABLE"));
		const timer = setTimeout(unavailable, 120_000);
		function dispose() {
			clearTimeout(timer);
			process.off("message", onResponse);
			process.off("disconnect", unavailable);
		}
		function fail(error: Error) {
			dispose();
			reject(error);
		}
		function onResponse(value: unknown) {
			const reply = value as { kind?: string; accepted?: unknown } | null;
			if (reply?.kind !== submitResponse) return;
			if (reply.accepted === undefined) return unavailable();
			dispose();
			resolve(reply.accepted);
		}
		if (!process.send || !process.connected) return unavailable();
		process.on("message", onResponse);
		process.once("disconnect", unavailable);
		process.send({ kind: submitMessage, body }, error => { if (error) unavailable(); });
	});
}

export function bindProtectedPreflightChild(child: ChildProcess, submit: (body: unknown) => Promise<unknown>) {
	let submitted: Promise<void> | undefined;
	const listener = (value: unknown) => {
		const message = value as { kind?: string; body?: unknown } | null;
		if (message?.kind !== submitMessage || submitted) return;
		submitted = (async () => {
			let accepted: unknown;
			try {
				accepted = await submit(message.body);
			} catch { /* No response authorizes a replay. The sender record remains readable. */ }
			if (child.connected) child.send({ kind: submitResponse, accepted }, () => {});
		})();
	};
	child.on("message", listener);
	return async () => {
		child.off("message", listener);
		await submitted;
	};
}

/** Only the parent of the validated App runner sends the effectful request. */
export function createProtectedPreflightSubmit<Request, Response>(options: {
	store: AttemptStore;
	tuple: MeasurementTuple;
	reservationRef: string;
	podUid: string;
	podName?: string;
	validationSessionId?: string;
	send(body: Request): Promise<Response>;
	readAcceptance(response: Response, operationId: string): { hostSessionRef: string; evidence: string };
}) {
	return async ({ operationId, requestDigest, validationSessionId = options.validationSessionId, body }: {
		operationId: string; requestDigest: string; validationSessionId?: string; body: Request;
	}) => {
		if (!validationSessionId) throw new Error("PREFLIGHT_ATTEMPT_SUBMISSION_INVALID");
		const permit = await options.store.registerSubmission(options.tuple, options.reservationRef, {
			podUid: options.podUid,
			...(options.podName && { podName: options.podName }),
			validationSessionId,
			operationId,
			requestDigest,
		});
		if (permit.status !== "send") throw new Error("PREFLIGHT_ATTEMPT_SEND_UNCONFIRMED");
		const response = await options.send(body);
		const { hostSessionRef, evidence } = options.readAcceptance(response, operationId);
		await options.store.recordAcceptance(options.tuple, permit.submission.ref, {
			hostSessionRef,
			evidenceSha256: createHash("sha256").update(evidence).digest("hex"),
		});
		return response;
	};
}

// These V4 request schemas reject null before granting access to either operation.
export async function requireProtectedRuntimeV4(origin: string, serviceToken: string) {
	for (const path of ["/internal/runtime/v4/turns", "/internal/runtime/v4/events/read"]) {
		const response = await fetch(new URL(path, origin), {
			method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
			headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` },
			body: "null",
		});
		assert(response.status === 400 && response.headers.get("content-type")?.includes("application/json"), "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
		const body = await response.text();
		assert(Buffer.byteLength(body) <= 4096, "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
		const result = JSON.parse(body);
		assert(result?.schemaVersion === 1 && result.code === "RUNTIME_REQUEST_INVALID", "PREFLIGHT_RUNTIME_PROTOCOL_UNSUPPORTED");
	}
}
