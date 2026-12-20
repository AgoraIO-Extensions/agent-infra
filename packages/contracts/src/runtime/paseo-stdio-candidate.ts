import { z } from "zod";
import { ClaudePaseoCandidateTargetV1Schema } from "./browser-release-adoption.ts";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const PaseoStdioSourceCommitV1Schema = z
	.string()
	.regex(/^(?!0{40}$)[a-f0-9]{40}$/u);
const revision = z.number().int().positive().safe();

const provider = z.enum(["codex", "claude", "pi", "opencode"]);

export const PaseoStdioCandidateTargetV1Schema =
	ClaudePaseoCandidateTargetV1Schema.omit({
		templateId: true,
		browserDeclarationSha256: true,
	})
		.extend({
			templateId: provider,
			provider,
			paseoVersion: z.literal("0.17.4"),
			sessionLayout: z.literal("session-sandbox"),
			runtimeRevision: revision,
			installedRun: revision,
			installedAttempt: revision,
			browserScopeSha256: sha256.optional(),
		})
		.refine(
			(target) =>
				target.templateId === target.provider &&
				(target.templateId === "claude") ===
					(target.browserScopeSha256 !== undefined),
		);

/** Private identity carried by the frozen model configuration for one Session. */
export const PaseoStdioCandidateIdentityV1Schema = z.strictObject({
	sha256,
	validUntil: revision,
	provider,
	// Older allocations can be read for control and reconciliation.
	sourceCommit: PaseoStdioSourceCommitV1Schema.optional(),
});

export type PaseoStdioCandidateIdentityV1 = z.infer<
	typeof PaseoStdioCandidateIdentityV1Schema
>;
