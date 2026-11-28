import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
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
