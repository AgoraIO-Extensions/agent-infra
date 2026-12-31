import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { initialPin, validDigest } from "./pilot-origin.ts";
import { controlFilePath, controlRoot, readPilotAuthority, withControlFiles } from "../pilot-authority.ts";
import { pilotDigest, pilotJson, pilotNamespace, pilotOidcUser } from "../pilot-version.ts";

// Installed by the original permission owner. No fallback to HOME, PATH,
// the writer's approval directory, current kubectl context or an exec plugin.
export { controlRoot };
export const approvalName = "pilot-version-approvals";
export const journalName = "pilot-installation-witness";
export const controlNames = [approvalName, journalName];
export const runnerNamespace = "agent-infra-runners";
export const pilotPool = "agent-infra-pilot";
export type ControlRole = "custodian" | "installer" | "writer" | "observer";
export type Control = {
	clusterUid: string; namespaceUid: string; installation: string;
	server: string; caSha256: string; kubectlSha256: string;
	approvalUid: string; journalUid: string;
	initialTip: {sequence:number;sha256:string;originSha256:string};
	subjects: Record<ControlRole, string>;
	groups: Record<ControlRole, string[]>;
};
export const roles: ControlRole[] = ["custodian", "installer", "writer", "observer"];
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const atom = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function installation() {
	const control: Control = readPilotAuthority("control.json", controlRoot);
	validatePrincipals(control);
	const ids = [control.clusterUid, control.namespaceUid, control.approvalUid, control.journalUid];
	assert(ids.every(value => typeof value === "string" && atom.test(value)) && new Set(ids).size === ids.length);
	return control;
}

export function validatePrincipals(control: Omit<Control,"approvalUid"|"journalUid">) {
	const ids = [control.clusterUid, control.namespaceUid];
	const {sequence,sha256,originSha256}=control.initialTip;
	assert(Number.isSafeInteger(sequence) && (sequence===0 || sequence>=2) && validDigest(sha256) &&
		validDigest(originSha256) && (sequence!==0 || sha256===originSha256) &&
		isDeepStrictEqual(control.initialTip,{sequence,sha256,originSha256}));
	assert(ids.every(value => typeof value === "string" && atom.test(value)) &&
		new Set(ids).size === ids.length && atom.test(control.installation));
	const subjects = roles.map(role => control.subjects[role]);
	assert(new Set(subjects).size === roles.length && subjects.every(subject => typeof subject === "string" &&
		subject && !/[\s\x00-\x1f]/u.test(subject) && !subject.startsWith("github:") && !subject.startsWith("pilot-reader-") &&
		subject !== "system:anonymous" && subject !== "system:serviceaccount:agent-infra-deployer:production-deployer"));
	for (const role of roles) {
		const groups = control.groups[role];
		assert(Array.isArray(groups) && groups.includes("system:authenticated") &&
			!groups.includes("system:unauthenticated") && !groups.includes("system:masters"));
	}
	return control;
}

export function requireTool(tool: string, sha256: string) {
	const path = "/usr/local/bin/" + tool;
	const stat = lstatSync(path);
	assert(realpathSync(path) === path && stat.uid === 0 && stat.isFile() && !(stat.mode & 0o022) &&
		pilotDigest(readFileSync(path)) === sha256);
	return path;
}

