import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { confirmSdkSessionWriteRollout } from "../deploy/ack/session-compute-recovery.ts";

const namespace = "agent-infra";
const digest = `sha256:${"a".repeat(64)}`;
const approvals = Buffer.from('{"schemaVersion":1,"approvals":[]}');
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const roles = ["api", "worker"];

function rollout(phase) {
	const manifests = [];
	const live = new Map();
	for (const [index, role] of roles.entries()) {
		const name = `agent-infra-${role}`;
		const component = `platform-${role}`;
		const directory =
			role === "api" ? "/app/deployment" : "/var/run/agent-infra/deployment";
		const labels = {
			"app.kubernetes.io/name": "agent-infra",
			"app.kubernetes.io/component": component,
		};
		const image = `registry.example.test/${component}@${digest}`;
		const env = [
			{ name: "AGENT_INFRA_SDK_SESSION_WRITE_PHASE", value: phase },
			{
				name: `PLATFORM_${role.toUpperCase()}_DEPLOYMENT_MODULE`,
				value: "file:///app/dist/deployment.mjs",
			},
		];
		if (role === "api")
			env.push({
				name: "PLATFORM_API_CONFIGURATION_MODULE",
				value: "file:///app/deployment/configuration.mjs",
			});
		if (phase === "compatibility")
			env.push({
				name: "AGENT_INFRA_SDK_SESSION_WRITE_APPROVALS_SHA256",
				value: createHash("sha256").update(approvals).digest("hex"),
			});
		const volumeMounts = [
			{ name: "configuration", mountPath: directory, readOnly: true },
		];
		if (role === "worker")
			volumeMounts.push({
				name: "configuration",
				mountPath: "/app/dist/configuration.mjs",
				subPath: "configuration.mjs",
				readOnly: true,
			});
		const spec = {
			containers: [
				{ name: component, image, env, volumeMounts, args: ["serve"] },
			],
			volumes: [
				{ name: "configuration", secret: { secretName: `${name}-config` } },
			],
		};
		const secret = {
			kind: "Secret",
			metadata: { name: `${name}-config`, namespace },
			immutable: true,
			data: {
				"configuration.mjs": "Y29uZmlndXJhdGlvbg==",
				...(phase === "compatibility" && {
					"sdk-session-write-approvals.json": approvals.toString("base64"),
				}),
			},
		};
		const deployment = {
			kind: "Deployment",
			metadata: { name },
			spec: {
				replicas: 2,
				selector: { matchLabels: labels },
				template: { metadata: { labels }, spec },
			},
		};
		manifests.push(secret, deployment);
		const base = (index + 1) * 10;
		const observed = structuredClone(deployment);
		Object.assign(observed.metadata, {
			namespace,
			uid: uid(base),
			generation: 1,
		});
		observed.status = {
			observedGeneration: 1,
			replicas: 2,
			readyReplicas: 2,
			availableReplicas: 2,
			updatedReplicas: 2,
		};
		observed.spec.template.spec.volumes[0].secret.defaultMode = 420;
		observed.spec.template.spec.containers[0].terminationMessagePath =
			"/dev/termination-log";
		live.set(`deployment:${name}`, observed);
		live.set(`secret:${name}-config`, secret);
		const owner = {
			kind: "ReplicaSet",
			name: `${name}-old`,
			uid: uid(base + 1),
			controller: true,
		};
		live.set(`replicaset:${owner.name}`, {
			metadata: {
				...owner,
				namespace,
				ownerReferences: [
					{ kind: "Deployment", name, uid: uid(base), controller: true },
				],
			},
		});
		live.set(`pods:${component}`, {
			items: [base + 2, base + 3].map((podUid) => ({
				metadata: {
					namespace,
					uid: uid(podUid),
					ownerReferences: [structuredClone(owner)],
				},
				spec: structuredClone(spec),
				status: {
					conditions: [{ type: "Ready", status: "True" }],
					containerStatuses: [
						{
							name: component,
							imageID: image,
							ready: true,
							state: { running: {} },
						},
					],
				},
			})),
		});
	}
	const manifest = manifests.map((row) => JSON.stringify(row)).join("\n---\n");
	const reads = new Set();
	const verify = () =>
		confirmSdkSessionWriteRollout(manifest, namespace, (args) => {
			const [operation, resource, name] = args;
			assert.equal(operation, "get");
			const identity = resource === "pods" ? args[3].split("=").at(-1) : name;
			const key = `${resource}:${identity}`;
			assert(live.has(key), key);
			reads.add(resource);
			return JSON.stringify(live.get(key));
		});
	return { live, reads, verify };
}

for (const phase of ["compatibility", "enabled"]) {
	test(`${phase} accepts each component's own ReplicaSet and Kubernetes template defaults`, () => {
		const { reads, verify } = rollout(phase);
		assert.equal(verify().phase, phase);
		assert.deepEqual(
			reads,
			new Set(["deployment", "pods", "replicaset", "secret"]),
		);
	});
	for (const role of roles) {
		for (const change of [
			"missing uid",
			"invalid uid",
			"duplicate uid",
			"mixed ReplicaSets",
			"Deployment args",
		]) {
			test(`${phase} rejects ${role} with ${change}`, () => {
				const { live, verify } = rollout(phase);
				const name = `agent-infra-${role}`;
				const [first, second] = live.get(`pods:platform-${role}`).items;
				if (change === "missing uid") delete second.metadata.uid;
				if (change === "invalid uid") second.metadata.uid = "invalid";
				if (change === "duplicate uid")
					second.metadata.uid = first.metadata.uid;
				if (change === "mixed ReplicaSets") {
					const [owner] = second.metadata.ownerReferences;
					const existing = live.get(`replicaset:${owner.name}`);
					owner.name = `${name}-other`;
					owner.uid = uid(99);
					live.set(`replicaset:${owner.name}`, {
						metadata: {
							...existing.metadata,
							name: owner.name,
							uid: owner.uid,
						},
					});
				}
				if (change === "Deployment args")
					live.get(`deployment:${name}`).spec.template.spec.containers[0].args =
						["other"];
				assert.throws(verify, /SESSION_RECOVERY_WRITE_ADMISSION_DRIFT/u);
			});
		}
	}
}
