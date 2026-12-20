import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cp,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, parseAllDocuments, stringify } from "yaml";
import {
	atomicRolloutPeerV1,
	collectNetworkPolicyObservedV1,
	deriveNetworkPolicyDeploymentConfigV1,
	renderedWorkloadPlacementV1,
	validateNetworkPolicyEnforcementV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import {
	assembleEvidenceV1,
	buildEvidenceV1,
	cleanup,
	clientSource,
	loadRun,
	parseProbeOutput,
	probeLabelKeysV1,
	probePlanV1,
	recordProbeStepV1,
	settleProbeV1,
} from "../deploy/ack/networkpolicy-probe.mjs";
import {
	networkPolicyEvidenceSha256V1,
	networkPolicySpecV1,
	networkPolicyTemplateDigestsV1,
} from "../packages/platform-core/src/workload-network-policy.ts";
import { renderAckChart } from "./support/ack-chart.ts";
import {
	networkPolicyDeploymentConfig,
	platformSessionAdmission,
	previewAdmissionResponses,
	renderedEnforcementManifest,
	workerConfigurationInputs,
	workerConfigurationSource,
	workerPodLabels,
	writeNetworkPolicyEvidence,
} from "./support/networkpolicy-evidence.mjs";
import {
	cluster,
	ecsNode,
	nodeNames,
	virtualNode,
} from "./support/networkpolicy-probe-cluster.mjs";

// #4351: the probe pack renders from the Worker template, records the four steps per
// ECI node, and produces evidence the production gate accepts. Synthetic cluster only.
const image = `registry.example.test/probe/node@sha256:${"a".repeat(64)}`;
const namespace = "agent-infra";
async function harness(options = {}, targetNamespace = namespace) {
	const directory = await mkdtemp(join(tmpdir(), "np-probe-test-"));
	const config = networkPolicyDeploymentConfig();
	const { bootstrapInputsFile, renderedManifest: defaultManifest } =
		await workerConfigurationInputs(
			directory,
			workerConfigurationSource(config),
			{ namespace: targetNamespace },
		);
	const renderedManifest = options.plan?.renderedManifest ?? defaultManifest;
	const derived = await deriveNetworkPolicyDeploymentConfigV1({
		bootstrapInputsFile,
		renderedManifest,
		namespace: targetNamespace,
	});
	const world = cluster(options);
	world.state.workers = options.plan?.workers ?? [];
	world.state.mountedWorkerDigest = derived.workerConfigurationSha256;
	world.state.sessions = options.plan?.sessions ?? [];
	world.state.workerSecret = {
		metadata: {
			name: "np-gate-worker-config",
			namespace: targetNamespace,
			resourceVersion: "51",
			creationTimestamp: "2020-01-01T00:00:00Z",
		},
		immutable: true,
		data: {
			"configuration.mjs": Buffer.from(
				workerConfigurationSource(config),
			).toString("base64"),
		},
	};
	const plan = probePlanV1({
		runId: "abc123",
		namespace: targetNamespace,
		config: derived.config,
		workerConfigurationSha256: derived.workerConfigurationSha256,
		renderedManifest,
		nodes: world.nodes,
		workers: [],
		image,
		now: Date.now(),
		...options.plan,
	});
	const dir = join(directory, "run");
	for (const [file, content] of Object.entries(plan.files)) {
		const target = join(dir, file);
		await (await import("node:fs/promises")).mkdir(join(target, ".."), {
			recursive: true,
		});
		await writeFile(target, content);
	}
	await writeFile(join(dir, "run.json"), JSON.stringify(plan.run));
	const applyFile = async (index, file) =>
		world.apply(
			parse(await readFile(join(dir, "manifests", `n${index}`, file), "utf8")),
		);
	// A clock that moves one second per reading, ending before the real "now".
	let tick = Date.now() - 3_600_000;
	const clock = () => (tick += 1000);
	const record = (index, step, extra = {}) =>
		recordProbeStepV1({
			dir,
			index,
			step,
			kubectl: world.kubectl,
			exec: world.exec,
			namespace: targetNamespace,
			sleep: async () => {},
			now: clock,
			intervalMs: 1,
			settleMs: 600_000,
			...extra,
		});
	const swap = (index, from, to) => {
		world.kubectl(["delete", "networkpolicy", from]);
		return applyFile(index, to);
	};
	/** The operator's whole run for one node, mirroring plan.md. */
	const runNode = async (index) => {
		const entry = loadRun(dir).nodes[index];
		await applyFile(index, "target.deployment.yaml");
		await applyFile(index, "source-worker.pod.yaml");
		await applyFile(index, "source-other.pod.yaml");
		await applyFile(index, "policy-original.yaml");
		await record(index, "allow");
		await record(index, "nonWorker");
		world.kubectl(["delete", "networkpolicy", entry.names.original]);
		await applyFile(index, "policy-deny.yaml");
		await record(index, "deny");
		world.kubectl(["delete", "networkpolicy", entry.names.deny]);
		await applyFile(index, "policy-original.yaml");
		await record(index, "recovery");
	};
	return {
		directory,
		dir,
		world,
		plan,
		config: derived.config,
		inputs: derived,
		renderedManifest,
		record,
		runNode,
		swap,
		applyFile,
		assemble: (extra = {}) =>
			assembleEvidenceV1({
				dir,
				kubectl: world.kubectl,
				namespace: targetNamespace,
				inputs: { ...derived, renderedManifest },
				clusterId: "c0ffee0000",
				...extra,
			}),
	};
}

const code = (run) => {
	try {
		run();
	} catch (error) {
		return error.code;
	}
	return undefined;
};
const codeAsync = async (run) => {
	try {
		await run();
	} catch (error) {
		return error.code;
	}
	return undefined;
};

test("the plan renders from the Worker template for every ECI node and nothing else", async () => {
	const { plan, config, directory } = await harness();
	assert.deepEqual(
		plan.run.nodes.map((entry) => entry.node.name),
		nodeNames,
		"ECS nodes are not probe scope",
	);
	for (const entry of plan.run.nodes) {
		const original = parse(
			plan.files[`manifests/n${entry.index}/policy-original.yaml`],
		);
		assert.deepEqual(
			original.spec,
			networkPolicySpecV1({
				variant: "internal-only",
				config,
				substitutions: entry.substitutions,
			}),
		);
		assert.equal(
			entry.expectedPolicySha256,
			networkPolicyEvidenceSha256V1(original.spec, config),
		);
		const target = parse(
			plan.files[`manifests/n${entry.index}/target.deployment.yaml`],
		);
		assert.equal(target.metadata.namespace, namespace);
		assert.equal(
			target.spec.template.spec.nodeSelector["kubernetes.io/hostname"],
			entry.node.hostname,
		);
		assert.equal(
			target.spec.template.spec.nodeSelector.type,
			"virtual-kubelet",
		);
		assert.equal(target.spec.template.spec.automountServiceAccountToken, false);
		assert.equal(target.spec.template.spec.containers[0].image, image);
		// No manifest may carry a production label, and probe names stay in the run.
		for (const [file, text] of Object.entries(plan.files)) {
			assert.doesNotMatch(text, /&a\d|\*a\d/u, "no YAML aliases");
			const object = parse(text);
			assert.equal(
				JSON.stringify(object).includes('"agent-infra.agora.io/agent"'),
				false,
				`${file} carries the production owner label`,
			);
			assert.equal(object.metadata.labels[probeLabelKeysV1.run], "abc123");
			assert.match(object.metadata.name, /^np-probe-abc123-n\d-/u);
		}
	}
});

test("the plan refuses unpinned images, unsupported variants and unknown inputs", async () => {
	const rejected = async (plan) =>
		code(() =>
			probePlanV1({
				runId: "abc123",
				namespace,
				config: networkPolicyDeploymentConfig(),
				workerConfigurationSha256: "0".repeat(64),
				renderedManifest: "x",
				nodes: [],
				image,
				...plan,
			}),
		);
	assert.equal(await rejected({ image: "node:24" }), "PROBE_IMAGE_NOT_PINNED");
	assert.equal(await rejected({ runId: "ABC" }), "RUN_ID_INVALID");
	assert.equal(await rejected({ port: 80 }), "PROBE_PORT_INVALID");
	assert.equal(
		await rejected({ pullSecret: "Bad Name" }),
		"PULL_SECRET_INVALID",
	);
	assert.equal(await rejected({ variant: "nope" }), "PROBE_VARIANT_INVALID");
	for (const variant of ["multi-service-entry", "multi-service-migration"])
		assert.equal(await rejected({ variant }), "PROBE_VARIANT_UNSUPPORTED");
	const { directory } = await harness();
	const { renderedManifest } = await workerConfigurationInputs(
		directory,
		workerConfigurationSource(networkPolicyDeploymentConfig()),
	);
	const noNodes = code(() =>
		probePlanV1({
			runId: "abc123",
			namespace,
			config: networkPolicyDeploymentConfig(),
			workerConfigurationSha256: "0".repeat(64),
			renderedManifest,
			nodes: [ecsNode],
			image,
		}),
	);
	assert.equal(noNodes, "NO_CANDIDATE_NODE");
	const noHostname = structuredClone(virtualNode(nodeNames[0], 1));
	delete noHostname.metadata.labels["kubernetes.io/hostname"];
	assert.equal(
		code(() =>
			probePlanV1({
				runId: "abc123",
				namespace,
				config: networkPolicyDeploymentConfig(),
				workerConfigurationSha256: "0".repeat(64),
				renderedManifest,
				nodes: [noHostname],
				workers: [],
				image,
			}),
		),
		"NODE_HOSTNAME_LABEL_MISSING",
	);
});

test("a full run on every node assembles evidence the production gate accepts", async () => {
	const h = await harness();
	for (const index of [0, 1]) await h.runNode(index);
	const result = h.assemble();
	assert.equal(result.gate, "passed");
	assert.equal(result.probes, 2);
	assert.equal(result.candidateNodes, 2);
	const evidence = JSON.parse(
		await readFile(join(h.dir, "evidence.json"), "utf8"),
	);
	assert.equal(evidence.enforcer.version, "unobservable");
	assert.deepEqual(
		evidence.networkPolicy.templateSha256,
		networkPolicyTemplateDigestsV1(h.config),
	);
	// Labels come from the live Pods (the controller adds pod-template-hash).
	assert.equal(
		evidence.probes[0].policy.podLabels.target["pod-template-hash"],
		"abc",
	);
	assert.equal(evidence.probes[0].destination.controller.kind, "Deployment");
	assert.ok(
		Date.parse(evidence.probes[0].allow.at) <
			Date.parse(evidence.probes[0].deny.at),
	);
	assert.notEqual(
		evidence.probes[0].deny.policyUid,
		evidence.probes[0].policy.uid,
	);
	// The evidence carries no probe image, token or pod IP.
	const text = JSON.stringify(evidence);
	assert.doesNotMatch(text, /np-probe-ok|registry\.example/u);
});

test("steps must run in order, once, with the policy state they require", async () => {
	const h = await harness();
	const entry = loadRun(h.dir).nodes[0];
	await h.applyFile(0, "target.deployment.yaml");
	await h.applyFile(0, "source-worker.pod.yaml");
	await h.applyFile(0, "source-other.pod.yaml");
	await h.applyFile(0, "policy-original.yaml");
	assert.equal(await codeAsync(() => h.record(0, "deny")), "STEP_OUT_OF_ORDER");
	await h.record(0, "allow");
	assert.equal(
		await codeAsync(() => h.record(0, "allow")),
		"STEP_OUT_OF_ORDER",
	);
	await h.record(0, "nonWorker");
	// Deny without swapping the policies: the original still admits the Worker source.
	assert.equal(
		await codeAsync(() => h.record(0, "deny")),
		"PROBE_POLICY_STATE_INVALID",
	);
	h.world.kubectl(["delete", "networkpolicy", entry.names.original]);
	await h.applyFile(0, "policy-deny.yaml");
	await h.record(0, "deny");
	// Recovery with the deny-all still in place.
	assert.equal(
		await codeAsync(() => h.record(0, "recovery")),
		"PROBE_POLICY_STATE_INVALID",
	);
});

test("a live policy that differs from the rendered spec stops the step", async () => {
	const h = await harness();
	await h.applyFile(0, "target.deployment.yaml");
	await h.applyFile(0, "source-worker.pod.yaml");
	await h.applyFile(0, "source-other.pod.yaml");
	const policy = await h.applyFile(0, "policy-original.yaml");
	policy.spec.ingress[0].from[0].podSelector.matchLabels = { app: "widened" };
	assert.equal(
		await codeAsync(() => h.record(0, "allow")),
		"PROBE_POLICY_READBACK_MISMATCH",
	);
});

test("deny that never blocks, a leaking non-Worker source and exec failures stop the run", async () => {
	const noEnforcement = await harness({ enforce: false });
	await noEnforcement.applyFile(0, "target.deployment.yaml");
	await noEnforcement.applyFile(0, "source-worker.pod.yaml");
	await noEnforcement.applyFile(0, "source-other.pod.yaml");
	await noEnforcement.applyFile(0, "policy-original.yaml");
	await noEnforcement.record(0, "allow");
	assert.equal(
		await codeAsync(() => noEnforcement.record(0, "nonWorker")),
		"PROBE_NOT_BLOCKED",
	);
	const saved = JSON.parse(
		await readFile(join(noEnforcement.dir, "results", "n0.json"), "utf8"),
	);
	assert.equal(saved.failed.step, "nonWorker");
	assert.equal(saved.steps.nonWorker, undefined);
	assert.equal(
		code(() =>
			buildEvidenceV1({
				run: loadRun(noEnforcement.dir),
				resultsByIndex: new Map([[0, saved]]),
				live: {},
				config: noEnforcement.config,
				clusterId: "c0ffee0000",
			}),
		),
		"RESULTS_INCOMPLETE",
	);

	const broken = await harness();
	broken.world.state.failProbeExec = true;
	await broken.applyFile(0, "target.deployment.yaml");
	await broken.applyFile(0, "source-worker.pod.yaml");
	await broken.applyFile(0, "source-other.pod.yaml");
	await broken.applyFile(0, "policy-original.yaml");
	assert.equal(
		await codeAsync(() => broken.record(0, "allow")),
		"PROBE_EXEC_FAILED",
	);
});

test("a changed or restarted target Pod invalidates the run", async () => {
	const h = await harness();
	await h.applyFile(0, "target.deployment.yaml");
	await h.applyFile(0, "source-worker.pod.yaml");
	await h.applyFile(0, "source-other.pod.yaml");
	await h.applyFile(0, "policy-original.yaml");
	await h.record(0, "allow");
	const pod = [...h.world.objects.values()].find(
		(item) => item.metadata.name === "np-probe-abc123-n0-target-pod",
	);
	pod.status.containerStatuses[0].restartCount = 1;
	assert.equal(
		await codeAsync(() => h.record(0, "nonWorker")),
		"PROBE_TARGET_CHANGED",
	);
});

test("assembly refuses incomplete nodes, a changed node set and changed Worker inputs", async () => {
	const h = await harness();
	await h.runNode(0);
	assert.equal(
		code(() => h.assemble()),
		"RESULTS_INCOMPLETE",
	);
	await h.runNode(1);
	assert.equal(
		code(() =>
			h.assemble({
				inputs: {
					...h.inputs,
					renderedManifest: h.renderedManifest,
					workerConfigurationSha256: "f".repeat(64),
				},
			}),
		),
		"INPUTS_CHANGED_SINCE_RENDER",
	);
	assert.equal(
		code(() => h.assemble({ clusterId: "bad id" })),
		"CLUSTER_ID_INVALID",
	);
	assert.equal(
		code(() => h.assemble({ validForMs: 8 * 24 * 3_600_000 })),
		"VALIDITY_INVALID",
	);
	h.world.nodes.push(virtualNode("virtual-kubelet-cn-hangzhou-k", 3));
	assert.equal(
		code(() => h.assemble()),
		"NODE_SET_CHANGED",
	);
	assert.equal(
		await readdir(h.dir).then((files) => files.includes("evidence.json")),
		false,
		"no evidence file is written when the gate or the build refuses",
	);
});

test("negative evidence is refused by the production gate with the documented code", async () => {
	const h = await harness();
	for (const index of [0, 1]) await h.runNode(index);
	h.assemble();
	const evidence = JSON.parse(
		await readFile(join(h.dir, "evidence.json"), "utf8"),
	);
	const observed = {
		workers: [],
		kubeSystemNamespaceUid: h.world.state.kubeSystemUid,
		namespace: { name: namespace, uid: h.world.state.namespaceUid },
		nodes: h.world.nodes,
		controllers: [],
	};
	const judge = (mutate, now = Date.now()) => {
		const copy = structuredClone(evidence);
		mutate(copy);
		return code(() =>
			validateNetworkPolicyEnforcementV1({
				evidence: copy,
				deploymentConfig: h.config,
				renderedManifest: h.renderedManifest,
				observed,
				now,
			}),
		);
	};
	assert.equal(
		judge(() => {}),
		undefined,
	);
	assert.equal(
		judge((e) => (e.probes[0].recovery = null)),
		"PROBE_POSITIVE_MISSING",
	);
	assert.equal(
		judge((e) => (e.probes[0].deny.outcome = "connected")),
		"ENFORCEMENT_NOT_OBSERVED",
	);
	assert.equal(
		judge((e) => (e.probes[0].nonWorker.outcome = "connected")),
		"NON_WORKER_REACHABLE",
	);
	assert.equal(
		judge((e) => (e.probes[1].deny.outcome = "error")),
		"EVIDENCE_INVALID",
	);
	assert.equal(
		judge((e) => e.probes.pop()),
		"CANDIDATE_NODE_UNPROBED",
	);
	assert.equal(
		judge((e) => (e.probes[0].policy.podLabels.workerSource = { x: "y" })),
		"PROBE_LABELS_INCONSISTENT",
	);
	assert.equal(
		judge(
			(e) =>
				(e.probes[0].policy.podLabels.nonWorkerSource = {
					...e.probes[0].policy.podLabels.workerSource,
				}),
		),
		"PROBE_LABELS_INCONSISTENT",
	);
	assert.equal(
		judge(
			(e) =>
				(e.probes[0].policy.podLabels.workerSource[
					"agent-infra.agora.io/agent"
				] = "a"),
		),
		"PROBE_LABELS_FORBIDDEN",
	);
	assert.equal(
		judge((e) => (e.probes[0].policy.instantiatedSha256 = "0".repeat(64))),
		"PROBE_POLICY_MISMATCH",
	);
	assert.equal(
		judge(
			(e) => (e.networkPolicy.templateSha256["internal-only"] = "0".repeat(64)),
		),
		"NETWORKPOLICY_TEMPLATE_MISMATCH",
	);
	assert.equal(
		judge((e) => (e.probes[0].recovery.at = e.probes[0].allow.at)),
		"PROBE_ORDER_INVALID",
	);
	assert.equal(
		judge(() => {}, Date.now() + 8 * 24 * 3_600_000),
		"EVIDENCE_EXPIRED",
	);
	assert.equal(
		judge((e) => (e.nodes = e.nodes.slice(1))),
		"CANDIDATE_NODE_UNPROVEN",
	);
});

test("cleanup deletes only this run's objects, checks UIDs and reads absence back", async () => {
	const h = await harness();
	await h.runNode(0);
	const stray = h.world.apply({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: {
			name: "np-probe-abc123-stray",
			labels: { [probeLabelKeysV1.run]: "abc123" },
		},
		spec: { podSelector: {} },
	});
	assert.equal(
		code(() => cleanup({ dir: h.dir, kubectl: h.world.kubectl, namespace })),
		"CLEANUP_UNEXPECTED_OBJECT",
	);
	h.world.kubectl(["delete", "networkpolicy", stray.metadata.name]);
	const before = [...h.world.objects.values()].map((item) => item.metadata.uid);
	const mark = h.world.state.calls.length;
	const receipt = cleanup({ dir: h.dir, kubectl: h.world.kubectl, namespace });
	assert.equal(receipt.status, "cleaned");
	assert.equal(h.world.objects.size, 0);
	assert.deepEqual(receipt.deleted.map((item) => item.kind).sort(), [
		"deployment",
		"networkpolicy",
		"pod",
		"pod",
	]);
	for (const item of receipt.deleted) assert.ok(before.includes(item.uid));
	for (const call of h.world.state.calls
		.slice(mark)
		.filter((c) => c[0] === "delete"))
		assert.match(call[2], /^np-probe-abc123-n0-/u);
});

test("probe output and settling treat only known outcomes as results", async () => {
	assert.equal(
		parseProbeOutput('noise\n{"outcome":"connected"}\n'),
		"connected",
	);
	for (const bad of [
		"",
		"{}",
		'{"outcome":"ok"}',
		'{"outcome":"timeout","x":1}',
	])
		assert.equal(
			code(() => parseProbeOutput(bad)),
			"PROBE_OUTPUT_INVALID",
		);
	const run = (expect, outcomes) => {
		let n = 0;
		let clock = 0;
		return settleProbeV1({
			expect,
			sample: async () => outcomes[Math.min(n++, outcomes.length - 1)],
			sleep: async () => {
				clock += 5;
			},
			now: () => clock,
			intervalMs: 5,
			settleMs: 100,
		});
	};
	// Blocked needs three in a row; a connection in between restarts the count.
	assert.equal(
		(
			await run("blocked", [
				"timeout",
				"connected",
				"timeout",
				"refused",
				"reset",
			])
		).samples.length,
		5,
	);
	// An error is not blocked, so a step that only ever errors never settles as denied.
	assert.equal(
		await codeAsync(() => run("blocked", ["error"])),
		"PROBE_NOT_BLOCKED",
	);
	assert.equal(
		await codeAsync(() => run("connected", ["timeout"])),
		"PROBE_NOT_CONNECTED",
	);
	assert.equal(
		(await run("connected", ["timeout", "connected"])).outcome,
		"connected",
	);
});

test("p1 render reads platform admission and preserves the release manifest digest", async () => {
	const namespace = "agent-infra-preview-p1";
	const directory = await mkdtemp(join(tmpdir(), "np-probe-cli-"));
	const config = networkPolicyDeploymentConfig();
	const { bootstrapInputsFile, renderedManifest: chartOwnedManifest } =
		await workerConfigurationInputs(
			directory,
			workerConfigurationSource(config),
			{ namespace },
		);
	const objects = parseAllDocuments(chartOwnedManifest).map((d) => d.toJS());
	const admission = platformSessionAdmission(namespace);
	const renderedManifest = objects
		.filter(
			(item) =>
				!item.kind.startsWith("MutatingAdmission") &&
				!item.metadata?.name?.endsWith("-session-network-compute"),
		)
		.map((item) => stringify(item))
		.join("---\n");
	const renderedFile = join(directory, "rendered.yaml");
	await writeFile(renderedFile, renderedManifest);
	const calls = join(directory, "calls.log");
	const kubectl = join(directory, "kubectl.cjs");
	await writeFile(
		kubectl,
		`#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const args = process.argv.slice(2);
const pair = ${JSON.stringify(admission)};
if (process.env.PROBE_TEST_REPLACE_POLICY) pair[0].metadata.uid = "00000002-0000-4000-8000-000000000000";
const object = args.includes("mutatingadmissionpolicies") ? pair[0]
	: args.includes("mutatingadmissionpolicybindings") ? pair[1] : undefined;
process.stdout.write(JSON.stringify(object ?? { items: process.argv.includes("nodes") ? ${JSON.stringify([virtualNode(nodeNames[0], 1), ecsNode])} : [] }));
`,
		{ mode: 0o700 },
	);
	const dir = join(directory, "out");
	const env = {
		...process.env,
		ACK_NAMESPACE: namespace,
		ACK_BOOTSTRAP_INPUTS_FILE: bootstrapInputsFile,
		ACK_RENDERED_MANIFEST_FILE: renderedFile,
		KUBECTL_BIN: kubectl,
		NP_PROBE_IMAGE: image,
	};
	const script = join(
		import.meta.dirname,
		"../deploy/ack/networkpolicy-probe.mjs",
	);
	const result = spawnSync(
		process.execPath,
		[script, "render", "--dir", dir, "--run-id", "abc123"],
		{ encoding: "utf8", env },
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).files, 5);
	for (const line of (await readFile(calls, "utf8")).trim().split("\n"))
		assert.equal(JSON.parse(line).includes("get"), true, line);
	const run = loadRun(dir);
	assert.equal(run.nodes.length, 1);
	assert.equal(
		run.renderedManifestSha256,
		createHash("sha256").update(renderedManifest).digest("hex"),
	);
	assert.match(run.platformSessionAdmissionSha256, /^[a-f0-9]{64}$/u);
	const replaced = spawnSync(
		process.execPath,
		[script, "assemble", "--dir", dir],
		{
			encoding: "utf8",
			env: { ...env, PROBE_TEST_REPLACE_POLICY: "1" },
		},
	);
	assert.equal(replaced.status, 2);
	assert.equal(JSON.parse(replaced.stderr).code, "INPUTS_CHANGED_SINCE_RENDER");
	const again = spawnSync(
		process.execPath,
		[script, "render", "--dir", dir, "--run-id", "abc123"],
		{ encoding: "utf8", env },
	);
	assert.equal(again.status, 2);
	assert.equal(JSON.parse(again.stderr).code, "RUN_EXISTS");
	const unpinned = spawnSync(
		process.execPath,
		[script, "render", "--dir", join(directory, "out2"), "--run-id", "abc123"],
		{ encoding: "utf8", env: { ...env, NP_PROBE_IMAGE: "node:24" } },
	);
	assert.equal(JSON.parse(unpinned.stderr).code, "PROBE_IMAGE_NOT_PINNED");
});

