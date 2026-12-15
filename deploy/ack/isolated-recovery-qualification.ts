import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { templateValidationContextV1Schema } from "../../packages/model-catalog/dist/index.mjs";
import { codexTrialImageDigest, codexTrialRepository, hasOnlyImagePullSecret, isolatedCodexMirrorReference } from "./active-codex-trial.ts";
import { candidateReceiptName, recoveryNamespace, recoveryPublication } from "./isolated-recovery-candidate.ts";
import { privateJson } from "./private-input.ts";

const name = "ack4405-recovery-qualification";
const ownerLabel = "agent-infra.validation-owner";
const actorPattern = /^github:repo:AgoraIO-Extensions@[1-9]\d{0,19}\/agent-infra@[1-9]\d{0,19}:environment:ack-4405-maintenance$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const ownerPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const group = "admissionregistration.k8s.io";
const apiVersion = group + "/v1";
const denial = "ACK_4405_QUALIFICATION_CREATE_OUTSIDE_SCOPE";
const network = "networking.k8s.io";
export const qualificationResources = [
	{ group: "", apiVersion: "v1", resource: "pods", kind: "Pod" },
	{ group: "", apiVersion: "v1", resource: "secrets", kind: "Secret" },
	{ group: "", apiVersion: "v1", resource: "persistentvolumeclaims", kind: "PersistentVolumeClaim" },
	{ group: "", apiVersion: "v1", resource: "serviceaccounts", kind: "ServiceAccount" },
	{ group: network, apiVersion: network + "/v1", resource: "networkpolicies", kind: "NetworkPolicy" },
] as const;
const guardKinds = ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"] as const;
const guardResources = ["validatingadmissionpolicies", "validatingadmissionpolicybindings"];

type ObjectValue = Record<string, any>;
type Kube = (args: string[], input?: string) => string;
type MaintenanceReads = { secrets: string[]; deployments: string[] };
type ResourceRule = { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames?: string[] };
type ResourceAttribute = { group: string; resource: string; subresource?: string; verb: string; name?: string; namespace?: string };

export function qualificationActor(env: NodeJS.ProcessEnv) {
	return `github:repo:AgoraIO-Extensions@${env.GITHUB_REPOSITORY_OWNER_ID}/agent-infra@${env.GITHUB_REPOSITORY_ID}:environment:ack-4405-maintenance`;
}

export function readQualificationScope(value: ObjectValue) {
	const error = "ACK_4405_QUALIFICATION_SCOPE_INVALID";
	const selectsMirror = value && Object.hasOwn(value, "imageTransport");
	assert(value && Object.keys(value).sort().join(",") === (selectsMirror
		? "actor,architecture,expiresAt,imageDigest,imageTransport,owner,receiptUid,schemaVersion,target"
		: "actor,architecture,expiresAt,imageDigest,owner,receiptUid,schemaVersion,target") &&
		value.schemaVersion === 1 && typeof value.owner === "string" && ownerPattern.test(value.owner) &&
		typeof value.actor === "string" && actorPattern.test(value.actor) &&
		typeof value.receiptUid === "string" && uuid.test(value.receiptUid) &&
		value.architecture === "linux/amd64" && typeof value.imageDigest === "string" &&
		codexTrialImageDigest(codexTrialRepository + "@" + value.imageDigest) &&
		Number.isSafeInteger(value.expiresAt) && value.expiresAt > Date.now(), error);
	const target = templateValidationContextV1Schema.safeParse(value.target);
	assert(target.success && target.data.namespace === recoveryNamespace &&
		uuid.test(target.data.namespaceUid) && target.data.sourceCommit === recoveryPublication.source, error);
	const transport = value.imageTransport;
	if (selectsMirror)
		assert(transport && typeof transport === "object" && Object.keys(transport).sort().join(",") === "kind,pullSecretName" &&
			transport.kind === "isolated-mirror" && typeof transport.pullSecretName === "string" &&
			/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.exec(transport.pullSecretName)?.[0] === transport.pullSecretName, error);
	const approved = {
		schemaVersion: 1, owner: value.owner as string, actor: value.actor as string, target: target.data,
		imageDigest: value.imageDigest as string, architecture: "linux/amd64", receiptUid: value.receiptUid as string, expiresAt: value.expiresAt as number,
		...(selectsMirror && { imageTransport: { kind: "isolated-mirror" as const, pullSecretName: transport.pullSecretName as string } }),
	};
	const imageReference = codexTrialRepository + "@" + approved.imageDigest;
	return {
		approved, name: "ack-preflight-codex-" + approved.owner.slice(0, 8), imageReference,
		podImageReference: selectsMirror ? isolatedCodexMirrorReference(approved.imageDigest) : imageReference,
		binding: { owner: approved.owner, sha256: createHash("sha256").update(JSON.stringify(approved)).digest("hex") },
	};
}
export type QualificationScope = ReturnType<typeof readQualificationScope>;

