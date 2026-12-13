import { z } from "zod";
import { OpaqueIdV1Schema } from "../index.ts";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const installationUid = z
	.string()
	.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
export const ClaudePaseoCandidateTargetV1Schema = z.strictObject({
	slot: z.enum(["p2", "p3", "p4", "p5"]),
	clusterUid: installationUid,
	namespaceUid: installationUid,
	installationId: installationUid,
	agentId: OpaqueIdV1Schema,
	configurationRevision: z.number().int().positive().safe(),
	templateId: z.literal("claude"),
	transport: z.literal("paseo-sdk-pod"),
	imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
	browserDeclarationSha256: sha256,
});

/** Scope of first or renewed conformance runs in a deployment-owned test installation. */
export const BrowserReleaseCandidateV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	namespace: z.string().min(1),
	source: z.string().regex(/^[0-9a-f]{40}$/u),
	releaseRun: z.number().int().positive().safe(),
	attempt: z.number().int().positive().safe(),
	validUntil: z.number().int().positive().safe(),
	userIds: z.array(OpaqueIdV1Schema).nonempty(),
	claudePaseo: ClaudePaseoCandidateTargetV1Schema.optional(),
});
/** Canonical payload for the identity of a parsed named preview scope. */
export function claudePaseoScopeIdentityPayloadV1(
	target: z.infer<typeof ClaudePaseoCandidateTargetV1Schema>,
	scope: Omit<z.infer<typeof BrowserReleaseCandidateV1Schema>, "claudePaseo">,
) {
	return JSON.stringify({ target, scope });
}

export const BrowserReleaseAdoptionV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	receiptSha256: sha256,
	templates: z.partialRecord(
		z.enum(["codex", "claude", "opencode", "pi"]),
		z.unknown(),
	),
});
export const BrowserTemplateAdoptionV1Schema = z.strictObject({
	driver: z.enum(["codex", "claude", "acp", "pi"]),
	transport: z.enum(["paseo-sdk", "paseo-sdk-pod"]).nullable(),
	declarationSha256: sha256,
	verifiedAt: z.number().int().nonnegative(),
	validUntil: z.number().int().positive(),
	ociManifest: z.string().min(1),
	ociConfig: z.string().min(1),
});

export type BrowserReleaseAdoptionV1 = z.infer<
	typeof BrowserReleaseAdoptionV1Schema
>;
