import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { pilotNamespace, pilotDigest, pilotKey, pilotSha256 } from "../pilot-version.ts";
import { verifyReaderRequest } from "./pilot-csr.ts";
import { pilotReaderAccess } from "./pilot-reader-access.ts";
import type { PilotGrant } from "../pilot-access.ts";
import { atom, controlRoles, pilotPool, runnerNamespace, type Control } from "./pilot-control.ts";
import {limits} from "./pilot-install-check.ts";
import { imageByDigest } from "./scale-set-contract.ts";

export type Runtime = {
	image: string; workerImage: string; imageOperation:string; programSha256: string; group: string; runnerUid: string;
	account: string; controlAudience: string; observerGid: number;
};
const arcApi = "actions.github.com/v1alpha1";
const rbac = "rbac.authorization.k8s.io";
export const marker = "agent-infra.agora.io/pilot-attempt";
export const repository = "AgoraIO-Extensions/agent-infra";
export const workflow = repository + "/.github/workflows/deploy-pilot.yml@refs/heads/main";

// A separately reviewed image and restricted runner group are prerequisites.
// Never edit a shared scale set, controller, listener, or runner image.
export function pilotScaleSet(runtime:Runtime,operation:string) {
	assert(imageByDigest.test(runtime.image) && imageByDigest.test(runtime.workerImage) && runtime.workerImage !== runtime.image && pilotSha256.test(runtime.programSha256) &&
		runtime.group === pilotPool && runtime.account === "pilot-execution-observer" &&
		atom.test(runtime.controlAudience) && Number.isSafeInteger(runtime.observerGid) && runtime.observerGid>1001);
	const resources=(values:typeof limits.runner)=>({requests:values,limits:values});
	const metadata = {annotations:{[marker]:operation}};
	const securityContext = {allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]},runAsNonRoot:true};
	return {
		apiVersion:arcApi,kind:"AutoscalingRunnerSet",
		metadata:{name:pilotPool,namespace:runnerNamespace,...metadata},
		spec:{
			githubConfigUrl:"https://github.com/"+repository,githubConfigSecret:"arc-github-app",
			runnerScaleSetName:pilotPool,minRunners:0,maxRunners:1,
			listenerTemplate:{metadata,spec:{containers:[{name:"listener",securityContext,resources:resources(limits.listener)}]}},
			template:{metadata,spec:{serviceAccountName:runtime.account,automountServiceAccountToken:false,
				enableServiceLinks:false,shareProcessNamespace:false,restartPolicy:"Never",
				securityContext:{seccompProfile:{type:"RuntimeDefault"}},
				containers:[{name:"runner",resources:resources(limits.runner),image:runtime.image,command:["/home/runner/run.sh"],securityContext,
					env:[{name:"PILOT_RUNNER_POD",valueFrom:{fieldRef:{apiVersion:"v1",fieldPath:"metadata.name"}}},
						{name:"PILOT_RUNNER_UID",valueFrom:{fieldRef:{apiVersion:"v1",fieldPath:"metadata.uid"}}}],
					volumeMounts:[{name:"pilot-bridge",mountPath:"/run/pilot-bridge",readOnly:true},
							{name:"pilot-ca",mountPath:"/etc/agent-infra/kube-ca",readOnly:true}]},
					{name:"pilot",resources:resources(limits.pilot),image:runtime.workerImage,stdin:true,stdinOnce:true,tty:false,
						command:["/home/runner/externals/node24/bin/node","deploy/ack/pilot-deploy.ts"],workingDir:"/opt/pilot",
						securityContext:{...securityContext,runAsUser:1002,runAsGroup:runtime.observerGid,readOnlyRootFilesystem:true},
						volumeMounts:[{name:"pilot-observation",mountPath:"/run/pilot-observation",readOnly:true},
							{name:"pilot-private",mountPath:"/tmp"}]}],
				volumes:[{name:"pilot-ca",configMap:{name:"kube-root-ca.crt",defaultMode:420}},{name:"pilot-observation",projected:{defaultMode:420,sources:[{serviceAccountToken:{
					audience:runtime.controlAudience,expirationSeconds:600,path:"token",
				}}]}},{name:"pilot-private",emptyDir:{medium:"Memory",sizeLimit:"256Mi"}},
					{name:"pilot-bridge",secret:{defaultMode:420,secretName:"pilot-bridge-"+operation,optional:true}}],
			}},
		},
	};
}

