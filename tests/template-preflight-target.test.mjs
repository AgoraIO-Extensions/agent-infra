import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	codexAcsPlacementV1,
	eciPlacementFieldsV1,
} from "../deploy/ack/networkpolicy-enforcement.mjs";
import * as app from "../deploy/ack/template-model-preflight.mjs";
import { verifyTemplatePreflightLive } from "../deploy/ack/template-preflight-live.ts";
import { prepareProductionMeasurement } from "../deploy/ack/template-preflight-measurement.ts";
import {
	checkTemplatePreflightTarget,
	prepareTemplatePreflightTarget,
} from "../deploy/ack/template-preflight-target.ts";
import { workloadResourceConfigurationHashV1 } from "../packages/platform-core/src/workload-resource-configuration.ts";

const sourceCommit = "6".repeat(40);
const bootstrapLabel = "agent-infra.agora.io/bootstrap-id";
const policy = {
	resourceProfileRef: "small",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "2Gi" },
	},
	storageSize: "20Gi",
	storageClassName: "fixture-essd",
};
const networkPolicy = {
	modelEgress: [{ destination: { ip: "192.0.2.1" }, port: 443 }],
	dnsEgress: [
		{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
	],
	allowedPodTopologyLabelValues: {
		"topology.kubernetes.io/zone": ["fixture-zone"],
	},
};
const settings = {
	schemaVersion: 1,
	approvedRelayOrigin: "https://relay.example.test",
	placement: eciPlacementFieldsV1("amd64"),
	templates: {
		codex: {
			modelId: "fixture",
			modelOptionId: "fixture:model",
			reasoningLevel: "high",
			configurationRevision: "rev",
			runtimeConfigVersion: "v1",
		},
	},
};

function fixture(t, env, mode, reason) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "preflight-target-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const save = (name, permissions = 0o600) => {
		const path = join(root, name);
		writeFileSync(path, "SYNTHETIC_CONTENT_NOT_FOR_OUTPUT", {
			mode: permissions,
		});
		return path;
	};
	const config = save("config");
	const relay = save("relay", 0o400);
	const wide = save("wide", 0o644);
	const linked = join(root, "link");
	symlinkSync(config, linked);
	const trace = [];
	const namespace = `fixture-${env}`;
	const context = {
		namespace,
		sourceCommit,
		namespaceUid: reason === "installation" ? "" : `uid-${env}`,
		clusterUid: `cluster-${env}`,
		installationId: `id-${env}`,
	};
	const options = {
		context,
		kubeconfig: { wide, linked, abs: "config" }[reason] ?? config,
		capacity: {
			schemaVersion: reason === "schema" ? 2 : 1,
			...policy,
			...structuredClone(networkPolicy),
			...(reason === "unknown" && { stray: {} }),
		},
		templatesManifest: {
			commitSha: reason === "release" ? "0".repeat(40) : sourceCommit,
		},
		readNamespace: (name) => {
			assert.ok(name === namespace || name === "kube-system");
			trace.push(name);
			if (reason === "transport")
				throw new Error("SYNTHETIC_CONTENT_NOT_FOR_OUTPUT");
			return {
				kind: "Namespace",
				metadata:
					name === "kube-system"
						? { name, uid: reason === "cluster" ? "other" : context.clusterUid }
						: {
								name,
								uid: reason === "namespace" ? "other" : context.namespaceUid,
								labels: {
									[bootstrapLabel]:
										reason === "label" ? "another" : context.installationId,
								},
							},
			};
		},
		verifySource: (sha) => {
			assert.equal(sha, context.sourceCommit);
			trace.push("tree");
			if (reason === "tree")
				throw new Error("SYNTHETIC_CONTENT_NOT_FOR_OUTPUT");
		},
		readCheckedSettings: () => {
			trace.push("settings");
			return settings;
		},
		relayKeyFile: reason === "relay" ? linked : relay,
		policy,
		sdkCapacity: mode === "retained",
		app: {
			projectTemplatePreflightWorkerPolicy: (input) => {
				trace.push("project");
				return app.projectTemplatePreflightWorkerPolicy(input);
			},
		},
	};
	return { options, root, trace, save, relay, namespace };
}

