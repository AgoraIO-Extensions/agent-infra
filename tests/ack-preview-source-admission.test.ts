import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import {
	installationObjects,
	namespaceFor,
	writer,
} from "../deploy/ack/preview-input-guards.ts";

// biome-ignore lint/suspicious/noUndeclaredEnvVars: Dedicated isolated Kubernetes lane.
const kubeconfig = process.env.ACK_5735_TEST_KUBECONFIG;
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Dedicated isolated Kubernetes lane.
const context = process.env.ACK_5735_TEST_CONTEXT ?? "kind-ack-5735-admission";
const prefix = "agent-infra.agora.io/";
const hint = "kubernetes.io/preferred-scheduling-node";
const scheduler = "system:kube-scheduler";
const slot = "p2";
const namespace = namespaceFor(slot);
const installationId = "7f247e3e-ddd5-474c-8e05-c6382652729c";
const name = "preview-source-" + "a".repeat(32);
const releasePrefix = "registry.example.test/preview/p2";
const pointer = (key: string) =>
	"/metadata/annotations/" + key.replaceAll("/", "~1");

function kubectl(args: string[], input?: unknown) {
	const result = spawnSync(
		"kubectl",
		[
			`--kubeconfig=${kubeconfig}`,
			`--context=${context}`,
			"--request-timeout=10s",
			...args,
		],
		{
			encoding: "utf8",
			input: input === undefined ? undefined : JSON.stringify(input),
			timeout: 15_000,
		},
	);
	assert.ifError(result.error);
	return result;
}