export function initialAccounts(control:Pick<Control,"subjects">) {
	const observer = "system:serviceaccount:"+runnerNamespace+":pilot-execution-observer";
	assert(control.subjects.observer === observer);
	const account = {apiVersion:"v1",kind:"ServiceAccount",metadata:{name:"pilot-execution-observer",namespace:runnerNamespace},
		automountServiceAccountToken:false};
	return [account,{...account,metadata:{name:"pilot-dispatch-bridge",namespace:runnerNamespace}}];
}

export function pilotDeclarations(control:Control,runtime:Runtime,operation:string) {
	return {apiVersion:"v1",kind:"List",items:[...controlRoles(control),...initialAccounts(control),pilotScaleSet(runtime,operation)]};
}

// Restrict the approver to the one immutable request. Both permissions
// are required by the native CSR approval endpoint.
export function approvalRole(subject:string,name:string) {
	assert(/^pilot-read-[0-9a-f]{32}$/u.test(name));
	const metadata={name};
	const apiVersion=rbac+"/v1";
	const apiGroups=["certificates.k8s.io"];
	const role={apiVersion,kind:"ClusterRole",metadata,rules:[
		{apiGroups,resources:["certificatesigningrequests"],resourceNames:[name],verbs:["get"]},
		{apiGroups,resources:["certificatesigningrequests/approval"],resourceNames:[name],verbs:["update"]},
		{apiGroups,resources:["signers"],resourceNames:["kubernetes.io/kube-apiserver-client"],verbs:["approve"]},
	]};
	return [role,{apiVersion,kind:"ClusterRoleBinding",metadata,roleRef:{apiGroup:rbac,kind:"ClusterRole",name},
		subjects:[{apiGroup:rbac,kind:"User",name:subject}]}];
}

// Approve only bytes independently produced by the confined reader and
// confirmed by the execution owner. A matching CN alone is insufficient.
export function approvedCsr(csr:any,grant:PilotGrant,request:{uid:string;resourceVersion:string;sha256:string},subject:string) {
	const {binding}=pilotReaderAccess(grant);
	assert(csr.kind==="CertificateSigningRequest" && csr.apiVersion==="certificates.k8s.io/v1" &&
		csr.metadata.name===binding.metadata.name && typeof request.uid==="string" && request.uid &&
		typeof request.resourceVersion==="string" && request.resourceVersion && csr.metadata.uid===request.uid &&
		csr.metadata.resourceVersion===request.resourceVersion && !csr.metadata.deletionTimestamp &&
		csr.spec.signerName==="kubernetes.io/kube-apiserver-client" && csr.spec.username===subject &&
		isDeepStrictEqual(csr.spec.usages,["client auth"]) && !csr.status?.conditions?.length && !csr.status?.certificate &&
		Number.isSafeInteger(csr.spec.expirationSeconds) && csr.spec.expirationSeconds===600 &&
		Date.now()+600000<=grant.expires);
	const bytes=Buffer.from(csr.spec.request,"base64");
	assert(bytes.length>0 && bytes.toString("base64")===csr.spec.request && pilotDigest(bytes)===request.sha256);
	verifyReaderRequest(bytes,grant);
	return {...csr,status:{conditions:[{type:"Approved",status:"True",reason:"PilotExecutionVerified",
		message:"Restricted pilot execution",lastUpdateTime:new Date().toISOString()}]}};
}