test("p3 assembled evidence binds the same Agent installation as the measured probe steps", async (t) => {
	const platformAgentAdmissionSha256 = "b".repeat(64);
	const h = await harness(
		{ plan: { platformAgentAdmissionSha256 } },
		"agent-infra-preview-p3",
	);
	t.after(() => rm(h.directory, { recursive: true, force: true }));
	for (const entry of h.plan.run.nodes) await h.runNode(entry.index);
	h.assemble({
		inputs: {
			...h.inputs,
			renderedManifest: h.renderedManifest,
			platformAgentAdmissionSha256,
		},
	});
	const evidence = JSON.parse(
		await readFile(join(h.dir, "evidence.json"), "utf8"),
	);
	assert.equal(
		evidence.namespace.platformAgentAdmissionSha256,
		platformAgentAdmissionSha256,
	);
	const validate = (digest) =>
		validateNetworkPolicyEnforcementV1({
			evidence,
			deploymentConfig: h.config,
			renderedManifest: h.renderedManifest,
			platformAgentAdmissionSha256: digest,
			observed: {
				workers: [],
				controllers: [],
				nodes: h.world.nodes,
				kubeSystemNamespaceUid: h.world.state.kubeSystemUid,
				namespace: {
					name: evidence.namespace.name,
					uid: h.world.state.namespaceUid,
				},
			},
		});
	assert.equal(
		code(() => validate(platformAgentAdmissionSha256)),
		undefined,
	);
	assert.equal(
		code(() => validate("a".repeat(64))),
		"AGENT_ADMISSION_UNPROVEN",
	);
	evidence.namespace.platformAgentAdmissionSha256 = "invalid";
	assert.equal(
		code(() => validate("invalid")),
		"EVIDENCE_INVALID",
	);
	evidence.namespace.name = "agent-infra-preview-p2";
	evidence.namespace.platformAgentAdmissionSha256 =
		platformAgentAdmissionSha256;
	assert.equal(
		code(() => validate(platformAgentAdmissionSha256)),
		"EVIDENCE_INVALID",
	);
});