const failures = {
	wide: "PREFLIGHT_KUBECONFIG_INVALID",
	linked: "PREFLIGHT_KUBECONFIG_INVALID",
	abs: "PREFLIGHT_KUBECONFIG_INVALID",
	unknown: "PREFLIGHT_CAPACITY_DECLARATION_INVALID",
	schema: "PREFLIGHT_CAPACITY_DECLARATION_INVALID",
	release: "PREFLIGHT_RELEASE_SOURCE_MISMATCH",
	installation: "PREFLIGHT_INSTALLATION_INVALID",
	cluster: "PREFLIGHT_CLUSTER_MISMATCH",
	namespace: "PREFLIGHT_NAMESPACE_MISMATCH",
	label: "PREFLIGHT_NAMESPACE_MISMATCH",
	transport: "PREFLIGHT_NAMESPACE_READ_FAILED",
	tree: "PREFLIGHT_SOURCE_INVALID",
	relay: "PREFLIGHT_RELAY_FILE_INVALID",
};

for (const env of ["prod", "p1", "p2", "p3", "p4", "p5"]) {
	for (const mode of ["current", "retained", "live"]) {
		for (const reason of ["valid", ...Object.keys(failures)]) {
			test(`${env} ${mode} ${reason}`, async (t) => {
				const { options, trace, relay, namespace } = fixture(
					t,
					env,
					mode,
					reason,
				);
				const live = mode === "live";
				const valid = reason === "valid" || (live && reason === "relay");
				const run = () =>
					live
						? checkTemplatePreflightTarget(options)
						: prepareTemplatePreflightTarget(options);
				if (valid) {
					const result = await run();
					assert.deepEqual(live ? result : result.context, options.context);
					if (!live) {
						assert.equal(result.relayKeyFile, relay);
						assert.deepEqual(result.networkPolicy, networkPolicy);
						for (const [key, value] of Object.entries({
							...policy,
							...networkPolicy,
						}))
							assert.deepEqual(result.trustedPolicy[key], value);
					}
				} else {
					await assert.rejects(run(), { message: failures[reason] });
				}
				const expected = live ? [] : ["settings"];
				if (
					valid ||
					["cluster", "namespace", "label", "transport", "tree"].includes(
						reason,
					)
				)
					expected.push("kube-system");
				if (valid || ["namespace", "label", "tree"].includes(reason))
					expected.push(namespace);
				if (valid || reason === "tree") expected.push("tree");
				if (valid && !live) expected.push("project");
				assert.deepEqual(trace, expected);
			});
		}
	}
}

