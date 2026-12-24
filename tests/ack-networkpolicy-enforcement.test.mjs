import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	copyFile,
	cp,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parse, parseAllDocuments, stringify } from "yaml";
import { requiredInputs } from "../deploy/ack/bootstrap-inputs.ts";
import {
	acsRolloutBackends,
	assertCodexTrialNetworkConfiguration,
	assertSessionEciAdmissionRenderedV1,
	atomicRolloutPeerV1,
	collectNetworkPolicyObservedV1,
	deriveNetworkPolicyDeploymentConfigV1,
	eciPlacementFieldsV1,
	labelsSatisfySelectorV1,
	maxEvidenceAgeMs,
	placementSelectorSha256V1,
	renderedWorkloadPlacementV1,
	validateNetworkPolicyEnforcementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	loadRun,
	probeLabelKeysV1,
	recordProbeStepV1,
} from "../deploy/ack/networkpolicy-probe.mjs";
import { runtimeOAuthConfigurationFingerprintV1 } from "../packages/contracts/src/runtime/oauth-installation-node.ts";
import {
	networkPolicyEvidenceSha256V1,
	networkPolicySpecV1,
	networkPolicyTemplateDigestsV1,
} from "../packages/platform-core/src/workload-network-policy.ts";
import { acsPodMetadataV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";
import { productionChartValues } from "./fixtures/ack-chart-values.ts";
import { renderAckChart } from "./support/ack-chart.ts";
import {
	networkPolicyDeploymentConfig,
	previewPlatformAdmission,
	probeAgentKey,
	probePolicyEvidence,
	renderedEnforcementManifest,
	workerConfigurationInputs,
	workerConfigurationSource,
	workerPodLabels,
	writeNetworkPolicyEvidence,
} from "./support/networkpolicy-evidence.mjs";
import { cluster } from "./support/networkpolicy-probe-cluster.mjs";

// #4351 / #4383: every incomplete or mismatched input fails closed.
const now = Date.parse("2026-11-21T18:00:00.000Z");
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const uid = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const placement = eciPlacementFieldsV1("amd64");
const providerTaint = {
	key: "virtual-kubelet.io/provider",
	value: "alibabacloud",
	effect: "NoSchedule",
};
const virtualNode = (zone, n) => ({
	metadata: {
		name: `virtual-kubelet-cn-hangzhou-${zone}`,
		uid: uid(n),
		labels: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
	},
	spec: { taints: [providerTaint] },
});
const ecsNode = {
	metadata: {
		name: "cn-hangzhou.10.0.0.12",
		uid: uid(90),
		labels: { "kubernetes.io/arch": "amd64" },
	},
	spec: {},
};
const record = "agent-infra.agora.io/agent-workload-placement";
const controller = (kind, name, n, spec, extra = {}) => ({
	kind,
	metadata: {
		name,
		uid: uid(n),
		labels: { "agent-infra.agora.io/agent": name },
		// The Worker records the placement it injected on each controller.
		...(spec === placement ? { annotations: { [record]: "amd64" } } : {}),
	},
	spec: {
		replicas: 1,
		template: { spec: { containers: [{ name: "agent" }], ...spec } },
	},
	...extra,
});
const render = (
	placementValue = { architecture: "amd64", legacyUnplaced: "reject" },
) => renderedEnforcementManifest("agent-infra", placementValue);

test("protected source inventory proves all current Worker mounts without invoking kubectl exec", () => {
	const namespace = "agent-infra";
	const rendered = renderedWorkloadPlacementV1(
		renderedEnforcementManifest(namespace, {
			architecture: "amd64",
			legacyUnplaced: "reject",
			compute: "acs",
		}),
		namespace,
	);
	rendered.worker.spec.template.spec.containers[0].env.push({
		name: "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION",
		value: "125",
	});
	const controller = (kind, name, id) => ({
		kind,
		name,
		uid: uid(id),
		controller: true,
	});
	const metadata = (name, id, ownerReferences) => ({
		namespace,
		name,
		uid: uid(id),
		ownerReferences,
	});
	const deployment = {
		...rendered.worker,
		metadata: metadata("agent-infra-worker", 21),
	};
	const replica = {
		kind: "ReplicaSet",
		metadata: metadata("worker-rs", 22, [
			controller("Deployment", "agent-infra-worker", 21),
		]),
		spec: deployment.spec,
	};
	const worker = (number) => ({
		kind: "Pod",
		metadata: {
			...metadata("worker-" + number, number, [
				controller("ReplicaSet", "worker-rs", 22),
			]),
			creationTimestamp: at(0),
		},
		spec: replica.spec.template.spec,
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "platform-worker",
					imageID: replica.spec.template.spec.containers[0].image,
					containerID: "containerd://" + String(number).padStart(64, "0"),
					restartCount: 0,
					state: { running: { startedAt: at(0) } },
				},
			],
		},
	});
	const pods = [worker(23), worker(24)];
	const content = "synthetic-config-sentinel";
	const secret = {
		metadata: {
			...metadata("np-gate-worker-config", 25),
			creationTimestamp: at(1),
			resourceVersion: "1",
		},
		immutable: true,
		data: { "configuration.mjs": Buffer.from(content).toString("base64") },
	};
	const calls = [];
	const kube = ([verb, resource, name]) => {
		calls.push(verb);
		assert.equal(verb, "get");
		if (resource === "namespace")
			return JSON.stringify({ metadata: { name, uid: uid(100) } });
		if (resource.startsWith("validatingadmissionpolic")) return "";
		if (resource === "secret") return JSON.stringify(secret);
		return JSON.stringify({
			items:
				resource === "pods,deployments,replicasets"
					? [deployment, replica, ...pods]
					: [],
		});
	};
	const collect = () =>
		collectNetworkPolicyObservedV1(
			namespace,
			kube,
			rendered,
			true,
			undefined,
			true,
		);
	const observations = collect().mountFacts;
	assert.deepEqual(
		observations.map(({ uid }) => uid),
		[uid(23), uid(24)],
	);
	assert.deepEqual(observations[0].files, {
		"configuration.mjs": createHash("sha256").update(content).digest("hex"),
	});
	assert(!JSON.stringify(observations).includes(content));
	pods[1].metadata.ownerReferences[0].uid = uid(999);
	assert.throws(collect, { code: "ACS_WORKER_MOUNT_UNPROVEN" });
	assert(!calls.includes("exec"));
});

/** Recompute everything the evidence producer derives from the deployment configuration. */
function resign(f) {
	f.evidence.networkPolicy.templateSha256 = networkPolicyTemplateDigestsV1(
		f.deploymentConfig,
	);
	for (const probe of f.evidence.probes)
		probe.policy.instantiatedSha256 = networkPolicyEvidenceSha256V1(
			networkPolicySpecV1({
				variant: probe.policy.variant,
				config: f.deploymentConfig,
				substitutions: probe.policy.substitutions,
			}),
			f.deploymentConfig,
		);
}

function fixture() {
	const deploymentConfig = networkPolicyDeploymentConfig();
	const probe = {
		destination: {
			pod: "agent-p-0",
			uid: uid(40),
			nodeName: "virtual-kubelet-cn-hangzhou-i",
			port: 3003,
			controller: { kind: "StatefulSet", name: "agent-p", uid: uid(10) },
		},
		policy: {
			name: "agent-p",
			uid: uid(50),
			...probePolicyEvidence(deploymentConfig, "self-managed", 3003),
		},
		allow: { at: at(25), outcome: "connected" },
		deny: { at: at(24), outcome: "timeout", policyUid: uid(51) },
		recovery: { at: at(23), outcome: "connected" },
		nonWorker: { at: at(22), outcome: "timeout" },
	};
	const controllers = [
		controller("StatefulSet", "agent-p", 10, placement),
		controller("Deployment", "agent-m-api", 11, placement),
		controller("Deployment", "agent-m-web", 12, placement),
		controller("Job", "agent-m-migration-a", 13, placement, {
			status: { succeeded: 1 },
		}),
		controller("StatefulSet", "agent-p2", 14, placement),
	];
	return {
		deploymentConfig,
		evidence: {
			schemaVersion: 1,
			kind: "agent-infra-networkpolicy-enforcement-evidence",
			cluster: { kubeSystemNamespaceUid: uid(1), clusterId: "c0ffee0000" },
			namespace: { name: "agent-infra", uid: uid(2) },
			enforcer: {
				runtime: "eci",
				component: "poseidon",
				version: "unobservable",
			},
			placement: {
				architecture: "amd64",
				legacyUnplaced: "reject",
				selectorSha256: placementSelectorSha256V1("amd64"),
			},
			nodes: [
				{ name: "virtual-kubelet-cn-hangzhou-i", uid: uid(20) },
				{ name: "virtual-kubelet-cn-hangzhou-j", uid: uid(21) },
			],
			networkPolicy: {
				templateSha256: networkPolicyTemplateDigestsV1(deploymentConfig),
			},
			// One allow→deny→recovery result per candidate node (i and j).
			probes: [
				probe,
				{
					...structuredClone(probe),
					destination: {
						...probe.destination,
						pod: "agent-p2-0",
						uid: uid(42),
						nodeName: "virtual-kubelet-cn-hangzhou-j",
						controller: { kind: "StatefulSet", name: "agent-p2", uid: uid(14) },
					},
					policy: {
						name: "agent-p2",
						uid: uid(54),
						...probePolicyEvidence(deploymentConfig, "multi-service-entry"),
					},
				},
			],
			observedAt: at(20),
			expiresAt: new Date(now + 24 * 60 * 60_000).toISOString(),
		},
		renderedManifest: render(),
		observed: {
			workers: [],
			namespace: { name: "agent-infra", uid: uid(2) },
			kubeSystemNamespaceUid: uid(1),
			nodes: [virtualNode("i", 20), virtualNode("j", 21), ecsNode],
			controllers,
		},
		now,
	};
}
const run = (input) =>
	validateNetworkPolicyEnforcementV1({
		...input,
		deploymentConfig: input.deploymentConfig,
	});
const rejects = (input, code) =>
	assert.throws(
		() => run(input),
		(error) => error.code === code,
	);

function mixedComputeEvidence(f) {
	const mixed = structuredClone(f.evidence);
	const computes = { agent: "acs", session: "eci" };
	mixed.placement.computes = computes;
	mixed.placement.selectorSha256 = placementSelectorSha256V1("amd64", computes);
	mixed.enforcer.runtime = "mixed";
	for (const probe of mixed.probes)
		Object.assign(probe.destination, {
			compute: "eci",
			instanceId: "eci-fixture",
		});
	mixed.probes.push(
		...structuredClone(mixed.probes).map((probe) => {
			Object.assign(probe.destination, {
				compute: "acs",
				instanceId: "acs-fixture",
			});
			Object.assign(
				probe.policy.podLabels.target,
				acsPodMetadataV1("acs").labels,
			);
			return probe;
		}),
	);
	return mixed;
}

test("maintenance admission requires the measured deployment's cluster, namespace, worker and node UIDs", () => {
	const f = fixture();
	const image = "example.test/maintenance@sha256:" + "a".repeat(64);
	const name = "maint-" + uid(71);
	const peer = "qa-peer";
	const release = "test-release";
	const sample = {
		clusterUid: uid(1),
		namespace: "agent-infra",
		workerServiceAccountUid: uid(70),
		nodeUid: uid(20),
		release,
		image,
		expiresAt: f.evidence.expiresAt,
		policy: {
			uid: uid(72),
			spec: {
				policyTypes: ["Ingress", "Egress"],
				podSelector: {
					matchLabels: {
						"agent-infra.agora.io/agent": uid(71),
						"agent-infra.agora.io/maintenance-directory": uid(71),
						"app.kubernetes.io/component": "agent-maintenance",
						"app.kubernetes.io/instance": release,
					},
				},
			},
		},
		observation: {
			at: at(10),
			namespaceUid: uid(2),
			policy: { uid: uid(72), resourceVersion: "5" },
			port: 8080,
			final: { at: at(11), policyUid: uid(72), temporaryPolicyAbsent: true },
			pods: [name, peer].map((pod, i) => ({
				name: pod,
				uid: uid(73 + i),
				compute: "acs-test" + i,
				node: f.observed.nodes[0].metadata.name,
				role: i === 0 ? "maintenance" : "peer",
				imageId: image,
			})),
			trials: ["allow", "deny", "recovery"].map((phase, i) => ({
				phase,
				at: at(15 - i),
				temporaryPolicyUid: phase === "deny" ? null : uid(76 + i),
				checks: [
					[name, peer],
					[peer, name],
				].map(([from, to]) => ({
					from,
					to,
					clientExit: 0,
					observed: phase === "deny" ? "QA_TIMEOUT" : "reachable",
				})),
			})),
		},
	};
	f.maintenanceAcsNetworkEvidence = sample;
	f.observed.maintenanceWorkerServiceAccountUid = uid(70);
	f.evidence = mixedComputeEvidence(f);
	f.renderedManifest = renderedEnforcementManifest(
		"agent-infra",
		{ architecture: "amd64", legacyUnplaced: "reject", compute: "acs" },
		"amd64",
		[
			{
				name: "PLATFORM_MAINTENANCE_TOKEN_FILE",
				value: "/run/maintenance/token",
			},
			{ name: "PLATFORM_MAINTENANCE_IMAGE", value: image },
			{ name: "PLATFORM_MAINTENANCE_RELEASE", value: release },
		],
	);
	assert.equal(run(f).status, "passed");
	const second = structuredClone(sample);
	second.nodeUid = f.observed.nodes[1].metadata.uid;
	second.observation.pods[0].uid = uid(85);
	second.observation.pods[0].compute = "acs-secondnode";
	second.observation.pods[0].node = f.observed.nodes[1].metadata.name;
	assert.equal(
		run({ ...f, maintenanceAcsNetworkEvidence: [sample, second] }).status,
		"passed",
	);
	for (const proofs of [[], [sample, sample]]) {
		rejects(
			{ ...f, maintenanceAcsNetworkEvidence: proofs },
			"MAINTENANCE_ISOLATION_UNPROVEN",
		);
	}
	const reusedPod = structuredClone(second);
	reusedPod.observation.pods[0].uid = sample.observation.pods[0].uid;
	rejects(
		{ ...f, maintenanceAcsNetworkEvidence: [sample, reusedPod] },
		"MAINTENANCE_ISOLATION_UNPROVEN",
	);
	const wrongNode = { ...second, nodeUid: uid(82) };
	rejects(
		{ ...f, maintenanceAcsNetworkEvidence: [sample, wrongNode] },
		"MAINTENANCE_ISOLATION_SCOPE_MISMATCH",
	);
	for (const change of [
		(v) => (v.clusterUid = uid(80)),
		(v) => (v.observation.namespaceUid = uid(80)),
		(v) => (v.workerServiceAccountUid = uid(80)),
		(v) => (v.nodeUid = uid(80)),
		(v) => (v.namespace = "another"),
		(v) => {
			v.release = "another";
			v.policy.spec.podSelector.matchLabels["app.kubernetes.io/instance"] =
				v.release;
		},
		(v) => (v.image = "other.example/release@sha256:" + "b".repeat(64)),
	]) {
		const other = structuredClone(f);
		change(other.maintenanceAcsNetworkEvidence);
		rejects(other, "MAINTENANCE_ISOLATION_SCOPE_MISMATCH");
	}
	// Release preflight reads the Node again, including same-name replacements.
	const replaced = structuredClone(f);
	replaced.observed.nodes[0].metadata.uid = uid(82);
	rejects(replaced, "MAINTENANCE_ISOLATION_SCOPE_MISMATCH");
	const terminating = structuredClone(f);
	terminating.observed.nodes[0].metadata.deletionTimestamp = at(1);
	rejects(terminating, "MAINTENANCE_ISOLATION_SCOPE_MISMATCH");
	f.maintenanceAcsNetworkEvidence = f.evidence;
	rejects(f, "MAINTENANCE_ISOLATION_UNPROVEN");
});

test("complete current evidence passes without signing field acceptance", () => {
	const summary = run(fixture());
	assert.equal(summary.status, "passed");
	assert.equal(summary.candidateNodes, 2);
	assert.equal(summary.placedTargets, 5);
	assert.equal(summary.probes, 2);
	assert.equal(summary.allAgentWorkloadsOnEnforcedForm, true);
	assert.equal(summary.fieldAcceptanceSigned, false);
	assert(!JSON.stringify(summary).includes(uid(2)));
	assert.deepEqual(Object.keys(summary.networkPolicyTemplates).sort(), [
		"internal-only",
		"multi-service-entry",
		"multi-service-migration",
		"multi-service-service",
		"platform-auth",
		"self-managed",
	]);
});

test("a drained Session writer still identifies recoverable ACS allocations in unguarded releases", () => {
	const target = renderedWorkloadPlacementV1(render(), "agent-infra");
	const drained = structuredClone(target.worker);
	drained.spec.replicas = 0;
	const env = drained.spec.template.spec.containers[0].env;
	env.push({
		name: "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
		value: JSON.stringify({ architecture: "amd64", compute: "acs" }),
	});
	for (const kind of ["Deployment", "ReplicaSet"]) {
		drained.kind = kind;
		assert.deepEqual(
			new Set(acsRolloutBackends(target, [drained])),
			new Set(["eci", "acs"]),
		);
		assert.deepEqual(acsRolloutBackends(target, [drained], [], ["eci"]), [
			"eci",
		]);
		assert.deepEqual(
			new Set(
				acsRolloutBackends(
					{ ...target, sessionAdmission: undefined },
					[drained],
					[],
					["eci"],
				),
			),
			new Set(["eci", "acs"]),
		);
		assert.deepEqual(
			acsRolloutBackends({ requiredComputes: [] }, [drained]),
			[],
		);
	}
	env.pop();
	assert.deepEqual(acsRolloutBackends(target, [drained]), ["eci"]);
});

test("retained maintenance view, check and reference Jobs require the original ECI placement", () => {
	const agent = "agent-" + "a".repeat(32);
	const sandbox = uid(31);
	const labels = {
		"app.kubernetes.io/component": "agent-maintenance-view",
		"app.kubernetes.io/instance": "agent-infra",
		"agent-infra.agora.io/maintenance-directory": agent,
		"agent-infra.agora.io/agent": agent,
	};
	const digest = "d".repeat(64);
	for (const [name, status, args] of [
		["maint-view-" + sandbox, { active: 1 }, [sandbox]],
		["maint-check-" + "e".repeat(40), { succeeded: 1 }, [sandbox, digest]],
		[
			"maint-refs-" + "e".repeat(40),
			{ active: 1 },
			["--opencode-native", sandbox, digest, "--skill-references"],
		],
	]) {
		const f = fixture();
		const job = {
			kind: "Job",
			metadata: { name, labels },
			spec: {
				template: {
					metadata: {
						labels: { ...labels, "batch.kubernetes.io/job-name": name },
					},
					spec: {
						...placement,
						containers: [
							{
								name: "snapshot",
								command: ["node", "/app/dist/maintenance-view.mjs", ...args],
							},
						],
					},
				},
			},
			status,
		};
		f.observed.controllers = [job];
		assert.equal(run(f).placedTargets, 1);
		const acsOnly = { requiredComputes: ["acs"], sessionAdmission: ["acs"] };
		assert.deepEqual(
			new Set(acsRolloutBackends(acsOnly, [], [], ["acs"], [job])),
			new Set(["acs", "eci"]),
		);
		if (name.startsWith("maint-refs-")) {
			const snapshot = job.spec.template.spec.containers[0];
			const validCommand = snapshot.command;
			snapshot.command = validCommand.slice(0, -1);
			rejects(f, "FOREIGN_PLACEMENT");
			snapshot.command = [...validCommand.slice(0, -2), "--skill-references"];
			rejects(f, "FOREIGN_PLACEMENT");
			snapshot.command = validCommand;
		}
		const live = job.spec.template.metadata.labels;
		live["alibabacloud.com/acs"] = "true";
		rejects(f, "FOREIGN_PLACEMENT");
		delete live["alibabacloud.com/acs"];
		live["agent-infra.agora.io/maintenance-directory"] = "other";
		rejects(f, "FOREIGN_PLACEMENT");
	}
});

test("the Poseidon configuration readback and the full controller list are no longer required", () => {
	const f = fixture();
	// An Agent accepted after the probes is not in the evidence and may exist.
	f.observed.controllers.push(
		controller("StatefulSet", "agent-new", 15, placement),
	);
	assert.equal(run(f).status, "passed");
	// The probe Pods and original policies are not read, so nothing about them is observed.
	assert.equal(f.observed.probeTargets, undefined);
});

test("retained pre-placement Hosts pass only in the transition mode and stay unisolated", () => {
	const f = fixture();
	const retain = {
		architecture: "amd64",
		legacyUnplaced: "retain-until-lifecycle",
	};
	f.evidence.placement.legacyUnplaced = "retain-until-lifecycle";
	f.renderedManifest = render(retain);
	f.observed.controllers[0] = controller("StatefulSet", "agent-p", 10, {});
	const summary = run(f);
	assert.equal(summary.legacyUnplacedActiveTargets, 1);
	assert.equal(summary.allAgentWorkloadsOnEnforcedForm, false);
	f.evidence.placement.legacyUnplaced = "reject";
	f.renderedManifest = render();
	rejects(f, "LEGACY_UNPLACED_REMAINS");
	// A finished legacy Job has no running Pod.
	const g = fixture();
	g.observed.controllers[3] = controller(
		"Job",
		"agent-m-migration-a",
		13,
		{},
		{
			status: { succeeded: 1 },
		},
	);
	assert.equal(run(g).legacyUnplacedActiveTargets, 0);
	g.observed.controllers[3].status = {};
	rejects(g, "LEGACY_UNPLACED_REMAINS");
});

