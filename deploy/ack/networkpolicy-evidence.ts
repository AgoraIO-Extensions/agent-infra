import { networkEvidenceMaxAgeMsV1 } from "../../packages/platform-core/src/maintenance-network-evidence.ts";
import { splitNetworkPolicyVariantV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { matchesComputeLabelsV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";

export const uidPattern =
	/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const namePattern = /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/;

export class NetworkPolicyEnforcementError extends Error {
	readonly code: string;
	readonly facts?: object;
	constructor(code: string, facts?: object) {
		super(code);
		this.code = code;
		this.facts = facts;
	}
}
export const fail = (code: string): never => {
	throw new NetworkPolicyEnforcementError(code);
};
export const record = (value: unknown, keys: readonly string[], code: string): Record<string, any> => {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join(",") !== [...keys].sort().join(",")
	)
		fail(code);
	return value as Record<string, any>;
};
export const text = (value: unknown, pattern: RegExp, code: string): string => {
	if (typeof value !== "string" || !pattern.test(value)) return fail(code);
	return value;
};

function validateComputes(value: unknown) {
	const computes = record(value, ["agent", "session"], "EVIDENCE_INVALID");
	if (Object.values(computes).some((compute) => compute !== "eci" && compute !== "acs"))
		fail("EVIDENCE_INVALID");
	return value;
}

const hex64 = /^[a-f0-9]{64}$/;

// The reviewed linux/amd64 child and its config are different OCI objects
// (#6030, comment 8005495298). Neither digest comes from the probe operator.
export const p3ProbePath = "/ack-4438-receiver@sha256:149a5a3398faae28915644e6cda909b01b2f7e3dbd30f03b1fed1cfd6e162621";
export const p3ProbeConfig = "sha256:71e04869b201d10e41141e34aa58c258ab30c41b7ce2b8c4d981f471a9e7989a";

export function initialImageIdMatches(image: string, imageID: unknown) {
	// A repo digest must identify the child in the exact approved repository.
	// An unqualified runtime image ID can only identify its known config.
	return typeof imageID === "string" && image.endsWith(p3ProbePath) &&
		(imageID.replace(/^(?:docker-pullable|containerd):\/\//u, "") === image ||
			imageID.replace(/^(?:docker|containerd):\/\//u, "") === p3ProbeConfig);
}

function validateInitialRuntime(probe: Record<string, any>, evidence: Record<string, any>, seen: Set<string>) {
	const code = "EVIDENCE_INVALID";
	const runtime = record(probe.runtime, ["replicaSetUid", "target", "sourceWorker", "sourceOther"], code);
	const unique = (uid: unknown) => {
		const id = text(uid, uidPattern, code);
		if (seen.has(id)) fail(code);
		seen.add(id);
	};
	unique(probe.destination.controller.uid);
	unique(runtime.replicaSetUid);
	for (const role of ["target", "sourceWorker", "sourceOther"]) {
		const pod = record(runtime[role], ["uid", "nodeName", "imageID", "identitySha256"], code);
		unique(pod.uid);
		text(pod.identitySha256, hex64, code);
		if (!initialImageIdMatches(evidence.namespace.initialNetwork.probeImage, pod.imageID) ||
			!evidence.nodes.some((node: { name: string }) => node.name === pod.nodeName)) fail(code);
	}
	if (probe.destination.controller.kind !== "Deployment" || runtime.target.uid !== probe.destination.uid ||
		runtime.target.nodeName !== probe.destination.nodeName) fail(code);
}

const labelMap = (value: unknown, code: string) => {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length > 64 ||
		Object.values(value).some((label) => typeof label !== "string")
	)
		fail(code);
	return value;
};

const variantSubstitutionKeys = (variant: string) => {
	const { base } = splitNetworkPolicyVariantV1(variant);
	if (base === "multi-service-migration") return ["agentSelector"];
	if (base.startsWith("multi-service-")) return ["agentSelector", "service"];
	return ["agentSelector", "port", "workerSource"];
};

export function parseNetworkPolicyEvidence(value: unknown) {
	const evidence = record(
		value,
		[
			"schemaVersion",
			"kind",
			"cluster",
			"namespace",
			"enforcer",
			"placement",
			"nodes",
			"probes",
			"networkPolicy",
			"observedAt",
			"expiresAt",
		],
		"EVIDENCE_INVALID",
	);
	if (
		evidence.schemaVersion !== 1 ||
		evidence.kind !== "agent-infra-networkpolicy-enforcement-evidence"
	)
		fail("EVIDENCE_INVALID");
	record(
		evidence.cluster,
		["kubeSystemNamespaceUid", "clusterId"],
		"EVIDENCE_INVALID",
	);
	text(evidence.cluster.kubeSystemNamespaceUid, uidPattern, "EVIDENCE_INVALID");
	text(evidence.cluster.clusterId, /^[A-Za-z0-9-]{1,64}$/, "EVIDENCE_INVALID");
	const p3 = evidence.namespace?.name === "agent-infra-preview-p3";
	const initial = p3 && Object.hasOwn(evidence.namespace, "initialNetwork");
	record(evidence.namespace, ["name", "uid", ...(p3 ? ["platformAgentAdmissionSha256"] : []),
		...(initial ? ["initialNetwork"] : [])], "EVIDENCE_INVALID");
	if (initial) {
		const binding = record(evidence.namespace.initialNetwork,
			["applicationSha", "executorSha", "inputsSha256", "networkSha256", "probeImage", "probePullSecret", "probeConfigDigest"], "EVIDENCE_INVALID");
		for (const key of ["applicationSha", "executorSha"]) text(binding[key], /^[a-f0-9]{40}$/u, "EVIDENCE_INVALID");
		for (const key of ["inputsSha256", "networkSha256"]) text(binding[key], hex64, "EVIDENCE_INVALID");
		text(binding.probeImage, /^[a-z0-9][a-z0-9./_:-]*@sha256:(?!0{64}$)[a-f0-9]{64}$/u, "EVIDENCE_INVALID");
		text(binding.probePullSecret, namePattern, "EVIDENCE_INVALID");
		if (!binding.probeImage.endsWith(p3ProbePath) || binding.probeConfigDigest !== p3ProbeConfig)
			fail("EVIDENCE_INVALID");
	}
	if (p3) text(evidence.namespace.platformAgentAdmissionSha256, hex64, "EVIDENCE_INVALID");
	text(
		evidence.namespace.name,
		/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/,
		"EVIDENCE_INVALID",
	);
	text(evidence.namespace.uid, uidPattern, "EVIDENCE_INVALID");
	// The managed Poseidon configuration is unobservable; there is no readback to bind.
	record(
		evidence.enforcer,
		["runtime", "component", "version"],
		"EVIDENCE_INVALID",
	);
	if (evidence.enforcer.version !== "unobservable") fail("EVIDENCE_INVALID");
	record(
		evidence.placement,
		[
			"architecture",
			"legacyUnplaced",
			"selectorSha256",
			...(evidence.placement?.computes === undefined ? [] : ["computes"]),
		],
		"EVIDENCE_INVALID",
	);
	text(evidence.placement.selectorSha256, hex64, "EVIDENCE_INVALID");
	if (evidence.placement.computes !== undefined)
		validateComputes(evidence.placement.computes);
	if (
		!["amd64", "arm64"].includes(evidence.placement.architecture) ||
		!["retain-until-lifecycle", "reject"].includes(
			evidence.placement.legacyUnplaced,
		)
	)
		fail("EVIDENCE_INVALID");
	for (const list of [evidence.nodes, evidence.probes])
		if (!Array.isArray(list) || list.length > 512) fail("EVIDENCE_INVALID");
	for (const node of evidence.nodes) {
		record(node, ["name", "uid"], "EVIDENCE_INVALID");
		text(node.name, namePattern, "EVIDENCE_INVALID");
		text(node.uid, uidPattern, "EVIDENCE_INVALID");
	}
	record(evidence.networkPolicy, ["templateSha256"], "EVIDENCE_INVALID");
	labelMap(evidence.networkPolicy.templateSha256, "EVIDENCE_INVALID");
	for (const digest of Object.values(evidence.networkPolicy.templateSha256))
		text(digest, hex64, "EVIDENCE_INVALID");
	const initialUids = new Set<string>();
	for (const probe of evidence.probes) {
		record(
			probe,
			["destination", "policy", "allow", "deny", "recovery", "nonWorker", ...(initial ? ["runtime"] : [])],
			"EVIDENCE_INVALID",
		);
		record(
			probe.destination,
			[
				"pod",
				"uid",
				"nodeName",
				"port",
				"controller",
				...(evidence.placement.computes === undefined
					? []
					: ["compute", "instanceId"]),
			],
			"EVIDENCE_INVALID",
		);
		if (evidence.placement.computes !== undefined) {
			if (!["eci", "acs"].includes(probe.destination.compute))
				fail("EVIDENCE_INVALID");
			text(
				probe.destination.instanceId,
				new RegExp(`^${probe.destination.compute}-[a-z0-9]{1,64}$`),
				"EVIDENCE_INVALID",
			);
			if (
				!matchesComputeLabelsV1(
					probe.destination.compute,
					probe.policy?.podLabels?.target,
				)
			)
				fail("PROBE_COMPUTE_MISMATCH");
		}
		text(probe.destination.pod, namePattern, "EVIDENCE_INVALID");
		text(probe.destination.uid, uidPattern, "EVIDENCE_INVALID");
		text(probe.destination.nodeName, namePattern, "EVIDENCE_INVALID");
		if (
			!Number.isSafeInteger(probe.destination.port) ||
			probe.destination.port < 1 ||
			probe.destination.port > 65_535
		)
			fail("EVIDENCE_INVALID");
		record(
			probe.destination.controller,
			["kind", "name", "uid"],
			"EVIDENCE_INVALID",
		);
		if (
			!["StatefulSet", "Deployment", "Job"].includes(
				probe.destination.controller.kind,
			)
		)
			fail("EVIDENCE_INVALID");
		text(probe.destination.controller.name, namePattern, "EVIDENCE_INVALID");
		text(probe.destination.controller.uid, uidPattern, "EVIDENCE_INVALID");
		if (initial) validateInitialRuntime(probe, evidence, initialUids);
		record(
			probe.policy,
			[
				"name",
				"uid",
				"variant",
				"substitutions",
				"podLabels",
				"instantiatedSha256",
			],
			"EVIDENCE_INVALID",
		);
		text(probe.policy.name, namePattern, "EVIDENCE_INVALID");
		text(probe.policy.uid, uidPattern, "EVIDENCE_INVALID");
		text(probe.policy.instantiatedSha256, hex64, "EVIDENCE_INVALID");
		if (typeof probe.policy.variant !== "string") fail("EVIDENCE_INVALID");
		try {
			splitNetworkPolicyVariantV1(probe.policy.variant);
		} catch {
			fail("PROBE_POLICY_MISMATCH");
		}
		const substitutions = record(
			probe.policy.substitutions,
			variantSubstitutionKeys(probe.policy.variant),
			"PROBE_SUBSTITUTION_INVALID",
		);
		record(
			substitutions.agentSelector,
			["key", "value"],
			"PROBE_SUBSTITUTION_INVALID",
		);
		if (
			typeof substitutions.agentSelector.key !== "string" ||
			typeof substitutions.agentSelector.value !== "string" ||
			!substitutions.agentSelector.key ||
			!substitutions.agentSelector.value
		)
			fail("PROBE_SUBSTITUTION_INVALID");
		if ("workerSource" in substitutions) {
			labelMap(substitutions.workerSource, "PROBE_SUBSTITUTION_INVALID");
			if (Object.keys(substitutions.workerSource).length === 0)
				fail("PROBE_SUBSTITUTION_INVALID");
		}
		if (
			"port" in substitutions &&
			(!Number.isSafeInteger(substitutions.port) ||
				substitutions.port < 1 ||
				substitutions.port > 65_535)
		)
			fail("PROBE_SUBSTITUTION_INVALID");
		if (
			"service" in substitutions &&
			(typeof substitutions.service !== "string" || !substitutions.service)
		)
			fail("PROBE_SUBSTITUTION_INVALID");
		record(
			probe.policy.podLabels,
			["target", "workerSource", "nonWorkerSource"],
			"EVIDENCE_INVALID",
		);
		for (const labels of Object.values(probe.policy.podLabels))
			labelMap(labels, "EVIDENCE_INVALID");
		for (const step of ["allow", "recovery", "nonWorker"])
			if (probe[step] !== null)
				record(probe[step], ["at", "outcome"], "EVIDENCE_INVALID");
		if (probe.deny !== null)
			record(probe.deny, ["at", "outcome", "policyUid"], "EVIDENCE_INVALID");
	}
	return evidence;
}

export function instant(value: unknown, code: string): number {
	const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
	if (!Number.isFinite(time) || new Date(time).toISOString() !== value) fail(code);
	return time;
}

export function verifyNetworkPolicyEvidenceTime(evidence: Record<string, unknown>, now: number) {
	const observedAt = instant(evidence.observedAt, "EVIDENCE_INVALID");
	const expiresAt = instant(evidence.expiresAt, "EVIDENCE_INVALID");
	if (observedAt > now || expiresAt <= observedAt) fail("EVIDENCE_INVALID");
	if (now >= expiresAt || now - observedAt > networkEvidenceMaxAgeMsV1 || expiresAt - observedAt > networkEvidenceMaxAgeMsV1)
		fail("EVIDENCE_EXPIRED");
	return { observedAt, expiresAt };
}