for (const mode of ["current", "retained"]) {
	test(`${mode} passes declaration-owned network policy into the actual selected App candidate`, async (t) => {
		const { options, root, relay, save } = fixture(t, "prod", mode, "valid");
		options.context.namespace = "agent-infra";
		options.readNamespace = (name) => ({
			metadata:
				name === "kube-system"
					? { uid: options.context.clusterUid }
					: {
							uid: options.context.namespaceUid,
							labels: { [bootstrapLabel]: options.context.installationId },
						},
		});
		const compute = { agent: "eci", session: "acs" };
		const sessionRuntimePlacement = { architecture: "amd64", compute: "acs" };
		options.compute = compute;
		options.policy = { ...policy, sessionRuntimePlacement };
		const checked = await prepareTemplatePreflightTarget(options);
		assert.deepEqual(checked.networkPolicy, networkPolicy);
		assert.equal(checked.relayKeyFile, relay);
		const image = {
			repository: "fixture.invalid/release-codex",
			digest: `sha256:${"a".repeat(64)}`,
		};
		const binding = {
			templateId: "codex",
			imageDigest: image.digest,
			driver: "codex",
			protocol: "openai-responses-v1",
			transport: "paseo-sdk-pod",
		};
		const target = {
			binding,
			releaseBinding: binding,
			compute,
			sessionCompute: "acs",
			policy: options.policy,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(
				options.policy,
			),
		};
		const ready = prepareProductionMeasurement(
			{
				mode,
				context: checked.context,
				settings: checked.settings,
				policy: checked.trustedPolicy,
				target,
				outputDirectory: join(root, "unstarted"),
				lane: {},
				publishedImages: { codex: image },
				workerBindings: [binding],
				material: {
					stamp: "fixture",
					worktree: root,
					kubeconfig: options.kubeconfig,
					relayKeyFile: checked.relayKeyFile,
					grantPrivateKeyFile: save("grant"),
					runtimeServiceTokenFile: save("token"),
				},
			},
			{ ...app, workloadResourceConfigurationHashV1 },
			(_lane, _id, selected) => ({ image: selected }),
		);
		assert.equal(ready.mode, mode);
		assert.deepEqual(ready.job.validationContext, checked.context);
		for (const [key, value] of Object.entries(networkPolicy)) {
			assert.deepEqual(ready.job[key], value);
			assert.deepEqual(ready.candidate.trustedPolicy[key], value);
			assert.equal(Object.hasOwn(ready.target.policy, key), false);
		}
	});
}

test("settings failure stops before checking a missing relay, without exposing the settings error", async (t) => {
	const { options, trace, root } = fixture(t, "prod", "current", "valid");
	options.relayKeyFile = join(root, "missing");
	options.readCheckedSettings = () => {
		trace.push("settings");
		throw new Error("SYNTHETIC_CONTENT_NOT_FOR_OUTPUT");
	};
	await assert.rejects(prepareTemplatePreflightTarget(options), {
		message: "PREFLIGHT_TEMPLATE_SETTINGS_INVALID",
	});
	assert.deepEqual(trace, ["settings"]);
});

test("a non-regular kubeconfig, linked ancestor and permissions changed by the reader stop without another read", async (t) => {
	const { options, trace, root } = fixture(t, "prod", "live", "valid");
	const dir = join(root, "materials");
	const link = join(root, "linked-directory");
	mkdirSync(dir, { mode: 0o700 });
	symlinkSync(dir, link);
	renameSync(options.kubeconfig, join(dir, "file"));
	for (const kubeconfig of [dir, join(link, "file")]) {
		await assert.rejects(
			checkTemplatePreflightTarget({ ...options, kubeconfig }),
			{ message: "PREFLIGHT_KUBECONFIG_INVALID" },
		);
		assert.deepEqual(trace, []);
	}
	const kubeconfig = join(dir, "file");
	const realRead = options.readNamespace;
	await assert.rejects(
		checkTemplatePreflightTarget({
			...options,
			kubeconfig,
			readNamespace: (name) => {
				chmodSync(kubeconfig, 0o644);
				return realRead(name);
			},
		}),
		{ message: "PREFLIGHT_KUBECONFIG_INVALID" },
	);
	assert.deepEqual(trace, ["kube-system"]);
});

test("only the ordinary legacy path may lack a selected App projection", async (t) => {
	const { options, trace, namespace } = fixture(t, "prod", "current", "valid");
	const legacy = await prepareTemplatePreflightTarget({
		...options,
		app: undefined,
	});
	assert.equal(legacy.trustedPolicy, undefined);
	assert.deepEqual(legacy.networkPolicy, networkPolicy);
	assert.deepEqual(trace, ["settings", "kube-system", namespace, "tree"]);
	trace.length = 0;
	await assert.rejects(
		prepareTemplatePreflightTarget({
			...options,
			app: undefined,
			sdkCapacity: true,
		}),
		{
			message: "ACS_PREFLIGHT_UNSUPPORTED",
		},
	);
	assert.deepEqual(trace, ["settings", "kube-system", namespace, "tree"]);
});

