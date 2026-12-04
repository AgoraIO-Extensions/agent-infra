import type { V1PodSpec, V1StatefulSet } from "@kubernetes/client-node";

const sourceUnknown = "AGENT_VOLUME_CLAIM_TEMPLATE_SOURCE_UNKNOWN";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Claim-template data sources may depend on an existing PVC. */
export function assertIndependentClaimTemplateV1(template: unknown) {
	if (
		!isRecord(template) ||
		!isRecord(template.spec) ||
		template.spec.dataSource !== undefined ||
		template.spec.dataSourceRef !== undefined
	)
		throw new Error(sourceUnknown);
}

export function assertIndependentEphemeralVolumeV1(ephemeral: unknown) {
	if (!isRecord(ephemeral)) throw new Error(sourceUnknown);
	assertIndependentClaimTemplateV1(ephemeral.volumeClaimTemplate);
}

export function agentVolumeHasControllerDeclarationV1(
	claimName: string,
	podSpecs: readonly (V1PodSpec | undefined)[],
	statefulSets: readonly V1StatefulSet[],
	isStoppedAgent: (controller: V1StatefulSet) => boolean,
) {
	const referencesClaim = (spec: V1PodSpec | undefined, ignoreDirect = false) =>
		spec?.volumes?.some((volume) => {
			if (volume.ephemeral !== undefined)
				assertIndependentEphemeralVolumeV1(volume.ephemeral);
			return (
				!ignoreDirect && volume.persistentVolumeClaim?.claimName === claimName
			);
		});
	return (
		podSpecs.some((spec) => referencesClaim(spec)) ||
		statefulSets.some((controller) => {
			for (const template of controller.spec?.volumeClaimTemplates ?? [])
				assertIndependentClaimTemplateV1(template);
			return referencesClaim(
				controller.spec?.template.spec,
				isStoppedAgent(controller),
			);
		})
	);
}
