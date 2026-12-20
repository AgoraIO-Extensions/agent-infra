import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { productionWorkerAnnotationPolicy } from "../deploy/ack/production-workload-adoption.ts";
import { installProductionWorkloads } from "../deploy/ack/runners/install-production-workloads.ts";
import {
	kinds,
	policies,
} from "../deploy/ack/runners/production-workload-policy.ts";
import { renderRunnerAdmission } from "../deploy/ack/runners/render-admission.ts";

const namespace = "agent-infra";
const uid = "00000000-0000-4000-8000-000000000001";
const roleName = "production-deployer-release-workloads";
const owner = "production-release-workloads";
const role = parse(
	readFileSync(
		new URL(
			"../deploy/ack/runners/workload/production-workload-role.yaml",
			import.meta.url,
		),
		"utf8",
	),
);
const { expression, variable } = productionWorkerAnnotationPolicy(
	[
		JSON.stringify({
			namespaceUid: uid,
			revision: 7,
			sourceSha: "a".repeat(40),
		}),
	],
	true,
);
const data = Object.entries(kinds).flatMap(([kind, { names }]) =>
	names.map((name) => {
		const pod = {
			automountServiceAccountToken: false,
			containers: [
				{
					name: "fixture",
					image: `registry.invalid/fixture@sha256:${"a".repeat(64)}`,
				},
			],
		};
		return {
			kind,
			metadata: {
				name,
				namespace,
				annotations: {
					"helm.sh/hook": "test",
					"helm.sh/hook-delete-policy": "before-hook-creation",
				},
			},
			spec:
				kind === "Pod"
					? pod
					: { template: { metadata: { labels: { app: name } }, spec: pod } },
		};
	}),
);
const denialTargets = {
	Pod: "pods",
	Job: "jobs",
	Deployment: "deployments",
	StatefulSet: "statefulsets",
	Service: "services",
};
const ok = (stdout = "") => ({ stdout, stderr: "", status: 0 });
const denied = (stderr) => ({ stdout: "", stderr, status: 1 });

const selection = { publishedPrefix: "published.fixture.invalid/platform" };

