import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { pilotNamespace, pilotOidcUser } from "../pilot-version.ts";
import { productionDeployServiceAccount } from "../production-receiver-permissions.ts";
import { approvalName, journalName, roles, runnerNamespace, type Control } from "./pilot-control.ts";
import { sessionName } from "./pilot-session.ts";

export const marker="agent-infra.agora.io/pilot-initial";
export const rejection="PILOT_INITIAL_CREATE_DENIED";
const quote=JSON.stringify;

// The unversioned renderer is retained solely for original-byte reconciliation.
export function initialFence(control:Pick<Control,"subjects">,operator:{username:string;groups:string[]},plan:string,legacy:boolean) {
	const {username,groups}=operator;
	assert(isDeepStrictEqual(operator,{username,groups}) && typeof username==="string" && username &&
		!Object.values(control.subjects).includes(username) && username!==pilotOidcUser && username!==productionDeployServiceAccount &&
		!username.startsWith("pilot-reader-") && username!=="system:anonymous" &&
		Array.isArray(groups) && groups.includes("system:authenticated") &&
		(legacy ? !groups.includes("system:masters") : groups.every(g=>typeof g==="string" && g) && new Set(groups).size===groups.length) && !groups.includes("system:unauthenticated"));
	const apiVersion="admissionregistration.k8s.io/v1";
	const metadata={name:"pilot-initial-records"};
	const actor="request.userInfo.username == "+quote(username);
	const controls=roles.map(role=>"pilot-control-"+role);
	const rows=[
		{ns:pilotNamespace,resource:"secrets",group:"",names:[approvalName,journalName],owner:control.subjects.custodian},
		{ns:pilotNamespace,resource:"leases",group:"coordination.k8s.io",names:[sessionName],owner:control.subjects.installer},
		{ns:runnerNamespace,resource:"serviceaccounts",group:"",names:["pilot-execution-observer","pilot-dispatch-bridge"]},
		...["roles","rolebindings"].map(resource=>({ns:pilotNamespace,resource,group:"rbac.authorization.k8s.io",names:controls})),
	];
	const kinds:Record<string,string>={secrets:"Secret",leases:"Lease",serviceaccounts:"ServiceAccount",roles:"Role",rolebindings:"RoleBinding"};
	const scope=(row:typeof rows[number])=>"request.namespace == "+quote(row.ns)+" && request.resource.resource == "+quote(row.resource)+
		(legacy?"":" && request.resource.group == "+quote(row.group)+" && request.kind.kind == "+quote(kinds[row.resource]));
	const name="(request.operation == 'DELETE' ? oldObject : object).metadata.name";
	const matches=(row:typeof rows[number])=>"("+scope(row)+" && "+name+" in "+quote(row.names)+")";
	const correct="("+rows.map(matches).join(" || ")+")";
	const updates=rows.flatMap(row=>"owner" in row ?
		["("+matches(row)+" && request.userInfo.username == "+quote(row.owner)+")"]:[]);
	const policy={apiVersion,kind:"ValidatingAdmissionPolicy",metadata,spec:{
		failurePolicy:"Fail",matchConstraints:{matchPolicy:legacy?"Equivalent":"Exact",namespaceSelector:{},objectSelector:{},
			resourceRules:rows.map(({group,resource})=>({apiGroups:[group],apiVersions:["v1"],
				operations:["CREATE","UPDATE","DELETE"],resources:[resource],scope:"Namespaced"}))},
		matchConditions:[{name:"pilot-initial",expression:legacy?correct+" || ("+actor+" && ("+
			rows.map(row=>"("+scope(row)+")").join(" || ")+"))":correct}],
		validations:legacy?[{expression:"request.operation != 'DELETE' && "+correct+" && "+
			"!has(object.metadata.generateName) && !has(object.metadata.ownerReferences) && !has(object.metadata.finalizers) && "+
			"has(object.metadata.annotations) && '"+marker+"' in object.metadata.annotations && "+
			"object.metadata.annotations['"+marker+"'] == '"+plan+"' && "+
			"((request.operation == 'CREATE' && "+actor+") || (request.operation == 'UPDATE' && ("+updates.join(" || ")+")))",
			message:rejection}]:[
			{expression:"request.operation != 'DELETE' && !has(object.metadata.generateName) && "+
				"!has(object.metadata.ownerReferences) && !has(object.metadata.finalizers) && "+
				"((request.operation == 'CREATE' && "+actor+" && request.userInfo.groups == "+quote(groups)+
				") || (request.operation == 'UPDATE' && ("+updates.join(" || ")+")))",message:"PILOT_INITIAL_OPERATION_DENIED"},
			{expression:"request.operation == 'DELETE' || (has(object.metadata.annotations) && '"+
				marker+"' in object.metadata.annotations && object.metadata.annotations['"+marker+"'] == '"+plan+"')",message:rejection},
		],
	}};
	return [policy,{apiVersion,kind:"ValidatingAdmissionPolicyBinding",metadata,
		spec:{policyName:metadata.name,validationActions:["Deny"]}}];
}
