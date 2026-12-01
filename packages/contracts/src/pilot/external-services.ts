import { z } from "zod";

export const ExternalServiceId = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
export const ExternalServiceDiscoveryRequest = z.strictObject({
	id: ExternalServiceId,
});
export function externalServiceOrigin(input: string) {
	const url = new URL(input);
	if (
		url.protocol !== "https:" ||
		url.origin !== input.replace(/\/$/, "") ||
		!url.hostname.includes(".") ||
		url.hostname.startsWith("[") ||
		/^[.\d]+$/.test(url.hostname) ||
		url.hostname.endsWith(".localhost") ||
		url.hostname.endsWith(".")
	)
		throw Error("Invalid external service origin");
	return url.origin;
}
const revision = z.number().int().positive().max(2147483647);
export const ExternalServiceCandidate = z.strictObject({
	id: ExternalServiceId,
	modelEndpointId: z
		.string()
		.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
		.nullable(),
	expectedRevision: revision.or(z.literal(0)),
	url: z.string().url().max(2048),
	credential: z.string().regex(/^[\x21-\x7e]{16,8192}$/),
});
export const ExternalServiceCommand = z.strictObject({
	id: ExternalServiceId,
	revision,
	action: z.enum(["test", "enable", "disable", "discover"]),
});
export const ExternalServiceManifest = z.strictObject({
	schemaVersion: z.literal(1),
	instanceId: ExternalServiceId,
	capabilities: z
		.array(z.enum(["discovery", "execution", "model-authorization"]))
		.min(1)
		.max(3),
});
export const ExternalAuthorizations = z.strictObject({
	schemaVersion: z.literal(1),
	instanceId: ExternalServiceId,
	subjectId: z.string().min(1).max(256),
	items: z
		.array(
			z.strictObject({
				ref: z.string().min(1).max(256),
				displayName: z.string().min(1).max(128),
			}),
		)
		.max(256),
});
const resourceRef = z.string().min(1).max(256);
const resourceName = z.string().min(1).max(128);
const distinctRefs = (items: { ref: string }[]) =>
	new Set(items.map((item) => item.ref)).size === items.length;
// A V1 discovery reference alone cannot identify the immutable authorization used by a Task.
export const ExternalRelayAuthorizationsV2 = z.strictObject({
	schemaVersion: z.literal(2),
	instanceId: ExternalServiceId,
	subjectId: resourceRef,
	items: z
		.array(
			z.strictObject({
				ref: resourceRef,
				displayName: resourceName,
				version: resourceRef,
			}),
		)
		.max(256)
		.refine(distinctRefs),
});
export const ExternalRelayAuthorizationReceiptV2 = z.strictObject({
	revision,
	directory: ExternalRelayAuthorizationsV2,
});
export const ExternalAgentRelayAuthorizationsV3 =
	ExternalRelayAuthorizationsV2.extend({
		schemaVersion: z.literal(3),
		purpose: z.literal("agent-default"),
	});
