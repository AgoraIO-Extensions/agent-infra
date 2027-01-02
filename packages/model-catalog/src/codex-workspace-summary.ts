import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeSkillEvidenceEventV1 } from "@agent-infra/contracts/runtime";
import {
	type SessionSandboxBindingV1,
	sessionSandboxReserveDigestV1,
} from "@agent-infra/platform-core";
import { z } from "zod";
import type { StandardTemplateModelBindingV1 } from "./projection.js";
import {
	standardTemplateReadinessV1,
	type TemplateValidationContextV1,
	templateValidationContextV1Schema,
} from "./template-readiness.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const approval = z.strictObject({
	schemaVersion: z.literal(1),
	target: templateValidationContextV1Schema.extend({
		namespace: z.literal("agent-infra"),
	}),
	publication: z.strictObject({
		tag: z
			.string()
			.max(115)
			.regex(/^v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/u),
		run: z.number().int().positive().safe(),
		attempt: z.number().int().positive().safe(),
	}),
	binding: z.strictObject({
		driver: z.literal("codex"),
		imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
		imageRepository: z
			.string()
			.max(512)
			.regex(/^[a-z0-9][a-z0-9.:/_-]*\/agent-runtime-codex$/u),
		protocol: z.literal("openai-responses-v1"),
		templateId: z.literal("codex"),
		transport: z.literal("paseo-sdk-pod"),
	}),
	configurationRevision: z.string().min(1).max(128),
	validationSha256: digest,
	skill: z.strictObject({
		name: z.literal("workspace-summary"),
		purpose: z.literal("workspace.read_text_file"),
		version: z.literal("0.1.0-candidate.1"),
		packageDigest: digest,
		manifestDigest: digest,
	}),
});
export type CodexWorkspaceSummaryReleaseV1 = z.infer<typeof approval>;

export function matchesWorkspaceSummaryEvidenceV1(
	release: CodexWorkspaceSummaryReleaseV1,
	binding: Omit<RuntimeSkillEvidenceEventV1["payload"], "fact">,
) {
	const { skill } = release;
	return (
		binding.provider === "codex" &&
		binding.sourceCommit === release.target.sourceCommit &&
		binding.version === skill.version &&
		binding.packageDigest === skill.packageDigest &&
		binding.manifestDigest === skill.manifestDigest
	);
}

/** A content address, never authority on its own. Each consumer supplies its own mounted release. */
export function codexWorkspaceSummaryRefV1(
	release: CodexWorkspaceSummaryReleaseV1,
	sandbox: SessionSandboxBindingV1,
	authorizationRevision: string,
	configurationRevision: number,
	workloadRevision: number,
) {
	const checked = approval.safeParse(release);
	if (
		!checked.success ||
		sandbox.principal.kind !== "user" ||
		sandbox.channelId !== "web" ||
		!authorizationRevision ||
		!Number.isSafeInteger(configurationRevision) ||
		configurationRevision < 1 ||
		!Number.isSafeInteger(workloadRevision) ||
		workloadRevision < 1
	)
		return;
	return sessionSandboxReserveDigestV1([
		"codex-workspace-summary-allocation-v1",
		checked.data,
		sandbox.principal.kind,
		sandbox.principal.id,
		sandbox.agentId,
		sandbox.channelId,
		sandbox.sessionId,
		sandbox.sandboxId,
		sandbox.generation,
		authorizationRevision,
		configurationRevision,
		workloadRevision,
	]);
}

type Installation =
	| {
			role: "api";
			templates: readonly {
				templateId: string;
				imageDigest: string;
				configurationRevision?: string;
				modelBinding?: StandardTemplateModelBindingV1;
				validationContext?: TemplateValidationContextV1;
			}[];
	  }
	| {
			role: "worker";
			namespace: string;
			bindings: readonly StandardTemplateModelBindingV1[];
	  };

/** Only the publisher's existing read-only configuration mount supplies expected bytes. */
export async function readCodexWorkspaceSummaryReleaseV1(
	module: URL,
	installation: Installation,
): Promise<CodexWorkspaceSummaryReleaseV1 | undefined> {
	try {
		if (module.protocol !== "file:") return;
		const read = async (name: string) => readFile(new URL(name, module));
		const record = approval.parse(
			JSON.parse((await read("codex-workspace-summary.json")).toString("utf8")),
		);
		const { target, binding } = record;
		if (installation.role === "api") {
			const matches = installation.templates.filter(
				(item) => item.templateId === "codex",
			);
			const item = matches[0];
			if (
				matches.length !== 1 ||
				!item?.modelBinding ||
				item.imageDigest !== binding.imageDigest ||
				item.configurationRevision !== record.configurationRevision ||
				!isDeepStrictEqual(item.validationContext, target) ||
				!isDeepStrictEqual(
					{
						...item.modelBinding,
						imageRepository:
							item.modelBinding.imageRepository ?? binding.imageRepository,
					},
					binding,
				)
			)
				return;
			const bytes = await read("template-validation-codex.json");
			const validation = JSON.parse(bytes.toString("utf8"));
			if (
				createHash("sha256").update(bytes).digest("hex") !==
					record.validationSha256 ||
				validation?.schemaVersion !== 2 ||
				standardTemplateReadinessV1({
					templateId: "codex",
					imageDigest: item.imageDigest,
					binding: item.modelBinding,
					configurationRevision: item.configurationRevision,
					validationContext: item.validationContext,
					validation,
					now: Date.now(),
				}).state !== "ready"
			)
				return;
		} else {
			const rows = installation.bindings.filter(
				(item) =>
					item.templateId === "codex" &&
					item.imageDigest === binding.imageDigest,
			);
			if (
				installation.namespace !== target.namespace ||
				rows.length !== 1 ||
				!isDeepStrictEqual(rows[0], binding)
			)
				return;
			const capacity = JSON.parse(
				(await read("execution-capacity-profiles.json")).toString("utf8"),
			);
			if (
				capacity.sourceSha !== target.sourceCommit ||
				!Array.isArray(capacity.profiles) ||
				!capacity.profiles.length ||
				capacity.profiles.some(
					(profile: { imageDigest: string }) =>
						profile.imageDigest !== binding.imageDigest,
				)
			)
				return;
		}
		return record;
	} catch {
		// Old or incomplete installations retain their business path without private evidence.
		return;
	}
}