function json(result: ReturnType<typeof kubectl>) {
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

test("the generated source sample policy admits exactly the scheduler hint update", {
	skip: kubeconfig
		? false
		: "requires the isolated Kubernetes admission fixture",
}, async () => {
	assert.match(context, /^kind-ack-(?:4438|5735)-admission$/u);
	const server = kubectl([
		"config",
		"view",
		"--minify",
		"-o",
		"jsonpath={.clusters[0].cluster.server}",
	]);
	assert.equal(server.status, 0, server.stderr);
	assert.match(server.stdout, /^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
	assert.equal(
		json(kubectl(["version", "-o", "json"])).serverVersion.gitVersion,
		"v1.36.1",
	);
	const create = (manifest: unknown, identity?: string, dryRun = false) =>
		kubectl(
			[
				...(identity ? [`--as=${identity}`, "--as-group=system:masters"] : []),
				"create",
				...(dryRun ? ["--dry-run=server"] : []),
				"-f",
				"-",
				"-o",
				"json",
			],
			manifest,
		);
	const liveNamespace = json(
		create({
			apiVersion: "v1",
			kind: "Namespace",
			metadata: {
				name: namespace,
				labels: {
					[prefix + "bootstrap-id"]: installationId,
					[prefix + "environment"]: slot,
				},
			},
		}),
	);
	const namespaceUid: string = liveNamespace.metadata.uid;
	const [policy, binding] = installationObjects(
		{
			slot,
			installationId,
			namespaceUid,
			clusterUid: namespaceUid,
			host: "preview.example.test",
			ingressClass: "preview",
			issuer: "preview-issuer",
			storageClass: "preview-storage",
			pullSecret: "registry-reader",
			imagePrefix: "registry.example.test",
			releasePrefix,
		},
		{},
		namespaceUid,
	).filter((object) => object.metadata.name === namespace + "-resource-scope");
	assert(policy && binding);
	const installed = json(create(policy));
	const waited = kubectl([
		"wait",
		`--for=jsonpath={.status.observedGeneration}=${installed.metadata.generation}`,
		`validatingadmissionpolicy/${policy.metadata.name}`,
		"--timeout=18s",
	]);
	assert.equal(waited.status, 0, waited.stderr);
	const typed = json(
		kubectl([
			"get",
			"validatingadmissionpolicy",
			policy.metadata.name,
			"-o",
			"json",
		]),
	);
	// The existing shared policy type-checks each guarded expression for each matched kind.
	const unrelatedWarnings = new Set(
		[1, 3, 4, 5, 6, 7].map((index) => `spec.validations[${index}].expression`),
	);
	for (const warning of typed.status.typeChecking.expressionWarnings ?? []) {
		assert(unrelatedWarnings.has(warning.fieldRef), warning.fieldRef);
		assert.match(warning.warning, /^\/v1, Kind=ConfigMap: ERROR:/u);
	}
	json(create(binding));
	const pod = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			namespace,
			name,
			labels: { [prefix + "preview-source-sample"]: name },
			annotations: {
				[prefix + "source-sample-namespace-uid"]: namespaceUid,
				[prefix + "source-sample-installation-id"]: installationId,
				[prefix + "source-sample-run"]: "49716333896",
				[prefix + "source-sample-attempt"]: "1",
				[prefix + "source-sample-source"]: "b".repeat(40),
				[prefix + "source-sample-binding"]: "c".repeat(64),
				[prefix + "source-sample-expires-at"]: new Date(
					Date.now() + 90_000,
				).toISOString(),
			},
		},
		spec: {
			nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
			tolerations: [
				{
					key: "virtual-kubelet.io/provider",
					operator: "Equal",
					value: "alibabacloud",
					effect: "NoSchedule",
				},
			],
			automountServiceAccountToken: false,
			restartPolicy: "Never",
			activeDeadlineSeconds: 120,
			schedulingGates: [{ name: prefix + "source-sample" }],
			containers: [
				{
					name: "source-sample",
					image:
						releasePrefix + "/agent-runtime-claude@sha256:" + "d".repeat(64),
					command: [
						"/usr/local/bin/node",
						"/probe/probe.ts",
						"/probe/probe.json",
					],
				},
			],
			volumes: [{ name: "probe", configMap: { name } }],
		},
	};
	// Bindings take effect asynchronously. A denied writer-only CREATE confirms activation.
	for (let attempt = 0; attempt < 30; attempt++) {
		const probe = create(pod, scheduler, true);
		if (probe.status === 1) {
			assert.match(probe.stderr, /P2_SOURCE_SAMPLE_SCOPE/u);
			break;
		}
		assert.notEqual(attempt, 29, "admission binding did not become active");
		await setTimeout(200);
	}
	json(create(pod, writer));
	const get = () =>
		json(kubectl(["get", "pod", name, "-n", namespace, "-o", "json"]));
	type Patch = { op: string; path: string; value?: unknown };
	const patch = (
		identity: string,
		before: ReturnType<typeof get>,
		operations: Patch[],
		dryRun = true,
	) =>
		kubectl(
			[
				`--as=${identity}`,
				"--as-group=system:masters",
				"patch",
				"pod",
				name,
				"-n",
				namespace,
				"--type=json",
				"--patch-file=/dev/stdin",
				...(dryRun ? ["--dry-run=server"] : []),
				"-o",
				"json",
			],
			[
				{ op: "test", path: "/metadata/uid", value: before.metadata.uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: before.metadata.resourceVersion,
				},
				...operations,
			],
		);
	const addHint = (value = "virtual-kubelet-eci-a/1"): Patch => ({
		op: "add",
		path: pointer(hint),
		value,
	});
	const refuse = (result: ReturnType<typeof kubectl>) => {
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stderr, /P2_SOURCE_SAMPLE_SCOPE/u);
	};
	refuse(patch(scheduler, get(), [addHint()]));
	json(
		patch(
			writer,
			get(),
			[{ op: "remove", path: "/spec/schedulingGates" }],
			false,
		),
	);
	const before = get();
	assert.equal(before.status.phase, "Pending");
	const simulated = json(patch(scheduler, before, [addHint()]));
	assert.equal(simulated.metadata.annotations[hint], addHint().value);
	assert.deepEqual(get(), before);

	const metadataChange = (path: string, value: unknown): Patch => ({
		op: "add",
		path,
		value,
	});
	for (const identity of [
		"system:kube-scheduler-other",
		"system:serviceaccount:kube-system:kube-scheduler",
		"ordinary-user",
	]) {
		refuse(patch(identity, before, [addHint()]));
	}
	for (const value of [
		"ordinary-node/1",
		"virtual-kubelet-eci-a/2",
		"virtual-kubelet-eci-a/01",
		"virtual-kubelet-eci-a/1,virtual-kubelet-eci-b/1",
		"virtual-kubelet-eci-a../1",
		"virtual-kubelet-/1",
	]) {
		refuse(patch(scheduler, before, [addHint(value)]));
	}
	for (const change of [
		metadataChange(pointer("fixture.example.test/extra"), "new"),
		metadataChange(
			pointer(prefix + "source-sample-expires-at"),
			new Date(Date.now() + 120_000).toISOString(),
		),
		metadataChange("/metadata/labels/extra", "new"),
		metadataChange("/metadata/finalizers", ["fixture.example.test/finalizer"]),
		metadataChange("/metadata/ownerReferences", [
			{
				apiVersion: "v1",
				kind: "ConfigMap",
				name: "other",
				uid: installationId,
			},
		]),
		metadataChange("/spec/activeDeadlineSeconds", 30),
		metadataChange(
			"/spec/containers/0/image",
			releasePrefix + "/agent-runtime-claude@sha256:" + "e".repeat(64),
		),
	]) {
		refuse(patch(scheduler, before, [addHint(), change]));
	}
	const deleted = kubectl([
		`--as=${scheduler}`,
		"--as-group=system:masters",
		"delete",
		"pod",
		name,
		"-n",
		namespace,
		"--dry-run=server",
	]);
	refuse(deleted);
	assert.deepEqual(get(), before);

	json(patch(scheduler, before, [addHint()], false));
	const withHint = get();
	json(patch(scheduler, withHint, [addHint()]));
	refuse(patch(scheduler, withHint, [addHint("virtual-kubelet-eci-b/1")]));
	refuse(patch(scheduler, withHint, [{ op: "remove", path: pointer(hint) }]));
	assert.deepEqual(get(), withHint);

	for (const [key, value] of [
		["source-sample-namespace-uid", installationId],
		["source-sample-installation-id", namespaceUid],
		["source-sample-run", "invalid"],
		["source-sample-attempt", "invalid"],
		["source-sample-source", "invalid"],
	]) {
		const prior = get();
		json(
			patch(
				writer,
				prior,
				[metadataChange(pointer(prefix + key), value)],
				false,
			),
		);
		const misbound = get();
		refuse(patch(scheduler, misbound, [addHint()]));
		json(
			patch(
				writer,
				misbound,
				[
					metadataChange(
						pointer(prefix + key),
						prior.metadata.annotations[prefix + key],
					),
				],
				false,
			),
		);
	}
	json(patch(writer, get(), [{ op: "remove", path: pointer(hint) }], false));
	json(
		kubectl([
			"patch",
			"pod",
			name,
			"-n",
			namespace,
			"--subresource=status",
			"--type=merge",
			"-p",
			JSON.stringify({
				status: {
					containerStatuses: [
						{
							name: "source-sample",
							image: pod.spec.containers[0]?.image,
							imageID: "fixture",
							ready: false,
							restartCount: 0,
						},
					],
				},
			}),
			"-o",
			"json",
		]),
	);
	refuse(patch(scheduler, get(), [addHint()]));
	json(
		kubectl([
			"patch",
			"pod",
			name,
			"-n",
			namespace,
			"--subresource=status",
			"--type=merge",
			"-p",
			JSON.stringify({ status: { containerStatuses: null } }),
			"-o",
			"json",
		]),
	);
	json(
		kubectl(
			[
				"create",
				"--raw",
				`/api/v1/namespaces/${namespace}/pods/${name}/binding`,
				"-f",
				"-",
			],
			{
				apiVersion: "v1",
				kind: "Binding",
				metadata: { name, namespace },
				target: {
					apiVersion: "v1",
					kind: "Node",
					name: "virtual-kubelet-eci-a",
				},
			},
		),
	);
	refuse(patch(scheduler, get(), [addHint()]));
	assert.equal(
		kubectl([
			`--as=${writer}`,
			"--as-group=system:masters",
			"delete",
			"pod",
			name,
			"-n",
			namespace,
			"--dry-run=server",
		]).status,
		0,
	);
});
