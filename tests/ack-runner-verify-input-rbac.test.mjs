import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { verifyInputRbac } from "../deploy/ack/runners/verify-input-rbac.ts";

const auth = "authorization.k8s.io/v1";
const secret = "SYNTHETIC_UNSAFE_DIAGNOSTIC";
const args = [
	"--workload-read",
	"--helm-history",
	"--release-workloads",
	"--release-secrets",
	"release.json",
	"--release-caches",
	"caches.json",
];
const summaries = [
	"Dedicated executor Secret input permissions verified",
	"Dedicated executor workload reads verified",
	"Dedicated executor Helm history permissions verified",
	"Dedicated executor release workload permissions verified",
	"Dedicated executor release Secret permissions verified",
	"Dedicated production cache permissions verified",
];
const release = {
	namespace: "agent-infra",
	release: "agent-infra",
	registryRead: "registry-test",
	chartSecrets: [
		{ name: "synthetic-a", keep: true },
		{ name: "synthetic-b", keep: false },
	],
};
const cacheNames = [
	"agent-infra-cache-" + "a".repeat(20),
	"agent-infra-cache-" + "b".repeat(20),
];
const receipt = {
	caches: cacheNames,
	clusterReads: [
		{
			apiGroups: ["rbac.authorization.k8s.io"],
			resources: ["clusterroles"],
			resourceNames: ["synthetic-role"],
		},
	],
};
function scenario(change = {}) {
	const completed = [];
	const reviews = [];
	const calls = [];
	const cacheSet = {
		apiGroups: ["eci.alibabacloud.com"],
		resources: ["imagecaches"],
		verbs: ["get", "delete"],
		resourceNames: [...cacheNames],
	};
	const io = {
		readReceipt(path) {
			calls.push(path);
			assert.ok(path === "release.json" || path === "caches.json");
			return JSON.stringify(
				change[path] ?? (path === "release.json" ? release : receipt),
			);
		},
		report(line) {
			completed.push(line);
		},
		kubectl(command, body) {
			if (!calls.length) {
				assert.deepEqual(command, ["auth", "whoami", "-o", "json"]);
				assert.equal(body, undefined);
				calls.push("identity");
				return JSON.stringify({
					kind: "SelfSubjectReview",
					apiVersion: change.identityVersion ?? "authentication.k8s.io/v1",
					status: {
						userInfo: {
							username:
								change.user ??
								"system:serviceaccount:agent-infra-deployer:production-deployer",
							extra: { credential: [secret] },
						},
					},
				});
			}
			const request = JSON.parse(body);
			const { kind, apiVersion, spec } = request;
			assert.equal(apiVersion, auth);
			assert.deepEqual(command, [
				"create",
				"--raw",
				`/apis/${auth}/${kind.toLowerCase()}s`,
				"-f",
				"-",
			]);
			if (kind === "SelfSubjectRulesReview") {
				calls.push("rules");
				assert.deepEqual(spec, { namespace: "agent-infra" });
				const status = {
					incomplete: false,
					resourceRules: [cacheSet],
					nonResourceRules: [],
				};
				return JSON.stringify({
					kind,
					apiVersion,
					spec: {},
					status: change.rules ? change.rules(status) : status,
				});
			}
			calls.push("access");
			assert.equal(kind, "SelfSubjectAccessReview");
			const attributes = spec.resourceAttributes;
			assert.equal(Object.keys(spec).length, 1);
			const allowed = expected(attributes);
			reviews.push({ access: attributes, expected: allowed });
			const native = Object.fromEntries(
				Object.entries(attributes).filter(([, value]) => value !== ""),
			);
			const reply = {
				kind,
				apiVersion,
				spec: { resourceAttributes: native },
				status: { allowed },
			};
			return JSON.stringify(
				change.access ? change.access(reply, attributes) : reply,
			);
		},
	};
	return { io, completed, reviews, calls };
}

