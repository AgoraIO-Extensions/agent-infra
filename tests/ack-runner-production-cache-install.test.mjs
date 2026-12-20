import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installProductionImageCacheAccess } from "../deploy/ack/runners/install-production-caches.ts";
import {
	accessObjects,
	cacheContract,
} from "../deploy/ack/runners/production-cache-access.ts";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const make = (n, size = 20) => {
	const image = `registry.invalid/image${n}@sha256:${digest(`image${n}`)}`;
	return {
		apiVersion: "eci.alibabacloud.com/v1",
		kind: "ImageCache",
		metadata: {
			name: `agent-infra-cache-${digest(image).slice(0, 20)}`,
			labels: {
				"app.kubernetes.io/name": "agent-infra",
				"app.kubernetes.io/managed-by": "Helm",
				"agent-infra.agora.io/cache-owner": "agent-infra",
			},
			annotations: {
				"k8s.aliyun.com/imc-enable-reuse": "true",
				"k8s.aliyun.com/imc-enable-flash": "true",
			},
		},
		spec: {
			images: [image],
			imageCacheSize: size,
			imagePullSecrets: ["agent-infra:synthetic"],
		},
	};
};
const reads = [
	"ClusterRole",
	"ClusterRoleBinding",
	"MutatingAdmissionPolicy",
	"MutatingAdmissionPolicyBinding",
	"ValidatingAdmissionPolicy",
	"ValidatingAdmissionPolicyBinding",
].map((kind, index) => ({
	apiVersion:
		index < 2
			? "rbac.authorization.k8s.io/v1"
			: "admissionregistration.k8s.io/v1",
	kind,
	metadata: {
		name:
			index < 2
				? "agent-infra-operations-a123456789bc"
				: "agent-infra-session-eci",
	},
}));

test("192 complete authorization objects and 21 refusals match the frozen deployment source", () => {
	const hashes = [];
	for (let bits = 0; bits < 64; bits++) {
		const choices = reads.filter((_, index) => bits & (1 << index));
		const a = make(0);
		const b = make(1, 30);
		for (const pair of [
			[
				[a, ...choices],
				[a, b, ...choices],
			],
			[
				[b, a, ...choices],
				[b, ...choices],
			],
			[[null, a, b, ...choices], []],
		]) {
			const contract = cacheContract(pair);
			assert.deepEqual(
				Object.keys(contract.caches),
				[a.metadata.name, b.metadata.name].sort(),
			);
			assert.equal(contract.namedReads.length, choices.length);
			const objects = accessObjects(contract, "synthetic-namespace-uid");
			assert.deepEqual(objects.role.rules[0].verbs, ["list", "create"]);
			assert.deepEqual(
				objects.role.rules[1].resourceNames,
				[a.metadata.name, b.metadata.name].sort(),
			);
			for (const rule of objects.role.rules.slice(2)) {
				assert.deepEqual(rule.verbs, ["get"]);
				assert.equal(rule.resourceNames.length, 1);
			}
			assert.deepEqual(objects.binding.spec.validationActions, ["Deny"]);
			assert.equal(
				objects.binding.spec.paramRef.parameterNotFoundAction,
				"Deny",
			);
			hashes.push(digest(JSON.stringify({ contract, objects })));
		}
	}
	assert.equal(hashes.length, 192);
	assert.equal(
		digest(JSON.stringify(hashes)),
		"6e1dcc832dc95123d75f3c5c53d8798debb9480225744f0c7c87968138147d7f",
	);
	const failures = [
		[],
		[make(0), make(0, 19)],
		[make(0, -3)],
		...reads.map((read) => [
			make(0),
			{ ...read, metadata: { name: "unrelated" } },
		]),
		...reads.map((read) => [make(0), { ...read, apiVersion: "unexpected/v1" }]),
		...reads.map((read) => [
			make(0),
			{ ...read, metadata: { ...read.metadata, namespace: "unexpected" } },
		]),
	];
	assert.equal(failures.length, 21);
	for (const input of failures) assert.throws(() => cacheContract([input]));
});

