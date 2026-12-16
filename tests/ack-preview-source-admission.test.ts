import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import {
	type GuardProfile,
	installationObjects,
	namespaceFor,
	previewResourceScope,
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
	const profile: GuardProfile = {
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
	};
	const [policy, binding] = installationObjects(
		profile,
		{},
		namespaceUid,
	).filter((object) => object.metadata.name === namespace + "-resource-scope");
	assert(policy && binding);
	const getPolicy = () =>
		json(
			kubectl([
				"get",
				"validatingadmissionpolicy",
				policy.metadata.name,
				"-o",
				"json",
			]),
		);
	const typedPolicy = (generation: number) => {
		const waited = kubectl([
			"wait",
			`--for=jsonpath={.status.observedGeneration}=${generation}`,
			`validatingadmissionpolicy/${policy.metadata.name}`,
			"--timeout=18s",
		]);
		assert.equal(waited.status, 0, waited.stderr);
		return getPolicy();
	};
	const writerOnly = {
		...policy,
		spec: { ...policy.spec, ...previewResourceScope(profile, true, false) },
	};
	const legacy = typedPolicy(json(create(writerOnly)).metadata.generation);
	const replacePolicy = (selected: GuardProfile) => {
		const current = getPolicy();
		const updated = json(
			kubectl(["replace", "-f", "-", "-o", "json"], {
				...policy,
				metadata: {
					...policy.metadata,
					resourceVersion: current.metadata.resourceVersion,
				},
				spec: { ...policy.spec, ...previewResourceScope(selected) },
			}),
		);
		const typed = typedPolicy(updated.metadata.generation);
		assert.deepEqual(typed.status.typeChecking, legacy.status.typeChecking);
	};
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
	const changedProgram = structuredClone(pod);
	const changedContainer = changedProgram.spec.containers[0];
	assert(changedContainer);
	changedContainer.command = ["/bin/false"];
	const writerResult = create(changedProgram, writer, true);
	assert.equal(writerResult.status, 1, writerResult.stdout);
	assert.match(writerResult.stderr, /P2_SOURCE_SAMPLE_POD/u);
	json(create(pod, writer));
	const get = (kind = "pod", objectName = name) =>
		json(kubectl(["get", kind, objectName, "-n", namespace, "-o", "json"]));
	type Patch = { op: string; path: string; value?: unknown };
	const patch = (
		identity: string,
		before: ReturnType<typeof get>,
		operations: Patch[],
		dryRun = true,
		subresource?: string,
	) =>
		kubectl([
			`--as=${identity}`,
			"--as-group=system:masters",
			"patch",
			before.kind.toLowerCase(),
			before.metadata.name,
			...(subresource ? [`--subresource=${subresource}`] : []),
			"-n",
			namespace,
			"--type=json",
			"--patch",
			JSON.stringify([
				{ op: "test", path: "/metadata/uid", value: before.metadata.uid },
				{
					op: "test",
					path: "/metadata/resourceVersion",
					value: before.metadata.resourceVersion,
				},
				...operations,
			]),
			...(dryRun ? ["--dry-run=server"] : []),
			"-o",
			"json",
		]);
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
	const otherPodName = "ordinary-preview-pod";
	json(
		create(
			{
				apiVersion: "v1",
				kind: "Pod",
				metadata: { namespace, name: otherPodName, annotations: {} },
				spec: {
					containers: [{ name: "fixture", image: "example.test/fixture:0" }],
					schedulingGates: [{ name: "fixture.example.test/hold" }],
				},
			},
			writer,
		),
	);
	const ordinary = get("pod", otherPodName);
	const statusChange: Patch = {
		op: "add",
		path: "/status/message",
		value: "scheduler status fixture",
	};
	const nodeBinding = {
		apiVersion: "v1",
		kind: "Binding",
		metadata: { name, namespace },
		target: { apiVersion: "v1", kind: "Node", name: "virtual-kubelet-eci-a" },
	};
	const bindPod = (dryRun: boolean) =>
		kubectl(
			[
				`--as=${scheduler}`,
				"--as-group=system:masters",
				"create",
				"--raw",
				`/api/v1/namespaces/${namespace}/pods/${name}/binding${dryRun ? "?dryRun=All" : ""}`,
				"-f",
				"-",
			],
			nodeBinding,
		);
	const checkIndependentOperations = () => {
		assert.equal(
			json(
				patch(scheduler, ordinary, [
					{
						op: "add",
						path: "/metadata/annotations",
						value: { [hint]: addHint().value },
					},
				]),
			).metadata.annotations[hint],
			addHint().value,
		);
		assert.equal(
			json(patch(scheduler, before, [statusChange], true, "status")).status
				.message,
			statusChange.value,
		);
		json(bindPod(true));
		assert.deepEqual(get("pod", otherPodName), ordinary);
		assert.deepEqual(get(), before);
	};
	checkIndependentOperations();
	refuse(patch(scheduler, before, [addHint()]));
	replacePolicy(profile);
	const waitForHint = async (expected: number) => {
		for (let attempt = 0; ; attempt++) {
			const result = patch(scheduler, before, [addHint()]);
			if (result.status === expected || attempt === 29) return result;
			await setTimeout(200);
		}
	};
	const simulated = json(await waitForHint(0));
	checkIndependentOperations();
	assert.equal(simulated.metadata.annotations[hint], addHint().value);
	assert.deepEqual(get(), before);

	// The successful hint dry-run above confirms the scheduler-aware policy is active.
	const gatedName = `preview-source-${"b".repeat(32)}`;
	const gatedPod = {
		...pod,
		metadata: {
			...pod.metadata,
			name: gatedName,
			labels: { [prefix + "preview-source-sample"]: gatedName },
		},
		spec: {
			...pod.spec,
			volumes: [{ name: "probe", configMap: { name: gatedName } }],
		},
	};
	refuse(
		create(
			{
				...gatedPod,
				metadata: {
					...gatedPod.metadata,
					annotations: {
						...gatedPod.metadata.annotations,
						[hint]: addHint().value,
					},
				},
			},
			scheduler,
			true,
		),
	);
	const writerPreview = json(create(gatedPod, writer, true));
	assert.deepEqual(
		writerPreview.spec.schedulingGates,
		gatedPod.spec.schedulingGates,
	);
	const absent = kubectl([
		"get",
		"pod",
		gatedName,
		"-n",
		namespace,
		"--ignore-not-found",
		"-o",
		"name",
	]);
	assert.equal(absent.status, 0, absent.stderr);
	assert.equal(absent.stdout, "");

	json(create(gatedPod, writer));
	const stillGated = get("pod", gatedName);
	assert.deepEqual(
		stillGated.spec.schedulingGates,
		gatedPod.spec.schedulingGates,
	);
	assert.equal(stillGated.metadata.annotations[hint], undefined);
	refuse(patch(scheduler, stillGated, [addHint()]));
	assert.deepEqual(get("pod", gatedName), stillGated);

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
	const materialMetadata = {
		...pod.metadata,
		annotations: { ...pod.metadata.annotations },
	};
	for (const [manifest, change] of [
		[
			{
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata: materialMetadata,
				data: { probe: "original" },
			},
			metadataChange("/data/probe", "changed"),
		],
		[
			{
				apiVersion: "networking.k8s.io/v1",
				kind: "NetworkPolicy",
				metadata: materialMetadata,
				spec: {
					podSelector: { matchLabels: pod.metadata.labels },
					policyTypes: ["Egress"],
					egress: [],
				},
			},
			metadataChange("/spec/egress", [{}]),
		],
	] as const) {
		const original = json(create(manifest, writer));
		json(patch(writer, original, [change]));
		refuse(patch(scheduler, original, [addHint(), change]));
		assert.deepEqual(get(manifest.kind), original);
	}
	const programUpdate = patch(scheduler, before, [
		addHint(),
		metadataChange("/spec/containers/0/command", ["/bin/false"]),
	]);
	assert.equal(programUpdate.status, 1, programUpdate.stdout);
	assert.match(
		programUpdate.stderr,
		/spec: Forbidden: pod updates may not change fields/u,
	);

	replacePolicy({ ...profile, namespaceUid: installationId });
	refuse(await waitForHint(1));
	assert.deepEqual(get(), before);
	replacePolicy({ ...profile, namespaceUid: undefined });
	json(await waitForHint(0));
	assert.deepEqual(get(), before);
	replacePolicy(profile);
	json(await waitForHint(0));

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
	json(bindPod(false));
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
