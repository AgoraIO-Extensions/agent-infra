import {
	NativeCapabilityInvocationRequestV1Schema,
	NativeCapabilityInvocationRequestV2Schema,
	NativeCapabilityInvocationRequestV3Schema,
} from "@agent-infra/contracts/pilot";
import { recordHttpFailureContext } from "@agent-infra/observability/http";
import {
	ConversationExecutionError,
	type NativeCapabilityAdmissionDecisionV1,
	type NativeCapabilityAdmissionRequest,
	type NativeCapabilityAdmissionRequestV3,
	type NativeCapabilityAdmissionV6Decision,
} from "@agent-infra/platform-core";
import type { Hono } from "hono";
import type { z } from "zod";
import {
	createRuntimeNativeMetadataRequestContextV1,
	type RuntimeNativeMetadataRequestContextV1,
} from "../runtime-native-metadata-request-context.js";
import { HttpProtocolError, requestMetadata } from "./common.js";
import {
	type IdentityAdapter,
	type IdentityContext,
	resolveIdentity,
} from "./identity.js";

const path = "/api/v2/conversations/:conversationId/native-capability/invoke";
type V1HttpRequest = z.infer<typeof NativeCapabilityInvocationRequestV1Schema>;
type V2HttpRequest = z.infer<typeof NativeCapabilityInvocationRequestV2Schema>;
type V3HttpRequest = z.infer<typeof NativeCapabilityInvocationRequestV3Schema>;
type HttpRequest =
	| (V1HttpRequest & { readonly schemaVersion: 1 })
	| V2HttpRequest
	| V3HttpRequest;
type AdmissionRequest =
	| NativeCapabilityAdmissionRequest
	| NativeCapabilityAdmissionRequestV3;
type AdmissionDecision =
	| NativeCapabilityAdmissionDecisionV1
	| NativeCapabilityAdmissionV6Decision;

/**
 * The old V1 wire has no version field and stays exact, so a body is V2 only
 * when it explicitly carries `schemaVersion: 2`; V3 similarly requires 3.
 * Everything else is parsed by
 * the strict V1 schema, which rejects an added `schemaVersion` or
 * `attachments` field instead of silently accepting caller-selected files.
 */
function parseHttpRequest(value: unknown): HttpRequest {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		if ((value as Record<string, unknown>).schemaVersion === 2)
			return NativeCapabilityInvocationRequestV2Schema.parse(value);
		if ((value as Record<string, unknown>).schemaVersion === 3)
			return NativeCapabilityInvocationRequestV3Schema.parse(value);
	}
	// The legacy wire omits the version; normalize it for admission without
	// accepting a version or attachment field from the caller.
	return {
		...NativeCapabilityInvocationRequestV1Schema.parse(value),
		schemaVersion: 1,
	};
}

type AuthenticatedInvocation = {
	readonly identity: IdentityContext;
	readonly request: AdmissionRequest;
	readonly requestContext: RuntimeNativeMetadataRequestContextV1;
};
export interface NativeCapabilityInvocationRouteDependenciesV1 {
	readonly lookupWithIdentity?: (
		input: AuthenticatedInvocation,
	) => Promise<AdmissionDecision>;
	readonly identity: IdentityAdapter;
	buildRequest(input: {
		readonly identity: IdentityContext;
		readonly conversationId: string;
		readonly body: HttpRequest;
	}): Promise<AdmissionRequest>;
	readonly admit?: (request: AdmissionRequest) => Promise<AdmissionDecision>;
	readonly admitWithIdentity?: (
		input: AuthenticatedInvocation,
	) => Promise<AdmissionDecision>;
}

function outcomeStatus(outcome: AdmissionDecision["outcome"]) {
	if (outcome === "accepted" || outcome === "replayed") return 202;
	if (outcome === "denied" || outcome === "disabled") return 403;
	if (outcome === "busy" || outcome === "conflict" || outcome === "stale")
		return 409;
	if (outcome === "invalid_parameters") return 400;
	return 503;
}