test("p3 probe verifies the selected Agent pair and pins its installation across render and assemble", async (t) => {
	const namespace = "agent-infra-preview-p3";
	const namespaceUid = "11111111-1111-4111-8111-111111111111";
	const installationId = "33333333-3333-4333-8333-333333333333";
	const directory = await mkdtemp(join(tmpdir(), "np-p3-probe-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const fixture = await writeNetworkPolicyEvidence(directory, {
		namespace,
		namespaceUid,
		kubeSystemNamespaceUid: "22222222-2222-4222-8222-222222222222",
	});
	const manifest = parseAllDocuments(fixture.rendered)
		.map((doc) => doc.toJS())
		.filter((item) => !item.kind.includes("AdmissionPolicy"))
		.map((item) => stringify(item))
		.join("---\n");
	const rendered = join(directory, "rendered.yaml");
	await writeFile(rendered, manifest);
	const responses = join(directory, "responses.json");
	const setInstallation = async (id) =>
		writeFile(
			responses,
			JSON.stringify({
				...fixture.responses,
				...previewAdmissionResponses("p3", namespaceUid, id),
				"nodes/-o": { items: [virtualNode(nodeNames[0], 1), ecsNode] },
			}),
		);
	await setInstallation(installationId);
	const kubectl = join(directory, "kubectl.cjs");
	await writeFile(
		kubectl,
		`#!${process.execPath}
const args = process.argv.slice(2);
const i = args.indexOf("get");
if (i < 0) process.exit(1);
const objects = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(responses)}, "utf8"));
const object = objects[args[i + 1] + "/" + args[i + 2]];
if (object) process.stdout.write(JSON.stringify(object));
else if (!args.includes("--ignore-not-found")) process.exit(1);
`,
		{ mode: 0o700 },
	);
	const dir = join(directory, "out");
	const run = (command, slot, target = namespace) =>
		spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, "../deploy/ack/networkpolicy-probe.mjs"),
				command,
				"--dir",
				dir,
				"--run-id",
				"abc123",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					ACK_NAMESPACE: target,
					ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: slot,
					ACK_BOOTSTRAP_INPUTS_FILE: fixture.env.ACK_BOOTSTRAP_INPUTS_FILE,
					ACK_RENDERED_MANIFEST_FILE: rendered,
					KUBECTL_BIN: kubectl,
					NP_PROBE_IMAGE: image,
				},
			},
		);
	for (const [slot, target] of [
		["p4", "agent-infra-preview-p4"],
		["p5", "agent-infra-preview-p5"],
		["p3", "agent-infra"],
		["p3", "agent-infra-preview-p2"],
		[undefined],
		["p2"],
		["p4"],
		["p3 "],
	]) {
		const rejected = run("render", slot, target);
		assert.equal(rejected.status, 2, rejected.stdout);
		assert.equal(JSON.parse(rejected.stderr).code, "AGENT_ADMISSION_UNPROVEN");
	}
	for (const change of [
		([worker]) => {
			worker.metadata.namespace = "agent-infra-preview-p2";
		},
		([worker]) => {
			worker.metadata.name = "other";
		},
		(docs) => docs.push(structuredClone(docs[0])),
		(docs) =>
			docs.push({
				kind: "Deployment",
				metadata: { name: "agent-infra-worker" },
			}),
		(docs) =>
			docs.push({
				kind: "ValidatingAdmissionPolicy",
				metadata: { name: "agent-infra-preview-p2-agent-workload-eci" },
			}),
		(docs) =>
			docs.push({
				kind: "ValidatingAdmissionPolicyBinding",
				metadata: { name: "other" },
				spec: { policyName: "agent-infra-preview-p2-agent-workload-eci" },
			}),
	]) {
		const docs = parseAllDocuments(manifest).map((doc) => doc.toJS());
		change(docs);
		await writeFile(rendered, docs.map((doc) => stringify(doc)).join("---\n"));
		const rejected = run("render", "p3");
		assert.equal(rejected.status, 2, rejected.stdout);
		assert.equal(JSON.parse(rejected.stderr).code, "RENDERED_MANIFEST_INVALID");
	}
	await writeFile(rendered, manifest);
	const prepared = run("render", "p3");
	assert.equal(prepared.status, 0, prepared.stderr);
	assert.equal(JSON.parse(prepared.stdout).files, 5);
	await setInstallation("44444444-4444-4444-8444-444444444444");
	for (const command of ["probe", "assemble"]) {
		const rejected = run(command, "p3");
		assert.equal(rejected.status, 2);
		assert.equal(
			JSON.parse(rejected.stderr).code,
			"INPUTS_CHANGED_SINCE_RENDER",
		);
	}
});