function harness(mode, { createResponse = "normal", diagnostic } = {}) {
	const attemptKey = "agent-infra.agora.io/workload-grant-attempt";
	const bindingFor = (bindingUid, resourceVersion, namespaceUid = uid) => ({
		apiVersion: "rbac.authorization.k8s.io/v1",
		kind: "RoleBinding",
		metadata: {
			name: roleName,
			namespace,
			uid: bindingUid,
			resourceVersion,
			ownerReferences: [
				{
					apiVersion: "v1",
					kind: "Namespace",
					name: namespace,
					uid: namespaceUid,
				},
			],
		},
		roleRef: {
			apiGroup: "rbac.authorization.k8s.io",
			kind: "Role",
			name: roleName,
		},
		subjects: [
			{
				kind: "ServiceAccount",
				name: "production-deployer",
				namespace: "agent-infra-deployer",
			},
		],
	});
	let grant =
		mode === "foreign-binding"
			? bindingFor("old", "22", "other")
			: [
						"reinstall",
						"withdraw-fails",
						"foreign-role",
						"legacy-only",
						"adoption-rejected",
						"uid-changed-during-adoption",
						"source-changed-during-adoption",
					].includes(mode)
				? bindingFor("old", "22")
				: undefined;
	const trace = [];
	const installer = {
		chart: "/synthetic/approved-chart",
		renderValues() {
			assert.fail("the installer must use the protected adoption entry point");
		},
		requireUnchanged() {
			trace.push("source");
			if (mode === "source-rejected")
				throw new Error("PROTECTED_SOURCE_REJECTED");
		},
	};
	let namespaceReads = 0;
	let adoptionChecks = 0;
	let probeReads = 0;
	const io = {
		async prepare() {
			trace.push("load");
			return {
				app: "/synthetic/app",
				work: "/synthetic/private-work",
				kubeconfig: "/synthetic/verified-context",
				selection,
				installer,
				workload: {
					prepareProductionWorkloadAdoption() {
						trace.push("legacy-adoption");
						assert.fail("the legacy adoption must never run");
					},
					...(mode !== "legacy-only" && {
						async prepareSelectedProductionWorkloadAdoption(input) {
							trace.push("adopt-start");
							await Promise.resolve();
							trace.push("adopt");
							assert.deepEqual(input, {
								app: "/synthetic/app",
								work: "/synthetic/private-work",
								kubeconfig: "/synthetic/verified-context",
								selection,
								serverVersion: "v1.36.1",
								namespaceUid: uid,
							});
							if (mode === "adoption-rejected")
								throw new Error("PROTECTED_ADOPTION_REJECTED");
							return {
								objects: data,
								workerAnnotationExpression: expression,
								workerAnnotationVariable: variable,
								requireUnchanged() {
									adoptionChecks += 1;
									trace.push("adoption-check");
									if (
										mode === "source-changed-during-adoption" ||
										(mode === "changed-before-grant" && adoptionChecks === 2) ||
										(mode === "changed-after-grant" && adoptionChecks === 3)
									)
										throw new Error("PROTECTED_ADOPTION_CHANGED");
								},
							};
						},
					}),
				},
			};
		},
		async kubectl(args, input) {
			if (args[0] === "-n") assert.equal(args[1], namespace);
			const command = args[0] === "-n" ? args.slice(2) : args;
			const [verb, target, name] = command;
			if (verb === "get" && target === "namespace") {
				assert.equal(name, namespace);
				trace.push("uid");
				namespaceReads += 1;
				if (mode === "namespace-absent") return ok();
				if (
					(mode === "uid-changed-during-adoption" && namespaceReads === 2) ||
					(mode === "uid-before-grant" && namespaceReads === 3) ||
					(mode === "uid-after-grant" && namespaceReads === 4)
				)
					return ok("replacement");
				if (mode === "read-failed-after-grant" && namespaceReads === 4)
					return denied("fixture read unavailable");
				return ok(uid);
			}
			if (verb === "version") {
				trace.push("version");
				return ok(
					JSON.stringify({
						serverVersion: {
							gitVersion: mode === "version-invalid" ? "" : "v1.36.1",
						},
					}),
				);
			}
			if (verb === "get" && target === "rolebinding") {
				assert.equal(name, roleName);
				trace.push("binding");
				return grant ? ok(JSON.stringify(grant)) : ok();
			}
			if (verb === "delete") {
				assert.deepEqual(command, [
					"delete",
					"--raw",
					`/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${roleName}`,
					"-f",
					"-",
				]);
				const deletion = JSON.parse(input);
				const isOld = deletion.preconditions.uid === "old";
				assert.deepEqual(deletion, {
					apiVersion: "v1",
					kind: "DeleteOptions",
					preconditions: isOld
						? { uid: "old", resourceVersion: "22" }
						: { uid: "new", resourceVersion: "34" },
				});
				trace.push(isOld ? "withdraw-old" : "withdraw-new");
				if (mode === "withdraw-fails") return denied("fixture withdraw denied");
				assert.equal(grant.metadata.uid, deletion.preconditions.uid);
				assert.equal(
					grant.metadata.resourceVersion,
					deletion.preconditions.resourceVersion,
				);
				if (createResponse === "post-read-replacement") {
					grant = bindingFor("replacement", "35");
					return denied("fixture precondition conflict");
				}
				grant = undefined;
				return ok();
			}
			if (verb === "get" && target === "role") {
				assert.equal(name, roleName);
				if (command.at(-1) === "json") {
					trace.push("role-readback");
					return ok(
						JSON.stringify({
							...role,
							rules: mode === "overbroad-role" ? [] : role.rules,
						}),
					);
				}
				trace.push("role");
				return ok(`${roleName}/${mode === "foreign-role" ? "other" : owner}`);
			}
			if (verb === "apply") {
				assert.deepEqual(command, [
					"apply",
					"--server-side",
					"--field-manager=agent-infra-production-workloads",
					"-f",
					"-",
				]);
				const applied = JSON.parse(input);
				if (applied.kind === "List") {
					trace.push("apply-admission");
					const expected = policies(data, expression, variable);
					expected.items.push(
						...renderRunnerAdmission(
							"production-publication-service-admission",
						),
					);
					assert.deepEqual(applied, expected);
					return mode === "admission-apply-fails"
						? denied("fixture apply denied")
						: ok();
				}
				trace.push("apply-role");
				assert.deepEqual(applied, role);
				return ok();
			}
			if (verb === "create" && target === "service") {
				trace.push("service-draft");
				assert.equal(name, "clusterip");
				assert.ok(args.includes("--dry-run=client"));
				assert.ok(args.includes("--tcp=443:8443"));
				if (mode === "service-draft-fails")
					return denied("fixture client rejection");
				return ok(
					JSON.stringify({
						apiVersion: "v1",
						kind: "Service",
						metadata: { name: command[3], namespace },
						spec: { type: "ClusterIP" },
					}),
				);
			}
			if (verb === "create" && target === "--dry-run=server") {
				assert.deepEqual(command, [
					"create",
					"--dry-run=server",
					"-f",
					"-",
					"-o",
					"name",
				]);
				const probe = JSON.parse(input);
				assert.match(probe.metadata.name, /^production-rbac-probe-\d+$/u);
				assert.equal(probe.metadata.namespace, namespace);
				trace.push(`probe-${probe.kind}`);
				const resource = denialTargets[probe.kind];
				const service = probe.kind === "Service";
				const policy = service
					? "agent-infra-production-publication-service"
					: "agent-infra-production-release-" + resource;
				const code = service
					? "PRODUCTION_PUBLICATION_SERVICE_NAME"
					: "PRODUCTION_RELEASE_WORKLOAD_NAME";
				const serverDenial = (name, binding, message) =>
					"The " +
					resource +
					' "' +
					probe.metadata.name +
					'" is invalid: : ' +
					"ValidatingAdmissionPolicy '" +
					name +
					"' with binding '" +
					binding +
					"' denied request: " +
					message;
				if (probe.kind === "Pod") {
					probeReads += 1;
					if (
						mode === "probe-inactive" ||
						(mode === "probe-retry" && probeReads === 1)
					)
						return ok();
				}
				if (
					(probe.kind === "Pod" && mode === "wrong-workload-denial") ||
					(service && mode === "wrong-service-denial")
				)
					return denied(serverDenial(policy, policy, "unexpected"));
				if (diagnostic?.kind === probe.kind) {
					switch (diagnostic.variant) {
						case "similar-policy":
							return denied(
								serverDenial(policy + "-other", policy + "-other", code),
							);
						case "similar-code":
							return denied(serverDenial(policy, policy, code + "_OTHER"));
						case "unrelated-binding":
							return denied(serverDenial(policy, policy + "-other", code));
						case "warning-with-other-denial":
							return denied(
								"Warning: Validation failed for ValidatingAdmissionPolicy '" +
									policy +
									"' with binding '" +
									policy +
									"': " +
									code +
									"\n" +
									serverDenial(
										"fixture-policy",
										"fixture-binding",
										"OTHER_FAILURE",
									),
							);
					}
				}
				return denied(
					"Warning: an unrelated synthetic warning\n" +
						serverDenial(policy, policy, code) +
						"\n",
				);
			}
			if (verb === "create") {
				trace.push("grant");
				const obj = JSON.parse(input);
				const { annotations, ...metadata } = obj.metadata;
				const expected = bindingFor("new", "34");
				const {
					uid: _uid,
					resourceVersion: _rv,
					...expectedMetadata
				} = expected.metadata;
				assert.deepEqual(
					{ ...obj, metadata },
					{ ...expected, metadata: expectedMetadata },
				);
				assert.match(annotations?.[attemptKey], /^[a-f0-9-]{36}$/u);
				grant = {
					...expected,
					metadata: { ...expected.metadata, annotations },
				};
				if (createResponse === "lost")
					throw new Error("synthetic response loss");
				if (
					["missing-identity", "post-read-replacement"].includes(createResponse)
				)
					return ok("{}");
				if (createResponse === "concurrent") {
					grant.metadata.annotations[attemptKey] = "unrelated-attempt";
					grant.metadata.uid = "replacement";
					return ok("{}");
				}
				return ok(JSON.stringify(grant));
			}
			assert.fail(`unexpected test command ${command.join(" ")}`);
		},
		async delay(ms) {
			assert.equal(ms, 1000);
			trace.push("wait");
		},
	};
	return { trace, io, grant: () => grant };
}

