import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const namespace = "agent-infra-helm-history";
const authority = "agent-infra";
const releaseName = "sh.helm.release.v1.agent-infra.v";
const uidPattern = /^[0-9a-f-]{36}$/u;
type StagingWorkload = { resource: string; namespace?: string; name: string };

export const stagingRefreshApproval = {
	plan: "1cf8ca0418ee4886b4edfdb1dde78d7a778acb6eb5fcf7ee4582aa3c2259d209",
	file: "196fe36caa2f79a0f52b35d14bf158ca6c898971f99817a99a5a3fe756a9c901",
	targetUid: "eabc3ffd-8bef-4848-915b-1b078c92eeae",
};

type NativeSecret = { metadata: { name: string; namespace: string; uid: string; resourceVersion: string;
	labels: Record<string, string> }; data: { release: string }; type: string };
type NativeWorkload = { resource: string; metadata: { name: string; namespace: string; uid: string;
	resourceVersion: string; annotations: Record<string, string> } };
export type StagingHistoryRecords = {
	planFile: string;
	revision: number;
	sourceNamespace: { metadata: { name: string; uid: string } };
	targetNamespace: { metadata: { name: string; uid: string } };
	sourceBefore?: NativeSecret;
	sourceAfter?: NativeSecret;
	stagedBefore?: NativeSecret;
	stagedAfter?: NativeSecret;
	authorization: { planSha256: string; auditId: string; actor: string; namespaceUid: string;
		resourceName: string; verb: string; reason: string; approvedAt: string; expiresAt: string };
	audit: { verb: string; stage: string; responseStatus: { code: number }; requestURI: string;
		objectRef: { namespace: string; name: string; uid: string; resourceVersion?: string };
		requestObject?: { preconditions?: { uid: string; resourceVersion: string } }; responseObject?: NativeSecret };
	workloadsBefore: NativeWorkload[];
	workloadsAfter: NativeWorkload[];
	authoritativeNamespace: { deploy: string; rollback: string };
};