/** Rendered Worker manifest with a changed Deployment selector or extra Service. */
const withWorker = (change) => {
	const documents = parseAllDocuments(render()).map((document) =>
		document.toJS(),
	);
	change(documents);
	return documents.map((document) => stringify(document)).join("---\n");
};
const setLabels = (f, labels) => {
	f.evidence.probes[0].policy.podLabels.target = {
		...f.evidence.probes[0].policy.podLabels.target,
		...labels,
	};
};
const cases = [
	["no enforcer", (f) => delete f.evidence.enforcer, "EVIDENCE_INVALID"],
	[
		"flannel on ECS",
		(f) =>
			Object.assign(f.evidence.enforcer, {
				runtime: "ecs",
				component: "flannel",
			}),
		"ENFORCER_UNSUPPORTED",
	],
	[
		"Terway claimed for ECI",
		(f) => Object.assign(f.evidence.enforcer, { component: "terway" }),
		"ENFORCER_UNSUPPORTED",
	],
	[
		"a claimed Poseidon version",
		(f) => {
			f.evidence.enforcer.version = "v0.8.0";
		},
		"EVIDENCE_INVALID",
	],
	[
		"a leftover configuration digest",
		(f) => {
			f.evidence.enforcer.configSha256 = "a".repeat(64);
		},
		"EVIDENCE_INVALID",
	],
	[
		"the retired targets list",
		(f) => {
			f.evidence.targets = [];
		},
		"EVIDENCE_INVALID",
	],
	[
		"wrong cluster",
		(f) => {
			f.observed.kubeSystemNamespaceUid = uid(3);
		},
		"EVIDENCE_SCOPE_MISMATCH",
	],
	[
		"old namespace name",
		(f) => {
			f.observed.namespace.name = "agent-infra-m2-1102";
		},
		"EVIDENCE_SCOPE_MISMATCH",
	],
	[
		"recreated namespace",
		(f) => {
			f.observed.namespace.uid = uid(4);
		},
		"EVIDENCE_SCOPE_MISMATCH",
	],
	[
		"old node UID",
		(f) => {
			f.observed.nodes[0].metadata.uid = uid(29);
		},
		"CANDIDATE_NODE_DRIFT",
	],
	[
		"proven node gone",
		(f) => {
			f.observed.nodes.splice(1, 1);
		},
		"CANDIDATE_NODE_DRIFT",
	],
	[
		"mixed candidate node without provider taint",
		(f) => {
			f.observed.nodes.push({
				...ecsNode,
				metadata: {
					...ecsNode.metadata,
					labels: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
				},
			});
		},
		"CANDIDATE_NODE_UNPROVEN",
	],
	[
		"proven node lost provider taint",
		(f) => {
			f.observed.nodes[0].spec.taints = [];
		},
		"CANDIDATE_NODE_UNPROVEN",
	],
	[
		"new unproven virtual node",
		(f) => {
			f.observed.nodes.push(virtualNode("h", 22));
		},
		"CANDIDATE_NODE_UNPROVEN",
	],
	[
		"no candidate node",
		(f) => {
			f.observed.nodes = [ecsNode];
		},
		"NO_CANDIDATE_NODE",
	],
	[
		"expired",
		(f) => {
			f.now = Date.parse(f.evidence.expiresAt);
		},
		"EVIDENCE_EXPIRED",
	],
	[
		"stale observation",
		(f) => {
			f.evidence.observedAt = new Date(
				now - maxEvidenceAgeMs - 1,
			).toISOString();
		},
		"EVIDENCE_EXPIRED",
	],
	[
		"no probes",
		(f) => {
			f.evidence.probes = [];
		},
		"PROBE_POSITIVE_MISSING",
	],
	[
		"missing positive allow",
		(f) => {
			f.evidence.probes[0].allow = null;
		},
		"PROBE_POSITIVE_MISSING",
	],
	[
		"recovery not restored",
		(f) => {
			f.evidence.probes[0].recovery.outcome = "timeout";
		},
		"PROBE_POSITIVE_MISSING",
	],
	[
		"timeout only",
		(f) => {
			Object.assign(f.evidence.probes[0], { allow: null, recovery: null });
		},
		"PROBE_POSITIVE_MISSING",
	],
	[
		"deny still connected",
		(f) => {
			f.evidence.probes[0].deny.outcome = "connected";
		},
		"ENFORCEMENT_NOT_OBSERVED",
	],
	[
		"non-Worker reachable",
		(f) => {
			f.evidence.probes[0].nonWorker.outcome = "connected";
		},
		"NON_WORKER_REACHABLE",
	],
	[
		"non-Worker negative missing",
		(f) => {
			f.evidence.probes[0].nonWorker = null;
		},
		"PROBE_NEGATIVE_MISSING",
	],
	[
		"probe on ECS node",
		(f) => {
			f.evidence.probes[0].destination.nodeName = ecsNode.metadata.name;
		},
		"PROBE_SCOPE_MISMATCH",
	],
	[
		"deny before allow",
		(f) => {
			f.evidence.probes[0].deny.at = at(26);
		},
		"PROBE_ORDER_INVALID",
	],
	[
		"Owner selector on a member",
		(f) => {
			f.observed.controllers[1].spec.template.spec.nodeSelector = {
				...placement.nodeSelector,
				pool: "owner",
			};
		},
		"FOREIGN_PLACEMENT",
	],
	[
		"affinity on a member",
		(f) => {
			f.observed.controllers[2].spec.template.spec.affinity = {
				nodeAffinity: {},
			};
		},
		"FOREIGN_PLACEMENT",
	],
	[
		"runtimeClass on the Job",
		(f) => {
			f.observed.controllers[3].spec.template.spec.runtimeClassName = "runc";
		},
		"FOREIGN_PLACEMENT",
	],
	[
		"unknown evidence field",
		(f) => {
			f.evidence.note = "x";
		},
		"EVIDENCE_INVALID",
	],
	// Every candidate node needs its own execution result.
	[
		"candidate j without its own probe",
		(f) => {
			f.evidence.probes.splice(1, 1);
		},
		"CANDIDATE_NODE_UNPROBED",
	],
	// Session Sandboxes must land on the proven candidates too.
	[
		"Session on another architecture",
		(f) => {
			f.renderedManifest = renderedEnforcementManifest(
				"agent-infra",
				{ architecture: "amd64", legacyUnplaced: "reject" },
				"arm64",
			);
		},
		"SESSION_PLACEMENT_MISMATCH",
	],
	[
		"Session admission without an architecture",
		(f) => {
			f.renderedManifest = f.renderedManifest.replace(
				',JSONPatch{op:"add",path:"/spec/nodeSelector/kubernetes.io~1arch",value:"amd64"}',
				"",
			);
		},
		"SESSION_PLACEMENT_UNPROVEN",
	],
	// The placement must be what the release hands the Worker.
	[
		"missingWorkerPlacement",
		(f) => {
			f.renderedManifest = renderedEnforcementManifest(
				"agent-infra",
				undefined,
			);
		},
		"WORKER_PLACEMENT_MISSING",
	],
	[
		"mismatchedWorkerArchitecture",
		(f) => {
			f.renderedManifest = render({
				architecture: "arm64",
				legacyUnplaced: "reject",
			});
		},
		"WORKER_PLACEMENT_MISMATCH",
	],
	[
		"mismatchedWorkerTransitionMode",
		(f) => {
			f.renderedManifest = render({
				architecture: "amd64",
				legacyUnplaced: "retain-until-lifecycle",
			});
		},
		"WORKER_PLACEMENT_MISMATCH",
	],
	[
		"malformed Worker placement",
		(f) => {
			f.renderedManifest = f.renderedManifest.replace(
				'"architecture":"amd64"',
				'"architecture":"amd64","runtimeClassName":"runv"',
			);
		},
		"WORKER_PLACEMENT_INVALID",
	],
	[
		"no rendered manifest",
		(f) => {
			delete f.renderedManifest;
		},
		"RENDERED_MANIFEST_REQUIRED",
	],
	[
		"two Worker Deployments",
		(f) => {
			f.renderedManifest = `${f.renderedManifest}---\n${f.renderedManifest}`;
		},
		"RENDERED_MANIFEST_INVALID",
	],
	// ---- #4383: placement selector digest ----
	[
		"selector digest of another architecture",
		(f) => {
			f.evidence.placement.selectorSha256 = placementSelectorSha256V1("arm64");
		},
		"PLACEMENT_SELECTOR_MISMATCH",
	],
	[
		"missing selector digest",
		(f) => {
			delete f.evidence.placement.selectorSha256;
		},
		"EVIDENCE_INVALID",
	],
	// ---- #4383: normalized NetworkPolicy template digests ----
	[
		"no networkPolicy section",
		(f) => {
			delete f.evidence.networkPolicy;
		},
		"EVIDENCE_INVALID",
	],
	[
		"one template digest differs",
		(f) => {
			f.evidence.networkPolicy.templateSha256["self-managed"] = "b".repeat(64);
		},
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	],
	[
		"a template variant is missing from the evidence",
		(f) => {
			delete f.evidence.networkPolicy.templateSha256["multi-service-migration"];
		},
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	],
	[
		"the evidence records a variant the deployment cannot render",
		(f) => {
			f.evidence.networkPolicy.templateSha256["internal-only+snapshot"] =
				"c".repeat(64);
		},
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	],
	[
		"deployment egress CIDR widened after the probes",
		(f) => {
			f.deploymentConfig.egress.modelEgress = [
				{ destination: { cidr: "8.8.0.0/16" }, port: 443 },
			];
		},
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	],
	[
		"deployment Worker source selector changed after the probes",
		(f) => {
			f.deploymentConfig.workerSelector = {
				...workerPodLabels,
				"app.kubernetes.io/instance": "other",
			};
			f.renderedManifest = withWorker((documents) => {
				const worker = documents.find((item) => item.kind === "Deployment");
				worker.spec.template.metadata.labels["app.kubernetes.io/instance"] =
					"other";
			});
		},
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	],
	[
		"snapshot egress newly deployed",
		(f) => {
			f.deploymentConfig.workspaceSnapshotProjection = true;
			f.deploymentConfig.egress.workspaceSnapshotEgress = [
				{ destination: { ip: "198.51.100.20" }, port: 9000 },
			];
		},
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	],
	[
		"missing deployment configuration",
		(f) => {
			f.deploymentConfig = undefined;
		},
		"NETWORKPOLICY_CONFIG_REQUIRED",
	],
	[
		"malformed deployment configuration",
		(f) => {
			f.deploymentConfig = { ...f.deploymentConfig, extra: true };
		},
		"NETWORKPOLICY_CONFIG_INVALID",
	],
	[
		"empty Worker selector in the deployment configuration",
		(f) => {
			f.deploymentConfig.workerSelector = {};
		},
		"NETWORKPOLICY_CONFIG_INVALID",
	],
	[
		"deployment Worker selector the rendered Worker does not satisfy",
		(f) => {
			f.deploymentConfig.workerSelector = {
				"app.kubernetes.io/name": "somebody-else",
			};
		},
		"WORKER_SELECTOR_MISMATCH",
	],
	// ---- #4383: probe policy instantiation ----
	[
		"policy without a variant",
		(f) => {
			delete f.evidence.probes[0].policy.variant;
		},
		"EVIDENCE_INVALID",
	],
	[
		"policy without substitutions",
		(f) => {
			delete f.evidence.probes[0].policy.substitutions;
		},
		"EVIDENCE_INVALID",
	],
	[
		"policy without Pod labels",
		(f) => {
			delete f.evidence.probes[0].policy.podLabels;
		},
		"EVIDENCE_INVALID",
	],
	[
		"policy without an instantiated digest",
		(f) => {
			delete f.evidence.probes[0].policy.instantiatedSha256;
		},
		"EVIDENCE_INVALID",
	],
	[
		"the retired spec digest field",
		(f) => {
			f.evidence.probes[0].policy.specSha256 = "d".repeat(64);
		},
		"EVIDENCE_INVALID",
	],
	[
		"substitution without the Agent selector",
		(f) => {
			delete f.evidence.probes[0].policy.substitutions.agentSelector;
		},
		"PROBE_SUBSTITUTION_INVALID",
	],
	[
		"single-service substitution without the Worker source",
		(f) => {
			delete f.evidence.probes[0].policy.substitutions.workerSource;
		},
		"PROBE_SUBSTITUTION_INVALID",
	],
	[
		"multi-service substitution without the service",
		(f) => {
			delete f.evidence.probes[1].policy.substitutions.service;
		},
		"PROBE_SUBSTITUTION_INVALID",
	],
	[
		"substitution port is not the probed port",
		(f) => {
			f.evidence.probes[0].policy.substitutions.port = 3004;
		},
		"PROBE_SUBSTITUTION_INVALID",
	],
	[
		"unknown variant",
		(f) => {
			f.evidence.probes[0].policy.variant = "self-managed-v2";
		},
		"PROBE_POLICY_MISMATCH",
	],
	[
		"variant the deployment cannot render (snapshot)",
		(f) => {
			f.evidence.probes[0].policy.variant = "self-managed+snapshot";
		},
		"PROBE_POLICY_MISMATCH",
	],
	[
		"instantiated digest does not match",
		(f) => {
			f.evidence.probes[0].policy.instantiatedSha256 = "e".repeat(64);
		},
		"PROBE_POLICY_MISMATCH",
	],
	[
		"substitutions changed after the digest was taken",
		(f) => {
			f.evidence.probes[0].policy.substitutions.workerSource = {
				"np-probe/source": "someone-else",
			};
			f.evidence.probes[0].policy.podLabels.workerSource = {
				"np-probe/source": "someone-else",
			};
			f.evidence.probes[0].policy.podLabels.nonWorkerSource = {
				"np-probe/source": "other",
			};
		},
		"PROBE_POLICY_MISMATCH",
	],
	[
		"digest of a different variant",
		(f) => {
			f.evidence.probes[0].policy.variant = "internal-only";
		},
		"PROBE_POLICY_MISMATCH",
	],
	[
		"probe policy uses the production Agent label key",
		(f) => {
			f.evidence.probes[0].policy.substitutions.agentSelector.key =
				"agent-infra.agora.io/agent";
			f.evidence.probes[0].policy.podLabels.target = {
				"agent-infra.agora.io/agent": "probe-a",
			};
			f.evidence.probes[0].policy.instantiatedSha256 =
				networkPolicyEvidenceSha256V1(
					networkPolicySpecV1({
						variant: "self-managed",
						config: f.deploymentConfig,
						substitutions: f.evidence.probes[0].policy.substitutions,
					}),
					f.deploymentConfig,
				);
		},
		"PROBE_SUBSTITUTION_INVALID",
	],
	// ---- #4383: probe Pod labels judged on what the Pods actually carry ----
	[
		"target Pod carries the production Agent key",
		(f) => setLabels(f, { "agent-infra.agora.io/agent": "agent-p" }),
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"Worker source Pod carries a superset of the Worker selector",
		(f) => {
			f.evidence.probes[0].policy.podLabels.workerSource = {
				...workerPodLabels,
				"np-probe/source": "worker",
			};
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"non-Worker source Pod carries a superset of the Worker selector",
		(f) => {
			f.evidence.probes[0].policy.podLabels.nonWorkerSource = {
				...workerPodLabels,
				probe: "1",
			};
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"target Pod satisfies the Worker selector",
		(f) => setLabels(f, workerPodLabels),
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"Pod satisfies the Worker Deployment selector but not the configured selector",
		(f) => {
			f.renderedManifest = withWorker((documents) => {
				const worker = documents.find((item) => item.kind === "Deployment");
				worker.spec.selector = { matchLabels: { "np/deploy": "worker" } };
				worker.spec.template.metadata.labels["np/deploy"] = "worker";
			});
			setLabels(f, { "np/deploy": "worker" });
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"Pod satisfies the Worker Service selector but not the configured selector",
		(f) => {
			f.renderedManifest = withWorker((documents) => {
				const worker = documents.find((item) => item.kind === "Deployment");
				worker.spec.template.metadata.labels["np/service"] = "worker";
				documents.find((item) => item.kind === "Service").spec.selector = {
					"np/service": "worker",
				};
			});
			setLabels(f, { "np/service": "worker" });
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"Pod satisfies a Deployment selector written with matchExpressions",
		(f) => {
			f.renderedManifest = withWorker((documents) => {
				const worker = documents.find((item) => item.kind === "Deployment");
				worker.spec.selector = {
					matchExpressions: [
						{ key: "np/tier", operator: "In", values: ["a", "b"] },
					],
				};
				worker.spec.template.metadata.labels["np/tier"] = "a";
			});
			setLabels(f, { "np/tier": "b" });
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"a selector with an operator the gate cannot judge counts as satisfied",
		(f) => {
			f.renderedManifest = withWorker((documents) => {
				const worker = documents.find((item) => item.kind === "Deployment");
				worker.spec.selector = {
					matchExpressions: [{ key: "np/tier", operator: "Gt", values: ["1"] }],
				};
			});
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"Pod satisfies the Platform API source selector (same namespace)",
		(f) => setLabels(f, f.deploymentConfig.platformApiSelector),
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"Pod satisfies the route source selector when the route namespace is the Agent namespace",
		(f) => {
			f.deploymentConfig.routeNamespace = "agent-infra";
			resign(f);
			setLabels(f, f.deploymentConfig.routeSelector);
		},
		"PROBE_LABELS_FORBIDDEN",
	],
	[
		"target Pod is not selected by the instantiated policy",
		(f) => {
			f.evidence.probes[0].policy.podLabels.target = { other: "x" };
		},
		"PROBE_LABELS_INCONSISTENT",
	],
	[
		"Worker source Pod does not carry the substituted source labels",
		(f) => {
			f.evidence.probes[0].policy.podLabels.workerSource = { other: "x" };
		},
		"PROBE_LABELS_INCONSISTENT",
	],
	[
		"non-Worker source Pod carries the substituted source labels",
		(f) => {
			f.evidence.probes[0].policy.podLabels.nonWorkerSource = {
				"np-probe/source": "worker",
			};
		},
		"PROBE_LABELS_INCONSISTENT",
	],
	// A controller is judged by the placement recorded on it.
	[
		"ECI fields without the Worker record",
		(f) => {
			delete f.observed.controllers[0].metadata.annotations;
		},
		"FOREIGN_PLACEMENT",
	],
	[
		"controller adopted another architecture",
		(f) => {
			const arm = eciPlacementFieldsV1("arm64");
			Object.assign(f.observed.controllers[1].spec.template.spec, arm);
			f.observed.controllers[1].metadata.annotations[record] = "arm64";
		},
		"TARGET_PLACEMENT_UNPROVEN",
	],
];
for (const [name, mutate, code] of cases)
	test(`fails closed on ${name}`, () => {
		const f = fixture();
		mutate(f);
		rejects(f, code);
	});

test("a probe-only label set below the Worker selector is allowed", () => {
	const f = fixture();
	// Subset of the Worker labels is not the Worker: it does not satisfy the selector.
	f.evidence.probes[0].policy.podLabels.nonWorkerSource = {
		"app.kubernetes.io/name": "agent-infra",
	};
	assert.equal(run(f).status, "passed");
});

test("snapshot forms are required once the deployment enables snapshot projection and egress", () => {
	const f = fixture();
	f.deploymentConfig.workspaceSnapshotProjection = true;
	f.deploymentConfig.egress.workspaceSnapshotEgress = [
		{ destination: { ip: "198.51.100.20" }, port: 9000 },
	];
	resign(f);
	assert.equal(Object.keys(f.evidence.networkPolicy.templateSha256).length, 12);
	f.evidence.probes[0].policy.variant = "self-managed+snapshot";
	resign(f);
	assert.equal(run(f).status, "passed");
	delete f.evidence.networkPolicy.templateSha256["self-managed+snapshot"];
	rejects(f, "NETWORKPOLICY_TEMPLATE_MISMATCH");
});

test("selectors are judged with full LabelSelector semantics", () => {
	const labels = { a: "1", b: "2" };
	assert.equal(labelsSatisfySelectorV1(labels, { a: "1" }), true);
	assert.equal(labelsSatisfySelectorV1(labels, { a: "2" }), false);
	const expr = (operator, values) => ({
		matchExpressions: [{ key: "a", operator, values }],
	});
	assert.equal(labelsSatisfySelectorV1(labels, expr("In", ["1"])), true);
	assert.equal(labelsSatisfySelectorV1(labels, expr("In", ["2"])), false);
	assert.equal(labelsSatisfySelectorV1(labels, expr("NotIn", ["2"])), true);
	assert.equal(labelsSatisfySelectorV1(labels, expr("NotIn", ["1"])), false);
	assert.equal(labelsSatisfySelectorV1(labels, expr("Exists")), true);
	assert.equal(labelsSatisfySelectorV1({}, expr("Exists")), false);
	assert.equal(labelsSatisfySelectorV1({}, expr("DoesNotExist")), true);
	assert.equal(labelsSatisfySelectorV1(labels, expr("Gt", ["0"])), true);
	assert.notEqual(probeAgentKey, "agent-infra.agora.io/agent");
});

test("the temporary deny-all policy need not exist after recovery", () => {
	const f = fixture();
	f.evidence.probes[0].deny.policyUid = uid(99);
	assert.equal(run(f).status, "passed");
});

test("requires the rendered Session ECI admission rather than a RuntimeClass branch", () => {
	const valid = renderedEnforcementManifest("agent-infra", {
		architecture: "amd64",
		legacyUnplaced: "reject",
	});
	assertSessionEciAdmissionRenderedV1(valid, "agent-infra");
	const documents = () =>
		parseAllDocuments(valid).map((document) => document.toJS());
	const variant = (change) => {
		const [worker, service, policy, binding] = documents();
		change(policy, binding);
		return [worker, service, policy, binding]
			.filter(Boolean)
			.map((document) => stringify(document))
			.join("---\n");
	};
	const expression = (policy) => policy.spec.mutations[0].jsonPatch;
	for (const rendered of [
		variant((policy) => Object.assign(policy, { kind: "ConfigMap" })),
		variant((policy, binding) => {
			policy.metadata.name = "other-session-eci";
			binding.metadata.name = "other-session-eci";
			binding.spec.policyName = "other-session-eci";
		}),
		variant((_policy, binding) =>
			Object.assign(binding, { kind: "ConfigMap" }),
		),
		// The patch only in a comment-like field, an empty mutation list, or a Binding to another policy.
		variant((policy) => {
			policy.metadata.annotations = {
				note: 'path:"/spec/nodeSelector/type",value:"virtual-kubelet"',
			};
			expression(policy).expression = "[]";
		}),
		variant((policy) => {
			policy.spec.mutations = [];
		}),
		variant((_policy, binding) => {
			binding.spec.policyName = "other";
		}),
		variant((policy) => {
			expression(policy).expression =
				`[JSONPatch{op:"add",path:"/spec/runtimeClassName",value:"runv"}] + ${expression(policy).expression}`;
		}),
		variant((policy) => {
			policy.spec.failurePolicy = "Ignore";
		}),
		variant((policy) => {
			policy.spec.matchConditions[0].expression = "true";
		}),
		variant((policy) => {
			expression(policy).expression +=
				' + [JSONPatch{op:"add",path:"/metadata/labels/alibabacloud.com~1acs",value:"true"}]';
		}),
		variant((policy) => {
			policy.spec.matchConstraints.objectSelector.matchLabels = {};
		}),
	])
		assert.throws(
			() => assertSessionEciAdmissionRenderedV1(rendered, "agent-infra"),
			(error) => error.code === "SESSION_PLACEMENT_UNPROVEN",
		);
	const historicalEci = variant((policy) => {
		delete policy.spec.matchConditions;
	});
	assert.equal(
		assertSessionEciAdmissionRenderedV1(historicalEci, "agent-infra", "eci"),
		"amd64",
	);
	assert.throws(
		() =>
			assertSessionEciAdmissionRenderedV1(historicalEci, "agent-infra", "acs"),
		(error) => error.code === "SESSION_PLACEMENT_UNPROVEN",
	);
});

test("the entry reads only with get and fails closed on missing input or read failure", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ack-np-enforcement-"));
	const f = fixture();
	// The CLI uses the real clock; keep the evidence current relative to it.
	const shift = Date.now() - now;
	const move = (value) => new Date(Date.parse(value) + shift).toISOString();
	f.evidence.observedAt = move(f.evidence.observedAt);
	f.evidence.expiresAt = move(f.evidence.expiresAt);
	for (const probe of f.evidence.probes)
		for (const step of ["allow", "deny", "recovery", "nonWorker"])
			probe[step].at = move(probe[step].at);
	const evidenceFile = join(directory, "evidence.json");
	const configFile = join(directory, "configuration.mjs");
	const bootstrapFile = join(directory, "bootstrap-inputs.json");
	const renderedFile = join(directory, "rendered.yaml");
	const calls = join(directory, "calls.log");
	await writeFile(evidenceFile, JSON.stringify(f.evidence));
	await writeFile(configFile, workerConfigurationSource(f.deploymentConfig), {
		mode: 0o600,
	});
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
	await writeFile(renderedFile, f.renderedManifest);
	const responses = {
		"namespace/agent-infra": { metadata: { name: "agent-infra", uid: uid(2) } },
		"namespace/kube-system": { metadata: { name: "kube-system", uid: uid(1) } },
		"nodes/-o": { items: f.observed.nodes },
		"pods,deployments,replicasets/-l": { items: [] },
		"pods,statefulsets/-l": { items: [] },
		"statefulsets,deployments,jobs/-l": { items: f.observed.controllers },
	};
	const stub = (failing, installed) => {
		const file = join(
			directory,
			installed ? "kubectl-installed" : failing ? "kubectl-fail" : "kubectl",
		);
		return writeFile(
			file,
			`#!/usr/bin/env node
const fs=require("node:fs"),args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+"\\n");
const i=args.indexOf("get");const data=${JSON.stringify({ ...responses, ...installed })}[args[i+1]+"/"+args[i+2]];
if(${failing ? "args[i+1]==='nodes'" : "false"}){process.stderr.write("forbidden");process.exit(1);}
if(i>=0&&data){process.stdout.write(JSON.stringify(data));process.exit(0);}
if(i>=0&&args.includes("--ignore-not-found")&&/^validatingadmissionpolic/.test(args[i+1]))process.exit(0);
process.exit(1);
`,
			{ mode: 0o700 },
		).then(() => file);
	};
	const script = join(
		import.meta.dirname,
		"../deploy/ack/networkpolicy-enforcement.mjs",
	);
	const env = {
		...process.env,
		ACK_NAMESPACE: "agent-infra",
		KUBECTL_BIN: await stub(false),
		ACK_NETWORKPOLICY_EVIDENCE_FILE: evidenceFile,
		ACK_BOOTSTRAP_INPUTS_FILE: bootstrapFile,
		ACK_RENDERED_MANIFEST_FILE: renderedFile,
	};
	const passed = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env,
	});
	assert.equal(passed.status, 0, passed.stderr);
	assert.equal(JSON.parse(passed.stdout).status, "passed");
	const productionAdmission = parseAllDocuments(
		execFileSync(
			"helm",
			[
				"template",
				"agent-infra",
				join(import.meta.dirname, "../deploy/ack/chart"),
				"--namespace",
				"agent-infra",
				"--kube-version",
				"1.36.0",
				"--show-only",
				"templates/session-eci-placement.yaml",
				"--show-only",
				"templates/session-networkpolicy-compute.yaml",
				"--set",
				"agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true",
			],
			{ encoding: "utf8" },
		),
	).map((doc) => doc.toJS());
	const productionResources = {};
	for (const item of productionAdmission) {
		item.metadata.labels = { "app.kubernetes.io/managed-by": "Helm" };
		item.metadata.annotations = {
			"meta.helm.sh/release-name": "agent-infra",
			"meta.helm.sh/release-namespace": "agent-infra",
		};
		item.metadata.generation = 1;
		item.status = { observedGeneration: 1 };
		productionResources[
			item.kind.toLowerCase().replace(/policy$/, "policie") +
				"s/" +
				item.metadata.name
		] = item;
	}
	const handedOffFile = join(directory, "production-handoff.yaml");
	await writeFile(
		handedOffFile,
		parseAllDocuments(f.renderedManifest)
			.map((doc) => doc.toJS())
			.filter(
				(item) =>
					!productionAdmission.some(
						(policy) =>
							policy.kind === item.kind &&
							policy.metadata.name === item.metadata?.name,
					),
			)
			.map((item) => stringify(item))
			.join("---\n"),
	);
	const handedOff = async (resources, args = []) =>
		spawnSync(process.execPath, [script, ...args], {
			encoding: "utf8",
			env: {
				...env,
				ACK_RENDERED_MANIFEST_FILE: handedOffFile,
				KUBECTL_BIN: await stub(false, resources),
			},
		});
	const productionPassed = await handedOff(productionResources);
	assert.equal(productionPassed.status, 0, productionPassed.stderr);
	assert.deepEqual(
		JSON.parse(productionPassed.stdout).sessionRecoveryComputes,
		["eci"],
	);
	const productionRollout = await handedOff(productionResources, [
		"--acs-rollout",
	]);
	assert.equal(productionRollout.status, 0, productionRollout.stderr);
	assert.equal(JSON.parse(productionRollout.stdout).reason, "NO_ACS_ROLLOUT");
	const wrongOwner = structuredClone(productionResources);
	wrongOwner[
		"mutatingadmissionpolicies/agent-infra-session-eci"
	].metadata.annotations["meta.helm.sh/release-namespace"] = "foreign";
	assert.equal(
		JSON.parse((await handedOff(wrongOwner)).stderr).code,
		"SESSION_PLACEMENT_UNPROVEN",
	);
	const driftedProduction = structuredClone(productionResources);
	driftedProduction[
		"validatingadmissionpolicies/agent-infra-session-network-compute"
	].spec.failurePolicy = "Ignore";
	assert.equal(
		JSON.parse((await handedOff(driftedProduction, ["--acs-rollout"])).stderr)
			.code,
		"SESSION_PLACEMENT_UNPROVEN",
	);
	const p1 = "agent-infra-preview-p1";
	const documents = parseAllDocuments(
		f.renderedManifest.replaceAll("agent-infra-session-", p1 + "-session-"),
	).map((doc) => doc.toJS());
	const platformObjects = previewPlatformAdmission(p1);
	const session = platformObjects.find(
		(doc) => doc.kind === "MutatingAdmissionPolicy",
	);
	const p1Manifest = documents
		.filter(
			(doc) =>
				!doc.kind.startsWith("MutatingAdmission") &&
				!doc.metadata?.name?.endsWith("-session-network-compute"),
		)
		.map((doc) => stringify(doc))
		.join("---\n");
	const p1ManifestFile = join(directory, "p1-rendered.yaml");
	const p1EvidenceFile = join(directory, "p1-evidence.json");
	await writeFile(p1ManifestFile, p1Manifest);
	await writeFile(
		p1EvidenceFile,
		JSON.stringify({ ...f.evidence, namespace: { name: p1, uid: uid(2) } }),
	);
	const platformResources = {
		["namespace/" + p1]: { metadata: { name: p1, uid: uid(2) } },
		...Object.fromEntries(
			platformObjects.map((doc) => [
				doc.kind.toLowerCase().replace(/policy$/, "policie") +
					"s/" +
					doc.metadata.name,
				doc,
			]),
		),
	};
	const p1Env = {
		...env,
		ACK_NAMESPACE: p1,
		ACK_NETWORKPOLICY_EVIDENCE_FILE: p1EvidenceFile,
		ACK_RENDERED_MANIFEST_FILE: p1ManifestFile,
	};
	const previewGate = async (resources, args = []) =>
		spawnSync(process.execPath, [script, ...args], {
			encoding: "utf8",
			env: { ...p1Env, KUBECTL_BIN: await stub(false, resources) },
		});
	const preview = await previewGate(platformResources);
	assert.equal(preview.status, 0, preview.stderr);
	assert.equal(
		JSON.parse(preview.stdout).workerPlacementSource.renderedManifestSha256,
		createHash("sha256").update(p1Manifest).digest("hex"),
	);
	for (const modify of [
		(policy) => {
			policy.spec.matchConstraints.resourceRules[0].operations = ["UPDATE"];
		},
		(policy) => {
			delete policy.spec.matchConditions;
		},
		(policy) => {
			const patch = policy.spec.mutations[0].jsonPatch;
			patch.expression = patch.expression.replaceAll(
				"NoSchedule",
				"PreferNoSchedule",
			);
		},
	]) {
		const drifted = structuredClone(session);
		modify(drifted);
		assert.notDeepEqual(drifted, session);
		const drift = spawnSync(process.execPath, [script], {
			encoding: "utf8",
			env: {
				...p1Env,
				KUBECTL_BIN: await stub(false, {
					...platformResources,
					[`mutatingadmissionpolicies/${p1}-session-eci`]: drifted,
				}),
			},
		});
		assert.equal(drift.status, 2, drift.stderr);
		assert.equal(JSON.parse(drift.stderr).code, "SESSION_PLACEMENT_UNPROVEN");
	}

	const agentName = `${p1}-agent-workload-eci`;
	const agentPolicy = `validatingadmissionpolicies/${agentName}`;
	const agentBinding = `validatingadmissionpolicybindings/${agentName}`;
	for (const mutate of [
		(live) => {
			delete live[agentBinding];
		},
		(live) => {
			live[agentBinding].spec.validationActions = ["Audit"];
		},
		(live) => {
			live[agentPolicy].spec.validations.pop();
		},
		(live) => {
			live[agentPolicy].spec.matchConstraints.namespaceSelector.matchLabels[
				"kubernetes.io/metadata.name"
			] = "elsewhere";
		},
		(live) => {
			live[agentBinding].metadata.labels["app.kubernetes.io/managed-by"] =
				"Helm";
		},
	]) {
		const resources = structuredClone(platformResources);
		mutate(resources);
		const rejected = await previewGate(resources);
		assert.equal(rejected.status, 2, rejected.stderr);
		assert.equal(JSON.parse(rejected.stderr).code, "AGENT_ADMISSION_UNPROVEN");
	}
	const previewRollout = await previewGate(platformResources, [
		"--acs-rollout",
	]);
	assert.equal(previewRollout.status, 0, previewRollout.stderr);
	assert.equal(JSON.parse(previewRollout.stdout).reason, "NO_ACS_ROLLOUT");

	const code = (result) => JSON.parse(result.stderr.trim()).code;
	const failing = (override, expected) => {
		const result = spawnSync(process.execPath, [script], {
			encoding: "utf8",
			env: { ...env, ...override },
		});
		assert.equal(result.status, 2);
		assert.equal(code(result), expected);
		return result;
	};
	failing({ ACK_NETWORKPOLICY_EVIDENCE_FILE: "" }, "EVIDENCE_REQUIRED");
	const acsManifest = renderedEnforcementManifest(
		"agent-infra",
		{
			architecture: "amd64",
			compute: "acs",
			legacyUnplaced: "reject",
		},
		"amd64",
		[],
		"acs",
	);
	const installed = parseAllDocuments(acsManifest)
		.map((doc) => doc.toJSON())
		.filter((doc) => doc.metadata.name.endsWith("-session-network-compute"));
	const installedResponses = {};
	for (const doc of installed) {
		const policy = doc.kind === "ValidatingAdmissionPolicy";
		const resource = policy
			? "validatingadmissionpolicies"
			: "validatingadmissionpolicybindings";
		if (policy) {
			doc.metadata.generation = 1;
			doc.status = { observedGeneration: 1 };
		}
		installedResponses[resource + "/" + doc.metadata.name] = doc;
	}
	const installedKubectl = await stub(false, installedResponses);
	const rollout = (override = {}) =>
		spawnSync(process.execPath, [script, "--acs-rollout"], {
			encoding: "utf8",
			env: { ...env, ACK_NETWORKPOLICY_EVIDENCE_FILE: "", ...override },
		});
	const historical = parseAllDocuments(f.renderedManifest)
		.map((doc) => doc.toJS())
		.filter((doc) => doc.kind === "Deployment");
	const historicalWorker = historical[0].spec.template.spec.containers.find(
		(c) => c.name === "platform-worker",
	);
	historicalWorker.env = historicalWorker.env.filter(
		(entry) => !entry.name.endsWith("_PLACEMENT"),
	);
	const historicalManifest = historical
		.map((doc) => stringify(doc))
		.join("---\n");
	const peerFile = join(directory, "atomic.yaml");
	const peerEnv = {
		ACK_ATOMIC_PEER_MANIFEST_FILE: peerFile,
		ACK_BOOTSTRAP_INPUTS_FILE: "",
	};
	const digest = (value) => createHash("sha256").update(value).digest("hex");
	const bootstrapChart = (withStorage) =>
		execFileSync(
			"helm",
			[
				"template",
				"agent-infra",
				join(import.meta.dirname, "../deploy/ack/chart"),
				"-n",
				"agent-infra",
				"--kube-version",
				"v1.36.0",
				"--set",
				"bootstrap.databaseOnly=true,postgres.enabled=true,postgres.dashboardTlsKeyOnVolume=true",
				"--set",
				"chartSecrets.enabled=true",
				"--set-string",
				"chartSecrets.items.bootstrap.data.example=ZHVtbXk=",
				...(withStorage
					? [
							"--set",
							"skillHub.enabled=true,skillHub.objectStorage.enabled=true",
						]
					: []),
			],
			{ encoding: "utf8" },
		);
	const databaseOnly = bootstrapChart(false);
	const storageBootstrap = bootstrapChart(true);
	const restore = parseAllDocuments(storageBootstrap)
		.map((doc) => doc.toJS())
		.filter((doc) => doc && !doc.metadata.annotations?.["helm.sh/hook"]);
	const yaml = (docs) => docs.map((doc) => stringify(doc)).join("---\n");
	await writeFile(peerFile, f.renderedManifest);
	for (const manifest of [databaseOnly, storageBootstrap, yaml(restore)]) {
		await writeFile(renderedFile, manifest);
		const result = rollout(peerEnv);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), {
			status: "skipped",
			scope: "acs-rollout",
			reason: "NO_ACS_ROLLOUT",
			renderedManifestSha256: digest(manifest),
			atomicPeerManifestSha256: digest(f.renderedManifest),
			fieldAcceptanceSigned: false,
		});
	}
	const foreign = structuredClone(restore);
	foreign.find((doc) => doc.kind === "StatefulSet").metadata.namespace =
		"other";
	const impostor = structuredClone(restore);
	impostor.find(
		(doc) => doc.kind === "StatefulSet",
	).spec.template.spec.containers[0].name = "platform-worker";
	for (const docs of [
		foreign,
		impostor,
		restore.filter((doc) => doc.kind !== "StatefulSet"),
		[...restore, { kind: "Deployment", metadata: { name: "extra" } }],
	]) {
		await writeFile(renderedFile, yaml(docs));
		assert.equal(code(rollout(peerEnv)), "RENDERED_MANIFEST_INVALID");
	}
	await writeFile(renderedFile, databaseOnly);
	assert.equal(
		code(rollout({ ...peerEnv, KUBECTL_BIN: installedKubectl })),
		"EVIDENCE_REQUIRED",
	);
	await writeFile(
		peerFile,
		renderedEnforcementManifest("other", {
			architecture: "amd64",
			legacyUnplaced: "reject",
		}),
	);
	assert.equal(code(rollout(peerEnv)), "RENDERED_MANIFEST_INVALID");
	await writeFile(peerFile, acsManifest);
	assert.equal(code(rollout(peerEnv)), "EVIDENCE_REQUIRED");
	await writeFile(peerFile, databaseOnly);
	await writeFile(renderedFile, acsManifest);
	assert.equal(code(rollout(peerEnv)), "EVIDENCE_REQUIRED");
	await writeFile(peerFile, historicalManifest);
	await writeFile(renderedFile, acsManifest);
	assert.equal(code(rollout(peerEnv)), "ACS_WORKER_PLACEMENT_UNPROVEN");
	await writeFile(peerFile, acsManifest);
	await writeFile(renderedFile, historicalManifest);
	assert.equal(code(rollout(peerEnv)), "ACS_WORKER_PLACEMENT_UNPROVEN");
	for (const manifest of [f.renderedManifest, historicalManifest]) {
		await writeFile(renderedFile, manifest);
		const result = rollout({
			ACK_NETWORKPOLICY_EVIDENCE_FILE: join(directory, "absent"),
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), {
			status: "skipped",
			scope: "acs-rollout",
			reason: "NO_ACS_ROLLOUT",
			renderedManifestSha256: createHash("sha256")
				.update(manifest)
				.digest("hex"),
			fieldAcceptanceSigned: false,
		});
	}
	assert.equal(
		code(rollout({ KUBECTL_BIN: installedKubectl })),
		"ACS_WORKER_PLACEMENT_UNPROVEN",
	);
	const eciOnlyWorker = structuredClone(historical[0]);
	eciOnlyWorker.spec.template.spec.containers[0].envFrom = [
		{
			prefix: "PLATFORM_MAINTENANCE_",
			configMapRef: { name: "maintenance-config" },
		},
	];
	const eciMaintenance = await stub(false, {
		"pods,deployments,replicasets/-l": { items: [eciOnlyWorker] },
	});
	assert.equal(
		JSON.parse(rollout({ KUBECTL_BIN: eciMaintenance }).stdout).reason,
		"NO_ACS_ROLLOUT",
	);
	await writeFile(renderedFile, acsManifest);
	assert.equal(code(rollout()), "EVIDENCE_REQUIRED");
	const acsWorker = parseAllDocuments(acsManifest)[0].toJS();
	const oldWorker = {
		kind: "Pod",
		spec: acsWorker.spec.template.spec,
		status: { phase: "Running" },
	};
	const retainedSession = {
		kind: "Pod",
		metadata: {
			labels: {
				...acsPodMetadataV1("acs").labels,
				"agent-infra.agora.io/managed": "session-sandbox-v1",
			},
		},
	};
	const retainedAgent = structuredClone(f.observed.controllers[0]);
	retainedAgent.metadata.annotations[record] = "acs:amd64";
	const retainedJob = {
		kind: "Job",
		metadata: { name: "historical-acs" },
		spec: { template: { metadata: acsPodMetadataV1("acs"), spec: {} } },
	};
	await writeFile(renderedFile, historicalManifest);
	for (const [key, resource] of [
		["pods,deployments,replicasets/-l", oldWorker],
		["pods,statefulsets/-l", retainedSession],
		["statefulsets,deployments,jobs/-l", retainedAgent],
		["statefulsets,deployments,jobs/-l", retainedJob],
	]) {
		const active = await stub(false, { [key]: { items: [resource] } });
		assert.equal(
			code(rollout({ KUBECTL_BIN: active })),
			resource === retainedJob
				? "FOREIGN_PLACEMENT"
				: "ACS_WORKER_PLACEMENT_UNPROVEN",
		);
		await writeFile(renderedFile, databaseOnly);
		assert.equal(
			code(rollout({ KUBECTL_BIN: active })),
			resource === retainedJob
				? "FOREIGN_PLACEMENT"
				: "ACS_WORKER_PLACEMENT_UNPROVEN",
		);
		await writeFile(renderedFile, historicalManifest);
	}
	const unknownHost = structuredClone(retainedAgent);
	unknownHost.metadata.annotations[record] = "acs:unknown";
	assert.equal(
		code(
			rollout({
				KUBECTL_BIN: await stub(false, {
					"statefulsets,deployments,jobs/-l": { items: [unknownHost] },
				}),
			}),
		),
		"FOREIGN_PLACEMENT",
	);
	const partialSession = {
		kind: "Pod",
		metadata: { annotations: acsPodMetadataV1("acs").annotations },
	};
	assert.equal(
		code(
			rollout({
				KUBECTL_BIN: await stub(false, {
					"pods,statefulsets/-l": { items: [partialSession] },
				}),
			}),
		),
		"SESSION_PLACEMENT_UNPROVEN",
	);
	const mixed = mixedComputeEvidence(f);
	const mixedEvidence = join(directory, "mixed.json");
	await writeFile(mixedEvidence, JSON.stringify(mixed));
	const image = "registry.example.test/worker@sha256:" + "a".repeat(64);
	const publishedImage =
		"harbor.example.test/production/platform-worker@sha256:" + "a".repeat(64);
	const mixedManifest = render({
		architecture: "amd64",
		compute: "acs",
		legacyUnplaced: "reject",
	}).replace(image, publishedImage);
	await writeFile(renderedFile, mixedManifest);
	const rolloutEnv = {
		ACK_NETWORKPOLICY_EVIDENCE_FILE: mixedEvidence,
		AGENT_INFRA_RELEASE_FILE: "",
		PATH: directory + ":" + process.env.PATH,
	};
	assert.equal(code(rollout(rolloutEnv)), "ACS_WORKER_SOURCE_UNPROVEN");
	const releaseFile = join(directory, "target-release.json");
	const sourceSha = "c".repeat(40);
	const release = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: sourceSha,
			releaseRun: 1,
			attempt: 1,
		},
		manifests: {
			"platform-amd64": {
				schemaVersion: 1,
				platform: "linux/amd64",
				commitSha: sourceSha,
				images: {
					platformWorker: {
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/platform-worker",
						digest: "sha256:" + "a".repeat(64),
					},
				},
			},
		},
	};
	await writeFile(releaseFile, JSON.stringify(release));
	await writeFile(
		join(directory, "git"),
		`#!${process.execPath}
const a=process.argv.slice(2);
if (a.join(" ") === "rev-parse HEAD") process.stdout.write(${JSON.stringify(sourceSha)});
else if (a[0] !== "diff" || !a.includes("--quiet")) process.exit(1);
`,
		{ mode: 0o700 },
	);
	rolloutEnv.AGENT_INFRA_RELEASE_FILE = releaseFile;
	const accepted = rollout(rolloutEnv);
	assert.equal(accepted.status, 0, accepted.stderr);
	const receipt = JSON.parse(accepted.stdout);
	assert.equal(receipt.status, "passed");
	assert.equal(receipt.scope, "networkpolicy-enforcement");
	assert.equal(receipt.fieldAcceptanceSigned, false);
	assert.deepEqual(receipt.requiredComputes.sort(), ["acs", "eci"]);
	assert.equal(
		receipt.workerPlacementSource.renderedManifestSha256,
		createHash("sha256").update(mixedManifest).digest("hex"),
	);
	const placementValues = {
		agentWorkloadScheduling: { enabled: true, legacyUnplaced: "reject" },
		sessionRuntimeScheduling: { enabled: true, compute: "acs" },
	};
	const productionPlatform = renderAckChart(placementValues);
	assert.equal(productionPlatform.status, 0, productionPlatform.stderr);
	const platformDocuments = parseAllDocuments(productionPlatform.stdout)
		.map((doc) => doc.toJS())
		.filter(Boolean);
	const platformAdmissionNames = new Set([
		"agent-infra-session-eci",
		"agent-infra-session-network-compute",
	]);
	const livePlatformAdmission = {};
	for (const object of platformDocuments.filter((doc) =>
		platformAdmissionNames.has(doc.metadata.name),
	)) {
		Object.assign(object.metadata, {
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: {
				"meta.helm.sh/release-name": "agent-infra",
				"meta.helm.sh/release-namespace": "agent-infra",
			},
			uid: uid(Object.keys(livePlatformAdmission).length + 70),
			generation: 1,
		});
		object.status = { observedGeneration: 1 };
		const match = object.spec.matchConstraints ?? object.spec.matchResources;
		match.matchPolicy = "Equivalent";
		for (const rule of match.resourceRules ?? []) rule.scope = "*";
		livePlatformAdmission[
			object.kind.toLowerCase().replace(/policy$/, "policie") +
				"s/" +
				object.metadata.name
		] = object;
	}
	assert.equal(Object.keys(livePlatformAdmission).length, 4);
	const workerContainer = (docs) =>
		docs
			.find(
				(doc) =>
					doc.kind === "Deployment" &&
					doc.metadata.name === "agent-infra-worker",
			)
			.spec.template.spec.containers.find(
				(container) => container.name === "platform-worker",
			);
	const sample = parseAllDocuments(
		f.renderedManifest.replace(image, publishedImage),
	)
		.map((doc) => doc.toJS())
		.filter((doc) => !platformAdmissionNames.has(doc.metadata.name));
	const worker = workerContainer(sample);
	worker.env = worker.env.filter((entry) => !entry.name.endsWith("_PLACEMENT"));
	worker.env.push(
		...workerContainer(platformDocuments).env.filter((entry) =>
			entry.name.endsWith("_PLACEMENT"),
		),
	);
	const toManifest = (documents) =>
		documents.map((doc) => stringify(doc)).join("---\n");
	const configuration = {
		kind: "Secret",
		metadata: { name: "np-gate-worker-config" },
		stringData: {
			"configuration.mjs": workerConfigurationSource(f.deploymentConfig),
		},
	};
	const unmanagedPlatform = toManifest([...sample, configuration]);
	const managedPlatform = toManifest([
		...sample,
		configuration,
		...Object.values(livePlatformAdmission),
	]);
	const platformEvidence = join(directory, "platform-evidence.json");
	const platformMixed = structuredClone(mixed);
	platformMixed.placement.computes = { agent: "eci", session: "acs" };
	platformMixed.placement.selectorSha256 = placementSelectorSha256V1(
		"amd64",
		platformMixed.placement.computes,
	);
	await writeFile(platformEvidence, JSON.stringify(platformMixed));
	await writeFile(renderedFile, unmanagedPlatform);
	await writeFile(peerFile, managedPlatform);
	const platformEnv = {
		...rolloutEnv,
		...peerEnv,
		ACK_NETWORKPOLICY_EVIDENCE_FILE: platformEvidence,
		KUBECTL_BIN: await stub(false, livePlatformAdmission),
	};
	const platformResult = rollout(platformEnv);
	assert.equal(platformResult.status, 0, platformResult.stderr);
	const platformReceipt = JSON.parse(platformResult.stdout);
	assert.deepEqual(platformReceipt.sessionRecoveryComputes, ["eci", "acs"]);
	assert.equal(
		platformReceipt.workerPlacementSource.renderedManifestSha256,
		digest(unmanagedPlatform),
	);
	assert.equal(
		platformReceipt.atomicPeerManifestSha256,
		digest(managedPlatform),
	);
	const placementFailure = "SESSION_PLACEMENT_UNPROVEN";
	const mutation = "mutatingadmissionpolicies/agent-infra-session-eci";
	const binding = "mutatingadmissionpolicybindings/agent-infra-session-eci";
	const validation =
		"validatingadmissionpolicies/agent-infra-session-network-compute";
	for (const change of [
		(live) => {
			delete live[binding];
		},
		(live) => {
			live[mutation].metadata.uid = "unproven";
		},
		(live) => {
			live[binding].metadata.annotations["meta.helm.sh/release-namespace"] =
				"foreign";
		},
		(live) => {
			live[binding].spec.matchResources.namespaceSelector.matchLabels[
				"kubernetes.io/metadata.name"
			] = "foreign";
		},
		(live) => {
			live[mutation].spec.matchConstraints.objectSelector.matchLabels = {};
		},
		(live) => {
			live[mutation].spec.mutations[0].jsonPatch.expression = "[]";
		},
		(live) => {
			live[validation].spec.validations[0].reason = "Invalid";
		},
		(live) => {
			const rule = live[validation].spec.validations[0];
			rule.expression = rule.expression.replace('["eci","acs"]', '["eci"]');
		},
	]) {
		const live = structuredClone(livePlatformAdmission);
		change(live);
		assert.equal(
			code(rollout({ ...platformEnv, KUBECTL_BIN: await stub(false, live) })),
			placementFailure,
			change.toString(),
		);
	}
	await stub(false, livePlatformAdmission);
	const mismatchedPeer = structuredClone(sample);
	const peerWorker = workerContainer(mismatchedPeer);
	peerWorker.env = peerWorker.env.filter(
		(entry) => entry.name !== "AGENT_INFRA_SESSION_RUNTIME_PLACEMENT",
	);
	await writeFile(peerFile, toManifest([...mismatchedPeer, configuration]));
	assert.equal(code(rollout(platformEnv)), placementFailure);
	// A stored release with its platform-owned objects removed must resolve
	// the same independent specs and still check its own configuration.
	const strippedPeer = unmanagedPlatform + "# retained recovery revision\n";
	await writeFile(peerFile, strippedPeer);
	const withStrippedPeer = rollout(platformEnv);
	assert.equal(withStrippedPeer.status, 0, withStrippedPeer.stderr);
	assert.equal(
		JSON.parse(withStrippedPeer.stdout).atomicPeerManifestSha256,
		digest(strippedPeer),
	);
	const missingCoverage = structuredClone(platformMixed);
	missingCoverage.probes.pop();
	const changedEvidence = join(directory, "changed-platform-evidence.json");
	assert.equal(
		code(rollout({ ...platformEnv, AGENT_INFRA_RELEASE_FILE: "" })),
		"ACS_WORKER_SOURCE_UNPROVEN",
	);
	for (const [evidence, expected] of [
		[missingCoverage, "CANDIDATE_NODE_UNPROBED"],
		[
			{
				...platformMixed,
				namespace: { ...platformMixed.namespace, uid: uid(90) },
			},
			"EVIDENCE_SCOPE_MISMATCH",
		],
		[
			{
				...platformMixed,
				placement: {
					...platformMixed.placement,
					selectorSha256: "a".repeat(64),
				},
			},
			"PLACEMENT_SELECTOR_MISMATCH",
		],
		[
			{ ...platformMixed, expiresAt: at(0), observedAt: at(20) },
			"EVIDENCE_EXPIRED",
		],
	]) {
		await writeFile(changedEvidence, JSON.stringify(evidence));
		assert.equal(
			code(
				rollout({
					...platformEnv,
					ACK_NETWORKPOLICY_EVIDENCE_FILE: changedEvidence,
				}),
			),
			expected,
		);
	}
	const changedConfig = structuredClone(f.deploymentConfig);
	changedConfig.egress.modelEgress[0].port = 8443;
	await writeFile(
		peerFile,
		toManifest([
			...sample,
			{
				...configuration,
				stringData: {
					"configuration.mjs": workerConfigurationSource(changedConfig),
				},
			},
		]),
	);
	assert.equal(
		code(rollout(platformEnv)),
		"ACS_WORKER_NETWORK_TEMPLATE_MISMATCH",
	);
	// No live Worker yet: the bounded --atomic operation can still run both candidates.
	const mountConfig = (manifest, config) =>
		manifest +
		"---\n" +
		stringify({
			kind: "Secret",
			metadata: { name: "np-gate-worker-config" },
			stringData: { "configuration.mjs": workerConfigurationSource(config) },
		});
	const forward = mountConfig(mixedManifest, f.deploymentConfig);
	const recovery = mountConfig(
		f.renderedManifest.replace(image, publishedImage),
		f.deploymentConfig,
	);
	await writeFile(renderedFile, databaseOnly);
	await writeFile(peerFile, forward);
	const bootstrapRecovery = rollout({ ...rolloutEnv, ...peerEnv });
	assert.equal(bootstrapRecovery.status, 0, bootstrapRecovery.stderr);
	const bootstrapReceipt = JSON.parse(bootstrapRecovery.stdout);
	assert.equal(bootstrapReceipt.renderedManifestSha256, digest(databaseOnly));
	assert.equal(bootstrapReceipt.atomicPeerManifestSha256, digest(forward));
	assert.equal(
		bootstrapReceipt.workerPlacementSource.renderedManifestSha256,
		digest(forward),
	);
	assert.deepEqual(bootstrapReceipt.requiredComputes.sort(), ["acs", "eci"]);
	assert.equal(
		code(
			rollout({
				...rolloutEnv,
				...peerEnv,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: evidenceFile,
			}),
		),
		"COMPUTE_PLACEMENT_MISMATCH",
	);
	const surviving = await stub(false, {
		"pods,deployments,replicasets/-l": { items: [acsWorker] },
		"secret/np-gate-worker-config": { metadata: { name: "different-secret" } },
	});
	assert.equal(
		code(rollout({ ...rolloutEnv, ...peerEnv, KUBECTL_BIN: surviving })),
		"ACS_WORKER_SOURCE_UNPROVEN",
	);
	const recoveryEvidence = join(directory, "recovery.json");
	const both = structuredClone(mixed);
	both.placement = {
		...f.evidence.placement,
		computes: { agent: "eci", session: "eci" },
	};
	await writeFile(recoveryEvidence, JSON.stringify(both));
	for (const [target, peer, evidence] of [
		[forward, recovery, mixedEvidence],
		[recovery, forward, recoveryEvidence],
	]) {
		await writeFile(renderedFile, target);
		await writeFile(peerFile, peer);
		const input = {
			...rolloutEnv,
			...peerEnv,
			ACK_NETWORKPOLICY_EVIDENCE_FILE: evidence,
			ACK_BOOTSTRAP_INPUTS_FILE: "",
		};
		const result = rollout(input);
		assert.equal(result.status, 0, result.stderr);
		const summary = JSON.parse(result.stdout);
		assert.deepEqual(summary.requiredComputes.sort(), ["acs", "eci"]);
		assert.equal(
			summary.workerPlacementSource.renderedManifestSha256,
			digest(target),
		);
		assert.equal(summary.atomicPeerManifestSha256, digest(peer));
	}
	assert.equal(
		code(
			rollout({
				...rolloutEnv,
				...peerEnv,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: evidenceFile,
			}),
		),
		"CANDIDATE_NODE_UNPROBED",
	);
	assert.equal(
		code(rollout({ ...rolloutEnv, ...peerEnv })),
		"COMPUTE_PLACEMENT_MISMATCH",
	);
	const changed = structuredClone(f.deploymentConfig);
	changed.egress.modelEgress = [
		{ destination: { cidr: "8.8.0.0/16" }, port: 443 },
	];
	await writeFile(peerFile, mountConfig(mixedManifest, changed));
	assert.equal(
		code(
			rollout({
				...rolloutEnv,
				...peerEnv,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: recoveryEvidence,
			}),
		),
		"ACS_WORKER_NETWORK_TEMPLATE_MISMATCH",
	);
	await writeFile(peerFile, mixedManifest);
	assert.equal(
		code(
			rollout({
				...rolloutEnv,
				...peerEnv,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: recoveryEvidence,
			}),
		),
		"WORKER_CONFIGURATION_REQUIRED",
	);
	await writeFile(renderedFile, mixedManifest);
	await writeFile(renderedFile, mixedManifest);
	release.source.sha = release.manifests["platform-amd64"].commitSha =
		"d".repeat(40);
	await writeFile(releaseFile, JSON.stringify(release));
	assert.equal(code(rollout(rolloutEnv)), "ACS_WORKER_SOURCE_UNPROVEN");
	await stub(false, installedResponses);
	for (const [manifest, required] of [
		[f.renderedManifest, ["acs", "eci"]],
		// These five retained ECI controllers still require per-node ECI receipts.
		[acsManifest, ["acs", "eci"]],
	]) {
		await writeFile(renderedFile, manifest);
		const rejected = failing(
			{ KUBECTL_BIN: installedKubectl, ACK_NETWORKPOLICY_EVIDENCE_FILE: "" },
			"EVIDENCE_REQUIRED",
		);
		assert.deepEqual(
			JSON.parse(rejected.stderr).requiredComputes.sort(),
			required,
		);
	}
	await writeFile(renderedFile, f.renderedManifest);
	failing({ ACK_BOOTSTRAP_INPUTS_FILE: "" }, "WORKER_CONFIGURATION_REQUIRED");
	failing(
		{ ACK_BOOTSTRAP_INPUTS_FILE: join(directory, "absent") },
		"WORKER_CONFIGURATION_UNVERIFIABLE",
	);
	// #4385 M1: the configuration is derived from the Worker module the render mounts,
	// so a stale copy of an older configuration can no longer pass.
	const original = await readFile(configFile, "utf8");
	const widened = structuredClone(f.deploymentConfig);
	widened.egress.modelEgress = [
		{ destination: { cidr: "8.8.0.0/16" }, port: 443 },
	];
	await writeFile(configFile, workerConfigurationSource(widened), {
		mode: 0o600,
	});
	failing({}, "NETWORKPOLICY_TEMPLATE_MISMATCH");
	for (const source of [
		"export const unrelated = 1;\n",
		'import "./absent-sibling.mjs";\nexport const workloadInput = { policy: {} };\n',
		'import { readFileSync } from "node:fs";\nreadFileSync("/etc/hosts");\n' +
			original,
		'import { execSync } from "node:child_process";\nexecSync("true");\n' +
			original,
		'await fetch("http://127.0.0.1:9");\n' + original,
		"throw new Error('boom');\n",
	]) {
		await writeFile(configFile, source, { mode: 0o600 });
		failing({}, "WORKER_CONFIGURATION_UNVERIFIABLE");
	}
	await writeFile(configFile, original, { mode: 0o600 });
	assert.equal(
		JSON.parse(
			spawnSync(process.execPath, [script], { encoding: "utf8", env }).stdout,
		).status,
		"passed",
	);
	failing({ ACK_RENDERED_MANIFEST_FILE: "" }, "RENDERED_MANIFEST_REQUIRED");
	const forbidden = failing({ KUBECTL_BIN: await stub(true) }, "READ_FAILED");
	assert(!forbidden.stderr.includes("forbidden"));
	// The retired Poseidon readback input is ignored rather than consulted.
	const retired = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: {
			...env,
			ACK_NETWORKPOLICY_ENFORCER_CONFIG_FILE: join(directory, "absent"),
		},
	});
	assert.equal(retired.status, 0, retired.stderr);
	const read = (await readFile(calls, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	for (const args of read) {
		assert(args.includes("get"));
		assert(
			!args.some((word) =>
				["create", "apply", "patch", "delete", "exec", "run"].includes(word),
			),
		);
		// Probe Pods and original NetworkPolicies no longer exist at deploy time.
		assert(
			!args.some((word) =>
				["pod", "replicaset", "networkpolicy"].includes(word),
			),
		);
	}
});