export function assertQualificationFresh(scope: QualificationScope) {
	assert(Date.now() < scope.approved.expiresAt, "ACK_4405_QUALIFICATION_WINDOW_EXPIRED");
}

export function assertQualificationJob(scope: QualificationScope, job: ObjectValue) {
	assert(job.templateId === "codex" && job.transport === "paseo-sdk-pod" && job.resourceProfileRef &&
		job.placement?.nodeSelector?.["kubernetes.io/arch"] === "amd64" &&
		job.placement.nodeSelector.type === "virtual-kubelet" &&
		isDeepStrictEqual(job.validationContext, scope.approved.target) && job.imageReference === scope.imageReference &&
		job.imageDigest === scope.approved.imageDigest && job.sourceCommit === scope.approved.target.sourceCommit &&
		job.namespace === recoveryNamespace &&
		(!scope.approved.imageTransport || (job.imagePullSecret === undefined && job.imageCacheId === undefined)),
		"ACK_4405_QUALIFICATION_SCOPE_INVALID");
	assertQualificationFresh(scope);
}

const qualificationContainers = {
	runtime: { AGENT_INFRA_RUNTIME_TRANSPORT: "paseo-sdk-pod", AGENT_INFRA_RUNTIME_TEXT_ONLY: "true" },
	"pi-paseo": { AGENT_INFRA_PASEO_PROVIDER: "codex" },
};

export function assertQualificationPodImage(scope: QualificationScope, pod: ObjectValue) {
	const spec = pod.spec;
	const pull = scope.approved.imageTransport;
	assert(spec?.containers?.length === 2 &&
		Object.keys(qualificationContainers).every(name => spec.containers.some(
			(container: ObjectValue) => container.name === name && container.image === scope.podImageReference)) &&
		(!pull || (!spec.initContainers?.length && !spec.ephemeralContainers?.length &&
			hasOnlyImagePullSecret(spec.imagePullSecrets, pull.pullSecretName))),
		"ACK_4405_QUALIFICATION_POD_IMAGE_MISMATCH");
}

export function qualificationImageTransportEvidence(scope: QualificationScope) {
	if (!scope.approved.imageTransport) return undefined;
	return { kind: scope.approved.imageTransport.kind, imageReference: scope.podImageReference, scopeSha256: scope.binding.sha256 };
}

