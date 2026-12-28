import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
	cleanup,
	recordProbeStepV1,
} from "../../deploy/ack/networkpolicy-probe.mjs";
import { initialProbeRuntime } from "../../deploy/ack/preview-initial-probe.ts";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { cluster } from "./networkpolicy-probe-cluster.mjs";
import { initialApi } from "./p3-initial-delete.mjs";

export const initialImage =
	"registry.example/project/agent-infra/ack-4438-receiver@sha256:149a5a3398faae28915644e6cda909b01b2f7e3dbd30f03b1fed1cfd6e162621";
const config =
	"sha256:71e04869b201d10e41141e34aa58c258ab30c41b7ce2b8c4d981f471a9e7989a";

export function measurementCopy(root, dir, index) {
	const copy = mkdtempSync(join(root, "measurement-"));
	for (const file of ["run.json", "manifests/n" + index])
		cpSync(join(dir, file), join(copy, file), { recursive: true });
	return copy;
}

function workloads(world, names) {
	const get = (kind, name) => world.objects.get(kind + "/" + name);
	const deployment = get("deployment", names.target);
	const rs = get("replicaset", names.target + "-rs");
	const target = get("pod", names.target + "-pod");
	const worker = get("pod", names.sourceWorker);
	const other = get("pod", names.sourceOther);
	return {
		deployment,
		template: deployment.spec.template,
		rs,
		target,
		worker,
		other,
	};
}

const snapshots = [
	({ template }) => template,
	({ rs }) => rs.spec.template,
	({ target }) => target,
	({ worker }) => worker,
	({ other }) => other,
];

// The generic network fixture has no registry or controller status. Supply
// independent API snapshots only for the initial p3 path.
export function initialStatus(world, names, namespace) {
	const live = workloads(world, names);
	const { deployment, rs, target, worker, other } = live;
	const owner = ({ apiVersion, kind, metadata }) => [
		{
			apiVersion,
			kind,
			name: metadata.name,
			uid: metadata.uid,
			controller: true,
		},
	];
	rs.kind = "ReplicaSet";
	rs.apiVersion = "apps/v1";
	rs.metadata.namespace = namespace;
	rs.metadata.ownerReferences = owner(deployment);
	rs.spec = {
		replicas: 1,
		template: structuredClone(deployment.spec.template),
	};
	target.kind = "Pod";
	target.apiVersion = "v1";
	target.metadata.namespace = namespace;
	target.metadata.ownerReferences = owner(rs);
	target.spec = structuredClone(target.spec);
	// Always start from the finite manifests, before changing actual Pods.
	for (const select of snapshots)
		assert.deepEqual(select(live).spec.tolerations, [
			{
				key: "virtual-kubelet.io/provider",
				operator: "Equal",
				value: "alibabacloud",
				effect: "NoSchedule",
			},
			{
				key: "node.kubernetes.io/not-ready",
				operator: "Exists",
				effect: "NoExecute",
				tolerationSeconds: 300,
			},
			{
				key: "node.kubernetes.io/unreachable",
				operator: "Exists",
				effect: "NoExecute",
				tolerationSeconds: 300,
			},
		]);
	for (const [pod, imageID] of [
		[target, "docker-pullable://" + initialImage],
		[worker, "containerd://" + config],
		[other, initialImage],
	]) {
		const uid = pod.metadata.uid;
		pod.metadata.annotations["k8s.aliyun.com/eci-instance-id"] =
			"eci-test" + uid.split("-")[0];
		Object.assign(pod.spec, {
			serviceAccountName: "default",
			serviceAccount: "default",
			dnsPolicy: "ClusterFirst",
			restartPolicy: "Always",
			schedulerName: "default-scheduler",
			terminationGracePeriodSeconds: 30,
		});
		assert.deepEqual(pod.spec.imagePullSecrets, [{ name: "registry-reader" }]);
		const [container] = pod.spec.containers;
		assert.equal(container.image, initialImage);
		container.imagePullPolicy = "IfNotPresent";
		pod.status.conditions = [{ type: "Ready", status: "True" }];
		Object.assign(pod.status.containerStatuses[0], {
			name: container.name,
			state: { running: { startedAt: new Date().toISOString() } },
			image: initialImage,
			imageID,
			containerID: "containerd://" + uid,
		});
	}
}

const status = (pod) => pod.status.containerStatuses[0];
const wrongImage = initialImage.replace("/project/", "/elsewhere/");
const roles = ["template", "target", "worker", "other"];

function noExecuteTolerations({ target, worker, other }) {
	return [target, worker, other].flatMap((pod) =>
		pod.spec.tolerations.slice(1),
	);
}

