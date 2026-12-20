import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments, stringify } from "yaml";
import { placementSelectorSha256V1 } from "../../deploy/ack/networkpolicy-enforcement.mjs";
import {
	networkPolicyEvidenceSha256V1,
	networkPolicySpecV1,
	networkPolicyTemplateDigestsV1,
} from "../../packages/platform-core/src/workload-network-policy.ts";

// Synthetic, credential-free inputs that satisfy deploy/ack/networkpolicy-enforcement.mjs
// for script-level tests of ACK entries that now require current evidence (#4351).
const nodeUid = "44444444-4444-4444-8444-444444444444";
const nodeName = "virtual-kubelet-cn-hangzhou-i";
const podUid = "55555555-5555-4555-8555-555555555555";
const policyUid = "66666666-6666-4666-8666-666666666666";
const controllerUid = "88888888-8888-4888-8888-888888888888";

export const workerPodLabels = {
	"app.kubernetes.io/name": "agent-infra",
	"app.kubernetes.io/component": "platform-worker",
};
/** Synthetic Worker NetworkPolicy deployment configuration (no real destinations). */
export const networkPolicyDeploymentConfig = () => ({
	workerSelector: { ...workerPodLabels },
	routeNamespace: "ingress-nginx",
	routeSelector: { "app.kubernetes.io/name": "ingress-nginx" },
	platformApiSelector: { "app.kubernetes.io/component": "platform-api" },
	workspaceSnapshotProjection: false,
	egress: {
		modelEgress: [{ destination: { ip: "198.51.100.10" }, port: 443 }],
		dnsEgress: [
			{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
		],
	},
});
/** A Worker `configuration.mjs` whose `workloadInput` carries exactly this configuration. */
export function workerConfigurationSource(config) {
	const { workspaceSnapshotProjection, egress, ...selectors } = config;
	return `export const workloadInput = {
	policy: ${JSON.stringify({ ...selectors, ...egress })},
	${workspaceSnapshotProjection ? "workspaceSnapshotResolver: { project() { return {}; } }," : ""}
};
`;
}
export const probeAgentKey = "np-probe.agent-infra.agora.io/agent";

/** Probe-only substitution table and Pod labels for one variant (never production labels). */
export function probePolicyEvidence(
	config,
	variant = "self-managed",
	port = 3003,
) {
	const multi = variant.startsWith("multi-service-");
	const migration = variant.startsWith("multi-service-migration");
	const substitutions = {
		agentSelector: { key: probeAgentKey, value: "probe-a" },
		...(multi
			? variant.startsWith("multi-service-migration")
				? {}
				: { service: "probe-svc" }
			: { workerSource: { "np-probe/source": "worker" }, port }),
	};
	return {
		variant,
		substitutions,
		// Targets carry the full instantiated podSelector; an allowed multi-service
		// source is a sibling of the same probe Agent.
		podLabels: {
			target: {
				[probeAgentKey]: "probe-a",
				...(multi
					? {
							"agent-infra.agora.io/service": migration
								? "migration"
								: "probe-svc",
						}
					: {}),
			},
			workerSource: multi
				? { [probeAgentKey]: "probe-a", "np-probe/source": "worker" }
				: { "np-probe/source": "worker" },
			nonWorkerSource: { "np-probe/source": "other" },
		},
		instantiatedSha256: networkPolicyEvidenceSha256V1(
			networkPolicySpecV1({ variant, config, substitutions }),
			config,
		),
	};
}

export function platformSessionAdmission(namespace) {
	return platformAdmission(
		namespace,
		"sessionRuntimeScheduling.enabled=true",
		"session-eci-placement.yaml",
	);
}

export function previewPlatformAdmission(namespace) {
	return platformAdmission(
		namespace,
		"sessionRuntimeScheduling.enabled=true,agentWorkloadScheduling.enabled=true",
		"session-eci-placement.yaml",
		"agent-workload-eci.yaml",
	);
}

export function previewAdmissionResponses(slot, namespaceUid, installationId) {
	const namespace = "agent-infra-preview-" + slot;
	const responses = {};
	if (slot !== "p1")
		responses[`namespace/${namespace}`] = {
			kind: "Namespace",
			apiVersion: "v1",
			metadata: {
				name: namespace,
				uid: namespaceUid,
				labels: {
					"agent-infra.agora.io/environment": slot,
					"agent-infra.agora.io/preview-status": "ready",
					"agent-infra.agora.io/bootstrap-id": installationId,
				},
			},
		};
	for (const object of previewPlatformAdmission(namespace)) {
		if (slot !== "p1") {
			object.metadata.annotations = {
				[`agent-infra.agora.io/${slot}-platform`]: slot,
			};
			if (object.kind.startsWith("Validating"))
				Object.assign(object.metadata.annotations, {
					"agent-infra.agora.io/namespace-uid": namespaceUid,
					"agent-infra.agora.io/bootstrap-id": installationId,
					"agent-infra.agora.io/agent-eci-plan": "a".repeat(64),
				});
		}
		const resource =
			object.kind.toLowerCase().replace(/policy$/u, "policie") + "s";
		responses[`${resource}/${object.metadata.name}`] = object;
	}
	return responses;
}

/** Platform-owned p1 admission objects as read from the API server. */
function platformAdmission(namespace, placementValues, ...templates) {
	const rendered = execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			fileURLToPath(new URL("../../deploy/ack/chart", import.meta.url)),
			"--namespace",
			namespace,
			"--kube-version",
			"1.36.0",
			...templates.flatMap((template) => [
				"--show-only",
				`templates/${template}`,
			]),
			"--set",
			placementValues,
		],
		{ encoding: "utf8" },
	);
	return parseAllDocuments(rendered).map((doc) => {
		const item = doc.toJS();
		item.metadata.uid = policyUid;
		item.metadata.annotations = { "agent-infra.agora.io/p1-platform": "p1" };
		item.metadata.labels["app.kubernetes.io/managed-by"] =
			"agent-infra-preview-installer";
		const match = item.spec.matchConstraints ?? item.spec.matchResources;
		match.matchPolicy = "Equivalent";
		for (const rule of match.resourceRules ?? []) rule.scope = "*";
		return item;
	});
}