test("cache records reject ownership changes, extra settings and noncanonical images", () => {
	for (const change of [
		(cache) => {
			cache.metadata.name += "0";
		},
		(cache) => {
			cache.metadata.labels["agent-infra.agora.io/cache-owner"] = "other";
		},
		(cache) => {
			cache.spec.imagePullSecrets = ["other:synthetic"];
		},
		(cache) => {
			cache.spec.extra = true;
		},
		(cache) => {
			cache.spec.images[0] += "bad";
		},
		(cache) => {
			cache.metadata.annotations.additional = "enabled";
		},
	]) {
		const cache = make(0);
		change(cache);
		assert.throws(() => cacheContract([[cache]]));
	}
});

const release = "agent-infra";
const clusterUid = "synthetic-cluster";
const releaseUid = "synthetic-release";
const historyNamespace = "agent-infra-helm-history";
const oldGrant = "synthetic-old-grant";
const newGrant = "synthetic-new-grant";
const target = [make(0)];
const retained = [make(1, 30), make(2)];
const { revision, ...approved } = accessObjects(
	cacheContract([[retained[0]], [retained[1]], target]),
	releaseUid,
);
const kinds = Object.fromEntries(
	Object.entries(approved).map(([key, obj]) => [obj.kind, key]),
);

const selection = { publishedPrefix: "published.fixture.invalid/platform" };

