import { z } from "zod";
import {
	OpaqueIdV1Schema,
	RequestIdV1Schema,
	TraceIdV1Schema,
} from "../index.ts";
import {
	BrowserCapabilityBindingV1Schema,
	BrowserCapabilityDeclarationV1Schema,
} from "./browser-capability.ts";
import { RuntimeCapabilitiesV1Schema } from "./events.ts";

/** A cold Chromium launch on a 500m Pi Session must fit the signed 30s grant. */
export const PI_BROWSER_SESSION_READINESS_TIMEOUT_MS = 25_000;

export const WorkloadReadinessBindingV1Schema = z.strictObject({
	workerId: OpaqueIdV1Schema,
	agentId: OpaqueIdV1Schema,
	workloadRevision: z.number().int().positive().safe(),
	fence: z.number().int().positive().safe(),
	imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
export const WorkloadReadinessGrantV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	format: z.literal("workload-readiness-jws"),
	token: z
		.string()
		.max(16384)
		.regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
});
export const WorkloadReadinessRequestBindingV1Schema =
	WorkloadReadinessBindingV1Schema.extend({
		schemaVersion: z.literal(1),
		requestId: RequestIdV1Schema,
		traceId: TraceIdV1Schema,
		browserDeclaration: BrowserCapabilityDeclarationV1Schema.optional(),
		browserBinding: BrowserCapabilityBindingV1Schema.optional(),
		browserRelease: z
			.discriminatedUnion("kind", [
				z.strictObject({
					kind: z.literal("standard"),
					validUntil: z.number().int().positive().safe(),
					candidateUserId: OpaqueIdV1Schema.optional(),
				}),
				z.strictObject({ kind: z.literal("custom") }),
			])
			.optional(),
	});
export const WorkloadReadinessGrantClaimsV1Schema =
	WorkloadReadinessRequestBindingV1Schema.extend({
		issuer: z.string().min(1).max(256),
		audience: z.literal("runtime_host_readiness"),
		purpose: z.literal("readiness.read"),
		grantId: OpaqueIdV1Schema,
		/** Unix epoch milliseconds; validity is checked by the signed-claim verifier. */
		issuedAt: z.number().int().positive().safe(),
		expiresAt: z.number().int().positive().safe(),
	});
export const WorkloadReadinessRequestV1Schema =
	WorkloadReadinessRequestBindingV1Schema.extend({
		grant: WorkloadReadinessGrantV1Schema,
	});
export const WorkloadReadinessResponseV1Schema =
	WorkloadReadinessRequestBindingV1Schema.extend({
		core: z.literal("passed"),
		capabilities: RuntimeCapabilitiesV1Schema,
	});
export type WorkloadReadinessBindingV1 = z.infer<
	typeof WorkloadReadinessBindingV1Schema
>;
export type WorkloadReadinessGrantV1 = z.infer<
	typeof WorkloadReadinessGrantV1Schema
>;
export type WorkloadReadinessGrantClaimsV1 = z.infer<
	typeof WorkloadReadinessGrantClaimsV1Schema
>;
export type WorkloadReadinessRequestV1 = z.infer<
	typeof WorkloadReadinessRequestV1Schema
>;
export type WorkloadReadinessResponseV1 = z.infer<
	typeof WorkloadReadinessResponseV1Schema
>;

export const WorkloadReadinessV1SchemaDefinitions = {
	WorkloadReadinessBindingV1: WorkloadReadinessBindingV1Schema,
	WorkloadReadinessGrantV1: WorkloadReadinessGrantV1Schema,
	WorkloadReadinessGrantClaimsV1: WorkloadReadinessGrantClaimsV1Schema,
	WorkloadReadinessRequestV1: WorkloadReadinessRequestV1Schema,
	WorkloadReadinessResponseV1: WorkloadReadinessResponseV1Schema,
};

export const workloadReadinessV2Path = "/internal/runtime/v2/readiness";
export const WorkloadReadinessRequestBindingV2Schema =
	WorkloadReadinessBindingV1Schema.extend({
		schemaVersion: z.literal(2),
		requestId: RequestIdV1Schema,
		traceId: TraceIdV1Schema,
	});
export const WorkloadReadinessGrantV2Schema =
	WorkloadReadinessGrantV1Schema.extend({ schemaVersion: z.literal(2) });
export const WorkloadReadinessGrantClaimsV2Schema =
	WorkloadReadinessRequestBindingV2Schema.extend({
		issuer: z.string().min(1).max(256),
		audience: z.literal("runtime_host_readiness_v2"),
		purpose: z.literal("readiness.read"),
		grantId: OpaqueIdV1Schema,
		issuedAt: z.number().int().positive().safe(),
		expiresAt: z.number().int().positive().safe(),
	});
export const WorkloadReadinessRequestV2Schema =
	WorkloadReadinessRequestBindingV2Schema.extend({
		grant: WorkloadReadinessGrantV2Schema,
	});
export const WorkloadReadinessResponseV2Schema =
	WorkloadReadinessRequestBindingV2Schema.extend({
		grantId: OpaqueIdV1Schema,
		core: z.literal("passed"),
	});
export type WorkloadReadinessGrantV2 = z.infer<
	typeof WorkloadReadinessGrantV2Schema
>;
export type WorkloadReadinessRequestV2 = z.infer<
	typeof WorkloadReadinessRequestV2Schema
>;
export type WorkloadReadinessResponseV2 = z.infer<
	typeof WorkloadReadinessResponseV2Schema
>;
export const WorkloadReadinessV2SchemaDefinitions = {
	WorkloadReadinessGrantV2: WorkloadReadinessGrantV2Schema,
	WorkloadReadinessGrantClaimsV2: WorkloadReadinessGrantClaimsV2Schema,
	WorkloadReadinessRequestV2: WorkloadReadinessRequestV2Schema,
	WorkloadReadinessResponseV2: WorkloadReadinessResponseV2Schema,
};
