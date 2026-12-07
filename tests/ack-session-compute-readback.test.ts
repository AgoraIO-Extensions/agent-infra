import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
	readSessionRecoveryWriterReadbackV1,
	sessionRecoveryWriterConfigurationV1,
} from "../deploy/ack/session-compute-readback.ts";
import type { SessionRecoveryPlanV1 } from "../packages/contracts/src/pilot/session-compute-recovery.ts";

const namespace = "agent-infra";
const selector = "app.kubernetes.io/component";
const plan: SessionRecoveryPlanV1 = {
	run: "101",
	attempt: "1",
	executorSha: "1".repeat(40),
	deploymentIdentity:
		"system:serviceaccount:agent-infra-deployer:production-deployer",
	clusterUid: randomUUID(),
	namespaceUid: randomUUID(),
	deployed: {
		revision: 11,
		sourceSha: "2".repeat(40),
		receiptSha256: "3".repeat(64),
	},
	target: {
		revision: 9,
		sourceSha: "4".repeat(40),
		receiptSha256: "5".repeat(64),
	},
	command: "rollback",
	bindings: [
		{
			compute: "acs",
			sourceSha: "4".repeat(40),
			imageDigest: "sha256:" + "7".repeat(64),
			resourceConfigurationHash: "8".repeat(64),
		},
	],
	approvalReasons: ["rollback"],
};

function inputs(role: "api" | "worker", version: string) {
	const component = `platform-${role}` as const;
	const entry = role === "api" ? "configuration.mjs" : "deployment.mjs";
	const name = `${role}-configuration`;
	const secret = {
		kind: "Secret",
		metadata: {
			name: `${name}-${version}`,
			namespace,
			uid: randomUUID(),
			resourceVersion: "9",
			creationTimestamp: "2026-01-01T00:00:00Z",
		},
		immutable: true,
		data: { "configuration.mjs": "dHJ1c3RlZA==" },
	};
	const spec = {
		containers: [
			{
				name: component,
				image: `registry.example/${component}@sha256:${version.repeat(64)}`,
				env: [
					{
						name:
							role === "api"
								? "PLATFORM_API_CONFIGURATION_MODULE"
								: "PLATFORM_WORKER_DEPLOYMENT_MODULE",
						value: `file:///app/deployment/${entry}`,
					},
				],
				volumeMounts: [{ name, mountPath: "/app/deployment", readOnly: true }],
			},
		],
		volumes: [{ name, secret: { secretName: secret.metadata.name } }],
	};
	const deployment = {
		kind: "Deployment",
		metadata: {
			name: `agent-infra-${role}`,
			uid: randomUUID(),
			resourceVersion: "1",
			namespace,
			labels: { [selector]: component },
		},
		spec: { replicas: 1, template: { spec } },
	};
	return { secret, spec, deployment, component };
}

