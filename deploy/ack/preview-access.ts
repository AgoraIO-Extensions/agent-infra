import { spawnSync } from "node:child_process";
import type { PreviewSlot } from "./preview-slot.ts";

type Attributes = { group: string; resource: string; verb: string; name?: string; namespace?: string; subresource?: string };
type Outcome = "allowed" | "denied" | "error";
type Check = [scope: string, attributes: Attributes, expected: Exclude<Outcome, "error">];

const production = "agent-infra";
const control = "agent-infra-preview-control";
const credentials = "agent-infra-deployer";
export const previewDeployments = ["agent-infra-api", "agent-infra-worker", "agent-infra-web", "agent-infra-directory"];
function accessChecks(id: PreviewSlot, slot: string, present: boolean) {
	const controlAccess = id === "p1" ? "allowed" : "denied";
	const workloadAccess = present ? controlAccess : "denied";
	const checks: Check[] = [];
	for (const [resource, name] of [...previewDeployments.map(name => ["deployments", name]), ["statefulsets", "agent-infra-postgres"]]) {
		for (const [scope, namespace, expectation] of [
			["slot", slot, workloadAccess], ["production", production, "denied"], ["system", "kube-system", "denied"],
		] as const) {
			for (const verb of scope === "slot" && id === "p1" ? ["patch"] : ["patch", "update", "delete"]) {
				checks.push([scope, { namespace, group: "apps", resource, name, verb }, expectation]);
			}
		}
	}
	checks.push(
		["slot", { group: "", resource: "namespaces", name: slot, verb: "get" }, "allowed"],
		["slot-backup", { namespace: control, group: "", resource: "secrets", name: id + "-certificate-backup", verb: "get" }, controlAccess],
		["slot-backup", { namespace: control, group: "", resource: "secrets", name: id + "-certificate-backup", verb: "update" }, controlAccess],
		["other-backup", { namespace: control, group: "", resource: "secrets", name: "unrelated-input", verb: "update" }, "denied"],
		["slot-input", { namespace: control, group: "", resource: "secrets", name: id + "-deploy-input", verb: "get" }, controlAccess],
		["slot-input", { namespace: control, group: "", resource: "secrets", name: id + "-deploy-input", verb: "patch" }, "denied"],
		["repository-credentials", { namespace: control, group: "", resource: "secrets", name: id + "-input-source", verb: "get" }, "denied"],
		["control", { namespace: control, group: "", resource: "secrets", verb: "list" }, "denied"],
		["production", { namespace: production, group: "", resource: "secrets", verb: "create" }, "denied"],
		["production-credentials", { namespace: credentials, group: "", resource: "secrets", name: "production-deployer", verb: "get" }, "denied"],
		["production-credentials", { namespace: credentials, group: "", resource: "secrets", name: "production-secret-baseline", verb: "get" }, "denied"],
		["production-credentials", { namespace: credentials, group: "", resource: "secrets", verb: "list" }, "denied"],
		["production-credentials", { namespace: credentials, group: "", resource: "secrets", verb: "watch" }, "denied"],
		["production-authority", { namespace: credentials, group: "", resource: "serviceaccounts", name: "production-deployer", verb: "impersonate" }, "denied"],
		["production-authority", { namespace: credentials, group: "", resource: "serviceaccounts", name: "production-deployer", subresource: "token", verb: "create" }, "denied"],
		["cluster", { group: "", resource: "namespaces", name: production, verb: "delete" }, "denied"],
		["cluster", { group: "", resource: "nodes", verb: "patch" }, "denied"],
		["cluster", { group: "rbac.authorization.k8s.io", resource: "clusterrolebindings", verb: "create" }, "denied"],
	);

	return checks;
}