function sanitizedDecision(decision: AdmissionDecision) {
	if (decision.outcome === "accepted" || decision.outcome === "replayed") {
		const result =
			"result" in decision
				? decision.result
				: "plan" in decision
					? {
							schemaVersion: 1 as const,
							status: "submitted" as const,
							conversationId: decision.plan.conversationId,
							executionId: decision.plan.executionId,
							capabilityId: decision.plan.capabilityId,
							capabilityKind: "command" as const,
							directoryRevision: decision.plan.directoryRevision,
						}
					: undefined;
		return {
			outcome: decision.outcome,
			...(result ? { result } : {}),
		};
	}
	return {
		outcome: decision.outcome,
		...("reason" in decision && decision.reason
			? { reason: decision.reason }
			: {}),
	};
}

export function registerNativeCapabilityInvocationRoutesV1(
	app: Hono,
	dependencies: NativeCapabilityInvocationRouteDependenciesV1,
) {
	if (
		typeof dependencies.admit !== "function" &&
		typeof dependencies.admitWithIdentity !== "function"
	)
		throw new TypeError("Native capability invocation admission is invalid");
	const lookupPath =
		"/api/v2/conversations/:conversationId/native-capability/lookup";
	app.on("POST", [path, lookupPath], async (context) => {
		const lookup = context.req.path.endsWith("/lookup");
		const metadata = requestMetadata(context.req.raw);
		const requestContext = createRuntimeNativeMetadataRequestContextV1({
			signal: context.req.raw.signal,
			traceId: metadata.traceId,
			admissionTelemetry: true,
			authenticate: () =>
				resolveIdentity(
					dependencies.identity,
					context.req.raw,
					metadata.traceId,
				),
		});
		try {
			const identity = await requestContext.authenticate();
			let body: HttpRequest;
			try {
				const parsed = await requestContext.run(async () => {
					try {
						return { valid: true as const, value: await context.req.json() };
					} catch {
						return { valid: false as const };
					}
				});
				if (!parsed.valid)
					return context.json({ outcome: "invalid_parameters" }, 400);
				body = parseHttpRequest(parsed.value);
				requestContext.setAdmissionProtocolVersion?.(body.schemaVersion);
			} catch {
				if (requestContext.signal.aborted)
					return context.json({ outcome: "unavailable" }, 503);
				return context.json({ outcome: "invalid_parameters" }, 400);
			}
			const request = await requestContext.run(() =>
				dependencies.buildRequest({
					identity,
					conversationId: context.req.param("conversationId"),
					body,
				}),
			);
			if (request.schemaVersion !== body.schemaVersion)
				throw new Error("Native capability invocation version changed");
			const decision = await requestContext.run(async () => {
				try {
					if (lookup) {
						if (!dependencies.lookupWithIdentity)
							return { outcome: "unknown" } as const;
						const receipt = await dependencies.lookupWithIdentity({
							identity,
							request,
							requestContext,
						});
						if (receipt.outcome === "accepted")
							throw new Error(
								"Native capability lookup returned a new acceptance",
							);
						return receipt;
					}
					return await (dependencies.admitWithIdentity
						? dependencies.admitWithIdentity({
								identity,
								request,
								requestContext,
							})
						: dependencies.admit?.(request));
				} catch (error) {
					if (
						error instanceof ConversationExecutionError &&
						error.code === "personal_relay_key_unavailable"
					)
						return { personalKeyUnavailable: true as const };
					throw error;
				}
			});
			if (!decision) throw new Error("Native capability admission unavailable");
			await requestContext.verifyDelivery(identity);
			if ("personalKeyUnavailable" in decision) {
				const failure = new HttpProtocolError(
					"PERSONAL_RELAY_KEY_UNAVAILABLE",
					metadata.traceId,
				);
				return context.json(failure.body, failure.status);
			}
			return context.json(
				sanitizedDecision(decision),
				lookup && decision.outcome === "replayed"
					? 200
					: outcomeStatus(decision.outcome),
			);
		} catch (error) {
			if (
				error instanceof ConversationExecutionError &&
				error.sqlState === "55P03"
			)
				recordHttpFailureContext({
					failureStep: "store.query",
					error,
					sqlState: error.sqlState,
				});
			return context.json({ outcome: "unavailable" }, 503);
		} finally {
			requestContext.close();
		}
	});
}
