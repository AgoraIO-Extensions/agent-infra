import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, parseAllDocuments } from "yaml";
import { validateWorkflowDocuments } from "../.github/scripts/verify-workflow-policy.mjs";
import { requiredInputs } from "../deploy/ack/bootstrap-inputs.ts";
import {
	runCoreDrain,
	validateCoreDrainManifest,
} from "../deploy/ack/isolated-core-drain.ts";
import { runMaintenance } from "../deploy/ack/isolated-maintenance.ts";
import { renderedHash } from "../deploy/ack/isolated-publication-assembly.ts";
import { recoveryPublication } from "../deploy/ack/isolated-recovery-candidate.ts";
import { probeLabelKeysV1 } from "../deploy/ack/networkpolicy-probe.mjs";
import {
	networkPolicyDeploymentConfig,
	workerConfigurationSource,
} from "./support/networkpolicy-evidence.mjs";
import { cluster } from "./support/networkpolicy-probe-cluster.mjs";

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const appSource = "822f676d592daec87c3e6613468d32023e972353";
const chartSource = "a0e7df136a18543e1d799bb85e6c2d129f027f1e";
const sdkImage = `ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex@sha256:${"a".repeat(64)}`;
const probeImage = `registry.example.test/platform-worker@sha256:${"b".repeat(64)}`;
const docs = (manifest) =>
	parseAllDocuments(manifest)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
const b64 = (value) => Buffer.from(value).toString("base64");
const key = (object) => `${object.kind}/${object.metadata.name}`;
const digest = (value) => createHash("sha256").update(value).digest("hex");

test("the maintenance workflow guard requires all three fixed drain commands", () => {
	const directory = new URL("../.github/workflows/", import.meta.url);
	const workflows = Object.fromEntries(
		readdirSync(directory)
			.filter((name) => name.endsWith(".yml"))
			.map((name) => [
				name,
				parse(readFileSync(new URL(name, directory), "utf8")),
			]),
	);
	assert.deepEqual(validateWorkflowDocuments(workflows), []);
	const command =
		workflows["maintain-ack-4405.yml"].on.workflow_dispatch.inputs.command;
	const original = command.options;
	for (const name of ["plan-core-drain", "drain-core", "core-drain-status"]) {
		command.options = original.filter((option) => option !== name);
		assert.match(
			validateWorkflowDocuments(workflows).join("\n"),
			/Isolated ACK maintenance requires/u,
			name,
		);
	}
});