export function runnerLineage(template:ReturnType<typeof pilotScaleSet>,scale:any,set:any,runner:any,pod:any,job:any) {
	const owned=(child:any,parent:any)=>{
		const owners=child.metadata.ownerReferences;
		assert(owners?.length===1 && owners[0].controller===true && owners[0].uid===parent.metadata.uid &&
			owners[0].name===parent.metadata.name && owners[0].kind===parent.kind);
	};
	for (const object of [scale,set,runner,pod]) assert(object.metadata.namespace===runnerNamespace &&
		object.metadata.uid && object.metadata.resourceVersion && !object.metadata.deletionTimestamp);
	assert(scale.metadata.name===pilotPool && scale.kind===template.kind && scale.apiVersion===arcApi &&
		scale.metadata.annotations[marker]===template.metadata.annotations[marker] && isDeepStrictEqual(scale.spec,template.spec));
	assert(set.kind==="EphemeralRunnerSet" && runner.kind==="EphemeralRunner" && pod.kind==="Pod");
	owned(set,scale);owned(runner,set);owned(pod,runner);
	assert(job.runner_name===runner.metadata.name && String(job.runner_id)===String(runner.status.runnerId) &&
		job.runner_name===pod.metadata.name);
	return {runnerId:job.runner_id, runnerName:job.runner_name, podUid:pod.metadata.uid};
}

export function verifyRunner(template:ReturnType<typeof pilotScaleSet>,scale:any,set:any,runner:any,pod:any,job:any) {
	const identity=runnerLineage(template,scale,set,runner,pod,job);
	const spec=pod.spec;
	const container=spec.containers.find((item:any)=>item.name==="pilot");
	const status=pod.status.containerStatuses.find((item:any)=>item.name==="pilot");
	const host=spec.containers.find((item:any)=>item.name==="runner");
	const expected=template.spec.template.spec;
	assert(spec.serviceAccountName===expected.serviceAccountName &&
		!spec.hostPID && !spec.hostNetwork && !spec.hostIPC && !spec.shareProcessNamespace && spec.automountServiceAccountToken===false &&
		!spec.initContainers?.length && !spec.ephemeralContainers?.length && spec.containers.length===2 &&
		pod.status.phase==="Running" && pod.status.containerStatuses.length===2 && status.ready &&
		status.state?.running && status.restartCount===0 && container.stdin===true && container.stdinOnce===true && !container.tty &&
		isDeepStrictEqual(host.volumeMounts,expected.containers[0]!.volumeMounts) &&
		host.image===expected.containers[0]!.image && !host.securityContext?.privileged &&
		isDeepStrictEqual(host.command,expected.containers[0]!.command) &&
		isDeepStrictEqual(container.command,expected.containers[1]!.command) && !container.args?.length &&
		!container.securityContext?.privileged && container.securityContext?.allowPrivilegeEscalation===false &&
		container.securityContext?.readOnlyRootFilesystem===true && container.securityContext.runAsUser===1002 &&
		isDeepStrictEqual(container.securityContext,expected.containers[1]!.securityContext) &&
		container.workingDir==="/opt/pilot" && !container.env?.length && !container.envFrom?.length &&
		!container.lifecycle && !container.livenessProbe && !container.readinessProbe && !container.startupProbe &&
		container.image===expected.containers[1]!.image && status.imageID.endsWith("@"+container.image.split("@")[1]) &&
		isDeepStrictEqual(container.volumeMounts,expected.containers[1]!.volumeMounts) &&
		isDeepStrictEqual(spec.volumes,expected.volumes));
	const id=/^[a-z0-9-]+:\/\/([a-f0-9]{64})$/u.exec(status.containerID);
	assert(id);
	return {...identity,containerId:id[1]!,
		image:container.image.split("@")[1]};
}

export function exactReader(grant:PilotGrant,materialUid:string) {
	const {binding,role}=pilotReaderAccess(grant);
	assert(grant.namespaceUid===materialUid && binding.metadata.namespace===pilotNamespace &&
		isDeepStrictEqual(role.rules,[{apiGroups:[""],resources:["secrets"],resourceNames:[pilotKey(grant.binding.version)],verbs:["get"]}]));
	return {role,binding};
}