test("protected preview deploy rejects aliases before Kubernetes reads and verifies only the two dedicated keys", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "p1-file-secret-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const preview = "agent-infra-preview-p1";
	const name = "fixture-file-storage";
	const manifest = join(dir, "manifest.yaml");
	const calls = join(dir, "calls");
	const peer = join(dir, "peer.yaml");
	const kube = join(dir, "kubectl");
	await writeFile(
		kube,
		`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args.includes(${JSON.stringify(name)})) {
 if (!process.env.TEST_STORAGE_SEEN) process.exit(1);
 process.stdout.write(process.env.TEST_STORAGE_SEEN);
} else if (!args.includes("--ignore-not-found")) {
 process.stdout.write(JSON.stringify({items: []}));
}
`,
		{ mode: 0o700 },
	);
	const { configuration } = productionChartValues();
	configuration.operations = {
		"configuration.json": Buffer.from("{}").toString("base64"),
	};
	const run = async (overrides = {}, seen = "", recovery = "") => {
		const rendered = renderAckChart(
			{
				files: { enabled: true, storageCredentialsSecretRef: { name } },
				configuration,
				...overrides,
			},
			preview,
		);
		assert.equal(rendered.status, 0, rendered.stderr);
		await writeFile(manifest, rendered.stdout);
		await writeFile(calls, "");
		if (recovery) await writeFile(peer, recovery);
		const checked = spawnSync(
			process.execPath,
			[
				join(
					import.meta.dirname,
					"../deploy/ack/networkpolicy-enforcement.mjs",
				),
				"--acs-rollout",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					ACK_NAMESPACE: preview,
					ACK_RENDERED_MANIFEST_FILE: manifest,
					KUBECTL_BIN: kube,
					ACK_ATOMIC_PEER_MANIFEST_FILE: recovery ? peer : "",
					ACK_NETWORKPOLICY_EVIDENCE_FILE: "",
					TEST_STORAGE_SEEN: seen,
				},
			},
		);
		return {
			code: checked.stderr
				? JSON.parse(checked.stderr).code
				: JSON.parse(checked.stdout).reason,
			requests: (await readFile(calls, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(JSON.parse),
		};
	};
	for (const alias of [
		{ operations: { enabled: true, configurationSecret: name } },
		{
			operations: {
				enabled: true,
				configurationSecret: name,
				prometheusCredentialsSecret: "fixture-prometheus",
			},
		},
		{
			personalRelayKeyMetadataSecretRef: {
				name,
				key: "checkpoint-api-credentials.json",
			},
		},
		{
			agentVersion: "1.0.0",
			skillHub: {
				enabled: true,
				objectStorage: { enabled: true, secretName: name },
			},
		},
	]) {
		assert.deepEqual(await run(alias), {
			code: "FILE_STORAGE_CREDENTIALS_ALIAS",
			requests: [],
		});
	}
	const aliasedPeer = renderAckChart(
		{
			files: { enabled: true, storageCredentialsSecretRef: { name } },
			configuration,
			operations: { enabled: true, configurationSecret: name },
		},
		preview,
	).stdout;
	assert.throws(() => atomicRolloutPeerV1(aliasedPeer, preview), {
		code: "FILE_STORAGE_CREDENTIALS_ALIAS",
	});
	const oldWorkerAlias = renderAckChart(
		{
			operations: { enabled: true, configurationSecret: name },
		},
		preview,
	).stdout;
	assert.deepEqual(await run({}, "", oldWorkerAlias), {
		code: "FILE_STORAGE_CREDENTIALS_ALIAS",
		requests: [],
	});
	for (const seen of ["", `Secret\n${preview}\n${name}\n`]) {
		const rejected = await run({}, seen);
		assert.equal(rejected.code, "FILE_STORAGE_CREDENTIALS_UNAVAILABLE");
		assert.equal(rejected.requests.length, 1);
		const [request] = rejected.requests;
		assert(request.includes(name));
		assert(request.at(-1).startsWith("go-template="));
		assert.match(request.at(-1), /file-api-credentials\.json/);
		assert.match(request.at(-1), /checkpoint-api-credentials\.json/);
	}
	const ordinary = await run({
		files: { enabled: false },
		configuration: { enabled: false },
	});
	assert.equal(ordinary.code, "NO_ACS_ROLLOUT");
	assert(!ordinary.requests.some((request) => request.includes(name)));

	const projectedPeer = renderAckChart(
		{
			files: { enabled: true, storageCredentialsSecretRef: { name } },
			configuration,
		},
		preview,
	).stdout;
	const missingRecovery = await run(
		{ files: { enabled: false } },
		"",
		projectedPeer,
	);
	assert.equal(missingRecovery.code, "FILE_STORAGE_CREDENTIALS_UNAVAILABLE");
	assert.equal(missingRecovery.requests.length, 1);
	assert(missingRecovery.requests[0].includes(name));

	const connection = productionChartValues();
	const readyReceipt = `Secret\n${preview}\n${name}\nready`;
	const runtimeAuthWorker = (secretName) =>
		productionChartValues({
			manual: { enabled: false },
			worker: `const serviceTokenSecret = {name: ${JSON.stringify(secretName)}, key: "file-api-credentials.json"};
const policy = { namespace: ${JSON.stringify(preview)}, runtimeAuth: {serviceTokenSecret} };
const worker = {policy};
export { worker as workloadInput };`,
		});
	for (const direction of ["candidate", "recovery"]) {
		await t.test(`Workload runtime auth in ${direction}`, async () => {
			const runtimeAuth = {
				...runtimeAuthWorker(name),
				files: { enabled: false },
			};
			const asPeer = renderAckChart(runtimeAuth, preview);
			assert.equal(asPeer.status, 0, asPeer.stderr);
			const result =
				direction === "candidate"
					? await run(runtimeAuth, readyReceipt, projectedPeer)
					: await run({}, readyReceipt, asPeer.stdout);
			assert.deepEqual(result, {
				code: "FILE_STORAGE_CREDENTIALS_ALIAS",
				requests: [],
			});
		});
	}
	assert.equal(
		(await run(runtimeAuthWorker("runtime-transport"), readyReceipt)).code,
		"NO_ACS_ROLLOUT",
	);
	await t.test(
		"the ACK chart reserves explicit Connection approval for the paired Helm inputs",
		() => {
			const inputs = productionChartValues();
			const explicit = productionChartValues({
				manual: { enabled: false },
				worker: `export const connectionConsistencyExceptionApproval = ${JSON.stringify(inputs.connectionManualInstallation.exceptionApproval)};`,
			});
			const checked = renderAckChart(explicit, preview);
			assert.notEqual(checked.status, 0);
			assert.match(
				checked.stderr,
				/the exception route is set only by connectionManualInstallation/,
			);
		},
	);
	await t.test(
		"Workload image pulls cannot claim the API file storage Secret",
		async () => {
			const config = productionChartValues({
				manual: { enabled: false },
				worker: `export const workloadInput = {policy: {imagePullSecretName: ${JSON.stringify(name)}}};`,
			});
			assert.deepEqual(await run(config, readyReceipt), {
				code: "FILE_STORAGE_CREDENTIALS_ALIAS",
				requests: [],
			});
		},
	);
	const deployedWorker = ({
		pull = "fixture-image-pull",
		suffix = "",
		inline = false,
	} = {}) =>
		productionChartValues({
			manual: { enabled: false },
			worker: `import { readFileSync } from "node:fs";
const capacity = JSON.parse(readFileSync("/fixture/capacity.json", "utf8"));
const { sessionPolicy } = capacity;
const runtimeAuth = { serviceTokenSecret: { name: "fixture-transport", key: "token" } };
const policy = { ...sessionPolicy, namespace: ${JSON.stringify(preview)}, runtimeAuth${inline ? `, imagePullSecretName: ${JSON.stringify(pull)}` : ""} };
const deployed = { policy };
export const workloadInput = deployed;
${inline ? "" : `workloadInput.policy.imagePullSecretName = ${JSON.stringify(pull)};`}
${suffix}`,
		});
	await t.test(
		"documented Workload assembly has the same credential boundary as inline configuration",
		async () => {
			const files = { enabled: true, storageCredentialsSecretRef: { name } };
			const baseline = renderAckChart(
				{ ...deployedWorker({ inline: true }), files },
				preview,
			);
			assert.equal(baseline.status, 0, baseline.stderr);
			const identities = (manifest) =>
				requiredInputs(manifest, preview).filter(
					(ref) => ref.externalStorageCredentials,
				);
			for (const suffix of [
				`workloadInput.policy.fileExchangeEgress = [{ destination: { ip: "192.0.2.10" }, port: 443 }];`,
				`workloadInput.policy.runtimeAuth.fileExchangeOrigin = "https://platform-api.example.internal";`,
				`policy.fileExchangeEgress = [{ destination: { ip: "192.0.2.10" }, port: 443 }];
runtimeAuth.fileExchangeOrigin = "https://platform-api.example.internal";`,
			]) {
				const values = deployedWorker({ suffix });
				const rendered = renderAckChart({ ...values, files }, preview);
				assert.equal(rendered.status, 0, rendered.stderr);
				assert.deepEqual(
					identities(rendered.stdout),
					identities(baseline.stdout),
				);
				assert.doesNotThrow(() =>
					atomicRolloutPeerV1(rendered.stdout, preview),
				);
				const recovery = renderAckChart(
					{ ...values, files: { enabled: false } },
					preview,
				);
				assert.equal(recovery.status, 0, recovery.stderr);
				assert.equal(
					(await run(values, readyReceipt, projectedPeer)).code,
					"NO_ACS_ROLLOUT",
				);
				assert.equal(
					(await run({}, readyReceipt, recovery.stdout)).code,
					"NO_ACS_ROLLOUT",
				);
			}
		},
	);
	await t.test(
		"the deployed Workload pull assignment is checked across candidate and rollback",
		async () => {
			const values = deployedWorker({ pull: name });
			const recovery = renderAckChart(
				{ ...values, files: { enabled: false } },
				preview,
			);
			assert.equal(recovery.status, 0, recovery.stderr);
			for (const result of [
				await run(values, readyReceipt, projectedPeer),
				await run({}, readyReceipt, recovery.stdout),
			]) {
				assert.deepEqual(result, {
					code: "FILE_STORAGE_CREDENTIALS_ALIAS",
					requests: [],
				});
			}
		},
	);
	await t.test(
		"indeterminate writes through Workload references stop before Kubernetes reads",
		async () => {
			for (const suffix of [
				"if (capacity.update) workloadInput.policy.imagePullSecretName = capacity.imagePullSecretName;",
				`workloadInput.policy.imagePullSecretName = "another-pull";`,
				"const alias = policy.runtimeAuth; alias.serviceTokenSecret = capacity.reference;",
				"runtimeAuth.serviceTokenSecret.name = capacity.reference;",
				"workloadInput.policy[capacity.field] = capacity.reference;",
				"workloadInput.policy.runtimeAuth = capacity.runtimeAuth;",
				"workloadInput.policy.namespace = capacity.namespace;",
			])
				assert.deepEqual(await run(deployedWorker({ suffix }), readyReceipt), {
					code: "FILE_STORAGE_CREDENTIALS_INVALID",
					requests: [],
				});
		},
	);
	const opaque = renderAckChart({ files: { enabled: false } }, preview);
	assert.equal(opaque.status, 0, opaque.stderr);
	await t.test(
		"external Worker configurations cannot prove the reserved Secret boundary",
		async () => {
			for (const result of [
				await run(
					{ configuration: { enabled: false } },
					readyReceipt,
					projectedPeer,
				),
				await run({}, readyReceipt, opaque.stdout),
			]) {
				assert.deepEqual(result, {
					code: "FILE_STORAGE_CREDENTIALS_INVALID",
					requests: [],
				});
			}
		},
	);
	await t.test(
		"dynamic declarations cannot prove the reserved Secret boundary",
		async () => {
			for (const worker of [
				"export const connectionOAuthProvisioning = pickOperatorBundle();",
				`const ref = {name: "distinct"};
export const workloadInput = {policy: {runtimeAuth: {serviceTokenSecret: ref}}};
ref.name = ${JSON.stringify(name)};`,
			]) {
				const dynamic = productionChartValues({
					manual: { enabled: false },
					worker,
				});
				assert.deepEqual(await run(dynamic, readyReceipt), {
					code: "FILE_STORAGE_CREDENTIALS_INVALID",
					requests: [],
				});
			}
		},
	);
	for (const [mode, files] of [
		["retained", { enabled: false, storageCredentialsSecretRef: { name } }],
		["removed", { enabled: false }],
	]) {
		for (const [field, secretRef] of [
			[
				"hostTlsSecretRef",
				{
					name,
					certKey: "file-api-credentials.json",
					keyKey: "checkpoint-api-credentials.json",
				},
			],
			["workerCaSecretRef", { name, key: "checkpoint-api-credentials.json" }],
		]) {
			const aliased = {
				...connection,
				files,
				connectionManualInstallation: {
					...connection.connectionManualInstallation,
					[field]: secretRef,
				},
			};
			for (const direction of ["candidate", "recovery"]) {
				await t.test(
					`${mode} reference, ${field} in ${direction}`,
					async () => {
						const old = renderAckChart(aliased, preview);
						assert.equal(old.status, 0, old.stderr);
						const result =
							direction === "candidate"
								? await run(aliased, readyReceipt, projectedPeer)
								: await run({}, readyReceipt, old.stdout);
						assert.deepEqual(result, {
							code: "FILE_STORAGE_CREDENTIALS_ALIAS",
							requests: [],
						});
					},
				);
			}
		}
	}
	const imageDigest = `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:${"a".repeat(64)}`;
	const wrapped = {
		...connection,
		files: { enabled: false },
		worker: {
			executorDrain: { enabled: true, startupTimeoutMs: 120000 },
			executorInstanceStartupApprovals: [
				{ schemaVersion: 2, imageDigest, verificationRef: "fixture" },
			],
			executorInstanceStartupApprovedImages: [imageDigest],
		},
		connectionManualInstallation: {
			...connection.connectionManualInstallation,
			workerCaSecretRef: { name, key: "checkpoint-api-credentials.json" },
		},
	};
	await t.test(
		"mounted executor approval wrapper follows the Connection declaration",
		async () => {
			assert.deepEqual(await run(wrapped, readyReceipt, projectedPeer), {
				code: "FILE_STORAGE_CREDENTIALS_ALIAS",
				requests: [],
			});
		},
	);

	const oauthConfiguration = {
		schemaVersion: 1,
		ref: "fixture-oauth",
		revision: "r1",
		clientId: "fixture-client",
		issuer: "https://connection.example.test/",
		authorizationEndpoint: "https://connection.example.test/oauth/authorize",
		tokenEndpoint: "https://connection.example.test/oauth/token",
		revocationEndpoint: "https://connection.example.test/oauth/revoke",
		callbackUrl: "https://platform.example.test/callback",
		runtimeOrigin: `https://fixture-sandbox.${preview}.svc:3443/`,
		resource: "https://connection.example.test/mcp",
		scope: "mcp",
		configFingerprint: "a".repeat(64),
		source: { ref: "fixture-approved", revision: "r1" },
	};
	const oauthWorker = (refs) => {
		const values = productionChartValues({
			manual: { enabled: false },
			worker: `export const connectionOAuthProvisioning = ${JSON.stringify(
				{
					schemaVersion: 1,
					agentId: "fixture-agent",
					sessionId: "fixture-session",
					sandboxId: "fixture-sandbox",
					sessionGeneration: 1,
					principal: { kind: "user", id: "fixture-user" },
					configuration: oauthConfiguration,
					tlsSecretRef: {
						name: "fixture-session-tls",
						certKey: "tls.crt",
						keyKey: "tls.key",
					},
					callbackAuthSecretRef: {
						name: "fixture-session-callback",
						key: "callback.auth",
					},
					apiSelector: { component: "platform-api" },
					...refs,
				},
				null,
				2,
			)};`,
		});
		return { ...values, files: { enabled: false } };
	};
	for (const [label, refs] of [
		[
			"Host TLS",
			{
				tlsSecretRef: {
					name,
					certKey: "file-api-credentials.json",
					keyKey: "checkpoint-api-credentials.json",
				},
			},
		],
		[
			"callback",
			{ callbackAuthSecretRef: { name, key: "file-api-credentials.json" } },
		],
		[
			"EP-1060",
			{
				bindingRead: {
					descriptor: {
						schemaVersion: 1,
						registrationKey: "fixture-registration",
						clientName: "Fixture installation",
						clientId: "fixture-client",
						instanceId: "fixture-instance",
						configurationFingerprint:
							runtimeOAuthConfigurationFingerprintV1(oauthConfiguration),
						serviceRef: "connection",
						contract: {
							ref: "fixture-contract",
							revision: "r1",
							serverInfo: { name: "connection", version: "1.0.0" },
							tools: [
								{
									name: "view_fixture",
									succeededResultSchema: { type: "object" },
								},
							],
						},
					},
					serviceAuthSecretRef: {
						name,
						key: "checkpoint-api-credentials.json",
					},
				},
			},
		],
	]) {
		const oauth = oauthWorker(refs);
		const asPeer = renderAckChart(oauth, preview);
		assert.equal(asPeer.status, 0, asPeer.stderr);
		for (const direction of ["candidate", "recovery"]) {
			await t.test(`Session OAuth ${label} in ${direction}`, async () => {
				const result =
					direction === "candidate"
						? await run(oauth, readyReceipt, projectedPeer)
						: await run({}, readyReceipt, asPeer.stdout);
				assert.deepEqual(result, {
					code: "FILE_STORAGE_CREDENTIALS_ALIAS",
					requests: [],
				});
			});
		}
	}
	const approvedOAuth = await run(oauthWorker({}), readyReceipt, projectedPeer);
	assert.equal(approvedOAuth.code, "NO_ACS_ROLLOUT");

	// Each revision declares the same mounted configuration Secret. The gate
	// extracts the literal references without running the module.
	const staticOnly = productionChartValues({
		worker: 'throw new Error("The fixture configuration must not execute");',
	});
	const sameWorker = renderAckChart(
		{
			...staticOnly,
			files: { enabled: true, storageCredentialsSecretRef: { name } },
		},
		preview,
	);
	assert.equal(sameWorker.status, 0, sameWorker.stderr);
	const distinct = await run(staticOnly, readyReceipt, sameWorker.stdout);
	assert.equal(distinct.code, "NO_ACS_ROLLOUT");
	assert.equal(
		distinct.requests.filter((request) => request.includes(name)).length,
		1,
	);

	const ready = await run({}, `Secret\n${preview}\n${name}\nready`);
	assert.equal(ready.code, "NO_ACS_ROLLOUT");
	assert(ready.requests[0].includes(name));
});

