import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installProductionReleaseSecrets } from "../deploy/ack/runners/install-production-release-secrets.ts";

const namespace = "agent-infra";
const history = "agent-infra-helm-history";
const name = "agent-infra-production-release-secrets";
const marker = "agent-infra.agora.io/role";
const probeName = "agent-infra-release-secret-admission-probe";
const attemptKey = "agent-infra.agora.io/release-secret-grant-attempt";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fixed = {
	"fixture-keep": {},
	"fixture-rotate": { type: "kubernetes.io/tls", keep: false },
	"fixture-pull": { type: "kubernetes.io/dockerconfigjson" },
};
const lane = {
	release: namespace,
	namespace,
	helmHistoryNamespace: history,
	cluster: { kubeSystemUid: "synthetic-cluster" },
};
const registryRead = "synthetic-readonly";
const config = (component, fingerprint = "a") => ({
	apiVersion: "v1",
	kind: "Secret",
	type: "Opaque",
	immutable: true,
	metadata: {
		name:
			"agent-infra-" + component + "-configuration-" + fingerprint.repeat(10),
		namespace,
		labels: {
			"app.kubernetes.io/component":
				component === "operations" ? component : "platform-" + component,
		},
	},
});
const candidate = () => [
	...Object.entries(fixed).map(([name, spec]) => ({
		apiVersion: "v1",
		kind: "Secret",
		metadata: { name, namespace },
		type: spec.type ?? "Opaque",
		data: { fixture: "c3ludGhldGlj" },
	})),
	...["api", "worker", "operations"].map((component) => config(component)),
];
const encode = (objects) =>
	objects.map((object) => JSON.stringify(object)).join("\n---\n");
const owners = [
	{ apiVersion: "v1", kind: "Namespace", name: namespace, uid: "ns-uid" },
];
const roleRef = { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name };
const subjects = [
	{
		kind: "ServiceAccount",
		namespace: "agent-infra-deployer",
		name: "production-deployer",
	},
];
const binding = (uid, resourceVersion) => ({
	apiVersion: "rbac.authorization.k8s.io/v1",
	kind: "RoleBinding",
	metadata: { name, namespace, ownerReferences: owners, uid, resourceVersion },
	roleRef,
	subjects,
});
const denied = (policy, policyBinding, message) =>
	'error: failed to create secret secrets "' +
	probeName +
	'" is forbidden: ' +
	"ValidatingAdmissionPolicy '" +
	policy +
	"' with binding '" +
	policyBinding +
	"' denied request: " +
	message;
const evaluationName = "agent-infra-evaluation-storage";
const evaluationFixture = () => {
	const bindingId = "ba1a300b-09fb-44fb-9330-00000000000f";
	const bytes = Buffer.from(
		JSON.stringify({
			schemaVersion: 1,
			namespace,
			bindingId,
			accessKeyId: "eval-" + "7".repeat(32),
			secretAccessKey: Buffer.alloc(32, 3).toString("base64url"),
		}),
	);
	const document = {
		apiVersion: "v1",
		kind: "Secret",
		type: "Opaque",
		metadata: {
			name: evaluationName,
			namespace,
			labels: {
				"app.kubernetes.io/name": namespace,
				"app.kubernetes.io/managed-by": "Helm",
			},
			annotations: {
				"helm.sh/resource-policy": "keep",
				"meta.helm.sh/release-name": namespace,
				"meta.helm.sh/release-namespace": history,
			},
		},
		data: { "runtime.json": bytes.toString("base64") },
	};
	return {
		document,
		reference: {
			namespace,
			runtimeSecretName: evaluationName,
			bindingId,
			enabled: true,
			sha256: hash(bytes),
		},
	};
};

const selection = { publishedPrefix: "published.fixture.invalid/platform" };