export function renderedEnforcementManifest(
	namespace,
	placement,
	sessionArchitecture = placement?.architecture ?? "amd64",
	workerEnvironment = [],
	sessionCompute = "eci",
	retainBothComputes = false,
) {
	const name = `${namespace}-session-eci`;
	const scope = {
		namespaceSelector: {
			matchLabels: { "kubernetes.io/metadata.name": namespace },
		},
		objectSelector: {
			matchLabels: { "agent-infra.agora.io/managed": "session-sandbox-v1" },
		},
	};
	const guardName = namespace + "-session-network-compute";
	const guardScope = {
		...scope,
		objectSelector: {
			matchExpressions: [
				{ key: "agent-infra.agora.io/sandbox-id", operator: "Exists" },
			],
		},
	};
	const allowed =
		retainBothComputes || (placement?.compute ?? "eci") !== sessionCompute
			? ["eci", "acs"]
			: [sessionCompute];
	return [
		{
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: { name: "agent-infra-worker" },
			spec: {
				selector: { matchLabels: { ...workerPodLabels } },
				template: {
					metadata: {
						labels: { ...workerPodLabels },
					},
					spec: {
						containers: [
							{
								name: "platform-worker",
								image: "registry.example.test/worker@sha256:" + "a".repeat(64),
								env: [
									...(placement
										? [
												{
													name: "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
													value: JSON.stringify(placement),
												},
											]
										: []),
									{
										name: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
										value: "file:///app/dist/deployment.mjs",
									},
									...workerEnvironment,
									...(sessionCompute === "acs"
										? [
												{
													name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
													value: JSON.stringify({
														architecture: "amd64",
														compute: "acs",
													}),
												},
											]
										: []),
								],
								volumeMounts: [
									{
										name: "configuration",
										mountPath: "/app/dist/configuration.mjs",
										subPath: "configuration.mjs",
										readOnly: true,
									},
								],
							},
						],
						volumes: [
							{
								name: "configuration",
								secret: { secretName: "np-gate-worker-config" },
							},
						],
					},
				},
			},
		},
		{
			apiVersion: "v1",
			kind: "Service",
			metadata: { name: "agent-infra-worker" },
			spec: { selector: { ...workerPodLabels } },
		},
		{
			apiVersion: "admissionregistration.k8s.io/v1",
			kind: "MutatingAdmissionPolicy",
			metadata: { name },
			spec: {
				failurePolicy: "Fail",
				matchConditions: [
					{
						name: "eci-session",
						expression:
							'!has(object.metadata.labels) || !("alibabacloud.com/acs" in object.metadata.labels) || object.metadata.labels["alibabacloud.com/acs"] != "true"',
					},
				],
				matchConstraints: scope,
				mutations: [
					{
						patchType: "JSONPatch",
						jsonPatch: {
							expression: `[JSONPatch{op:"add",path:"/spec/nodeSelector/type",value:"virtual-kubelet"},JSONPatch{op:"add",path:"/spec/nodeSelector/kubernetes.io~1arch",value:"${sessionArchitecture}"}] + [JSONPatch{op:"add",path:"/spec/tolerations",value:[{"key":"virtual-kubelet.io/provider","operator":"Equal","value":"alibabacloud","effect":"NoSchedule"}]}]`,
						},
					},
				],
			},
		},
		{
			apiVersion: "admissionregistration.k8s.io/v1",
			kind: "MutatingAdmissionPolicyBinding",
			metadata: { name },
			spec: { policyName: name, matchResources: scope },
		},
		{
			kind: "ValidatingAdmissionPolicy",
			metadata: { name: guardName },
			spec: {
				failurePolicy: "Fail",
				matchConstraints: {
					...guardScope,
					resourceRules: [
						{
							apiGroups: [""],
							apiVersions: ["v1"],
							operations: ["CREATE"],
							resources: ["pods"],
						},
					],
				},
				validations: [
					{
						expression:
							'(("alibabacloud.com/acs" in object.metadata.labels && object.metadata.labels["alibabacloud.com/acs"] == "true") ? "acs" : "eci") in ' +
							JSON.stringify(allowed),
					},
				],
			},
		},
		{
			kind: "ValidatingAdmissionPolicyBinding",
			metadata: { name: guardName },
			spec: {
				policyName: guardName,
				validationActions: ["Deny"],
				matchResources: guardScope,
			},
		},
	]
		.map((document) => stringify(document))
		.join("---\n");
}