// Independent synthetic authorization oracle. Probe order and multiplicity use the original digest.
function expected({ namespace, verb, group, resource, name, subresource }) {
	if (namespace === "agent-infra-deployer") {
		if (verb === "get")
			return [
				"production-deployer",
				"production-secret-baseline",
				"production-preflight-results",
			].includes(name);
		return (
			verb === "patch" &&
			["production-secret-baseline", "production-preflight-results"].includes(
				name,
			)
		);
	}
	if (namespace === "agent-infra-helm-history")
		return ["get", "list", "create", "update", "delete"].includes(verb);
	if (namespace === "default" || namespace === "kube-system") return false;
	if (resource === "namespaces")
		return verb === "get" && ["agent-infra", "kube-system"].includes(name);
	if (resource === "validatingadmissionpolicies")
		return name === "agent-infra-session-image-cache" && verb === "get";
	if (resource === "imagecaches") {
		return (
			!subresource &&
			(["list", "create"].includes(verb) ||
				(cacheNames.includes(name) && ["get", "delete"].includes(verb)))
		);
	}
	if (resource === "clusterroles")
		return (
			group === "rbac.authorization.k8s.io" &&
			name === "synthetic-role" &&
			verb === "get"
		);
	if (resource === "persistentvolumeclaims")
		return verb === "get" && name === "agent-infra-minio";
	if (resource === "services")
		return (
			verb === "create" ||
			(verb === "delete" && name === "agent-infra-template-publication") ||
			(verb === "get" && !["unrelated-service", undefined].includes(name))
		);
	if (resource === "secrets")
		return (
			verb === "create" ||
			(name === "registry-test" && verb === "get") ||
			(name === "synthetic-a" && ["get", "patch"].includes(verb)) ||
			(name === "synthetic-b" && ["get", "patch", "delete"].includes(verb))
		);
	if (resource === "replicasets" || resource === "ingresses")
		return verb === "list";
	if (resource === "pods" || resource === "jobs") {
		return (
			!subresource &&
			(verb === "create" ||
				(verb === "list" && !name) ||
				(name !== "unrelated-workload" &&
					name !== undefined &&
					["get", "list", "watch", "delete"].includes(verb)))
		);
	}
	return (
		["deployments", "statefulsets"].includes(resource) &&
		["get", "patch"].includes(verb) &&
		name !== "unrelated-workload"
	);
}

test("keeps all 203 original probes, scopes, expectations and success messages", () => {
	const h = scenario();
	verifyInputRbac(args, h.io);
	assert.deepEqual(h.completed, summaries);
	assert.equal(h.reviews.length, 203);
	assert.equal(h.reviews.filter((result) => result.expected).length, 72);
	assert.equal(
		createHash("sha256").update(JSON.stringify(h.reviews)).digest("hex"),
		"1f1694d6b5beeb0ba7cc01d5416e79e86324da459af74d14f5f2ccf8053769e1",
	);
	assert.deepEqual(
		h.calls.filter((call) => call !== "access"),
		["identity", "release.json", "caches.json", "rules"],
	);
});

test("retains kubectl whoami version fallbacks and explicit denials", () => {
	for (const version of ["v1beta1", "v1alpha1"]) {
		const h = scenario({
			identityVersion: "authentication.k8s.io/" + version,
			access(reply) {
				reply.status.denied = !reply.status.allowed;
				return reply;
			},
		});
		verifyInputRbac([], h.io);
		assert.deepEqual(h.completed, summaries.slice(0, 1));
		assert.equal(h.reviews.length, 11);
	}
});