export function reviewPreviewAccess(config: string, env: NodeJS.ProcessEnv, id: PreviewSlot = "p1") {
	const slot = "agent-infra-preview-" + id;
	const repository = env.GITHUB_REPOSITORY, ownerId = env.GITHUB_REPOSITORY_OWNER_ID, repositoryId = env.GITHUB_REPOSITORY_ID;
	const executorSha = env.GITHUB_SHA, runId = env.GITHUB_RUN_ID, attempt = env.GITHUB_RUN_ATTEMPT;
	const positiveInteger = /^[1-9]\d{0,19}$/u;
	if (repository !== "AgoraIO-Extensions/agent-infra" || !ownerId || !positiveInteger.test(ownerId) ||
		!repositoryId || !positiveInteger.test(repositoryId) || !executorSha || !/^[a-f0-9]{40}$/u.test(executorSha) ||
		!runId || !positiveInteger.test(runId) || !attempt || !positiveInteger.test(attempt))
		throw new Error("PREVIEW_ACCESS_RUN_INVALID");
	const [owner, repo] = repository.split("/");
	const username = "github:repo:" + owner + "@" + ownerId + "/" + repo + "@" + repositoryId + ":environment:preview";

	// The API server computes reviews for the current user. No arbitrary command, input resource or kubeconfig is accepted by the workflow.
	function review(apiVersion: string, kind: string, resource: string, attributes?: Attributes) {
		const request = { apiVersion, kind, ...(attributes ? { spec: { resourceAttributes: attributes } } : {}) };
		const result = spawnSync("kubectl", ["--kubeconfig", config, "--request-timeout=12s", "create", "--raw",
			"/apis/" + apiVersion + "/" + resource, "-f", "-"], { env, encoding: "utf8", input: JSON.stringify(request), timeout: 15_000 });
		if (result.status !== 0) throw new Error();
		const response = JSON.parse(result.stdout);
		if (response?.apiVersion !== apiVersion || response?.kind !== kind || !response.status) throw new Error();
		return response.status;
	}

	try {
		const identity = review("authentication.k8s.io/v1", "SelfSubjectReview", "selfsubjectreviews");
		if (identity.userInfo?.username !== username) throw new Error();
	} catch {
		throw new Error("PREVIEW_ACCESS_IDENTITY_UNVERIFIED");
	}

	function readSlotUid() {
		const result = spawnSync("kubectl", ["--kubeconfig", config, "--request-timeout=12s", "get", "namespace", slot,
			"-o", "jsonpath={.metadata.uid}"], { env, encoding: "utf8", timeout: 15_000 });
		if (result.status === 1 && !result.stdout.trim() && result.stderr.trim() === `Error from server (NotFound): namespaces "${slot}" not found`) return undefined;
		const uid = result.stdout?.trim();
		if (result.status !== 0 || !uid) throw new Error("PREVIEW_ACCESS_SLOT_UNAVAILABLE");
		return uid;
	}
	const uid = readSlotUid();
	const decisions = accessChecks(id, slot, uid !== undefined).map(([scope, attributes, expected]) => {
		let outcome: Outcome = "error";
		try {
			const status = review("authorization.k8s.io/v1", "SelfSubjectAccessReview", "selfsubjectaccessreviews", attributes);
			if (!status.evaluationError && typeof status.allowed === "boolean" && !(status.allowed && status.denied))
				outcome = status.allowed ? "allowed" : "denied";
		} catch {
			// Keep a failed request distinguishable from an authorization denial. Publish no arbitrary server fields or stderr.
		}
		const resource = attributes.subresource ? attributes.resource + "/" + attributes.subresource : attributes.resource;
		return { scope, verb: attributes.verb, resource, name: attributes.name, expected, outcome };
	});
	if (readSlotUid() !== uid) throw new Error("PREVIEW_ACCESS_SLOT_CHANGED");
	const controlGrants = decisions.filter(check => check.scope === "slot-backup" ||
		(check.scope === "slot-input" && check.verb === "get"));
	const configured = controlGrants.every(check => check.outcome === "allowed");
	if (id !== "p1" && configured) {
		for (const check of controlGrants) check.expected = "allowed";
		if (uid) {
			for (const check of decisions) {
				if (check.scope === "slot" && ["deployments", "statefulsets"].includes(check.resource)) check.expected = "allowed";
			}
		}
	}
	const passed = decisions.every(check => check.expected === check.outcome);
	return { slot: id, identity: "preview", slotState: uid ? "present" : "empty", executorSha, runId, attempt, passed,
		writeAccess: configured && passed, checks: decisions };
}