test("the fixed maintenance status command uses the protected source and reads the original release", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "isolated-core-status-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const repository = "AgoraIO-Extensions/agent-infra";
	const env = {
		GITHUB_REPOSITORY: repository,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/maintain-ack-4405.yml@refs/heads/main`,
		GITHUB_SHA: "a".repeat(40),
		GITHUB_RUN_ID: "1",
		GITHUB_RUN_ATTEMPT: "1",
		ACK_4405_COMMAND: "core-drain-status",
		KUBERNETES_OIDC_AUDIENCE: "test",
		RUNNER_TEMP: dir,
	};
	const target = {
		namespace,
		clusterUid: "cluster-uid",
		namespaceUid: "namespace-uid",
		installationId: "original",
	};
	const original = { run: "1", attempt: "1", source: appSource };
	const revision = 45;
	const binding = {
		type: "helm.sh/release.v1",
		namespace,
		release,
		revision,
		releaseUid: "release-uid",
	};
	const version = `sh.helm.release.v1.${release}.v${revision}`;
	const releaseBytes = b64(
		b64(
			JSON.stringify({
				name: release,
				namespace,
				version: revision,
				info: { status: "deployed" },
				manifest: "",
			}),
		),
	);
	const releaseSha256 = `sha256:${createHash("sha256").update(releaseBytes).digest("hex")}`;
	const secret = (name, details = {}) => ({
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name,
			namespace,
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
			uid: name,
			resourceVersion: "1",
			...details,
		},
	});
	const objects = {
		"namespace/kube-system": {
			metadata: {
				name: "kube-system",
				uid: target.clusterUid,
				resourceVersion: "1",
			},
		},
		[`namespace/${namespace}`]: {
			metadata: {
				name: namespace,
				uid: target.namespaceUid,
				resourceVersion: "1",
				labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
			},
		},
		"secret/ack4405-maintenance": {
			...secret("ack4405-maintenance"),
			data: {
				"maintenance.json": b64(
					JSON.stringify({
						schemaVersion: 1,
						release,
						target,
						app: original,
						codex: original,
						workerConfiguration: { name: "old-config", sha256: releaseSha256 },
						repair: {
							revision,
							releaseSha256,
							previousDigest: `sha256:${"1".repeat(64)}`,
							runtimeHostDigest: `sha256:${"2".repeat(64)}`,
						},
					}),
				),
				"core-drain.json": b64(
					JSON.stringify({
						schemaVersion: 1,
						revision,
						releaseUid: binding.releaseUid,
						releaseSha256,
					}),
				),
			},
		},
		"secret/ack4405-core-drain": secret("ack4405-core-drain"),
		[`secret/${version}`]: {
			...secret(version, {
				uid: binding.releaseUid,
				labels: {
					owner: "helm",
					name: release,
					version: String(revision),
					status: "deployed",
				},
			}),
			type: binding.type,
			data: { release: releaseBytes },
		},
	};
	const output = [];
	const errors = [];
	const calls = [];
	const service = {
		caExists: () => true,
		run: (command, args) => {
			calls.push([command, args]);
			if (command === "git") {
				assert.equal(args.at(-1), "write-tree");
				return `${"b".repeat(40)}\n`;
			}
			assert.equal(command, "kubectl");
			const [verb, kind, name, flag, format] = args.slice(-5);
			assert.equal(verb, "get");
			assert.equal(flag, "-o");
			if (format === "json") return JSON.stringify(objects[`${kind}/${name}`]);
			assert.equal(name, `sh.helm.release.v1.${release}.v${revision + 1}`);
			throw Object.assign(new Error("absent"), {
				status: 1,
				stderr: `Error from server (NotFound): secrets "${name}" not found`,
			});
		},
	};
	const report = {
		stdout: (message) => output.push(JSON.parse(message)),
		stderr: (message) => errors.push(message),
	};
	assert.equal(
		await runMaintenance(
			{ ...env, GITHUB_REF_PROTECTED: "false" },
			report,
			service,
		),
		1,
	);
	assert.deepEqual(calls, []);
	assert.deepEqual(errors, ["ACK_4405_UNTRUSTED_SOURCE"]);
	assert.equal(await runMaintenance(env, report, service), 0);
	assert.equal(output[0].status, "not-planned");
	assert.equal(output[0].baselineReleaseUid, binding.releaseUid);
	assert.equal(output[0].successorState, "not-found");
	assert.deepEqual(output[0].executor, {
		source: env.GITHUB_SHA,
		tree: "b".repeat(40),
		operation: "1/1",
	});
});

function renderOriginal(t, source = chartSource) {
	const dir = mkdtempSync(join(tmpdir(), "isolated-core-drain-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const archive = execFileSync("git", ["archive", source, "deploy/ack/chart"]);
	execFileSync("tar", ["-x", "-C", dir], { input: archive });
	const chart = join(dir, "deploy/ack/chart");
	const values = {
		workloadNamespace: namespace,
		agentWorkloadScheduling: { enabled: true },
		sessionRuntimeScheduling: { enabled: true },
		sigCorePilot: "new",
		sigCoreSdkTrialImage: sdkImage,
	};
	const render = (config, chartDir = chart) => {
		const file = join(dir, "values.json");
		writeFileSync(file, JSON.stringify(config));
		return execFileSync(
			"helm",
			[
				"template",
				release,
				chartDir,
				"--namespace",
				namespace,
				"--kube-version",
				"1.36.0",
				"--is-upgrade",
				"-f",
				file,
			],
			{ encoding: "utf8" },
		);
	};
	const files = (part) =>
		readdirSync(join(chart, part), { recursive: true, withFileTypes: true })
			.filter((item) => item.isFile())
			.map((item) => ({
				name: join(item.parentPath, item.name).slice(chart.length + 1),
				data: b64(readFileSync(join(item.parentPath, item.name))),
			}));
	const storedChart = {
		metadata: parse(readFileSync(join(chart, "Chart.yaml"), "utf8")),
		values: parse(readFileSync(join(chart, "values.yaml"), "utf8")),
		schema: b64(readFileSync(join(chart, "values.schema.json"))),
		templates: files("templates"),
		files: files("files"),
	};
	return { values, render, storedChart, dir };
}

test("the installed chart switches new sessions back to ordinary placement and retains the exact SDK image", (t) => {
	const { values, render } = renderOriginal(t);
	const original = render(values);
	const next = render({ ...values, sigCorePilot: "drain" });
	assert.deepEqual(validateCoreDrainManifest(original, next, sdkImage), [
		"ValidatingAdmissionPolicy/ack-community-m1-4405-session-network-compute",
		"ValidatingAdmissionPolicyBinding/ack-community-m1-4405-session-network-compute",
	]);
	const objects = parseAllDocuments(next)
		.map((doc) => doc.toJSON())
		.filter(Boolean);
	const web = objects.find(
		(item) =>
			item.kind === "Deployment" && item.metadata.name === "agent-infra-web",
	);
	web.spec.replicas += 1;
	assert.throws(
		() =>
			validateCoreDrainManifest(
				original,
				objects.map((doc) => JSON.stringify(doc)).join("\n---\n"),
				sdkImage,
			),
		/ACK_4405_DRAIN_MANIFEST_DRIFT/u,
	);
	assert.throws(
		() =>
			validateCoreDrainManifest(
				original,
				next,
				sdkImage.replace(/a{64}$/u, "b".repeat(64)),
			),
		/ACK_4405_DRAIN_RETAINED_IMAGE_MISMATCH/u,
	);
});

function harness(t, { source, revision = 47, overlay } = {}) {
	const { values, render, storedChart, dir } = renderOriginal(t, source);
	const projection = workerConfigurationSource(
		networkPolicyDeploymentConfig(),
	).replace("export const workloadInput = {", "const workloadInput = {");
	const config = {
		...values,
		configuration: {
			enabled: true,
			api: {
				"configuration.mjs": b64(
					"const configure = (options) => options; export default configure({});\n",
				),
			},
			worker: {
				"configuration.mjs": b64(projection + "export { workloadInput };\n"),
			},
		},
		...(overlay?.(dir) ?? {}),
	};
	const manifest = render(config);
	const world = cluster();
	const target = {
		namespace,
		namespaceUid: world.state.namespaceUid,
		clusterUid: world.state.kubeSystemUid,
		installationId: "original",
	};
	const releaseUid = "a1111111-1111-4111-8111-111111111111";
	const releaseSha256 = "sha256:" + "1".repeat(64);
	const authority = {
		target,
		supply: { schemaVersion: 1, revision, releaseUid, releaseSha256 },
		stamp: "initial",
	};
	const initial = {
		secret: {
			kind: "Secret",
			metadata: { name: "helm-history", uid: releaseUid, resourceVersion: "1" },
		},
		record: {
			name: release,
			namespace,
			version: revision,
			config,
			manifest,
			chart: storedChart,
		},
		status: "deployed",
		digest: releaseSha256,
	};
	const stored = new Map([[revision, initial]]);
	const pvc = {
		name: "original-pvc",
		uid: "a2222222-2222-4222-8222-222222222222",
	};
	const live = new Map();
	function store(object, seq) {
		const old = live.get(key(object));
		const metadata = {
			...(object.kind.endsWith("Policy") ||
			object.kind.endsWith("PolicyBinding")
				? {}
				: { namespace }),
			...object.metadata,
			uid: old?.metadata.uid ?? `managed-${seq}`,
			resourceVersion: String(seq),
			generation: 1,
			annotations: {
				...object.metadata.annotations,
				"meta.helm.sh/release-name": release,
				"meta.helm.sh/release-namespace": namespace,
			},
		};
		const replicas = object.spec?.replicas ?? 1;
		const status = {
			observedGeneration: 1,
			replicas,
			readyReplicas: replicas,
			availableReplicas: replicas,
			updatedReplicas: replicas,
		};
		live.set(key(object), {
			...object,
			metadata,
			...(object.kind === "Deployment" ? { status } : {}),
			...(object.kind === "ValidatingAdmissionPolicy"
				? {
						status: {
							observedGeneration: 1,
							typeChecking: { expressionWarnings: [] },
						},
					}
				: {}),
		});
	}
	docs(manifest).forEach(store);
	for (const dep of requiredInputs(manifest)) {
		const id = `${dep.kind}/${dep.name}`;
		if (!live.has(id))
			live.set(id, {
				kind: dep.kind,
				metadata: {
					name: dep.name,
					namespace,
					uid: "external-" + dep.name,
					resourceVersion: "1",
				},
				data: Object.fromEntries([...dep.keys].map((name) => [name, "unused"])),
			});
	}
	live.set("pvc/" + pvc.name, {
		kind: "PersistentVolumeClaim",
		metadata: { ...pvc, namespace, resourceVersion: "1" },
		status: { phase: "Bound" },
	});
	live.set("secret/ack4405-core-drain", {
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: "ack4405-core-drain",
			namespace,
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
			uid: "original-receipt",
			resourceVersion: "1",
		},
	});
	const slot = () => live.get("secret/ack4405-core-drain");
	const quota = live.get("ResourceQuota/agent-infra-ack-quota");
	const report = [];
	const deleted = [];
	let pendingDeletion;
	const options = {
		nodeUidChanged: false,
		unknown: false,
		driftAfterPreflight: false,
		driftAfterClaim: false,
		delayProbeDeletion: false,
		adoptionDriftAfterClaim: undefined,
		lostProbeUid: false,
		probeSample: undefined,
		probeTargetChange: undefined,
	};
	const snapshot = join(dir, "cluster.json");
	const bin = join(dir, "kubectl");
	// The child CLI and preflight see the same synthetic Kubernetes state as the orchestrator.
	writeFileSync(
		bin,
		`#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
import { cluster } from ${JSON.stringify(new URL("./support/networkpolicy-probe-cluster.mjs", import.meta.url).href)};
const state = JSON.parse(readFileSync(${JSON.stringify(snapshot)}, "utf8"));
const world = cluster();
Object.assign(world.state, state.world);
for (const [key, object] of state.probes) world.objects.set(key, object);
const args = process.argv.slice(2);
const call = args.slice(args.findIndex(arg => arg === "get" || arg === "exec"));
try {
	if (call[0] === "get" && call[1] === "nodes") {
		process.stdout.write(JSON.stringify({ items: state.nodes }));
	} else if (call[0] === "get" && ["Secret", "ConfigMap"].includes(call[1])) {
		process.stdout.write(JSON.stringify(state.live[call[1] + "/" + call[2]]));
	} else if (call[0] === "exec") {
		process.stdout.write(state.probeSample ? JSON.stringify({ outcome: state.probeSample }) :
			await world.exec({ pod: call[1], host: call[8] }));
		if (state.probeTargetChange) {
			const index = state.probes.findIndex(([, object]) => object.status?.podIP === call[8]);
			if (index < 0) throw new Error("fixture target missing");
			const target = state.probes[index][1];
			if (state.probeTargetChange === "restart")
				target.status.containerStatuses[0].restartCount = 1;
			else if (state.probeTargetChange === "restart-count-unavailable")
				delete target.status.containerStatuses[0].restartCount;
			else if (state.probeTargetChange === "replacement")
				target.metadata.uid = "replacement-uid";
			else
				state.probes.splice(index, 1);
			writeFileSync(${JSON.stringify(snapshot)}, JSON.stringify(state));
		}
	} else {
		process.stdout.write(world.kubectl(call));
	}
} catch (error) { process.stderr.write(error.stderr ?? error.message); process.exitCode = 1; }
`,
		{ mode: 0o700 },
	);
	const kube = (args, input) => {
		const [verb, noun, name] = args;
		if (verb === "patch") {
			assert.equal(noun, "secret");
			assert.equal(name, "ack4405-core-drain");
			assert.equal(input, undefined);
			const file = args[args.indexOf("--patch-file") + 1];
			assert.equal(statSync(file).mode & 0o777, 0o600);
			const patch = JSON.parse(readFileSync(file, "utf8"));
			assert.equal(patch[0].value, slot().metadata.uid);
			assert.equal(patch[1].value, slot().metadata.resourceVersion);
			slot().data = patch[2].value;
			slot().metadata.resourceVersion = String(
				Number(slot().metadata.resourceVersion) + 1,
			);
			const record = JSON.parse(
				Buffer.from(slot().data["operation.json"], "base64"),
			);
			if (record.state === "attempted" && options.driftAfterClaim) {
				const web = live.get("Deployment/agent-infra-web");
				web.spec.replicas += 1;
				web.metadata.resourceVersion += "1";
			}
			if (record.state === "attempted" && options.adoptionDriftAfterClaim) {
				const key = "secret/ack4405-codex-candidate-receipt";
				if (options.adoptionDriftAfterClaim === "remove") live.delete(key);
				else live.get(key).data["receipt.json"] = b64('{"changed":true}');
			}
			return name;
		}
		if (verb === "create") {
			const object = parse(input);
			assert.match(object.metadata.name, /^np-probe-[a-f0-9]{12}-n0-/u);
			assert.equal(object.metadata.namespace, namespace);
			const { probeRun } = JSON.parse(
				Buffer.from(slot().data["operation.json"], "base64"),
			);
			assert.equal(object.metadata.labels[probeLabelKeysV1.run], probeRun);
			const podSpec =
				object.kind === "Deployment"
					? object.spec.template.spec
					: object.kind === "Pod"
						? object.spec
						: undefined;
			if (podSpec) {
				assert.equal(podSpec.automountServiceAccountToken, false);
				assert.equal(podSpec.volumes, undefined);
			}
			const created = world.apply(object);
			created.metadata.resourceVersion = "1";
			quota.metadata.resourceVersion = String(
				Number(quota.metadata.resourceVersion) + 1,
			);
			quota.status = { used: { pods: "9" } };
			if (options.lostProbeUid) {
				options.lostProbeUid = false;
				throw new Error("create response was lost");
			}
			return JSON.stringify(created);
		}
		if (verb === "delete") {
			assert.equal(noun, "--raw");
			const parts = name.split("/");
			const resource = {
				deployments: "deployment",
				networkpolicies: "networkpolicy",
				pods: "pod",
			}[parts.at(-2)];
			const nameOfObject = parts.at(-1);
			const object = world.objects.get(`${resource}/${nameOfObject}`);
			assert.equal(parts.at(-3), namespace);
			assert.deepEqual(JSON.parse(input).preconditions, {
				uid: object.metadata.uid,
				resourceVersion: object.metadata.resourceVersion,
			});
			assert.match(nameOfObject, /^np-probe-[a-f0-9]{12}-n0-/u);
			deleted.push([resource, nameOfObject]);
			quota.metadata.resourceVersion = String(
				Number(quota.metadata.resourceVersion) + 1,
			);
			quota.status = { used: { pods: "8" } };
			if (options.delayProbeDeletion) {
				options.delayProbeDeletion = false;
				pendingDeletion = `${resource}/${nameOfObject}`;
				return "";
			}
			return world.kubectl(["delete", resource, nameOfObject]);
		}
		if (verb === "rollout") {
			assert.deepEqual(args.slice(0, 2), ["rollout", "status"]);
			assert.match(name, /^deployment\/np-probe-[a-f0-9]{12}-n0-target$/u);
			assert(world.objects.has(name));
			return "";
		}
		if (verb === "wait") {
			if (noun === "--for=delete") {
				assert.equal(name, pendingDeletion);
				assert.match(name, /^networkpolicy\/np-probe-[a-f0-9]{12}-n0-allow$/u);
				pendingDeletion = undefined;
				return world.kubectl(["delete", ...name.split("/")]);
			}
			assert.equal(noun, "--for=condition=Ready");
			const sources = args.slice(2, -1);
			assert.equal(sources.length, 2);
			for (const source of sources) {
				assert.match(
					source,
					/^pod\/np-probe-[a-f0-9]{12}-n0-src-(?:worker|other)$/u,
				);
				assert(world.objects.has(source));
			}
			return "";
		}
		assert.equal(verb, "get");
		if (noun.includes("/")) {
			const requested = args.slice(
				1,
				args.findIndex((arg) => arg.startsWith("-")),
			);
			if (args.includes("--ignore-not-found"))
				return live.has(noun) ? JSON.stringify(live.get(noun)) : "";
			return JSON.stringify({ items: requested.map((id) => live.get(id)) });
		}
		if (live.has(`${noun}/${name}`))
			return JSON.stringify(live.get(`${noun}/${name}`));
		if (
			args.includes("--ignore-not-found") &&
			!world.objects.has(`${noun}/${name}`)
		)
			return "";
		return world.kubectl(args);
	};
	let helmWrites = 0;
	const run = (binary, args, settings) => {
		if (binary !== "helm") {
			writeFileSync(
				snapshot,
				JSON.stringify({
					world: world.state,
					probeSample: options.probeSample,
					probeTargetChange: options.probeTargetChange,
					live: Object.fromEntries(live),
					probes: [...world.objects],
					nodes: [
						options.nodeUidChanged
							? {
									...world.nodes[0],
									metadata: {
										...world.nodes[0].metadata,
										uid: target.namespaceUid,
									},
								}
							: world.nodes[0],
					],
				}),
			);
			const command =
				options.probeSample &&
				args[0]?.endsWith("/networkpolicy-probe.mjs") &&
				args[1] === "probe"
					? [...args, "--settle-seconds", "1"]
					: args;
			const result = execFileSync(binary, command, {
				encoding: "utf8",
				...settings,
				stdio: ["pipe", "pipe", "pipe"],
			});
			if (binary === "bash" && options.driftAfterPreflight) {
				const web = live.get("Deployment/agent-infra-web");
				web.spec.replicas += 1;
			}
			return result;
		}
		const desired = JSON.parse(settings.input);
		assert.deepEqual(desired, { ...config, sigCorePilot: "drain" });
		const nextManifest = render(desired, args[2]);
		const next = {
			...initial.record,
			config: desired,
			manifest: nextManifest,
			version: revision + 1,
		};
		if (!args.includes("--dry-run=server")) {
			helmWrites++;
			assert(args.includes("--wait"));
			assert(args.includes("--no-hooks"));
			assert(args.includes("--post-renderer"));
			docs(nextManifest).forEach(store);
			stored.set(revision, {
				...initial,
				status: "superseded",
				digest: "superseded-record",
			});
			stored.set(revision + 1, {
				...initial,
				record: next,
				secret: {
					...initial.secret,
					metadata: {
						...initial.secret.metadata,
						name: "helm-history-successor",
						uid: "a3333333-3333-4333-8333-333333333333",
					},
				},
			});
			if (options.unknown) throw new Error("helm response was lost");
		}
		return JSON.stringify(next);
	};
	let count = 0;
	const execute = (command, source = "a") => {
		const directory = mkdtempSync(join(dir, "operation-"));
		return runCoreDrain({
			command,
			environment: {
				PATH: `${dir}:${process.env.PATH}`,
				GITHUB_SHA: source.repeat(40),
				GITHUB_RUN_ID: String(++count),
				GITHUB_RUN_ATTEMPT: "1",
			},
			executorTree: source.repeat(40),
			directory,
			kubeconfig: join(dir, "mock-kubeconfig"),
			kube,
			run,
			readAuthority: () => structuredClone(authority),
			readRelease: (version) => structuredClone(stored.get(version)),
			successorState: (version) =>
				stored.has(version + 1) ? "present" : "not-found",
			readAdoptionReceipt: () => ({
				kind: "Secret",
				type: "Opaque",
				metadata: {
					name: "ack4405-codex-candidate-receipt",
					namespace,
					uid: "candidate-receipt-uid",
					resourceVersion: "1",
					labels: {
						"agent-infra.agora.io/bootstrap-id": target.installationId,
					},
				},
				data: {
					"receipt.json": b64("{}"),
					"recovery-adoption.json": b64("{}"),
				},
			}),
			adoption: async () => ({ sdkImage, probeImage, appSource, pvc }),
			report: (receipt) => report.push(receipt),
		});
	};
	const approve = () => {
		slot().data["approval.json"] = b64(
			JSON.stringify({
				schemaVersion: 1,
				planSha256: report.at(-1).planSha256,
			}),
		);
		slot().metadata.resourceVersion = String(
			Number(slot().metadata.resourceVersion) + 1,
		);
	};
	return {
		execute,
		dir,
		initial,
		kube,
		run,
		pvc,
		options,
		live,
		report,
		approve,
		slot,
		deleted,
		world,
		target,
		writes: () => helmWrites,
	};
}

test("the original release plans using the real probe and ordinary preflight, then resolves a lost drain response on a newer source", async (t) => {
	const h = harness(t);
	await assert.rejects(h.execute("drain-core"), /EVIDENCE_REQUIRED/u);
	assert.equal(h.report.at(-1).networkPolicy, "unknown");
	await h.execute("core-drain-status");
	assert.equal(h.report.at(-1).status, "not-planned");
	h.options.delayProbeDeletion = true;
	await h.execute("plan-core-drain");
	assert.equal(h.report.at(-1).status, "planned");
	assert.equal(h.report.at(-1).networkPolicy, "passed");
	assert.equal(h.world.objects.size, 0);
	assert.equal(h.deleted.length, 6);
	assert.equal(h.writes(), 0);
	h.approve();
	const original = h.slot().data["operation.json"];
	const tampered = JSON.parse(Buffer.from(original, "base64").toString("utf8"));
	tampered.plan.chartSha256 = "sha256:" + "2".repeat(64);
	h.slot().data["operation.json"] = b64(JSON.stringify(tampered));
	await assert.rejects(h.execute("drain-core", "b"), /PLAN_BINDING_DRIFT/u);
	h.slot().data["operation.json"] = original;
	const uid = h.target.namespaceUid;
	h.target.namespaceUid = h.target.clusterUid;
	await assert.rejects(
		h.execute("drain-core", "b"),
		/OPERATION_BINDING_DRIFT/u,
	);
	h.target.namespaceUid = uid;
	const clock = t.mock.method(
		Date,
		"now",
		() => Date.parse(tampered.plan.expiresAt) + 1,
	);
	await assert.rejects(h.execute("drain-core", "b"), /EVIDENCE_EXPIRED/u);
	clock.mock.restore();
	h.options.nodeUidChanged = true;
	await assert.rejects(h.execute("drain-core", "b"), /PREFLIGHT_REJECTED/u);
	assert.equal(h.report.at(-1).code, "CANDIDATE_NODE_DRIFT");
	assert.equal(h.writes(), 0);
	h.options.nodeUidChanged = false;
	h.options.driftAfterPreflight = true;
	await assert.rejects(h.execute("drain-core", "b"), /BASELINE_OBJECT_DRIFT/u);
	assert.equal(h.writes(), 0);
	h.options.driftAfterPreflight = false;
	h.live.get("Deployment/agent-infra-web").spec.replicas--;
	const beforeClaim = structuredClone(h.slot());
	const beforeWeb = structuredClone(h.live.get("Deployment/agent-infra-web"));
	h.options.driftAfterClaim = true;
	await assert.rejects(h.execute("drain-core", "b"), /BASELINE_OBJECT_DRIFT/u);
	assert.equal(h.writes(), 0);
	await assert.rejects(
		h.execute("drain-core", "d"),
		/OPERATION_NOT_AVAILABLE/u,
	);
	await h.execute("core-drain-status", "d");
	assert.equal(h.report.at(-1).status, "unconfirmed");
	// Exercise the independent accepted-write scenario from the same synthetic plan.
	h.options.driftAfterClaim = false;
	Object.assign(h.slot(), beforeClaim);
	h.live.set("Deployment/agent-infra-web", beforeWeb);
	h.options.unknown = true;
	await assert.rejects(h.execute("drain-core", "b"), /APPLY_UNCONFIRMED/u);
	assert.equal(h.report.at(-1).status, "unconfirmed");
	assert.equal(h.writes(), 1);
	await assert.rejects(
		h.execute("drain-core", "d"),
		/OPERATION_NOT_AVAILABLE/u,
	);
	const policy = h.live.get(
		`ValidatingAdmissionPolicy/${namespace}-session-network-compute`,
	);
	const settled = policy.status;
	delete policy.status;
	await h.execute("core-drain-status", "d");
	assert.equal(h.report.at(-1).status, "unconfirmed");
	policy.status = settled;
	await h.execute("core-drain-status", "d");
	assert.equal(h.report.at(-1).status, "drained");
	assert.equal(
		h.report.at(-1).releaseUid,
		"a3333333-3333-4333-8333-333333333333",
	);
	assert.equal(h.report.at(-1).retainedSdkImage, sdkImage);
	assert.equal(h.report.at(-1).planExecutor.source, "a".repeat(40));
	assert.equal(h.report.at(-1).planExecutor.tree, "a".repeat(40));
	assert.equal(h.report.at(-1).drainExecutor.source, "b".repeat(40));
	assert.equal(h.report.at(-1).drainExecutor.tree, "b".repeat(40));
	assert.equal(h.report.at(-1).executor.source, "d".repeat(40));
	assert.equal(h.writes(), 1);
});

test("an interrupted probe leaves unconfirmed ownership for read-only status", async (t) => {
	const h = harness(t);
	h.options.lostProbeUid = true;
	await assert.rejects(
		h.execute("plan-core-drain"),
		/PROBE_CLEANUP_UNCONFIRMED/u,
	);
	await h.execute("core-drain-status", "d");
	assert.equal(h.report.at(-1).status, "probe-unconfirmed");
	assert.equal(h.report.at(-1).remainingProbeObjects, 1);
	assert.equal(h.report.at(-1).cleanup, "unconfirmed");
	assert.equal(h.deleted.length, 0);
	assert.equal(h.writes(), 0);
	const object = h.world.objects.values().next().value;
	assert.equal(
		object.metadata.labels[probeLabelKeysV1.run],
		h.report.at(-1).probeRun,
	);
});

test("the original operation preserves distinct observed rejection and unavailable samples", async (t) => {
	for (const [sample, change, verdict] of [
		["error", undefined, "unknown"],
		["timeout", undefined, "failed"],
		["timeout", "restart", "unknown"],
		["timeout", "restart-count-unavailable", "unknown"],
		["timeout", "replacement", "unknown"],
		["timeout", "missing", "unknown"],
	]) {
		const h = harness(t);
		h.options.probeSample = sample;
		h.options.probeTargetChange = change;
		await assert.rejects(h.execute("plan-core-drain"), /PROBE_UNCONFIRMED/u);
		await h.execute("core-drain-status", "d");
		assert.equal(h.report.at(-1).networkPolicy, verdict, change ?? sample);
		assert.equal(h.report.at(-1).cleanup, "confirmed");
		assert.equal(h.report.at(-1).sampleCount, 1);
		assert.equal(h.report.at(-1).remainingProbeObjects, 0);
		const record = JSON.parse(
			Buffer.from(h.slot().data["operation.json"], "base64"),
		);
		assert.equal(record.probeResult.samples[0].outcome, sample);
		await assert.rejects(h.execute("drain-core"), /EVIDENCE_REQUIRED/u);
		assert.equal(h.writes(), 0);
	}
});

test("a connected probe with an unavailable target restart count cannot plan drain", async (t) => {
	const h = harness(t);
	h.options.probeTargetChange = "restart-count-unavailable";
	await assert.rejects(h.execute("plan-core-drain"), /PROBE_UNCONFIRMED/u);
	await h.execute("core-drain-status", "d");
	assert.equal(h.report.at(-1).networkPolicy, "unknown");
	assert.equal(h.report.at(-1).code, "PROBE_TARGET_UNVERIFIED");
	assert.equal(h.report.at(-1).cleanup, "confirmed");
	assert.equal(h.report.at(-1).remainingProbeObjects, 0);
	const record = JSON.parse(
		Buffer.from(h.slot().data["operation.json"], "base64"),
	);
	assert.equal(record.probeResult.samples[0].outcome, "connected");
	await assert.rejects(h.execute("drain-core"), /EVIDENCE_REQUIRED/u);
	assert.equal(h.writes(), 0);
});

test("the maintenance entry reads the adopted catalog using only the supplied Ready API Pod", async (t) => {
	const publicationId = "original-codex-publication";
	const imageDigest = sdkImage.split("@")[1];
	const record = b64(
		JSON.stringify({
			schemaVersion: 2,
			adoption: { target: { installationId: "original" } },
			candidate: {
				templateId: "codex",
				imageDigest,
				configurationRevision: "original-catalog",
			},
		}),
	);
	const projection = workerConfigurationSource(
		networkPolicyDeploymentConfig(),
	).replace(
		"export const workloadInput = {",
		"export const workloadInput = { get templateModelBindings() { return bindings(); },",
	);
	const h = harness(t, {
		source: "13606da8a",
		revision: 31,
		overlay: (dir) => ({
			publicOrigin: "https://localhost:18451",
			ingress: { enabled: false },
			configuration: {
				enabled: true,
				api: {
					"configuration.mjs": b64(
						"const configure = (options) => options; export default configure({});\n",
					),
					"template-validation-codex.json": record,
				},
				worker: {
					"configuration.mjs": b64(
						"function bindings() { return []; }\n" + projection,
					),
					"template-validation-codex.json": record,
					"template-publication.mjs": b64(
						readFileSync(
							join(dir, "deploy/ack/chart/files/template-publication.mjs"),
						),
					),
				},
			},
			isolatedPublicationAdminId: publicationId,
			automaticTemplatePublication: {
				enabled: true,
				publicationIds: { codex: publicationId },
				origin: `https://agent-infra-template-publication.${namespace}.svc`,
				secretRef: {
					name: "ack4405-publication-authority",
					key: "publications.json",
				},
				clusterTLS: {
					serverSecretName: "ack4405-publication-tls",
					caConfigMapName: "ack4405-publication-ca",
				},
			},
		}),
	});
	const repository = "AgoraIO-Extensions/agent-infra";
	const releaseObject = h.initial.record;
	const historyName = `sh.helm.release.v1.${release}.v31`;
	const target = h.target;
	const api = h.live.get("Deployment/agent-infra-api");
	const rsName = "agent-infra-api-12345";
	const podName = rsName + "-abcde";
	const podUid = "named-api-pod-uid";
	const validationRef = `template-${"d".repeat(64)}`;
	const adoption = {
		schemaVersion: 1,
		executorSource: "033017939090a1b3ce729306c544be78fb4204f0",
		candidateOperation: "123/1",
		publicationId,
		capacity: { schemaVersion: 1 },
		pvc: h.pvc,
	};
	const make = (kind, name, uid, extra = {}) => ({
		kind,
		metadata: {
			namespace,
			name,
			uid,
			resourceVersion: "1",
			...extra,
		},
	});
	const secret = (name, uid, data) => ({
		...make("Secret", name, uid, {
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		}),
		type: "Opaque",
		data,
	});
	const releaseBytes = b64(
		b64(JSON.stringify({ ...releaseObject, info: { status: "deployed" } })),
	);
	const history = secret(historyName, h.initial.secret.metadata.uid, {
		release: releaseBytes,
	});
	history.type = "helm.sh/release.v1";
	history.metadata.labels = {
		name: release,
		owner: "helm",
		status: "deployed",
		version: "31",
	};
	const validUntil = Date.now() + 600_000;
	const candidateTarget = {
		...target,
		sourceCommit: recoveryPublication.source,
	};
	const candidate = secret(
		"ack4405-codex-candidate-receipt",
		"candidate-receipt-uid",
		{
			"receipt.json": b64(
				JSON.stringify({
					schemaVersion: 1,
					status: "passed",
					architecture: "linux/amd64",
					binding: {
						target: candidateTarget,
						operation: { run: "123", attempt: "1" },
						imageReference: sdkImage,
						imageDigest,
						activeImage: sdkImage.replace(/a{64}$/u, "c".repeat(64)),
					},
					modelId: "fixture-model",
					configurationRevision: "original-catalog",
					validUntil,
				}),
			),
		},
	);
	// Match the v1 writer in 033017939, which recorded no preparation.
	const historicalPlan = {
		schemaVersion: 1,
		operation: adoption.candidateOperation,
		executorSource: adoption.executorSource,
		baselineRevision: 30,
		publicationId,
		imageDigest,
		target: candidateTarget,
		baselineSha256: digest("original r30 manifest"),
		requestSha256: digest(JSON.stringify(adoption)),
		receiptUid: candidate.metadata.uid,
		receiptSha256: digest(candidate.data["receipt.json"]),
		manifestSha256: renderedHash(releaseObject.manifest),
		validation: record,
		validationRef,
		validUntil,
		receiptVersion: candidate.metadata.resourceVersion,
	};
	const setAdoption = (state) => {
		candidate.data["recovery-adoption.json"] = b64(
			JSON.stringify({
				...historicalPlan,
				state,
				...(state === "attempted" && {
					adoptionExecutorSource: adoption.executorSource,
				}),
			}),
		);
	};
	setAdoption("attempted");
	const managedName = (name) => `secret/${name}`;
	h.live.set(managedName(historyName), history);
	h.live.set(managedName(candidate.metadata.name), candidate);
	h.live.set(
		managedName("ack4405-maintenance"),
		secret("ack4405-maintenance", "maintenance-uid", {
			"maintenance.json": b64(
				JSON.stringify({
					schemaVersion: 1,
					release,
					target,
					app: { source: appSource, run: "10", attempt: "1" },
					codex: { source: appSource, run: "10", attempt: "1" },
					workerConfiguration: {
						name: "old-worker",
						sha256: `sha256:${"1".repeat(64)}`,
					},
					repair: {
						revision: 29,
						releaseSha256: `sha256:${"2".repeat(64)}`,
						previousDigest: `sha256:${"1".repeat(64)}`,
						runtimeHostDigest: `sha256:${"0".repeat(64)}`,
					},
				}),
			),
			"core-drain.json": b64(
				JSON.stringify({
					schemaVersion: 1,
					revision: 31,
					releaseUid: history.metadata.uid,
					releaseSha256: `sha256:${digest(releaseBytes)}`,
				}),
			),
			"core-drain-catalog-pod.json": b64(
				JSON.stringify({ schemaVersion: 1, podName, podUid }),
			),
			"codex-recovery-adoption.json": b64(JSON.stringify(adoption)),
		}),
	);
	h.live.set(
		"namespace/kube-system",
		make("Namespace", "kube-system", target.clusterUid),
	);
	h.live.set(
		`namespace/${namespace}`,
		make("Namespace", namespace, target.namespaceUid, {
			labels: { "agent-infra.agora.io/bootstrap-id": target.installationId },
		}),
	);
	h.live.set(
		`replicaset/${rsName}`,
		make("ReplicaSet", rsName, "api-rs-uid", {
			ownerReferences: [
				{
					kind: "Deployment",
					name: api.metadata.name,
					uid: api.metadata.uid,
					controller: true,
				},
			],
		}),
	);
	h.live.set(`pod/${podName}`, {
		...make("Pod", podName, podUid, {
			ownerReferences: [
				{
					kind: "ReplicaSet",
					name: rsName,
					uid: "api-rs-uid",
					controller: true,
				},
			],
		}),
		spec: api.spec.template.spec,
		status: {
			phase: "Running",
			containerStatuses: [
				{
					name: "platform-api",
					ready: true,
					state: { running: {} },
					containerID: "fixture-container",
				},
			],
		},
	});
	const attempts = [];
	let permit = false;
	let currentSource = appSource;
	const artifactName = (kind) => `${kind}-${currentSource}-1`;
	const indexMarker = "published-indexes";
	const platformMarker = "published-platform-indexes";
	const gh = (args) => {
		if (args[0] === "api") {
			const endpoint = args.at(-1).slice(`repos/${repository}/`.length);
			const id = endpoint.match(/^actions\/runs\/(\d+)\/attempts\/1$/u)?.[1];
			const path = ".github/workflows/publish-images.yml";
			if (id) {
				currentSource = id === "10" ? appSource : recoveryPublication.source;
				return JSON.stringify({
					id: Number(id),
					run_attempt: 1,
					workflow_id: 20,
					conclusion: "success",
					status: "completed",
					repository: { full_name: repository },
					head_repository: { full_name: repository },
					path,
					event: "workflow_dispatch",
					head_branch: "main",
					display_title: `workflow_dispatch | publish-images | main | ${currentSource}`,
				});
			}
			if (endpoint === "actions/workflows/publish-images.yml")
				return JSON.stringify({ id: 20, path });
			if (endpoint === "git/ref/heads/main")
				return JSON.stringify({
					ref: "refs/heads/main",
					object: { type: "commit", sha: currentSource },
				});
			if (
				endpoint ===
				`compare/${adoption.executorSource}...10ad22d9489ed1b0400303133c5af8b52f3503d9?per_page=1`
			)
				return JSON.stringify({
					status: "ahead",
					behind_by: 0,
					merge_base_commit: { sha: adoption.executorSource },
				});
			if (endpoint.startsWith("compare/"))
				return JSON.stringify({ status: "identical" });
			assert.match(endpoint, /\/artifacts\?/u);
			return JSON.stringify([
				{
					artifacts: [indexMarker, platformMarker].map((mark) => ({
						name: artifactName(mark),
						size_in_bytes: 10,
					})),
				},
			]);
		}
		const destination = args[args.indexOf("--dir") + 1];
		const platform =
			args[args.indexOf("--name") + 1] === artifactName(platformMarker);
		const names = platform
			? ["web", "platform-api", "platform-worker", "enterprise-directory-sync"]
			: [
					"agent-runtime-host",
					"agent-runtime-codex",
					"agent-runtime-claude",
					"agent-runtime-opencode",
					"agent-runtime-pi",
					"custom-agent-base",
				];
		const pin = `sha256:${"0".repeat(64)}`;
		mkdirSync(destination);
		writeFileSync(
			join(destination, `${platform ? platformMarker : indexMarker}.jsonl`),
			names
				.map((name) =>
					JSON.stringify({
						commitSha: currentSource,
						reference: `ghcr.io/agoraio-extensions/agent-infra/${name}:release-${currentSource}`,
						digest: pin,
						indexDigest: pin,
						platformDigests: {
							"linux/amd64": name === "agent-runtime-codex" ? imageDigest : pin,
						},
					}),
				)
				.join("\n"),
		);
		return "";
	};
	const run = (program, args, settings) => {
		if (program === "git") return "c".repeat(40);
		if (program === "gh") return gh(args);
		if (program !== "kubectl") return h.run(program, args, settings);
		const command = args.slice(
			args.findIndex((part) =>
				[
					"get",
					"patch",
					"exec",
					"create",
					"delete",
					"rollout",
					"wait",
				].includes(part),
			),
		);
		if (command[0] === "exec") {
			assert.deepEqual(command.slice(0, -1), [
				"exec",
				"-i",
				`pod/${podName}`,
				"-c",
				"platform-api",
				"--",
				"node",
				"--input-type=module-typescript",
				"-",
				"status",
			]);
			const [read] = JSON.parse(command.at(-1));
			assert.equal(read.validationRef, validationRef);
			assert.equal(read.publicationId, publicationId);
			assert.match(settings.input, /function runPublicationPhase/u);
			attempts.push(command[2]);
			if (!permit) throw new Error("Forbidden");
			return JSON.stringify([{ publicationId, status: "active" }]);
		}
		if (
			command[0] === "get" &&
			command[2] === historyName &&
			command.at(-1) === "name"
		)
			throw new Error("named history status unavailable");
		if (
			command[1] === "secret" &&
			command[2] === `sh.helm.release.v1.${release}.v32`
		)
			throw Object.assign(new Error("absent"), {
				status: 1,
				stderr: `Error from server (NotFound): secrets "${command[2]}" not found`,
			});
		if (
			command[0] === "get" &&
			command[1] === "deployment" &&
			h.live.has(`Deployment/${command[2]}`)
		)
			return JSON.stringify(h.live.get(`Deployment/${command[2]}`));
		return h.kube(command, settings?.input);
	};
	const repoPath = `${repository}/.github/workflows/maintain-ack-4405.yml@refs/heads/main`;
	const env = {
		PATH: `${h.dir}:${process.env.PATH}`,
		GITHUB_REPOSITORY: repository,
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_REF_PROTECTED: "true",
		GITHUB_WORKFLOW_REF: repoPath,
		GITHUB_SHA: "d".repeat(40),
		GITHUB_RUN_ID: "1234",
		GITHUB_RUN_ATTEMPT: "1",
		ACK_4405_COMMAND: "plan-core-drain",
		KUBERNETES_OIDC_AUDIENCE: "fixture",
		RUNNER_TEMP: h.dir,
	};
	const errors = [];
	const report = {
		stdout: (value) => h.report.push(JSON.parse(value)),
		stderr: (value) => errors.push(value),
	};
	for (const state of ["planned", "attempted"]) {
		setAdoption(state);
		assert.equal(
			await runMaintenance(
				{ ...env, ACK_4405_COMMAND: "codex-recovery-status" },
				report,
				{ caExists: () => true, run },
			),
			0,
			errors.join("\n"),
		);
		assert.equal(
			h.report.at(-1).status,
			state === "planned" ? "planned" : "helm-unconfirmed",
		);
		assert.equal(h.report.at(-1).businessVerified, false);
		assert.equal(h.report.at(-1).planExecutorSource, adoption.executorSource);
	}
	assert.equal(
		await runMaintenance(env, report, { caExists: () => true, run }),
		1,
	);
	assert.equal(errors.at(-1), "ACK_4405_DRAIN_CATALOG_READ_UNAVAILABLE");
	assert.equal(h.slot().data, undefined);
	permit = true;
	assert.equal(
		await runMaintenance(env, report, { caExists: () => true, run }),
		0,
		errors.join("\n"),
	);
	assert.deepEqual(attempts, [`pod/${podName}`, `pod/${podName}`]);
	assert.equal(h.report.at(-1).status, "planned");
	assert.equal(h.writes(), 0);
	h.approve();
	const approvedSlot = structuredClone(h.slot());
	const approvedReceipt = structuredClone(candidate);
	const plan = JSON.parse(
		Buffer.from(approvedSlot.data["operation.json"], "base64"),
	).plan;
	assert.deepEqual(plan.adoptionReceipt, {
		uid: approvedReceipt.metadata.uid,
		resourceVersion: approvedReceipt.metadata.resourceVersion,
		sha256:
			"sha256:" +
			digest(JSON.stringify(Object.entries(approvedReceipt.data).sort())),
	});
	candidate.metadata.resourceVersion = "2";
	const apply = (id) =>
		runMaintenance(
			{ ...env, ACK_4405_COMMAND: "drain-core", GITHUB_RUN_ID: String(id) },
			report,
			{ caExists: () => true, run },
		);
	assert.equal(await apply(1235), 1);
	assert.equal(errors.at(-1), "ACK_4405_DRAIN_ADOPTION_RECEIPT_DRIFT");
	assert.equal(h.writes(), 0);
	assert.deepEqual(h.slot(), approvedSlot);
	for (const [index, drift] of ["change", "remove"].entries()) {
		Object.assign(h.slot(), structuredClone(approvedSlot));
		h.live.set(
			managedName(candidate.metadata.name),
			structuredClone(approvedReceipt),
		);
		h.options.adoptionDriftAfterClaim = drift;
		assert.equal(await apply(1236 + index), 1, drift);
		assert.equal(h.writes(), 0);
		assert.equal(errors.at(-1), "ACK_4405_DRAIN_ADOPTION_RECEIPT_DRIFT");
		assert.equal(
			JSON.parse(Buffer.from(h.slot().data["operation.json"], "base64")).state,
			"attempted",
		);
	}
});
