import { createHash } from "node:crypto";
import { projectProductionMeasurement } from "../../deploy/ack/production-template-measurement.ts";

export const measurementAppSource = "a".repeat(40);

const target = {
	clusterUid: "batch-cluster",
	namespaceUid: "batch-namespace",
	installationId: "batch-installation",
};
const activeTemplates = ["claude", "codex", "opencode", "pi"];

export function measurementBatch(count, compute = "eci") {
	return Array.from({ length: count }, (_, index) => {
		const templateId = activeTemplates[index] ?? "codex";
		const imageDigest = createHash("sha256").update(templateId).digest("hex");
		// The compatibility batch adds an SDK-on-ACS session after four active
		// templates and 98 retained ECI capacity profiles.
		const sessionCompute = index === 102 ? "acs" : compute;
		const profile = index < 4 || index === 102 ? 0 : index - 3;
		const memory = `${1024 + profile * 16}Mi`;
		return projectProductionMeasurement(
			{
				templateId,
				sourceCommit: measurementAppSource,
				imageDigest: `sha256:${imageDigest}`,
				driver: templateId,
				protocol:
					templateId === "claude"
						? "anthropic-messages-v1"
						: "openai-responses-v1",
				transport: templateId === "codex" ? "paseo-sdk-pod" : "native",
				sessionRuntimePlacement: { compute: sessionCompute },
				configurationRevision: "batch-config",
				runtimeConfigVersion: "batch-runtime",
				modelId: "batch-model",
				modelOptionId: "batch:model",
				reasoningLevel: "high",
				approvedRelayOrigin: "https://relay.example.test",
			},
			target,
			{
				resourceProfileRef: profile === 0 ? "active" : `retained-${profile}`,
				resources: {
					requests: { cpu: "1", memory },
					limits: { cpu: "1", memory },
				},
				storageSize: "20Gi",
				storageClassName: "batch-class",
			},
			compute,
		);
	});
}