test("authorizes fixed workloads only after a protected render, five exact denials and Role readback", async (t) => {
	for (const mode of ["new", "reinstall", "probe-retry"]) {
		await t.test(mode, async () => {
			const { trace, io } = harness(mode);
			await installProductionWorkloads(io);
			assert.deepEqual(trace, [
				"load",
				"source",
				"uid",
				"version",
				"adopt-start",
				"adopt",
				"uid",
				"adoption-check",
				"binding",
				...(mode === "reinstall" ? ["withdraw-old"] : []),
				"role",
				"apply-admission",
				...(mode === "probe-retry" ? ["probe-Pod", "wait"] : []),
				"probe-Pod",
				"probe-Job",
				"probe-Deployment",
				"probe-StatefulSet",
				"service-draft",
				"probe-Service",
				"apply-role",
				"role-readback",
				"uid",
				"adoption-check",
				"grant",
				"uid",
				"adoption-check",
			]);
		});
	}
});

test("selected adoption failure or drift leaves the existing workload authorization in place", async (t) => {
	for (const [mode, last] of Object.entries({
		"legacy-only": "version",
		"adoption-rejected": "adopt",
		"uid-changed-during-adoption": "uid",
		"source-changed-during-adoption": "adoption-check",
	})) {
		await t.test(mode, async () => {
			const { io, trace, grant } = harness(mode);
			await assert.rejects(installProductionWorkloads(io));
			assert.equal(trace.at(-1), last);
			assert.equal(trace.includes("adopt-start"), mode !== "legacy-only");
			assert.ok(!trace.includes("legacy-adoption"));
			assert.ok(
				!trace.some((event) =>
					/^(binding|withdraw|apply|probe|grant)/u.test(event),
				),
			);
			assert.equal(grant().metadata.uid, "old");
		});
	}
});