// The original manager needs the same pinned native client before object
// UIDs exist. The only two sources are fixed protected files.
function pinnedClient<T extends Omit<Control,"approvalUid"|"journalUid">>(load:()=>T, allowProjection:boolean) {
	assert(!process.env.NODE_OPTIONS && !process.env.NODE_PATH && !process.env.LD_PRELOAD &&
		!process.execArgv.some(value => /^--(?:experimental-)?(?:loader|import|require|eval|inspect|inspect-brk)(?:=|$)|^-[re]/u.test(value)));
	const files = new Map<string,string>();
	const checked = <V>(read:()=>V) => withControlFiles(read,files);
	const config = checked(load);
	validatePrincipals(config);
	const readClient = () => readPilotAuthority("client.json", controlRoot);
	const client = checked(readClient);
	const target = client.clusters?.[0]?.cluster;
	const auth = client.users?.[0]?.user;
	const tokenFile = auth?.tokenFile;
	assert(tokenFile === join(controlRoot,"token") || (allowProjection && tokenFile === "/run/pilot-observation/token"));
	assert(/^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/u.test(config.server));
	assert(typeof target?.["certificate-authority-data"] === "string" &&
		pilotDigest(Buffer.from(target["certificate-authority-data"], "base64")) === config.caSha256);
	assert(isDeepStrictEqual(client, {
		apiVersion: "v1", kind: "Config", "current-context": "control",
		clusters: [{ name: "control", cluster: { server: config.server, "certificate-authority-data": target["certificate-authority-data"] } }],
		contexts: [{ name: "control", context: { cluster: "control", user: "control" } }],
		users: [{ name: "control", user: { tokenFile } }],
	}) && auth.tokenFile);
	const checkToken = () => {
		if (tokenFile === join(controlRoot,"token")) controlFilePath("token");
	};
	checked(checkToken);
	const binary = requireTool("kubectl", config.kubectlSha256);
	const call = (args: string[], input?: string) => {
		const path = checked(() => {
			assert(isDeepStrictEqual(config, load()) && isDeepStrictEqual(client, readClient()));
			checkToken();
			return controlFilePath("client.json");
		});
		return execFileSync(binary, ["--kubeconfig", path, "--request-timeout=15s", ...args], {
			cwd: "/", env: { HOME: "/nonexistent", KUBECTL_KUBERC: "false" },
			encoding: "utf8", stdio: ["pipe","pipe","pipe"], input, timeout: 20_000, maxBuffer: 4*1024*1024,
		});
	};
	const get = (resource: string, name: string, namespace?: string) => pilotJson(call(
		["get", resource, name, ...(namespace ? ["-n",namespace] : []), "-o","json"]));
	const identity = pilotJson(call(["auth","whoami","-o","json"]));
	const user = identity.status?.userInfo;
	assert(identity.kind === "SelfSubjectReview" && identity.apiVersion === "authentication.k8s.io/v1" &&
		typeof user?.username==="string" && Array.isArray(user.groups));
	for (const [ns,uid] of [["kube-system",config.clusterUid],[pilotNamespace,config.namespaceUid]]) {
		const meta = get("namespace",ns!).metadata;
		assert(meta.name === ns && meta.uid === uid && !meta.deletionTimestamp);
	}
	const review = (verb: string, resource: string, allowed: boolean, name?: string, namespace?: string, group?: string, subresource?: string) => {
		const attrs = { resource, verb, ...(namespace && {namespace}), ...(name && {name}), ...(group && {group}), ...(subresource && {subresource}) };
		const spec = {resourceAttributes:attrs};
		const apiVersion = "authorization.k8s.io/v1";
		const kind = "SelfSubjectAccessReview";
		const result = pilotJson(call(["create","--raw","/apis/"+apiVersion+"/selfsubjectaccessreviews","-f","-"],
			JSON.stringify({apiVersion,kind,spec})));
		assert(result.kind === kind && result.apiVersion === apiVersion && isDeepStrictEqual(result.spec,spec) &&
			result.status?.allowed === allowed && !result.status.evaluationError && result.status.conditionalDecision === undefined &&
			(!allowed || !result.status.denied));
	};
	return {config,user,tokenFile,call,get,review};
}

export function initialClient() {
	return pinnedClient<Omit<Control,"approvalUid"|"journalUid">>(()=>readPilotAuthority("initial.json",controlRoot).control,false);
}

