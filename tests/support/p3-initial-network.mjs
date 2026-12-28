import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { deriveNetworkPolicyDeploymentConfigV1 } from "../../deploy/ack/networkpolicy-enforcement.mjs";
import {
	assembleEvidenceV1,
	cleanup,
	loadRun,
	main as probe,
	probePlanV1,
	recordProbeStepV1,
} from "../../deploy/ack/networkpolicy-probe.mjs";
import {
	previewChartDocuments,
	renderPreviewChart,
} from "../../deploy/ack/preview-chart.ts";
import {
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	initialRegistryKey,
	initialRegistryOperation,
	packageSha256,
	previewConfigurationPackageBinding,
	provisionPreviewConfigurationPackage,
} from "../../deploy/ack/preview-configuration-package.ts";
import { readInputs } from "../../deploy/ack/preview-deployment-inputs.ts";
import { applyPreviewHelm } from "../../deploy/ack/preview-helm-write.ts";
import {
	initialEvidenceFile,
	verifyInitialEvidence,
} from "../../deploy/ack/preview-initial-evidence.ts";
import {
	initialProbeInputs,
	verifyInitialCandidate,
} from "../../deploy/ack/preview-initial-network.ts";
import {
	p3Application,
	p3Branch,
} from "../../deploy/ack/preview-p3-sequence.ts";
import {
	projectPreviewRoleConfiguration,
	renderPreviewValues,
} from "../../deploy/ack/preview-render-values.ts";
import { createInitialRegistrySecret } from "../../deploy/ack/registry-bootstrap.ts";
import {
	networkPolicyDeploymentConfig,
	previewAdmissionResponses,
	workerConfigurationSource,
} from "./networkpolicy-evidence.mjs";
import { cluster, virtualNode } from "./networkpolicy-probe-cluster.mjs";
import { checkInitialWriteDeadline } from "./p3-initial-deadline.mjs";
import { checkInitialDeletes, initialApi } from "./p3-initial-delete.mjs";
import {
	checkInitialAssembly,
	checkInitialReadback,
	initialImage as image,
	initialStatus,
	measurementCopy,
} from "./p3-initial-probe.mjs";
import { fixtureClusterUid } from "./preview-input-publisher.mjs";

const ns = "agent-infra-preview-p3";
const label = "agent-infra.agora.io/";
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const templates = ["codex", "claude", "opencode", "pi"];
const config = networkPolicyDeploymentConfig();

export function ordinary(value, uid) {
	const put = (path, data) => {
		value.files[path] = b64(
			typeof data === "string" ? data : JSON.stringify(data),
		);
	};
	const read = (path) => JSON.parse(Buffer.from(value.files[path], "base64"));
	delete value.files[initialEvidenceFile];
	value.namespaceUid = uid;
	for (const path of [
		".secrets/p3/material/installation.json",
		"environments/p3/deploy-materials.json",
	])
		put(path, { ...read(path), namespaceUid: uid });
	const path = "environments/p3/lane.json";
	const lane = read(path);
	put(path, {
		...lane,
		productionHosts: [],
		images: {
			...lane.images,
			pullSecret: "registry-reader",
			retainedTemplateReleases: [],
		},
		standardTemplateRegistry: {
			endpoint: "https://registry.example",
			imageReferencePrefix: "registry.example",
			repositories: templates.map(
				(id) => "project/agent-infra/agent-runtime-" + id,
			),
			authentication: {
				realm: "https://registry.example/token",
				service: "fixture",
			},
			credentialsSecretRef: {
				name: "application-reader",
				key: "credentials.json",
			},
		},
	});
	const materials = "environments/p3/deploy-materials.json";
	const spec = read(materials);
	put(materials, {
		...spec,
		files: {
			...spec.files,
			"material/node.json": "json",
			"material/app.json": "json",
		},
	});
	const secrets = ".secrets/p3/secrets.json";
	put(secrets, {
		items: {
			...read(secrets).items,
			"registry-reader": {
				type: "kubernetes.io/dockerconfigjson",
				keys: { ".dockerconfigjson": "material/node.json" },
			},
			"application-reader": {
				keys: { "credentials.json": "material/app.json" },
			},
		},
	});
	const host = "p3.example.test";
	put("environments/p3/certificate.json", {
		publicOrigin: "https://" + host,
		ingress: { host, tlsSecret: "preview-tls" },
		certificates: [
			{
				name: "preview",
				secretName: "preview-tls",
				dnsNames: [host],
				clusterIssuer: "test-issuer",
			},
		],
	});
	const scheduling = {
		enabled: true,
		architecture: "amd64",
		compute: "eci",
		manageAdmissionPolicy: false,
	};
	put("values-p3.yaml", {
		images: { pullSecrets: ["registry-reader"] },
		configuration: { enabled: true },
		chartSecrets: { enabled: true },
		ingress: { enabled: true, className: "fixture-nginx" },
		agentWorkloadScheduling: { ...scheduling, legacyUnplaced: "reject" },
		sessionRuntimeScheduling: scheduling,
	});
	put("values-generic-chart-p3.yaml", { workloadNamespace: ns });
	const configurationRevision = "rev-1";
	put("environments/p3/template-preflight.json", {
		schemaVersion: 1,
		attempts: 2,
		placement: { nodeSelector: { type: "virtual-kubelet" } },
		templates: Object.fromEntries(
			templates.map((id) => [
				id,
				{
					modelId: "test-model",
					modelOptionId: "test:model",
					reasoningLevel: "high",
					configurationRevision,
					runtimeConfigVersion: "v1",
				},
			]),
		),
		approvedRelayOrigin: "https://relay.example.test",
	});
	put(".secrets/p3/config/worker/session-capacity.json", {
		schemaVersion: 1,
		resourceProfileRef: "fixture",
		storageSize: "2Gi",
		storageClassName: "preview-storage",
		resources: {
			requests: { cpu: "500m", memory: "1Gi" },
			limits: { cpu: "1", memory: "2Gi" },
		},
		...config.egress,
	});
	const policy = workerConfigurationSource(config);
	put(
		".secrets/p3/config/worker/worker-network.mjs",
		"import sessionCapacity from './session-capacity.json' with { type: 'json' };\n" +
			policy +
			'Object.assign(workloadInput.policy,sessionCapacity);\nconst uid="@@AGENT_INFRA_NAMESPACE_UID@@";',
	);
	const bindings = templates.map((templateId) => ({
		templateId,
		...(templateId === "codex" && { transport: "paseo-sdk-pod" }),
		imageRepository:
			lane.images.pullPrefix +
			"@@IMAGE_PREVIEW_PATH@@/agent-runtime-" +
			templateId,
		imageDigest: "@@IMAGE_" + templateId.toUpperCase() + "_DIGEST@@",
	}));
	const registry = {
		endpoint: "https://registry.example",
		imageReferencePrefix: "registry.example",
	};
	const api = {
		registry,
		templates: bindings.map((modelBinding) => ({
			templateId: modelBinding.templateId,
			imageDigest: modelBinding.imageDigest,
			imageReference:
				modelBinding.imageRepository + "@" + modelBinding.imageDigest,
			modelBinding,
			configurationRevision,
		})),
	};
	for (const role of ["api", "worker"]) {
		put(".secrets/p3/config/" + role + "/oidc.json", {
			corporationId: "fixture",
		});
		put(
			".secrets/p3/config/" + role + "/configuration.mjs",
			"const templateModelBindings=" +
				JSON.stringify(bindings) +
				";\n" +
				(role === "worker"
					? policy.replace(
							"workloadInput = {",
							"workloadInput = {templateModelBindings,registry:" +
								JSON.stringify(registry) +
								",",
						) +
						'workloadInput.policy.imagePullSecretName="registry-reader";\n' +
						'const runtime="@@IMAGE_RUNTIME_HOST_DIGEST@@";\nconst image="@@IMAGE_WORKER_DIGEST@@";\n'
					: "export const apiInput = " + JSON.stringify(api) + ";\n"),
		);
	}
	put(".secrets/p3/networkpolicy-config.json", config);
	return value;
}