async function atomicProbeCliFixture(t, namespace, databaseOnly = false) {
	const placement = { architecture: "amd64", legacyUnplaced: "reject" };
	const target = renderedEnforcementManifest(namespace, placement);
	const targetDocs = parseAllDocuments(target).map((doc) => doc.toJS());
	const peer = renderedEnforcementManifest(
		namespace,
		{ ...placement, compute: "acs" },
		"amd64",
		[],
		"acs",
	);
	// Reuse the synthetic probe Pods and actual four-step recordings for both backends.
	const h = await harness(
		{
			plan: {
				renderedManifest: target,
				workers: [targetDocs[0]],
				liveAdmission: ["eci", "acs"],
			},
		},
		namespace,
	);
	t.after(() => rm(h.directory, { recursive: true, force: true }));
	for (const entry of h.plan.run.nodes) await h.runNode(entry.index);
	h.world.state.calls.length = 0;
	h.assemble();
	const reads = [
		...h.world.state.calls,
		["get", "secret", "np-gate-worker-config", "-o", "json"],
	];
	const replies = Object.fromEntries(
		reads.map((args) => [JSON.stringify(args), h.world.kubectl(args)]),
	);
	for (const doc of targetDocs.filter((doc) =>
		doc.metadata.name.endsWith("-session-network-compute"),
	)) {
		const policy = doc.kind === "ValidatingAdmissionPolicy";
		if (policy) {
			doc.metadata.generation = 1;
			doc.status = { observedGeneration: databaseOnly ? 0 : 1 };
		}
		const key = [
			"get",
			policy
				? "validatingadmissionpolicies"
				: "validatingadmissionpolicybindings",
			doc.metadata.name,
			"--ignore-not-found",
			"-o",
			"json",
		];
		replies[JSON.stringify(key)] = JSON.stringify(doc);
	}
	const kubectl = join(h.directory, "kubectl");
	await writeFile(
		kubectl,
		`#!${process.execPath}
const args=process.argv.slice(2);
const raw=${JSON.stringify(replies)}[JSON.stringify(args.slice(args.indexOf("get")))];
if(raw===undefined) process.exit(1);
process.stdout.write(raw);
`,
		{ mode: 0o700 },
	);
	const { bootstrapInputsFile } = await workerConfigurationInputs(
		h.directory,
		workerConfigurationSource(h.config),
		{ namespace },
	);
	const rendered = join(h.directory, "target.yaml");
	const recovery = join(h.directory, "atomic.yaml");
	await writeFile(rendered, target);
	if (databaseOnly) {
		const bootstrap = renderAckChart(
			{ bootstrap: { databaseOnly: true }, postgres: { enabled: true } },
			namespace,
		);
		assert.equal(bootstrap.status, 0, bootstrap.stderr);
		await writeFile(recovery, bootstrap.stdout);
	} else {
		await writeFile(recovery, peer);
	}
	const dir = join(h.directory, "paired");
	const run = (command, path = dir, extra = {}) =>
		spawnSync(
			process.execPath,
			[
				join(import.meta.dirname, "../deploy/ack/networkpolicy-probe.mjs"),
				command,
				"--dir",
				path,
				"--run-id",
				"abc123",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					AGENT_INFRA_RELEASE_FILE: "",
					AGENT_INFRA_SOURCE_WORKTREE: "",
					AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE: "",
					AGENT_INFRA_NETWORKPOLICY_RELEASE_REVISIONS: "",
					ACK_NAMESPACE: namespace,
					ACK_RENDERED_MANIFEST_FILE: rendered,
					ACK_ATOMIC_PEER_MANIFEST_FILE: recovery,
					ACK_BOOTSTRAP_INPUTS_FILE: bootstrapInputsFile,
					ACK_CLUSTER_ID: "c0ffee0000",
					NP_PROBE_IMAGE: image,
					KUBECTL_BIN: kubectl,
					...extra,
				},
			},
		);
	const planned = run("render");
	assert.equal(planned.status, 0, planned.stderr);
	assert.deepEqual(
		loadRun(dir).nodes.map((n) => [n.node.name, n.compute]),
		nodeNames.flatMap((name) => [
			[name, "eci"],
			[name, "acs"],
		]),
	);
	await cp(join(h.dir, "results"), join(dir, "results"), { recursive: true });
	return { run, dir, directory: h.directory, recovery, target, placement };
}