test("the rollout gate accepts only the chart's PostgreSQL TLS bootstrap shape", () => {
	const namespace = "agent-infra";
	const values = {
		bootstrap: { databaseOnly: true },
		postgres: {
			enabled: true,
			dashboardTlsKeyOnVolume: true,
			initializationSecret: "db-init",
			tlsSecretRef: { name: "db-tls" },
		},
	};
	const readOnly = { user: "preview_reader", database: "platform_test" };
	for (const postgres of [
		{ tlsReadOnly: null },
		{ tlsReadOnly: readOnly },
		{
			tlsReadOnly: readOnly,
			requireRoleInitialization: true,
			bootstrapInstallationId: "2d63543f-7f29-4132-828a-cb9a319e62bb",
		},
	]) {
		const rendered = renderAckChart(
			{
				...values,
				postgres: { ...values.postgres, ...postgres },
			},
			namespace,
		);
		assert.equal(rendered.status, 0, rendered.stderr);
		assert.deepEqual(
			atomicRolloutPeerV1(rendered.stdout, namespace).requiredComputes,
			[],
		);
		if (!postgres.tlsReadOnly || postgres.requireRoleInitialization) continue;
		const documents = parseAllDocuments(rendered.stdout).map((doc) =>
			doc.toJSON(),
		);
		for (const mutate of [
			(_hba, _pod, pg) => pg.args.push("-c", "ssl=off"),
			(_hba, _pod, pg) => {
				pg.command = ["/bin/sh"];
			},
			(_hba, pod) => {
				pod.initContainers[0].args = ["exit 0"];
			},
			(_hba, pod) => {
				pod.initContainers.push({ name: "unrelated-init" });
			},
			(_hba, pod) => {
				pod.volumes.find((v) => v.name === "postgres-tls").secret.defaultMode =
					0o644;
			},
			(_hba, _pod, pg) => {
				pg.volumeMounts.push({ name: "data", mountPath: "/outside" });
			},
			(hba) => {
				hba.data["pg_hba.conf"] = hba.data["pg_hba.conf"].replace(
					"hostssl",
					"host",
				);
			},
		]) {
			const candidate = structuredClone(documents);
			const hba = candidate.find((doc) => doc.kind === "ConfigMap");
			const pod = candidate.find((doc) => doc.kind === "StatefulSet").spec
				.template.spec;
			mutate(hba, pod, pod.containers[0]);
			const manifest = candidate.map((doc) => stringify(doc)).join("---\n");
			assert.throws(() => atomicRolloutPeerV1(manifest, namespace), {
				code: "RENDERED_MANIFEST_INVALID",
			});
		}
	}
});