function harness(
	t,
	mode,
	history = historyNamespace,
	grantResponse = "normal",
) {
	const chart = mkdtempSync(join(tmpdir(), "production-cache-installer-test-"));
	t.after(() => rmSync(chart, { recursive: true, force: true }));
	writeFileSync(
		join(chart, "values.schema.json"),
		JSON.stringify({
			properties: {
				workloadNamespace: {
					type: mode === "chart-unapproved" ? "number" : "string",
				},
			},
		}),
	);
	const installed = new Map();
	const trace = [];
	const result = (stdout = "", stderr = "", status = 0) => ({
		stdout,
		stderr,
		status,
	});
	const json = (value) => result(JSON.stringify(value));
	const reject = (stderr) => result("", stderr, 1);
	const uidFor = (kind) => (kind === "grant" ? newGrant : `synthetic-${kind}`);
	const stored = (key, uid = uidFor(key)) => ({
		...structuredClone(approved[key]),
		metadata: {
			...structuredClone(approved[key].metadata),
			uid,
			resourceVersion: "42",
		},
	});
	if (
		[
			"reinstall",
			"foreign-grant",
			"withdraw-fails",
			"foreign-policy",
			"legacy-only",
			"render-rejected",
			"uid-changed-during-render",
			"history-changed-during-render",
			"source-changed-during-render",
		].includes(mode)
	) {
		installed.set("grant", stored("grant", oldGrant));
		for (const key of ["config", "policy", "binding", "role"])
			installed.set(key, stored(key));
		if (mode === "foreign-grant")
			installed.get("grant").metadata.labels["agent-infra.agora.io/role"] =
				"foreign";
		if (mode === "foreign-policy")
			installed.get("policy").metadata.labels["agent-infra.agora.io/role"] =
				"foreign";
	}
	let uidReads = 0;
	let historyReads = 0;
	let probes = 0;
	let renderedChecks = 0;
	const installer = {
		chart,
		renderValues() {
			assert.fail(
				"the legacy source must go through its original workload renderer",
			);
		},
		requireUnchanged() {
			trace.push("source-check");
			if (mode === "untrusted-source")
				throw new Error("RENDERER_SOURCE_CHANGED");
		},
	};
	const io = {
		async prepare() {
			trace.push("load-approved-source");
			return {
				app: "/synthetic/environment",
				work: chart,
				kubeconfig: "/synthetic/verified-context",
				selection,
				installer,
				workload: {
					renderProductionWorkloadCandidate() {
						trace.push("legacy-render");
						assert.fail("the legacy candidate must never run");
					},
					...(mode !== "legacy-only" && {
						async renderSelectedProductionWorkloadCandidate(input) {
							trace.push("render-start");
							await Promise.resolve();
							trace.push("render");
							if (mode === "render-rejected")
								throw Error("RENDERER_SOURCE_REJECTED");
							assert.equal(Object.hasOwn(input, "installer"), false);
							assert.deepEqual(input.selection, selection);
							assert.equal(input.app, "/synthetic/environment");
							assert.equal(input.work, chart);
							assert.equal(input.kubeconfig, "/synthetic/verified-context");
							assert.equal(input.namespaceUid, releaseUid);
							assert.equal(input.serverVersion, "v1.36.1");
							return {
								objects: target,
								requireUnchanged() {
									renderedChecks += 1;
									trace.push("rendered-source-check");
									if (
										(mode === "source-changed-before-grant" &&
											renderedChecks === 2) ||
										mode === "source-changed-during-render" ||
										(mode === "source-changed-after-grant" &&
											renderedChecks === 3)
									)
										throw new Error("RENDERER_SOURCE_CHANGED");
								},
							};
						},
					}),
				},
			};
		},
		async helm(args, env) {
			assert.deepEqual(env, { HELM_DRIVER: "secret" });
			assert.deepEqual(args.slice(0, 2), ["-n", history]);
			if (args[2] === "history") {
				assert.deepEqual(args.slice(2), [
					"history",
					release,
					"--max",
					"256",
					"-o",
					"json",
				]);
				historyReads += 1;
				trace.push("history");
				if (mode === "invalid-history")
					return json([{ status: "pending-upgrade", revision: 9 }]);
				if (
					(mode === "history-changed-during-render" && historyReads === 2) ||
					(mode === "history-changed-after-grant" && historyReads === 4)
				)
					return json([{ status: "deployed", revision: 11 }]);
				return json([
					{ status: "failed", revision: 7 },
					{ status: "deployed", revision: 9 },
				]);
			}
			const revision = args.at(-1);
			assert.deepEqual(args.slice(2), [
				"get",
				"manifest",
				release,
				"--revision",
				revision,
			]);
			trace.push(`manifest-${revision}`);
			assert.ok(["7", "9"].includes(revision));
			return result(
				mode === "invalid-manifest"
					? "unclosed: ["
					: JSON.stringify(retained[revision === "7" ? 0 : 1]),
			);
		},
		async kubectl(args, input) {
			if (args[0] === "--request-timeout=10s") {
				trace.push("probe");
				probes += 1;
				assert.deepEqual(args, [
					"--request-timeout=10s",
					"create",
					"--dry-run=server",
					"-f",
					"-",
					"-o",
					"name",
				]);
				assert.deepEqual(JSON.parse(input), {
					apiVersion: "eci.alibabacloud.com/v1",
					kind: "ImageCache",
					metadata: {
						generateName: "production-cache-probe-",
						labels: { "agent-infra.agora.io/cache-access-probe": "true" },
					},
					spec: {
						images: [`registry.invalid/probe@sha256:${"0".repeat(64)}`],
						imagePullSecrets: ["agent-infra:probe"],
						imageCacheSize: 20,
					},
				});
				const policy = approved.policy.metadata.name;
				const denial = "PRODUCTION_CACHE_NAME_" + revision;
				const probeName =
					mode === "probe-generated-prefix"
						? "production-cache-probe-"
						: "production-cache-probe-x8fmp";
				const serverDenial = (name, binding, message) =>
					'The imagecaches "' +
					probeName +
					'" is invalid: : ' +
					"ValidatingAdmissionPolicy '" +
					name +
					"' with binding '" +
					binding +
					"' denied request: " +
					message;
				if (mode === "probe-not-ready") return result();
				if (mode === "probe-stale")
					return reject(
						serverDenial(policy, policy, "PRODUCTION_CACHE_NAME_other"),
					);
				if (mode === "probe-similar-revision")
					return reject(serverDenial(policy, policy, denial + "0"));
				if (mode === "probe-other-policy")
					return reject(
						serverDenial(policy + "-other", policy + "-other", denial),
					);
				if (mode === "probe-other-binding")
					return reject(serverDenial(policy, policy + "-other", denial));
				if (mode === "probe-warning-with-other-denial")
					return reject(
						"Warning: Validation failed for ValidatingAdmissionPolicy '" +
							policy +
							"' with binding '" +
							policy +
							"': " +
							denial +
							"\n" +
							serverDenial(
								"fixture-policy",
								"fixture-binding",
								"OTHER_FAILURE",
							),
					);
				if (mode === "probe-missing-inputs")
					return reject(
						"Warning: " +
							denial +
							"\n" +
							serverDenial(
								policy,
								policy,
								"PRODUCTION_CACHE_INPUTS_UNAVAILABLE",
							),
					);
				if (mode === "probe-retry" && probes === 1)
					return reject(
						serverDenial(policy, policy, "PRODUCTION_CACHE_NAME_old"),
					);
				return reject(
					"Warning: an unrelated synthetic warning\n" +
						serverDenial(policy, policy, denial) +
						"\n",
				);
			}
			const command = args[0] === "-n" ? args.slice(2) : args;
			const [verb, kind, name] = command;
			if (verb === "get" && kind === "namespace") {
				if (name === release) {
					trace.push("uid");
					uidReads += 1;
					return result(
						(mode === "uid-changed-during-render" && uidReads === 2) ||
							(mode === "uid-changed-before-grant" && uidReads === 3) ||
							(mode === "uid-changed-after-grant" && uidReads === 4)
							? "other-uid"
							: releaseUid,
					);
				}
				if (name === "kube-system") {
					trace.push("cluster-uid");
					return result(
						mode === "foreign-cluster" ? "other-cluster" : clusterUid,
					);
				}
				assert.equal(name, historyNamespace);
				trace.push("history-owner");
				return result(
					mode === "foreign-history"
						? "other-owner"
						: "production-helm-history",
				);
			}
			if (verb === "version") {
				trace.push("server-version");
				return json({ serverVersion: { gitVersion: "v1.36.1" } });
			}
			if (verb === "get") {
				const key = kinds[kind];
				assert.ok(key);
				assert.equal(name, approved[key].metadata.name);
				if (key === "config")
					assert.deepEqual(args.slice(0, 2), ["-n", "agent-infra-deployer"]);
				trace.push(`read-${key}`);
				const found = installed.get(key);
				if (key === "role" && mode === "overbroad-readback" && found) {
					return json({
						...found,
						rules: [
							...found.rules,
							{ apiGroups: ["*"], resources: ["*"], verbs: ["*"] },
						],
					});
				}
				return found ? json(found) : result();
			}
			if (verb === "delete") {
				trace.push(
					installed.get("grant").metadata.uid === oldGrant
						? "withdraw-old"
						: "withdraw-new",
				);
				assert.equal(kind, "--raw");
				assert.equal(
					name,
					"/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/agent-infra-production-release-caches",
				);
				assert.deepEqual(JSON.parse(input).preconditions, {
					uid: installed.get("grant").metadata.uid,
					resourceVersion: "42",
				});
				if (grantResponse === "changed-after-read") {
					installed.get("grant").metadata.uid = "synthetic-replacement";
					installed.get("grant").metadata.resourceVersion = "43";
					return reject("synthetic precondition conflict");
				}
				if (mode === "withdraw-fails") return reject("synthetic conflict");
				installed.delete("grant");
				return result();
			}
			assert.ok(["create", "replace"].includes(verb));
			const object = JSON.parse(input);
			const key = kinds[object.kind];
			assert.ok(key);
			assert.notEqual(object.kind, "ImageCache");
			trace.push(`${verb}-${key}`);
			const existing = installed.get(key);
			assert.equal(verb, existing ? "replace" : "create");
			const expected = existing ? stored(key) : approved[key];
			if (key === "grant") {
				const { annotations, ...metadata } = object.metadata;
				assert.deepEqual({ ...object, metadata }, expected);
				assert.match(
					annotations?.["agent-infra.agora.io/cache-grant-attempt"],
					/^[0-9a-f-]{36}$/u,
				);
				const actual = stored(key);
				actual.metadata.annotations = annotations;
				installed.set(key, actual);
				if (grantResponse === "timeout")
					throw new Error("fixture response timeout");
				if (grantResponse === "failed")
					return reject("fixture response failed");
				if (grantResponse === "truncated") return result("{");
				if (grantResponse === "empty" || grantResponse === "changed-after-read")
					return json({});
				if (grantResponse === "replacement") {
					actual.metadata.uid = "synthetic-replacement";
					actual.metadata.annotations = {
						"agent-infra.agora.io/cache-grant-attempt": "other-attempt",
					};
					return json({});
				}
				return json(actual);
			}
			assert.deepEqual(object, expected);
			installed.set(key, stored(key));
			return json(installed.get(key));
		},
		async delay(ms) {
			assert.equal(ms, 500);
			trace.push("probe-wait");
		},
	};
	return {
		io,
		trace,
		installed,
		lane: {
			release,
			namespace: release,
			helmHistoryNamespace: history,
			cluster: { kubeSystemUid: clusterUid },
		},
	};
}

