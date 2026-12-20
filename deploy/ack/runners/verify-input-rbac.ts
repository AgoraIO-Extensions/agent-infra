import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { kinds } from "./production-workload-policy.ts";

const ns = "agent-infra-deployer";
const account = "production-deployer";
const production = "agent-infra";
const apiVersion = "authorization.k8s.io/v1";
const identityVersions = new Set(["authentication.k8s.io/v1", "authentication.k8s.io/v1beta1", "authentication.k8s.io/v1alpha1"]);
const invalidArgs = "RUNNER_INPUT_RBAC_ARGUMENTS_INVALID";
const invalidReceipt = "RUNNER_INPUT_RBAC_RECEIPT_INVALID";
const invalidAccess = "RUNNER_INPUT_RBAC_ACCESS_UNVERIFIED";
const invalidCacheRules = "RUNNER_INPUT_RBAC_CACHE_RULES_UNVERIFIED";
const identityMismatch = "RUNNER_INPUT_RBAC_IDENTITY_UNVERIFIED";
const rbac = "rbac.authorization.k8s.io";
const admission = "admissionregistration.k8s.io";
const clusterResources: Record<string, readonly string[]> = {
	[rbac]: ["clusterroles", "clusterrolebindings"],
	[admission]: ["mutatingadmissionpolicies", "mutatingadmissionpolicybindings",
		"validatingadmissionpolicies", "validatingadmissionpolicybindings"],
};

type Attributes = {
	namespace?: string;
	verb: string;
	group: string;
	resource: string;
	name?: string;
	subresource?: string;
};
type Client = {
	/** Bound to the verified production context, without additional users or impersonation. */
	kubectl(args: string[], input?: string): string;
	readReceipt(path: string): string;
	report(message: string): void;
};

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(read: () => string, error: string) {
	try {
		const parsed: unknown = JSON.parse(read());
		assert(isObject(parsed));
		return parsed;
	} catch {
		throw new Error(error);
	}
}

function options(args: readonly string[]) {
	const switches = new Map<string, string>();
	for (let at = 0; at < args.length; at += 1) {
		const flag = args[at];
		assert(!switches.has(flag), invalidArgs);
		if (flag === "--release-secrets" || flag === "--release-caches") {
			const path = args[++at];
			assert(path && !path.startsWith("--"), invalidArgs);
			switches.set(flag, path);
		} else {
			assert(["--workload-read", "--helm-history", "--release-workloads"].includes(flag), invalidArgs);
			switches.set(flag, "");
		}
	}
	return switches;
}

function reviewResult(io: Client, kind: string, spec: object, error: string) {
	const args = ["create", "--raw", `/apis/${apiVersion}/${kind.toLowerCase()}s`, "-f", "-"];
	const result = object(() => io.kubectl(args, JSON.stringify({ apiVersion, kind, spec })), error);
	assert(result.apiVersion === apiVersion && result.kind === kind && isObject(result.status) &&
		(result.status.evaluationError === undefined || result.status.evaluationError === ""), error);
	return { status: result.status, spec: result.spec };
}

function resourceName(value: unknown): value is string {
	return typeof value === "string" && value.length <= 253 && value === value.trim() &&
		value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label));
}

function releaseSecrets(io: Client, file: string) {
	const { namespace, release, chartSecrets, registryRead } = object(() => io.readReceipt(file), invalidReceipt);
	assert(namespace === production && release === production && resourceName(registryRead) &&
		Array.isArray(chartSecrets) && chartSecrets.length > 0, invalidReceipt);
	const seen = new Set([registryRead]);
	const secrets = chartSecrets.map((item: unknown) => {
		assert(isObject(item) && resourceName(item.name) && typeof item.keep === "boolean" &&
			!seen.has(item.name), invalidReceipt);
		seen.add(item.name);
		return { name: item.name, keep: item.keep };
	});
	return { namespace, chartSecrets: secrets, registryRead };
}