test("published historical Workers pass explicit and atomic rollback without a Docker daemon", async (t) => {
	const directory = await realpath(
		await mkdtemp(join(tmpdir(), "acs-published-worker-")),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const root = join(import.meta.dirname, "..");
	const verifier = join(directory, "verifier");
	const gate = "deploy/ack/networkpolicy-enforcement.mjs";
	const policy = "packages/platform-core/src/workload-network-policy.ts";
	const companion = "template-publication.mjs";
	const companionPath = "deploy/ack/chart/files/" + companion;
	const probe = "deploy/ack/networkpolicy-probe.mjs";
	const real = [
		gate,
		"deploy/ack/worker-network-source.ts",
		probe,
		"deploy/ack/networkpolicy-evidence.ts",
		"deploy/ack/preview-initial-probe.ts",
		"deploy/ack/preview-agent-admission.ts",
		"deploy/ack/postgres-hba.ts",
		"deploy/ack/file-storage-secret.ts",
		"deploy/ack/configuration-mount.ts",
		policy,
		"packages/platform-core/src/maintenance-network-evidence.ts",
		"apps/platform-worker/Dockerfile",
		"scripts/split-pnpm-deployment.mjs",
		"apps/platform-worker/package.json",
		"apps/platform-worker/tsdown.config.ts",
		"apps/platform-worker/src/workload-network.ts",
		"apps/platform-worker/src/hostname-route-configuration.ts",
		"apps/platform-worker/src/kubernetes-runtime-adapter.ts",
		"apps/platform-worker/src/deployment-entry.ts",
		"apps/platform-worker/src/kubernetes-runtime-policy.ts",
		"apps/platform-worker/src/multi-service-runtime.ts",
		"apps/platform-worker/src/workload-runtime.ts",
		"apps/platform-worker/src/workload-worker.ts",
		"apps/platform-worker/src/workload-deployment.ts",
		"apps/platform-worker/src/workspace-snapshot-materializer.ts",
		"apps/platform-worker/src/kubernetes-runtime-comparison.ts",
		"packages/platform-core/package.json",
		"packages/platform-core/tsdown.config.ts",
		"packages/platform-core/src/index.ts",
		// The policy compiler imports this source directly in the published verifier.
		// Keep the dependency in the historical source snapshot for offline replay.
		"packages/contracts/src/workload/public-network-ranges.ts",
		// The mirror planner runs from this committed tree with its runtime imports.
		"deploy/release/image-mirror.ts",
		"deploy/release/image-mirror-budgets.ts",
		"deploy/release/image-mirror-diagnostics.ts",
		"deploy/release/preview-artifact.ts",
		"deploy/ack/preview-p3-sequence.ts",
		"deploy/ack/preview-ordinary-diff.ts",
		"deploy/ack/preview-slot.ts",
		"deploy/ack/source-checkout.ts",
		"package.json",
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		"turbo.json",
		"apps/platform-worker/tsconfig.json",
		"apps/platform-worker/src/index.ts",
		"apps/platform-worker/src/kubernetes-client.ts",
		"apps/platform-worker/src/workload-runtime-auth.ts",
		"apps/platform-worker/src/agent-workload-placement.ts",
		"apps/platform-worker/src/agent-workload-desired.ts",
		"apps/platform-worker/src/workload-public-route.ts",
		"apps/platform-worker/src/workspace-snapshot-resolver.ts",
		"apps/platform-worker/src/workspace-snapshot-store-resolver.ts",
		"packages/config/package.json",
		"packages/config/tsconfig.base.json",
		"packages/contracts/package.json",
		"packages/contracts/tsdown.config.ts",
		"packages/contracts/src/pilot/index.ts",
		"packages/contracts/src/pilot/multi-service.ts",
		"packages/contracts/src/workload/index.ts",
		"packages/contracts/src/workload/kubernetes.ts",
		"packages/platform-core/src/workload-reconciliation.ts",
		"packages/platform-core/tsconfig.json",
		"packages/platform-core/src/workload-resource-configuration.ts",
		"apps/platform-worker/src/network-mount-observation.ts",
		"packages/platform-core/src/worker-network-mount.ts",
	];
	for (const file of real) {
		await mkdir(join(verifier, file, ".."), { recursive: true });
		await copyFile(join(root, file), join(verifier, file));
	}
	for (const file of [
		"node_modules",
		"deploy/ack/chart/files/worker-network-fields.mjs",
		"deploy/ack/chart/files/worker-network-assertion.mjs",
		"deploy/ack/active-codex-trial.ts",
		"deploy/ack/private-input.ts",
		"deploy/ack/configuration-source-preflight.ts",
	]) {
		await mkdir(join(verifier, file, ".."), { recursive: true });
		await symlink(join(root, file), join(verifier, file));
	}
	const git = (...args) =>
		execFileSync("git", args, { cwd: verifier, encoding: "utf8" }).trim();
	git("init", "--quiet");
	const commit = () => {
		git("add", "-f", "--all");
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"release",
		);
		return git("rev-parse", "HEAD");
	};
	const published = await readFile(join(root, companionPath), "utf8");
	const olderCompanion = published + "\n// older App source\n";
	await writeFile(join(verifier, companionPath), olderCompanion);
	const buildConfig = join(verifier, "apps/platform-worker/tsdown.config.ts");
	const currentBuild = await readFile(buildConfig, "utf8");
	const historicalBuild = currentBuild.replace(
		/^\t\t(?:agentVolumeReclamation|workspaceCheckpointArchive): .*\n/gm,
		"",
	);
	assert.notEqual(historicalBuild, currentBuild);
	await writeFile(buildConfig, historicalBuild);
	const old = commit();
	await writeFile(buildConfig, currentBuild);
	await writeFile(join(verifier, companionPath), published);
	// A real change to a mapped startup file outside the policy path.
	const entry = join(verifier, "apps/platform-worker/src/deployment-entry.ts");
	const oldEntry = await readFile(entry, "utf8");
	await writeFile(
		entry,
		oldEntry + "\nexport function readUnrelatedCapacity() { return 42; }\n",
	);
	const current = commit();
	const digests = {
		[old]: "sha256:" + "b".repeat(64),
		[current]: "sha256:" + "a".repeat(64),
	};
	const releases = [old, current].map((sha, i) => ({
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha,
			releaseRun: i + 1,
			attempt: 1,
		},
		manifests: {
			"platform-amd64": {
				schemaVersion: 1,
				commitSha: sha,
				platform: "linux/amd64",
				images: {
					platformWorker: {
						repository:
							"ghcr.io/agoraio-extensions/agent-infra/platform-worker",
						digest: digests[sha],
					},
				},
			},
		},
	}));
	const ref = (sha) =>
		"registry.example.test/team/platform-worker@" + digests[sha];
	const namespace = "agent-infra";
	const scopeFile = join(directory, "revisions.json");
	const valuesFile = join(directory, "values.json");
	const values = releases.map((release) => ({
		deploymentRelease: release,
		images: { worker: ref(release.source.sha) },
	}));
	await writeFile(
		scopeFile,
		JSON.stringify({ release: namespace, namespace, revisions: [2, 1] }),
	);
	await writeFile(valuesFile, JSON.stringify(values));
	const { env, responses, rendered } = await writeNetworkPolicyEvidence(
		directory,
		{ namespace, namespaceUid: uid(2), kubeSystemNamespaceUid: uid(1) },
	);
	const evidence = JSON.parse(
		await readFile(env.ACK_NETWORKPOLICY_EVIDENCE_FILE, "utf8"),
	);
	evidence.enforcer.runtime = "mixed";
	const acsProbe = structuredClone(evidence.probes[0]);
	Object.assign(evidence.probes[0].destination, {
		compute: "eci",
		instanceId: "eci-local",
	});
	Object.assign(acsProbe.destination, {
		compute: "acs",
		instanceId: "acs-local",
	});
	Object.assign(
		acsProbe.policy.podLabels.target,
		acsPodMetadataV1("acs").labels,
	);
	evidence.probes.push(acsProbe);
	const manifest = (
		sha,
		source,
		code = sha === old ? olderCompanion : published,
	) => {
		const docs = parseAllDocuments(source)
			.map((document) => document.toJS())
			.filter(Boolean);
		const workload = docs.find(
			(document) =>
				document.kind === "Deployment" &&
				document.metadata.name === "agent-infra-worker",
		);
		const worker = workload.spec.template.spec.containers.find(
			(container) => container.name === "platform-worker",
		);
		worker.image = ref(sha);
		if (code !== false)
			worker.volumeMounts.push({
				name: "configuration",
				mountPath: "/app/dist/" + companion,
				subPath: companion,
				readOnly: true,
			});
		return (
			docs.map((doc) => stringify(doc)).join("---\n") +
			"---\n" +
			stringify({
				kind: "Secret",
				metadata: { name: "np-gate-worker-config" },
				stringData: {
					"configuration.mjs":
						workerConfigurationSource(networkPolicyDeploymentConfig()) +
						(code === false
							? ""
							: "\nimport {createWorkerPublicationConfiguration} from './template-publication.mjs';\n" +
								"export const automaticTemplatePublications=process.env.AGENT_INFRA_CACHE_PLAN_COLLECTOR === 'true' ? [] : await createWorkerPublicationConfiguration(\"https://publication.invalid\",[]);\n"),
					...(typeof code === "string" && { [companion]: code }),
				},
			})
		);
	};
	const paths = [];
	for (const [i, sha] of [old, current].entries()) {
		const compute = i ? "acs" : "eci";
		evidence.placement.computes = { agent: compute, session: "eci" };
		evidence.placement.selectorSha256 = placementSelectorSha256V1(
			"amd64",
			evidence.placement.computes,
		);
		const proof = join(directory, "evidence-" + i);
		const chart = join(directory, "manifest-" + i);
		await writeFile(proof, JSON.stringify(evidence));
		await writeFile(
			chart,
			manifest(
				sha,
				i
					? render({ architecture: "amd64", compute, legacyUnplaced: "reject" })
					: rendered,
			),
		);
		paths.push({ proof, chart });
	}
	const bin = join(directory, "bin");
	await mkdir(bin);
	const stub = async (name, body) =>
		writeFile(
			join(bin, name),
			"#!" +
				process.execPath +
				"\nconst fs=require('node:fs'),a=process.argv.slice(2);\n" +
				body,
			{ mode: 0o700 },
		);
	await stub(
		"docker",
		"fs.appendFileSync(process.env.TEST_DOCKER_LOG,'called\\n');" +
			"if(process.env.TEST_DIFFERENT_TEMPLATES){process.stdout.write('{}');process.exit(0);}" +
			"if(process.env.TEST_RENDERER_AVAILABLE) {" +
			"const args=a.slice(a.indexOf('--input-type=module'));" +
			"if(!a.includes('--network=none')||!a.includes('--read-only')||args.length!==3)process.exit(3);" +
			"args[2]=args[2].replace('\"@agent-infra/platform-core\"', " +
			JSON.stringify(
				JSON.stringify(new URL("../" + policy, import.meta.url).href),
			) +
			");const child=require('node:child_process').spawnSync(process.execPath,args,{input:fs.readFileSync(0),encoding:'utf8'});" +
			"process.stdout.write(child.stdout);process.exit(child.status ?? 3);}" +
			"console.error('private renderer detail');" +
			"if(process.env.TEST_RENDERER_SIGNAL) process.kill(process.pid,'SIGTERM');" +
			"process.exit(125)",
	);
	const active = parseAllDocuments(await readFile(paths[0].chart, "utf8"))
		.map((doc) => doc.toJS())
		.filter(Boolean);
	const activeWorker = active.find(
		(doc) =>
			doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
	);
	const activeSecret = active.find(
		(doc) =>
			doc.kind === "Secret" && doc.metadata.name === "np-gate-worker-config",
	);
	Object.assign(activeSecret.metadata, { namespace, resourceVersion: "1" });
	activeSecret.data = Object.fromEntries(
		Object.entries(activeSecret.stringData).map(([key, value]) => [
			key,
			Buffer.from(value).toString("base64"),
		]),
	);
	await stub(
		"kubectl",
		`const i=a.indexOf("get"),r=${JSON.stringify(responses)}[a[i+1]+"/"+a[i+2]];
if(process.env.TEST_PROBE_REPLIES) {
	const reply=JSON.parse(fs.readFileSync(process.env.TEST_PROBE_REPLIES))[JSON.stringify(a.slice(i))];
	if(reply!==undefined) { process.stdout.write(reply); process.exit(0); }
}
if(process.env.TEST_MOUNTS_NATIVE) {
	const facts=JSON.parse(fs.readFileSync(process.env.TEST_MOUNTS_NATIVE));
	if(a.includes("exec")) { fs.appendFileSync(process.env.TEST_MOUNTS_CALLS, "exec\\n"); process.exit(1); }
	if(a[i+1]==="pods,deployments,replicasets") { console.log(JSON.stringify({items:facts.workers})); process.exit(0); }
	if(a[i+1]==="secret" && a[i+2]==="np-gate-worker-config") { console.log(JSON.stringify(facts.secret)); process.exit(0); }
}

if(process.env.TEST_ACTIVE_WORKER){
if(a[i+1]==="pods,deployments,replicasets") {
	const worker=${JSON.stringify(activeWorker)};
	if(process.env.TEST_WORKER_COMMAND) worker.spec.template.spec.containers[0].command=["node","different.mjs"];
	console.log(JSON.stringify({items:[worker]})); process.exit(0);
}
if(a[i+1]==="secret" && a[i+2]==="np-gate-worker-config") { console.log(JSON.stringify(${JSON.stringify(activeSecret)})); process.exit(0); }
}
if(r) console.log(JSON.stringify(r)); else if(!a.includes("--ignore-not-found"))process.exit(1)`,
	);
	await stub(
		"helm",
		`if(process.env.TEST_PUBLICATION_LOOKUP_LOG)fs.appendFileSync(process.env.TEST_PUBLICATION_LOOKUP_LOG,'helm\\n');
if(process.env.TEST_MOUNTS_ARCHIVE && a[0]==="get" && a[1]==="manifest") {
	if(a[a.indexOf("--revision")+1]!=="1") process.exit(1);
	process.stdout.write(fs.readFileSync(process.env.TEST_MOUNTS_ARCHIVE)); process.exit(0);
}
if(process.env.TEST_HISTORY_DENIED)process.exit(1);
if(a.slice(0,5).join(" ")!=="get values agent-infra -n "+(process.env.TEST_HISTORY_NAMESPACE||"agent-infra"))process.exit(1);
if(process.env.TEST_HISTORY_UNKNOWN){console.log("{}");process.exit(0)}
console.log(JSON.stringify(JSON.parse(fs.readFileSync(process.env.TEST_VALUES))[Number(a[a.indexOf("--revision")+1])-1]));`,
	);
	await stub(
		"gh",
		`if(process.env.TEST_PUBLICATION_LOOKUP_LOG)fs.appendFileSync(process.env.TEST_PUBLICATION_LOOKUP_LOG,'gh\\n');
if(process.env.TEST_PUBLICATION_LOOKUP_DENIED)process.exit(1);
const sha=[process.env.TEST_HISTORICAL_APP_SHA||${JSON.stringify(old)},${JSON.stringify(current)}][Number(process.env.PUBLISH_RUN_ID)-1], repo="AgoraIO-Extensions/agent-infra";
const names=["agent-runtime-host","agent-runtime-codex","agent-runtime-claude","agent-runtime-opencode","agent-runtime-pi","custom-agent-base"];
const platform=["web","platform-api","platform-worker","enterprise-directory-sync"], stem=["published-indexes","published-platform-indexes"];
const output=v=>console.log(JSON.stringify(v));
if(a[0]==="api"&&a.at(-1).includes("/attempts/"))output({id:Number(process.env.PUBLISH_RUN_ID),workflow_id:17,run_attempt:1,status:"completed",conclusion:"success",repository:{full_name:repo},head_repository:{full_name:repo},path:".github/workflows/publish-images.yml",event:"workflow_dispatch",head_branch:"main",display_title:"workflow_dispatch | publish-images | main | "+sha});
else if(a[0]==="api"&&a.at(-1).endsWith("/actions/workflows/publish-images.yml"))output({id:17,path:".github/workflows/publish-images.yml"});
else if(a[0]==="api"&&a.at(-1).endsWith("/git/ref/heads/main"))output({ref:"refs/heads/main",object:{type:"commit",sha:${JSON.stringify(current)}}});
else if(a[0]==="api"&&a[1]?.includes("/compare/")&&a[1].endsWith("?per_page=1")&&a[2]==="--jq"&&a[3]==="{status}")output({status:"ahead"});
else if(a[0]==="api"&&a.at(-1).includes("/artifacts"))output([{artifacts:stem.map(s=>({name:s+"-"+sha+"-1",expired:false,size_in_bytes:300}))}]);
else if(a[0]==="run"&&a[1]==="download"){const s=stem.find(s=>a[a.indexOf("--name")+1]===s+"-"+sha+"-1"),dir=a[a.indexOf("--dir")+1];fs.mkdirSync(dir,{recursive:true});
const digest=process.env.TEST_WRONG_DIGEST?"sha256:"+"0".repeat(64):${JSON.stringify(digests)}[sha===process.env.TEST_HISTORICAL_APP_SHA?${JSON.stringify(old)}:sha];
fs.writeFileSync(dir+"/"+s+".jsonl",(s===stem[0]?names:platform).map(n=>JSON.stringify({commitSha:sha,digest,indexDigest:digest,reference:"ghcr.io/agoraio-extensions/agent-infra/"+n+":release-"+sha,platformDigests:{"linux/amd64":digest}})).join("\\n"))}
else process.exit(1);`,
	);
	const dockerLog = join(directory, "docker.log");
	const verify = (i, paired, extra = {}, mode = "--acs-rollout") =>
		spawnSync(process.execPath, [join(verifier, gate), mode], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: bin + ":" + process.env.PATH,
				KUBECTL_BIN: join(bin, "kubectl"),
				ACK_NAMESPACE: namespace,
				GITHUB_WORKSPACE: verifier,
				AGENT_INFRA_SOURCE_WORKTREE: verifier,
				AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: git("write-tree"),
				AGENT_INFRA_RELEASE_FILE: "",
				AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: scopeFile,
				ACK_BOOTSTRAP_INPUTS_FILE: "",
				ACK_RENDERED_MANIFEST_FILE: paths[i].chart,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: paths[i].proof,
				ACK_ATOMIC_PEER_MANIFEST_FILE: paired ? paths[1 - i].chart : "",
				TEST_VALUES: valuesFile,
				TEST_DOCKER_LOG: dockerLog,
				...extra,
			},
		});
	const currentReleaseFile = join(directory, "current-release.json");
	const lookupLog = join(directory, "publication-lookup.log");
	await writeFile(currentReleaseFile, JSON.stringify(releases[1]));
	const trustedCurrent = {
		AGENT_INFRA_RELEASE_FILE: currentReleaseFile,
		TEST_HISTORY_DENIED: "1",
		TEST_PUBLICATION_LOOKUP_DENIED: "1",
		TEST_PUBLICATION_LOOKUP_LOG: lookupLog,
	};
	const currentOriginal = verify(1, false, trustedCurrent);
	assert.equal(currentOriginal.status, 0, currentOriginal.stderr);
	await assert.rejects(readFile(lookupLog), { code: "ENOENT" });
	await writeFile(paths[0].chart, manifest(old, rendered, false));
	const unknownPeer = verify(1, true, {
		...trustedCurrent,
		TEST_RENDERER_AVAILABLE: "1",
	});
	assert.equal(unknownPeer.status, 2, unknownPeer.stdout);
	assert.equal(JSON.parse(unknownPeer.stderr).stage, "publication-source");
	await assert.rejects(readFile(dockerLog), { code: "ENOENT" });
	const knownPeer = verify(1, true, {
		AGENT_INFRA_RELEASE_FILE: currentReleaseFile,
	});
	assert.equal(knownPeer.status, 0, knownPeer.stderr);
	await assert.rejects(readFile(dockerLog), { code: "ENOENT" });
	// The current bytes cannot attest another Worker, including an atomic peer.
	await writeFile(paths[0].chart, manifest(old, rendered, published));
	assert.equal(
		JSON.parse(verify(0, true, trustedCurrent).stderr).code,
		"WORKER_CONFIGURATION_UNVERIFIABLE",
	);
	await writeFile(paths[0].chart, manifest(old, rendered));
	assert.equal(
		JSON.parse(verify(1, true, trustedCurrent).stderr).code,
		"WORKER_CONFIGURATION_UNVERIFIABLE",
	);
	for (const helmHistoryNamespace of [
		undefined,
		namespace,
		"agent-infra-helm-history",
	]) {
		await writeFile(
			scopeFile,
			JSON.stringify({
				release: namespace,
				namespace,
				revisions: [2, 1],
				...(helmHistoryNamespace !== undefined && { helmHistoryNamespace }),
			}),
		);
		for (const [i, paired] of [
			[1, false],
			[1, true],
			[0, true],
		]) {
			const result = verify(i, paired, {
				TEST_HISTORY_NAMESPACE: helmHistoryNamespace ?? namespace,
			});
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(JSON.parse(result.stdout).requiredComputes.sort(), [
				"acs",
				"eci",
			]);
		}
	}
	await assert.rejects(readFile(dockerLog), { code: "ENOENT" });
	const withActive = verify(1, true, {
		TEST_ACTIVE_WORKER: "1",
		TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
	});
	assert.equal(withActive.status, 0, withActive.stderr);
	await t.test(
		"a changed historical writer cannot use the unchanged candidate renderer",
		async () => {
			const historical = join(directory, "changed-historical-app");
			git("worktree", "add", "--quiet", "--detach", historical, old);
			const path = "apps/platform-worker/src/kubernetes-runtime-policy.ts";
			const file = join(historical, path);
			const source = await readFile(file, "utf8");
			const before = "workerSelector: policy.workerSelector,";
			assert.ok(source.includes(before));
			await writeFile(
				file,
				source.replace(before, "workerSelector: policy.platformApiSelector,"),
			);
			git("-C", historical, "add", "--", path);
			git(
				"-C",
				historical,
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-qm",
				"changed historical writer",
			);
			const historicalSha = git("-C", historical, "rev-parse", "HEAD");
			assert.equal(
				git("rev-parse", historicalSha + ":" + policy),
				git("rev-parse", old + ":" + policy),
			);
			const history = structuredClone(values);
			history[0].deploymentRelease.source.sha = historicalSha;
			history[0].deploymentRelease.manifests["platform-amd64"].commitSha =
				historicalSha;
			await writeFile(valuesFile, JSON.stringify(history));
			try {
				const result = verify(1, true, {
					TEST_ACTIVE_WORKER: "1",
					TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
					TEST_HISTORICAL_APP_SHA: historicalSha,
					TEST_RENDERER_AVAILABLE: "1",
				});
				assert.equal(result.status, 2, result.stderr);
				assert.equal(
					JSON.parse(result.stderr).code,
					"ACS_WORKER_SOURCE_UNPROVEN",
				);
				assert.equal(JSON.parse(result.stderr).stage, "worker-mapping");
				await assert.rejects(readFile(dockerLog), { code: "ENOENT" });
			} finally {
				await writeFile(valuesFile, JSON.stringify(values));
			}
		},
	);

	const selectedApp = join(directory, "selected-app");
	git("worktree", "add", "--quiet", "--detach", selectedApp, current);
	// Even with two ECI manifests, the ordinary production gate must prove the
	// selected App and recovery Worker independently, using the executor code.
	await writeFile(join(verifier, "README.md"), "protected executor");
	commit();
	const ordinaryTarget = join(directory, "eci-target.yaml");
	await writeFile(ordinaryTarget, manifest(current, rendered));
	const ordinary = (extra = {}) =>
		verify(
			1,
			true,
			{
				AGENT_INFRA_SOURCE_WORKTREE: selectedApp,
				AGENT_INFRA_RELEASE_FILE: currentReleaseFile,
				ACK_RENDERED_MANIFEST_FILE: ordinaryTarget,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: env.ACK_NETWORKPOLICY_EVIDENCE_FILE,
				TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
				...extra,
			},
			"--production-ordinary",
		);
	const ordinaryPassed = ordinary({
		AGENT_INFRA_PRODUCTION_IDENTITY: "direct-oidc",
	});
	assert.equal(ordinaryPassed.status, 0, ordinaryPassed.stderr);
	assert.equal(JSON.parse(ordinaryPassed.stdout).status, "passed");
	assert.equal(
		JSON.parse(ordinaryPassed.stdout).atomicPeerManifestSha256,
		createHash("sha256")
			.update(await readFile(paths[0].chart))
			.digest("hex"),
	);
	const scopedWithoutProof = verify(1, true, {
		AGENT_INFRA_PRODUCTION_IDENTITY: "service-account",
		TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
	});
	assert.equal(scopedWithoutProof.status, 2);
	assert.equal(
		JSON.parse(scopedWithoutProof.stderr).code,
		"ACS_WORKER_MOUNT_UNPROVEN",
	);

	await t.test(
		"dedicated gate binds its active archive and rejects drift after proof",
		async () => {
			const nativeFile = join(directory, "native-worker.json");
			const archive = join(directory, "active-worker.yaml");
			const calls = join(directory, "mount-proof-calls.log");
			const preload = join(directory, "mounts-transport.mjs");
			const deployed = structuredClone(activeWorker);
			Object.assign(deployed.metadata, { namespace, uid: uid(80) });
			deployed.spec.replicas = 1;
			deployed.spec.template.spec.containers[0].env.push({
				name: "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION",
				value: "1",
			});
			const scopedSecret = structuredClone(activeSecret);
			scopedSecret.immutable = true;
			Object.assign(scopedSecret.metadata, {
				uid: uid(83),
				creationTimestamp: at(2),
			});
			const own = (kind, name, id) => ({
				kind,
				name,
				uid: uid(id),
				controller: true,
			});
			const rs = {
				kind: "ReplicaSet",
				spec: deployed.spec,
				metadata: {
					namespace,
					name: "worker-verified",
					uid: uid(81),
					ownerReferences: [own("Deployment", deployed.metadata.name, 80)],
				},
			};
			const image = deployed.spec.template.spec.containers[0].image;
			const pod = {
				kind: "Pod",
				spec: deployed.spec.template.spec,
				metadata: {
					namespace,
					name: "worker-verified-mount",
					uid: uid(82),
					creationTimestamp: at(1),
					ownerReferences: [own("ReplicaSet", rs.metadata.name, 81)],
				},
				status: {
					phase: "Running",
					containerStatuses: [
						{
							name: "platform-worker",
							imageID: image,
							containerID: "containerd://" + "a".repeat(64),
							restartCount: 0,
							state: { running: { startedAt: at(1) } },
						},
					],
				},
			};
			await writeFile(
				nativeFile,
				JSON.stringify({ workers: [deployed, rs, pod], secret: scopedSecret }),
			);
			await writeFile(
				archive,
				[deployed, scopedSecret]
					.map((document) => stringify(document))
					.join("---\n"),
			);
			await writeFile(
				preload,
				`
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const child = process.getBuiltinModule("node:child_process");
const exec = child.execFileSync;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
child.execFileSync = function(command, args, options) {
	if (command !== process.execPath || args[1] !== "network-mounts") return exec(command, args, options);
	const input = JSON.parse(options.input);
	assert.equal(input.primarySha256, hash(readFileSync(process.env.ACK_RENDERED_MANIFEST_FILE)));
	assert.equal(input.peerSha256, hash(readFileSync(process.env.ACK_ATOMIC_PEER_MANIFEST_FILE)));
	assert.equal(input.workers.length, 1);
	assert.equal(input.workers[0].mount.manifestRevision, 1);
	assert.equal(input.workers[0].mount.sourceSha, ${JSON.stringify(old)});
	assert.equal(input.workers[0].mount.files["configuration.mjs"],
		hash(Buffer.from(JSON.parse(readFileSync(process.env.TEST_MOUNTS_NATIVE)).secret.data["configuration.mjs"], "base64")));
	appendFileSync(process.env.TEST_MOUNTS_CALLS, input.direction + "\\n");
	if (process.env.TEST_MOUNTS_DRIFT) appendFileSync(process.env.ACK_RENDERED_MANIFEST_FILE, "# synthetic drift\\n");
	return JSON.stringify({ observedAt: Date.now() });
};
syncBuiltinESMExports();
`,
			);
			const run = (direction, extra = {}) =>
				verify(direction === "upgrade" ? 1 : 0, true, {
					AGENT_INFRA_PRODUCTION_IDENTITY: "service-account",
					ACK_NETWORK_MOUNTS_DIRECTION: direction,
					TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
					NODE_OPTIONS: "--import=" + preload,
					TEST_MOUNTS_NATIVE: nativeFile,
					TEST_MOUNTS_ARCHIVE: archive,
					TEST_MOUNTS_CALLS: calls,
					...extra,
				});
			for (const direction of ["upgrade", "atomic-recovery", "rollback"]) {
				const admitted = run(direction);
				assert.equal(admitted.status, 0, admitted.stderr);
			}
			assert.equal(
				await readFile(calls, "utf8"),
				"upgrade\natomic-recovery\nrollback\n",
			);
			const originalNative = await readFile(nativeFile);
			const renamedDeployment = structuredClone(deployed);
			renamedDeployment.metadata.name = "fixture-other-deployment";
			const renamedOwner = structuredClone(rs);
			renamedOwner.metadata.ownerReferences[0].name =
				renamedDeployment.metadata.name;
			await writeFile(
				nativeFile,
				JSON.stringify({
					workers: [renamedDeployment, renamedOwner, pod],
					secret: scopedSecret,
				}),
			);
			try {
				const before = await readFile(calls, "utf8");
				for (const direction of ["upgrade", "atomic-recovery", "rollback"]) {
					const rejected = run(direction);
					assert.equal(rejected.status, 2, direction);
					assert.equal(
						JSON.parse(rejected.stderr).code,
						"ACS_WORKER_MOUNT_UNPROVEN",
						direction,
					);
				}
				assert.equal(await readFile(calls, "utf8"), before);
			} finally {
				await writeFile(nativeFile, originalNative);
			}
			const before = await readFile(paths[1].chart);
			try {
				const drifted = run("upgrade", { TEST_MOUNTS_DRIFT: "1" });
				assert.equal(
					JSON.parse(drifted.stderr).code,
					"ACS_WORKER_MOUNT_UNPROVEN",
				);
			} finally {
				await writeFile(paths[1].chart, before);
			}
		},
	);

	for (const tree of ["", "0".repeat(40)]) {
		assert.equal(
			JSON.parse(
				ordinary({ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree }).stderr,
			).code,
			"DEPLOY_EXECUTOR_SOURCE_INVALID",
		);
	}
	for (const app of ["", verifier]) {
		assert.equal(
			JSON.parse(ordinary({ AGENT_INFRA_SOURCE_WORKTREE: app }).stderr).stage,
			"selected-app",
		);
	}
	assert.equal(
		JSON.parse(ordinary({ TEST_HISTORY_UNKNOWN: "1" }).stderr).stage,
		"publication-source",
	);
	await writeFile(paths[0].chart, manifest(old, rendered, published));
	assert.equal(JSON.parse(ordinary().stderr).stage, "publication-companion");
	await writeFile(paths[0].chart, manifest(old, rendered));
	assert.equal(
		JSON.parse(ordinary({ TEST_WRONG_DIGEST: "1" }).stderr).stage,
		"publication-source",
	);
	// Selecting an immutable image whose caller is unknown cannot let it
	// attest itself after the executor's Worker source drifts.
	const executorPolicy = join(
		verifier,
		"apps/platform-worker/src/kubernetes-runtime-policy.ts",
	);
	const callerSource = await readFile(executorPolicy, "utf8");
	await writeFile(
		executorPolicy,
		callerSource.replace(
			"workerSelector: policy.workerSelector,",
			"workerSelector: policy.platformApiSelector,",
		),
	);
	commit();
	const unreviewedApp = verify(1, true, {
		AGENT_INFRA_RELEASE_FILE: currentReleaseFile,
		AGENT_INFRA_SOURCE_WORKTREE: selectedApp,
		TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
		TEST_RENDERER_AVAILABLE: "1",
	});
	assert.equal(unreviewedApp.status, 2, unreviewedApp.stdout);
	assert.equal(JSON.parse(unreviewedApp.stderr).stage, "worker-mapping");
	await assert.rejects(readFile(dockerLog), { code: "ENOENT" });
	await t.test(
		"probe assemble proves the frozen App and historical Worker against a newer executor",
		async () => {
			await writeFile(executorPolicy, callerSource + "\n// unrelated edit\n");
			commit();
			const world = cluster();
			const historical = parseAllDocuments(manifest(old, rendered, false)).map(
				(doc) => doc.toJS(),
			);
			const worker = historical.find(
				(doc) =>
					doc.kind === "Deployment" &&
					doc.metadata.name === "agent-infra-worker",
			);
			const secret = historical.find((doc) => doc.kind === "Secret");
			world.state.workers = [worker];
			world.state.workerSecret = {
				metadata: {
					name: secret.metadata.name,
					namespace,
					resourceVersion: "51",
				},
				data: {
					"configuration.mjs": Buffer.from(
						secret.stringData["configuration.mjs"],
					).toString("base64"),
				},
			};
			const replies = join(directory, "probe-replies.json");
			const syncReplies = async (reads) =>
				writeFile(
					replies,
					JSON.stringify(
						Object.fromEntries(
							reads.map((args) => [JSON.stringify(args), world.kubectl(args)]),
						),
					),
				);
			const reads = [
				["get", "namespace", namespace, "-o", "json"],
				["get", "namespace", "kube-system", "-o", "json"],
				["get", "secret", secret.metadata.name, "-o", "json"],
				["get", "nodes", "-o", "json"],
				[
					"get",
					"statefulsets,deployments,jobs",
					"-l",
					"agent-infra.agora.io/agent",
					"-o",
					"json",
				],
				[
					"get",
					"pods,deployments,replicasets",
					"-l",
					"app.kubernetes.io/component=platform-worker",
					"-o",
					"json",
				],
				[
					"get",
					"pods,statefulsets",
					"-l",
					"agent-infra.agora.io/sandbox-id",
					"-o",
					"json",
				],
			];
			await syncReplies(reads);
			const dir = join(directory, "probe");
			const run = (command, extra = {}) =>
				spawnSync(
					process.execPath,
					[join(verifier, probe), command, "--dir", dir, "--run-id", "abc123"],
					{
						encoding: "utf8",
						env: {
							...process.env,
							PATH: bin + ":" + process.env.PATH,
							KUBECTL_BIN: join(bin, "kubectl"),
							ACK_NAMESPACE: namespace,
							ACK_CLUSTER_ID: "c0ffee0000",
							NP_PROBE_IMAGE:
								"registry.example.test/probe/node@sha256:" + "a".repeat(64),
							ACK_BOOTSTRAP_INPUTS_FILE: "",
							ACK_RENDERED_MANIFEST_FILE: paths[1].chart,
							ACK_ATOMIC_PEER_MANIFEST_FILE: paths[0].chart,
							GITHUB_WORKSPACE: verifier,
							AGENT_INFRA_SOURCE_WORKTREE: selectedApp,
							AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: git("write-tree"),
							AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: scopeFile,
							AGENT_INFRA_RELEASE_FILE: currentReleaseFile,
							TEST_VALUES: valuesFile,
							TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
							TEST_PROBE_REPLIES: replies,
							TEST_DOCKER_LOG: dockerLog,
							...extra,
						},
					},
				);
			const planned = run("render");
			assert.equal(planned.status, 0, planned.stderr);
			let tick = Date.now() - 3_600_000;
			for (const entry of loadRun(dir).nodes) {
				const apply = async (name) =>
					world.apply(
						parse(
							await readFile(
								join(dir, "manifests", `n${entry.index}`, name),
								"utf8",
							),
						),
					);
				for (const name of [
					"target.deployment.yaml",
					"source-worker.pod.yaml",
					"source-other.pod.yaml",
					"policy-original.yaml",
				])
					await apply(name);
				for (const step of ["allow", "nonWorker", "deny", "recovery"]) {
					if (step === "deny") {
						world.kubectl(["delete", "networkpolicy", entry.names.original]);
						await apply("policy-deny.yaml");
					}
					if (step === "recovery") {
						world.kubectl(["delete", "networkpolicy", entry.names.deny]);
						await apply("policy-original.yaml");
					}
					await recordProbeStepV1({
						dir,
						index: entry.index,
						step,
						namespace,
						kubectl: world.kubectl,
						exec: world.exec,
						sleep: async () => {},
						now: () => (tick += 1000),
						intervalMs: 1,
					});
				}
			}
			const assembleReads = [
				...reads,
				...["pods", "replicasets", "deployments", "networkpolicies"].map(
					(kind) => [
						"get",
						kind,
						"-l",
						`${probeLabelKeysV1.run}=abc123`,
						"-o",
						"json",
					],
				),
			];
			await syncReplies(assembleReads);
			const evidenceFile = join(dir, "evidence.json");
			const rejects = async (extra, code) => {
				const result = run("assemble", extra);
				assert.equal(result.status, 2, result.stdout);
				assert.deepEqual(JSON.parse(result.stderr), {
					status: "failed",
					scope: "networkpolicy-probe",
					code,
				});
				await assert.rejects(readFile(evidenceFile), { code: "ENOENT" });
			};
			await rejects(
				{
					AGENT_INFRA_RELEASE_FILE: "",
					AGENT_INFRA_SOURCE_WORKTREE: "",
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "",
					AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: "",
				},
				"DEPLOY_EXECUTOR_SOURCE_INVALID",
			);
			await rejects(
				{ AGENT_INFRA_SOURCE_WORKTREE: "" },
				"ACS_WORKER_SOURCE_UNPROVEN",
			);
			await rejects(
				{ AGENT_INFRA_SOURCE_WORKTREE: verifier },
				"ACS_WORKER_SOURCE_UNPROVEN",
			);
			await rejects(
				{ AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "0".repeat(40) },
				"DEPLOY_EXECUTOR_SOURCE_INVALID",
			);
			await rejects(
				{ TEST_WRONG_DIGEST: "1" },
				"WORKER_CONFIGURATION_UNVERIFIABLE",
			);
			await rejects(
				{ TEST_HISTORY_UNKNOWN: "1" },
				"ACS_WORKER_SOURCE_UNPROVEN",
			);

			const originalSource = world.state.workerSecret;
			world.state.workers = [activeWorker];
			world.state.workerSecret = structuredClone(activeSecret);
			world.state.workerSecret.data[companion] = Buffer.from(
				"fixture companion mismatch",
			).toString("base64");
			await syncReplies(assembleReads);
			await rejects({}, "ACS_WORKER_SOURCE_UNPROVEN");
			world.state.workers = [worker];
			world.state.workerSecret = originalSource;
			await syncReplies(assembleReads);

			const assembled = run("assemble");
			assert.equal(assembled.status, 0, assembled.stderr);
			assert.equal(JSON.parse(assembled.stdout).gate, "passed");
			const checked = verify(1, true, {
				AGENT_INFRA_SOURCE_WORKTREE: selectedApp,
				AGENT_INFRA_RELEASE_FILE: currentReleaseFile,
				ACK_NETWORKPOLICY_EVIDENCE_FILE: evidenceFile,
				TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
				TEST_PROBE_REPLIES: replies,
			});
			assert.equal(checked.status, 0, checked.stderr);
			assert.deepEqual(JSON.parse(checked.stdout).requiredComputes.sort(), [
				"acs",
				"eci",
			]);
		},
	);
	await writeFile(executorPolicy, callerSource);
	commit();
	const overriddenWorker = JSON.parse(
		verify(1, true, {
			TEST_ACTIVE_WORKER: "1",
			TEST_WORKER_COMMAND: "1",
			TEST_HISTORY_NAMESPACE: "agent-infra-helm-history",
		}).stderr,
	);
	assert.equal(overriddenWorker.code, "ACS_WORKER_SOURCE_UNPROVEN");
	assert.equal(overriddenWorker.stage, "worker-source");
	for (const helmHistoryNamespace of ["kube-system", "", null]) {
		await writeFile(
			scopeFile,
			JSON.stringify({
				release: namespace,
				namespace,
				revisions: [2, 1],
				helmHistoryNamespace,
			}),
		);
		assert.equal(
			JSON.parse(verify(0, true).stderr).code,
			"WORKER_CONFIGURATION_UNVERIFIABLE",
		);
	}
	await writeFile(
		scopeFile,
		JSON.stringify({ release: namespace, namespace, revisions: [2, 1] }),
	);
	for (const extra of [
		{ TEST_HISTORY_DENIED: "1" },
		{ TEST_HISTORY_UNKNOWN: "1" },
	])
		assert.equal(
			JSON.parse(verify(0, true, extra).stderr).code,
			"WORKER_CONFIGURATION_UNVERIFIABLE",
		);
	const wrongDigest = JSON.parse(
		verify(0, true, { TEST_WRONG_DIGEST: "1" }).stderr,
	);
	assert.equal(wrongDigest.code, "WORKER_CONFIGURATION_UNVERIFIABLE");
	assert.equal(wrongDigest.stage, "publication-source");
	await writeFile(paths[0].chart, manifest(old, rendered, published));
	assert.equal(
		JSON.parse(verify(0, true).stderr).code,
		"WORKER_CONFIGURATION_UNVERIFIABLE",
	);
	for (const code of [null, olderCompanion + "\n// changed bytes\n"]) {
		await writeFile(paths[0].chart, manifest(old, rendered, code));
		const refusal = JSON.parse(verify(0, true).stderr);
		assert.equal(refusal.code, "WORKER_CONFIGURATION_UNVERIFIABLE");
		assert.equal(refusal.stage, "publication-companion");
	}
	await writeFile(paths[0].chart, manifest(old, rendered));
	values[0].images.worker = ref(current);
	await writeFile(valuesFile, JSON.stringify(values));
	assert.equal(
		JSON.parse(verify(0, true).stderr).code,
		"WORKER_CONFIGURATION_UNVERIFIABLE",
	);
	values[0].images.worker = ref(old);
	await writeFile(valuesFile, JSON.stringify(values));
	const adapter = join(
		verifier,
		"apps/platform-worker/src/kubernetes-runtime-policy.ts",
	);
	const changedMappings = [];
	for (const [path, before, after] of [
		[
			adapter,
			"workerSelector: policy.workerSelector,",
			"workerSelector: policy.platformApiSelector,",
		],
		[
			join(verifier, "apps/platform-worker/src/multi-service-runtime.ts"),
			"policy.workspaceSnapshotEgress,",
			"false,",
		],
		[
			join(verifier, "apps/platform-worker/src/workload-runtime.ts"),
			"snapshotProjections.get(state) ?? options.workspaceSnapshotProjection,",
			"undefined,",
		],
		[
			join(verifier, "apps/platform-worker/src/deployment-entry.ts"),
			"return (await prepare(signal)).workload;",
			"const workload = (await prepare(signal)).workload;\n\treturn { ...workload, policy: { ...workload.policy, modelEgress: [] } };",
		],
		[
			join(verifier, "apps/platform-worker/src/workload-runtime.ts"),
			[
				"(state && snapshotProjections.get(state)) ??",
				"\t\t\t\t(readiness?.archiveReadOnly",
				"\t\t\t\t\t? undefined",
				"\t\t\t\t\t: options.workspaceSnapshotProjection),",
			].join("\n"),
			"undefined,",
		],
		[
			join(verifier, "apps/platform-worker/src/kubernetes-runtime-adapter.ts"),
			'if (!templateBinding || policy.nativeEgress?.mode === "public-web")',
			"if (true)",
		],
		[
			join(verifier, "packages/platform-core/src/index.ts"),
			"\tcompileWorkloadEgressRulesV1,",
			"\tnetworkPolicyVariantsV1 as compileWorkloadEgressRulesV1,",
		],
		[
			join(verifier, "packages/platform-core/package.json"),
			'"import": "./dist/index.mjs"',
			'"import": "./dist/testing.mjs"',
		],
		[
			join(verifier, "packages/platform-core/tsconfig.json"),
			"../contracts/src/pilot/index.ts",
			"../contracts/src/pilot/multi-service.ts",
		],
		[
			join(verifier, "packages/platform-core/tsdown.config.ts"),
			'outDir: "./dist"',
			'outDir: "./other-dist"',
		],
	]) {
		const sourcePath = path.slice(verifier.length + 1);
		const source = await readFile(path, "utf8");
		assert.ok(
			source.includes(before),
			`Missing mutation target in ${sourcePath}`,
		);
		await writeFile(path, source.replace(before, after));
		commit();
		const mappingRenderLog = join(
			directory,
			"renderer-" + changedMappings.length,
		);
		const changedCall = verify(0, true, {
			TEST_RENDERER_AVAILABLE: "1",
			TEST_DOCKER_LOG: mappingRenderLog,
		});
		changedMappings.push({
			source: sourcePath,
			status: changedCall.status,
			stage:
				changedCall.status === 2
					? JSON.parse(changedCall.stderr).stage
					: undefined,
			rendererCalled: existsSync(mappingRenderLog),
		});
		await writeFile(path, source);
	}
	assert.deepEqual(
		changedMappings.map(({ status, stage, rendererCalled }) => [
			status,
			stage,
			rendererCalled,
		]),
		changedMappings.map(() => [2, "worker-mapping", false]),
		JSON.stringify(changedMappings),
	);
	const compiler = join(verifier, policy);
	const compilerSource = await readFile(compiler, "utf8");
	await writeFile(
		compiler,
		compilerSource + "\n// different published library\n",
	);
	commit();
	const equivalentLibrary = verify(0, true, { TEST_RENDERER_AVAILABLE: "1" });
	assert.equal(equivalentLibrary.status, 0, equivalentLibrary.stderr);
	assert.match(await readFile(dockerLog, "utf8"), /called/);
	const changedTemplates = verify(0, true, { TEST_DIFFERENT_TEMPLATES: "1" });
	assert.equal(changedTemplates.status, 2);
	assert.equal(
		JSON.parse(changedTemplates.stderr).code,
		"ACS_WORKER_SOURCE_UNPROVEN",
	);
	assert.equal(JSON.parse(changedTemplates.stderr).stage, "renderer-output");
	const denied = verify(0, true);
	assert.equal(denied.status, 2);
	assert.doesNotMatch(denied.stderr, /private renderer detail/);
	assert.deepEqual(JSON.parse(denied.stderr), {
		status: "failed",
		scope: "networkpolicy-enforcement",
		code: "ACS_WORKER_SOURCE_UNPROVEN",
		stage: "renderer",
		childStatus: 125,
	});
	const killed = JSON.parse(
		verify(0, true, { TEST_RENDERER_SIGNAL: "1" }).stderr,
	);
	assert.equal(killed.stage, "renderer");
	assert.equal(killed.childSignal, "SIGTERM");
	await writeFile(compiler, compilerSource);
	const networkRanges = join(
		verifier,
		"packages/contracts/src/workload/public-network-ranges.ts",
	);
	for (const [source, before, after] of [
		[buildConfig, "./src/deployment-entry.ts", "./src/another-deployment.ts"],
		[networkRanges, "0.0.0.0", "1.0.0.0"],
		[
			join(verifier, policy),
			"function networkPolicySpecV1",
			"/* renderer source drift */ function networkPolicySpecV1",
		],
	]) {
		const content = await readFile(source, "utf8");
		assert.ok(content.includes(before));
		await writeFile(source, content.replace(before, after));
		commit();
		const result = JSON.parse(verify(0, true).stderr);
		assert.equal(result.code, "ACS_WORKER_SOURCE_UNPROVEN");
		assert.equal(
			result.stage,
			source === buildConfig ? "worker-mapping" : "renderer",
		);
		await writeFile(source, content);
	}
});