export function controlClient(expected: ControlRole | readonly ControlRole[] = roles) {
	const allowed = typeof expected === "string" ? [expected] : expected;
	const {config,user,tokenFile,call,get,review}=pinnedClient(installation,allowed.includes("observer"));
	const role = roles.find(key => config.subjects[key] === user.username);
	assert(role && allowed.includes(role) && isDeepStrictEqual(user.groups,config.groups[role]));
	assert(role === "observer" || tokenFile !== "/run/pilot-observation/token");
	const isolation = () => {
		for (const args of isolationChecks(config,role)) review(...args);
	};
	function read(name:string) {
		assert(controlNames.includes(name));
		return controlRecord(config,name,get("secret",name,pilotNamespace));
	}
	return {config,role,read,call,get,review,isolation};
}

// Both transports use precisely the same allow/deny matrix and record checks.
export function isolationChecks(config:Control,role:ControlRole) {
	type Check=[verb:string,resource:string,allowed:boolean,name?:string,namespace?:string,group?:string,subresource?:string];
	const checks:Check[]=[];
	const review=(...args:Check)=>checks.push(args);
	for (const name of controlNames) {
		review("get","secrets",true,name,pilotNamespace);
		for (const verb of ["patch","update","delete"])
			review(verb,"secrets",role === "custodian" && verb === "update",name,pilotNamespace);
	}
	for (const verb of ["list","watch"]) review(verb,"secrets",false,undefined,pilotNamespace);
	for (const target of [...Object.values(config.subjects),pilotOidcUser])
		if (target !== config.subjects[role]) review("impersonate","users",false,target);
	review("create","serviceaccounts",false,undefined,pilotNamespace,undefined,"token");
	review("create","pods",false,undefined,pilotNamespace);
	review("create","pods",false,undefined,pilotNamespace,undefined,"exec");
	review("update","leases",role==="installer","pilot-deployment-execution",pilotNamespace,"coordination.k8s.io");
	if (role !== "installer") {
		review("create","rolebindings",false,undefined,pilotNamespace,"rbac.authorization.k8s.io");
		review("approve","signers",false,"kubernetes.io/kube-apiserver-client",undefined,"certificates.k8s.io");
	}
	return checks;
}

export function controlRecord(config:Control,name:string,object:any) {
	assert(controlNames.includes(name));
	const {metadata: meta, data} = object;
	assert(object.kind === "Secret" && object.apiVersion === "v1" && object.type === "Opaque" &&
		meta.namespace === pilotNamespace && meta.name === name &&
		meta.uid === (name === approvalName ? config.approvalUid : config.journalUid) &&
		!meta.deletionTimestamp && !meta.ownerReferences?.length && typeof meta.resourceVersion === "string" &&
		meta.resourceVersion && isDeepStrictEqual(Object.keys(data),["record"]));
	const raw = Buffer.from(data.record,"base64");
	assert(raw.length && raw.length <= 1048576 && raw.toString("base64") === data.record);
	const value = pilotJson(new TextDecoder("utf-8",{fatal:true}).decode(raw));
	assert(value.installation === config.installation && value.clusterUid === config.clusterUid &&
		value.namespaceUid === config.namespaceUid && value.custodian === config.subjects.custodian);
	if(name===journalName) {
		assert(Array.isArray(value.events) && isDeepStrictEqual(initialPin(value),config.initialTip));
	}
	return {object, value};
}

export function controlRoles(config: Pick<Control,"subjects">) {
	const apiGroup = "rbac.authorization.k8s.io";
	return roles.flatMap(role => {
		const name = "pilot-control-" + role;
		const metadata = {namespace:pilotNamespace,name};
		const rules = [{apiGroups:[""],resources:["secrets"],resourceNames:controlNames,
			verbs:role === "custodian" ? ["get","update"] : ["get"]}];
		if (role === "installer" || role === "observer")
			rules.push({apiGroups:["coordination.k8s.io"],resources:["leases"],resourceNames:["pilot-deployment-execution"],
				verbs:role === "installer" ? ["get","update"] : ["get"]});
		return [
			{apiVersion:apiGroup+"/v1",kind:"Role",metadata,rules},
			{apiVersion:apiGroup+"/v1",kind:"RoleBinding",metadata,roleRef:{apiGroup,kind:"Role",name},
				subjects:[{kind:"User",apiGroup,name:config.subjects[role]}]},
		];
	});
}
