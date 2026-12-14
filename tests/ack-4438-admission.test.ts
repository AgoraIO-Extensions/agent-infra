import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
	admissionObjects,
	bootstrapObjects,
	namespaceBindingLabel,
	policyName,
	writerIdentity,
} from "../deploy/ack/external-service-acceptance/bootstrap.ts";
import {
	deploymentPolicyPatch,
	encodePolicyPatch,
	type ProbeJournal,
	probeJournalSource,
	readRuntimeInstallationObject,
	verifyReceiverDenials,
} from "../deploy/ack/external-service-acceptance/bootstrap-resume.ts";
import { receiverPullIsolation } from "../deploy/ack/external-service-acceptance/executor.ts";
import {
	type Declaration,
	declaredObjects,
	managedKey,
	namespace,
	receiverName,
	resourceTypes,
	runtimePullSecret,
} from "../deploy/ack/external-service-acceptance/objects.ts";
// The isolated API Server fixture installs generated admission and RBAC
// under this synthetic identity. All requests against it are server dry-runs.
import {
	pullAdmissionObjects,
	pullGuardName,
	pullOwnerLabel,
	runtimeColdStartPods,
} from "../deploy/ack/external-service-acceptance/pull-admission.ts";

// biome-ignore lint/suspicious/noUndeclaredEnvVars: Standalone Node test, outside Turborepo tasks.
const apiServer = process.env.ACK_4438_TEST_APISERVER;
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Standalone Node test, outside Turborepo tasks.
const kubeconfig = process.env.ACK_4438_TEST_KUBECONFIG;
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Standalone Node test, outside Turborepo tasks.
const originalBootstrap = process.env.ACK_4438_TEST_ORIGINAL_BOOTSTRAP;
const writer = writerIdentity("10", "20");

type PodSpec = {
	readinessGates?: { conditionType: string }[];
	containers: [
		{
			resources?: {
				limits?: Record<string, string>;
				requests?: Record<string, string>;
			};
			securityContext: { appArmorProfile?: { type: string } };
		},
	];
	volumes: [{ configMap: { items: [{ mode?: number }] } }];
};

function kubectl(connection: string[], args: string[], input?: unknown) {
	const result = spawnSync(
		"kubectl",
		[...connection, "--request-timeout=10s", ...args],
		{
			encoding: "utf8",
			input: input === undefined ? undefined : JSON.stringify(input),
			timeout: 15_000,
		},
	);
	assert.ifError(result.error);
	return result;
}

function dryRun(connection: string[], manifest: Declaration) {
	return kubectl(
		connection,
		[`--as=${writer}`, "create", "--dry-run=server", "-f", "-", "-o", "json"],
		manifest,
	);
}