test("the published frozen App passes the rollout renderer check after mount observation", async (t) => {
	const historicalSha = "52f57b43e0392ea7b3f83c80985d366e7728fec8";
	const revisions = [
		"9bd93116ca254e8368b7b343166cfc07552f4eb5",
		"25a74ac1995a97cde18d89ee9a17421a9a37d3ad",
		"7ec853fc56bdcc80804dd5d7afdce5acac6e71e6",
		"08597e50322c0187359ad148379ad31a660e6ba8",
	];
	const root = join(import.meta.dirname, "..");
	const git = (cwd, ...args) =>
		execFileSync("git", ["--no-replace-objects", ...args], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	if (
		git(root, "rev-parse", "--is-shallow-repository") === "true" &&
		revisions.some(
			(ref) =>
				spawnSync("git", ["cat-file", "-e", ref], { cwd: root }).status !== 0,
		)
	) {
		t.skip("historical source objects missing in a shallow checkout");
		return;
	}
	const directory = await realpath(
		await mkdtemp(join(tmpdir(), "ack-frozen-worker-")),
	);
	t.after(() => rm(directory, { recursive: true, force: true }));
	const app = join(directory, "app");
	const executor = join(directory, "executor");
	const gitObjectDirectory = git(
		root,
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"objects",
	);
	for (const folder of [app, executor]) {
		await mkdir(folder);
		git(folder, "init", "--quiet");
		await writeFile(
			join(folder, ".git/objects/info/alternates"),
			gitObjectDirectory + "\n",
		);
	}
	const [appSha, ...executors] = revisions;
	let sha = appSha;

	const namespace = "agent-infra";
	let digest = "sha256:" + "b".repeat(64);
	const workerImage = () =>
		"registry.example.test/prod/platform-worker@" + digest;
	const releaseFile = join(directory, "release.json");
	const revisionsFile = join(directory, "revisions.json");
	const selectApp = async (selectedSha, selectedDigest) => {
		sha = selectedSha;
		digest = selectedDigest;
		git(app, "checkout", "--quiet", "--detach", sha);
		await writeFile(
			releaseFile,
			JSON.stringify({
				source: {
					repository: "AgoraIO-Extensions/agent-infra",
					sha,
					releaseRun: 1,
					attempt: 1,
				},
				manifests: {
					"platform-amd64": {
						schemaVersion: 1,
						platform: "linux/amd64",
						commitSha: sha,
						images: {
							platformWorker: {
								repository:
									"ghcr.io/agoraio-extensions/agent-infra/platform-worker",
								digest,
							},
						},
					},
				},
			}),
		);
	};
	await selectApp(appSha, digest);
	await writeFile(
		revisionsFile,
		JSON.stringify({ release: namespace, namespace, revisions: [] }),
	);
	const plan = "deploy/release/image-mirror.ts";
	const gate = "deploy/ack/networkpolicy-enforcement.mjs";
	const verifier = [
		gate,
		"deploy/ack/worker-network-source.ts",
		"deploy/ack/preview-agent-admission.ts",
		"deploy/ack/networkpolicy-evidence.ts",
	];
	const configure = async (ref) => {
		git(executor, "checkout", "--quiet", "--force", "--detach", ref);
		for (const file of verifier)
			await copyFile(join(root, file), join(executor, file));
		// Substitute the successful artifact lookup only. The gate still checks the
		// manifest, planned digest, clean Git tree and mapped source of both sides.
		await writeFile(
			join(executor, plan),
			'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[3], ' +
				JSON.stringify(
					JSON.stringify({
						status: "planned",
						sourceSha: sha,
						images: [{ name: "platform-worker", digest }],
					}),
				) +
				");\n",
		);
		git(executor, "add", "--", ...verifier, plan);
	};
	await configure(executors[0]);
	await symlink(join(root, "node_modules"), join(executor, "node_modules"));
	await writeFile(join(executor, ".git/info/exclude"), "/node_modules\n");

	for (const [key, value] of Object.entries({
		ACK_NAMESPACE: namespace,
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_SOURCE_WORKTREE: app,
		AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: revisionsFile,
		GITHUB_WORKSPACE: executor,
		AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: git(executor, "write-tree"),
	})) {
		const previous = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
	const { targetWorkerReleaseMatches, verifyRolloutWorkerRenderersV1 } =
		await import(pathToFileURL(join(executor, gate)).href);
	const projected = networkPolicyDeploymentConfig();
	const worker = parseAllDocuments(renderedEnforcementManifest(namespace))
		.map((document) => document.toJS())
		.find((item) => item?.metadata?.name === "agent-infra-worker");
	worker.spec.template.spec.containers[0].image = workerImage();
	const check = (templates = networkPolicyTemplateDigestsV1(projected)) =>
		verifyRolloutWorkerRenderersV1({
			target: { worker },
			targetMatchesSource: targetWorkerReleaseMatches(workerImage()),
			projected,
			environment: {},
			namespace,
			networkPolicyTemplates: templates,
		});
	for (const ref of executors) {
		await configure(ref);
		process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = git(
			executor,
			"write-tree",
		);
		assert.equal(targetWorkerReleaseMatches(workerImage()), false);
		assert.equal(git(executor, "diff-files", "--name-only"), "");
		assert.equal(
			git(executor, "ls-files", "--others", "--exclude-standard"),
			"",
		);
		await assert.doesNotReject(check, ref);
	}
	await selectApp(historicalSha, "sha256:" + "c".repeat(64));
	await configure(executors.at(-1));
	worker.spec.template.spec.containers[0].image = workerImage();
	process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = git(
		executor,
		"write-tree",
	);
	assert.equal(targetWorkerReleaseMatches(workerImage()), false);
	await assert.doesNotReject(
		check,
		"explicit rollback to the published historical App",
	);

	await selectApp(appSha, "sha256:" + "b".repeat(64));
	await configure(executors.at(-1));
	worker.spec.template.spec.containers[0].image = workerImage();
	process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = git(
		executor,
		"write-tree",
	);
	await assert.rejects(() => check({}), {
		code: "ACS_WORKER_NETWORK_TEMPLATE_MISMATCH",
	});

	const entry = "apps/platform-worker/src/deployment-entry.ts";
	const observer = "apps/platform-worker/src/network-mount-observation.ts";
	const core = "packages/platform-core/src/index.ts";
	const digestModule = "packages/platform-core/src/worker-network-mount.ts";
	for (const [path, before, after] of [
		[
			entry,
			"readNetworkMount: () => {",
			'...({ label: String("mount") }),\nreadNetworkMount: () => {',
		],
		[
			entry,
			"readNetworkMount: () => {",
			'label: String("mount"),\nreadNetworkMount: () => {',
		],
		[
			entry,
			"return observeAssembledWorkerNetworkMount(",
			"return\nobserveAssembledWorkerNetworkMount(",
		],
		[
			entry,
			"readNetworkMount: () => {",
			"readNetworkMount: () => {\nrecordReadback();",
		],
		[
			entry,
			"...egress } = workload.policy;",
			"...egress } = workload.policy;\nconst alias = egress; alias.modelEgress = [];",
		],
		[
			entry,
			"routeSelector: workload.policy.routeSelector,",
			"routeSelector: workload.policy.workerSelector,",
		],
		[
			observer,
			"networkPolicyTemplateDigestsV1(config)",
			"networkPolicyTemplateDigestsV1({ ...config, workspaceSnapshotProjection: false })",
		],
		[
			observer,
			"const ids = new Set<string>();",
			"const ids = new Set<string>();\nrecordReadback();",
		],
		[
			core,
			"workerNetworkMountFiles,",
			"workerNetworkMountFiles as mountFiles,",
		],
		[
			digestModule,
			'import { createHash } from "node:crypto";',
			'import { createHash } from "node:crypto";\nrecordReadback();',
		],
	]) {
		const file = join(executor, path);
		const source = await readFile(file, "utf8");
		assert.ok(source.includes(before), path);
		await writeFile(file, source.replace(before, after));
		git(executor, "add", "--", path);
		process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = git(
			executor,
			"write-tree",
		);
		await assert.rejects(
			check,
			(error) =>
				error.code === "ACS_WORKER_SOURCE_UNPROVEN" &&
				error.facts.stage === "worker-mapping",
			path,
		);
		await writeFile(file, source);
		git(executor, "add", "--", path);
	}
});

test("a headless executor archive must match the real release checkout and its own files", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "ack-worker-release-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const archive = join(directory, "archive");
	const target = join(directory, "release");
	const root = join(import.meta.dirname, "..");
	const gatePath = "deploy/ack/networkpolicy-enforcement.mjs";
	await mkdir(join(target, "deploy/ack/chart/files"), { recursive: true });
	await copyFile(join(root, gatePath), join(target, gatePath));
	const evidencePath = "deploy/ack/networkpolicy-evidence.ts";
	await copyFile(join(root, evidencePath), join(target, evidencePath));
	for (const name of [
		"worker-network-fields.mjs",
		"worker-network-assertion.mjs",
		"template-publication.mjs",
		"template-publication-bootstrap.mjs",
	]) {
		const path = join("deploy/ack/chart/files", name);
		await copyFile(join(root, path), join(target, path));
	}
	for (const path of [
		"node_modules",
		"packages",
		"deploy/ack/worker-network-source.ts",
		"deploy/ack/active-codex-trial.ts",
		"deploy/ack/preview-agent-admission.ts",
		"deploy/ack/private-input.ts",
		"deploy/ack/postgres-hba.ts",
		"deploy/ack/file-storage-secret.ts",
		"deploy/ack/configuration-mount.ts",
		"deploy/ack/configuration-source-preflight.ts",
	])
		await symlink(join(root, path), join(target, path));
	await writeFile(join(target, "tracked"), "release\n");
	await cp(target, archive, { recursive: true, verbatimSymlinks: true });
	const git = (cwd, ...args) =>
		execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	for (const folder of [archive, target]) {
		git(folder, "init", "-q");
		git(folder, "add", "--force", "--all");
	}
	const commit = (...args) =>
		git(
			target,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			"test release",
			...args,
		);
	commit();
	const sha = git(target, "rev-parse", "HEAD");
	const tree = git(archive, "write-tree");
	assert.equal(tree, git(target, "rev-parse", "HEAD^{tree}"));
	assert.notEqual(
		spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: archive })
			.status,
		0,
	);
	const digest = "sha256:" + "b".repeat(64);
	const worker = {
		repository: "ghcr.io/agoraio-extensions/agent-infra/platform-worker",
		digest,
	};
	const releaseFile = join(directory, "release.json");
	await writeFile(
		releaseFile,
		JSON.stringify({
			source: {
				repository: "AgoraIO-Extensions/agent-infra",
				sha,
				releaseRun: 1,
				attempt: 1,
			},
			manifests: {
				"platform-amd64": {
					schemaVersion: 1,
					platform: "linux/amd64",
					commitSha: sha,
					images: { platformWorker: worker },
				},
			},
		}),
	);
	for (const [key, value] of Object.entries({
		AGENT_INFRA_RELEASE_FILE: releaseFile,
		AGENT_INFRA_SOURCE_WORKTREE: target,
		AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: tree,
		GITHUB_WORKSPACE: archive,
		GITHUB_SHA: sha,
	})) {
		const before = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (before === undefined) delete process.env[key];
			else process.env[key] = before;
		});
	}
	const { targetWorkerReleaseMatches } = await import(
		pathToFileURL(join(archive, gatePath)).href
	);
	const matches = () =>
		targetWorkerReleaseMatches(
			"harbor.example.test/prod/platform-worker@" + digest,
		);
	assert.equal(matches(), true);
	delete process.env.AGENT_INFRA_SOURCE_WORKTREE;
	assert.equal(matches(), false);
	process.env.AGENT_INFRA_SOURCE_WORKTREE = target;
	process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = "c".repeat(40);
	assert.equal(matches(), false);
	process.env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE = tree;
	process.env.GITHUB_WORKSPACE = target;
	assert.equal(matches(), false);
	process.env.GITHUB_WORKSPACE = archive;
	await writeFile(join(archive, "extra-source"), "untracked");
	assert.equal(matches(), false);
	await rm(join(archive, "extra-source"));
	await writeFile(join(archive, "tracked"), "archive drift");
	assert.equal(matches(), false);
	git(archive, "add", "tracked");
	assert.equal(matches(), false);
	await writeFile(join(archive, "tracked"), "release\n");
	git(archive, "add", "tracked");
	await writeFile(join(target, "tracked"), "checkout drift");
	assert.equal(matches(), false);
	git(target, "restore", "tracked");
	assert.equal(matches(), true);
	commit("--allow-empty");
	assert.equal(matches(), false);
});