test("the installer authorizes the target plus every retained revision using the bound source", async (t) => {
	for (const [mode, history] of [
		["new", historyNamespace],
		["new", release],
		["reinstall", historyNamespace],
		["probe-retry", historyNamespace],
		["probe-generated-prefix", historyNamespace],
	]) {
		await t.test(`${mode} / ${history}`, async (subtest) => {
			const fixture = harness(subtest, mode, history);
			const receipt = await installProductionImageCacheAccess(
				fixture.lane,
				fixture.io,
			);
			assert.deepEqual(receipt, {
				revisions: [7, 9],
				caches: Object.keys(approved.config.data).filter(
					(name) => name !== "revision",
				),
				clusterReads: [],
			});
			const prefix = [
				"load-approved-source",
				"source-check",
				"uid",
				"cluster-uid",
				...(history === release ? [] : ["history-owner"]),
				"history",
				"manifest-7",
				"manifest-9",
				"server-version",
				"render-start",
				"render",
				"uid",
				"history",
				"rendered-source-check",
				"read-grant",
			];
			const operations = ["config", "policy", "binding", "role"].flatMap(
				(key) => [
					`read-${key}`,
					`${mode === "reinstall" ? "replace" : "create"}-${key}`,
				],
			);
			assert.deepEqual(fixture.trace, [
				...prefix,
				...(mode === "reinstall" ? ["withdraw-old"] : []),
				...operations,
				...(mode === "probe-retry" ? ["probe", "probe-wait"] : []),
				"probe",
				"read-role",
				"read-config",
				"read-policy",
				"read-binding",
				"uid",
				"history",
				"rendered-source-check",
				"create-grant",
				"uid",
				"history",
				"rendered-source-check",
			]);
		});
	}
});

