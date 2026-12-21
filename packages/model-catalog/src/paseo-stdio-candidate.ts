import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
	BrowserReleaseCandidateV1Schema,
	PaseoStdioCandidateIdentityV1Schema,
	PaseoStdioCandidateTargetV1Schema,
	PaseoStdioSourceCommitV1Schema,
} from "@agent-infra/contracts/runtime";
import { parseWorkloadExecutionCapacityV1 } from "@agent-infra/platform-core";
import { z } from "zod";
import {
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
} from "./claude-paseo-candidate.js";
import { previewCandidateSha256 } from "./preview-candidate-adoption.js";
import type { StandardTemplateModelBindingV1 } from "./projection.js";
import { standardTemplateDefinitionsV1 } from "./standard-templates.js";
import {
	parseAdoptedTemplateValidationV2,
	templateValidationCandidateV1Schema,
	templateValidationContextV1Schema,
} from "./template-readiness.js";

export const paseoStdioCandidateBindingFile =
	"paseo-stdio-candidate-binding.json";

const targetSchema = PaseoStdioCandidateTargetV1Schema;
const scopeSchema = BrowserReleaseCandidateV1Schema.omit({
	claudePaseo: true,
}).extend({ source: PaseoStdioSourceCommitV1Schema });
const bindingSchema = z.strictObject({
	schemaVersion: z.literal(1),
	target: targetSchema,
	scope: scopeSchema,
	imageRepository: z.string().regex(/^[a-z0-9.:-]+(?:\/[a-z0-9._-]+)+$/u),
	validation: z.unknown(),
	preflight: z.string().min(1).max(32_768),
	capacity: z.unknown(),
});

const preflightSchema = templateValidationCandidateV1Schema
	.omit({
		status: true,
		evidenceKind: true,
		validUntil: true,
	})
	.extend({
		schemaVersion: z.literal(4),
		scope: z.literal("isolated-template-real-model"),
		transportEvidence: z.string().min(1),
		stdioRelaySha256: z.string().regex(/^[a-f0-9]{64}$/u),
		sourceCommit: PaseoStdioSourceCommitV1Schema,
		transport: targetSchema.shape.transport,
		provider: targetSchema.shape.provider,
		paseoVersion: targetSchema.shape.paseoVersion,
		sessionLayout: targetSchema.shape.sessionLayout,
		validationTarget: templateValidationContextV1Schema,
		terminalStatus: z.literal("completed"),
		modelFactSource: z.literal("protected-driver-journal"),
		modelOperationCount: z.number().int().positive().safe(),
	});

function invalid() {
	return new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
}

export type PaseoStdioCandidateBindingV1 = ReturnType<
	typeof parsePaseoStdioCandidateBindingV1
>;

export function parsePaseoStdioCandidateBindingV1(
	value: unknown,
	now = Date.now(),
) {
	const binding = bindingSchema.parse(value);
	const { target, scope } = binding;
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
	const driver = standardTemplateDefinitionsV1.find(
		(entry) => entry.templateId === target.templateId,
	)?.driver;
	const capacity = parseWorkloadExecutionCapacityV1(binding.capacity);
	const bytes = Buffer.from(binding.preflight, "base64");
	const preflight = preflightSchema.parse(JSON.parse(bytes.toString("utf8")));
	const { candidate } = record;
	if (
		scope.namespace !== `agent-infra-preview-${target.slot}` ||
		!binding.imageRepository.endsWith(
			`/preview/${target.slot}/agent-runtime-${target.templateId}`,
		) ||
		new Set(scope.userIds).size !== scope.userIds.length ||
		record.adoption.adoptedAt >= scope.validUntil ||
		candidate.status !== "passed" ||
		candidate.evidenceKind !== "real-runtime-model" ||
		candidate.templateId !== target.templateId ||
		candidate.imageDigest !== target.imageDigest ||
		candidate.driver !== driver ||
		capacity.imageDigest !== target.imageDigest ||
		capacity.maximumConcurrentExecutions !== 1 ||
		bytes.toString("base64") !== binding.preflight ||
		previewCandidateSha256(bytes) !==
			record.adoption.provenance.preflightFileSha256 ||
		preflight.templateId !== target.templateId ||
		preflight.imageDigest !== target.imageDigest ||
		preflight.driver !== driver ||
		preflight.sourceCommit !== scope.source ||
		preflight.provider !== target.provider ||
		preflight.transport !== target.transport ||
		preflight.paseoVersion !== target.paseoVersion ||
		preflight.sessionLayout !== target.sessionLayout ||
		preflight.configurationRevision !== candidate.configurationRevision ||
		preflight.executionId !== candidate.executionId ||
		preflight.modelId !== candidate.modelId ||
		preflight.validatedAt !== candidate.validatedAt ||
		!isDeepStrictEqual(preflight.validationTarget, context)
	)
		throw invalid();
	return { ...binding, capacity, driver: candidate.driver };
}