test("CLI measures an ACS atomic recovery candidate after its Workers have drained", async (t) => {
	const { run, dir, directory, recovery, target, placement } =
		await atomicProbeCliFixture(t, "ack-probe-fixture");
	const assembled = run("assemble");
	assert.equal(assembled.status, 0, assembled.stderr);
	const evidence = JSON.parse(
		await readFile(join(dir, "evidence.json"), "utf8"),
	);
	assert.deepEqual(evidence.placement.computes, {
		agent: "eci",
		session: "eci",
	});
	assert.deepEqual(
		evidence.probes.map((p) => p.destination.compute),
		["eci", "acs", "eci", "acs"],
	);
	await writeFile(recovery, target);
	assert.equal(
		JSON.parse(run("assemble").stderr).code,
		"INPUTS_CHANGED_SINCE_RENDER",
	);
	assert.equal(
		JSON.parse(
			run("assemble", dir, { ACK_ATOMIC_PEER_MANIFEST_FILE: "" }).stderr,
		).code,
		"INPUTS_CHANGED_SINCE_RENDER",
	);
	await writeFile(
		recovery,
		renderedEnforcementManifest("wrong-namespace", placement),
	);
	assert.equal(
		JSON.parse(run("render", join(directory, "invalid")).stderr).code,
		"RENDERED_MANIFEST_INVALID",
	);
});

test("assembling a production probe binds the platform admission of its atomic recovery", async (t) => {
	const chart = renderAckChart({
		agentWorkloadScheduling: { enabled: true, legacyUnplaced: "reject" },
		sessionRuntimeScheduling: { enabled: true, compute: "acs" },
	});
	assert.equal(chart.status, 0, chart.stderr);
	const documents = parseAllDocuments(chart.stdout)
		.map((doc) => doc.toJS())
		.filter(Boolean);
	const admissionNames = new Set([
		"agent-infra-session-eci",
		"agent-infra-session-network-compute",
	]);
	const admission = documents.filter((doc) =>
		admissionNames.has(doc.metadata.name),
	);
	assert.equal(admission.length, 4);
	for (const [index, object] of admission.entries()) {
		Object.assign(object.metadata, {
			uid: `11111111-1111-4111-8111-11111111111${index}`,
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: {
				"meta.helm.sh/release-name": "agent-infra",
				"meta.helm.sh/release-namespace": "agent-infra",
			},
		});
	}
	const worker = documents.find(
		(doc) =>
			doc.kind === "Deployment" && doc.metadata.name === "agent-infra-worker",
	);
	const workerPlacement = worker.spec.template.spec.containers
		.find((container) => container.name === "platform-worker")
		.env.filter((entry) => entry.name.endsWith("_PLACEMENT"));
	const synthetic = parseAllDocuments(renderedEnforcementManifest(namespace))
		.map((doc) => doc.toJS())
		.filter((doc) => !admissionNames.has(doc.metadata.name));
	synthetic[0].spec.template.spec.containers[0].env.push(...workerPlacement);
	const toManifest = (docs) => docs.map((doc) => stringify(doc)).join("---\n");
	const renderedManifest = toManifest([...synthetic, ...admission]);
	const peerManifest = toManifest(synthetic);
	const readPeer = () =>
		atomicRolloutPeerV1(peerManifest, namespace, ([verb, resource, name]) => {
			assert.equal(verb, "get");
			const object = admission.find(
				(item) =>
					item.metadata.name === name &&
					item.kind.toLowerCase().replace(/policy$/u, "policie") + "s" ===
						resource,
			);
			assert.ok(object);
			return JSON.stringify(object);
		});

	const h = await harness({
		plan: { renderedManifest, atomicPeer: readPeer() },
	});
	t.after(() => rm(h.directory, { recursive: true, force: true }));
	for (const entry of h.plan.run.nodes) await h.runNode(entry.index);
	const assemble = () =>
		h.assemble({
			inputs: { ...h.inputs, renderedManifest, atomicPeer: readPeer() },
		});
	assert.equal(assemble().gate, "passed");
	admission[0].metadata.uid = "22222222-2222-4222-8222-222222222222";
	assert.equal(code(assemble), "INPUTS_CHANGED_SINCE_RENDER");
});

test("production CLI requires Worker source even without a distinct recovery image", async (t) => {
	for (const [name, databaseOnly] of [
		["same Worker image", false],
		["database-only peer", true],
	]) {
		await t.test(name, async (subtest) => {
			const { run, dir } = await atomicProbeCliFixture(
				subtest,
				namespace,
				databaseOnly,
			);
			const refused = run("assemble");
			assert.equal(refused.status, 2, refused.stdout || refused.stderr);
			assert.deepEqual(JSON.parse(refused.stderr), {
				status: "failed",
				scope: "networkpolicy-probe",
				code: "DEPLOY_EXECUTOR_SOURCE_INVALID",
			});
			await assert.rejects(readFile(join(dir, "evidence.json")), {
				code: "ENOENT",
			});
		});
	}
});

// The client runs inside a source Pod. Once the TCP handshake has completed the
// connection was not blocked, so nothing after it may be recorded as blocked.
// For reset fixtures, notify the server only after Node delivers the client's
// connect event. An immediate server-side RST can win that event on Linux.
const signalClientConnect = `{
	const net = require("node:net");
	const connect = net.connect;
	net.connect = (...args) => {
		const socket = connect(...args);
		socket.once("connect", () => socket.write("ready"));
		return socket;
	};
}
`;
async function clientAgainst(behavior, options) {
	const directory = await mkdtemp(join(tmpdir(), "np-client-"));
	const serverFile = join(directory, "server.cjs");
	await writeFile(
		serverFile,
		`const net=require("net");
const behavior=${JSON.stringify(behavior)};
const server=net.createServer((s)=>{
	s.on("error",()=>{});
	if(behavior==="silent")return;
	if(behavior==="reset")return s.once("data",()=>s.resetAndDestroy());
	if(behavior==="partial-then-reset")return s.once("data",()=>{s.write("np-probe-");setTimeout(()=>s.resetAndDestroy(),50);});
	if(behavior==="wrong")return s.end("something else");
	if(behavior==="empty-close")return s.end();
	if(behavior==="token")return s.end("np-probe-ok:t");
});
server.listen(0,"127.0.0.1",()=>process.stdout.write(String(server.address().port)+"\\n"));
`,
	);
	const { spawn } = await import("node:child_process");
	const source =
		behavior === "reset" || behavior === "partial-then-reset"
			? signalClientConnect + clientSource
			: clientSource;
	const child = spawn(process.execPath, [serverFile], {
		stdio: ["ignore", "pipe", "ignore"],
	});
	const port = await new Promise((resolve) =>
		child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
	);
	try {
		return await new Promise((resolve) => {
			const client = spawn(
				process.execPath,
				[
					...(options?.preload ? ["-r", options.preload] : []),
					"-e",
					source,
					"127.0.0.1",
					String(port),
					"np-probe-ok:t",
					String(options?.timeoutMs ?? 400),
				],
				{ stdio: ["ignore", "pipe", "ignore"] },
			);
			let out = "";
			client.stdout.on("data", (chunk) => (out += chunk));
			client.on("close", () => resolve(JSON.parse(out.trim()).outcome));
		});
	} finally {
		child.kill();
	}
}