test("formal ACK entries run the gate before reading inputs or creating template Pods", async () => {
	const gate = "deploy/ack/networkpolicy-enforcement.mjs";
	const preflight = await readFile(
		join(import.meta.dirname, "../deploy/ack/preflight.sh"),
		"utf8",
	);
	assert(preflight.indexOf(gate) > preflight.indexOf("helm template"));
	assert(preflight.indexOf(gate) < preflight.indexOf("bootstrap-inputs.ts"));
	const redeploy = await readFile(
		join(import.meta.dirname, "../deploy/ack/redeploy.sh"),
		"utf8",
	);
	const body = redeploy.slice(
		redeploy.indexOf("template_preflight() {"),
		redeploy.indexOf("\n}\n", redeploy.indexOf("template_preflight() {")),
	);
	assert(body.includes(gate));
	assert(body.indexOf("prepare-template-preflight.ts") < body.indexOf(gate));
	assert(
		body.indexOf("prepare-template-preflight.ts") <
			body.indexOf("template-network-capability.json"),
	);
	assert(body.indexOf(gate) < body.indexOf("template-model-preflight.mjs"));
	assert(redeploy.indexOf('"$repo_root/deploy/ack/preflight.sh"') > 0);
});

test("a real chart with arm64 Agents and default amd64 Sessions fails arm64-only evidence (round 2 MUST-1)", () => {
	const rendered = spawnSync(
		"helm",
		[
			"template",
			"agent-infra",
			join(import.meta.dirname, "../deploy/ack/chart"),
			"--namespace",
			"agent-infra",
			"--kube-version",
			"1.36.0",
			"--set",
			"agentWorkloadScheduling.enabled=true",
			"--set",
			"agentWorkloadScheduling.architecture=arm64",
			"--set",
			"agentWorkloadScheduling.legacyUnplaced=reject",
			"--set",
			"sessionRuntimeScheduling.enabled=true",
		],
		{ encoding: "utf8" },
	);
	assert.equal(rendered.status, 0, rendered.stderr);
	const f = fixture();
	f.evidence.placement.architecture = "arm64";
	f.evidence.placement.selectorSha256 = placementSelectorSha256V1("arm64");
	f.renderedManifest = rendered.stdout;
	rejects(f, "SESSION_PLACEMENT_MISMATCH");
});

// ---- #4385 review MUST 2: probe Pods are judged against the instantiated policy ----
const extraProbe = (f, variant, node = "j") => {
	const base = f.evidence.probes[1];
	const probe = structuredClone(base);
	probe.policy = {
		...base.policy,
		...probePolicyEvidence(f.deploymentConfig, variant),
	};
	f.evidence.probes.push({
		...probe,
		destination: {
			...probe.destination,
			pod: `x-${node}-0`,
			uid: uid(60),
			nodeName: `virtual-kubelet-cn-hangzhou-${node}`,
			controller: { kind: "StatefulSet", name: "agent-p2", uid: uid(14) },
		},
	});
	return f.evidence.probes.at(-1);
};
const inconsistent = (name, mutate, variant = "multi-service-entry") =>
	test(`fails closed on ${name}`, () => {
		const f = fixture();
		const probe =
			variant === "multi-service-entry"
				? f.evidence.probes[1]
				: extraProbe(f, variant);
		mutate(probe.policy.podLabels);
		rejects(f, "PROBE_LABELS_INCONSISTENT");
	});
const serviceLabel = "agent-infra.agora.io/service";
inconsistent(
	"a multi-service target that lacks the service label",
	(labels) => {
		delete labels.target[serviceLabel];
	},
);
inconsistent("a multi-service target with another service value", (labels) => {
	labels.target[serviceLabel] = "other-svc";
});
inconsistent(
	"a multi-service target not carrying the probe agent label",
	(labels) => {
		labels.target = { [serviceLabel]: "probe-svc" };
	},
);
inconsistent(
	"a multi-service allowed source that is not a sibling of the target",
	(labels) => {
		labels.workerSource = { "np-probe/source": "worker" };
	},
);
inconsistent(
	"a multi-service non-allowed source that is a sibling of the target",
	(labels) => {
		labels.nonWorkerSource = { [probeAgentKey]: "probe-a" };
	},
);
test("a migration probe is rejected even with fully correct labels: its policy admits no source (R2-M2)", () => {
	const f = fixture();
	const probe = extraProbe(f, "multi-service-migration");
	assert.equal(probe.policy.podLabels.target[serviceLabel], "migration");
	rejects(f, "PROBE_VARIANT_NO_INGRESS");
	// The same shape on a variant that does admit a sibling source is accepted.
	const g = fixture();
	extraProbe(g, "multi-service-service");
	assert.equal(run(g).status, "passed");
});

