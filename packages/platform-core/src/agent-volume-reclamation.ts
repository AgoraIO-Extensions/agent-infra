import { isWorkspaceRetainedV1 } from "./session-workspace-reclamation.js";

export interface AgentVolumeReclamationTargetV1 {
	readonly agentId: string;
	readonly namespace: string;
	readonly name: string;
	readonly uid: string;
	readonly resourceVersion: string;
}

export interface StoppedAgentVolumeBindingV1 {
	readonly agentId: string;
	readonly name: string;
	readonly uid: string;
	readonly controllerUid: string;
	readonly workloadRevision: number;
	readonly fence: number;
}

type JournalStatus = "started" | "completed";

export interface LockedAgentVolumeReclamationV1 {
	readonly binding: StoppedAgentVolumeBindingV1 | null;
	readonly journal: JournalStatus | null;
	record(status: JournalStatus): Promise<void>;
}

export interface AgentVolumeReclamationStoreV1 {
	find(agentId: string): Promise<StoppedAgentVolumeBindingV1 | null>;
	inspect(
		target: AgentVolumeReclamationTargetV1,
	): Promise<JournalStatus | null>;
	locked<T>(
		target: AgentVolumeReclamationTargetV1,
		run: (state: LockedAgentVolumeReclamationV1) => Promise<T>,
	): Promise<T>;
}

export interface AgentVolumeReclamationKubernetesV1 {
	read(name: string): Promise<AgentVolumeReclamationTargetV1 | null>;
	unreferenced(binding: StoppedAgentVolumeBindingV1): Promise<boolean>;
	remove(target: AgentVolumeReclamationTargetV1): Promise<void>;
}

const idPattern = /^[a-zA-Z0-9_.:-]{1,128}$/u;

export function createAgentVolumeReclamationV1({
	policy,
	store,
	volumes,
}: {
	readonly policy: {
		readonly namespace: string;
		readonly retainedAgentIds: readonly string[];
	};
	readonly store: AgentVolumeReclamationStoreV1;
	readonly volumes: AgentVolumeReclamationKubernetesV1;
}) {
	if (
		!/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u.test(policy.namespace) ||
		!Array.isArray(policy.retainedAgentIds) ||
		!policy.retainedAgentIds.every(
			(id) => typeof id === "string" && idPattern.test(id),
		)
	)
		throw new Error("AGENT_VOLUME_POLICY_INVALID");
	const retained = (agentId: string) =>
		isWorkspaceRetainedV1(
			{
				...policy,
				minimumStoppedMs: 1,
				retainedSessionIds: [],
				retainedSandboxIds: [],
			},
			{ agentId, sandboxId: "", sessionId: "" },
		);
	function validate(target: AgentVolumeReclamationTargetV1) {
		if (
			Object.keys(target).length !== 5 ||
			target.namespace !== policy.namespace ||
			![target.agentId, target.uid, target.resourceVersion].every(
				(id) => typeof id === "string" && idPattern.test(id),
			) ||
			!/^agent-[a-f0-9]{32}-data$/u.test(target.name)
		)
			throw new Error("AGENT_VOLUME_TARGET_INVALID");
	}
	const sameIdentity = (
		left: AgentVolumeReclamationTargetV1,
		right: AgentVolumeReclamationTargetV1,
	) =>
		left.agentId === right.agentId &&
		left.namespace === right.namespace &&
		left.name === right.name &&
		left.uid === right.uid &&
		left.resourceVersion === right.resourceVersion;
	async function eligible(
		binding: StoppedAgentVolumeBindingV1 | null,
		target: AgentVolumeReclamationTargetV1,
	) {
		return (
			binding?.agentId === target.agentId &&
			binding.name === target.name &&
			binding.uid === target.uid &&
			!retained(target.agentId) &&
			(await volumes.unreferenced(binding))
		);
	}
	return {
		async dryRun(agentIds: unknown) {
			if (
				!Array.isArray(agentIds) ||
				!agentIds.length ||
				agentIds.length > 1000 ||
				!agentIds.every((id) => typeof id === "string" && idPattern.test(id))
			)
				throw new Error("AGENT_VOLUME_IDS_INVALID");
			const candidates: AgentVolumeReclamationTargetV1[] = [];
			for (const agentId of new Set<string>(agentIds)) {
				if (retained(agentId)) continue;
				const binding = await store.find(agentId);
				if (!binding) continue;
				const pvc = await volumes.read(binding.name);
				if (!pvc) continue;
				validate(pvc);
				if (await eligible(binding, pvc)) candidates.push(pvc);
			}
			return candidates;
		},
		async execute(target: AgentVolumeReclamationTargetV1) {
			validate(target);
			if (retained(target.agentId))
				throw new Error("AGENT_VOLUME_NOT_ELIGIBLE");
			const prepared = await store.locked(
				target,
				async ({ binding, journal, record }) => {
					const pvc = await volumes.read(target.name);
					if (pvc && !sameIdentity(pvc, target))
						throw new Error("AGENT_VOLUME_IDENTITY_CONFLICT");
					if (journal === "completed") {
						if (pvc) throw new Error("AGENT_VOLUME_IDENTITY_CONFLICT");
						return "completed";
					}
					if (journal === "started") {
						if (pvc) throw new Error("AGENT_VOLUME_DELETE_UNCONFIRMED");
						await record("completed");
						return "completed";
					}
					if (!pvc || !(await eligible(binding, target)))
						throw new Error("AGENT_VOLUME_NOT_ELIGIBLE");
					await record("started");
					return "prepared";
				},
			);
			if (prepared === "completed") return "completed" as const;
			return store.locked(target, async ({ binding, journal, record }) => {
				const pvc = await volumes.read(target.name);
				if (journal !== "started" || !pvc || !sameIdentity(pvc, target))
					throw new Error("AGENT_VOLUME_IDENTITY_CONFLICT");
				if (!(await eligible(binding, target)))
					throw new Error("AGENT_VOLUME_NOT_ELIGIBLE");
				await volumes.remove(target);
				if (await volumes.read(target.name))
					throw new Error("AGENT_VOLUME_DELETE_UNCONFIRMED");
				await record("completed");
				return "completed" as const;
			});
		},
		async inspect(target: AgentVolumeReclamationTargetV1) {
			validate(target);
			return {
				journal: await store.inspect(target),
				pvc: await volumes.read(target.name),
			};
		},
	};
}