function harness(t, mode) {
	const app = mkdtempSync(join(tmpdir(), "release-secrets-"));
	t.after(() => rmSync(app, { recursive: true, force: true }));
	const chart = join(app, "fixed-chart");
	mkdirSync(chart);
	writeFileSync(
		join(chart, "values.schema.json"),
		JSON.stringify({
			properties: {
				workloadNamespace: { type: mode === "bad-chart" ? "number" : "string" },
			},
		}),
	);
	writeFileSync(join(app, "values-prod.yaml"), "{}\n");
	writeFileSync(join(app, "values-generic-chart-prod.yaml"), "{}\n");
	const trace = [];
	const applied = {};
	const deletes = [];
	const evalFixture = evaluationFixture();
	let stored = binding("original", "4");
	if (mode === "no-old") stored = undefined;
	if (mode === "foreign-grant") stored.metadata.ownerReferences = [];
	let probes = 0;
	let grants = 0;
	let workloadReads = 0;
	let historyReads = 0;
	let liveEvaluationReads = 0;
	let lists = 0;
	let checks = 0;
	const response = (value = "") => ({
		status: 0,
		stdout: typeof value === "string" ? value : JSON.stringify(value),
		stderr: "",
	});
	const fail = (stderr = "synthetic-response-detail") => ({
		status: 1,
		stdout: "",
		stderr,
	});
	const io = {
		async prepare() {
			trace.push("prepare");
			return {
				app,
				selection,
				registryRead:
					mode === "registry-in-history"
						? config("worker", "b").metadata.name
						: registryRead,
				approvedManifest: {
					items: fixed,
					...(mode.startsWith("eval-") &&
						mode !== "eval-retained" && {
							evaluationStorageInput: evalFixture.reference,
						}),
				},
				requireEnvironmentUnchanged() {
					trace.push("env-check");
					if (
						mode === "environment-drift" ||
						(mode === "after-environment-drift" && grants)
					)
						throw Error("synthetic-sensitive-source");
				},
				installer: {
					chart,
					renderValues() {
						trace.push("legacy-render");
						assert.fail("the legacy values renderer must never run");
					},
					...(mode !== "legacy-only" && {
						async renderSelectedValues(root, input, options) {
							trace.push("generate-start");
							await Promise.resolve();
							trace.push("generated");
							assert.deepEqual(
								[root, input, options],
								[app, { ...selection, environment: "prod" }, undefined],
							);
							if (mode === "render-rejected")
								throw Error("synthetic-sensitive-source");
							if (mode === "layers-changed-during-render")
								writeFileSync(
									join(app, "values-prod.yaml"),
									"{ fixture: changed }",
								);
							return { json: '{"synthetic":"private-render-values"}' };
						},
					}),
					requireUnchanged() {
						trace.push("source-check");
						checks++;
						if (mode === "source-drift" && checks > 1)
							throw Error("synthetic-sensitive-source");
					},
				},
			};
		},
		async kubectl(raw, input) {
			const [timeout, ...args] = raw;
			assert.equal(timeout, "--request-timeout=30s");
			const scoped = args[0] === "-n";
			const [verb, resource, key] = args.slice(scoped ? 2 : 0);
			if (verb === "version") {
				trace.push("version");
				return response({ serverVersion: { gitVersion: "v1.33.4" } });
			}
			if (verb === "get") {
				if (resource === "namespace") {
					trace.push("namespace:" + key);
					if (key === "kube-system")
						return response({
							kind: "Namespace",
							metadata: {
								name: key,
								uid: mode === "wrong-cluster" ? "other" : "synthetic-cluster",
							},
						});
					if (key === history) {
						historyReads++;
						return response({
							kind: "Namespace",
							metadata: {
								name: key,
								uid:
									mode === "history-uid-changed-during-render" &&
									historyReads > 1
										? "replacement"
										: "history-uid",
								labels: {
									[marker]:
										mode === "foreign-history"
											? "foreign"
											: "production-helm-history",
								},
							},
						});
					}
					assert.equal(key, namespace);
					workloadReads++;
					const moved =
						(mode === "after-uid" && grants) ||
						(mode === "workload-uid-changed-during-render" &&
							workloadReads > 1) ||
						(mode === "before-uid" && workloadReads > 2);
					return response({
						kind: "Namespace",
						metadata: { name: key, uid: moved ? "replacement" : "ns-uid" },
					});
				}
				if (resource === "secret") {
					assert.equal(scoped && args[1], namespace);
					const output = args.at(-1);
					if (output === "json") {
						assert.equal(key, evaluationName);
						trace.push("evaluation-live");
						liveEvaluationReads++;
						if (mode === "eval-live-drift") {
							const wrong = structuredClone(evalFixture.document);
							wrong.data["runtime.json"] = "c3ludGhldGlj";
							return response(wrong);
						}
						return response(evalFixture.document);
					}
					assert.match(output, /^go-template=/u);
					assert.doesNotMatch(output, /\.data/u);
					trace.push("secret-meta:" + key);
					return response(mode === "foreign-secret" ? "foreign" : "");
				}
				trace.push("read:" + resource);
				if (resource === "rolebinding") {
					assert.equal(key, name);
					if (
						mode === "post-read-replace" &&
						grants &&
						stored?.metadata.uid === "new"
					) {
						const observed = structuredClone(stored);
						stored = binding("replacement", "10");
						return response(observed);
					}
					return response(stored ?? "");
				}
				if (
					mode === "foreign-policy" &&
					resource === "ValidatingAdmissionPolicy"
				)
					return response({
						apiVersion: "admissionregistration.k8s.io/v1",
						kind: resource,
						metadata: { name },
					});
				const present = applied[resource];
				if (
					resource === "Role" &&
					present &&
					(mode === "role-drift" ||
						(mode === "role-drift-before-grant" && probes) ||
						(mode === "role-drift-after-grant" && grants))
				)
					return response({ ...present, rules: [] });
				return response(present ?? "");
			}
			if (verb === "delete") {
				trace.push("withdraw");
				assert.deepEqual(args, [
					"delete",
					"--raw",
					"/apis/rbac.authorization.k8s.io/v1/namespaces/agent-infra/rolebindings/" +
						name,
					"-f",
					"-",
				]);
				const { preconditions } = JSON.parse(input);
				deletes.push(preconditions);
				if (
					mode === "withdraw-conflict" ||
					stored?.metadata.uid !== preconditions.uid ||
					stored?.metadata.resourceVersion !== preconditions.resourceVersion
				)
					return fail();
				stored = undefined;
				return response();
			}
			if (verb === "apply") {
				const object = JSON.parse(input);
				trace.push("apply:" + object.kind);
				assert.deepEqual(args, [
					"apply",
					"--server-side",
					"--field-manager=production-release-secrets",
					"-f",
					"-",
				]);
				assert.equal(object.metadata.name, name);
				assert.ok(
					[
						"ValidatingAdmissionPolicy",
						"ValidatingAdmissionPolicyBinding",
						"Role",
					].includes(object.kind),
				);
				applied[object.kind] = object;
				return response();
			}
			if (verb === "create" && resource === "secret") {
				assert.deepEqual(args, [
					"-n",
					namespace,
					"create",
					"secret",
					"generic",
					probeName,
					"--from-literal=probe=fixture",
					"--dry-run=server",
					"-o",
					"name",
				]);
				trace.push("probe");
				probes++;
				const message =
					applied.ValidatingAdmissionPolicy.spec.validations[0].message;
				if (mode === "probe-active-success")
					return response("secret/" + probeName);
				if (mode === "other-denial")
					return fail("synthetic unrelated diagnostic");
				if (mode === "substring")
					return fail(denied(name, name, message + "X"));
				if (mode === "similar-policy")
					return fail(denied(name + "-other", name + "-other", message));
				if (mode === "other-binding")
					return fail(denied(name, name + "-other", message));
				if (mode === "warning-only")
					return fail(
						"Warning: Validation failed for ValidatingAdmissionPolicy '" +
							name +
							"' with binding '" +
							name +
							"': " +
							message +
							"\n" +
							denied("unrelated-policy", "unrelated-binding", "REJECTED"),
					);
				if (mode === "stale-probe" && probes === 1)
					return fail(
						denied(
							name,
							name,
							"PRODUCTION_RELEASE_SECRET_NAME_" + "b".repeat(64),
						),
					);
				return fail(
					"Warning: synthetic unrelated warning\n" +
						denied(name, name, message) +
						"\n",
				);
			}
			if (verb === "create") {
				trace.push("grant");
				assert.deepEqual(args, ["create", "-f", "-", "-o", "json"]);
				assert.equal(stored, undefined);
				const desired = JSON.parse(input);
				const { annotations, ...metadata } = desired.metadata;
				assert.match(annotations[attemptKey], /^[a-f0-9-]{36}$/u);
				assert.deepEqual(
					{ ...desired, metadata },
					{
						apiVersion: "rbac.authorization.k8s.io/v1",
						kind: "RoleBinding",
						metadata: { name, namespace, ownerReferences: owners },
						roleRef,
						subjects,
					},
				);
				grants++;
				stored = {
					...desired,
					metadata: { ...desired.metadata, uid: "new", resourceVersion: "8" },
				};
				if (mode === "replaced-before-read") {
					stored = binding("replacement", "10");
					return fail();
				}
				if (mode === "timeout") throw Error("synthetic-command-timeout");
				if (mode === "truncated") return response('{"synthetic":');
				if (mode === "empty") return response();
				if (mode === "lost" || mode === "post-read-replace") return fail();
				return response(stored);
			}
			assert.fail("unexpected synthetic kubectl operation");
		},
		async helm(args, env, input) {
			assert.deepEqual(env, { HELM_DRIVER: "secret" });
			trace.push("helm:" + args[0] + ":" + args[1]);
			if (args[0] === "template") {
				assert.deepEqual(args, [
					"template",
					namespace,
					chart,
					"-n",
					history,
					"--kube-version",
					"v1.33.4",
					"-f",
					join(app, "values-prod.yaml"),
					"-f",
					join(app, "values-generic-chart-prod.yaml"),
					"-f",
					"-",
					"--set-string",
					"workloadNamespace=" + namespace,
				]);
				assert.equal(input, '{"synthetic":"private-render-values"}');
				const documents = candidate();
				if (mode === "foreign") documents.push(config("foreign"));
				if (mode === "scope") documents[0].metadata.namespace = "foreign";
				if (mode === "mutable") documents.at(-1).immutable = false;
				if (mode === "duplicate") documents.push(documents[0]);
				if (mode === "missing") documents.shift();
				if (
					mode.startsWith("eval-") &&
					!["eval-missing", "eval-retained"].includes(mode)
				)
					documents.push(evalFixture.document);
				return response(encode(documents));
			}
			assert.equal(input, undefined);
			if (args[0] === "list") {
				lists++;
				assert.deepEqual(args, [
					"list",
					"--all",
					"-n",
					history,
					"--filter",
					"^agent-infra$",
					"-o",
					"json",
				]);
				return response(
					mode === "first" || mode === "no-old"
						? []
						: [
								{
									name: namespace,
									namespace: history,
									revision: mode === "inventory-drift" && lists > 1 ? "3" : "2",
								},
							],
				);
			}
			if (args[0] === "history") {
				assert.deepEqual(args, [
					"history",
					namespace,
					"-n",
					history,
					"--max",
					"2",
					"-o",
					"json",
				]);
				return response([
					{ revision: 1, status: "superseded" },
					{
						revision: mode === "duplicate-revision" ? 1 : 2,
						status: mode === "pending" ? "pending-upgrade" : "deployed",
					},
				]);
			}
			const revision = args[6];
			assert.ok(["1", "2"].includes(revision));
			assert.deepEqual(args, [
				"get",
				args[1],
				namespace,
				"-n",
				history,
				"--revision",
				revision,
				...(args[1] === "values" ? ["-o", "json"] : []),
			]);
			const retained = mode === "eval-retained" && revision === "1";
			if (args[1] === "values")
				return response(
					retained
						? {
								evaluationStorage: {
									runtimeSecretName: evaluationName,
									enabled: true,
									bindingId: evalFixture.reference.bindingId,
								},
								chartSecrets: {
									items: {
										[evaluationName]: {
											type: "Opaque",
											keep: true,
											data: evalFixture.document.data,
										},
									},
								},
							}
						: {},
				);
			const old = config("worker", revision === "1" ? "b" : "c");
			delete old.metadata.namespace;
			return response(
				encode([old, ...(retained ? [evalFixture.document] : [])]),
			);
		},
		async delay(ms) {
			assert.equal(ms, 1000);
			trace.push("wait");
		},
	};
	return {
		io,
		applied,
		trace,
		deletes,
		state: () => ({
			stored,
			probes,
			grants,
			historyReads,
			liveEvaluationReads,
		}),
	};
}

