import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type BrowserCapabilityBindingV1,
	BrowserReleaseCandidateV1Schema,
	type WorkloadReadinessRequestV1,
} from "@agent-infra/contracts/runtime";
import { readPublishedBrowserDeclarationV1 } from "@agent-infra/image-registry/deployment";
import {
	type BrowserReleaseTemplateBindingV1,
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
	createDeploymentBrowserReader,
} from "@agent-infra/model-catalog";
import { browserConformanceRelease } from "@agent-infra/platform-core";

type BrowserRelease = NonNullable<WorkloadReadinessRequestV1["browserRelease"]>;
export type ReadStandardBrowserRelease = (
	template: BrowserReleaseTemplateBindingV1,
	sessionUserId?: string,
	session?: BrowserCapabilityBindingV1 & {
		configurationRevision: number;
		currentConfigurationRevision?: number;
	},
) => Promise<Extract<BrowserRelease, { kind: "standard" }>>;

export const deniedStandardBrowserRelease = {
	kind: "standard",
	validUntil: 1,
} as const;

/** The deployment owns the role files. The Session owner comes from the persisted Sandbox. */
export function createStandardBrowserReleaseAdmission(
	roleModuleUrl: string,
	namespace: string,
	now: () => number = Date.now,
	claudePaseoCandidate?: ClaudePaseoCandidateBindingV1,
): ReadStandardBrowserRelease {
	return async (template, sessionUserId, session) => {
		const reader = createDeploymentBrowserReader(
			roleModuleUrl,
			[template],
			readPublishedBrowserDeclarationV1,
			now,
		);
		const adopted = (await reader()).get(template.templateId);
		const pinned = template.modelBinding?.claudePaseoScope;
		if (
			pinned &&
			(!claudePaseoCandidate ||
				!isDeepStrictEqual(
					pinned,
					claudePaseoScopeIdentityV1(claudePaseoCandidate),
				))
		)
			return deniedStandardBrowserRelease;
		const namedPaseo =
			pinned !== undefined ||
			(claudePaseoCandidate !== undefined &&
				session?.agentId === claudePaseoCandidate.target.agentId &&
				template.modelBinding?.driver === "claude" &&
				template.modelBinding.transport === "paseo-sdk-pod");
		if (adopted?.status === "available" && !namedPaseo)
			return { kind: "standard", validUntil: adopted.validUntil };

		// Only an explicitly scoped, separate test installation can collect its first receipt.
		if (
			!sessionUserId ||
			namespace === "agent-infra" ||
			!template.browserDeclaration
		)
			return deniedStandardBrowserRelease;
		try {
			const scope = BrowserReleaseCandidateV1Schema.parse(
				JSON.parse(
					await readFile(
						new URL("browser-conformance-candidate.json", roleModuleUrl),
						"utf8",
					),
				),
			);
			if (
				scope.namespace !== namespace ||
				scope.validUntil <= now() ||
				!scope.userIds.includes(sessionUserId)
			)
				return deniedStandardBrowserRelease;
			const target = scope.claudePaseo;
			if (namedPaseo && !target) return deniedStandardBrowserRelease;
			if (
				target &&
				(!claudePaseoCandidate ||
					!isDeepStrictEqual(scope, {
						...claudePaseoCandidate.scope,
						claudePaseo: claudePaseoCandidate.target,
					}) ||
					session?.agentId !== target.agentId ||
					session.currentConfigurationRevision !==
						target.configurationRevision ||
					session.imageDigest !== target.imageDigest ||
					template.templateId !== target.templateId ||
					template.modelBinding?.driver !== "claude" ||
					template.modelBinding.transport !== target.transport ||
					createHash("sha256")
						.update(JSON.stringify(template.browserDeclaration))
						.digest("hex") !== target.browserDeclarationSha256)
			)
				return deniedStandardBrowserRelease;
			const release = browserConformanceRelease(
				JSON.parse(
					await readFile(
						new URL("browser-deployment-release.json", roleModuleUrl),
						"utf8",
					),
				),
				scope.source,
			);
			const binding = template.modelBinding;
			if (
				!binding ||
				binding.templateId !== template.templateId ||
				binding.imageDigest !== template.imageDigest ||
				release.release.source.releaseRun !== scope.releaseRun ||
				release.release.source.attempt !== scope.attempt
			)
				return deniedStandardBrowserRelease;
			const templateName =
				binding.driver === "acp" ? "opencode" : binding.driver;
			if (
				(Object.hasOwn(release.imageDigests, template.templateId) &&
					templateName !== template.templateId) ||
				release.imageDigests[templateName] !== template.imageDigest
			)
				return deniedStandardBrowserRelease;
			return {
				kind: "standard",
				validUntil: scope.validUntil,
				candidateUserId: sessionUserId,
			};
		} catch {
			return deniedStandardBrowserRelease;
		}
	};
}