test("the probe client never records a connection that completed the handshake as blocked", async () => {
	assert.equal(await clientAgainst("token"), "connected");
	// Handshake completed, then nothing, a reset, or the wrong bytes: not blocked.
	assert.equal(await clientAgainst("silent"), "error");
	assert.equal(await clientAgainst("reset"), "error");
	assert.equal(await clientAgainst("partial-then-reset"), "error");
	assert.equal(await clientAgainst("wrong"), "error");
	assert.equal(await clientAgainst("empty-close"), "error");
});

test("the probe client records only pre-handshake failures as blocked", async () => {
	const directory = await mkdtemp(join(tmpdir(), "np-client-stub-"));
	const refusedPreload = join(directory, "connection-refused.cjs");
	await writeFile(
		refusedPreload,
		`const net = require("node:net");
net.connect = () => {
	const socket = new net.Socket();
	const error = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
	// Deliver the error after the client has registered its socket listeners.
	process.nextTick(() => socket.destroy(error));
	return socket;
};
`,
	);
	assert.equal(
		await clientAgainst("token", { preload: refusedPreload }),
		"refused",
	);
	// A handshake that never completes times out.
	const preload = join(directory, "never-connect.cjs");
	await writeFile(
		preload,
		// A socket whose handshake never completes: no `connect`, only its idle timer.
		`const net=require("net");const { EventEmitter }=require("events");
net.connect=()=>Object.assign(new EventEmitter(),{setTimeout(ms){setTimeout(()=>this.emit("timeout"),ms);}});\n`,
	);
	assert.equal(await clientAgainst("silent", { preload }), "timeout");
});

test("assembly stops when the gate rejects what the builder accepted, and when a live policy was changed", async () => {
	const h = await harness();
	for (const index of [0, 1]) await h.runNode(index);
	const live = (name) =>
		[...h.world.objects.values()].find((item) => item.metadata.name === name);
	// A source whose live labels contain the production Worker selector: the builder
	// reports what it read, only the gate judges it.
	const source = live("np-probe-abc123-n0-src-worker");
	const original = structuredClone(source.metadata.labels);
	Object.assign(source.metadata.labels, workerPodLabels);
	assert.equal(
		code(() => h.assemble()),
		"PROBE_LABELS_FORBIDDEN",
	);
	assert.equal(
		await readdir(h.dir).then((files) => files.includes("evidence.json")),
		false,
	);
	source.metadata.labels = original;
	// The policy that is live at assembly time differs from the rendered one.
	const policy = live("np-probe-abc123-n1-allow");
	const spec = structuredClone(policy.spec);
	policy.spec.ingress[0].ports[0].port = 18081;
	assert.equal(
		code(() => h.assemble()),
		"PROBE_POLICY_READBACK_MISMATCH",
	);
	policy.spec = spec;
	assert.equal(h.assemble().gate, "passed");
});

test("every step records the policy UID that was live; recovery runs under the re-created policy", async () => {
	const h = await harness();
	await h.runNode(0);
	const { steps } = JSON.parse(
		await readFile(join(h.dir, "results", "n0.json"), "utf8"),
	);
	assert.equal(steps.allow.policyUid, steps.nonWorker.policyUid);
	assert.notEqual(steps.deny.policyUid, steps.allow.policyUid);
	assert.notEqual(steps.recovery.policyUid, steps.allow.policyUid);
	assert.notEqual(steps.recovery.policyUid, steps.deny.policyUid);
});

test("every cluster command is bound to the namespace the run was rendered for", async () => {
	const h = await harness();
	await h.runNode(0);
	await h.runNode(1);
	const other = "other-namespace";
	assert.equal(
		code(() =>
			cleanup({ dir: h.dir, kubectl: h.world.kubectl, namespace: other }),
		),
		"RUN_NAMESPACE_MISMATCH",
	);
	assert.equal(
		await codeAsync(() => h.record(0, "allow", { namespace: other })),
		"RUN_NAMESPACE_MISMATCH",
	);
	assert.equal(
		code(() => h.assemble({ namespace: other })),
		"RUN_NAMESPACE_MISMATCH",
	);
	assert.equal(h.world.objects.size > 0, true, "nothing was deleted");
	// run.json decides what cleanup may delete, so its names are re-validated.
	const run = loadRun(h.dir);
	run.nodes[0].names.target = "np-probe-other-n0-target";
	await writeFile(join(h.dir, "run.json"), JSON.stringify(run));
	assert.equal(
		code(() => cleanup({ dir: h.dir, kubectl: h.world.kubectl, namespace })),
		"RUN_FILE_INVALID",
	);
	run.nodes[0].names.target = "kube-system";
	await writeFile(join(h.dir, "run.json"), JSON.stringify(run));
	assert.equal(
		code(() => cleanup({ dir: h.dir, kubectl: h.world.kubectl, namespace })),
		"RUN_FILE_INVALID",
	);
});

test("cleanup stops when an object was replaced between listing and deletion", async () => {
	const h = await harness();
	await h.runNode(0);
	let swapped = false;
	const kubectl = (args) => {
		// The first single-object read after the listing sees a different UID.
		if (!swapped && args[0] === "get" && args[2]?.startsWith("np-probe-")) {
			swapped = true;
			const object = JSON.parse(h.world.kubectl(args));
			object.metadata.uid = "99999999-0000-4000-8000-000000000000";
			return JSON.stringify(object);
		}
		return h.world.kubectl(args);
	};
	const mark = h.world.state.calls.length;
	assert.equal(
		code(() => cleanup({ dir: h.dir, kubectl, namespace })),
		"CLEANUP_UID_CHANGED",
	);
	assert.equal(
		h.world.state.calls.slice(mark).filter((call) => call[0] === "delete")
			.length,
		0,
	);
	// A re-run after the cause is gone completes.
	assert.equal(
		cleanup({ dir: h.dir, kubectl: h.world.kubectl, namespace }).status,
		"cleaned",
	);
});

test("ACS maintenance with ECI business requires both backends on every candidate node", async () => {
	const renderedManifest = renderedEnforcementManifest(
		namespace,
		{
			architecture: "amd64",
			legacyUnplaced: "retain-until-lifecycle",
			compute: "eci",
		},
		"amd64",
		[
			{ name: "PLATFORM_MAINTENANCE_IMAGE", value: image },
			{
				name: "AGENT_INFRA_MAINTENANCE_PLACEMENT",
				value: JSON.stringify({
					architecture: "amd64",
					legacyUnplaced: "retain-until-lifecycle",
					compute: "acs",
				}),
			},
		],
	);
	const h = await harness({ plan: { renderedManifest } });
	assert.equal(h.plan.run.nodes.length, nodeNames.length * 2);
	for (const node of h.plan.run.nodes) await h.runNode(node.index);
	assert.equal(h.assemble().gate, "passed");
	const evidence = JSON.parse(await readFile(join(h.dir, "evidence.json")));
	evidence.probes = evidence.probes.filter(
		(p) => p.destination.compute === "eci",
	);
	assert.equal(
		code(() =>
			validateNetworkPolicyEnforcementV1({
				evidence,
				deploymentConfig: h.config,
				renderedManifest,
				observed: {
					kubeSystemNamespaceUid: h.world.state.kubeSystemUid,
					namespace: { name: namespace, uid: h.world.state.namespaceUid },
					nodes: h.world.nodes,
					controllers: [],
					workers: [],
				},
			}),
		),
		"CANDIDATE_NODE_UNPROBED",
	);
});