test("a mismatched response name stops before reading the installation namespace", async (t) => {
	const { options, trace } = fixture(t, "prod", "live", "valid");
	const read = options.readNamespace;
	options.readNamespace = (name) => {
		const result = read(name);
		result.metadata.name = "foreign-name";
		return result;
	};
	await assert.rejects(checkTemplatePreflightTarget(options), {
		message: "PREFLIGHT_NAMESPACE_READ_FAILED",
	});
	assert.deepEqual(trace, ["kube-system"]);
});

test("the declaration overrides stale job policy, and the projection cannot replace it", async (t) => {
	const { options } = fixture(t, "prod", "retained", "valid");
	options.policy = {
		...options.policy,
		modelEgress: [],
		dnsEgress: [],
		allowedPodTopologyLabelValues: {},
	};
	options.readCheckedSettings = () => ({ ...settings, ...options.policy });
	const checked = await prepareTemplatePreflightTarget(options);
	assert.deepEqual(checked.networkPolicy, networkPolicy);
	assert.deepEqual(
		checked.trustedPolicy.modelEgress,
		networkPolicy.modelEgress,
	);
	options.app.projectTemplatePreflightWorkerPolicy = (input) => ({
		...input,
		allowedPodTopologyLabelValues: {},
	});
	await assert.rejects(prepareTemplatePreflightTarget(options), {
		message: "PREFLIGHT_WORKER_POLICY_INVALID",
	});
});

test("live capacity verification consumes the checked namespace without settings, relay or an unverified target", async (t) => {
	const { options, trace, namespace } = fixture(t, "p2", "live", "valid");
	options.readCheckedSettings = () =>
		assert.fail("live cannot use template settings");
	options.relayKeyFile = "invalid";
	const imageDigest = `sha256:${"a".repeat(64)}`;
	const resourceConfigurationHash = workloadResourceConfigurationHashV1(policy);
	const prof = {
		schemaVersion: 1,
		imageDigest,
		resourceProfileRef: policy.resourceProfileRef,
		resourceConfigurationHash,
		maximumConcurrentExecutions: 1,
		conformanceEvidenceHash: "a".repeat(64),
	};
	const run = async (input) => {
		const context = await checkTemplatePreflightTarget(input);
		const { schemaVersion, ...declaration } = input.capacity;
		return verifyTemplatePreflightLive({
			namespace: context.namespace,
			capacity: input.capacity,
			plan: {
				current: [
					{
						binding: { templateId: "pi", imageDigest },
						policy,
						resourceConfigurationHash,
					},
				],
				retained: [],
				resourceConfigurationHash,
			},
			verifyMount: () => {
				trace.push("mount");
			},
			readProfiles: () => [prof],
			ordinaryReadback: { required: false },
			workerReadback: {
				codexAcsPlacementV1,
				workloadResourceConfigurationHashV1,
				kubectl: (...args) => {
					assert.deepEqual(args.slice(0, 2), ["-n", namespace]);
					trace.push(args[2]);
					return JSON.stringify(
						args[2] === "get"
							? {
									items: [
										{
											metadata: { name: "fixture-worker", namespace },
											spec: {
												containers: [{ name: "platform-worker", env: [] }],
											},
											status: {
												conditions: [{ type: "Ready", status: "True" }],
											},
										},
									],
								}
							: { namespace, ...declaration, profiles: [prof] },
					);
				},
			},
		});
	};
	assert.deepEqual(await run(options), {
		verifiedWorkers: ["fixture-worker"],
		missingRetained: [],
	});
	assert.deepEqual(trace, [
		"kube-system",
		namespace,
		"tree",
		"mount",
		"get",
		"exec",
	]);
	trace.length = 0;
	await assert.rejects(
		run({
			...options,
			context: { ...options.context, clusterUid: "foreign-cluster" },
		}),
		{
			message: "PREFLIGHT_CLUSTER_MISMATCH",
		},
	);
	assert.deepEqual(trace, ["kube-system"]);
});
