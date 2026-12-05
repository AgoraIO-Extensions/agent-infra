import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput, previewImagePullContext } from "./preview-render-values.ts";

const workerPolicy = [
	"namespace", "ingressClassName", "resourceProfileRef", "resources", "codexSessionExecutor", "workspaceSnapshotEgress",
	"storageSize", "storageClassName", "modelEgress", "dnsEgress", "allowedPodTopologyLabelValues",
];
const readLiveWorker = `const {workloadInput:w}=await import('file:///app/dist/configuration.mjs');
const result=Object.fromEntries(${JSON.stringify(workerPolicy)}.map(key=>[key,w.policy[key]]));
result.sessionRuntimePlacement=process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT===undefined?undefined:JSON.parse(process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT);
result.profiles=w.executionCapacityProfiles;
console.log(JSON.stringify(result));
process.exit(0);`;

export async function verifyPreviewWorkers(
	slot: PreviewInstallationSlot,
	release: Parameters<typeof previewImagePullContext>[1],
	namespaceUid: string,
	manifest: string,
	ingressClassName: string,
	kube: (args: string[]) => string,
) {
	const { namespace } = loadPreviewLane(slot);
	const { selected, sourceSha, reference, digests } = await previewImagePullContext(slot, release);
	const invalid = "PREVIEW_LIVE_WORKER_MISMATCH";
	const root = realpathSync(slot.laneRoot);
	const secrets = join(root, ".secrets", selected);
	const capacity = JSON.parse((await readPreviewInput(secrets, "config/worker/session-capacity.json")).toString("utf8"));
	const releaseConfig = "release-config/" + sourceSha;
	const config = existsSync(join(secrets, releaseConfig)) ? releaseConfig : "config";
	const profiles = JSON.parse((await readPreviewInput(secrets, config + "/worker/execution-capacity-profiles.json")).toString("utf8")).profiles;
	assert(capacity?.schemaVersion === 1 && Array.isArray(profiles), invalid);
	const { codexAcsPlacementV1, renderedCodexAcsPlacementV1 } = await import("./networkpolicy-enforcement.mjs");
	const checkUid = () => assert(kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]) === namespaceUid, invalid);
	checkUid();
	const compute = renderedCodexAcsPlacementV1(manifest, namespace);
	const policy = {
		...capacity,
		...(compute?.session === "acs" ? { sessionRuntimePlacement: { compute: "acs" as const, architecture: "amd64" as const } } : {}),
	};
	const expectedHash = workloadResourceConfigurationHashV1(policy);
	const expectedWorker = reference("platform-worker");
	const pods = JSON.parse(kube(["get", "pods", "-n", namespace, "-l",
		"app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-worker", "-o", "json"])).items
		.filter((pod: any) => !pod.metadata.deletionTimestamp && pod.status?.conditions?.some((condition: any) =>
			condition.type === "Ready" && condition.status === "True"));
	assert(pods.length > 0, invalid);
	for (const pod of pods) {
		const worker = pod.spec?.containers?.filter((container: any) => container.name === "platform-worker");
		assert(pod.metadata.namespace === namespace && worker?.length === 1 && worker[0].image === expectedWorker, invalid);
		assert(isDeepStrictEqual(codexAcsPlacementV1({ metadata: pod.metadata, spec: { template: { spec: pod.spec } } }, namespace), compute), invalid);
		const live = JSON.parse(kube(["exec", "-n", namespace, pod.metadata.name, "-c", "platform-worker",
			"--", "node", "--input-type=module", "-e", readLiveWorker]));
		assert(live.namespace === namespace && !!ingressClassName && live.ingressClassName === ingressClassName &&
			isDeepStrictEqual(live.sessionRuntimePlacement, policy.sessionRuntimePlacement) &&
			workerPolicy.filter(key => key !== "namespace" && key !== "ingressClassName")
				.every(key => isDeepStrictEqual(live[key], capacity[key])) &&
			workloadResourceConfigurationHashV1(live) === expectedHash &&
			isDeepStrictEqual(live.profiles, profiles), invalid);
	}
	for (const id of compute ? ["codex"] : ["codex", "claude", "opencode", "pi"]) {
		const imageDigest = digests.get("agent-runtime-" + id);
		assert(profiles.some((profile: any) => profile.imageDigest === imageDigest &&
			profile.resourceProfileRef === policy.resourceProfileRef && profile.resourceConfigurationHash === expectedHash), invalid);
	}
	checkUid();
	return { workerCount: pods.length, sourceSha };
}