export const ExternalAgentRelayAuthorizationReceiptV3 = z.strictObject({
	revision,
	directory: ExternalAgentRelayAuthorizationsV3,
});
export const PersonalRelayAuthorizationServices = z.strictObject({
	services: z.array(
		z.strictObject({ id: ExternalServiceId, modelEndpointId: resourceRef }),
	),
});
export const PersonalRelayAuthorizationUpdate = z.strictObject({
	expectedRevision: revision.or(z.literal(0)),
	ref: resourceRef.nullable(),
});
export const PersonalRelayAuthorizationSelection = z.strictObject({
	revision: revision.or(z.literal(0)),
	overrideRef: resourceRef.nullable(),
	items: z
		.array(z.strictObject({ ref: resourceRef, displayName: resourceName }))
		.max(256),
	selection: z.enum(["auto", "override", "manual", "unavailable"]),
	effectiveRef: resourceRef.nullable(),
});
const runtime = z.strictObject({
	ref: resourceRef,
	displayName: resourceName,
	status: z.enum(["available", "unavailable", "unknown"]),
	capabilities: z.array(z.enum(["execute", "resume", "cancel"])).max(3),
});
const device = z.strictObject({
	ref: resourceRef,
	displayName: resourceName,
	status: z.enum(["online", "offline", "unknown"]),
	runtimes: z.array(runtime).max(128).refine(distinctRefs),
});
export const ExternalRuntimeDirectory = z.strictObject({
	schemaVersion: z.literal(1),
	instanceId: ExternalServiceId,
	subjectId: z.string().min(1).max(256),
	devices: z.array(device).max(256).refine(distinctRefs),
});
export const ExternalRuntimeDirectoryReceipt = z.strictObject({
	revision,
	directory: ExternalRuntimeDirectory,
});
const selectedRuntime = z.strictObject({
	serviceId: ExternalServiceId,
	deviceRef: resourceRef,
	runtimeRef: resourceRef,
});
const externalExecution = z.strictObject({
	schemaVersion: z.literal(1),
	instanceId: ExternalServiceId,
	subjectId: resourceRef,
	deviceRef: resourceRef,
	runtimeRef: resourceRef,
	conversationId: resourceRef,
	executionId: resourceRef,
});
const workspace = z.discriminatedUnion("status", [
	z.strictObject({ status: z.literal("verified"), cwd: z.string().min(1) }),
	z.strictObject({ status: z.literal("unverified") }),
]);
export const ExternalRuntimeSubmit = externalExecution.extend({
	previousExecutionId: resourceRef.optional(),
	text: z.string().min(1),
});
export const ExternalRuntimeAccepted = externalExecution.extend({
	sessionRef: resourceRef,
	workspace,
});
export const ExternalRuntimeResultQuery = externalExecution.extend({
	sessionRef: resourceRef.optional(),
});
export const ExternalRuntimeResult = z.discriminatedUnion("status", [
	ExternalRuntimeAccepted.extend({ status: z.literal("running") }),
	ExternalRuntimeAccepted.extend({
		status: z.literal("completed"),
		text: z.string(),
	}),
	ExternalRuntimeAccepted.extend({ status: z.literal("failed") }),
]);
// Negotiated result representation: one scope/digest record, then ordered JSON string pages.
export const externalRuntimeResultStreamType =
	"application/vnd.agent-infra.runtime-result.v2+ndjson";
export const externalRuntimeResultPageUnits = 16_384;
export const externalRuntimeResultRecordBytes = 131_072;
export const ExternalRuntimePendingResultV2 = ExternalRuntimeAccepted.extend({
	schemaVersion: z.literal(2),
	status: z.literal("result_pending_unknown"),
});
// The Adapter still owns a pre-write continuation record. A repeat of the same
// payload competes for its one native-send reservation.
export const ExternalRuntimeUnsent = externalExecution.extend({
	status: z.literal("continuation_not_sent"),
	previousExecutionId: resourceRef,
});
export const ExternalRuntimeResultReceipt = z.union([
	ExternalRuntimeResult,
	ExternalRuntimePendingResultV2,
]);
export const ExternalRuntimeResultHeaderV2 = ExternalRuntimeAccepted.extend({
	schemaVersion: z.literal(2),
	status: z.literal("completed"),
	textBytes: z.number().int().nonnegative(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const PersonalRuntimeBindingUpdate = z.strictObject({
	expectedRevision: revision.or(z.literal(0)),
	target: selectedRuntime.nullable(),
});
export const PersonalRuntimeBindingView = z.strictObject({
	revision: revision.or(z.literal(0)),
	target: selectedRuntime
		.extend({ deviceName: resourceName, runtimeName: resourceName })
		.nullable(),
	services: z.array(ExternalServiceId),
});
export const ExternalServiceView = z.strictObject({
	services: z.array(
		z.strictObject({
			id: ExternalServiceId,
			revision,
			active: revision.nullable(),
			verified: revision.nullable(),
			url: z.string(),
			modelEndpointId: z.string().nullable(),
			activeUrl: z.string().nullable(),
		}),
	),
	history: z.array(
		z.strictObject({
			actor: z.string(),
			action: z.string(),
			id: z.string(),
			revision: z.number(),
			outcome: z.string(),
			time: z.string(),
		}),
	),
});
export const ExternalServiceReceipt = z.strictObject({
	revision,
	manifest: ExternalServiceManifest.optional(),
	discovery: ExternalAuthorizations.optional(),
});