test("production release Secret installation preserves the original objects and authority", async (t) => {
	for (const [mode, keys, digest] of [
		[
			"first",
			6,
			"fe34ef12866901d43481b87f7aacc9e4ae659812a15654db0402aa1216a7aff1",
		],
		[
			"retained",
			8,
			"5805a4aeb29331e84e388d8571262e4e40b7298810c38c839df3388b59628706",
		],
		[
			"stale-probe",
			8,
			"5805a4aeb29331e84e388d8571262e4e40b7298810c38c839df3388b59628706",
		],
	]) {
		await t.test(mode, async (t) => {
			const h = harness(t, mode);
			const receipt = await installProductionReleaseSecrets(lane, h.io);
			assert.deepEqual(
				h.trace.slice(
					h.trace.indexOf("generate-start"),
					h.trace.indexOf("helm:template:" + namespace) + 1,
				),
				[
					"generate-start",
					"generated",
					"namespace:" + namespace,
					"namespace:" + history,
					"source-check",
					"env-check",
					"helm:template:" + namespace,
				],
			);
			assert.equal(hash(JSON.stringify(h.applied)), digest);
			assert.equal(receipt.chartSecrets.length, keys);
			assert.equal(receipt.registryRead, registryRead);
			assert.equal(
				receipt.chartSecrets.find((secret) => secret.name === "fixture-keep")
					.keep,
				true,
			);
			assert.equal(
				receipt.chartSecrets.find((secret) => secret.name === "fixture-rotate")
					.keep,
				false,
			);
			assert.deepEqual(h.deletes, [{ uid: "original", resourceVersion: "4" }]);
			assert.equal(h.state().grants, 1);
			assert.equal(h.state().stored.metadata.uid, "new");
			assert.deepEqual(
				h.trace.filter((event) =>
					/^(withdraw|apply|probe|read:Role|wait|grant)/u.test(event),
				),
				[
					"withdraw",
					"apply:ValidatingAdmissionPolicy",
					"apply:ValidatingAdmissionPolicyBinding",
					"read:Role",
					"apply:Role",
					"read:Role",
					...(mode === "stale-probe" ? ["probe", "wait"] : []),
					"probe",
					"read:Role",
					"grant",
					"read:Role",
				],
			);
			const [getPatch, remove, create, readRegistry] = h.applied.Role.rules;
			assert.deepEqual(getPatch.verbs, ["get", "patch"]);
			assert.deepEqual(remove.verbs, ["delete"]);
			assert.ok(!remove.resourceNames.includes("fixture-keep"));
			assert.deepEqual(create.verbs, ["create"]);
			assert.deepEqual(readRegistry, {
				apiGroups: [""],
				resources: ["secrets"],
				verbs: ["get"],
				resourceNames: [registryRead],
			});
		});
	}
});