test("selected candidate failure or drift leaves the existing cache authorization in place", async (t) => {
	for (const [mode, last] of Object.entries({
		"legacy-only": "server-version",
		"render-rejected": "render",
		"uid-changed-during-render": "uid",
		"history-changed-during-render": "history",
		"source-changed-during-render": "rendered-source-check",
	})) {
		await t.test(mode, async (t) => {
			const { lane, io, trace, installed } = harness(t, mode);
			await assert.rejects(installProductionImageCacheAccess(lane, io));
			assert.equal(trace.at(-1), last);
			assert.equal(trace.includes("render-start"), mode !== "legacy-only");
			assert.ok(!trace.includes("legacy-render"));
			assert.ok(
				!trace.some((event) =>
					/^(withdraw|create|replace|probe|read-grant)/u.test(event),
				),
			);
			assert.equal(installed.get("grant").metadata.uid, oldGrant);
		});
	}
});

test("only an exact policy denial and stable state permit the grant to survive", async (t) => {
	const modes = [
		"chart-unapproved",
		"untrusted-source",
		"foreign-cluster",
		"foreign-history",
		"invalid-history",
		"invalid-manifest",
		"foreign-grant",
		"withdraw-fails",
		"foreign-policy",
		"probe-not-ready",
		"probe-stale",
		"probe-similar-revision",
		"probe-other-policy",
		"probe-other-binding",
		"probe-warning-with-other-denial",
		"probe-missing-inputs",
		"overbroad-readback",
		"uid-changed-before-grant",
		"uid-changed-after-grant",
		"history-changed-after-grant",
		"source-changed-before-grant",
		"source-changed-after-grant",
	];
	for (const mode of modes) {
		await t.test(mode, async (subtest) => {
			const fixture = harness(subtest, mode);
			await assert.rejects(
				installProductionImageCacheAccess(fixture.lane, fixture.io),
				/(?:RUNNER_CACHE|RENDERER_SOURCE)_/u,
			);
			const late = mode.endsWith("-after-grant");
			assert.equal(fixture.trace.includes("create-grant"), late);
			assert.equal(fixture.trace.includes("withdraw-new"), late);
			if (late) assert.equal(fixture.trace.at(-1), "withdraw-new");
			if (mode.startsWith("probe-"))
				assert.equal(
					fixture.trace.filter((item) => item === "probe").length,
					20,
				);
			if (mode === "foreign-grant")
				assert.ok(!fixture.trace.includes("withdraw-old"));
			if (mode === "withdraw-fails")
				assert.equal(fixture.trace.at(-1), "withdraw-old");
			if (mode === "foreign-policy")
				assert.ok(
					fixture.trace.includes("withdraw-old") &&
						!fixture.trace.includes("replace-policy"),
				);
		});
	}
});