export function paseoStdioCandidateIdentityV1(
	binding: PaseoStdioCandidateBindingV1,
) {
	return PaseoStdioCandidateIdentityV1Schema.parse({
		provider: binding.target.provider,
		sha256: previewCandidateSha256(
			JSON.stringify({
				target: binding.target,
				scope: binding.scope,
				imageRepository: binding.imageRepository,
				capacity: binding.capacity,
				preflight: binding.preflight,
			}),
		),
		validUntil: binding.scope.validUntil,
		sourceCommit: binding.scope.source,
	});
}

export function assertPaseoStdioBrowserScopeV1(
	binding: PaseoStdioCandidateBindingV1,
	claude: ClaudePaseoCandidateBindingV1 | undefined,
) {
	const { target, scope } = binding;
	if (target.templateId !== "claude") {
		if (claude) throw invalid();
		return;
	}
	if (
		!claude ||
		target.browserScopeSha256 !== claudePaseoScopeIdentityV1(claude).sha256 ||
		!isDeepStrictEqual(scope, claude.scope) ||
		target.agentId !== claude.target.agentId ||
		target.configurationRevision !== claude.target.configurationRevision ||
		target.imageDigest !== claude.target.imageDigest ||
		target.clusterUid !== claude.target.clusterUid ||
		target.installationId !== claude.target.installationId ||
		target.namespaceUid !== claude.target.namespaceUid ||
		binding.imageRepository !== claude.imageRepository
	)
		throw invalid();
}

/** Compare the installed role's immutable inputs with its protected deployment declaration. */
export async function readInstalledPaseoStdioCandidateV1(
	directory: string | URL,
	claude: ClaudePaseoCandidateBindingV1 | undefined,
	declaredTarget?: unknown,
) {
	const bindingBytes = await readFile(
		new URL(paseoStdioCandidateBindingFile, directory),
	).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (declaredTarget === undefined && !bindingBytes) return undefined;
	if (!bindingBytes) throw invalid();
	const target = targetSchema.parse(declaredTarget);
	const binding = parsePaseoStdioCandidateBindingV1(
		JSON.parse(bindingBytes.toString("utf8")),
	);
	if (!isDeepStrictEqual(target, binding.target)) throw invalid();
	assertPaseoStdioBrowserScopeV1(binding, claude);
	return { binding, bindingSha256: previewCandidateSha256(bindingBytes) };
}

export function resolvePaseoStdioCandidateModelBindingV1(
	binding: PaseoStdioCandidateBindingV1 | undefined,
	catalog: readonly StandardTemplateModelBindingV1[],
	request: {
		agentId: string;
		revision: number;
		runtimeRevision: number;
		userId?: string;
		source?: { templateId: string; imageDigest: string };
	},
	now = Date.now(),
): StandardTemplateModelBindingV1 | undefined {
	if (!binding || binding.target.agentId !== request.agentId) return undefined;
	const { target, scope } = binding;
	if (
		scope.validUntil <= now ||
		request.revision !== target.configurationRevision ||
		request.runtimeRevision !== target.runtimeRevision ||
		(request.userId !== undefined && !scope.userIds.includes(request.userId)) ||
		(request.source !== undefined &&
			(request.source.templateId !== target.templateId ||
				request.source.imageDigest !== target.imageDigest))
	)
		throw invalid();
	return installedPaseoStdioModelBindingV1(binding, catalog);
}

/** Describe the binding embedded in an existing Workload. Admission checks the active Scope separately. */
export function installedPaseoStdioModelBindingV1(
	binding: PaseoStdioCandidateBindingV1,
	catalog: readonly StandardTemplateModelBindingV1[],
): StandardTemplateModelBindingV1 {
	const { target, scope } = binding;
	const entries = catalog.filter(
		(entry) =>
			entry.templateId === target.templateId &&
			entry.imageDigest === target.imageDigest,
	);
	const base = entries[0];
	if (
		entries.length !== 1 ||
		!base ||
		base.driver !== binding.driver ||
		base.paseoStdioCandidate ||
		(target.templateId === "claude" &&
			(base.transport !== undefined || base.claudePaseoScope)) ||
		(base.imageRepository !== undefined &&
			base.imageRepository !== binding.imageRepository)
	)
		throw invalid();
	return {
		...base,
		imageRepository: binding.imageRepository,
		transport: target.transport,
		paseoStdioCandidate: paseoStdioCandidateIdentityV1(binding),
		...(target.browserScopeSha256 && {
			claudePaseoScope: {
				sha256: target.browserScopeSha256,
				validUntil: scope.validUntil,
			},
		}),
	};
}