test("selected values failure or drift leaves the existing Secret authorization in place", async (t) => {
	for (const [mode, last] of Object.entries({
		"legacy-only": "version",
		"render-rejected": "generated",
		"workload-uid-changed-during-render": "namespace:" + namespace,
		"history-uid-changed-during-render": "namespace:" + history,
		"layers-changed-during-render": "env-check",
	})) {
		await t.test(mode, async (t) => {
			const h = harness(t, mode);
			await assert.rejects(installProductionReleaseSecrets(lane, h.io), {
				message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
			});
			assert.equal(h.trace.at(-1), last);
			assert.equal(h.trace.includes("generate-start"), mode !== "legacy-only");
			assert.ok(!h.trace.includes("legacy-render"));
			assert.ok(!h.trace.includes("helm:template:" + namespace));
			assert.deepEqual(h.applied, {});
			assert.deepEqual(h.deletes, []);
			assert.equal(h.state().grants, 0);
			assert.equal(h.state().stored.metadata.uid, "original");
		});
	}
});

test("bad source, history, metadata, native probe or readback cannot authorize a grant", async (t) => {
	for (const mode of [
		"wrong-cluster",
		"bad-chart",
		"foreign-history",
		"foreign",
		"scope",
		"mutable",
		"duplicate",
		"missing",
		"pending",
		"duplicate-revision",
		"registry-in-history",
		"environment-drift",
		"source-drift",
		"foreign-grant",
		"withdraw-conflict",
		"foreign-policy",
		"role-drift",
		"role-drift-before-grant",
		"foreign-secret",
		"before-uid",
		"other-denial",
		"substring",
		"similar-policy",
		"other-binding",
		"warning-only",
		"probe-active-success",
		"inventory-drift",
	]) {
		await t.test(mode, async (t) => {
			const h = harness(t, mode);
			await assert.rejects(installProductionReleaseSecrets(lane, h.io), {
				message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
			});
			assert.equal(h.state().grants, 0);
			if (
				[
					"wrong-cluster",
					"bad-chart",
					"foreign-history",
					"foreign",
					"scope",
					"mutable",
					"duplicate",
					"missing",
					"pending",
					"duplicate-revision",
					"registry-in-history",
					"environment-drift",
					"source-drift",
					"foreign-grant",
				].includes(mode)
			) {
				assert.deepEqual(h.deletes, []);
				assert.deepEqual(h.applied, {});
			}
			if (mode === "probe-active-success") assert.equal(h.state().probes, 15);
			if (
				[
					"substring",
					"similar-policy",
					"other-binding",
					"warning-only",
				].includes(mode)
			)
				assert.equal(h.state().probes, 1);
			if (mode === "withdraw-conflict")
				assert.ok(!h.trace.some((event) => event.startsWith("apply:")));
		});
	}
});

