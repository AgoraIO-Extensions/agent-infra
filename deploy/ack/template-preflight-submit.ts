import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type createPreflightAttemptStore, type MeasurementTuple, type PreflightRuntimeRecovery } from "./preflight-attempts.ts";

type AttemptStore = ReturnType<typeof createPreflightAttemptStore>;
/** The fixed production tool is the only V4 sender for the reserved attempt. */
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
	return async ({ operationId, requestDigest, validationSessionId = options.validationSessionId, recovery, probeOperationId, body }: {
		operationId: string; requestDigest: string; validationSessionId?: string; recovery?: PreflightRuntimeRecovery; probeOperationId?: string; body: Request;
	}) => {
		if (!validationSessionId) throw new Error("PREFLIGHT_ATTEMPT_SUBMISSION_INVALID");
		const permit = await options.store.registerSubmission(options.tuple, options.reservationRef, {
			podUid: options.podUid,
			...(options.podName && { podName: options.podName }),
			validationSessionId,
			operationId,
			requestDigest,
			...(recovery && { recovery }),
		}, probeOperationId);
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

/** A validly shaped request with a valid service identity must still be rejected for its foreign signing key. */
export async function requireForeignRuntimeGrantDenied(origin: string, serviceToken: string, body: unknown) {
	const response = await fetch(new URL("/internal/runtime/v4/turns", origin), {
		method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
		headers: { "content-type": "application/json", authorization: `Bearer ${serviceToken}` }, body: JSON.stringify(body),
	});
	const failure = "PREFLIGHT_RUNTIME_FOREIGN_GRANT_NOT_DENIED";
	assert(response.status === 403 && response.headers.get("content-type")?.includes("application/json"), failure);
	const text = await response.text();
	assert(Buffer.byteLength(text) <= 4096, failure);
	const receipt = JSON.parse(text);
	assert(receipt?.schemaVersion === 1 && receipt.code === "RUNTIME_GRANT_INVALID", failure);
	return createHash("sha256").update(JSON.stringify([response.status, text])).digest("hex");
}