export function verifyStagingHistoryChange(input: StagingHistoryRecords, sourceUid: string, approved = stagingRefreshApproval) {
	const { revision, audit, planFile, sourceBefore, sourceAfter, stagedBefore, stagedAfter } = input;
	const name = releaseName + revision;
	const plan = JSON.parse(planFile);
	assert(hash(planFile) === approved.file && hash(JSON.stringify(plan)) === approved.plan &&
		plan.target?.release === "agent-infra" && plan.target?.workloadNamespace === authority &&
		plan.target?.historyNamespace === namespace && plan.targetUid === approved.targetUid,
		"staging history approved plan unavailable");
	assert(input.sourceNamespace.metadata.name === authority && input.sourceNamespace.metadata.uid === sourceUid &&
		input.targetNamespace.metadata.name === namespace && input.targetNamespace.metadata.uid === approved.targetUid &&
		sourceUid !== approved.targetUid, "staging history namespace identity unproven");
	assert(input.authoritativeNamespace.deploy === authority && input.authoritativeNamespace.rollback === authority &&
		Array.isArray(plan.objects) && plan.objects.length > 0 && input.workloadsBefore.length === plan.objects.length &&
		plan.objects.every((entry: { resource: string; namespace: string; name: string }) =>
			input.workloadsBefore.filter(object => object.resource === entry.resource &&
				(object.metadata.namespace || "") === (entry.namespace || "") && object.metadata.name === entry.name).length === 1) &&
		input.workloadsBefore.every(object => uidPattern.test(object.metadata.uid) && object.metadata.resourceVersion &&
			object.metadata.annotations["meta.helm.sh/release-namespace"] === authority) &&
		isDeepStrictEqual(input.workloadsAfter, input.workloadsBefore), "staging history adoption exclusion unproven");
	assert(Array.isArray(plan.actions), "staging history plan actions unavailable");
	const matches = plan.actions.filter((action: { revision: number }) => action.revision === revision);
	const [action] = matches;
	const operation = revision >= 161 && revision <= 166 ? "retire" :
		revision === 170 ? "replace" : revision >= 171 && revision <= 176 ? "create" : undefined;
	const verb = operation === "retire" ? "delete" : operation === "replace" ? "update" : "create";
	const collection = `/api/v1/namespaces/${namespace}/secrets`;
	assert(operation && matches.length === 1 && action.action === operation && audit.verb === verb &&
		audit.stage === "ResponseComplete" && audit.responseStatus.code === (verb === "create" ? 201 : 200) &&
		audit.objectRef.namespace === namespace && audit.objectRef.name === name &&
		new URL(audit.requestURI, "https://kubernetes.default.svc").pathname === (verb === "create" ? collection : collection + "/" + name),
		"staging history concrete operation unproven");
	function stamp(object: NativeSecret | undefined, expectedNamespace: string) {
		assert(object?.type === "helm.sh/release.v1" && object.metadata.name === name &&
			object.metadata.namespace === expectedNamespace && uidPattern.test(object.metadata.uid) &&
			object.metadata.resourceVersion && typeof object.data.release === "string" && object.data.release,
			"staging history object identity unproven");
		return {
			uid: object.metadata.uid, resourceVersion: object.metadata.resourceVersion,
			payloadSha256: hash(object.data.release), status: object.metadata.labels.status,
			labelsSha256: hash(JSON.stringify(Object.entries(object.metadata.labels).sort(([a], [b]) => a.localeCompare(b)))),
		};
	}
	if (operation !== "create")
		assert(isDeepStrictEqual(stamp(stagedBefore, namespace), action.previous), "staging history prior payload unproven");
	if (operation === "retire") {
		assert(!sourceBefore && !sourceAfter && !stagedAfter && audit.objectRef.uid === action.previous.uid &&
			isDeepStrictEqual(audit.requestObject?.preconditions, { uid: action.previous.uid, resourceVersion: action.previous.resourceVersion }),
			"staging history deleted object identity unproven");
		return;
	}
	const source = stamp(sourceBefore, authority);
	assert(isDeepStrictEqual(source, stamp(sourceAfter, authority)) && source.uid === action.desired.sourceUid &&
		source.resourceVersion === action.desired.sourceResourceVersion && source.payloadSha256 === action.desired.sourcePayloadSha256 &&
		source.status === action.status, "staging history authoritative source continuity unproven");
	const staged = stamp(stagedAfter, namespace);
	assert(isDeepStrictEqual(staged, stamp(audit.responseObject, namespace)) &&
		staged.uid === audit.objectRef.uid && staged.resourceVersion === audit.objectRef.resourceVersion &&
		staged.payloadSha256 === action.desired.payloadSha256 && staged.status === action.status &&
		(operation === "create" ? !stagedBefore : staged.uid === action.previous.uid && staged.resourceVersion !== action.previous.resourceVersion),
		"staging history committed payload unproven");
}

export function stagingWorkloadMutation(event: { verb: string; requestURI: string; objectRef?: {
	resource: string; namespace?: string; name?: string; apiGroup?: string; subresource?: string;
} }, workload: StagingWorkload) {
	const pathname = decodeURIComponent(new URL(event.requestURI, "https://kubernetes.default.svc").pathname);
	const route = /^\/(?:api\/v1|apis\/([^/]+)\/[^/]+)\/(?:namespaces\/([^/]+)\/)?([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/u.exec(pathname);
	const reference = event.objectRef;
	const [resource, ...group] = workload.resource.split(".");
	const namespace = workload.namespace || undefined;
	const apiGroup = group.join(".");
	const exactRef = reference?.resource === resource && (reference.namespace || undefined) === namespace &&
		(!reference.apiGroup || reference.apiGroup === apiGroup);
	const exactRoute = route?.[3] === resource && (route[1] ?? "") === apiGroup && route[2] === namespace;
	// A status subresource with a consistent URI cannot change Helm ownership.
	if (exactRoute && route[4] === workload.name && route[5] === "status" &&
		(!exactRef || !reference?.subresource || reference.subresource === "status")) return false;
	if (exactRef && reference?.name === workload.name) return true;
	if (exactRoute && route[4] === workload.name) return route[5] !== "status";
	if (event.verb === "create" && exactRoute && !route[4])
		return !exactRef || !reference?.name || reference.name === workload.name;
	return event.verb === "deletecollection" && route?.[3] === resource && (route[1] ?? "") === apiGroup &&
		(!route[2] || route[2] === namespace) && !route[4];
}
