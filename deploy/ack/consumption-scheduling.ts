type Labels = Record<string, string>;

type Taint = { key: string; value?: string; effect: string };
type Toleration = { key?: string; value?: string; effect?: string; operator?: string };

export type SchedulingNode = {
	metadata: { name: string; uid?: string; labels?: Labels };
	spec?: { unschedulable?: boolean; taints?: readonly Taint[] };
};
export type SchedulingSpec = {
	nodeName?: string;
	nodeSelector?: Labels;
	tolerations?: readonly Toleration[];
	affinity?: unknown;
	runtimeClassName?: string;
};
export type Placement = "eci" | "ecs" | "unknown";

function nodePlacement(node?: SchedulingNode): Placement {
	const labels = node?.metadata.labels ?? {};
	const virtual = labels.type === "virtual-kubelet";
	const ecs = (labels["node.kubernetes.io/instance-type"] ?? labels["beta.kubernetes.io/instance-type"] ?? "").startsWith("ecs.");
	if (virtual === ecs) return "unknown";
	return virtual ? "eci" : "ecs";
}

function tolerates(taint: Taint, toleration: Toleration) {
	if (toleration.effect && toleration.effect !== taint.effect) return false;
	if (toleration.operator === "Exists") return !toleration.key || toleration.key === taint.key;
	return toleration.key === taint.key && toleration.value === taint.value;
}

export function classifyPlacement(spec: SchedulingSpec, metadata?: { labels?: Labels }, nodes?: readonly SchedulingNode[]): Placement {
	const explicitEci = metadata?.labels?.["alibabacloud.com/eci"] === "true" || spec.nodeSelector?.type === "virtual-kubelet";
	if (spec.runtimeClassName) return "unknown";
	if (spec.nodeName) {
		const placement = nodePlacement(nodes?.find(node => node.metadata.name === spec.nodeName));
		return explicitEci && placement !== "eci" ? "unknown" : placement;
	}
	if (explicitEci) return spec.nodeSelector?.type && spec.nodeSelector.type !== "virtual-kubelet" ? "unknown" : "eci";
	if (!nodes?.length || spec.affinity) return "unknown";
	const candidates = nodes.filter(node =>
		!node.spec?.unschedulable &&
		Object.entries(spec.nodeSelector ?? {}).every(([key, value]) => node.metadata.labels?.[key] === value) &&
		(node.spec?.taints ?? []).filter(taint => ["NoSchedule", "NoExecute"].includes(taint.effect))
			.every(taint => (spec.tolerations ?? []).some(toleration => tolerates(taint, toleration))),
	);
	const placements = candidates.map(nodePlacement);
	const [first] = placements;
	return first && placements.every(placement => placement === first) ? first : "unknown";
}