function omitSeconds(live) {
	for (const item of noExecuteTolerations(live)) delete item.tolerationSeconds;
}

function explicitSeconds(live) {
	for (const item of noExecuteTolerations(live)) item.tolerationSeconds = 300;
}

// Each case begins with the original live identities and the same approved
// manifests. No changes to the draft, renderer or invocation are involved.
export async function checkInitialReadback({ root, dir, world, plan }) {
	const { namespace, nodes, initialTarget } = plan;
	const { names } = nodes[0];
	const planned = nodes.map(({ index, workloadsSha256 }) => {
		const manifest = (file) =>
			parse(
				readFileSync(join(dir, "manifests/n" + index, file + ".yaml"), "utf8"),
			);
		const group = {
			target: manifest("target.deployment"),
			sourceWorker: manifest("source-worker.pod"),
			sourceOther: manifest("source-other.pod"),
		};
		assert.equal(workloadsSha256, networkPolicySpecSha256V1(group));
		return group;
	});
	const attempt = async (mutate, error, after = false, abort = false) => {
		const copy = measurementCopy(root, dir, 0);
		const isolated = cluster();
		isolated.state.namespaceUid = initialTarget.namespace.uid;
		isolated.state.kubeSystemUid = initialTarget.clusterUid;
		for (const [key, item] of world.objects)
			isolated.objects.set(key, structuredClone(item));
		const kubectl = initialApi(isolated);
		const live = workloads(isolated, names);
		if (!after) mutate(live);
		let sent = 0;
		const measure = () =>
			recordProbeStepV1({
				dir: copy,
				namespace,
				index: 0,
				step: "allow",
				kubectl,
				async exec(args) {
					sent++;
					assert(after);
					const response = await isolated.exec(args);
					mutate(live);
					return response;
				},
			});
		await assert.rejects(measure, error);
		assert.equal(sent, after ? 1 : 0);
		if (!abort) return;
		const result = JSON.parse(readFileSync(join(copy, "results/n0.json")));
		assert.deepEqual(result.steps, {});
		assert.equal(result.failed.step, "allow");
		assert.equal(result.sourceWorkerUid, live.worker.metadata.uid);
		if (after) {
			assert.match(result.failed.code, error);
			assert.equal(result.failed.samples.length, 1);
			assert.equal(result.failed.targetVerified, false);
			assert.equal(result.runtime.target.uid, live.target.metadata.uid);
		} else {
			assert.equal(result.failed.code, "PROBE_NOT_RECORDED");
			assert.equal(result.failed.samples, undefined);
			assert.equal(result.runtime, undefined);
		}
		await assert.rejects(measure, /STEP_OUT_OF_ORDER/);
		assert.equal(sent, after ? 1 : 0);
		assert.deepEqual(
			JSON.parse(readFileSync(join(copy, "results/n0.json"))),
			result,
		);
		const clear = () => cleanup({ dir: copy, namespace, kubectl });
		live.worker.metadata.uid = initialTarget.namespace.uid;
		assert.throws(clear, /CLEANUP_UID_CHANGED/);
		assert.equal(isolated.state.deletes.length, 0);
		live.worker.metadata.uid = result.sourceWorkerUid;
		const receipt = clear();
		assert.equal(receipt.status, "cleaned");
		assert.equal(receipt.deleted.length, 4);
		assert(receipt.deleted.every((item) => item.resourceVersion === "41"));
		assert.equal(isolated.objects.size, 0);
		assert.deepEqual(clear(), receipt);
		assert.equal(isolated.state.deletes.length, 4);
	};
	for (const select of snapshots) {
		for (const change of [
			(items) => delete items[1].tolerationSeconds,
			(items) => (items[2].tolerationSeconds = null),
			(items) => (items[1].tolerationSeconds = "300"),
			(items) => (items[2].tolerationSeconds = 0),
			(items) => (items[1].tolerationSeconds = 301),
			(items) => (items[2].operator = "Equal"),
			(items) => (items[1].effect = "NoSchedule"),
			(items) => items.pop(),
			(items) => items.push(...items.slice(1)),
			(items) => items.splice(1, 2, items[2], items[1]),
			(items) => items.push({ key: "extra", operator: "Exists" }),
		])
			await attempt(
				(live) => change(select(live).spec.tolerations),
				/PROBE_POD_CHANGED/,
			);
	}
	// All 62 proper nonempty subsets of the six keys must fail before exec.
	for (let mask = 1; mask < 63; mask++)
		await attempt(
			(live) => {
				for (const [index, item] of noExecuteTolerations(live).entries())
					if (mask & (1 << index)) delete item.tolerationSeconds;
			},
			/PROBE_POD_CHANGED/,
			false,
			mask === 3, // Both keys missing from the target alone: also check abort cleanup.
		);
	await attempt(omitSeconds, /PROBE_RUNTIME_CHANGED/, true, true);
	await attempt(
		({ worker }) => delete worker.spec.tolerations[2].tolerationSeconds,
		/PROBE_POD_CHANGED/,
		true,
		true,
	);
	for (const role of roles) {
		for (const change of [
			(spec) => delete spec.imagePullSecrets,
			(spec) => (spec.imagePullSecrets = [{ name: "unapproved" }]),
			(spec) => spec.imagePullSecrets.push({ name: "additional" }),
			(spec) => (spec.containers[0].image = wrongImage),
			(spec) => (spec.containers[0].command = ["node", "--version"]),
			(spec) => (spec.containers[0].args = ["other"]),
		])
			await attempt((live) => change(live[role].spec), /PROBE_POD_CHANGED/);
	}
	for (const mutate of [
		({ worker }) => (worker.spec.automountServiceAccountToken = true),
		({ other }) => (other.spec.serviceAccountName = "different"),
		({ template }) => (template.spec.nodeSelector.type = "ecs"),
		({ worker }) => (worker.spec.initContainers = [{}]),
		({ worker }) => (worker.spec.volumes = [{ name: "extra" }]),
		({ other }) => (other.spec.containers[0].envFrom = [{ secretRef: {} }]),
		({ target }) => delete target.spec.containers[0].securityContext,
		({ rs }) => delete rs.spec.template.spec.imagePullSecrets,
	])
		await attempt(mutate, /PROBE_POD_CHANGED/);
	for (const mutate of [
		({ target }) => (target.metadata.ownerReferences[0].controller = false),
		({ target }) => (target.metadata.ownerReferences[0].name = "foreign"),
		({ rs }) =>
			(rs.metadata.ownerReferences[0].uid = initialTarget.namespace.uid),
		({ rs }) => (rs.metadata.namespace = "foreign"),
		({ deployment }) => (deployment.metadata.deletionTimestamp = "unknown"),
		({ other }) => (other.metadata.ownerReferences = [{}]),
	])
		await attempt(mutate, /PROBE_CONTROLLER_MISSING/);
	for (const role of ["target", "worker", "other"]) {
		for (const value of [
			undefined,
			wrongImage,
			"unknown://" + initialImage,
			initialImage.split("@")[1], // bare child is not a config ID
			initialImage.split("@")[0] + "@" + config, // config is not a repo digest
			"containerd://sha256:" + "e".repeat(64),
		])
			await attempt(
				(live) => (status(live[role]).imageID = value),
				/PROBE_RUNTIME_UNPROVEN/,
			);
	}
	for (const mutate of [
		({ other }) => (other.status.phase = "Pending"),
		({ other }) => (other.status.conditions[0].status = "False"),
		({ worker }) => delete worker.status.conditions,
		({ worker }) => (worker.status.containerStatuses = []),
		({ worker }) => (status(worker).ready = false),
		({ target }) => (status(target).started = false),
		({ worker }) => delete status(worker).state.running.startedAt,
		({ worker }) => (status(worker).restartCount = 1),
		({ other }) => (status(other).state = { waiting: {} }),
		({ other }) => delete status(other).containerID,
		({ worker }) => (status(worker).image = wrongImage),
		({ worker }) => (worker.spec.nodeName = "foreign"),
	])
		await attempt(mutate, /PROBE_RUNTIME_UNPROVEN/);
	await attempt(
		({ worker }) => delete worker.spec.imagePullSecrets,
		/PROBE_POD_CHANGED/,
		false,
		true,
	);
	// The replacement digest representation is valid in isolation but cannot
	// describe the same observation across the exec boundary.
	await attempt(
		({ worker }) => (status(worker).imageID = initialImage),
		/PROBE_RUNTIME_CHANGED/,
		true,
		true,
	);
	await attempt(
		({ other }) => (status(other).containerID = "containerd://changed"),
		/PROBE_RUNTIME_CHANGED/,
		true,
	);
	await attempt(
		({ rs, target }) => {
			rs.metadata.uid = initialTarget.namespace.uid;
			target.metadata.ownerReferences[0].uid = rs.metadata.uid;
		},
		/PROBE_RUNTIME_CHANGED/,
		true,
	);

	// The first node uses the observed form through all four steps, assembly,
	// cleanup and seal. Other nodes keep the explicit form.
	const live = workloads(world, names);
	const read = (group, ns = namespace) =>
		initialProbeRuntime(
			ns,
			new Set(nodes.map((entry) => entry.node.name)),
			planned[0],
			{
				target: group.target,
				sourceWorker: group.worker,
				sourceOther: group.other,
			},
			group.deployment,
			group.rs,
		);
	const finite = read(live);
	omitSeconds(live);
	const untimed = read(live);
	for (const role of ["target", "sourceWorker", "sourceOther"]) {
		const { identitySha256: before, ...original } = finite[role];
		const { identitySha256: after, ...observed } = untimed[role];
		assert.notEqual(after, before);
		assert.deepEqual(observed, original);
	}
	assert(
		noExecuteTolerations(live).every(
			(item) => !Object.hasOwn(item, "tolerationSeconds"),
		),
	);
	const elsewhere = structuredClone(live);
	const otherNamespace = "agent-infra-preview-p2";
	for (const { metadata } of [
		elsewhere.deployment,
		elsewhere.rs,
		elsewhere.target,
		elsewhere.worker,
		elsewhere.other,
	])
		metadata.namespace = otherNamespace;
	assert.throws(() => read(elsewhere, otherNamespace), /PROBE_POD_CHANGED/);
	const own = structuredClone(live);
	Object.defineProperty(noExecuteTolerations(own)[0], "tolerationSeconds", {
		value: undefined,
	});
	assert.throws(() => read(own), /PROBE_POD_CHANGED/);
	for (const select of snapshots.slice(0, 2))
		await attempt((group) => {
			for (const item of select(group).spec.tolerations.slice(1))
				delete item.tolerationSeconds;
		}, /PROBE_POD_CHANGED/);
	for (const change of [
		(items) => (items[1].value = ""),
		(items) => (items[2].tolerationSeconds = null),
		(items) => (items[1].tolerationSeconds = "300"),
		(items) => (items[2].tolerationSeconds = 299),
		(items) => (items[1].operator = "Equal"),
		(items) => (items[2].effect = "NoSchedule"),
		(items) => (items[0].value = "other"),
		(items) => items.splice(1, 2, items[2], items[1]),
		(items) => (items[2] = items[1]),
		(items) => items.push(items[1]),
		(items) => items.pop(),
	])
		await attempt(
			(group) => change(group.other.spec.tolerations),
			/PROBE_POD_CHANGED/,
		);
	await attempt(
		({ worker }) => (worker.metadata.labels["alibabacloud.com/acs"] = "true"),
		/PROBE_POD_CHANGED/,
	);
	await attempt(
		({ worker }) => (status(worker).restartCount = 1),
		/PROBE_RUNTIME_UNPROVEN/,
	);
	await attempt(
		({ target }) => delete target.spec.securityContext,
		/PROBE_POD_CHANGED/,
		false,
		true,
	);
	await attempt(explicitSeconds, /PROBE_RUNTIME_CHANGED/, true, true);
}

