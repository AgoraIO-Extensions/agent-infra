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

export const paseoReadOnlyConnectionActionEnv =
	"AGENT_INFRA_RUNTIME_PASEO_READ_ONLY_CONNECTION_ACTION";

/** Additional restriction attached to the protected deployment. Connection remains the grant authority. */
export const PaseoReadOnlyConnectionActionV1Schema = z.strictObject({
	schemaVersion: z.literal(1),
	serviceRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u),
	contract: z.strictObject({
		ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u),
		revision: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u),
	}),
	actionId: z
		.string()
		.max(128)
		.regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*@v[1-9][0-9]*$/u),
	effect: z.literal("READ"),
	executeToolSha256: sha256,
});

export type PaseoReadOnlyConnectionActionV1 = z.infer<
	typeof PaseoReadOnlyConnectionActionV1Schema
>;