test("uncertain grant results reconcile only this attempt and never repeat the write", async (t) => {
	for (const mode of [
		"after-uid",
		"after-environment-drift",
		"role-drift-after-grant",
		"lost",
		"timeout",
		"truncated",
		"empty",
		"replaced-before-read",
		"post-read-replace",
	]) {
		await t.test(mode, async (t) => {
			const h = harness(t, mode);
			await assert.rejects(installProductionReleaseSecrets(lane, h.io), {
				message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
			});
			assert.equal(h.state().grants, 1);
			assert.equal(h.trace.filter((event) => event === "grant").length, 1);
			assert.deepEqual(h.deletes, [
				{ uid: "original", resourceVersion: "4" },
				...(mode === "replaced-before-read"
					? []
					: [{ uid: "new", resourceVersion: "8" }]),
			]);
			if (["replaced-before-read", "post-read-replace"].includes(mode))
				assert.equal(h.state().stored.metadata.uid, "replacement");
			else assert.equal(h.state().stored, undefined);
		});
	}
});

test("the existing evaluation contract validates candidate, archive and exact live Secret payload", async (t) => {
	for (const mode of [
		"eval-candidate",
		"eval-retained",
		"eval-missing",
		"eval-live-drift",
	]) {
		await t.test(mode, async (t) => {
			const h = harness(t, mode);
			if (mode === "eval-missing" || mode === "eval-live-drift") {
				await assert.rejects(installProductionReleaseSecrets(lane, h.io), {
					message: "RUNNER_RELEASE_SECRET_INSTALLATION_FAILED",
				});
				assert.equal(h.state().grants, 0);
				assert.deepEqual(h.deletes, []);
			} else {
				const receipt = await installProductionReleaseSecrets(lane, h.io);
				assert.deepEqual(
					receipt.chartSecrets.find((item) => item.name === evaluationName),
					{ name: evaluationName, keep: true },
				);
				assert.ok(h.state().liveEvaluationReads > 0);
				assert.ok(!JSON.stringify(h.applied).includes("runtime.json"));
			}
		});
	}
});