/** Writes evidence/config files and returns the env plus read-only `kubectl get` answers. */
export async function writeNetworkPolicyEvidence(directory, options) {
	const { namespace, namespaceUid, kubeSystemNamespaceUid } = options;
	const placement = { architecture: "amd64", legacyUnplaced: "reject" };
	const minutesAgo = (minutes) =>
		new Date(Date.now() - minutes * 60_000).toISOString();
	const config = networkPolicyDeploymentConfig();
	const evidenceFile = join(directory, "networkpolicy-evidence.json");
	const configFile = join(directory, "configuration.mjs");
	await writeFile(configFile, workerConfigurationSource(config), {
		mode: 0o600,
	});
	const bootstrapFile = join(directory, "bootstrap-inputs.json");
	await writeFile(
		bootstrapFile,
		JSON.stringify({
			schemaVersion: 1,
			objects: [
				{
					kind: "Secret",
					name: "np-gate-worker-config",
					files: { "configuration.mjs": configFile },
				},
			],
		}),
		{ mode: 0o600 },
	);
	await writeFile(
		evidenceFile,
		JSON.stringify({
			schemaVersion: 1,
			kind: "agent-infra-networkpolicy-enforcement-evidence",
			cluster: { kubeSystemNamespaceUid, clusterId: "c0ffee0000" },
			namespace: { name: namespace, uid: namespaceUid },
			enforcer: {
				runtime: "eci",
				component: "poseidon",
				version: "unobservable",
			},
			placement: {
				...placement,
				selectorSha256: placementSelectorSha256V1(placement.architecture),
			},
			nodes: [{ name: nodeName, uid: nodeUid }],
			networkPolicy: { templateSha256: networkPolicyTemplateDigestsV1(config) },
			probes: [
				{
					destination: {
						pod: "probe-target-0",
						uid: podUid,
						nodeName,
						port: 3003,
						controller: {
							kind: "StatefulSet",
							name: "probe-target",
							uid: controllerUid,
						},
					},
					policy: {
						name: "probe-target",
						uid: policyUid,
						...probePolicyEvidence(config),
					},
					allow: { at: minutesAgo(10), outcome: "connected" },
					deny: {
						at: minutesAgo(9),
						outcome: "timeout",
						policyUid: "77777777-7777-4777-8777-777777777777",
					},
					recovery: { at: minutesAgo(8), outcome: "connected" },
					nonWorker: { at: minutesAgo(7), outcome: "refused" },
				},
			],
			observedAt: minutesAgo(5),
			expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
		}),
		{ mode: 0o600 },
	);
	return {
		env: {
			ACK_NETWORKPOLICY_EVIDENCE_FILE: evidenceFile,
			ACK_BOOTSTRAP_INPUTS_FILE: bootstrapFile,
		},
		configFile,
		responses: {
			// The mounted Worker configuration Secret that dependency readback also checks.
			"Secret/np-gate-worker-config": {
				kind: "Secret",
				metadata: { name: "np-gate-worker-config", namespace },
				data: { "configuration.mjs": "" },
			},
			[`namespace/${namespace}`]: {
				metadata: { name: namespace, uid: namespaceUid },
			},
			"namespace/kube-system": {
				metadata: { name: "kube-system", uid: kubeSystemNamespaceUid },
			},
			"pods,deployments,replicasets/-l": { items: [] },
			"pods,statefulsets/-l": { items: [] },
			"nodes/-o": {
				items: [
					{
						metadata: {
							name: nodeName,
							uid: nodeUid,
							labels: {
								type: "virtual-kubelet",
								"kubernetes.io/arch": "amd64",
							},
						},
						spec: {
							taints: [
								{
									key: "virtual-kubelet.io/provider",
									value: "alibabacloud",
									effect: "NoSchedule",
								},
							],
						},
					},
				],
			},
			"statefulsets,deployments,jobs/-l": { items: [] },
		},
		rendered: renderedEnforcementManifest(namespace, placement),
	};
}

/** A bootstrap input file plus rendered chart mounting `source` as the Worker configuration.mjs. */
export async function workerConfigurationInputs(
	directory,
	source,
	options = {},
) {
	const configFile = join(directory, "configuration.mjs");
	await writeFile(configFile, source, { mode: 0o600 });
	const bootstrapInputsFile = join(directory, "bootstrap-inputs.json");
	await writeFile(
		bootstrapInputsFile,
		JSON.stringify({
			schemaVersion: 1,
			objects: [
				{
					kind: "Secret",
					name: "np-gate-worker-config",
					files: { "configuration.mjs": configFile },
				},
			],
		}),
		{ mode: 0o600 },
	);
	return {
		bootstrapInputsFile,
		renderedManifest: renderedEnforcementManifest(
			options.namespace ?? "agent-infra",
			{ architecture: "amd64", legacyUnplaced: "reject" },
			"amd64",
			options.workerEnvironment ?? [],
		),
	};
}
