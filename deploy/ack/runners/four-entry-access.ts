import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { checkPilotWindow, currentPilotEvidence } from "../pilot-current.ts";
import { pilotDigest, pilotKey, pilotNamespace, pilotOidcUser, pilotSha256 } from "../pilot-version.ts";
import { productionDeployServiceAccount } from "../production-receiver-permissions.ts";
import { createOnce, localSource } from "./pilot-registration.ts";
import type { RunnerKubectl } from "./runner-status.ts";

const rbac = "rbac.authorization.k8s.io";
const reviewApi = "authorization.k8s.io/v1";
const logs = "agent-infra-deploy-logs";
const business = "agent-infra";
const patch = ["production-secret-baseline", "production-preflight-results"];
const legacy = /^deploy-log-[1-9]\d{0,19}-[1-9]\d{0,3}-(?:plan|apply)$/u;
const id = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/u;
type Rule = { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames?: string[] };
type Approved = {
	operation: string; installer: string; clusterUid: string; action: FourAction;
	materialUid: string; businessUid: string; logUid: string;
	version: string; notBefore: number; expires: number; witness: {sequence: number; sha256: string};
	role: { name: string; uid: string; resourceVersion: string; rulesSha256: string };
	binding: { name: string; uid: string; resourceVersion: string };
	legacyLogs: string[];
};
export type FourAction = "four-entry-check" | "four-entry-install" | "four-entry-verify" | "four-entry-reconcile";
type Access = { namespace?: string; resource: string; verb: string; name?: string; subresource?: string; group?: string };
// Other jobs using the runner pool are outside the change. These names
// identify negative review subjects only. They are never binding targets.
const otherEnvironments = ["preview","preview-inputs","ack-4405-publication-assembly","ack-4405-maintenance","ack-4438-receivers"];
const otherSubjects = otherEnvironments.map(env => pilotOidcUser.replace(/:production$/u, ":" + env));
const deployment = { kind: "User", apiGroup: rbac, name: pilotOidcUser };

export function fourEntryRules(names: string[]): Rule[] {
	assert(Array.isArray(names) && new Set(names).size === names.length && names.every(name => typeof name === "string" && legacy.test(name)));
	return [
		{ apiGroups: [""], resources: ["secrets"], resourceNames: ["production-deployer", ...patch, ...[...names].sort()], verbs: ["get"] },
		{ apiGroups: [""], resources: ["secrets"], resourceNames: patch, verbs: ["patch"] },
	];
}

// The four workflows retain their existing non-material grants. Never replace
// them with a dedicated-history profile or grant a new business capability.
function retained(logNames: string[]): Access[] {
	const permissions: Access[] = [];
	const need = (namespace: string, resource: string, verbs: string[], name?: string, group?: string, subresource?: string) => {
		for (const verb of verbs) permissions.push({ namespace, resource, verb, ...(name && { name }),
			...(group && { group }), ...(subresource && { subresource }) });
	};
	need(business, "secrets", ["get","list","create","update","delete"]); // in-place Helm history
	need(business, "pods", ["get"], "agent-infra-postgres-0");
	need(business, "pods", ["create"], "agent-infra-postgres-0", undefined, "exec");
	need(business, "secrets", ["get","update"], "agent-infra-template-publication-authority");
	need(business, "deployments", ["list"], undefined, "apps");
	need(business, "jobs", ["list"], undefined, "batch");
	need(business, "pods", ["list"]);
	need(business, "pods", ["get"], undefined, undefined, "log");
	need(business, "events", ["list"]);
	need("agent-infra-helm-history", "secrets", ["list"]);
	need(logs, "secrets", ["get","list","create","patch","delete"]);
	for (const name of ["production-deployer", ...patch, ...logNames]) need(pilotNamespace, "secrets", ["get"], name);
	for (const name of patch) need(pilotNamespace, "secrets", ["patch"], name);
	return permissions;
}