test("binds terminating Workers, current deployments and atomic targets to named immutable inputs", async () => {
	const api = inputs("api", "a");
	const worker = inputs("worker", "b");
	const old = inputs("worker", "c");
	const replicaSet = {
		kind: "ReplicaSet",
		metadata: {
			...old.deployment.metadata,
			ownerReferences: [
				{
					kind: "Deployment",
					uid: worker.deployment.metadata.uid,
					controller: true,
				},
			],
		},
		spec: { replicas: 0, template: { spec: old.spec } },
	};
	const pod = {
		kind: "Pod",
		metadata: {
			...replicaSet.metadata,
			name: "private-worker-name",
			uid: randomUUID(),
			creationTimestamp: "2026-01-01T00:00:02Z",
			deletionTimestamp: "2026-01-02T00:00:00Z",
			ownerReferences: [
				{ kind: "ReplicaSet", uid: replicaSet.metadata.uid, controller: true },
			],
		},
		spec: old.spec,
		status: {
			phase: "Running",
			conditions: [{ type: "Ready", status: "False" }],
		},
	};
	const rows = [api.deployment, worker.deployment, replicaSet, pod];
	const secrets = [api.secret, worker.secret, old.secret];
	const target = [api.deployment, worker.deployment, ...secrets];
	const calls: string[][] = [];
	let inventories = 0;
	let drift = false;
	const read = () =>
		readSessionRecoveryWriterReadbackV1({
			plan,
			planSha256: "9".repeat(64),
			phase: "plan",
			readDeployedRelease: async () => plan.deployed,
			target,
			atomicPeer: [api.deployment, old.deployment, ...secrets],
			kubectl(args) {
				calls.push(args);
				if (args[3] === "namespace")
					return JSON.stringify({
						metadata: {
							name: args[4],
							uid: args[4] === namespace ? plan.namespaceUid : plan.clusterUid,
						},
					});
				if (args[3] === "secret")
					return JSON.stringify(
						secrets.find((secret) => secret.metadata.name === args[4]),
					);
				assert.equal(args[3], "pods,deployments,replicasets");
				inventories++;
				return JSON.stringify({
					items: drift && inventories > 1 ? rows.slice(0, -1) : rows,
				});
			},
		});
	const { writerReadback, artifactName } = await read();
	const oldConfiguration = sessionRecoveryWriterConfigurationV1(
		"platform-worker",
		old.spec,
		() => old.secret,
	);
	assert(
		writerReadback.live.some(
			(configuration) => configuration.sha256 === oldConfiguration.sha256,
		),
	);
	assert.deepEqual(writerReadback.atomicPeer.at(-1), oldConfiguration);
	assert(!JSON.stringify(writerReadback).includes(pod.metadata.name));
	assert(
		!JSON.stringify(writerReadback).includes(
			old.secret.data["configuration.mjs"],
		),
	);
	assert.match(
		artifactName,
		/^session-recovery-writer-plan-1-[a-f0-9]{64}-[a-f0-9]{64}$/,
	);
	assert(
		calls.every(
			(args) => args[0] === "-n" && args[1] === namespace && args[2] === "get",
		),
	);
	drift = true;
	inventories = 0;
	await assert.rejects(read());
});

test("live defaulted fieldRef matches Helm and mutable environment or mount input is refused", () => {
	const worker = inputs("worker", "a");
	const configuration = {
		kind: "ConfigMap",
		metadata: { name: "controlled-policy", namespace },
		immutable: true,
		data: { MODE: "eci", "scope.json": "initial" },
	};
	const startup = {
		...worker.spec.containers[0]!,
		env: [
			...worker.spec.containers[0]!.env,
			{
				name: "POD_NAMESPACE",
				valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } },
			},
			{
				name: "MODE",
				valueFrom: {
					configMapKeyRef: { name: "controlled-policy", key: "MODE" },
				},
			},
		],
		volumeMounts: [
			...worker.spec.containers[0]!.volumeMounts,
			{
				name: "additional-policy",
				mountPath: "/app/extra-policy",
				readOnly: true,
			},
		],
	};
	const rendered = {
		containers: [startup],
		volumes: [
			...worker.spec.volumes,
			{
				name: "additional-policy",
				configMap: {
					name: "controlled-policy",
					items: [{ key: "scope.json", path: "scope.json" }],
				},
			},
		],
	};
	const live = structuredClone(rendered);
	Object.assign(live.containers[0]!.env[1]!.valueFrom!.fieldRef!, {
		apiVersion: "v1",
	});
	Object.assign(live.volumes[1]!.configMap!, { defaultMode: 420 });
	const read = (name: string) =>
		name === configuration.metadata.name ? configuration : worker.secret;
	const fingerprint = () =>
		sessionRecoveryWriterConfigurationV1("platform-worker", live, read);
	const first = sessionRecoveryWriterConfigurationV1(
		"platform-worker",
		rendered,
		read,
	);
	assert.deepEqual(fingerprint(), first);
	configuration.data["scope.json"] = "drifted";
	assert.notDeepEqual(fingerprint(), first);
	configuration.data["scope.json"] = "initial";
	configuration.data.MODE = "acs";
	assert.notDeepEqual(fingerprint(), first);
	configuration.immutable = false;
	assert.throws(fingerprint);
});