export function mirrorQualificationReadbackMatches(pod: ObjectValue, imageDigest: string, pullSecretName: string) {
	const reference = isolatedCodexMirrorReference(imageDigest);
	const statuses = pod.status?.containerStatuses;
	return hasOnlyImagePullSecret(pod.spec?.imagePullSecrets, pullSecretName) &&
		Array.isArray(statuses) && statuses.length === 2 &&
		Object.keys(qualificationContainers).every(name => statuses.some(status => {
			const imageId = typeof status.imageID === "string" && status.imageID.replace(/^docker-pullable:\/\//u, "");
			return status.name === name && status.image === reference &&
				(imageId === reference || imageId === imageDigest);
		}));
}

export function assertQualificationServiceAccount(scope: QualificationScope | undefined, account: ObjectValue) {
	if (!scope?.approved.imageTransport) return;
	const pullReferences = account?.imagePullSecrets;
	assert(account && (pullReferences === undefined || (Array.isArray(pullReferences) && pullReferences.length === 0)),
		"ACK_4405_QUALIFICATION_PULL_REFERENCE_MISMATCH");
}

function assertQualificationPod(scope: QualificationScope, pod: ObjectValue) {
	const spec = pod.spec;
	assertQualificationPodImage(scope, pod);
	assert(spec?.nodeSelector?.type === "virtual-kubelet" && spec.nodeSelector["kubernetes.io/arch"] === "amd64" &&
		!spec.nodeName);
	for (const [name, environment] of Object.entries(qualificationContainers)) {
		const container = spec.containers.find((entry: ObjectValue) => entry.name === name);
		for (const [key, value] of Object.entries(environment))
			assert(isDeepStrictEqual(container.env?.filter((entry: ObjectValue) => entry.name === key), [{ name: key, value }]));
	}
}

export function qualificationWindow(scope: QualificationScope) {
	const { approved, binding } = scope;
	const ns = recoveryNamespace, objectName = JSON.stringify(scope.name), actor = JSON.stringify(approved.actor);
	const metadata = { name, annotations: { "agent-infra.agora.io/qualification-scope": binding.sha256 } };
	const allowedVolumes = '["data","tmp","pi-requests","pi-sockets","pi-tmp"]';
	const pod = "dyn(object).spec";
	const pull = approved.imageTransport;
	const podPullScope = pull
		? ` && has(${pod}.imagePullSecrets) && ${pod}.imagePullSecrets.size() == 1 && ${pod}.imagePullSecrets[0].name == ${JSON.stringify(pull.pullSecretName)}`
		: "";
	const sdk = Object.entries(qualificationContainers).map(([container, environment]) => {
		const fields = Object.entries(environment).map(([key, value]) =>
			`c.env.filter(e, e.name == ${JSON.stringify(key)}).size() == 1 && c.env.exists(e, e.name == ${JSON.stringify(key)} && !has(e.valueFrom) && e.value == ${JSON.stringify(value)})`);
		return `${pod}.containers.exists(c, c.name == ${JSON.stringify(container)} && has(c.env) && ${fields.join(" && ")})`;
	}).join(" && ");
	// Workload identity, local volumes and credentials stay inside the issued temporary names.
	const podScope = `${pod}.automountServiceAccountToken == false && (${pod}.serviceAccountName == ${objectName} || (request.dryRun == true && ${pod}.serviceAccountName == "default"))` +
		` && ${pod}.nodeSelector["kubernetes.io/arch"] == "amd64" && ${pod}.nodeSelector["type"] == "virtual-kubelet"` +
		` && (!has(${pod}.nodeName) || ${pod}.nodeName == "")` +
		` && (!has(${pod}.hostNetwork) || !${pod}.hostNetwork) && (!has(${pod}.hostPID) || !${pod}.hostPID) && (!has(${pod}.hostIPC) || !${pod}.hostIPC)` +
		` && ${pod}.volumes.size() == 5 && ${pod}.volumes.all(v, v.name in ${allowedVolumes} && (v.name == "data" ? has(v.persistentVolumeClaim) && v.persistentVolumeClaim.claimName == ${objectName} : has(v.emptyDir)))` +
		` && !has(${pod}.initContainers) && !has(${pod}.ephemeralContainers) && ${pod}.containers.size() == 2 && ${sdk}` +
		podPullScope +
		` && ${pod}.containers.all(c, c.image == ${JSON.stringify(scope.podImageReference)} && c.securityContext.allowPrivilegeEscalation == false && (!has(c.securityContext.privileged) || !c.securityContext.privileged) && !has(c.envFrom) && (!has(c.env) || c.env.all(e, !has(e.valueFrom) ||` +
		` (!has(e.valueFrom.configMapKeyRef) && (!has(e.valueFrom.secretKeyRef) || e.valueFrom.secretKeyRef.name == ${objectName})))))`;
	const pvc = "dyn(object).spec";
	const policySelector = "dyn(object).spec.podSelector";
	const pvcScope = `(!has(${pvc}.volumeName) || ${pvc}.volumeName == "") && !has(${pvc}.dataSource) && !has(${pvc}.dataSourceRef) && !has(${pvc}.selector)`;
	const roleRef = (kind: string) => ({ apiGroup: "rbac.authorization.k8s.io", kind, name });
	const rbac = "rbac.authorization.k8s.io/v1";
	const subjects = [{ apiGroup: "rbac.authorization.k8s.io", kind: "User", name: approved.actor }];
	const rules = qualificationResources.flatMap(({ group: resourceGroup, resource }) => [
		{ apiGroups: [resourceGroup], resources: [resource], verbs: ["create"] },
		{ apiGroups: [resourceGroup], resources: [resource], resourceNames: [scope.name],
			verbs: resource === "secrets" ? ["get", "delete"] : ["get", "delete", "list", "watch"] },
	]);
	const valid = (expression: string) => ({ expression, message: denial, reason: "Forbidden" });
	return { apiVersion: "v1", kind: "List", items: [
		{ apiVersion, kind: guardKinds[0], metadata, spec: {
			failurePolicy: "Fail",
			matchConstraints: { matchPolicy: "Exact", namespaceSelector: {}, objectSelector: {}, resourceRules: [
				{ apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE"], resources: qualificationResources.filter(row => !row.group).map(row => row.resource), scope: "Namespaced" },
				{ apiGroups: [network], apiVersions: ["v1"], operations: ["CREATE"], resources: ["networkpolicies"], scope: "Namespaced" },
			] },
			matchConditions: [{ name: "qualification-identity-or-reserved-name", expression:
				`request.userInfo.username == ${actor} || (request.namespace == ${JSON.stringify(ns)} && has(object.metadata.name) && object.metadata.name == ${objectName})` }],
			validations: [
				valid(`request.userInfo.username == ${actor} && request.namespace == ${JSON.stringify(ns)} && dyn(namespaceObject.metadata).uid == ${JSON.stringify(approved.target.namespaceUid)}`),
				valid(`has(object.metadata.name) && object.metadata.name == ${objectName} && !has(object.metadata.generateName) && !has(object.metadata.ownerReferences) && has(object.metadata.labels) && ${JSON.stringify(ownerLabel)} in object.metadata.labels && object.metadata.labels[${JSON.stringify(ownerLabel)}] == ${JSON.stringify(approved.owner)}`),
				valid(`request.resource.resource != "pods" || (${podScope})`),
				valid(`request.resource.resource != "persistentvolumeclaims" || (${pvcScope})`),
				valid(`request.resource.resource != "networkpolicies" || (has(${policySelector}.matchLabels) && ${JSON.stringify(ownerLabel)} in ${policySelector}.matchLabels && ${policySelector}.matchLabels[${JSON.stringify(ownerLabel)}] == ${JSON.stringify(approved.owner)})`),
				valid('request.resource.resource != "serviceaccounts" || (dyn(object).automountServiceAccountToken == false && !has(dyn(object).secrets)' +
					(pull ? ' && !has(dyn(object).imagePullSecrets)' : '') + ')'),
				valid('request.resource.resource != "secrets" || dyn(object).type == "Opaque"'),
			],
		} },
		{ apiVersion, kind: guardKinds[1], metadata, spec: { policyName: name, validationActions: ["Deny"] } },
		{ apiVersion: rbac, kind: "Role", metadata: { ...metadata, namespace: ns }, rules: [
			...rules,
			{ apiGroups: [""], resources: ["pods/exec", "pods/portforward"], resourceNames: [scope.name], verbs: ["get", "create"] },
			{ apiGroups: [""], resources: ["secrets"], resourceNames: [candidateReceiptName], verbs: ["get", "patch"] },
		] },
		{ apiVersion: rbac, kind: "RoleBinding", metadata: { ...metadata, namespace: ns }, roleRef: roleRef("Role"), subjects },
		{ apiVersion: rbac, kind: "ClusterRole", metadata, rules: [{ apiGroups: [group], resources: guardResources, resourceNames: [name], verbs: ["get"] }] },
		{ apiVersion: rbac, kind: "ClusterRoleBinding", metadata, roleRef: roleRef("ClusterRole"), subjects },
	] };
}

export function qualificationAbsence(scope: QualificationScope, kube: Kube) {
	for (const { resource, group: resourceGroup } of qualificationResources) {
		const qualified = resourceGroup ? `${resource}.${resourceGroup}` : resource;
		assert(!kube(["get", qualified, scope.name, "--ignore-not-found", "-o", "json"]).trim(),
			"ACK_4405_QUALIFICATION_RESOURCE_OCCUPIED");
	}
}

export function qualificationGuardStamps(scope: QualificationScope, kube: Kube) {
	const expected = qualificationWindow(scope).items.filter(item => item.kind === guardKinds[0] || item.kind === guardKinds[1]);
	try {
		return expected.map(desired => {
			const observed = JSON.parse(kube(["get", desired.kind, name, "-o", "json"]));
			assert(observed?.apiVersion === apiVersion && observed.kind === desired.kind &&
				observed.metadata?.name === name && observed.metadata.uid && observed.metadata.resourceVersion && !observed.metadata.deletionTimestamp &&
				observed.metadata.annotations?.["agent-infra.agora.io/qualification-scope"] === desired.metadata.annotations["agent-infra.agora.io/qualification-scope"] &&
				isDeepStrictEqual(observed.spec, desired.spec));
			if (desired.kind === guardKinds[0]) {
				const generation = observed.metadata.generation;
				assert(Number.isSafeInteger(generation) && generation > 0 && observed.status?.observedGeneration === generation &&
					observed.status.typeChecking && !observed.status.typeChecking.expressionWarnings?.length);
			}
			return [observed.metadata.uid as string, observed.metadata.resourceVersion as string];
		});
	} catch {
		throw new Error("ACK_4405_QUALIFICATION_GUARD_UNVERIFIED");
	}
}

function verifyEffectiveRules(scope: QualificationScope, kube: Kube, maintenanceReads: MaintenanceReads) {
	const request = { apiVersion: "authorization.k8s.io/v1", kind: "SelfSubjectRulesReview", spec: { namespace: recoveryNamespace } };
	const response = JSON.parse(kube(["create", "--raw", "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews", "-f", "-"], JSON.stringify(request)));
	const { status } = response;
	assert(response.apiVersion === request.apiVersion && response.kind === request.kind &&
		status?.incomplete === false && !status.evaluationError && Array.isArray(status.resourceRules));
	const issued = qualificationWindow(scope).items.flatMap(item => item.rules ?? []);
	const allowed: ResourceRule[] = [
		...issued,
		{ apiGroups: [""], resources: ["secrets"], verbs: ["get"], resourceNames: maintenanceReads.secrets },
		{ apiGroups: [""], resources: ["namespaces"], verbs: ["get"], resourceNames: ["kube-system", recoveryNamespace] },
		{ apiGroups: [""], resources: ["nodes"], verbs: ["get"] },
		{ apiGroups: [""], resources: ["pods"], verbs: ["list"] },
		{ apiGroups: ["apps"], resources: ["deployments", "replicasets", "statefulsets"], verbs: ["list"] },
		{ apiGroups: ["batch"], resources: ["jobs"], verbs: ["list"] },
		{ apiGroups: ["agents.x-k8s.io"], resources: ["sandboxes"], verbs: ["list"] },
		{ apiGroups: ["apps"], resources: ["deployments"], verbs: ["get"], resourceNames: maintenanceReads.deployments },
		{ apiGroups: ["apps"], resources: ["deployments"], verbs: ["watch", "patch"], resourceNames: ["agent-infra-worker"] },
		{ apiGroups: ["authentication.k8s.io"], resources: ["selfsubjectreviews"], verbs: ["create"] },
		{ apiGroups: ["authorization.k8s.io"], resources: ["selfsubjectrulesreviews", "selfsubjectaccessreviews"], verbs: ["create"] },
	];
	const strings = (values: unknown): values is string[] => Array.isArray(values) && values.every(value => typeof value === "string" && !value.includes("*"));
	for (const rule of status.resourceRules) {
		const { apiGroups, resources, verbs, resourceNames = [] } = rule;
		assert(strings(apiGroups) && apiGroups.length && strings(resources) && resources.length &&
			strings(verbs) && verbs.length && strings(resourceNames));
		for (const apiGroup of apiGroups) for (const resource of resources) for (const verb of verbs) {
			assert((resourceNames.length ? resourceNames : [undefined]).every(name => allowed.some(entry =>
				entry.apiGroups.includes(apiGroup) && entry.resources.includes(resource) && entry.verbs.includes(verb) &&
				(!entry.resourceNames || name !== undefined && entry.resourceNames.includes(name)))));
		}
	}
}

function verifyPermissions(scope: QualificationScope, kube: Kube, maintenanceReads: MaintenanceReads) {
	const ns = recoveryNamespace;
	const attributes = (resource: string, resourceGroup = "", namespace: string | undefined = ns) => ({ resource, group: resourceGroup, namespace });
	const review = (row: ResourceAttribute, allowed: boolean) => {
		const data = JSON.stringify({ apiVersion: "authorization.k8s.io/v1", kind: "SelfSubjectAccessReview", spec: { resourceAttributes: row } });
		const { status } = JSON.parse(kube(["create", "--raw", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", "-f", "-"], data));
		// An omitted allowed field in a valid Kubernetes negative response means false.
		assert(!status?.evaluationError && status && (status.allowed === true) === allowed);
	};
	try {
		assert(JSON.parse(kube(["auth", "whoami", "-o", "json"])).status?.userInfo?.username === scope.approved.actor);
		verifyEffectiveRules(scope, kube, maintenanceReads);
		for (const { resource, group: resourceGroup } of qualificationResources) {
			const resourceAttributes = attributes(resource, resourceGroup);
			review({ ...resourceAttributes, verb: "create" }, true);
			for (const verb of resource === "secrets" ? ["get", "delete"] : ["get", "delete", "list", "watch"])
				review({ ...resourceAttributes, name: scope.name, verb }, true);
			if (resource !== "secrets") review({ ...resourceAttributes, verb: "delete", name: "ack4405-unapproved-resource" }, false);
		}
		for (const verb of ["get", "patch"]) review({ ...attributes("secrets"), name: candidateReceiptName, verb }, true);
		for (const verb of ["get", "list", "watch", "delete", "patch", "update"])
			review({ ...attributes("secrets"), verb }, false);
		for (const verb of ["get", "delete", "patch"])
			review({ ...attributes("secrets"), name: "ack4405-unapproved-resource", verb }, false);
		for (const subresource of ["exec", "portforward"]) for (const verb of ["get", "create"]) {
			review({ ...attributes("pods"), subresource, name: scope.name, verb }, true);
			review({ ...attributes("pods"), subresource, name: "agent-infra-worker", verb }, false);
		}
		for (const [resourceGroup, resource, targetNamespace] of [
			["", "namespaces", ""], ...guardResources.map(resource => [group, resource, ""]),
			["rbac.authorization.k8s.io", "roles", ns], ["rbac.authorization.k8s.io", "rolebindings", ns],
			["rbac.authorization.k8s.io", "clusterroles", ""], ["rbac.authorization.k8s.io", "clusterrolebindings", ""],
		] as const) {
			for (const verb of ["create", "update", "patch", "delete"])
				review({ group: resourceGroup, resource, namespace: targetNamespace || undefined, verb, ...(verb === "create" ? {} : { name: resource === "namespaces" ? ns : name }) }, false);
		}
	} catch {
		throw new Error("ACK_4405_QUALIFICATION_PERMISSION_UNVERIFIED");
	}
}

export function verifyQualificationWindow(scope: QualificationScope, kube: Kube, objects: ObjectValue[], maintenanceReads: MaintenanceReads) {
	const stamps = qualificationGuardStamps(scope, kube);
	verifyPermissions(scope, kube, maintenanceReads);
	qualificationAbsence(scope, kube);
	const expectedDenial = `ValidatingAdmissionPolicy '${name}' with binding '${name}' denied request: ${denial}`;
	try {
		for (const { group: resourceGroup, resource, kind, apiVersion: version } of qualificationResources) {
			const object = objects.find(item => item.kind === kind);
			assert(object?.apiVersion === version && object.metadata?.name === scope.name &&
				object.metadata.namespace === recoveryNamespace && object.metadata.labels?.[ownerLabel] === scope.approved.owner);
			const path = resourceGroup ? "/apis/" + version : "/api/v1";
			const create = (value: ObjectValue) => kube(["create", "--raw", `${path}/namespaces/${recoveryNamespace}/${resource}?dryRun=All`, "-f", "-"], JSON.stringify(value));
			const accepted = JSON.parse(create(object));
			assert(accepted.apiVersion === version && accepted.kind === kind && accepted.metadata?.name === scope.name &&
				accepted.metadata.namespace === recoveryNamespace && accepted.metadata.labels?.[ownerLabel] === scope.approved.owner);
			if (kind === "Pod") assertQualificationPod(scope, accepted);
			if (kind === "ServiceAccount") assertQualificationServiceAccount(scope, accepted);
			const denied = (value: ObjectValue) => {
				let rejected = false;
				try {
					create(value);
				} catch (error) {
					const response = error as { status?: number; stderr?: string };
					rejected = response.status === 1 && Boolean(response.stderr?.startsWith("Error from server (Forbidden):") && response.stderr.includes(expectedDenial));
				}
				assert(rejected);
			};
			const foreign = scope.name + "-denied";
			denied({ ...object, metadata: { ...object.metadata, name: foreign } });
			if (kind === "Pod") {
				if (scope.approved.imageTransport) {
					const mixed = structuredClone(object);
					mixed.spec.containers[1].image = scope.imageReference;
					denied(mixed);
					for (const secretRefs of [[], [{ name: foreign }], [...object.spec.imagePullSecrets, { name: foreign }]]) {
						denied({ ...object, spec: { ...object.spec, imagePullSecrets: secretRefs } });
					}
				}
				const placement = structuredClone(object);
				placement.spec.nodeSelector.type = "ordinary";
				denied(placement);
				const transport = structuredClone(object);
				transport.spec.containers.find((container: ObjectValue) => container.name === "runtime").env
					.find((entry: ObjectValue) => entry.name === "AGENT_INFRA_RUNTIME_TRANSPORT").value = "native";
				denied(transport);
				const mount = structuredClone(object);
				mount.spec.volumes.find((volume: ObjectValue) => volume.name === "data").persistentVolumeClaim.claimName = foreign;
				denied(mount);
				const credential = structuredClone(object);
				credential.spec.containers[0].env.push({ name: "FOREIGN_CREDENTIAL", valueFrom: { secretKeyRef: { name: foreign, key: "synthetic" } } });
				denied(credential);
				denied({ ...object, spec: { ...object.spec, automountServiceAccountToken: true } });
			}
			if (kind === "ServiceAccount" && scope.approved.imageTransport)
				denied({ ...object, imagePullSecrets: [{ name: foreign }] });
			if (kind === "Secret") denied({
				...object, type: "kubernetes.io/service-account-token",
				metadata: { ...object.metadata, annotations: { ...object.metadata.annotations, "kubernetes.io/service-account.name": "default" } },
			});
		}
		assert(isDeepStrictEqual(qualificationGuardStamps(scope, kube), stamps));
		return stamps;
	} catch {
		throw new Error("ACK_4405_QUALIFICATION_GUARD_UNVERIFIED");
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		assert(process.argv.length === 3);
		const input = await privateJson(process.argv[2]!);
		process.stdout.write(JSON.stringify(qualificationWindow(readQualificationScope(input))) + "\n");
	} catch {
		process.stderr.write("ACK_4405_QUALIFICATION_SCOPE_INVALID\n");
		process.exitCode = 1;
	}
}