export function checkInitialAssembly(world, plan, assemble) {
	assert.equal(plan.nodes.length, 4);
	const first = workloads(world, plan.nodes[0].names);
	const second = workloads(world, plan.nodes[1].names);
	explicitSeconds(first);
	assert.throws(assemble, /PROBE_RUNTIME_CHANGED/);
	omitSeconds(first);
	omitSeconds(second);
	assert.throws(assemble, /PROBE_RUNTIME_CHANGED/);
	explicitSeconds(second);
	for (const select of snapshots) {
		const items = select(first).spec.tolerations;
		items.push(...items.slice(1));
		assert.throws(assemble, /PROBE_POD_CHANGED/);
		items.splice(3);
	}
	for (const [index, role] of roles.entries()) {
		const live = workloads(world, plan.nodes[index].names);
		const ref = live[role].spec.imagePullSecrets[0];
		const approved = ref.name;
		ref.name = "unapproved";
		assert.throws(assemble, /PROBE_POD_CHANGED/);
		ref.name = approved;
		if (role === "template") continue;
		const state = status(live[role]);
		const id = state.imageID;
		delete state.imageID;
		assert.throws(assemble, /PROBE_RUNTIME_UNPROVEN/);
		state.imageID = id;
		const uid = live[role].metadata.uid;
		live[role].metadata.uid = plan.initialTarget.namespace.uid;
		assert.throws(assemble, /PROBE_RUNTIME_CHANGED|PROBE_TARGET_CHANGED/);
		live[role].metadata.uid = uid;
	}
}
