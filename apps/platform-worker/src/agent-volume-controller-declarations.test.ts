import { createAgentVolumeReclamationV1 } from "@agent-infra/platform-core";
import type {
	V1PersistentVolumeClaim,
	V1PodSpec,
	V1StatefulSet,
	V1Volume,
} from "@kubernetes/client-node";
import { expect, it, vi } from "vitest";
import { agentVolumeHasControllerDeclarationV1 } from "./agent-volume-controller-declarations.js";

const target = {
	agentId: "agent-a",
	namespace: "agent-infra",
	name: "agent-a51d7389ba2cb760d233154216317fce-data",
	uid: "claim-1",
	resourceVersion: "12",
};
const controllerUid = "stopped-controller-1";
const binding = { ...target, controllerUid, workloadRevision: 4, fence: 2 };
const ownVolume = {
	name: "workspace",
	persistentVolumeClaim: { claimName: target.name },
};
const pod = (...volumes: V1Volume[]): V1PodSpec => ({
	containers: [{ name: "fixture" }],
	volumes,
});
function stoppedAgent(
	spec: V1PodSpec = pod(ownVolume),
	templates?: V1PersistentVolumeClaim[],
): V1StatefulSet {
	return {
		metadata: { uid: controllerUid },
		spec: {
			replicas: 0,
			selector: {},
			template: { spec },
			volumeClaimTemplates: templates,
		},
	};
}

function reclaim(podSpecs: V1PodSpec[], ownController: V1StatefulSet) {
	const record = vi.fn(async () => {});
	const remove = vi.fn(async () => {});
	const command = createAgentVolumeReclamationV1({
		policy: { namespace: target.namespace, retainedAgentIds: [] },
		store: {
			find: async () => binding,
			inspect: async () => null,
			locked: async (_target, apply) =>
				apply({ binding, journal: null, record }),
		},
		volumes: {
			read: async () => target,
			unreferenced: async ({ name }) =>
				!agentVolumeHasControllerDeclarationV1(
					name,
					podSpecs,
					[ownController],
					(controller) => controller.metadata?.uid === controllerUid,
				),
			remove,
		},
	});
	return { command, record, remove };
}

const setupByLocation = {
	"Pod volume": (ephemeral: V1Volume, _spec: V1PersistentVolumeClaim["spec"]) =>
		reclaim([pod(ephemeral)], stoppedAgent()),
	"stopped Agent Pod template": (
		ephemeral: V1Volume,
		_spec: V1PersistentVolumeClaim["spec"],
	) => reclaim([], stoppedAgent(pod(ownVolume, ephemeral))),
	"stopped Agent claim template": (
		_ephemeral: V1Volume,
		spec: V1PersistentVolumeClaim["spec"],
	) =>
		reclaim(
			[],
			stoppedAgent(pod(ownVolume), [{ metadata: { name: "copy" }, spec }]),
		),
};
for (const [location, setup] of Object.entries(setupByLocation)) {
	it.each(["dataSource", "dataSourceRef"] as const)(
		`retains the claim when the ${location} declares it as %s`,
		async (field) => {
			const spec = {
				[field]: { kind: "PersistentVolumeClaim", name: target.name },
			};
			const { command, record, remove } = setup(
				{ name: "scratch", ephemeral: { volumeClaimTemplate: { spec } } },
				spec,
			);
			await expect(command.dryRun([target.agentId])).rejects.toThrow(
				"AGENT_VOLUME_CLAIM_TEMPLATE_SOURCE_UNKNOWN",
			);
			await expect(command.execute(target)).rejects.toThrow(
				"AGENT_VOLUME_CLAIM_TEMPLATE_SOURCE_UNKNOWN",
			);
			expect(record).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		},
	);
}

it("keeps a candidate with independent templates and the stopped Agent's own direct declaration", async () => {
	const spec = { accessModes: ["ReadWriteOnce"] };
	const { command, record, remove } = reclaim(
		[pod({ name: "scratch", ephemeral: { volumeClaimTemplate: { spec } } })],
		stoppedAgent(pod(ownVolume), [{ metadata: { name: "independent" }, spec }]),
	);
	await expect(command.dryRun([target.agentId])).resolves.toEqual([target]);
	expect(record).not.toHaveBeenCalled();
	expect(remove).not.toHaveBeenCalled();
});