export function liveCluster(value, world, creator) {
	const objects = previewAdmissionResponses(
		"p3",
		value.namespaceUid,
		value.installationId,
	);
	const meta = objects["namespace/" + ns].metadata;
	meta.labels[label + "preview-status"] = "initializing";
	meta.finalizers = [label + "p3-bootstrap"];
	meta.annotations = {
		[label + "p3-created-attempt"]: creator,
		[label + "p3-prepared-source"]: p3Application,
		[label + "p3-created-branch-sha256"]: p3Branch,
		[label + "p3-previous-uid"]: "",
	};
	for (const [index, object] of Object.values(objects)
		.filter((o) => o.kind.startsWith("Mutating"))
		.entries()) {
		object.metadata.uid = "3333333" + index + "-3333-4333-8333-333333333333";
		Object.assign(object.metadata.annotations, {
			[label + "namespace-uid"]: value.namespaceUid,
			[label + "bootstrap-id"]: value.installationId,
			[label + "session-eci-plan"]: "3".repeat(64),
		});
	}
	world.state.namespaceUid = value.namespaceUid;
	world.state.kubeSystemUid = JSON.parse(
		Buffer.from(value.files["environments/p3/lane.json"], "base64"),
	).cluster.kubeSystemUid;
	const request = initialApi(world);
	const kubectl = (args, body) => {
		const [verb, resource, name] = args;
		const object = objects[resource + "/" + name];
		if (object) return JSON.stringify(object);
		assert.notEqual(
			resource,
			"secret",
			"the probe must not read deployment material",
		);
		const result = request(args, body);
		if (verb === "get" && resource === "pods") {
			const list = JSON.parse(result);
			for (const item of list.items) item.metadata.namespace = ns;
			return JSON.stringify(list);
		}
		return result;
	};
	return { kubectl, objects, meta };
}

const autoCache = "k8s.aliyun.com/eci-auto-imc";
const explicitCache = "k8s.aliyun.com/eci-imc-id";
const noCache = { [autoCache]: "false" };
function probeMetadata(world, names) {
	return [
		world.objects.get("deployment/" + names.target).spec.template.metadata,
		world.objects.get("pod/" + names.target + "-pod").metadata,
		world.objects.get("pod/" + names.sourceWorker).metadata,
		world.objects.get("pod/" + names.sourceOther).metadata,
	];
}