test("reconciles lost grant responses with a named read and exact delete preconditions", async (t) => {
	for (const mode of [
		"uid-changed-after-grant",
		"history-changed-after-grant",
		"source-changed-after-grant",
	]) {
		for (const response of ["timeout", "failed", "truncated", "empty"]) {
			await t.test(`${mode} / ${response}`, async (subtest) => {
				const fixture = harness(subtest, mode, historyNamespace, response);
				await assert.rejects(
					installProductionImageCacheAccess(fixture.lane, fixture.io),
					/(?:RUNNER_CACHE|RENDERER_SOURCE)_/u,
				);
				assert.equal(
					fixture.installed.has("grant"),
					false,
					"the uncertain grant must be withdrawn",
				);
				const create = fixture.trace.lastIndexOf("create-grant");
				assert.equal(
					fixture.trace.filter((event) => event === "create-grant").length,
					1,
				);
				assert.equal(fixture.trace[create + 1], "read-grant");
				assert.equal(fixture.trace.at(-1), "withdraw-new");
			});
		}
	}
});

test("a named read cannot link another attempt's replacement to this grant", async (t) => {
	const fixture = harness(
		t,
		"uid-changed-after-grant",
		historyNamespace,
		"replacement",
	);
	await assert.rejects(
		installProductionImageCacheAccess(fixture.lane, fixture.io),
		/RUNNER_CACHE_/u,
	);
	assert.equal(
		fixture.installed.get("grant").metadata.uid,
		"synthetic-replacement",
	);
	assert.deepEqual(fixture.trace.slice(-2), ["create-grant", "read-grant"]);
	assert.equal(fixture.trace.includes("withdraw-new"), false);
});

test("delete preconditions preserve a same-name replacement after the recovery read", async (t) => {
	const fixture = harness(
		t,
		"uid-changed-after-grant",
		historyNamespace,
		"changed-after-read",
	);
	await assert.rejects(
		installProductionImageCacheAccess(fixture.lane, fixture.io),
		/RUNNER_CACHE_/u,
	);
	assert.equal(
		fixture.installed.get("grant").metadata.uid,
		"synthetic-replacement",
	);
	assert.ok(fixture.trace.includes("read-grant"));
	assert.equal(fixture.trace.at(-1), "withdraw-new");
});