export async function fourEntryAccess(action: FourAction, input: {
	username: string; clusterUid: string; recordDirectory: string; readApproval(): unknown;
}, io: RunnerKubectl) {
	let attempted = action === "four-entry-reconcile";
	try {
		const directory = lstatSync(input.recordDirectory);
		assert(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o7777) === 0o700 &&
			realpathSync(input.recordDirectory) === input.recordDirectory);
		const plan = structuredClone(input.readApproval()) as Approved;
		const { role, binding, legacyLogs } = plan;
		const window = () => {
			assert(action === plan.action && input.username === plan.installer && input.username !== pilotOidcUser &&
				input.username !== productionDeployServiceAccount && input.clusterUid === plan.clusterUid &&
				!otherSubjects.includes(input.username) && isDeepStrictEqual(plan, input.readApproval()));
			checkPilotWindow(plan.notBefore, plan.expires);
			currentPilotEvidence(action, plan.operation, plan.version, plan.witness, { plan: pilotDigest(JSON.stringify(plan)) });
			checkPilotWindow(plan.notBefore, plan.expires);
		};
		window();
		assert([plan.operation, role.name, role.uid, role.resourceVersion, binding.name, binding.uid, binding.resourceVersion,
			plan.materialUid, plan.businessUid, plan.logUid].every(value => typeof value === "string" && id.test(value)) &&
			pilotSha256.test(role.rulesSha256));
		const name = pilotKey(plan.version);
		const next = fourEntryRules(legacyLogs);
		const call = async (args: string[], body?: unknown) => {
			window();
			const response = await io.kubectl(args, body === undefined ? undefined : JSON.stringify(body));
			assert(response.status === 0);
			return JSON.parse(response.stdout);
		};
		const get = (resource: string, key: string) => call(["get",resource,key,"-n",pilotNamespace,"-o","json"]);
		const review = async (user: string, access: Access, expected: boolean) => {
			const groups = user === productionDeployServiceAccount ?
				["system:authenticated", "system:serviceaccounts", "system:serviceaccounts:" + pilotNamespace] : ["system:authenticated"];
			const spec = { user, groups, resourceAttributes: access };
			const result = await call(["create","--raw","/apis/" + reviewApi + "/subjectaccessreviews","-f","-"],
				{ apiVersion: reviewApi, kind: "SubjectAccessReview", spec });
			assert(result.apiVersion === reviewApi && result.kind === "SubjectAccessReview" && isDeepStrictEqual(result.spec, spec) &&
				result.status?.allowed === expected && !result.status.evaluationError && result.status.conditionalDecision === undefined &&
				(!expected || !result.status.denied));
		};
		const currentRole = async () => {
			for (const [key, uid] of [[pilotNamespace, plan.materialUid],[business,plan.businessUid],[logs,plan.logUid]]) {
				const {metadata} = await call(["get","namespace",key,"-o","json"]);
				assert(metadata.name === key && metadata.uid === uid && !metadata.deletionTimestamp);
				if (key === logs) assert(metadata.labels?.["agent-infra.agora.io/role"] === "deploy-executor-logs" &&
					metadata.labels?.["agent-infra.agora.io/log-owner"] === "production-deployer");
			}
			const links = await call(["get","rolebindings","-n",pilotNamespace,"-o","json"]);
			assert(links.kind === "RoleBindingList" && !links.metadata?.continue && !links.metadata?.remainingItemCount);
			const users = links.items.filter((row: {roleRef:{kind:string;name:string}}) =>
				row.roleRef.kind === "Role" && row.roleRef.name === role.name);
			const [row] = users;
			assert(users.length === 1 && row.metadata.name === binding.name && row.metadata.namespace === pilotNamespace &&
				row.metadata.uid === binding.uid && row.metadata.resourceVersion === binding.resourceVersion &&
				!row.metadata.deletionTimestamp && isDeepStrictEqual(row.subjects,[deployment]) &&
				isDeepStrictEqual(row.roleRef,{kind:"Role",apiGroup:rbac,name:role.name}));
			const current = await get("role",role.name);
			assert(current.kind === "Role" && current.apiVersion === rbac + "/v1" && current.metadata.name === role.name &&
				current.metadata.namespace === pilotNamespace && current.metadata.uid === role.uid &&
				!current.metadata.deletionTimestamp && !current.metadata.ownerReferences?.length && current.metadata.resourceVersion);
			return current;
		};
		const path = join(input.recordDirectory,"four-entry-" + plan.operation + ".intent");
		const intent = pilotDigest(JSON.stringify({ operation: plan.operation, cluster: plan.clusterUid, materials: plan.materialUid,
			business: plan.businessUid, logs: plan.logUid, role, binding, next, version: plan.version }));
		const rejectIndirect = async () => {
			for (const user of [pilotOidcUser,productionDeployServiceAccount,...otherSubjects]) {
				if (otherSubjects.includes(user)) {
					for (const verb of ["get","list","watch"])
						await review(user,{namespace:pilotNamespace,resource:"secrets",verb,name},false);
					for (const verb of ["list","watch"])
						await review(user,{namespace:pilotNamespace,resource:"secrets",verb},false);
				}
				for (const access of [
					{resource:"pods",verb:"create"}, {resource:"pods",subresource:"exec",verb:"create"},
					{resource:"pods",subresource:"ephemeralcontainers",verb:"patch"},
					{resource:"serviceaccounts",subresource:"token",verb:"create"},
					{resource:"deployments",group:"apps",verb:"create"}, {resource:"jobs",group:"batch",verb:"create"},
					{resource:"rolebindings",group:rbac,verb:"create"},
					{resource:"roles",group:rbac,name:role.name,verb:"update"},
				]) await review(user,{namespace:pilotNamespace,...access},false);
				for (const resource of ["users", "groups", "serviceaccounts"])
					await review(user,{resource,verb:"impersonate"},false);
				await review(user,{resource:"users",verb:"impersonate",name:plan.installer},false);
			}
		};
		const verify = async () => {
			const live = await currentRole();
			assert(isDeepStrictEqual(live.rules, next) && live.metadata.resourceVersion !== role.resourceVersion);
			for (const access of retained(legacyLogs)) await review(pilotOidcUser,access,true);
			for (const user of [pilotOidcUser,productionDeployServiceAccount]) {
				for (const verb of ["list","watch","create","deletecollection"])
					await review(user,{namespace:pilotNamespace,resource:"secrets",verb},false);
				for (const verb of ["get","list","watch","delete","update","patch"])
					await review(user,{namespace:pilotNamespace,resource:"secrets",verb,name},false);
			}
			await rejectIndirect();
			assert(isDeepStrictEqual(await currentRole(),live));
			window();
			return "RUNNER_FOUR_ENTRY_VERIFIED\n";
		};
		if (action === "four-entry-reconcile") assert(localSource(path).text === intent);
		if (attempted || action === "four-entry-verify") return await verify();
		const current = await currentRole();
		assert(current.metadata.resourceVersion === role.resourceVersion && pilotDigest(JSON.stringify(current.rules)) === role.rulesSha256 &&
			Array.isArray(current.rules) && current.rules.length && current.rules.every((rule: Rule) =>
				isDeepStrictEqual(rule.apiGroups,[""]) && isDeepStrictEqual(rule.resources,["secrets"]) &&
				!rule.resourceNames && rule.verbs.length && rule.verbs.every(verb => ["get","list","watch","create","patch","delete","update","*"].includes(verb))));
		// The replacement may only remove privileges already held by this one binding.
		const verbs = new Set(current.rules.flatMap((rule: Rule) => rule.verbs));
		assert(verbs.has("*") || (verbs.has("get") && verbs.has("patch")));
		for (const access of retained(legacyLogs)) await review(pilotOidcUser,access,true);
		await rejectIndirect();
		const desired = { ...current, rules: next };
		const replace = ["replace","-f","-","-o","json"];
		const dry = await call([...replace,"--dry-run=server"],desired);
		assert(dry.metadata.uid === role.uid && isDeepStrictEqual(dry.rules,next));
		window();
		if (action === "four-entry-check") return "RUNNER_FOUR_ENTRY_CHECKED\n";
		assert(action === "four-entry-install" && isDeepStrictEqual(await currentRole(),current));
		window();
		createOnce(path,intent);
		attempted = true;
		const result = await call(replace,desired);
		assert(result.metadata.uid === role.uid && isDeepStrictEqual(result.rules,next));
		return await verify();
	} catch {
		throw new Error(attempted ? "RUNNER_INSTALL_FOUR_ENTRY_RESULT_UNKNOWN" : "RUNNER_INSTALL_FOUR_ENTRY_REJECTED");
	}
}