export function bridgeRules(name:string,pod:string) {
	assert(/^pilot-bridge-[a-f0-9-]{36}$/u.test(name) && /^agent-infra-pilot-[a-z0-9-]{1,43}$/u.test(pod));
	const apiVersion=rbac+"/v1";
	const metadata={namespace:runnerNamespace,name};
	const rules=[{apiGroups:[""],resources:["pods"],verbs:["get"],resourceNames:[pod]},
		{apiGroups:[""],resources:["pods/attach"],verbs:["create"],resourceNames:[pod]}];
	const subjects=[{kind:"ServiceAccount",namespace:runnerNamespace,name:"pilot-dispatch-bridge"}];
	return [{apiVersion,kind:"Role",metadata,rules},{apiVersion,kind:"RoleBinding",metadata,subjects,
		roleRef:{kind:"Role",apiGroup:rbac,name}}];
}

export function csrAccess(grant:PilotGrant,control:Control) {
	const {role,binding}=pilotReaderAccess(grant);
	const name=binding.metadata.name;
	const apiVersion=rbac+"/v1";
	const requestRole={apiVersion,kind:"ClusterRole",metadata:{name:name+"-request"},
		rules:[{apiGroups:["certificates.k8s.io"],resources:["certificatesigningrequests"],verbs:["create"]},
			{apiGroups:["certificates.k8s.io"],resources:["certificatesigningrequests"],verbs:["get"],resourceNames:[name]}]};
	const requestBinding={apiVersion,kind:"ClusterRoleBinding",metadata:requestRole.metadata,
		roleRef:{apiGroup:rbac,kind:"ClusterRole",name:requestRole.metadata.name},
		subjects:[{kind:"ServiceAccount",name:"pilot-execution-observer",namespace:runnerNamespace}]};
	return [role,requestRole,requestBinding,...approvalRole(control.subjects.installer,name),...csrFence(control)];
}

export function csrFence(control:Pick<Control,"subjects">) {
	const api="admissionregistration.k8s.io/v1";
	const actor=JSON.stringify(control.subjects.observer);
	const installer=JSON.stringify(control.subjects.installer);
	const policy={apiVersion:api,kind:"ValidatingAdmissionPolicy",metadata:{name:"pilot-client-request"},spec:{
		failurePolicy:"Fail",paramKind:{apiVersion:"coordination.k8s.io/v1",kind:"Lease"},matchConstraints:{matchPolicy:"Equivalent",namespaceSelector:{},objectSelector:{},resourceRules:[{apiGroups:["certificates.k8s.io"],apiVersions:["v1"],scope:"Cluster",
			resources:["certificatesigningrequests","certificatesigningrequests/approval"],operations:["CREATE","UPDATE"]}]},
		matchConditions:[{name:"pilot-only",expression:"request.userInfo.username == "+actor+
			" || (request.subResource == 'approval' && (request.userInfo.username == "+installer+
			" || object.spec.username == "+actor+"))"}],
		validations:[{expression:"params != null && has(params.metadata.annotations) && "+
			"'agent-infra.agora.io/pilot-csr' in params.metadata.annotations && "+
			"object.metadata.name == params.metadata.annotations['agent-infra.agora.io/pilot-csr'] && object.spec.signerName == 'kubernetes.io/kube-apiserver-client'"+
			" && object.spec.expirationSeconds == 600 && object.spec.usages == ['client auth'] && "+
			"((request.operation == 'CREATE' && request.userInfo.username == "+actor+") || "+
			"(request.subResource == 'approval' && request.userInfo.username == "+installer+" && object.spec.username == "+actor+
			" && object.metadata.uid == params.metadata.annotations['agent-infra.agora.io/pilot-csr-uid']"+
			" && object.metadata.resourceVersion == params.metadata.annotations['agent-infra.agora.io/pilot-csr-rv']"+
			" && object.spec.request == oldObject.spec.request"+
			" && string(object.spec.request) == params.metadata.annotations['agent-infra.agora.io/pilot-csr-pem']"+
			" && size(object.status.conditions) == 1 && object.status.conditions[0].type == 'Approved'"+
			" && object.status.conditions[0].status == 'True'))",
			message:"PILOT_CSR_SCOPE_DENIED"}]}};
	return [policy,
		{apiVersion:api,kind:"ValidatingAdmissionPolicyBinding",metadata:policy.metadata,
			spec:{policyName:policy.metadata.name,paramRef:{name:"pilot-deployment-execution",namespace:pilotNamespace,parameterNotFoundAction:"Deny"},validationActions:["Deny"]}}];
}
