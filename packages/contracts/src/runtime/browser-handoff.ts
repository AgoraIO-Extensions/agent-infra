import { z } from "zod";
import { OpaqueIdV1Schema, Rfc3339TimestampV1Schema } from "../index.ts";
import {
	RuntimeExecutionGrantV2Schema,
	RuntimeOperationBindingV2Schema,
	RuntimePrincipalV1Schema,
} from "./grant-v2.ts";

export const RuntimeBrowserHandoffReasonV1Schema = z.enum([
	"login",
	"mfa",
	"captcha",
	"human_judgment",
]);

export const RuntimeBrowserHandoffRuntimeSnapshotV1Schema = z.strictObject({
	browserAlive: z.boolean(),
	authorized: z.boolean(),
	subjectId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sessionGeneration: z.number().int().positive().safe(),
	resourceFence: z.number().int().positive().safe(),
	workloadRevision: z.number().int().positive().safe(),
	imageDigest: z.string().regex(/^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$/u),
	capabilityVersion: z.number().int().positive().safe(),
	pageRevision: z.number().int().positive().safe(),
});

/** Ephemeral owner-only viewport. No native page ID, URL, or control credentials. */
const frameId = z.string().uuid();
export const BrowserHandoffPageInputV1Schema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("view") }),
	z.strictObject({
		kind: z.literal("click"),
		frameId,
		x: z.number().int().nonnegative(),
		y: z.number().int().nonnegative(),
	}),
	z.strictObject({
		kind: z.literal("key"),
		frameId,
		key: z.enum([
			"Tab",
			"Shift+Tab",
			"Enter",
			"Backspace",
			"Escape",
			"ArrowDown",
			"ArrowUp",
			"PageUp",
			"PageDown",
			"Space",
		]),
	}),
	z.strictObject({
		kind: z.literal("input"),
		frameId,
		sealedText: z.string().regex(/^[A-Za-z0-9+/]{342}==$/u),
	}),
]);
export const BrowserHandoffPageViewV1Schema = z.strictObject({
	frameId,
	width: z.number().int().positive().max(4096),
	height: z.number().int().positive().max(4096),
	jpeg: z
		.string()
		.min(4)
		.max(2_000_000)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/u),
	/** DER-encoded SPKI, RSA-OAEP/SHA-256. The matching private key stays in this live Host. */
	inputKey: z
		.string()
		.min(128)
		.max(1024)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/u),
});
export type BrowserHandoffPageInputV1 = z.infer<
	typeof BrowserHandoffPageInputV1Schema
>;
export type BrowserHandoffPageViewV1 = z.infer<
	typeof BrowserHandoffPageViewV1Schema
>;

const context = {
	schemaVersion: z.literal(3),
	requestId: OpaqueIdV1Schema,
	traceId: OpaqueIdV1Schema,
	principal: RuntimePrincipalV1Schema,
	channelId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	turnId: OpaqueIdV1Schema,
	sessionGeneration: z.number().int().positive().safe(),
	hostSessionRef: OpaqueIdV1Schema,
	operation: RuntimeOperationBindingV2Schema,
	grant: RuntimeExecutionGrantV2Schema,
};

const runtime = RuntimeBrowserHandoffRuntimeSnapshotV1Schema;

export const RuntimeBrowserHandoffRequestV3Schema = z.strictObject({
	...context,
	handoff: z.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("request"),
			reason: RuntimeBrowserHandoffReasonV1Schema,
			runtime,
		}),
		z.strictObject({
			kind: z.literal("take-over"),
			handoffId: OpaqueIdV1Schema,
			operatorId: OpaqueIdV1Schema,
			subjectId: OpaqueIdV1Schema,
			runtime,
		}),
		z.strictObject({
			kind: z.literal("return-to-agent"),
			handoffId: OpaqueIdV1Schema,
			operatorId: OpaqueIdV1Schema,
			runtime,
		}),
		z.strictObject({
			kind: z.literal("revoke"),
			handoffId: OpaqueIdV1Schema.optional(),
			reason: z
				.enum([
					"BROWSER_HANDOFF_REVOKED",
					"BROWSER_HANDOFF_AUTHORIZATION_REVOKED",
					"BROWSER_HANDOFF_OPERATOR_CHANGED",
				])
				.optional(),
			runtime,
		}),
		z.strictObject({
			kind: z.literal("page"),
			handoffId: OpaqueIdV1Schema,
			operatorId: OpaqueIdV1Schema,
			runtime,
			command: BrowserHandoffPageInputV1Schema,
		}),
		z.strictObject({ kind: z.literal("browser-crashed"), runtime }),
	]),
});

export const RuntimeBrowserHandoffRecordV3Schema = z.strictObject({
	handoffId: OpaqueIdV1Schema,
	status: z.enum([
		"requested",
		"active",
		"returning",
		"completed",
		"revoked",
		"expired",
		"crashed",
		"unknown",
	]),
	reason: RuntimeBrowserHandoffReasonV1Schema,
	requestedAt: Rfc3339TimestampV1Schema,
	expiresAt: Rfc3339TimestampV1Schema,
	operatorId: OpaqueIdV1Schema.optional(),
	terminalReason: z.string().min(1).max(256).optional(),
});

export const RuntimeBrowserHandoffResponseV3Schema = z.strictObject({
	schemaVersion: z.literal(3),
	hostSessionRef: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	outcome: z.literal("accepted"),
	record: RuntimeBrowserHandoffRecordV3Schema.nullable(),
	view: BrowserHandoffPageViewV1Schema.optional(),
});

export const BrowserHandoffPageDispatchV1Schema = z.strictObject({
	actorId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	handoffId: OpaqueIdV1Schema,
	requestId: OpaqueIdV1Schema,
	traceId: OpaqueIdV1Schema,
	command: BrowserHandoffPageInputV1Schema,
});
export type BrowserHandoffPageDispatchV1 = z.infer<
	typeof BrowserHandoffPageDispatchV1Schema
>;

export const BrowserHandoffPageResponseV1Schema = z.strictObject({
	record: RuntimeBrowserHandoffRecordV3Schema,
	view: BrowserHandoffPageViewV1Schema.optional(),
});
export type BrowserHandoffPageResponseV1 = z.infer<
	typeof BrowserHandoffPageResponseV1Schema
>;
export type RuntimeBrowserHandoffReasonV1 = z.infer<
	typeof RuntimeBrowserHandoffReasonV1Schema
>;
export type RuntimeBrowserHandoffRuntimeSnapshotV1 = z.infer<
	typeof RuntimeBrowserHandoffRuntimeSnapshotV1Schema
>;
export type RuntimeBrowserHandoffRequestV3 = z.infer<
	typeof RuntimeBrowserHandoffRequestV3Schema
>;
export type RuntimeBrowserHandoffRecordV3 = z.infer<
	typeof RuntimeBrowserHandoffRecordV3Schema
>;
export type RuntimeBrowserHandoffResponseV3 = z.infer<
	typeof RuntimeBrowserHandoffResponseV3Schema
>;