function cacheReceipt(io: Client, file: string) {
	const { caches, clusterReads } = object(() => io.readReceipt(file), invalidReceipt);
	assert(Array.isArray(caches) && caches.length > 0 && caches.every(name => typeof name === "string" &&
		name.length === 38 && /^agent-infra-cache-[0-9a-f]{20}$/u.test(name)) &&
		new Set(caches).size === caches.length && Array.isArray(clusterReads), invalidReceipt);
	const reads = clusterReads.map((item: unknown) => {
		assert(isObject(item) && Array.isArray(item.apiGroups) && item.apiGroups.length === 1 &&
			Array.isArray(item.resources) && item.resources.length === 1 && Array.isArray(item.resourceNames) &&
			item.resourceNames.length > 0 && item.resourceNames.every(resourceName) &&
			(item.verbs === undefined || isDeepStrictEqual(item.verbs, ["get"])), invalidReceipt);
		const [group] = item.apiGroups;
		const [resource] = item.resources;
		assert(typeof group === "string" && typeof resource === "string" && Object.hasOwn(clusterResources, group) &&
			clusterResources[group].includes(resource), invalidReceipt);
		return { group, resource, names: item.resourceNames as string[] };
	});
	return { caches: caches as string[], reads };
}

function ruleTokens(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(token => typeof token === "string");
}

function cacheRules(io: Client) {
	const kind = "SelfSubjectRulesReview";
	const { status, spec } = reviewResult(io, kind, { namespace: production }, invalidCacheRules);
	// Kubernetes returns status with an empty spec. An echoed namespace, if present, must match.
	assert((spec === undefined || isDeepStrictEqual(spec, {}) || isDeepStrictEqual(spec, { namespace: production })) &&
		status.incomplete === false && Array.isArray(status.resourceRules), invalidCacheRules);
	return status.resourceRules.map((rule: unknown) => {
		assert(isObject(rule), invalidCacheRules);
		const { apiGroups, resources, verbs, resourceNames = [] } = rule;
		assert(ruleTokens(apiGroups) && apiGroups.length && ruleTokens(resources) && resources.length &&
			ruleTokens(verbs) && verbs.length && ruleTokens(resourceNames), invalidCacheRules);
		return { apiGroups, resources, verbs, resourceNames };
	});
}

