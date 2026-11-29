import { z } from "zod";
import { OpaqueIdV1Schema, Rfc3339TimestampV1Schema } from "./index.ts";

const BrowserHandoffBindingV2Schema = z.strictObject({
	subjectId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	conversationId: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	sessionGeneration: z.number().int().positive().safe(),
	resourceFence: z.number().int().positive().safe(),
	workloadRevision: z.number().int().positive().safe(),
	imageDigest: z.string().regex(/^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$/u),
	capabilityVersion: z.number().int().positive().safe(),
	capabilityRevision: z.number().int().positive().safe(),
	pageRevision: z.number().int().positive().safe(),
});

const BrowserSideEffectBindingV2Schema = BrowserHandoffBindingV2Schema.extend({
	actionId: OpaqueIdV1Schema,
	confirmationId: OpaqueIdV1Schema,
	operationRef: OpaqueIdV1Schema,
	attemptRef: OpaqueIdV1Schema,
});

export const BrowserHandoffPayloadV2Schema = z.strictObject({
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
	reason: z.enum(["login", "mfa", "captcha", "human_judgment"]),
	requestedAt: Rfc3339TimestampV1Schema,
	expiresAt: Rfc3339TimestampV1Schema,
	operatorId: OpaqueIdV1Schema.optional(),
	terminalReason: z.string().min(1).max(256).optional(),
	binding: BrowserHandoffBindingV2Schema,
});

export const BrowserSideEffectPayloadV2Schema = z.strictObject({
	confirmationId: OpaqueIdV1Schema,
	status: z.enum([
		"pending",
		"confirmed",
		"rejected",
		"cancelled",
		"expired",
		"unknown",
	]),
	requestedAt: Rfc3339TimestampV1Schema,
	expiresAt: Rfc3339TimestampV1Schema,
	operation: z.string().min(1).max(128),
	targetOrigin: z
		.string()
		.url()
		.max(2048)
		.refine((value) => {
			try {
				const url = new URL(value);
				return (
					(url.protocol === "http:" || url.protocol === "https:") &&
					url.username === "" &&
					url.password === "" &&
					url.pathname === "/" &&
					url.search === "" &&
					url.hash === ""
				);
			} catch {
				return false;
			}
		}, "targetOrigin must be an HTTP(S) origin"),
	redactedTargetSummary: z.string().min(1).max(1024),
	binding: BrowserSideEffectBindingV2Schema,
});
