import { z } from "zod";
import {
	OpaqueCursorV1Schema,
	OpaqueIdV1Schema,
	Rfc3339TimestampV1Schema,
} from "../index.ts";

import { RuntimeEventSchema } from "./events-v2.ts";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** Private facts from the selected fixed-package Driver. The native identity stays in its journal. */
export const RuntimeSkillEvidenceBindingV1Schema = z.strictObject({
	provider: z.enum(["codex", "claude", "pi", "opencode"]),
	sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
	version: OpaqueIdV1Schema,
	packageDigest: sha256,
	manifestDigest: sha256,
	capabilityId: OpaqueIdV1Schema,
	directoryRevision: OpaqueIdV1Schema,
	parametersDigest: sha256,
	operationRef: OpaqueIdV1Schema,
	attemptRef: OpaqueIdV1Schema,
});

export const RuntimeSkillEvidenceEventV1Schema = z.strictObject({
	schemaVersion: z.literal(3),
	type: z.literal("skill.evidence"),
	adapterEventKey: OpaqueIdV1Schema,
	executionId: OpaqueIdV1Schema,
	cursor: OpaqueCursorV1Schema,
	occurredAt: Rfc3339TimestampV1Schema,
	payload: RuntimeSkillEvidenceBindingV1Schema.extend({
		fact: z.enum(["bytes_verified", "native_accepted"]),
	}),
});
export type RuntimeSkillEvidenceEventV1 = z.infer<
	typeof RuntimeSkillEvidenceEventV1Schema
>;

export const RuntimeJournalEventSchema = z.union([
	...RuntimeEventSchema.options,
	RuntimeSkillEvidenceEventV1Schema,
]);
export type RuntimeJournalEvent = z.infer<typeof RuntimeJournalEventSchema>;

export const RuntimeSkillEvidenceJournalV1Schema = z.strictObject({
	bytes: RuntimeSkillEvidenceEventV1Schema,
	native: RuntimeSkillEvidenceEventV1Schema.optional(),
});
export type RuntimeSkillEvidenceJournalV1 = z.infer<
	typeof RuntimeSkillEvidenceJournalV1Schema
>;

/** Explicit V4 replay and ACK opt-in, independent of submit and the public detail contract. */
export const runtimeSkillEvidenceVersion = 1;
export const runtimeSkillEvidenceNegotiationPath =
	"/internal/runtime/v4/events/skill-evidence";
export const RuntimeSkillEvidenceNegotiationV1Schema = z.strictObject({
	skillEvidenceVersion: z.literal(runtimeSkillEvidenceVersion),
});