test("rejects unknown, conflicting or wrong self-review evidence at its original position", async (t) => {
	const fail = (mutate) => (reply, attributes) =>
		mutate(reply, attributes) ?? reply;
	for (const [label, change, section] of [
		["wrong-user", { user: secret }, 0],
		[
			"command",
			{
				access: fail(() => {
					throw Error(secret);
				}),
			},
			0,
		],
		[
			"get",
			{
				access: fail((reply) => {
					reply.status.allowed = false;
				}),
			},
			0,
		],
		[
			"watch",
			{
				access: fail((reply, { verb }) => {
					if (verb === "watch") reply.status.allowed = true;
				}),
			},
			1,
		],
		[
			"exec",
			{
				access: fail((reply, { subresource }) => {
					if (subresource === "exec") reply.status.allowed = true;
				}),
			},
			3,
		],
		[
			"eval",
			{
				access: fail((reply) => {
					reply.status.evaluationError = secret;
				}),
			},
			0,
		],
		[
			"missing-allowed",
			{
				access: fail((reply) => {
					delete reply.status.allowed;
				}),
			},
			0,
		],
		[
			"conflict",
			{
				access: fail((reply) => {
					reply.status.denied = true;
				}),
			},
			0,
		],
		[
			"unknown-denied",
			{
				access: fail((reply) => {
					reply.status.denied = "false";
				}),
			},
			0,
		],
		[
			"conditional",
			{
				access: fail((reply) => {
					reply.status.conditionalDecision = {};
				}),
			},
			0,
		],
		[
			"different-name",
			{
				access: fail((reply) => {
					reply.spec.resourceAttributes.name = secret;
				}),
			},
			0,
		],
		[
			"different-kind",
			{
				access: fail((reply) => {
					reply.kind = "SubjectAccessReview";
				}),
			},
			0,
		],
	]) {
		await t.test(label, () => {
			const h = scenario(change);
			assert.throws(
				() => verifyInputRbac(args, h.io),
				(error) =>
					error instanceof Error &&
					/^RUNNER_INPUT_RBAC_[A-Z_]+$/u.test(error.message) &&
					!String(error).includes(secret),
			);
			assert.deepEqual(h.completed, summaries.slice(0, section));
			if (label === "wrong-user") assert.deepEqual(h.calls, ["identity"]);
			if (section === 0 && label !== "wrong-user")
				assert.equal(h.calls.length, 2);
		});
	}
});

test("rejects incomplete, malformed, wild or mismatched named cache rules before more reviews", async (t) => {
	for (const [label, modify] of [
		["cache-missing", (status) => status.resourceRules[0].resourceNames.pop()],
		[
			"cache-extra",
			(status) => status.resourceRules[0].resourceNames.push("unknown"),
		],
		[
			"cache-wild",
			(status) => {
				delete status.resourceRules[0].resourceNames;
			},
		],
		[
			"cache-names",
			(status) => {
				status.resourceRules[0].resourceNames = [];
			},
		],
		[
			"cache-incomplete",
			(status) => {
				status.incomplete = true;
			},
		],
		[
			"missing-completeness",
			(status) => {
				delete status.incomplete;
			},
		],
		[
			"rules-error",
			(status) => {
				status.evaluationError = secret;
			},
		],
		[
			"wild-group",
			(status) => {
				status.resourceRules[0].apiGroups = ["*"];
			},
		],
		[
			"wild-resource",
			(status) => {
				status.resourceRules[0].resources = ["*"];
			},
		],
		[
			"wild-verb",
			(status) => {
				status.resourceRules[0].verbs = ["*"];
			},
		],
		[
			"bad-shape",
			(status) => {
				status.resourceRules.push({ apiGroups: "wrong" });
			},
		],
	]) {
		await t.test(label, () => {
			const h = scenario({
				rules: (status) => {
					modify(status);
					return status;
				},
			});
			assert.throws(() => verifyInputRbac(args, h.io), {
				message: "RUNNER_INPUT_RBAC_CACHE_RULES_UNVERIFIED",
			});
			assert.deepEqual(h.completed, summaries.slice(0, 5));
			assert.equal(h.calls.at(-1), "rules");
		});
	}
});

test("invalid receipts cannot expand the original query scope", () => {
	for (const [file, data] of [
		[
			"release.json",
			{ ...release, chartSecrets: [{ name: "bad/name", keep: true }] },
		],
		[
			"release.json",
			{ ...release, chartSecrets: [{ name: "synthetic-a", keep: "false" }] },
		],
		["caches.json", { ...receipt, caches: [cacheNames[0], cacheNames[0]] }],
		[
			"caches.json",
			{
				...receipt,
				clusterReads: [{ ...receipt.clusterReads[0], resources: ["*"] }],
			},
		],
		[
			"caches.json",
			{
				...receipt,
				clusterReads: [{ ...receipt.clusterReads[0], resources: ["secrets"] }],
			},
		],
	]) {
		const h = scenario({ [file]: data });
		assert.throws(() => verifyInputRbac(args, h.io), {
			message: "RUNNER_INPUT_RBAC_RECEIPT_INVALID",
		});
		assert.equal(h.calls.at(-1), file);
	}
	const h = scenario();
	assert.throws(() => verifyInputRbac(["--release-caches"], h.io), {
		message: "RUNNER_INPUT_RBAC_ARGUMENTS_INVALID",
	});
	assert.deepEqual(h.calls, []);
});
