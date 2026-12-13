import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
	BrowserReleaseCandidateV1Schema,
	ClaudePaseoCandidateTargetV1Schema,
	claudePaseoScopeIdentityPayloadV1,
} from "@agent-infra/contracts/runtime";
import { parseWorkloadExecutionCapacityV1 } from "@agent-infra/platform-core";
import { z } from "zod";
import type { StandardTemplateModelBindingV1 } from "./projection.js";
import { parseAdoptedTemplateValidationV2 } from "./template-readiness.js";

const candidateBindingSchema = z.strictObject({
	schemaVersion: z.literal(1),
	target: ClaudePaseoCandidateTargetV1Schema,
	scope: BrowserReleaseCandidateV1Schema.omit({ claudePaseo: true }),
	imageRepository: z.string().regex(/^[a-z0-9.:-]+(?:\/[a-z0-9._-]+)+$/u),
	validation: z.unknown(),
	preflight: z.string().min(1).max(32_768),
	capacity: z.unknown(),
});

export type ClaudePaseoCandidateBindingV1 = ReturnType<
	typeof parseClaudePaseoCandidateBindingV1
>;

export function parseClaudePaseoCandidateBindingV1(
	value: unknown,
	now = Date.now(),
) {
	const binding = candidateBindingSchema.parse(value);
	const { scope, target } = binding;
	const context = {
		sourceCommit: scope.source,
		clusterUid: target.clusterUid,
		namespace: scope.namespace,
		namespaceUid: target.namespaceUid,
		installationId: target.installationId,
	};
	const record = parseAdoptedTemplateValidationV2(
		binding.validation,
		context,
		now,
	);
	const bytes = Buffer.from(binding.preflight, "base64");
	const preflight = JSON.parse(bytes.toString("utf8"));
	const candidate = record.candidate;
	const capacity = parseWorkloadExecutionCapacityV1(binding.capacity);
	if (
		scope.namespace !== "agent-infra-preview-" + target.slot ||
		!binding.imageRepository.endsWith(
			"/preview/" + target.slot + "/agent-runtime-claude",
		) ||
		new Set(scope.userIds).size !== scope.userIds.length ||
		record.adoption.adoptedAt >= scope.validUntil ||
		candidate.templateId !== target.templateId ||
		candidate.imageDigest !== target.imageDigest ||
		candidate.driver !== "claude" ||
		candidate.status !== "passed" ||
		candidate.evidenceKind !== "real-runtime-model" ||
		capacity.imageDigest !== target.imageDigest ||
		capacity.maximumConcurrentExecutions !== 1 ||
		bytes.toString("base64") !== binding.preflight ||
		createHash("sha256").update(bytes).digest("hex") !==
			record.adoption.provenance.preflightFileSha256 ||
		preflight.schemaVersion !== 3 ||
		preflight.templateId !== target.templateId ||
		preflight.transport !== target.transport ||
		preflight.transportEvidence !== "original-claude-driver-session" ||
		preflight.imageDigest !== target.imageDigest ||
		preflight.sourceCommit !== scope.source ||
		preflight.executionId !== candidate.executionId ||
		preflight.modelId !== candidate.modelId ||
		preflight.configurationRevision !== candidate.configurationRevision ||
		preflight.validatedAt !== candidate.validatedAt ||
		preflight.terminalStatus !== "completed" ||
		preflight.modelFactSource !== "protected-driver-journal" ||
		!Number.isSafeInteger(preflight.modelOperationCount) ||
		preflight.modelOperationCount < 1 ||
		!isDeepStrictEqual(preflight.validationTarget, context)
	)
		throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
	return { ...binding, capacity };
}

/** Read only the file supplied by the installed role configuration. */
export async function readClaudePaseoCandidateBindingV1(
	moduleUrl: string | URL,
) {
	let raw: string;
	try {
		raw = await readFile(
			new URL("claude-paseo-candidate-binding.json", moduleUrl),
			"utf8",
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseClaudePaseoCandidateBindingV1(JSON.parse(raw));
}

export function claudePaseoScopeIdentityV1({
	target,
	scope,
}: ClaudePaseoCandidateBindingV1) {
	return {
		sha256: createHash("sha256")
			.update(claudePaseoScopeIdentityPayloadV1(target, scope))
			.digest("hex"),
		validUntil: scope.validUntil,
	};
}

/** A named target must pass the current scope or be denied. Preserve the ordinary directory for other Agents. */
export function resolveClaudePaseoCandidateModelBindingV1(
	selection: ClaudePaseoCandidateBindingV1 | undefined,
	catalog: readonly StandardTemplateModelBindingV1[],
	request: {
		agentId: string;
		revision?: number;
		userId?: string;
		source?: { templateId: string; imageDigest: string };
	},
	now = Date.now(),
) {
	if (!selection || selection.target.agentId !== request.agentId)
		return undefined;
	const { scope, target } = selection;
	const rows = catalog.filter(
		(entry) =>
			entry.templateId === target.templateId &&
			entry.imageDigest === target.imageDigest,
	);
	const [base] = rows;
	if (
		scope.validUntil <= now ||
		(request.revision !== undefined &&
			request.revision !== target.configurationRevision) ||
		(request.userId !== undefined && !scope.userIds.includes(request.userId)) ||
		(request.source !== undefined &&
			(request.source.templateId !== target.templateId ||
				request.source.imageDigest !== target.imageDigest)) ||
		rows.length !== 1 ||
		!base ||
		base.transport !== undefined ||
		base.driver !== "claude" ||
		base.protocol !== "anthropic-messages-v1" ||
		(base.imageRepository !== undefined &&
			base.imageRepository !== selection.imageRepository)
	)
		throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
	return {
		...base,
		transport: target.transport,
		claudePaseoScope: claudePaseoScopeIdentityV1(selection),
	};
}