// ---- #4385 review MUST 3: protected networks are bound into every digest ----
const nativeEgress = (platformDatabase) => ({
	destinations: [{ destination: { ip: "8.8.8.8" }, port: 443 }],
	protectedNetworks: {
		platformDatabase: [platformDatabase],
		connectionDatabase: ["10.1.0.0/24"],
		kubernetesApi: ["9.9.9.9"],
		sandboxPodNetworks: ["10.2.0.0/16"],
	},
});
const withNative = (f) => {
	f.deploymentConfig.egress.nativeEgress = nativeEgress("10.0.0.0/24");
	f.evidence.probes.forEach((probe) => {
		probe.policy.podLabels = probePolicyEvidence(
			f.deploymentConfig,
			probe.policy.variant,
		).podLabels;
	});
	resign(f);
};
test("evidence with native egress passes and lists the no-native forms", () => {
	const f = fixture();
	withNative(f);
	const summary = run(f);
	assert.equal(summary.status, "passed");
	assert(
		Object.hasOwn(summary.networkPolicyTemplates, "self-managed+no-native"),
	);
});
test("fails closed when only the protected networks change", () => {
	const f = fixture();
	withNative(f);
	const before = networkPolicyTemplateDigestsV1(f.deploymentConfig);
	f.deploymentConfig.egress.nativeEgress = nativeEgress("10.5.0.0/16");
	// The effective specs are byte-identical; the protected input is what changed.
	assert.deepEqual(
		networkPolicySpecV1({
			variant: "self-managed",
			config: f.deploymentConfig,
		}),
		networkPolicySpecV1({
			variant: "self-managed",
			config: {
				...f.deploymentConfig,
				egress: {
					...f.deploymentConfig.egress,
					nativeEgress: nativeEgress("10.0.0.0/24"),
				},
			},
		}),
	);
	assert.notDeepEqual(
		networkPolicyTemplateDigestsV1(f.deploymentConfig),
		before,
	);
	rejects(f, "NETWORKPOLICY_TEMPLATE_MISMATCH");
	// Templates re-signed but the probe policy digest left old: the probe is rejected.
	f.evidence.networkPolicy.templateSha256 = networkPolicyTemplateDigestsV1(
		f.deploymentConfig,
	);
	rejects(f, "PROBE_POLICY_MISMATCH");
	resign(f);
	assert.equal(run(f).status, "passed");
});

// ---- #4385 review MUST 4: Agents without a template binding have their own forms ----
test("fails closed when evidence omits the no-native forms of a native deployment", () => {
	const f = fixture();
	withNative(f);
	for (const variant of Object.keys(f.evidence.networkPolicy.templateSha256))
		if (variant.endsWith("+no-native"))
			delete f.evidence.networkPolicy.templateSha256[variant];
	rejects(f, "NETWORKPOLICY_TEMPLATE_MISMATCH");
});
test("a probe for the no-native form is accepted and its digest is checked", () => {
	const f = fixture();
	withNative(f);
	f.evidence.probes[0].policy = {
		...f.evidence.probes[0].policy,
		...probePolicyEvidence(f.deploymentConfig, "self-managed+no-native", 3003),
	};
	assert.equal(run(f).status, "passed");
	f.evidence.probes[0].policy.instantiatedSha256 = "0".repeat(64);
	rejects(f, "PROBE_POLICY_MISMATCH");
});
test("a no-native form is not offered by a deployment without native egress", () => {
	const f = fixture();
	f.evidence.probes[0].policy = {
		...f.evidence.probes[0].policy,
		...probePolicyEvidence(f.deploymentConfig, "self-managed+no-native", 3003),
	};
	rejects(f, "PROBE_POLICY_MISMATCH");
});

// ---- #4385 round 2: the Worker's final network configuration ----
const configurationModule = (config) =>
	workerConfigurationSource(config).replace(
		"policy: {",
		"policy: { runtimeAuth: {},",
	);
const envEntry = (name, value) => ({ name, value });
const digestsFor = async (directory, source, workerEnvironment = []) => {
	const inputs = await workerConfigurationInputs(directory, source, {
		workerEnvironment,
	});
	const { config } = await deriveNetworkPolicyDeploymentConfigV1({
		...inputs,
		namespace: "agent-infra",
	});
	return networkPolicyTemplateDigestsV1(config);
};

test("the derived configuration follows the Worker's file exchange and gateway environment (R2-M1)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ack-np-effective-"));
	const source = configurationModule(networkPolicyDeploymentConfig());
	const exchange = (ip) => [
		envEntry(
			"PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN",
			"https://files.example.test",
		),
		envEntry("PLATFORM_WORKER_FILE_EXCHANGE_EGRESS", JSON.stringify({ ip })),
	];
	const plain = await digestsFor(directory, source);
	const seven = await digestsFor(directory, source, exchange("198.51.100.7"));
	const eight = await digestsFor(directory, source, exchange("198.51.100.8"));
	// Same module bytes; only the rendered Worker environment changes.
	assert.notDeepEqual(plain, seven);
	assert.notDeepEqual(seven, eight);
	// Module-level gateway port, with the release name from the environment.
	const gateway = (port) =>
		digestsFor(
			directory,
			`${source}export const nativeMetadataGateway = { port: ${port} };\n`,
			[
				envEntry("PLATFORM_WORKER_NAMESPACE", "agent-infra"),
				envEntry("PLATFORM_WORKER_RELEASE_NAME", "agent-infra-ack"),
			],
		);
	assert.notDeepEqual(await gateway(3005), await gateway(3006));
	assert.notDeepEqual(await gateway(3005), plain);
	// The ACK chart's namespace fieldRef resolves to the deployment namespace.
	const viaFieldRef = await workerConfigurationInputs(directory, source, {
		workerEnvironment: [
			{
				name: "PLATFORM_WORKER_NAMESPACE",
				valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } },
			},
		],
	});
	await deriveNetworkPolicyDeploymentConfigV1({
		...viaFieldRef,
		namespace: "agent-infra",
	});
	// Anything the preflight cannot read from the render, or the Worker rejects, is refused.
	for (const workerEnvironment of [
		[
			{
				name: "PLATFORM_WORKER_FILE_EXCHANGE_EGRESS",
				valueFrom: { secretKeyRef: { name: "x", key: "y" } },
			},
		],
		[
			envEntry(
				"PLATFORM_WORKER_FILE_EXCHANGE_EGRESS",
				JSON.stringify({ ip: "198.51.100.7" }),
			),
		],
		[envEntry("PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ENABLED", "true")],
	]) {
		const inputs = await workerConfigurationInputs(directory, source, {
			workerEnvironment,
		});
		await assert.rejects(
			deriveNetworkPolicyDeploymentConfigV1({
				...inputs,
				namespace: "agent-infra",
			}),
			(error) =>
				[
					"WORKER_CONFIGURATION_UNVERIFIABLE",
					"NETWORKPOLICY_CONFIG_INVALID",
				].includes(error.code),
		);
	}
});

// ---- #4385 round 3: module evaluation environment (R3-1) ----
test("the module is evaluated with the Worker's rendered network environment (R3-1)", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ack-np-moduleenv-"));
	const source = `${configurationModule(networkPolicyDeploymentConfig())}export const nativeMetadataGateway = { port: Number(process.env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT ?? "3004") };\n`;
	const port = (value) => [
		envEntry("PLATFORM_WORKER_NAMESPACE", "agent-infra"),
		envEntry("PLATFORM_WORKER_RELEASE_NAME", "agent-infra-ack"),
		envEntry("PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT", value),
	];
	const p3004 = await digestsFor(directory, source, port("3004"));
	const p3005 = await digestsFor(directory, source, port("3005"));
	assert.notDeepEqual(p3004, p3005);
	// Static module (no environment read) is unaffected by the isolation.
	await digestsFor(
		directory,
		configurationModule(networkPolicyDeploymentConfig()),
	);
	// An environment read the preflight cannot reproduce is refused, not evaluated as unset.
	for (const read of [
		"process.env.HOME",
		"process.env.SECRET_TOKEN",
		"Object.keys(process.env)",
		// Reflective reads, and writes/deletes/redefinitions (even if the module
		// catches the error), cannot be reproduced by the final merge (#4385 round 4).
		'Object.getOwnPropertyDescriptor(process.env, "PLATFORM_WORKER_WECOM_ENABLED")?.value',
		'Reflect.get(process.env, "PLATFORM_WORKER_WECOM_ENABLED")',
		'(process.env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT = "3005")',
		"(delete process.env.PLATFORM_WORKER_NAMESPACE)",
		'Object.defineProperty(process.env, "PLATFORM_WORKER_NAMESPACE", { value: "x" })',
		'(() => { try { process.env.PLATFORM_WORKER_NAMESPACE = "x"; } catch {} })()',
		"(() => { try { return process.env.HOME; } catch {} })()",
	]) {
		const inputs = await workerConfigurationInputs(
			directory,
			`${configurationModule(networkPolicyDeploymentConfig())}export const probe = ${read};\n`,
		);
		await assert.rejects(
			deriveNetworkPolicyDeploymentConfigV1({
				...inputs,
				namespace: "agent-infra",
			}),
			(error) => error.code === "WORKER_CONFIGURATION_UNVERIFIABLE",
		);
	}
});

// ---- #4385 round 2: loading deployment code must not reach the network (R2-N1) ----
test("the module loader reaches no listener over any network API", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ack-np-network-"));
	let connections = 0;
	const server = createServer((socket) => {
		connections++;
		socket.destroy();
	});
	let datagrams = 0;
	const { createSocket } = await import("node:dgram");
	const udp = createSocket("udp4");
	udp.on("message", () => datagrams++);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const udpPort = udp.address().port;
	const attempts = `
import net from "node:net";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import http2 from "node:http2";
import dgram from "node:dgram";
const attempt = async (run) => { try { await run(); } catch {} };
await attempt(() => net.connect(${port}, "127.0.0.1"));
await attempt(() => net.createConnection({ port: ${port}, host: "127.0.0.1" }));
await attempt(() => new net.Socket().connect(${port}, "127.0.0.1"));
await attempt(() => http.get("http://127.0.0.1:${port}/").on("error", () => {}));
await attempt(() => https.get("https://127.0.0.1:${port}/").on("error", () => {}));
await attempt(() => tls.connect(${port}, "127.0.0.1").on("error", () => {}));
await attempt(() => http2.connect("http://127.0.0.1:${port}/").on("error", () => {}));
await attempt(() => fetch("http://127.0.0.1:${port}/"));
await attempt(() => new WebSocket("ws://127.0.0.1:${port}/"));
await attempt(() => dgram.createSocket("udp4").send("x", ${udpPort}, "127.0.0.1"));
await attempt(() => new dgram.Socket("udp4").send("x", ${udpPort}, "127.0.0.1"));
await attempt(() => new (Object.getPrototypeOf(dgram.createSocket).constructor)("return 0"));
await attempt(() => {
	// Native handle path (#4385 round 3): bypasses the JS send/bind methods.
	const handle = dgram.createSocket("udp4")._handle;
	handle.bind("127.0.0.1", 0, 0);
	handle.send({ length: 1 }, [Buffer.from("x")], 1, ${udpPort}, "127.0.0.1", false);
});
await new Promise((resolve) => setTimeout(resolve, 200));
`;
	// Positive control: the same module still yields its configuration.
	const config = networkPolicyDeploymentConfig();
	const accepted = await workerConfigurationInputs(
		directory,
		`${attempts}${workerConfigurationSource(config)}`,
	);
	const derived = await deriveNetworkPolicyDeploymentConfigV1({
		...accepted,
		namespace: "agent-infra",
	});
	assert.deepEqual(
		networkPolicyTemplateDigestsV1(derived.config),
		networkPolicyTemplateDigestsV1(config),
	);
	await new Promise((resolve) => setTimeout(resolve, 300));
	server.close();
	udp.close();
	assert.equal(connections, 0);
	assert.equal(datagrams, 0);
});

test("mixed compute needs a matching proof on every node; ECI evidence cannot authorize ACS", () => {
	const f = fixture();
	const computes = { agent: "acs", session: "eci" };
	f.renderedManifest = render({
		architecture: "amd64",
		legacyUnplaced: "reject",
		compute: "acs",
	});
	rejects(f, "COMPUTE_PLACEMENT_MISMATCH");
	f.evidence.placement.computes = computes;
	f.evidence.placement.selectorSha256 = placementSelectorSha256V1(
		"amd64",
		computes,
	);
	f.evidence.enforcer.runtime = "mixed";
	for (const probe of f.evidence.probes)
		Object.assign(probe.destination, {
			compute: "eci",
			instanceId: "eci-synthetic01",
		});
	rejects(f, "CANDIDATE_NODE_UNPROBED");
	f.evidence.probes.push(
		...structuredClone(f.evidence.probes).map((probe) => {
			Object.assign(probe.destination, {
				compute: "acs",
				instanceId: "acs-synthetic01",
			});
			Object.assign(
				probe.policy.podLabels.target,
				acsPodMetadataV1("acs").labels,
			);
			return probe;
		}),
	);
	assert.equal(run(f).status, "passed");
	const eciLabels = f.evidence.probes[0].policy.podLabels.target;
	for (const [key, value] of Object.entries(acsPodMetadataV1("acs").labels)) {
		eciLabels[key] = value;
		rejects(f, "PROBE_COMPUTE_MISMATCH");
		delete eciLabels[key];
	}
	f.evidence.probes.at(-1).destination.instanceId = "eci-synthetic01";
	rejects(f, "EVIDENCE_INVALID");
});

test("fresh Core SDK deployment scopes the unmeasured network capability to the installed Codex image", async () => {
	const gate = await import("../deploy/ack/networkpolicy-enforcement.mjs");
	const namespace = "ack-community-m1-4405";
	const source = "a".repeat(40);
	const digest = "sha256:" + "b".repeat(64);
	const repository =
		"ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";
	const image = repository + "@" + digest;
	const workerImage =
		"ghcr.io/agoraio-extensions/agent-infra/platform-worker@" + digest;
	const env = [{ name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE", value: image }];
	const rendered = renderedWorkloadPlacement(namespace, env);
	const worker = rendered.worker.spec.template.spec.containers[0];
	worker.image = workerImage;
	const target = {
		namespace,
		sourceCommit: source,
		installationId: uid(1),
		clusterUid: uid(2),
		namespaceUid: uid(3),
	};
	const observed = {
		clusterUid: uid(2),
		namespace: {
			metadata: {
				name: namespace,
				uid: uid(3),
				labels: { "agent-infra.agora.io/bootstrap-id": uid(1) },
			},
		},
		workers: [],
		workloads: [],
	};
	const input = {
		namespace,
		source,
		target,
		bootstrap: target,
		image,
		workerImage,
		rendered,
		observed,
	};
	const receipt = gate.validateCodexTrialNetworkScope(input);
	assert.equal(receipt.networkDataplaneVerified, false);
	assert.equal(receipt.fieldAcceptanceSigned, false);

	const mirror = `hub.agoralab.co/server/eep/agent-infra/platform-worker@${digest}`;
	const mirrored = structuredClone(input);
	mirrored.workerImage = mirror;
	const mirroredSpec = mirrored.rendered.worker.spec.template.spec;
	mirroredSpec.containers[0].image = mirror;
	mirrored.observed.workers = [mirroredSpec];
	assert.throws(() => gate.validateCodexTrialNetworkScope(mirrored), {
		code: "CODEX_TRIAL_SCOPE_UNPROVEN",
	});
	const workerPublication = {
		commitSha: "c".repeat(40),
		source: workerImage,
		digest,
	};
	const mirroredReceipt = gate.validateCodexTrialNetworkScope({
		...mirrored,
		workerPublication,
	});
	assert.equal(mirroredReceipt.workerImage, mirror);
	assert.deepEqual(mirroredReceipt.workerPublication, workerPublication);

	// The qualified incoming digest belongs only to the prospective spec.
	const transition = structuredClone(input);
	const oldImage = `${repository}@sha256:${"9".repeat(64)}`;
	const oldSpec = structuredClone(
		transition.rendered.worker.spec.template.spec,
	);
	oldSpec.containers[0].env.find(
		(e) => e.name === "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
	).value = oldImage;
	transition.observed.workers = [oldSpec];
	assert.throws(() => gate.validateCodexTrialNetworkScope(transition), {
		code: "CODEX_TRIAL_SCOPE_UNPROVEN",
	});
	assert.equal(
		gate.validateCodexTrialNetworkScope({
			...transition,
			liveTrialImage: oldImage,
		}).liveTrialImage,
		oldImage,
	);
	assert.throws(
		() =>
			gate.validateCodexTrialNetworkScope({
				...transition,
				liveTrialImage: oldImage,
				observed: { ...transition.observed, workers: [] },
			}),
		{ code: "CODEX_TRIAL_SCOPE_UNPROVEN" },
	);

	for (const change of [
		{ namespace: "another" },
		{ rendered: { ...rendered, computes: { agent: "acs", session: "eci" } } },
		{ rendered: { ...rendered, computes: { agent: "eci", session: "acs" } } },
		{ image: repository + "@sha256:" + "c".repeat(64) },
		{ observed: { ...observed, clusterUid: uid(4) } },
		{
			observed: {
				...observed,
				workers: [{ spec: { containers: [{ ...worker, env: [] }] } }],
			},
		},
		{
			observed: {
				...observed,
				workloads: [{ kind: "StatefulSet", metadata: { name: "unverified" } }],
			},
		},
	])
		assert.throws(() =>
			gate.validateCodexTrialNetworkScope({ ...input, ...change }),
		);
});

function renderedWorkloadPlacement(namespace, env) {
	const manifest = renderedEnforcementManifest(
		namespace,
		{ architecture: "amd64", legacyUnplaced: "reject" },
		"amd64",
		env,
	);
	return renderedWorkloadPlacementV1(manifest, namespace);
}

test("CLI admits only the isolated SDK scope without dataplane evidence", async () => {
	const namespace = "ack-community-m1-4405";
	const directory = await mkdtemp(join(tmpdir(), "ack-sdk-network-"));
	const sourceCommit = spawnSync("git", ["rev-parse", "HEAD"], {
		cwd: import.meta.dirname,
		encoding: "utf8",
	}).stdout.trim();
	const context = {
		namespace,
		sourceCommit,
		clusterUid: uid(1),
		namespaceUid: uid(2),
		installationId: uid(3),
	};
	const files = await import("./support/networkpolicy-evidence.mjs").then(
		({ writeNetworkPolicyEvidence }) =>
			writeNetworkPolicyEvidence(directory, {
				namespace,
				namespaceUid: context.namespaceUid,
				kubeSystemNamespaceUid: context.clusterUid,
			}),
	);
	const json = async (name, value) => {
		const path = join(directory, name);
		await writeFile(path, JSON.stringify(value), { mode: 0o600 });
		return path;
	};
	const digest = "sha256:" + "b".repeat(64);
	const manifest = (name) => ({
		schemaVersion: 1,
		commitSha: context.sourceCommit,
		platform: "linux/amd64",
		images: {
			[name === "platform-worker" ? "platformWorker" : "codex"]: {
				repository: "ghcr.io/agoraio-extensions/agent-infra/" + name,
				digest,
			},
		},
	});
	const sdk = manifest("agent-runtime-codex");
	const platform = manifest("platform-worker");
	const image = sdk.images.codex.repository + "@" + digest;
	const workerImage = platform.images.platformWorker.repository + "@" + digest;
	const documents = parseAllDocuments(files.rendered).map((document) =>
		document.toJS(),
	);
	const worker = documents.find((doc) => doc.kind === "Deployment").spec
		.template.spec.containers[0];
	worker.image = workerImage;
	worker.env.push({
		name: "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
		value: image,
	});
	documents.push({
		kind: "Deployment",
		metadata: { name: "agent-infra-api" },
		spec: {
			template: {
				spec: {
					containers: [
						{
							name: "platform-api",
							env: [
								{
									name: "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE",
									value: namespace,
								},
							],
						},
					],
				},
			},
		},
	});
	const renderedPath = join(directory, "rendered.yaml");
	await writeFile(
		renderedPath,
		documents.map((doc) => stringify(doc)).join("---\n"),
	);
	const bootstrap = JSON.parse(
		await readFile(files.env.ACK_BOOTSTRAP_INPUTS_FILE),
	);
	await writeFile(
		files.env.ACK_BOOTSTRAP_INPUTS_FILE,
		JSON.stringify({ ...bootstrap, ...context }),
	);
	const responses = { ...files.responses };
	responses["namespace/" + namespace].metadata.labels = {
		"agent-infra.agora.io/bootstrap-id": context.installationId,
	};
	const stub = join(directory, "kubectl");
	await writeFile(
		stub,
		`#!/usr/bin/env node
const args=process.argv.slice(2), i=args.indexOf("get"), [kind,name]=args.slice(i+1);
if (i<0) process.exit(1);
const objects=JSON.parse(require("node:fs").readFileSync(process.env.OBSERVATIONS));
const result=objects[kind+"/"+name] ?? ((kind.includes(",") || kind === "pods" || kind === "sandboxes.agents.x-k8s.io") ? {items:[]} : undefined);
if (!result) process.exit(1); process.stdout.write(JSON.stringify(result));`,
		{ mode: 0o700 },
	);
	const env = {
		...files.env,
		PATH: process.env.PATH,
		ACK_NAMESPACE: namespace,
		ACK_SOURCE_SHA: context.sourceCommit,
		KUBECTL_BIN: stub,
		ACK_NETWORKPOLICY_EVIDENCE_FILE: "",
		ACK_RENDERED_MANIFEST_FILE: renderedPath,
		ACK_TRUSTED_TRIAL_TARGET_FILE: await json("target", context),
		ACK_IMAGE_MANIFEST: await json("platform", platform),
		ACK_TEMPLATE_IMAGE_MANIFEST: await json("templates", sdk),
		OBSERVATIONS: await json("observations", responses),
	};
	const run = (extra = {}, args = ["--codex-trial"]) =>
		spawnSync(
			process.execPath,
			[
				join(
					import.meta.dirname,
					"../deploy/ack/networkpolicy-enforcement.mjs",
				),
				...args,
			],
			{ env: { ...env, ...extra }, encoding: "utf8" },
		);
	const ok = run();
	assert.equal(ok.status, 0, ok.stderr);
	assert.equal(JSON.parse(ok.stdout).networkDataplaneVerified, false);
	assert.notEqual(run({}, []).status, 0);
	assert.notEqual(run({ ACK_NAMESPACE: "other" }).status, 0);
	assert.notEqual(
		run({
			ACK_TRUSTED_TRIAL_TARGET_FILE: await json("wrong-target", {
				...context,
				namespaceUid: uid(9),
			}),
		}).status,
		0,
	);
	assert.notEqual(
		run({ ACK_NETWORKPOLICY_EVIDENCE_FILE: await json("invalid", {}) }).status,
		0,
	);
	for (const name of ["native", "custom"]) {
		const objects = {
			...responses,
			"pods,deployments,replicasets/-l": {
				items: [
					{ kind: "Pod", spec: { containers: [{ ...worker, env: [] }] } },
				],
			},
		};
		const wrong = {
			...sdk,
			images: { codex: { ...sdk.images.codex, repository: name } },
		};
		assert.notEqual(
			run({ ACK_TEMPLATE_IMAGE_MANIFEST: await json(name, wrong) }).status,
			0,
		);
		assert.notEqual(
			run({ OBSERVATIONS: await json("old-worker", objects) }).status,
			0,
		);
	}
});

test("isolated Codex permits a pending network dataplane but rejects ACS maintenance configuration", () => {
	assert.doesNotThrow(() => assertCodexTrialNetworkConfiguration({}));
	assert.throws(
		() =>
			assertCodexTrialNetworkConfiguration({
				maintenanceAcsNetworkEvidence: {},
			}),
		{ code: "MAINTENANCE_ISOLATION_UNPROVEN" },
	);
});