test("stops before grant or withdraws the new binding when its authorization evidence changes", async (t) => {
	const cases = {
		"source-rejected": "source",
		"namespace-absent": "uid",
		"version-invalid": "version",
		"adoption-rejected": "adopt",
		"foreign-binding": "binding",
		"withdraw-fails": "withdraw-old",
		"foreign-role": "role",
		"admission-apply-fails": "apply-admission",
		"wrong-workload-denial": "probe-Pod",
		"probe-inactive": "wait",
		"service-draft-fails": "service-draft",
		"wrong-service-denial": "probe-Service",
		"overbroad-role": "role-readback",
		"uid-before-grant": "uid",
		"changed-before-grant": "adoption-check",
		"uid-after-grant": "withdraw-new",
		"changed-after-grant": "withdraw-new",
		"read-failed-after-grant": "withdraw-new",
	};
	for (const [mode, last] of Object.entries(cases)) {
		await t.test(mode, async () => {
			const { trace, io } = harness(mode);
			await assert.rejects(
				installProductionWorkloads(io),
				/(?:RUNNER_WORKLOAD|PROTECTED)_/u,
			);
			assert.equal(trace.at(-1), last);
			assert.equal(trace.includes("grant"), mode.endsWith("-after-grant"));
			assert.equal(
				trace.includes("withdraw-new"),
				mode.endsWith("-after-grant"),
			);
			if (mode === "probe-inactive")
				assert.equal(trace.filter((event) => event === "probe-Pod").length, 15);
			if (mode === "foreign-binding")
				assert.ok(!trace.includes("withdraw-old"));
		});
	}
});

test("authorization requires the native denial from each expected policy and binding", async (t) => {
	for (const kind of Object.keys(denialTargets)) {
		for (const variant of [
			"similar-policy",
			"similar-code",
			"warning-with-other-denial",
			"unrelated-binding",
		]) {
			await t.test(kind + " " + variant, async () => {
				const { trace, io } = harness("new", { diagnostic: { kind, variant } });
				await assert.rejects(
					installProductionWorkloads(io),
					/RUNNER_WORKLOAD_ADMISSION_PROBE_FAILED/u,
				);
				assert.equal(trace.at(-1), "probe-" + kind);
				assert.equal(trace.includes("apply-role"), false);
				assert.equal(trace.includes("grant"), false);
			});
		}
	}
});

test("an unapproved literal Hook input cannot be copied into admission", () => {
	const objects = structuredClone(data);
	const hook = objects.find((object) => object.kind === "Pod");
	hook.spec.containers[0].env = [
		{ name: "UNAPPROVED_INPUT", value: "fixture-value" },
	];
	assert.throws(() => policies(objects), /unrecognized production Hook input/u);
});

test("uncertain creates are read by name and only this attempt can be withdrawn", async (t) => {
	for (const response of ["lost", "missing-identity", "concurrent"]) {
		await t.test(response, async () => {
			const { trace, io, grant } = harness("uid-after-grant", {
				createResponse: response,
			});
			await assert.rejects(installProductionWorkloads(io), /RUNNER_WORKLOAD_/u);
			assert.equal(trace.filter((phase) => phase === "grant").length, 1);
			assert.equal(trace.at(trace.lastIndexOf("grant") + 1), "binding");
			assert.equal(trace.includes("withdraw-new"), response !== "concurrent");
			assert.equal(
				grant()?.metadata.uid,
				response === "concurrent" ? "replacement" : undefined,
			);
		});
	}
});

test("UID and resourceVersion prevent recovery from deleting a replacement after the named read", async () => {
	const { trace, io, grant } = harness("uid-after-grant", {
		createResponse: "post-read-replacement",
	});
	await assert.rejects(installProductionWorkloads(io), /RUNNER_WORKLOAD_/u);
	assert.equal(trace.at(-1), "withdraw-new");
	assert.equal(grant().metadata.uid, "replacement");
	assert.equal(grant().metadata.resourceVersion, "35");
});