function resultJson<T>(result: ReturnType<typeof kubectl>): T {
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

test("the receiver API admits the reviewed declarations and rejects extra execution fields", {
	skip: apiServer
		? false
		: "requires the isolated Kubernetes API Server fixture",
}, async (t) => {
	assert.match(apiServer ?? "", /^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
	const connection = [
		"--kubeconfig=/dev/null",
		`--server=${apiServer}`,
		"--insecure-skip-tls-verify",
		"--token=offline-fixture-auth",
	];
	const { objects } = declaredObjects();
	assert.equal(objects.length, 9);
	for (const object of objects) {
		const reviewed = dryRun(connection, object);
		assert.equal(
			reviewed.status,
			0,
			`${object.kind}/${object.metadata.name}: ${reviewed.stderr}`,
		);
	}

	await checkDeploymentVariants(t, connection, false);
});

async function checkDeploymentVariants(
	t: TestContext,
	connection: string[],
	checkResources: boolean,
) {
	const deployments = declaredObjects().objects.filter(
		(object) => object.kind === "Deployment",
	);
	assert.equal(deployments.length, 2);
	const variants: Record<string, (pod: PodSpec) => void> = {
		"explicit default container AppArmor": (pod) => {
			pod.containers[0].securityContext.appArmorProfile = {
				type: "RuntimeDefault",
			};
		},
		"unreviewed Pod readiness gate": (pod) => {
			pod.readinessGates = [{ conditionType: "fixture.example.test/Ready" }];
		},
		"explicit default ConfigMap item mode": (pod) => {
			pod.volumes[0].configMap.items[0].mode = 0o644;
		},
	};
	if (checkResources) {
		Object.assign(variants, {
			"missing resources": (pod: PodSpec) => {
				delete pod.containers[0].resources;
			},
			"missing limits": (pod: PodSpec) => {
				delete pod.containers[0].resources?.limits;
			},
			"missing requests": (pod: PodSpec) => {
				delete pod.containers[0].resources?.requests;
			},
			"incorrect CPU limit": (pod: PodSpec) => {
				const values = pod.containers[0].resources?.limits;
				assert.ok(values);
				values.cpu = "300m";
			},
			"incorrect memory limit": (pod: PodSpec) => {
				const values = pod.containers[0].resources?.limits;
				assert.ok(values);
				values.memory = "256Mi";
			},
			"incorrect CPU request": (pod: PodSpec) => {
				const values = pod.containers[0].resources?.requests;
				assert.ok(values);
				values.cpu = "110m";
			},
			"incorrect memory request": (pod: PodSpec) => {
				const values = pod.containers[0].resources?.requests;
				assert.ok(values);
				values.memory = "65Mi";
			},
			"additional requested resource": (pod: PodSpec) => {
				const values = pod.containers[0].resources?.requests;
				assert.ok(values);
				values["ephemeral-storage"] = "10Mi";
			},
			"additional resource limit": (pod: PodSpec) => {
				const values = pod.containers[0].resources?.limits;
				assert.ok(values);
				values["ephemeral-storage"] = "10Mi";
			},
		});
	}
	for (const deployment of deployments) {
		for (const [name, mutate] of Object.entries(variants)) {
			await t.test(`${deployment.metadata.name} rejects ${name}`, () => {
				const variant = structuredClone(deployment);
				const { template } = variant.spec as { template: { spec: PodSpec } };
				mutate(template.spec);
				const refused = dryRun(connection, variant);
				assert.equal(refused.status, 1, refused.stderr);
				assert.match(
					refused.stderr,
					/Receiver object differs from the reviewed declaration/u,
				);
			});
		}
	}
}

type StoredPolicy = {
	apiVersion: string;
	kind: string;
	metadata: {
		name: string;
		uid: string;
		resourceVersion: string;
		generation: number;
	};
	spec: unknown;
	status?: {
		observedGeneration?: number;
		typeChecking?: {
			expressionWarnings?: { fieldRef: string; warning: string }[];
		};
	};
};

function policyPatchClient(connection: string[], server: string, name: string) {
	assert.match(server, /^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
	const config = resultJson<{
		clusters: {
			cluster: { server: string; "certificate-authority-data": string };
		}[];
		users: {
			user: { "client-certificate-data": string; "client-key-data": string };
		}[];
	}>(
		kubectl(connection, [
			"config",
			"view",
			"--minify",
			"--flatten",
			"--raw",
			"-o",
			"json",
		]),
	);
	const { cluster } = config.clusters[0];
	const { user } = config.users[0];
	assert.equal(cluster.server, server);
	assert.ok(
		cluster["certificate-authority-data"] &&
			user["client-certificate-data"] &&
			user["client-key-data"],
		"Isolated Kind fixture requires a CA and client certificate",
	);
	const url = new URL(
		`/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/${name}`,
		server,
	);
	const tls = {
		ca: Buffer.from(cluster["certificate-authority-data"], "base64"),
		cert: Buffer.from(user["client-certificate-data"], "base64"),
		key: Buffer.from(user["client-key-data"], "base64"),
	};
	return async (patch: ReturnType<typeof deploymentPolicyPatch>) => {
		const payload = encodePolicyPatch(patch);
		const response = await new Promise<IncomingMessage>((resolve, reject) => {
			const req = request(
				url,
				{
					...tls,
					method: "PATCH",
					signal: AbortSignal.timeout(10_000),
					headers: {
						"content-type": "application/json-patch+json",
						"content-length": Buffer.byteLength(payload),
						accept: "application/json",
					},
				},
				resolve,
			);
			req.on("error", reject);
			req.end(payload);
		});
		response.setEncoding("utf8");
		let body = "";
		for await (const chunk of response) body += chunk;
		return { code: response.statusCode, body: JSON.parse(body) };
	};
}

async function observedPolicy(connection: string[], written: StoredPolicy) {
	const end = Date.now() + 60_000;
	do {
		const live = resultJson<StoredPolicy>(
			kubectl(connection, [
				"get",
				"validatingadmissionpolicy",
				written.metadata.name,
				"-o",
				"json",
			]),
		);
		assert.equal(live.metadata.uid, written.metadata.uid);
		assert.equal(live.metadata.generation, written.metadata.generation);
		if (
			live.status?.observedGeneration === written.metadata.generation &&
			live.status.typeChecking
		) {
			return live;
		}
		await setTimeout(250);
	} while (Date.now() < end);
	assert.fail(
		`Policy generation ${written.metadata.generation} was not type-checked`,
	);
}

async function awaitProbe<T>(read: () => T): Promise<T> {
	const deadline = Date.now() + 30_000;
	while (true) {
		try {
			return read();
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await setTimeout(250);
		}
	}
}

test("the observed Deployment Policy fixes both Kubernetes CEL warnings and enforces the fixed A/B declarations", {
	skip: kubeconfig ? false : "requires the hosted isolated Kubernetes fixture",
}, async (t) => {
	assert.ok(kubeconfig && originalBootstrap);
	const connection = [
		`--kubeconfig=${kubeconfig}`,
		"--context=kind-ack-4438-admission",
	];
	const server = kubectl(connection, [
		"config",
		"view",
		"--minify",
		"-o",
		"jsonpath={.clusters[0].cluster.server}",
	]);
	assert.equal(server.status, 0, server.stderr);
	assert.match(server.stdout, /^https:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u);
	const version = resultJson<{ serverVersion: { gitVersion: string } }>(
		kubectl(connection, ["version", "-o", "json"]),
	);
	assert.equal(version.serverVersion.gitVersion, "v1.36.1");

	const createdNamespace = resultJson<{
		metadata: { uid: string; resourceVersion: string };
	}>(kubectl(connection, ["create", "namespace", namespace, "-o", "json"]));
	const namespaceUid = createdNamespace.metadata.uid;
	assert.equal(
		kubectl(connection, [
			"label",
			"namespace",
			namespace,
			`${namespaceBindingLabel}=${namespaceUid}`,
			`--resource-version=${createdNamespace.metadata.resourceVersion}`,
		]).status,
		0,
	);

	const legacy = spawnSync(
		process.execPath,
		[originalBootstrap, namespaceUid, "10", "20"],
		{ encoding: "utf8" },
	);
	assert.ifError(legacy.error);
	const original = resultJson<{ items: ReturnType<typeof bootstrapObjects> }>(
		legacy,
	);
	const name = policyName("Deployment");
	const create = (manifest: object) =>
		resultJson<StoredPolicy>(
			kubectl(connection, ["create", "-f", "-", "-o", "json"], manifest),
		);
	const originalPolicy = original.items.find(
		(object) =>
			object.kind === "ValidatingAdmissionPolicy" &&
			object.metadata.name === name,
	);
	assert.ok(originalPolicy);
	const legacyWrite = create(originalPolicy);
	assert.equal(legacyWrite.metadata.generation, 1);
	assert.notEqual(
		legacyWrite.status?.observedGeneration,
		legacyWrite.metadata.generation,
	);
	const old = await observedPolicy(connection, legacyWrite);
	const warnings = old.status?.typeChecking?.expressionWarnings ?? [];
	assert.deepEqual(
		warnings.map(({ fieldRef }) => fieldRef),
		["spec.validations[3].expression", "spec.validations[4].expression"],
	);
	for (const { warning } of warnings) {
		assert.match(warning, /apps\/v1, Kind=Deployment/u);
		assert.match(warning, /undefined field 'requests'/u);
		assert.match(warning, /undefined field 'limits'/u);
	}
	console.log(
		"Original observed generation 1 reproduced the two Deployment CEL warnings",
	);

	const items = bootstrapObjects(namespaceUid, writer);
	const desired = items.find(
		(object) =>
			object.kind === "ValidatingAdmissionPolicy" &&
			object.metadata.name === name,
	);
	assert.ok(desired && "spec" in desired);
	assert.equal(desired.spec.failurePolicy, "Fail");
	const patch = policyPatchClient(connection, server.stdout, name);
	const staleRv = legacyWrite.metadata.resourceVersion;
	const wrongUid = "00000000-0000-0000-0000-000000000001";
	assert.notEqual(staleRv, old.metadata.resourceVersion);
	assert.notEqual(wrongUid, old.metadata.uid);
	assert.notDeepEqual(old.spec, desired.spec);
	for (const [precondition, uid, rv] of [
		["stale resourceVersion", old.metadata.uid, staleRv],
		["wrong UID", wrongUid, old.metadata.resourceVersion],
	]) {
		const rejected = await patch(deploymentPolicyPatch(uid, rv, desired.spec));
		assert.equal(rejected.code, 422, precondition);
		const { apiVersion, kind, status, reason, code } = rejected.body;
		assert.deepEqual(
			{ apiVersion, kind, status, reason, code },
			{
				apiVersion: "v1",
				kind: "Status",
				status: "Failure",
				reason: "Invalid",
				code: 422,
			},
			precondition,
		);
		const unchanged = resultJson<StoredPolicy>(
			kubectl(connection, [
				"get",
				"validatingadmissionpolicy",
				name,
				"-o",
				"json",
			]),
		);
		assert.equal(unchanged.metadata.uid, old.metadata.uid, precondition);
		assert.equal(
			unchanged.metadata.resourceVersion,
			old.metadata.resourceVersion,
			precondition,
		);
		assert.equal(
			unchanged.metadata.generation,
			old.metadata.generation,
			precondition,
		);
		assert.deepEqual(unchanged.spec, old.spec, precondition);
	}
	console.log(
		"Stale resourceVersion and wrong UID each returned HTTP 422 Invalid; the stored Policy was unchanged",
	);

	const accepted = await patch(
		deploymentPolicyPatch(
			old.metadata.uid,
			old.metadata.resourceVersion,
			desired.spec,
		),
	);
	assert.equal(accepted.code, 200);
	const replaced: StoredPolicy = accepted.body;
	assert.equal(replaced.metadata.uid, old.metadata.uid);
	assert.notEqual(
		replaced.metadata.resourceVersion,
		old.metadata.resourceVersion,
	);
	assert.equal(replaced.metadata.generation, old.metadata.generation + 1);
	assert.deepEqual(replaced.spec, desired.spec);
	const checked = await observedPolicy(connection, replaced);
	assert.deepEqual(checked.status?.typeChecking?.expressionWarnings ?? [], []);
	console.log(
		"Repaired observed generation 2 has zero Deployment CEL warnings",
	);

	// Register Certificate in the isolated cluster for the real admission path.
	// The fixture needs discovery and structural storage, not a cert-manager controller.
	create({
		apiVersion: "apiextensions.k8s.io/v1",
		kind: "CustomResourceDefinition",
		metadata: { name: "certificates.cert-manager.io" },
		spec: {
			group: "cert-manager.io",
			scope: "Namespaced",
			names: {
				plural: "certificates",
				singular: "certificate",
				kind: "Certificate",
			},
			versions: [
				{
					name: "v1",
					served: true,
					storage: true,
					schema: {
						openAPIV3Schema: {
							type: "object",
							properties: {
								spec: {
									type: "object",
									properties: {
										secretName: { type: "string" },
										dnsNames: { type: "array", items: { type: "string" } },
										issuerRef: {
											type: "object",
											properties: {
												name: { type: "string" },
												kind: { type: "string" },
												group: { type: "string" },
											},
										},
										privateKey: {
											type: "object",
											properties: { rotationPolicy: { type: "string" } },
										},
										isCA: { type: "boolean" },
										commonName: { type: "string" },
										literalSubject: { type: "string" },
										subject: {
											type: "object",
											"x-kubernetes-preserve-unknown-fields": true,
										},
										...Object.fromEntries(
											["uris", "ipAddresses", "emailAddresses"].map((key) => [
												key,
												{ type: "array", items: { type: "string" } },
											]),
										),
										otherNames: {
											type: "array",
											items: {
												type: "object",
												"x-kubernetes-preserve-unknown-fields": true,
											},
										},
										keystores: {
											type: "object",
											"x-kubernetes-preserve-unknown-fields": true,
										},
										secretTemplate: {
											type: "object",
											"x-kubernetes-preserve-unknown-fields": true,
										},
									},
								},
							},
						},
					},
				},
			],
		},
	});
	const crd = kubectl(connection, [
		"wait",
		"--for=condition=Established",
		"--timeout=15s",
		"crd/certificates.cert-manager.io",
	]);
	assert.equal(crd.status, 0, crd.stderr);
	for (const item of items) {
		if (
			item.kind === "ValidatingAdmissionPolicy" &&
			item.metadata.name !== name
		)
			create(item);
	}
	const bindings = items.filter(
		(item) => item.kind === "ValidatingAdmissionPolicyBinding",
	);
	assert.equal(bindings.length, 6);
	const bindingReceipts = new Map<string, StoredPolicy>();
	const lastBinding = bindings.at(-1);
	assert.ok(lastBinding);
	assert.equal(lastBinding.metadata.name, policyName("Ingress"));
	for (const binding of bindings.slice(0, -1)) {
		assert.ok("spec" in binding);
		assert.deepEqual(binding.spec.validationActions, ["Deny"]);
		const written = create(binding);
		bindingReceipts.set(binding.metadata.name, written);
	}
	const manifests = declaredObjects().objects;
	const runtimeProbes = Object.keys(resourceTypes).map((kind) => {
		const manifest = manifests.find((item) => item.kind === kind);
		assert.ok(manifest);
		return manifest;
	});
	const invalid = (manifest: Declaration) => ({
		...manifest,
		metadata: {
			...manifest.metadata,
			labels: {
				...manifest.metadata.labels,
				"agent-infra.agora.io/ack-4438-admission-probe": "true",
			},
		},
	});
	const probeArgs = ["create", "--dry-run=server", "-f", "-", "-o", "json"];
	const kindDenial = (
		result: ReturnType<typeof kubectl>,
		manifest: Declaration,
	) => {
		const policy = policyName(manifest.kind);
		assert.equal(result.status, 1, result.stderr);
		assert.ok(
			result.stderr.includes(
				`ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: Receiver object differs from the reviewed declaration`,
			),
			result.stderr,
		);
	};

	await t.test(
		"privileged fixture separates a missing binding from an active Deny",
		async () => {
			const probeGroup = "ack-4438-test-probe-admin";
			const probeRole = "ack-4438-test-probe-admin";
			create({
				apiVersion: "rbac.authorization.k8s.io/v1",
				kind: "Role",
				metadata: { name: probeRole, namespace },
				rules: Object.values(resourceTypes).map(({ group, plural }) => ({
					apiGroups: [group],
					resources: [plural],
					verbs: ["create"],
				})),
			});
			create({
				apiVersion: "rbac.authorization.k8s.io/v1",
				kind: "RoleBinding",
				metadata: { name: probeRole, namespace },
				roleRef: {
					apiGroup: "rbac.authorization.k8s.io",
					kind: "Role",
					name: probeRole,
				},
				subjects: [
					{
						apiGroup: "rbac.authorization.k8s.io",
						kind: "Group",
						name: probeGroup,
					},
				],
			});
			const privileged = [
				...connection,
				`--as=${writer}`,
				`--as-group=${probeGroup}`,
			];
			await awaitProbe(() => {
				for (const manifest of runtimeProbes.slice(0, -1)) {
					kindDenial(
						kubectl(privileged, probeArgs, invalid(manifest)),
						manifest,
					);
				}
			});
			const manifest = runtimeProbes.at(-1);
			assert.ok(manifest);
			assert.equal(kubectl(privileged, probeArgs, invalid(manifest)).status, 0);
			const writtenLastBinding = create(lastBinding);
			bindingReceipts.set(lastBinding.metadata.name, writtenLastBinding);
			await awaitProbe(() => {
				kindDenial(kubectl(privileged, probeArgs, invalid(manifest)), manifest);
			});
		},
	);

	await t.test(
		"installer authorized by User reaches all six policies without inheriting group permissions",
		async () => {
			for (const binding of bindings) {
				const bindingName = (binding as { metadata: { name: string } }).metadata
					.name;
				const bindingReceipt = bindingReceipts.get(bindingName);
				assert.ok(bindingReceipt, bindingName);
				const present = kubectl(connection, [
					"get",
					"validatingadmissionpolicybinding",
					bindingName,
					"-o",
					"json",
				]);
				assert.equal(present.status, 0, present.stderr);
				const stored = resultJson<{
					metadata: { uid: string };
					spec: { validationActions: string[] };
				}>(present);
				assert.equal(stored.metadata.uid, bindingReceipt.metadata.uid);
				assert.deepEqual(stored.spec.validationActions, ["Deny"]);
			}
			const fixtureInstaller = "ack-4438-test-original-installer";
			const identity = {
				apiGroup: "rbac.authorization.k8s.io",
				kind: "User",
				name: fixtureInstaller,
			};
			const rbac = "rbac.authorization.k8s.io/v1";
			const role = "ack-4438-test-probe-installer";
			const clusterRules = [
				{
					apiGroups: [""],
					resources: ["namespaces"],
					resourceNames: [namespace],
					verbs: ["get"],
				},
				{
					apiGroups: ["admissionregistration.k8s.io"],
					resources: ["validatingadmissionpolicies"],
					verbs: ["get", "list", "watch", "patch"],
				},
				{
					apiGroups: ["admissionregistration.k8s.io"],
					resources: ["validatingadmissionpolicybindings"],
					verbs: ["get"],
				},
			];
			create({
				apiVersion: rbac,
				kind: "ClusterRole",
				metadata: { name: role },
				rules: clusterRules,
			});
			create({
				apiVersion: rbac,
				kind: "ClusterRoleBinding",
				metadata: { name: role },
				roleRef: {
					apiGroup: "rbac.authorization.k8s.io",
					kind: "ClusterRole",
					name: role,
				},
				subjects: [identity],
			});
			create({
				apiVersion: rbac,
				kind: "Role",
				metadata: { name: role, namespace },
				rules: Object.values(resourceTypes).map(({ group, plural }) => ({
					apiGroups: [group],
					resources: [plural],
					verbs: ["create"],
				})),
			});
			create({
				apiVersion: rbac,
				kind: "RoleBinding",
				metadata: { name: role, namespace },
				roleRef: {
					apiGroup: "rbac.authorization.k8s.io",
					kind: "Role",
					name: role,
				},
				subjects: [identity],
			});

			const user = [
				...connection,
				`--as=${fixtureInstaller}`,
				"--as-group=system:authenticated",
			];
			const caller = resultJson<{
				status: { userInfo: { username: string; groups: string[] } };
			}>(kubectl(user, ["auth", "whoami", "-o", "json"])).status.userInfo;
			assert.equal(caller.username, fixtureInstaller);
			assert.deepEqual(caller.groups, ["system:authenticated"]);
			const legacyShape = [
				...connection,
				`--as=${writer}`,
				...caller.groups.map((group) => `--as-group=${group}`),
			];
			for (const manifest of runtimeProbes) {
				const { group, plural } = resourceTypes[manifest.kind];
				const allowed = kubectl(user, [
					"auth",
					"can-i",
					"create",
					group ? `${plural}.${group}` : plural,
					"-n",
					namespace,
				]);
				assert.equal(allowed.status, 0, allowed.stderr);
				assert.equal(allowed.stdout.trim(), "yes");
				const red = kubectl(legacyShape, probeArgs, invalid(manifest));
				assert.equal(red.status, 1, red.stderr);
				assert.match(red.stderr, /Forbidden.*cannot create resource/u);
				assert.doesNotMatch(red.stderr, /ValidatingAdmissionPolicy/u);
				console.log(
					`${manifest.kind}: original installer CREATE allowed; copied groups did not authorize the writer`,
				);
			}

			const pairs = await Promise.all(
				bindings.map(async (binding) => {
					const declaration = items.find(
						(item) =>
							item.kind === "ValidatingAdmissionPolicy" &&
							item.metadata.name === binding.metadata.name,
					);
					assert.ok(declaration);
					const read = (resource: string) =>
						resultJson<StoredPolicy>(
							kubectl(user, [
								"get",
								resource,
								binding.metadata.name,
								"-o",
								"json",
							]),
						);
					const liveBinding = read("validatingadmissionpolicybinding");
					const bindingReceipt = bindingReceipts.get(binding.metadata.name);
					assert.ok(bindingReceipt, binding.metadata.name);
					return {
						declaration,
						live: await observedPolicy(user, read("validatingadmissionpolicy")),
						binding: liveBinding,
						bindingReceipt,
					};
				}),
			);
			const callerSha256 = createHash("sha256")
				.update(caller.username)
				.digest("hex");
			const journal: ProbeJournal = {
				source: probeJournalSource(items, callerSha256),
				trials: [],
			};
			const denials = verifyReceiverDenials(
				{
					writer,
					namespaceUid,
					callerSha256,
					patchDirectory: "/tmp",
					journal,
					save() {},
					request: (args, input) => kubectl(user, args, input),
				},
				pairs,
			);
			assert.deepEqual(
				denials.map(({ kind, denied, allowed }) => [kind, denied, allowed]),
				runtimeProbes.map(({ kind }) => [kind, true, true]),
			);
			for (const [index, pair] of pairs.entries()) {
				const saved = journal.trials[index];
				assert.ok(saved.opened && saved.closed);
				assert.equal(saved.before.uid, pair.live.metadata.uid);
				assert.equal(saved.closed.uid, pair.live.metadata.uid);
				assert.equal(
					saved.closed.generation,
					pair.live.metadata.generation + 2,
				);
				console.log(
					`${denials[index].kind}: exact Policy/Binding denial, legal dry-run allowed, original Policy restored at observed generation ${saved.closed.generation}`,
				);
			}
		},
	);
	for (const manifest of declaredObjects().objects) {
		const live = kubectl(
			connection,
			["get", "--ignore-not-found", "-f", "-", "-o", "name"],
			manifest,
		);
		assert.equal(live.status, 0, live.stderr);
		assert.equal(live.stdout.trim(), "");
	}

	for (const object of items.filter(
		(object) => object.kind === "Role" || object.kind === "RoleBinding",
	)) {
		if (
			"namespace" in object.metadata &&
			object.metadata.namespace === namespace
		)
			create(object);
	}
	await t.test(
		"the installed writer reviews its own access without CRD list permission",
		async () => {
			const asReceiver = [
				...connection,
				`--as=${writer}`,
				"--as-group=system:authenticated",
			];
			const denied = kubectl(asReceiver, [
				"get",
				"--raw",
				"/apis/apiextensions.k8s.io/v1/customresourcedefinitions",
			]);
			assert.equal(denied.status, 1, denied.stdout);
			assert.match(
				denied.stderr,
				/cannot list resource "customresourcedefinitions"/u,
			);
			const receipt = await receiverPullIsolation(writer, (args, body) =>
				kubectl(asReceiver, args, body),
			);
			assert.equal(receipt?.identity?.status?.userInfo?.username, writer);
			assert.equal(receipt?.reviews?.length, 10);
			assert.ok(
				receipt?.reviews?.every(({ status }) => status?.allowed === false),
			);
		},
	);

	const deployments = declaredObjects().objects.filter(
		(object) => object.kind === "Deployment",
	);
	// The binding informer is asynchronous. Observe its exact denial before the A/B probes.
	const wrongName = structuredClone(deployments[0]);
	wrongName.metadata.name = "unknown-receiver";
	const end = Date.now() + 30_000;
	while (true) {
		const refused = dryRun(connection, wrongName);
		if (
			refused.status === 1 &&
			/Receiver name is outside the fixed installation/u.test(refused.stderr)
		)
			break;
		assert.ok(Date.now() < end, refused.stderr);
		await setTimeout(250);
	}
	for (const manifest of deployments) {
		const reviewed = dryRun(connection, manifest);
		assert.equal(
			reviewed.status,
			0,
			`${manifest.metadata.name}: ${reviewed.stderr}`,
		);
	}
	await checkDeploymentVariants(t, connection, true);

	await t.test(
		"the same Policy UID admits only the synchronized receiver image",
		async () => {
			const mirrored = `registry.example.invalid/agent-infra/ack-4438-receiver@sha256:${"a".repeat(64)}`;
			const candidate = declaredObjects(undefined, mirrored);
			const newPolicy = admissionObjects(
				namespaceUid,
				writer,
				candidate.objects,
			).find(
				(object) =>
					object.kind === "ValidatingAdmissionPolicy" &&
					object.metadata.name === name,
			);
			assert.ok(newPolicy);
			const clientVersion = resultJson<{
				clientVersion: { gitVersion: string };
			}>(kubectl(connection, ["version", "--client", "-o", "json"]))
				.clientVersion.gitVersion;
			const readback = {
				request(args: string[], input?: unknown) {
					return kubectl(connection, args, input);
				},
			};
			const current = readRuntimeInstallationObject(readback, newPolicy);
			assert.ok(
				current.metadata.uid &&
					current.metadata.resourceVersion &&
					current.metadata.generation,
			);
			console.log(
				`Receiver Policy readback: kubectl ${clientVersion} get -f - -o json`,
			);
			const write = await patch([
				{
					op: "test",
					path: "/metadata/generation",
					value: current.metadata.generation,
				},
				{ op: "test", path: "/spec", value: current.spec },
				...deploymentPolicyPatch(
					current.metadata.uid,
					current.metadata.resourceVersion,
					newPolicy.spec,
				),
			]);
			assert.equal(write.code, 200, JSON.stringify(write.body));
			const written = write.body as StoredPolicy;
			assert.equal(written.metadata.uid, current.metadata.uid);
			assert.equal(
				written.metadata.generation,
				current.metadata.generation + 1,
			);
			assert.deepEqual(
				(await observedPolicy(connection, written)).status?.typeChecking
					?.expressionWarnings ?? [],
				[],
			);
			const verified = readRuntimeInstallationObject(readback, newPolicy);
			assert.equal(verified.metadata.uid, written.metadata.uid);
			assert.equal(verified.metadata.generation, written.metadata.generation);
			assert.ok(verified.metadata.resourceVersion);
			assert.ok(
				BigInt(verified.metadata.resourceVersion) >=
					BigInt(written.metadata.resourceVersion),
			);
			assert.deepEqual(verified.spec, newPolicy.spec);

			await awaitProbe(() => {
				for (const manifest of deployments)
					kindDenial(dryRun(connection, manifest), manifest);
				for (const manifest of candidate.objects.filter(
					(object) => object.kind === "Deployment",
				)) {
					const allowed = dryRun(connection, manifest);
					assert.equal(allowed.status, 0, allowed.stderr);
				}
			});
			console.log(
				"Policy kept its UID. Both old images were denied and both synchronized manifests were admitted.",
			);
		},
	);

	await t.test(
		"the pull guard admits the fixed probe and denies foreign material uses",
		async () => {
			const installer = resultJson<{
				status: { userInfo: { username: string } };
			}>(kubectl(connection, ["auth", "whoami", "-o", "json"])).status.userInfo
				.username;
			const mirrored = `registry.example.invalid/agent-infra/ack-4438-receiver@sha256:${"a".repeat(64)}`;
			const nodes = ["eci-one", "eci-two", "eci-three", "eci-four"];
			const egress = { ip: "10.96.0.1", port: 443 };
			const material = pullAdmissionObjects(
				mirrored,
				installer,
				writer,
				nodes,
				egress,
				namespaceUid,
			);
			for (const object of material) {
				const native = resultJson<StoredPolicy>(
					kubectl(connection, ["create", "-f", "-", "-o", "json"], object),
				);
				if (object.kind === "ValidatingAdmissionPolicy") {
					const observed = await observedPolicy(connection, native);
					assert.deepEqual(
						observed.status?.typeChecking?.expressionWarnings ?? [],
						[],
					);
				}
			}
			const guarded = declaredObjects(undefined, mirrored, true).objects.filter(
				({ kind }) => kind === "Deployment",
			);
			const probe = runtimeColdStartPods(guarded, nodes, egress)[0];
			const dryCreate = (received: object) =>
				kubectl(
					connection,
					["create", "--dry-run=server", "-f", "-", "-o", "json"],
					received,
				);
			const rejected = (object: object, policy = pullGuardName) => {
				const result = dryCreate(object);
				assert.equal(result.status, 1, result.stderr || result.stdout);
				assert.ok(
					result.stderr.includes(
						`ValidatingAdmissionPolicy '${policy}' with binding '${policy}'`,
					),
					result.stderr,
				);
				assert.match(result.stderr, /Receiver pull material is restricted/u);
			};
			const wrongName = structuredClone(probe);
			wrongName.metadata.name = "unreviewed-pull-consumer";
			await awaitProbe(() => rejected(wrongName));
			const legalProbe = dryCreate(probe);
			assert.equal(legalProbe.status, 0, legalProbe.stderr);

			const wrongCommand = structuredClone(probe);
			wrongCommand.spec.containers[0].command = ["node"];
			rejected(wrongCommand);
			const wrongPlacement = structuredClone(probe);
			wrongPlacement.spec.nodeSelector["kubernetes.io/hostname"] = "elsewhere";
			rejected(wrongPlacement);
			const wrongMaterial = structuredClone(probe);
			Object.assign(wrongMaterial.spec, {
				imagePullSecrets: [{ name: "unexpected" }],
			});
			rejected(wrongMaterial);
			const foreignDeployment = structuredClone(guarded[0]);
			foreignDeployment.metadata.name = "unreviewed-receiver-deployment";
			await awaitProbe(() =>
				rejected(foreignDeployment, pullGuardName + "-controllers"),
			);
			const account = {
				apiVersion: "v1",
				kind: "ServiceAccount",
				metadata: { name: "unreviewed", namespace },
			};
			// The Policy status observes its spec and does not attest that the
			// independent Binding informer has started enforcing it.
			await awaitProbe(() =>
				rejected(
					{ ...account, imagePullSecrets: [{ name: runtimePullSecret }] },
					pullGuardName + "-accounts",
				),
			);
			rejected(
				{ ...account, secrets: [{ name: runtimePullSecret }] },
				pullGuardName + "-accounts",
			);
			const allowedAccount = dryCreate(account);
			assert.equal(allowedAccount.status, 0, allowedAccount.stderr);

			const secret = {
				apiVersion: "v1",
				kind: "Secret",
				type: "kubernetes.io/dockerconfigjson",
				immutable: true,
				metadata: {
					name: runtimePullSecret,
					namespace,
					labels: {
						[managedKey]: receiverName,
						[pullOwnerLabel]: namespaceUid,
					},
				},
				stringData: { ".dockerconfigjson": JSON.stringify({ auths: {} }) },
			};
			await awaitProbe(() =>
				rejected({ ...secret, immutable: false }, pullGuardName + "-secret"),
			);
			const allowed = dryCreate(secret);
			assert.equal(allowed.status, 0, allowed.stderr);
			const native = resultJson<{
				metadata: { uid: string; resourceVersion: string };
			}>(kubectl(connection, ["create", "-f", "-", "-o", "json"], secret));
			const path = `/api/v1/namespaces/${namespace}/secrets/${runtimePullSecret}?dryRun=All`;
			const deleteArgs = ["delete", "--raw", path, "-f", "-"];
			const deletion = {
				apiVersion: "v1",
				kind: "DeleteOptions",
				dryRun: ["All"],
			};
			const withoutUid = kubectl(connection, deleteArgs, deletion);
			assert.equal(withoutUid.status, 1, withoutUid.stdout);
			assert.ok(
				withoutUid.stderr.includes(
					`ValidatingAdmissionPolicy '${pullGuardName}-secret' with binding '${pullGuardName}-secret'`,
				),
			);
			assert.match(withoutUid.stderr, /Receiver pull material is restricted/u);
			const withUid = kubectl(connection, deleteArgs, {
				...deletion,
				preconditions: { uid: native.metadata.uid },
			});
			assert.equal(withUid.status, 0, withUid.stderr);
			const after = resultJson<typeof native>(
				kubectl(connection, [
					"get",
					"secret",
					runtimePullSecret,
					"-n",
					namespace,
					"-o",
					"json",
				]),
			);
			assert.equal(after.metadata.uid, native.metadata.uid);
			assert.equal(
				after.metadata.resourceVersion,
				native.metadata.resourceVersion,
			);
		},
	);

	const namespaceRelabel = kubectl(connection, [
		"label",
		"namespace",
		namespace,
		`${namespaceBindingLabel}=wrong-uid`,
		"--overwrite",
	]);
	assert.equal(namespaceRelabel.status, 0, namespaceRelabel.stderr);
	await awaitProbe(() => {
		const refused = dryRun(connection, deployments[0]);
		assert.equal(refused.status, 1, refused.stderr);
		assert.match(
			refused.stderr,
			/Receiver namespace UID does not match the installation/u,
		);
	});
});