test("a mixed release records both backends per node and rejects changed placement or compute", async () => {
	const h = await harness({
		plan: {
			renderedManifest: renderedEnforcementManifest(namespace, {
				architecture: "amd64",
				legacyUnplaced: "reject",
				compute: "acs",
			}),
		},
	});
	assert.equal(h.plan.run.nodes.length, nodeNames.length * 2);
	for (const name of nodeNames)
		assert.deepEqual(
			h.plan.run.nodes
				.filter((entry) => entry.node.name === name)
				.map((entry) => entry.compute)
				.sort(),
			["acs", "eci"],
		);
	for (const entry of h.plan.run.nodes) {
		const pod = parse(
			h.plan.files[`manifests/n${entry.index}/target.deployment.yaml`],
		).spec.template;
		assert.equal(
			pod.metadata.labels["alibabacloud.com/acs"],
			entry.compute === "acs" ? "true" : undefined,
		);
		if (entry.compute === "acs") {
			assert.equal(pod.spec.nodeSelector["kubernetes.io/hostname"], undefined);
			assert.equal(pod.spec.nodeName, entry.node.name);
			assert.equal(
				pod.metadata.annotations[
					"network.alibabacloud.com/enable-network-policy-agent"
				],
				"true",
			);
		}
	}
	for (const entry of h.plan.run.nodes) await h.runNode(entry.index);
	assert.equal(h.assemble().gate, "passed");
	for (const compute of ["eci", "acs"]) {
		const probe = h.plan.run.nodes.find((node) => node.compute === compute);
		const annotations = h.world.objects.get(`pod/${probe.names.target}-pod`)
			.metadata.annotations;
		const [key, conflicting] =
			compute === "acs"
				? ["k8s.aliyun.com/eci-instance-id", "eci-conflict"]
				: ["alibabacloud.com/instance-id", "acs-conflict"];
		const original = annotations[key];
		annotations[key] = conflicting;
		assert.equal(
			code(() => h.assemble()),
			"PROBE_COMPUTE_MISMATCH",
		);
		if (original === undefined) delete annotations[key];
		else annotations[key] = original;
	}
	const eci = h.plan.run.nodes.find((node) => node.compute === "eci");
	const eciLabels = h.world.objects.get(`pod/${eci.names.target}-pod`).metadata
		.labels;
	eciLabels["alibabacloud.com/acs"] = "true";
	assert.equal(
		code(() => h.assemble()),
		"PROBE_COMPUTE_MISMATCH",
	);
	delete eciLabels["alibabacloud.com/acs"];
	const entry = h.plan.run.nodes.find((node) => node.compute === "acs");
	const target = h.world.objects.get(`pod/${entry.names.target}-pod`);
	target.spec.nodeName = "unexpected-node";
	assert.equal(
		code(() => h.assemble()),
		"PROBE_TARGET_CHANGED",
	);
	target.spec.nodeName = entry.node.name;
	target.metadata.annotations["alibabacloud.com/instance-id"] = "eci-wrong";
	assert.equal(
		code(() => h.assemble()),
		"PROBE_COMPUTE_MISMATCH",
	);
});

test("an ACS pair also probes adopted ECI controllers before allowing their retention", async () => {
	const h = await harness({
		plan: {
			renderedManifest: renderedEnforcementManifest(
				namespace,
				{ architecture: "amd64", legacyUnplaced: "reject", compute: "acs" },
				"amd64",
				[],
				"acs",
			),
			controllers: [
				{
					metadata: {
						annotations: {
							"agent-infra.agora.io/agent-workload-placement": "amd64",
						},
					},
				},
			],
		},
	});
	assert.equal(h.plan.run.nodes.length, nodeNames.length * 2);
});

test("a rolling ACS deployment covers the last ECI writer on each candidate node", async () => {
	const renderedManifest = renderedEnforcementManifest(
		namespace,
		{ architecture: "amd64", legacyUnplaced: "reject", compute: "acs" },
		"amd64",
		[],
		"acs",
	);
	const oldPodSpec = parseAllDocuments(
		renderedEnforcementManifest(namespace, {
			architecture: "amd64",
			legacyUnplaced: "reject",
		}),
	)[0].toJS().spec.template.spec;
	const old = {
		kind: "ReplicaSet",
		spec: { replicas: 0, template: { spec: oldPodSpec } },
		status: { replicas: 1 },
	};
	const h = await harness({ plan: { renderedManifest, workers: [old] } });
	assert.deepEqual(
		[...new Set(h.plan.run.nodes.map((node) => node.compute))].sort(),
		["acs", "eci"],
	);
	for (const node of h.plan.run.nodes) await h.runNode(node.index);
	assert.equal(h.assemble().gate, "passed");
	const evidence = JSON.parse(await readFile(join(h.dir, "evidence.json")));
	const observed = {
		kubeSystemNamespaceUid: h.world.state.kubeSystemUid,
		namespace: { name: namespace, uid: h.world.state.namespaceUid },
		nodes: h.world.nodes,
		controllers: [],
		workers: [old],
		workerSources: new Map([
			[
				"np-gate-worker-config",
				{
					digest: h.inputs.workerConfigurationSha256,
					createdAt: "2020-01-01T00:00:00Z",
				},
			],
		]),
	};
	const verify = (input, current = observed) =>
		validateNetworkPolicyEnforcementV1({
			evidence: input,
			deploymentConfig: h.config,
			workerConfigurationSha256: h.inputs.workerConfigurationSha256,
			renderedManifest,
			observed: current,
		});
	assert.equal(verify(evidence).status, "passed");
	assert.equal(evidence.enforcer.runtime, "mixed");
	// schemaVersion 1 used the selected pair in the summary. Both data planes still have to be covered.
	assert.equal(
		verify({ ...evidence, enforcer: { ...evidence.enforcer, runtime: "acs" } })
			.enforcer.runtime,
		"mixed",
	);
	const noGuard = parseAllDocuments(renderedManifest)
		.map((doc) => doc.toJSON())
		.filter((doc) => !doc.metadata.name.endsWith("-session-network-compute"))
		.map((doc) => stringify(doc))
		.join("---\n");
	const missingOneNode = {
		...evidence,
		probes: evidence.probes.filter(
			(probe, i) =>
				probe.destination.compute === "acs" ||
				i === evidence.probes.findIndex((p) => p.destination.compute === "eci"),
		),
	};
	assert.equal(
		code(() =>
			validateNetworkPolicyEnforcementV1({
				evidence: missingOneNode,
				deploymentConfig: h.config,
				renderedManifest: noGuard,
				observed: { ...observed, workers: [] },
			}),
		),
		"CANDIDATE_NODE_UNPROBED",
	);
	for (const change of [
		(spec) => {
			spec.containers[0].image =
				"registry.example.test/worker@sha256:" + "b".repeat(64);
		},
		(spec) => {
			spec.containers[0].env.push({
				name: "PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_PORT",
				value: "3999",
			});
		},
	]) {
		const stale = structuredClone(old);
		change(stale.spec.template.spec);
		assert.equal(
			code(() => verify(evidence, { ...observed, workers: [stale] })),
			"ACS_WORKER_SOURCE_UNPROVEN",
		);
	}
	assert.equal(
		code(() => verify(evidence, { ...observed, workerSources: new Map() })),
		"ACS_WORKER_SOURCE_UNPROVEN",
	);
	const unrelated = structuredClone(old);
	unrelated.spec.template.spec.containers[0].envFrom = [
		{ prefix: "OBS_", configMapRef: { name: "metrics" } },
	];
	assert.equal(
		verify(evidence, { ...observed, workers: [unrelated] }).status,
		"passed",
	);
	evidence.enforcer.runtime = "acs";
	evidence.probes = evidence.probes.filter(
		(p) => p.destination.compute === "acs",
	);
	assert.equal(
		code(() => verify(evidence)),
		"CANDIDATE_NODE_UNPROBED",
	);
	const drained = {
		...observed,
		workers: [{ ...old, status: { replicas: 0 } }],
	};
	assert.equal(
		code(() => verify(evidence, drained)),
		"CANDIDATE_NODE_UNPROBED",
	);
	assert.equal(
		verify(evidence, { ...drained, liveAdmission: ["acs"] }).status,
		"passed",
	);
	assert.equal(
		code(() => verify(evidence, { ...observed, workers: undefined })),
		"ACS_WORKER_OBSERVATION_REQUIRED",
	);
	const pending = {
		kind: "Pod",
		metadata: { creationTimestamp: "2021-01-01T00:00:00Z" },
		spec: oldPodSpec,
		status: { phase: "Pending" },
	};
	assert.equal(
		code(() => verify(evidence, { ...observed, workers: [pending] })),
		"CANDIDATE_NODE_UNPROBED",
	);
	assert.equal(
		verify(evidence, {
			...observed,
			liveAdmission: ["acs"],
			workers: [{ ...pending, status: { phase: "Succeeded" } }],
		}).status,
		"passed",
	);
	const retained = {
		kind: "StatefulSet",
		spec: {
			replicas: 0,
			template: {
				metadata: {
					labels: { "agent-infra.agora.io/managed": "session-sandbox-v1" },
				},
			},
		},
	};
	assert.equal(
		code(() =>
			verify(evidence, { ...observed, workers: [], sessions: [retained] }),
		),
		"CANDIDATE_NODE_UNPROBED",
	);
	const legacy = {
		kind: "Pod",
		metadata: {
			labels: { "agent-infra.agora.io/sandbox-id": "test-allocation" },
			annotations: {
				"agent-infra.agora.io/managed": "session-sandbox-v1",
				"k8s.aliyun.com/eci-instance-id": "eci-synthetic",
			},
		},
		status: { phase: "Running" },
	};
	assert.equal(
		code(() =>
			verify(evidence, { ...observed, workers: [], sessions: [legacy] }),
		),
		"CANDIDATE_NODE_UNPROBED",
	);
	delete legacy.metadata.annotations["k8s.aliyun.com/eci-instance-id"];
	assert.equal(
		code(() =>
			verify(evidence, { ...observed, workers: [], sessions: [legacy] }),
		),
		"SESSION_PLACEMENT_UNPROVEN",
	);
	const unknown = {
		kind: "Pod",
		spec: {
			containers: [
				{
					name: "platform-worker",
					envFrom: [{ secretRef: { name: "synthetic" } }],
				},
			],
		},
	};
	assert.equal(
		code(() => verify(evidence, { ...observed, workers: [unknown] })),
		"ACS_WORKER_PLACEMENT_UNPROVEN",
	);
});

