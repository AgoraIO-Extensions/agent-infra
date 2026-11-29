import { readFile } from "node:fs/promises";
import {
	BrowserReleaseCandidateV1Schema,
	type WorkloadReadinessRequestV1,
} from "@agent-infra/contracts/runtime";
import { readPublishedBrowserDeclarationV1 } from "@agent-infra/image-registry/deployment";
import {
	type BrowserReleaseTemplateBindingV1,
	createDeploymentBrowserReader,
} from "@agent-infra/model-catalog";
import {
	type AgentConfigurationSourceV1,
	browserConformanceRelease,
} from "@agent-infra/platform-core";

type BrowserRelease = NonNullable<WorkloadReadinessRequestV1["browserRelease"]>;
export type ReadStandardBrowserRelease = (
	template: BrowserReleaseTemplateBindingV1,
	sessionUserId?: string,
) => Promise<Extract<BrowserRelease, { kind: "standard" }>>;

const denied = { kind: "standard", validUntil: 1 } as const;

export async function workloadBrowserRelease(
	read: ReadStandardBrowserRelease | undefined,
	source: AgentConfigurationSourceV1 | undefined,
	imageDigest: string,
	modelBinding: BrowserReleaseTemplateBindingV1["modelBinding"],
	browserDeclaration: BrowserReleaseTemplateBindingV1["browserDeclaration"],
	sessionUserId?: string,
): Promise<BrowserRelease | undefined> {
	if (!browserDeclaration || !source) return undefined;
	if (source.kind === "custom") return { kind: "custom" };
	if (!read || !modelBinding) return denied;
	return read(
		{
			templateId: source.templateId,
			imageDigest,
			modelBinding,
			browserDeclaration,
		},
		sessionUserId,
	);
}

/** The deployment owns the role files. The Session owner comes from the persisted Sandbox. */
export function createStandardBrowserReleaseAdmission(
	roleModuleUrl: string,
	namespace: string,
	now: () => number = Date.now,
): ReadStandardBrowserRelease {
	return async (template, sessionUserId) => {
		const reader = createDeploymentBrowserReader(
			roleModuleUrl,
			[template],
			readPublishedBrowserDeclarationV1,
			now,
		);
		const adopted = (await reader()).get(template.templateId);
		if (adopted?.status === "available")
			return { kind: "standard", validUntil: adopted.validUntil };

		// Only an explicitly scoped, separate test installation can collect its first receipt.
		if (
			!sessionUserId ||
			namespace === "agent-infra" ||
			!template.browserDeclaration
		)
			return denied;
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
				return denied;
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
				return denied;
			const templateName =
				binding.driver === "acp" ? "opencode" : binding.driver;
			if (
				(Object.hasOwn(release.imageDigests, template.templateId) &&
					templateName !== template.templateId) ||
				release.imageDigests[templateName] !== template.imageDigest
			)
				return denied;
			return {
				kind: "standard",
				validUntil: scope.validUntil,
				candidateUserId: sessionUserId,
			};
		} catch {
			return denied;
		}
	};
}