/** Verify the bound executor's own inputs without reading or changing the reviewed resources. */
export function verifyInputRbac(args: readonly string[], io: Client): void {
	const flags = options(args);
	const identity = object(() => io.kubectl(["auth", "whoami", "-o", "json"]), identityMismatch);
	assert(identity.kind === "SelfSubjectReview" && typeof identity.apiVersion === "string" &&
		identityVersions.has(identity.apiVersion) &&
		isObject(identity.status) && isObject(identity.status.userInfo) &&
		identity.status.userInfo.username === `system:serviceaccount:${ns}:${account}`, identityMismatch);

	function review(access: Attributes, expected: boolean) {
		const { status, spec } = reviewResult(io, "SelfSubjectAccessReview", { resourceAttributes: access }, invalidAccess);
		// Core-group and other absent optional fields use JSON omitempty in the response.
		const scope = Object.fromEntries(Object.entries(access).filter(([, value]) => value !== "" && value !== undefined));
		const echoed = isObject(spec) && isObject(spec.resourceAttributes) &&
			Object.fromEntries(Object.entries(spec.resourceAttributes).filter(([key, value]) => key !== "group" || value !== ""));
		assert(isObject(spec) && Object.keys(spec).length === 1 && isDeepStrictEqual(echoed, scope) &&
			status.allowed === expected && (status.denied === undefined || typeof status.denied === "boolean") &&
			!(expected && status.denied) && status.conditionalDecision === undefined, invalidAccess);
	}

	for (const [namespace, verb, name, expected] of [
		[ns, "get", account, true],
		[ns, "get", "production-secret-baseline", true],
		[ns, "patch", "production-secret-baseline", true],
		[ns, "get", "production-preflight-results", true],
		[ns, "patch", "production-preflight-results", true],
		[ns, "delete", "production-preflight-results", false],
		[ns, "patch", account, false],
		[ns, "get", "unrelated-input", false],
		[ns, "list", undefined, false],
		[ns, "create", undefined, false],
		["kube-system", "get", "unrelated-input", false],
	] as const) {
		review({ namespace, verb, group: "", resource: "secrets", name }, expected);
	}
	io.report("Dedicated executor Secret input permissions verified");

	if (flags.has("--workload-read")) {
		for (const name of ["agent-infra", "kube-system"]) review({ verb: "get", group: "", resource: "namespaces", name }, true);
		review({ verb: "get", group: "", resource: "namespaces", name: "default" }, false);
		const policy = { group: "admissionregistration.k8s.io", resource: "validatingadmissionpolicies" };
		review({ ...policy, verb: "get", name: "agent-infra-session-image-cache" }, true);
		review({ ...policy, verb: "get", name: "unrelated-policy" }, false);
		review({ ...policy, verb: "list" }, false);
		for (const [group, resource] of [["", "pods"], ["networking.k8s.io", "ingresses"]]) {
			review({ namespace: "agent-infra", verb: "list", group, resource }, true);
			review({ namespace: "default", verb: "list", group, resource }, false);
		}
		review({ namespace: "agent-infra", verb: "get", group: "apps", resource: "deployments", name: "agent-infra-api" }, true);
		review({ namespace: "agent-infra", verb: "get", group: "apps", resource: "deployments", name: "unrelated-workload" }, false);
		review({ namespace: "agent-infra", verb: "get", group: "", resource: "secrets", name: "unrelated-workload" }, false);
		review({ namespace: "agent-infra", verb: "list", group: "", resource: "secrets" }, false);
		const claim = { namespace: "agent-infra", group: "", resource: "persistentvolumeclaims" };
		review({ ...claim, verb: "get", name: "agent-infra-minio" }, true);
		review({ ...claim, verb: "get", name: "unrelated-volume" }, false);
		review({ ...claim, namespace: "default", verb: "get", name: "agent-infra-minio" }, false);
		for (const verb of ["list", "watch", "create", "deletecollection"]) review({ ...claim, verb }, false);
		for (const verb of ["patch", "update", "delete"]) review({ ...claim, verb, name: "agent-infra-minio" }, false);
		const service = { namespace: "agent-infra", group: "", resource: "services" };
		for (const name of [
			"agent-infra-api", "agent-infra-directory", "enterprise-directory-sync", "agent-infra-postgres",
			"agent-infra-minio", "agent-infra-web", "agent-infra-worker-internal",
			"agent-infra-worker-connection-install", "agent-infra-platform-worker-native-metadata",
		]) {
			review({ ...service, verb: "get", name }, true);
			for (const verb of ["patch", "update", "delete"]) review({ ...service, verb, name }, false);
		}
		review({ ...service, verb: "get", name: "unrelated-service" }, false);
		review({ ...service, namespace: "default", verb: "get", name: "agent-infra-web" }, false);
		for (const verb of ["list", "watch", "deletecollection"]) review({ ...service, verb }, false);
		io.report("Dedicated executor workload reads verified");
	}

	if (flags.has("--helm-history")) {
		const history = { namespace: "agent-infra-helm-history", group: "", resource: "secrets" };
		for (const verb of ["get", "list", "create", "update", "delete"]) review({ ...history, verb }, true);
		for (const verb of ["watch", "patch", "deletecollection"]) review({ ...history, verb }, false);
		for (const namespace of ["agent-infra", "default"]) review({ ...history, namespace, verb: "list" }, false);
		review({ ...history, namespace: "agent-infra", verb: "get", name: "sh.helm.release.v1.agent-infra.v1" }, false);
		io.report("Dedicated executor Helm history permissions verified");
	}

	if (flags.has("--release-workloads")) {
		for (const [kind, { group, resource, names }] of Object.entries(kinds)) {
			const hook = kind === "Job" || kind === "Pod";
			const base = { namespace: "agent-infra", group, resource };
			review({ ...base, verb: "create" }, hook);
			for (const name of names) {
				for (const verb of hook ? ["get", "list", "watch", "delete"] : ["get", "patch"]) review({ ...base, verb, name }, true);
				for (const verb of hook ? ["update", "patch"] : ["update", "delete"]) review({ ...base, verb, name }, false);
				review({ ...base, namespace: "kube-system", verb: hook ? "delete" : "patch", name }, false);
			}
			review({ ...base, verb: hook ? "delete" : "patch", name: "unrelated-workload" }, false);
		}
		review({ namespace: "agent-infra", group: "apps", resource: "replicasets", verb: "list" }, true);
		review({ namespace: "agent-infra", group: "", resource: "pods", subresource: "exec", verb: "create" }, false);
		const service = { namespace: "agent-infra", group: "", resource: "services" };
		const name = "agent-infra-template-publication";
		review({ ...service, verb: "create" }, true);
		review({ ...service, namespace: "default", verb: "create" }, false);
		for (const verb of ["get", "delete"]) {
			review({ ...service, verb, name }, true);
			review({ ...service, verb, name: "unrelated-service" }, false);
			review({ ...service, namespace: "default", verb, name }, false);
		}
		for (const verb of ["patch", "update"]) review({ ...service, verb, name }, false);
		io.report("Dedicated executor release workload permissions verified");
	}

	if (flags.has("--release-secrets")) {
		const { namespace, chartSecrets, registryRead } = releaseSecrets(io, flags.get("--release-secrets")!);
		const base = { namespace, group: "", resource: "secrets" };
		for (const { name, keep } of chartSecrets) {
			for (const verb of ["get", "patch"]) review({ ...base, name, verb }, true);
			review({ ...base, name, verb: "delete" }, !keep);
		}
		review({ ...base, name: registryRead, verb: "get" }, true);
		for (const verb of ["update", "patch", "delete"]) review({ ...base, name: registryRead, verb }, false);
		review({ ...base, verb: "create" }, true);
		for (const verb of ["list", "watch", "deletecollection"]) review({ ...base, verb }, false);
		for (const verb of ["get", "patch", "delete"]) review({ ...base, name: "unrelated-input", verb }, false);
		review({ ...base, namespace: "default", name: chartSecrets[0].name, verb: "get" }, false);
		io.report("Dedicated executor release Secret permissions verified");
	}

	// Live evaluator takes the exact names emitted by the operator's production-caches installation.
	if (flags.has("--release-caches")) {
		const { caches, reads } = cacheReceipt(io, flags.get("--release-caches")!);
		const base = { group: "eci.alibabacloud.com", resource: "imagecaches" };
		for (const verb of ["list", "create"]) review({ ...base, verb }, true);
		for (const verb of ["watch", "deletecollection", "update", "patch"]) review({ ...base, verb }, false);
		// A SelfSubjectRulesReview returns the whole finite resourceNames list in one round trip.
		const rules = cacheRules(io);
		for (const verb of ["get", "delete"]) {
			const rows = rules.filter(rule =>
				(rule.apiGroups.includes(base.group) || rule.apiGroups.includes("*")) &&
				(rule.resources.includes(base.resource) || rule.resources.includes("*")) &&
				(rule.verbs.includes(verb) || rule.verbs.includes("*")));
			assert(rows.every(rule => rule.resourceNames.length > 0 && !rule.apiGroups.includes("*") &&
				!rule.resources.includes("*") && !rule.verbs.includes("*")) &&
				isDeepStrictEqual([...new Set(rows.flatMap(rule => rule.resourceNames))].sort(), [...caches].sort()), invalidCacheRules);
			review({ ...base, verb, name: caches[0] }, true);
			review({ ...base, verb, name: "unrelated-cache" }, false);
		}
		for (const verb of ["get", "update", "patch"]) review({ ...base, verb, subresource: "status", name: caches[0] }, false);
		for (const { group, resource, names } of reads) {
			for (const name of names) {
				review({ group, resource, verb: "get", name }, true);
				for (const verb of ["patch", "update", "delete"]) review({ group, resource, verb, name }, false);
			}
			for (const verb of ["list", "create"]) review({ group, resource, verb }, false);
		}
		review({ group: "", resource: "secrets", namespace: "agent-infra", verb: "list" }, false);
		io.report("Dedicated production cache permissions verified");
	}
}

if (import.meta.main) {
	try {
		const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
		assert(kubeconfig, invalidArgs);
		verifyInputRbac(process.argv.slice(2), {
			kubectl: (args, input) => execFileSync("kubectl", [
				"--kubeconfig", kubeconfig, "--request-timeout=15s", ...args,
			], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 20_000 }),
			readReceipt: path => readFileSync(path, "utf8"),
			report: message => console.log(message),
		});
	} catch (error) {
		const message = error instanceof Error && /^RUNNER_INPUT_RBAC_[A-Z_]+$/u.test(error.message)
			? error.message : "RUNNER_INPUT_RBAC_FAILED";
		console.error(message);
		process.exitCode = 1;
	}
}