async function refuseCacheDrift(world, names, attempt) {
	for (const meta of probeMetadata(world, names)) {
		const saved = meta.annotations;
		assert.equal(saved[autoCache], "false");
		assert(!Object.hasOwn(saved, explicitCache));
		try {
			for (const drift of [
				undefined,
				{},
				{ [autoCache]: false },
				{ [autoCache]: "true" },
				{ ...noCache, [explicitCache]: "" },
				{ ...noCache, [explicitCache]: "imc-synthetic" },
				{ ...noCache, "k8s.aliyun.com/imc-perfect-match": "true" },
			]) {
				meta.annotations = drift;
				await assert.rejects(
					async () => attempt(),
					/PROBE_IMAGE_CACHE_UNPROVEN/,
				);
			}
		} finally {
			meta.annotations = saved;
		}
	}
}

// Both the publisher and the installation fixture use the probe's exact
// sealed bytes. The preparation attempt and installation belong to the caller.
export async function measureInitialPackage(
	t,
	directory,
	env,
	input,
	creator,
	{ validHours, checkDeletes = false, beforeLastRecovery } = {},
) {
	const root = realpathSync(directory);
	const inbox = join(root, ".local/state/agent-infra/private/inbox");
	const dir = join(root, "probe");
	for (const path of [inbox, dir])
		mkdirSync(path, { recursive: true, mode: 0o700 });
	const world = cluster();
	if (checkDeletes)
		world.nodes.push(
			virtualNode("virtual-kubelet-cn-hangzhou-k", 3),
			virtualNode("virtual-kubelet-cn-hangzhou-l", 4),
		);
	const count = checkDeletes ? 4 : 2;
	const value = ordinary(input, input.namespaceUid ?? world.state.namespaceUid);
	const { kubectl, objects, meta } = liveCluster(value, world, creator);
	const draft = join(inbox, "draft.json");
	writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
	const home = process.env.HOME;
	process.env.HOME = root;
	const original = process.env;
	process.env = {
		PATH: original.PATH,
		HOME: root,
		ACK_P3_INITIAL_PACKAGE: draft,
		ACK_P3_DRAFT_SHA256: packageSha256(readFileSync(draft)),
		ACK_P3_EXECUTOR_SHA: env.GITHUB_SHA,
		ACK_NAMESPACE: ns,
		ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION: "p3",
		ACK_CLUSTER_ID: "fixture",
		NP_PROBE_IMAGE: image,
		NP_PROBE_PULL_SECRET: "registry-reader",
	};
	t.after(() => {
		process.env = original;
		process.env.HOME = home;
	});
	// Full local history supplies the exact App tree. Shallow CI uses its
	// checked-out copy only when it is byte-identical to that App chart.
	const tree = "d36d80e5aabede8b126ecc30aec7f6da97e6777b";
	const ref =
		spawnSync("git", ["cat-file", "-e", p3Application], {
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
		}).status === 0
			? p3Application
			: "HEAD";
	assert.equal(
		execFileSync("git", ["rev-parse", ref + ":deploy/ack/chart"], {
			encoding: "utf8",
		}).trim(),
		tree,
	);
	execFileSync("tar", ["-xf", "-", "-C", root], {
		input: execFileSync("git", ["archive", ref, "deploy/ack/chart"]),
	});
	const chart = join(root, "deploy/ack/chart");
	const io = {
		kubectl,
		exec: world.exec,
		sleep: async () => {},
		readChart: () => chart,
	};
	const run = (action, ...args) => probe([action, "--dir", dir, ...args], io);
	const slot = { id: "p3", laneRoot: root };
	const inputs = () => initialProbeInputs(process.env, kubectl, io.readChart);
	const sourceSha = p3Application;
	const selected = {
		source: {
			repository: "AgoraIO-Extensions/agent-infra",
			sha: sourceSha,
			previewSlot: "p3",
		},
	};
	for (const path of [
		"environments/p3/lane.json",
		".secrets/p3/material/installation.json",
	]) {
		const file = join(root, path);
		mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
		writeFileSync(file, Buffer.from(value.files[path], "base64"), {
			mode: 0o600,
		});
	}
	await assert.rejects(
		renderPreviewValues(slot, selected, { pending: true }),
		/PREVIEW_INSTALLED_RELEASE_INVALID/,
	);
	for (const role of ["api", "worker"]) {
		const template = Buffer.from(
			value.files[".secrets/p3/config/" + role + "/configuration.mjs"],
			"base64",
		).toString();
		assert.throws(
			() =>
				projectPreviewRoleConfiguration(
					template,
					role,
					{},
					"/preview/p3",
					new Map(),
				),
			/PREVIEW_RENDER_BINDING_INVALID/,
		);
	}
	const projected = inputs();
	assert(!projected.renderedManifest.includes("sha256:"));
	const placementOnly = execFileSync(
		"helm",
		[
			"template",
			"agent-infra",
			chart,
			"--namespace",
			ns,
			"--kube-version",
			"1.36.0",
			"--show-only",
			"templates/worker.yaml",
			"--set",
			"configuration.enabled=false,agentWorkloadScheduling.enabled=true,sessionRuntimeScheduling.enabled=true",
		],
		{ encoding: "utf8", stdio: "pipe" },
	);
	await assert.rejects(
		deriveNetworkPolicyDeploymentConfigV1({
			renderedManifest: placementOnly,
			platformSessionAdmission: projected.platformSessionAdmission,
			namespace: ns,
		}),
		/WORKER_CONFIGURATION_REQUIRED/,
	);
	for (const key of [
		"ACK_RENDERED_MANIFEST_FILE",
		"ACK_BOOTSTRAP_INPUTS_FILE",
		"ACK_ATOMIC_PEER_MANIFEST_FILE",
	]) {
		process.env[key] = join(root, "unapproved");
		await assert.rejects(
			run("render", "--run-id", "init123"),
			/PREVIEW_INITIAL_NETWORK_INVALID/,
		);
		delete process.env[key];
	}
	chmodSync(draft, 0o644);
	await assert.rejects(
		run("render", "--run-id", "init123"),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	chmodSync(draft, 0o600);
	const before = packageSha256(readFileSync(draft));
	process.env.ACK_P3_DRAFT_SHA256 = "0".repeat(64);
	await assert.rejects(
		run("render", "--run-id", "init123"),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	process.env.ACK_P3_DRAFT_SHA256 = before;
	process.env.NP_PROBE_IMAGE = "registry.example/probe:latest";
	await assert.rejects(
		run("render", "--run-id", "init123"),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	process.env.NP_PROBE_IMAGE = image;
	if (checkDeletes) {
		for (const ref of [
			image.replace("/project/", "/foreign/"),
			image.replace("ack-4438-receiver", "preview/p3/ack-4438-receiver"),
			image.replace(/@.+$/, "@sha256:" + "b".repeat(64)),
		]) {
			process.env.NP_PROBE_IMAGE = ref;
			assert.throws(inputs, /PREVIEW_INITIAL_NETWORK_INVALID/);
		}
		process.env.NP_PROBE_IMAGE = image;
		delete process.env.NP_PROBE_PULL_SECRET;
		assert.throws(inputs, /PREVIEW_INITIAL_NETWORK_INVALID/);
		process.env.NP_PROBE_PULL_SECRET = "other-source";
		assert.throws(inputs, /PREVIEW_INITIAL_NETWORK_INVALID/);
		process.env.NP_PROBE_PULL_SECRET = "registry-reader";
	}
	const rendered = await run("render", "--run-id", "init123");
	assert.equal(rendered.files, 5 * count);
	const plan = loadRun(dir, ns);
	assert.equal(plan.nodes.length, count);
	// The old manifest-based path in the same namespace keeps its defaults.
	const ordinaryPlan = probePlanV1({
		...projected,
		...projected.observed,
		namespace: ns,
		runId: "normal66",
		image,
	});
	for (const [path, bytes] of Object.entries(ordinaryPlan.files)) {
		assert(!bytes.includes(autoCache));
		const doc = parse(readFileSync(join(dir, path), "utf8"));
		if (doc.kind === "Deployment") {
			assert.equal(doc.metadata.annotations, undefined);
			assert.deepEqual(doc.spec.template.metadata.annotations, noCache);
		} else if (doc.kind === "Pod")
			assert.deepEqual(doc.metadata.annotations, noCache);
		else assert.equal(doc.metadata.annotations, undefined);
	}
	assert.equal(plan.workerConfigurationSha256, undefined);
	assert.match(plan.workerNetworkSha256, /^[a-f0-9]{64}$/);
	assert.equal(plan.initialNetwork.probeImage, image);
	assert.equal(plan.initialNetwork.probePullSecret, "registry-reader");
	assert(!JSON.stringify(plan).includes("configuration.mjs"));
	const step = (i, name) => {
		t.mock.timers.tick(1000);
		return run("probe", "--node", String(i), "--step", name);
	};
	const originalSource = meta.annotations[label + "p3-prepared-source"];
	meta.annotations[label + "p3-prepared-source"] = "a".repeat(40);
	await assert.rejects(step(0, "allow"), /PREVIEW_INITIAL_NETWORK_INVALID/);
	meta.annotations[label + "p3-prepared-source"] = originalSource;
	const admission =
		objects["mutatingadmissionpolicies/" + ns + "-session-eci"].metadata;
	const uid = admission.uid;
	admission.uid = value.namespaceUid;
	await assert.rejects(step(0, "allow"), /INPUTS_CHANGED_SINCE_RENDER/);
	admission.uid = uid;
	const old = world.nodes[0].metadata.uid;
	world.nodes[0].metadata.uid = value.namespaceUid;
	await assert.rejects(step(0, "allow"), /INPUTS_CHANGED_SINCE_RENDER/);
	world.nodes[0].metadata.uid = old;
	for (const { index: i, names } of plan.nodes) {
		const apply = (path) =>
			world.apply(
				parse(
					readFileSync(join(dir, "manifests/n" + i, path + ".yaml"), "utf8"),
				),
			);
		apply("target.deployment");
		apply("source-worker.pod");
		apply("source-other.pod");
		apply("policy-original");
		initialStatus(world, names, ns);
		if (checkDeletes && i === 0)
			await checkInitialReadback({ root, dir, world, plan });
		await refuseCacheDrift(world, names, () =>
			recordProbeStepV1({
				dir: measurementCopy(root, dir, i),
				namespace: ns,
				index: i,
				step: "allow",
				kubectl,
				exec: () => assert.fail("drift before exec"),
				sleep: async () => {},
			}),
		);
		await step(i, "allow");
		if (checkDeletes && i === 0) {
			const copy = measurementCopy(root, dir, i);
			const record = JSON.parse(readFileSync(join(dir, "results/n0.json")));
			delete record.runtime;
			mkdirSync(join(copy, "results"));
			writeFileSync(join(copy, "results/n0.json"), JSON.stringify(record));
			await assert.rejects(
				recordProbeStepV1({
					dir: copy,
					namespace: ns,
					index: i,
					step: "nonWorker",
					kubectl: () => assert.fail("missing previous runtime"),
					exec: () => assert.fail("missing previous runtime"),
				}),
				/PROBE_RUNTIME_UNPROVEN/,
			);
		}
		await step(i, "nonWorker");
		const retire = async (step, name) => {
			const uid = world.objects.get("networkpolicy/" + name).metadata.uid;
			const args = ["--node", String(i), "--step", step];
			if (i === 0 && checkDeletes)
				await checkInitialDeletes({ root, dir, world, io, step, args, name });
			const receipt = await run("retire-policy", ...args);
			assert.equal(receipt.uid, uid);
			assert.equal(receipt.name, name);
			assert.equal(receipt.status, "absent");
			assert(!world.objects.has("networkpolicy/" + name));
		};
		await retire("deny", names.original);
		apply("policy-deny");
		await step(i, "deny");
		await retire("recovery", names.deny);
		apply("policy-original");
		if (i === count - 1) beforeLastRecovery?.(world);
		await step(i, "recovery");
	}
	assert.equal(
		world.state.calls.filter(([verb]) => verb === "exec").length,
		count * 8,
	);
	const agent =
		objects["validatingadmissionpolicies/" + ns + "-agent-workload-eci"]
			.metadata;
	const agentUid = agent.uid;
	agent.uid = value.namespaceUid;
	await assert.rejects(run("assemble"), /INPUTS_CHANGED_SINCE_RENDER/);
	agent.uid = agentUid;
	if (checkDeletes)
		checkInitialAssembly(world, plan, () =>
			assembleEvidenceV1({
				dir,
				namespace: ns,
				kubectl,
				inputs: projected,
				clusterId: "fixture",
			}),
		);
	for (const { names } of plan.nodes) {
		await refuseCacheDrift(world, names, () =>
			assembleEvidenceV1({
				dir,
				namespace: ns,
				kubectl,
				inputs: projected,
				clusterId: "fixture",
			}),
		);
	}
	// Unknown cache state must not disable UID-checked cleanup or touch a cache.
	const isolated = cluster();
	for (const [key, item] of world.objects)
		isolated.objects.set(key, structuredClone(item));
	const cleanupDir = join(root, "uncertain-cache-cleanup");
	mkdirSync(cleanupDir, { mode: 0o700 });
	cpSync(join(dir, "run.json"), join(cleanupDir, "run.json"));
	cpSync(join(dir, "manifests"), join(cleanupDir, "manifests"), {
		recursive: true,
	});
	const live = liveCluster(value, isolated, creator);
	const metadata = probeMetadata(isolated, plan.nodes[0].names);
	await assert.rejects(
		recordProbeStepV1({
			dir: cleanupDir,
			namespace: ns,
			index: 0,
			step: "allow",
			kubectl: live.kubectl,
			async exec(args) {
				const result = await isolated.exec(args);
				metadata[3].annotations[explicitCache] = "imc-drift";
				return result;
			},
			sleep: async () => {},
		}),
		/PROBE_IMAGE_CACHE_UNPROVEN/,
	);
	for (const meta of metadata) delete meta.annotations;
	assert.equal(
		cleanup({ dir: cleanupDir, kubectl: live.kubectl, namespace: ns }).deleted
			.length,
		count * 4,
	);
	assert.equal(isolated.objects.size, 0);
	assert(
		!isolated.state.calls.some((args) =>
			args.some((arg) => arg.includes("imagecache")),
		),
	);
	const assembled = await run(
		"assemble",
		...(validHours === undefined ? [] : ["--valid-hours", String(validHours)]),
	);
	assert.equal(assembled.gate, "passed");
	if (checkDeletes)
		await checkInitialDeletes({ root, dir, world, io, step: "cleanup" });
	const output = join(inbox, "ordinary.json");
	const seal = (sha) => run("seal", "--out", output, "--evidence-sha256", sha);
	await assert.rejects(seal(assembled.evidenceSha256), /CLEANUP_NOT_COMPLETE/);
	const cleaned = await run("cleanup");
	assert.equal(cleaned.deleted.length, count * 4);
	assert(cleaned.deleted.every((item) => item.status === "absent"));
	assert.equal(world.state.deletes.length, count * 6);
	assert.equal(world.objects.size, 0);
	if (checkDeletes) {
		assert.deepEqual(await run("cleanup"), cleaned);
		assert.equal(world.state.deletes.length, count * 6);
		const receipt = join(dir, "cleanup-receipt.json");
		const changed = structuredClone(cleaned);
		changed.deleted[0].uid = changed.deleted[1].uid;
		writeFileSync(receipt, JSON.stringify(changed));
		await assert.rejects(
			seal(assembled.evidenceSha256),
			/CLEANUP_NOT_COMPLETE/,
		);
		writeFileSync(receipt, JSON.stringify(cleaned));
		const resultFile = join(dir, "results/n0.json");
		const result = readFileSync(resultFile);
		const missing = JSON.parse(result);
		delete missing.steps.allow.runtimeSha256;
		writeFileSync(resultFile, JSON.stringify(missing));
		await assert.rejects(
			seal(assembled.evidenceSha256),
			/PROBE_RUNTIME_UNPROVEN/,
		);
		writeFileSync(resultFile, result);
	}
	await assert.rejects(seal("0".repeat(64)), /CLEANUP_NOT_COMPLETE/);
	const path = join(dir, "evidence.json");
	const bytesBefore = readFileSync(path);
	writeFileSync(path, bytesBefore + " ");
	await assert.rejects(seal(assembled.evidenceSha256), /CLEANUP_NOT_COMPLETE/);
	writeFileSync(path, bytesBefore);
	const sealed = await seal(assembled.evidenceSha256);
	assert.equal(sealed.fieldAcceptanceSigned, false);
	const complete = JSON.parse(readFileSync(output));
	const bytes = encodePreviewConfigurationPackage(complete);
	assert.equal(sealed.packageSha256, packageSha256(bytes));
	const binding = previewConfigurationPackageBinding(complete);
	const evidence = verifyInitialEvidence(
		complete,
		p3Application,
		env.GITHUB_SHA,
	);
	assert.equal(evidence.probes.length, count);
	if (checkDeletes) {
		assert.equal(
			evidence.namespace.initialNetwork.probePullSecret,
			"registry-reader",
		);
		for (const change of [
			(e) => (e.placement.architecture = "arm64"),
			(e) => e.probes.pop(),
			(e) => (e.nodes[1] = e.nodes[0]),
			(e) => delete e.probes[0].runtime,
			(e) => delete e.probes[1].runtime.sourceOther.imageID,
			(e) =>
				(e.probes[2].runtime.sourceWorker.uid = e.probes[0].destination.uid),
			(e) =>
				(e.probes[3].runtime.target.imageID = image.replace(
					"project",
					"other",
				)),
			(e) =>
				(e.namespace.initialNetwork.probeConfigDigest = image.split("@")[1]),
			(e) => (e.namespace.initialNetwork.probePullSecret = "different"),
		]) {
			const invalid = structuredClone(evidence);
			change(invalid);
			const copy = structuredClone(complete);
			copy.files[initialEvidenceFile] = b64(JSON.stringify(invalid));
			assert.throws(
				() => verifyInitialEvidence(copy, p3Application, env.GITHUB_SHA),
				/PREVIEW_INITIAL_NETWORK_INVALID/,
			);
		}
	}
	assert.throws(
		() => verifyInitialEvidence(complete, "9".repeat(40), env.GITHUB_SHA),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	assert.throws(
		() => verifyInitialEvidence(complete, p3Application, "9".repeat(40)),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	const expired = structuredClone(complete);
	expired.files[initialEvidenceFile] = b64(
		JSON.stringify({
			...evidence,
			observedAt: new Date(Date.now() - 60000).toISOString(),
			expiresAt: new Date(Date.now() - 1000).toISOString(),
		}),
	);
	assert.throws(
		() => verifyInitialEvidence(expired, p3Application, env.GITHUB_SHA),
		/PREVIEW_INITIAL_NETWORK_INVALID/,
	);
	for (const change of [
		(v) => {
			v.sourceSha = "1".repeat(40);
		},
		(v) => {
			v.version = value.installationId;
		},
		(v) => {
			v.files["values-p3.yaml"] = b64("{}");
		},
		(v) => {
			delete v.files[initialEvidenceFile];
		},
		(v) => {
			const legacy = structuredClone(evidence);
			delete legacy.namespace.initialNetwork;
			v.files[initialEvidenceFile] = b64(JSON.stringify(legacy));
		},
	]) {
		const other = structuredClone(complete);
		change(other);
		assert.throws(
			() => verifyInitialEvidence(other, p3Application, env.GITHUB_SHA),
			/PREVIEW_INITIAL_NETWORK_INVALID/,
		);
	}
	process.env = original;
	process.env.HOME = home;
	return { kubectl, chart, binding, world, complete, meta };
}

// Fix the synthetic creation answer against a private copy of the initial
// draft before measuring it. The independently sealed package must agree.
export function initialRegistryAnswer(
	root,
	input,
	sourceUid,
	previousVersion,
	executorSha,
	reviewId = packageSha256(Buffer.from("synthetic initial source")),
	originalTrialDraft = null,
) {
	const draft =
		originalTrialDraft ??
		ordinary(
			structuredClone(input),
			input.namespaceUid ?? cluster().state.namespaceUid,
		);
	const { installationId, namespaceUid, namespace } = draft;
	const read = (name) =>
		JSON.parse(Buffer.from(draft.files["environments/p3/" + name], "base64"));
	const { version } = read("deploy-materials.json");
	const clusterUid = read("lane.json").cluster.kubeSystemUid;
	const node = b64(
		JSON.stringify({
			auths: { "registry.example": { auth: b64("isolated-node") } },
		}),
	);
	const operation = initialRegistryOperation(
		draft,
		sourceUid,
		reviewId,
		executorSha,
		previousVersion,
	);
	const name = "registry-reader";
	const secret = {
		apiVersion: "v1",
		kind: "Secret",
		type: "kubernetes.io/dockerconfigjson",
		metadata: {
			name,
			labels: { "app.kubernetes.io/managed-by": "Helm" },
			annotations: { "helm.sh/resource-policy": "keep" },
		},
		data: { ".dockerconfigjson": node },
	};
	let reserved = false;
	let encoded;
	createInitialRegistrySecret(
		realpathSync(root),
		{ clusterUid, namespaceUid, installationId, version, name, operation },
		[secret],
		(args, body) => {
			assert(reserved);
			assert.deepEqual(args, [
				"create",
				"-n",
				namespace,
				"-f",
				"-",
				"-o",
				"json",
			]);
			const created = JSON.parse(body);
			created.metadata.uid = "99999999-1111-4111-8111-111111111111";
			created.metadata.resourceVersion = "11";
			return JSON.stringify(created);
		},
		() => {
			assert(!reserved);
			reserved = true;
		},
		(receipt, supplied) => {
			encoded = b64(
				JSON.stringify({
					reviewId,
					executorSha,
					previousVersion,
					operation,
					receipt,
					supplied,
				}),
			);
		},
	);
	assert(encoded);
	return { encoded, reviewId };
}

export async function measureInitialNetwork(t, f, env) {
	const source = JSON.parse(readFileSync(f.sourceFile));
	const previous = decodePreviewConfigurationPackage(
		source.data["configuration-package"],
	);
	const input = {
		...previous.package,
		version: "44444444-4444-4444-8444-444444444444",
	};
	source.data[initialRegistryKey] = initialRegistryAnswer(
		f.dir,
		input,
		source.metadata.uid,
		previous.binding.version,
		env.GITHUB_SHA,
	).encoded;
	const { kubectl, chart, binding, world, complete, meta } =
		await measureInitialPackage(t, f.dir, env, input, "42/1", {
			checkDeletes: true,
		});
	// Only the external storage is simulated. Exercise the normal conditional
	// publisher and read the resulting named package in precheck and Apply.
	let stored = { apiVersion: "v1", kind: "Secret", ...source };
	const operations = [];
	const result = provisionPreviewConfigurationPackage(
		complete,
		([verb], body) => {
			operations.push(verb);
			if (verb === "get") return JSON.stringify(stored);
			assert.equal(verb, "replace");
			const updated = JSON.parse(body);
			assert.equal(
				updated.metadata.resourceVersion,
				source.metadata.resourceVersion,
			);
			assert.equal(updated.metadata.uid, source.metadata.uid);
			updated.metadata.resourceVersion = "8";
			stored = updated;
			return "secret/p3-input-source";
		},
		{
			version: previous.binding.version,
			resourceVersion: source.metadata.resourceVersion,
		},
	);
	assert.deepEqual(operations, ["get", "replace", "get"]);
	assert.deepEqual(result, binding);
	writeFileSync(f.sourceFile, JSON.stringify(stored));
	meta.labels[label + "preview-status"] = "ready";
	meta.finalizers = [];
	return { kubectl, chart, binding, world };
}

export async function checkInitialCandidates(f, env, x, network, t) {
	const { kubectl, chart, binding, world } = network;
	const root = realpathSync(f.dir);
	const work = join(root, "writer");
	mkdirSync(work, { mode: 0o700 });
	const current = {
		...env,
		PREVIEW_CONFIGURATION_VERSION: binding.version,
		PREVIEW_PRIVATE_SHA: binding.sourceSha,
		AGENT_INFRA_CHART_DIR: chart,
	};
	let recorded;
	const laneRoot = readInputs(
		work,
		"fixture",
		binding.sourceSha,
		current,
		"p3",
		(v) => {
			recorded = v;
		},
	);
	assert.equal(recorded.stage, "install");
	assert.equal(recorded.configuration, binding.packageSha256);
	current.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE = join(
		laneRoot,
		initialEvidenceFile,
	);
	const release = JSON.parse(readFileSync(x.output));
	release.source.branch = "main";
	const slot = { id: "p3", laneRoot };
	const material = join(laneRoot, ".secrets/p3/material/oidc-client-secret");
	writeFileSync(material, "isolated-material-sentinel", { mode: 0o600 });
	writeFileSync(
		join(laneRoot, ".secrets/p3/material/relay-key"),
		"synthetic-relay-credential-0123456789012345",
		{ mode: 0o600 },
	);
	// Only the synthetic Apply projects the two separate registry inputs.
	for (const [file, value] of Object.entries({
		"node.json": {
			auths: { "registry.example": { auth: b64("isolated-node") } },
		},
		"app.json": { synthetic: "application" },
	}))
		writeFileSync(
			join(laneRoot, ".secrets/p3/material", file),
			JSON.stringify(value),
			{ mode: 0o600 },
		);
	const kube = (args) => {
		if (
			args[0] === "get" &&
			args[1] === "secret" &&
			args.includes("--ignore-not-found")
		)
			return "";
		if (args[0] === "get" && args[1] === "namespace")
			return args[2] === "kube-system" ? fixtureClusterUid : kubectl(args);
		if (args[0] === "get" && args[1] === "ingress")
			return JSON.stringify({ items: [] });
		if (args[0] === "version")
			return JSON.stringify({ serverVersion: { gitVersion: "v1.36.0" } });
		assert.deepEqual(args.slice(0, 2), ["--namespace", ns]);
		return kubectl(args.slice(2));
	};
	const candidates = [];
	const gates = [];
	current.GITHUB_WORKSPACE = root;
	current.AGENT_INFRA_RELEASE_FILE = join(work, "release.json");
	writeFileSync(current.AGENT_INFRA_RELEASE_FILE, JSON.stringify(release));
	const stop = new Error("end of isolated network checks");
	await assert.rejects(
		applyPreviewHelm(
			{
				slot,
				work,
				env: current,
				log: join(work, "phase.log"),
				namespaceUid: binding.namespaceUid,
				approved: { ingressClassName: "fixture-nginx", skillHubEnabled: false },
				kube,
				initialConfigurationSha256: recorded.configuration,
				initialWindow: recorded.initialWindow,
				helm: (args) => {
					if (args[0] === "list") return "";
					assert(["lint", "template"].includes(args[0]));
					return execFileSync("helm", args, {
						encoding: "utf8",
						stdio: "pipe",
					});
				},
			},
			{
				updateSlot: () => ({
					previewSlot: { slot: "p3", branch: "main", sourceSha: p3Application },
				}),
				verifyPreviewPlatformAccess: () => true,
				verifyRenderedPreviewRegistry: () => {},
				verifyPreviewPullImages: () => {},
				bootstrapPreviewRegistryPull: () => {},
				previewSingleAgentRelease: () => undefined,
				measurePreviewTemplatePreflight: () => {
					assert.deepEqual(gates, [true]);
					writeFileSync(
						join(
							laneRoot,
							".secrets/p3/config/worker/execution-capacity-profiles.json",
						),
						"{}",
						{ mode: 0o600 },
					);
				},
				async renderPreviewChart(args) {
					const candidate = await renderPreviewChart(args);
					candidates.push({ candidate, pending: args.options.pending });
					return candidate;
				},
				runPreviewNetworkPolicy({ manifestPath }) {
					const { candidate, pending } = candidates.at(-1);
					assert.equal(candidate.manifestPath, manifestPath);
					gates.push(pending);
					if (!pending) throw stop;
				},
			},
		),
		(error) => error === stop,
	);
	assert.deepEqual(gates, [true, false]);
	assert.notEqual(
		candidates[0].candidate.manifest,
		candidates[1].candidate.manifest,
	);
	await checkInitialWriteDeadline(
		t,
		{
			slot,
			env: current,
			namespaceUid: binding.namespaceUid,
			kube,
			initialConfigurationSha256: recorded.configuration,
			initialWindow: recorded.initialWindow,
			work,
		},
		candidates,
	);
	for (const { pending, candidate } of candidates) {
		const verify = (extra = {}) =>
			verifyInitialCandidate({
				laneRoot,
				env: current,
				manifestPath: candidate.manifestPath,
				release,
				pending,
				kube,
				configurationSha256: recorded.configuration,
				...extra,
			});
		await verify();
		const evidenceFile = current.AGENT_INFRA_NETWORKPOLICY_EVIDENCE_FILE;
		const measured = readFileSync(evidenceFile);
		writeFileSync(evidenceFile, measured + " ");
		await assert.rejects(verify(), /PREVIEW_INITIAL_NETWORK_INVALID/);
		writeFileSync(evidenceFile, measured);
		for (const change of [
			({ docs }) => {
				docs.find(
					(doc) =>
						doc.kind === "Secret" &&
						doc.metadata.labels?.["app.kubernetes.io/component"] ===
							"platform-api",
				).data["configuration.mjs"] = b64("export const drift=true;");
			},
			({ secret }) => {
				secret.data["configuration.mjs"] = b64("export const drift=true;");
			},
			({ secret }) => {
				secret.data["worker-network.mjs"] = b64(
					workerConfigurationSource(config),
				);
			},
			({ pod }) => {
				pod.containers[0].volumeMounts.find(
					(m) => m.subPath === "worker-network.mjs",
				).readOnly = false;
			},
			({ worker }) => {
				worker.spec.selector.matchLabels.other = "true";
			},
			({ worker }) => {
				worker.spec.template.metadata.labels.extra = "true";
			},
			({ pod }) => {
				pod.containers[0].env.find(
					(e) => e.name === "AGENT_INFRA_AGENT_WORKLOAD_PLACEMENT",
				).value = '{"architecture":"arm64","legacyUnplaced":"reject"}';
			},
			({ pod }) => {
				pod.containers[0].env.push({
					name: "PLATFORM_WORKER_FILE_EXCHANGE_ORIGIN",
					value: "https://unapproved.invalid",
				});
			},
			({ secret }) => {
				delete secret.data["worker-network-fields.mjs"];
			},
		]) {
			const docs = previewChartDocuments(candidate.manifest, ns);
			const worker = docs.find(
				(o) =>
					o.kind === "Deployment" && o.metadata.name === "agent-infra-worker",
			);
			const pod = worker.spec.template.spec;
			const secret = docs.find(
				(o) => o.kind === "Secret" && o.data["worker-network.mjs"],
			);
			change({ secret, pod, worker, docs });
			writeFileSync(
				candidate.manifestPath,
				docs.map((doc) => stringify(doc)).join("---\n"),
			);
			await assert.rejects(
				verify(),
				/^Error: PREVIEW_INITIAL_NETWORK_INVALID$/,
			);
		}
		writeFileSync(candidate.manifestPath, candidate.manifest);
		await assert.rejects(
			verify({ configurationSha256: "0".repeat(64) }),
			/PREVIEW_INITIAL_NETWORK_INVALID/,
		);
		await assert.rejects(
			verify({
				kube: () => {
					throw new Error("isolated-material-sentinel");
				},
			}),
			/^Error: PREVIEW_INITIAL_NETWORK_INVALID$/,
		);
		const uid = world.nodes[1].metadata.uid;
		world.nodes[1].metadata.uid = binding.namespaceUid;
		await assert.rejects(verify(), /PREVIEW_INITIAL_NETWORK_INVALID/);
		world.nodes[1].metadata.uid = uid;
		await verify();
	}
}