test("ACK re-reads the installed Session policy with API defaults before a drained handoff", async () => {
	const renderedManifest = renderedEnforcementManifest(
		namespace,
		{ architecture: "amd64", compute: "acs", legacyUnplaced: "reject" },
		"amd64",
		[],
		"acs",
	);
	const rendered = renderedWorkloadPlacementV1(renderedManifest, namespace);
	const h = await harness({ plan: { renderedManifest } });
	assert.deepEqual(
		new Set(h.plan.run.nodes.map(({ compute }) => compute)),
		new Set(["acs", "eci"]),
	);
	const policy = rendered.documents.find(
		(item) =>
			item.kind === "ValidatingAdmissionPolicy" &&
			item.metadata.name.endsWith("-session-network-compute"),
	);
	const binding = rendered.documents.find(
		(item) =>
			item.kind === "ValidatingAdmissionPolicyBinding" &&
			item.metadata.name === policy.metadata.name,
	);
	policy.metadata.generation = 1;
	policy.status = { observedGeneration: 1, typeChecking: {} };
	policy.spec.matchConstraints.matchPolicy = "Equivalent";
	policy.spec.matchConstraints.resourceRules[0].scope = "*";
	binding.spec.matchResources.matchPolicy = "Equivalent";
	const read = (args) => {
		if (args[1] === "validatingadmissionpolicies")
			return JSON.stringify(policy);
		if (args[1] === "validatingadmissionpolicybindings")
			return JSON.stringify(binding);
		return h.world.kubectl(args);
	};
	assert.deepEqual(
		collectNetworkPolicyObservedV1(namespace, read, rendered).liveAdmission,
		["acs"],
	);
	policy.spec.matchConstraints.resourceRules[0].scope = "Cluster";
	assert.equal(
		code(() => collectNetworkPolicyObservedV1(namespace, read, rendered)),
		"SESSION_COMPUTE_ADMISSION_UNPROVEN",
	);
});

test("standard bootstrap Worker configuration is verified against each live subPath during an ACS rollout", async () => {
	const renderedManifest = renderedEnforcementManifest(
		namespace,
		{ architecture: "amd64", compute: "acs", legacyUnplaced: "reject" },
		"amd64",
		[],
		"acs",
	);
	const rendered = renderedWorkloadPlacementV1(renderedManifest, namespace);
	const h = await harness({ plan: { renderedManifest } });
	const pod = {
		kind: "Pod",
		metadata: {
			name: "worker-serving",
			namespace,
			uid: "2dfe74f0-7ebd-4360-9974-96369313ced3",
			creationTimestamp: "2021-01-01T00:00:00Z",
		},
		spec: rendered.worker.spec.template.spec,
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "platform-worker",
					containerID: "containerd://current",
					state: { running: {} },
				},
			],
		},
	};
	h.world.state.workers = [rendered.worker, pod];
	delete h.world.state.workerSecret.immutable;
	h.world.state.workerSecret.metadata.resourceVersion = "51";
	let digest = h.inputs.workerConfigurationSha256;
	let end = pod;
	const calls = [];
	const read = (args) => {
		if (args[0] === "exec") {
			calls.push(args);
			assert.deepEqual(args, [
				"exec",
				"worker-serving",
				"-c",
				"platform-worker",
				"--",
				"sha256sum",
				"/app/dist/configuration.mjs",
			]);
			return digest + "  /app/dist/configuration.mjs\n";
		}
		if (args[1] === "pod") return JSON.stringify(end);
		return h.world.kubectl(args);
	};
	const observe = () =>
		collectNetworkPolicyObservedV1(namespace, read, rendered, true);
	assert.equal(
		observe().workerSources.get("np-gate-worker-config").digest,
		digest,
	);
	assert.equal(calls.length, 1);
	digest = "b".repeat(64);
	assert.equal(code(observe), "ACS_WORKER_MOUNT_UNPROVEN");
	digest = h.inputs.workerConfigurationSha256;
	end = {
		...pod,
		metadata: { ...pod.metadata, uid: "cf254cbd-9432-45b9-8c54-47316ef2a876" },
	};
	assert.equal(code(observe), "ACS_WORKER_MOUNT_UNPROVEN");
});

test("returning to ECI covers a still-active ACS Worker until its Pod drains", async () => {
	const old = {
		kind: "Pod",
		metadata: {
			name: "old-acs-worker",
			namespace,
			uid: "9e87d744-0641-4ab9-8ff0-5b688d8d42fb",
			creationTimestamp: "2021-01-01T00:00:00Z",
		},
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "platform-worker",
					containerID: "containerd://old-acs-worker",
					state: { running: {} },
				},
			],
		},
		spec: parseAllDocuments(
			renderedEnforcementManifest(namespace, {
				architecture: "amd64",
				compute: "acs",
				legacyUnplaced: "reject",
			}),
		)[0].toJS().spec.template.spec,
	};
	const h = await harness({ plan: { workers: [old] } });
	assert.deepEqual(
		[...new Set(h.plan.run.nodes.map(({ compute }) => compute))].sort(),
		["acs", "eci"],
	);
	for (const node of h.plan.run.nodes) await h.runNode(node.index);
	assert.equal(h.assemble().gate, "passed");
});

test("an unpublished historical Worker cannot use a matching library proof", async () => {
	const renderedManifest = renderedEnforcementManifest(
		namespace,
		{ architecture: "amd64", compute: "acs", legacyUnplaced: "reject" },
		"amd64",
		[],
		"acs",
		true,
	);
	const worker =
		parseAllDocuments(renderedManifest)[0].toJS().spec.template.spec;
	worker.containers[0].image =
		"registry.example.test/worker@sha256:" + "b".repeat(64);
	const h = await harness({
		plan: {
			renderedManifest,
			workers: [
				{
					kind: "ReplicaSet",
					spec: { replicas: 1, template: { spec: worker } },
				},
			],
		},
	});
	for (const entry of h.plan.run.nodes) await h.runNode(entry.index);
	const bin = join(h.directory, "docker");
	const rendererLog = join(h.directory, "renderer-called");
	const originalPath = process.env.PATH;
	await writeFile(
		bin,
		`#!/usr/bin/env node
const {spawnSync} = require("node:child_process");
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(rendererLog)}, "renderer called");
const args = process.argv.slice(2);
if (!args.includes("--network=none") || !args.includes("--read-only") || !args.includes(${JSON.stringify(worker.containers[0].image)})) process.exit(2);
const nodeArgs = args.slice(args.indexOf("--input-type=module"));
nodeArgs[nodeArgs.length - 1] = nodeArgs.at(-1).replace('"@agent-infra/platform-core"', JSON.stringify(${JSON.stringify(new URL("../packages/platform-core/src/workload-network-policy.ts", import.meta.url).href)}));
const child = spawnSync(process.execPath, nodeArgs, {input:fs.readFileSync(0), cwd:${JSON.stringify(join(import.meta.dirname, "../apps/platform-worker"))}, encoding:"utf8"});
process.stdout.write(child.stdout); process.exit(child.status);
`,
		{ mode: 0o700 },
	);
	try {
		process.env.PATH = h.directory + ":" + originalPath;
		assert.equal(
			code(() => h.assemble()),
			"ACS_WORKER_SOURCE_UNPROVEN",
		);
		await assert.rejects(readFile(rendererLog), { code: "ENOENT" });
	} finally {
		process.env.PATH = originalPath;
	}
});

test("a legacy ECI-only release accepts its original single-provider proof", async () => {
	const h = await harness();
	for (const entry of h.plan.run.nodes) await h.runNode(entry.index);
	h.assemble();
	const evidence = JSON.parse(await readFile(join(h.dir, "evidence.json")));
	const renderedManifest = parseAllDocuments(h.renderedManifest)
		.map((doc) => doc.toJSON())
		.filter((doc) => !doc.metadata.name.endsWith("-session-network-compute"))
		.map((doc) => stringify(doc))
		.join("---\n");
	assert.equal(
		validateNetworkPolicyEnforcementV1({
			evidence,
			deploymentConfig: h.config,
			renderedManifest,
			observed: {
				kubeSystemNamespaceUid: h.world.state.kubeSystemUid,
				namespace: { name: namespace, uid: h.world.state.namespaceUid },
				nodes: h.world.nodes,
				controllers: [],
				workers: [],
				sessions: [],
			},
		}).status,
		"passed",
	);
});
