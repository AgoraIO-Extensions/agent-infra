import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { PreviewSlot } from "./preview-slot.ts";

export type InputSlot = Exclude<PreviewSlot, "p1">;
export const control = "agent-infra-preview-control";
export const rbac = "rbac.authorization.k8s.io";
export const admission = "admissionregistration.k8s.io";
export const marker = "agent-infra.agora.io/preview-input-installation";
export const inventoryNamespace = "agent-infra.agora.io/preview-inventory-namespace-uid";
export const recoveryInventoryResources = [
	["apps", "daemonsets"],
	["batch", "cronjobs"],
	["", "replicationcontrollers"],
] as const;
const annotation = "agent-infra.agora.io/";
const subjectPrefix = "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:";
const privateRepositoryPattern = /^ssh:\/\/git@([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\/ai\/helm\.git$/u;

export function previewInputRepositoryHost(value: unknown) {
	return typeof value === "string" ? privateRepositoryPattern.exec(value)?.[1] : undefined;
}

export function isPreviewInputStorageClass(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(value);
}

const descriptorKeys = [
	"slot", "privateSource", "repository", "installerSha256", "installerGroupsSha256", "controlUid",
	"legacyUid", "keyFile", "knownHostsFile", "keyFingerprint", "storageClass",
] as const;

export function parsePreviewInputDescriptor(value: unknown, slot: InputSlot) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const descriptor = value as Record<(typeof descriptorKeys)[number], string>;
	const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
	const digest = /^[a-f0-9]{64}$/u;
	const host = previewInputRepositoryHost(descriptor.repository);
	if (Object.keys(descriptor).length !== descriptorKeys.length ||
		!descriptorKeys.every((key) => typeof descriptor[key] === "string") ||
		descriptor.slot !== slot || !host || !/^[a-f0-9]{40}$/u.test(descriptor.privateSource) ||
		!uuid.test(descriptor.controlUid) || !uuid.test(descriptor.legacyUid) ||
		!digest.test(descriptor.installerSha256) || !digest.test(descriptor.installerGroupsSha256) ||
		!/^SHA256:[A-Za-z0-9+/]{43}$/u.test(descriptor.keyFingerprint) ||
		!isPreviewInputStorageClass(descriptor.storageClass)) return;
	return { descriptor, host };
}

export const publisher = subjectPrefix + "preview-inputs";
export const writer = subjectPrefix + "preview";
export const namespaceFor = (slot: InputSlot) => "agent-infra-preview-" + slot;
export type GuardProfile = {
	slot: InputSlot;
	installationId: string;
	namespaceUid?: string;
	clusterUid: string;
	host: string;
	ingressClass: string;
	issuer: string;
	storageClass: string;
	pullSecret: string;
	imagePrefix: string;
	releasePrefix: string;
};

type Fields = Record<string, string>;
export type KubeObject = {
	apiVersion: string;
	kind: string;
	metadata: {
		name: string;
		namespace?: string;
		annotations?: Fields;
		labels?: Fields;
		uid?: string;
		resourceVersion?: string;
		generation?: number;
		deletionTimestamp?: string;
		ownerReferences?: unknown[];
	};
	spec?: AdmissionSpec;
	status?: {
		observedGeneration?: number;
		typeChecking?: { expressionWarnings?: unknown[] };
	};
	rules?: ReturnType<typeof permission>[];
	type?: string;
	immutable?: boolean;
	data?: Fields;
};
type Expression = { expression: string; message: string };
type Rule = ReturnType<typeof rule>;
type AdmissionSpec = {
	failurePolicy?: string;
	matchConstraints?: { matchPolicy?: string; resourceRules: Rule[] };
	matchConditions?: { name: string; expression: string }[];
	variables?: { name: string; expression: string }[];
	validations?: Expression[];
	policyName?: string;
	validationActions?: string[];
};
const rule = (apiGroups: string[], resources: string[], operations: string[], scope?: string) => ({
	apiGroups,
	apiVersions: ["v1"],
	resources,
	operations,
	...(scope ? { scope } : {}),
});

const literal = (value: string) => "'" + value + "'";
const validation = (slot: InputSlot, code: string, expression: string) => ({
	expression: expression.replace(/\s+/gu, " ").trim(),
	message: slot.toUpperCase() + "_" + code,
});
const variable = (name: string, expression: string) => ({ name, expression });
const condition = variable;
const active = "request.userInfo.username == " + literal(writer);
const target = "(request.operation == 'DELETE' ? oldObject : object)";
const currentWrite = ["CREATE", "UPDATE"];
const lifecycle = [...currentWrite, "DELETE"];

export function deployMatch(slot: InputSlot) {
	const namespace = namespaceFor(slot);
	return `${active} && (${[
		`(request.resource.resource == 'namespaces' && ${target}.metadata.name == '${namespace}')`,
		`(request.resource.resource == 'rolebindings' && request.namespace == '${namespace}')`,
		`(request.resource.resource == 'imagecaches' && ${target}.metadata.name.matches('^${namespace}-cache-[0-9a-f]{20}$'))`,
	].join(" || ")})`;
}

export function deployValidations(profile: Pick<GuardProfile,
	"slot" | "pullSecret" | "imagePrefix" | "releasePrefix" | "installationId">) {
	const { slot, pullSecret, imagePrefix, releasePrefix, installationId } = profile;
	const namespace = namespaceFor(slot);
	return [
		validation(
			slot,
			"NAMESPACE_SCOPE",
			`
			request.resource.resource != 'namespaces' ||
			(${target}.metadata.name == '${namespace}' &&
			 has(${target}.metadata.labels) && ${target}.metadata.labels['${annotation}environment'] == '${slot}' &&
			 ${target}.metadata.labels['${annotation}bootstrap-id'] == '${installationId}' &&
			 (request.operation == 'DELETE' ||
			  (object.metadata.labels['pod-security.kubernetes.io/enforce'] == 'baseline' &&
			   object.metadata.labels['pod-security.kubernetes.io/enforce-version'] == 'v1.36')))
		`,
		),
		validation(
			slot,
			"ROLE_BINDING_SCOPE",
			`
			request.resource.resource != 'rolebindings' || (request.namespace == '${namespace}' &&
			size(object.subjects) == 1 && object.roleRef.apiGroup == '${rbac}' &&
			((object.metadata.name == '${namespace}-deployer' && object.roleRef.kind == 'ClusterRole' &&
			  object.roleRef.name == object.metadata.name && object.subjects[0].kind == 'User' &&
			  object.subjects[0].apiGroup == '${rbac}' && object.subjects[0].name == '${writer}') ||
			 (object.metadata.name == 'preview-slot-status' && object.roleRef.kind == 'Role' &&
			  object.roleRef.name == object.metadata.name && object.subjects[0].kind == 'User' &&
			  object.subjects[0].apiGroup == '${rbac}' && object.subjects[0].name == '${writer}') ||
			 (object.metadata.name in ['agent-infra-worker','agent-infra-operations'] &&
			  object.roleRef.kind == 'Role' && object.roleRef.name == object.metadata.name &&
			  object.subjects[0].kind == 'ServiceAccount' && object.subjects[0].name == 'agent-infra-worker' &&
			  (!has(object.subjects[0].namespace) || object.subjects[0].namespace == '${namespace}'))))
		`,
		),
		validation(
			slot,
			"IMAGE_CACHE_SCOPE",
			`
			request.resource.resource != 'imagecaches' ||
			(${target}.metadata.name.matches('^${namespace}-cache-[0-9a-f]{20}$') &&
			 has(${target}.metadata.labels) && ${target}.metadata.labels['${annotation}cache-owner'] == '${namespace}' &&
			 (request.operation == 'CREATE' || (has(oldObject.metadata.labels) &&
			  oldObject.metadata.labels['${annotation}cache-owner'] == '${namespace}')) &&
			 (request.operation == 'DELETE' || (object.spec.imagePullSecrets == ['${namespace}:${pullSecret}'] &&
			  object.spec.imageCacheSize == 20 && size(object.spec.images) > 0 && size(object.spec.images) <= 8 &&
			  object.spec.images.all(i, (i.startsWith('${releasePrefix}/') ||
			   i.startsWith('${imagePrefix}/postgres@')) && i.matches('@sha256:[a-f0-9]{64}$')) &&
			  !has(object.metadata.ownerReferences) && (!has(object.metadata.annotations) ||
			   object.metadata.annotations.all(k, k in ['meta.helm.sh/release-name','meta.helm.sh/release-namespace',
			    'k8s.aliyun.com/imc-enable-reuse','k8s.aliyun.com/imc-enable-flash'] ||
			    (request.operation == 'UPDATE' && has(oldObject.metadata.annotations) &&
			     k in oldObject.metadata.annotations && object.metadata.annotations[k] == oldObject.metadata.annotations[k]))))))
		`,
		),
	];
}

function creator(profile: GuardProfile): AdmissionSpec {
	const { slot, installationId } = profile;
	const creator = annotation + slot + "-created-attempt";
	const branch = annotation + slot + "-created-branch-sha256";
	return {
		matchConstraints: {
			resourceRules: [rule([""], ["namespaces", "namespaces/status", "namespaces/finalize"], currentWrite)],
		},
		matchConditions: [condition("selected-slot", `object.metadata.name == '${namespaceFor(slot)}'`)],
		variables: [variable("attempt", literal(creator)), variable("branch", literal(branch))],
		validations: [
			validation(
				slot,
				"NAMESPACE_CREATOR_REQUIRED",
				`
				request.operation != 'CREATE' || (has(object.metadata.annotations) &&
				variables.attempt in object.metadata.annotations && variables.branch in object.metadata.annotations &&
				${active} && object.metadata.annotations[variables.attempt].matches('^[1-9][0-9]{0,15}/[1-9][0-9]{0,8}$') &&
				object.metadata.annotations[variables.branch].matches('^[a-f0-9]{64}$') &&
				has(object.metadata.labels) && object.metadata.labels['${annotation}bootstrap-id'] == '${installationId}')
			`,
			),
			validation(
				slot,
				"NAMESPACE_CREATOR_IMMUTABLE",
				`
				request.operation != 'UPDATE' || [variables.attempt, variables.branch].all(k,
				oldObject.metadata.?annotations.orValue({})[?k] == object.metadata.?annotations.orValue({})[?k])
			`,
			),
		],
	};
}

function deployment(profile: GuardProfile): AdmissionSpec {
	return {
		matchConstraints: {
			resourceRules: [
				rule([""], ["namespaces"], lifecycle),
				rule([rbac], ["rolebindings"], currentWrite),
				rule(["eci.alibabacloud.com"], ["imagecaches"], lifecycle),
			],
		},
		matchConditions: [condition("selected-preview-writer", deployMatch(profile.slot))],
		validations: deployValidations(profile),
	};
}

export function previewInputVolumeValidation(slot: InputSlot, storageClass: string) {
	return validation(slot, "VOLUME_SCOPE", `
		request.resource.resource != 'persistentvolumeclaims' || (object.spec.storageClassName == '${storageClass}' &&
		!has(object.spec.dataSourceRef) && !has(object.spec.dataSource) && !has(object.spec.selector) &&
		(!has(object.spec.volumeName) || (oldObject != null && has(oldObject.spec.volumeName) &&
		oldObject.spec.volumeName == object.spec.volumeName)))
	`);
}

function namespaceObjectGarbageCollector() {
	return `request.operation == 'DELETE' && has(namespaceObject.metadata.deletionTimestamp) &&
		request.userInfo.username in ['system:serviceaccount:kube-system:namespace-controller',
		'system:serviceaccount:kube-system:generic-garbage-collector','system:kube-controller-manager']`;
}

export function candidateMarker(profile: Pick<GuardProfile, "slot">): AdmissionSpec {
	const namespace = namespaceFor(profile.slot);
	return {
		matchConstraints: { resourceRules: [rule([""], ["secrets"], lifecycle)] },
		matchConditions: [condition("candidate-marker", `request.namespace == '${namespace}' &&
			${target}.metadata.name == 'preview-slot-status'`)],
		validations: [validation(profile.slot, "CANDIDATE_MARKER_WRITER", `
			${active} || (${namespaceObjectGarbageCollector()})
		`)],
	};
}

export function candidateOperations(profile: Pick<GuardProfile, "slot">): AdmissionSpec {
	const namespace = namespaceFor(profile.slot);
	const deployer = `(${active})`;
	const worker = `request.userInfo.username == 'system:serviceaccount:${namespace}:agent-infra-worker' &&
		'authentication.kubernetes.io/pod-uid' in request.userInfo.extra &&
		size(request.userInfo.extra['authentication.kubernetes.io/pod-uid']) == 1`;
	const podUid = "request.userInfo.extra['authentication.kubernetes.io/pod-uid'][0] + '.'";
	const safeEntries = `object.data.all(k, k in ['gate','open','retired'] ||
		(k.matches('^decision[.][a-f0-9-]{36}$') && object.data[k].matches('^[a-f0-9-]{36}[.][a-f0-9]{64}$')))`;
	return {
		matchConstraints: { resourceRules: [rule([""], ["configmaps"], lifecycle)] },
		matchConditions: [condition("candidate-decisions", `request.namespace == '${namespace}' &&
			${target}.metadata.name == 'preview-claude-paseo-decisions'`)],
		validations: [validation(profile.slot, "CANDIDATE_RECORD_WRITER", `
			(${namespaceObjectGarbageCollector()}) ||
			(
				(request.operation == 'CREATE' && ${deployer} && 'gate' in object.data &&
					object.data['open'] == 'false' && !has(object.binaryData) &&
					(size(object.data) == 2 || (size(object.data) == 3 && 'retired' in object.data && object.data['retired'] == 'true'))) ||
				(request.operation == 'UPDATE' && ${safeEntries} &&
					size(object.data) <= 131 && 'gate' in object.data && object.data['open'] in ['true','false'] &&
					(!('retired' in object.data) || (object.data['retired'] == 'true' && object.data['open'] == 'false')) &&
					!has(object.binaryData) && object.metadata.?ownerReferences == oldObject.metadata.?ownerReferences &&
					(
						(${deployer} && oldObject.data.all(k, k in ['gate','open','retired'] || (k in object.data && oldObject.data[k] == object.data[k])) &&
							object.data.all(k, k in ['gate','open','retired'] || (k in oldObject.data && oldObject.data[k] == object.data[k])) &&
							((object.data['gate'] == oldObject.data['gate'] &&
								(!('retired' in oldObject.data) || ('retired' in object.data && object.data['retired'] == 'true'))) ||
								(oldObject.data['open'] == 'false' && 'retired' in oldObject.data &&
									object.data['open'] == 'false' && size(oldObject.data) == 3))) ||
						(${worker} && object.data['gate'] == oldObject.data['gate'] && object.data['open'] == oldObject.data['open'] &&
							(oldObject.data.all(k, k in object.data && oldObject.data[k] == object.data[k]) &&
								oldObject.data['open'] == 'true' && size(object.data) == size(oldObject.data) + 1 &&
								object.data.all(k, k in oldObject.data || object.data[k].startsWith(${podUid})) ||
								object.data.all(k, k in oldObject.data && oldObject.data[k] == object.data[k]) &&
								size(object.data) == size(oldObject.data) - 1 &&
								oldObject.data.all(k, k in object.data || oldObject.data[k].startsWith(${podUid}))))
					)
				) ||
				(request.operation == 'DELETE' && ${deployer} && oldObject.data['open'] == 'false' &&
					'retired' in oldObject.data && size(oldObject.data) == 3)
			)
		`)],
	};
}

function sourceSampleSchedulerUpdate(profile: GuardProfile) {
	const hint = "'kubernetes.io/preferred-scheduling-node'";
	const before = "oldObject.metadata.annotations";
	const after = "object.metadata.annotations";
	// A shared resource policy type-checks each expression for every matched kind.
	const oldPod = "dyn(oldObject)";
	const newPod = "dyn(object)";
	return `
		request.operation == 'UPDATE' && request.resource.resource == 'pods' && request.?subResource.orValue('') == '' &&
		request.userInfo.username == 'system:kube-scheduler' &&
		namespaceObject.metadata.name == '${namespaceFor(profile.slot)}' &&
		!has(namespaceObject.metadata.deletionTimestamp) &&
		${profile.namespaceUid ? `dyn(namespaceObject).metadata.uid == '${profile.namespaceUid}' &&` : ""}
		namespaceObject.metadata.labels['${annotation}environment'] == '${profile.slot}' &&
		namespaceObject.metadata.labels['${annotation}bootstrap-id'] == '${profile.installationId}' &&
		oldObject.metadata.name == object.metadata.name &&
		oldObject.metadata.namespace == object.metadata.namespace && object.metadata.namespace == namespaceObject.metadata.name &&
		oldObject.metadata.uid == object.metadata.uid &&
		oldObject.metadata.resourceVersion == object.metadata.resourceVersion &&
		oldObject.metadata.?generateName == object.metadata.?generateName &&
		oldObject.metadata.?generation == object.metadata.?generation &&
		oldObject.metadata.?creationTimestamp == object.metadata.?creationTimestamp &&
		!has(oldObject.metadata.deletionTimestamp) && !has(object.metadata.deletionTimestamp) &&
		oldObject.metadata.?deletionGracePeriodSeconds == object.metadata.?deletionGracePeriodSeconds &&
		oldObject.metadata.?ownerReferences == object.metadata.?ownerReferences &&
		oldObject.metadata.?finalizers == object.metadata.?finalizers &&
		oldObject.metadata.?labels == object.metadata.?labels &&
		oldObject.metadata.labels['${annotation}preview-source-sample'] == oldObject.metadata.name &&
		has(oldObject.metadata.annotations) && has(object.metadata.annotations) &&
		${before}[?'${annotation}source-sample-namespace-uid'].orValue('') == dyn(namespaceObject).metadata.uid &&
		${before}[?'${annotation}source-sample-installation-id'].orValue('') == '${profile.installationId}' &&
		${before}[?'${annotation}source-sample-run'].orValue('').matches('^[1-9][0-9]{0,15}$') &&
		${before}[?'${annotation}source-sample-attempt'].orValue('').matches('^[1-9][0-9]{0,8}$') &&
		${before}[?'${annotation}source-sample-source'].orValue('').matches('^[a-f0-9]{40}$') &&
		${before}[?'${annotation}source-sample-binding'].orValue('').matches('^[a-f0-9]{64}$') &&
		${before}[?'${annotation}source-sample-expires-at'].orValue('').matches('^[0-9TZ:.-]{20,24}$') &&
		${hint} in ${after} && size(${after}[${hint}]) <= 255 &&
		${after}[${hint}].matches('^virtual-kubelet-[a-z0-9]([a-z0-9-]{0,45}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*/1$') &&
		${before}.all(k, k in ${after} && ${before}[k] == ${after}[k]) &&
		${after}.all(k, k == ${hint} || k in ${before}) &&
		${oldPod}.spec == ${newPod}.spec && ${oldPod}.?status == ${newPod}.?status &&
		${oldPod}.spec.?nodeName.orValue('') == '' &&
		size(${oldPod}.spec.?schedulingGates.orValue([])) == 0 &&
		${oldPod}.spec.?schedulerName.orValue('default-scheduler') == 'default-scheduler' &&
		${oldPod}.spec.?nodeSelector.orValue({}) == {'type':'virtual-kubelet','kubernetes.io/arch':'amd64'} &&
		${oldPod}.spec.?tolerations.orValue([]).exists(t, t.key == 'virtual-kubelet.io/provider' &&
			t.operator == 'Equal' && t.value == 'alibabacloud' && t.effect == 'NoSchedule') &&
		${oldPod}.status.phase == 'Pending' &&
		size(${oldPod}.status.?containerStatuses.orValue([])) == 0 &&
		size(${oldPod}.status.?initContainerStatuses.orValue([])) == 0 &&
		size(${oldPod}.status.?ephemeralContainerStatuses.orValue([])) == 0
	`;
}

export function previewResourceScope(profile: GuardProfile, sampling = true, schedulerHint = true): AdmissionSpec {
	const { slot, host, ingressClass, issuer, storageClass, releasePrefix } = profile;
	const namespace = namespaceFor(slot);
	const resource = "request.resource.resource";
	const sampleName = "^preview-source-[0-9a-f]{32}$";
	const sample = `${target}.metadata.name.matches('${sampleName}')`;
	const sampleLabel = annotation + "preview-source-sample";
	const qualifiedHost = (name: string) => `(${name} == '${host}' || ${name}.endsWith('.${host}'))`;
	return {
		matchConstraints: {
			resourceRules: [
				rule([""], ["pods", "services", "persistentvolumeclaims"], currentWrite),
				rule([""], ["secrets"], lifecycle),
				...(sampling ? [
					rule([""], ["configmaps"], lifecycle),
					rule([""], ["pods"], ["DELETE"]),
					rule(["networking.k8s.io"], ["networkpolicies"], lifecycle),
				] : []),
				rule(["networking.k8s.io"], ["ingresses"], currentWrite),
				rule(["cert-manager.io"], ["certificates"], currentWrite),
			],
		},
		matchConditions: [
			condition(
				"selected-workloads",
				`request.namespace == '${namespace}' && ` + (sampling ? `((${resource} in ['pods','configmaps','networkpolicies'] && ${sample}) || ` +
					`(!(${resource} in ['configmaps','networkpolicies']) && ` : '') + `(${resource} in ['pods','secrets'] || ` +
					`(${resource} == 'persistentvolumeclaims' && request.operation == 'CREATE') || ${active} || ` +
					`request.userInfo.username.startsWith('system:serviceaccount:${namespace}:'))` + (sampling ? '))' : ''),
			),
		],
		validations: [
			...(sampling ? [validation(slot, "SOURCE_SAMPLE_SCOPE", `
				!(${resource} in ['pods','configmaps','networkpolicies']) || !(${sample}) ||
				(${active} && has(${target}.metadata.labels) &&
				 has(${target}.metadata.annotations) &&
				 ${target}.metadata.labels['${sampleLabel}'] == ${target}.metadata.name &&
				 ${target}.metadata.annotations['${annotation}source-sample-binding'].matches('^[0-9a-f]{64}$') &&
				 ${target}.metadata.annotations['${annotation}source-sample-expires-at'].matches('^[0-9TZ:.-]{20,24}$')) ||
				(request.operation == 'DELETE' && has(namespaceObject.metadata.deletionTimestamp) &&
				 request.userInfo.username in ['system:serviceaccount:kube-system:namespace-controller',
				  'system:serviceaccount:kube-system:generic-garbage-collector','system:kube-controller-manager'])
				${schedulerHint ? `|| (${sourceSampleSchedulerUpdate(profile)})` : ""}
			`),
			validation(slot, "SOURCE_SAMPLE_POD", `
				request.operation == 'DELETE' || ${resource} != 'pods' || !(${sample}) ||
				(has(object.spec.automountServiceAccountToken) && !object.spec.automountServiceAccountToken &&
				 has(object.spec.activeDeadlineSeconds) && object.spec.activeDeadlineSeconds <= 120 &&
				 object.spec.restartPolicy == 'Never' &&
				 (!has(object.spec.initContainers) || size(object.spec.initContainers) == 0) &&
				 size(object.spec.containers) == 1 &&
				 object.spec.containers.all(c, c.name == 'source-sample' &&
				 c.image.startsWith('${releasePrefix}/agent-runtime-') && c.image.matches('@sha256:[0-9a-f]{64}$') &&
				 c.command == ['/usr/local/bin/node','/probe/probe.ts','/probe/probe.json'] &&
				 (!has(c.env) || size(c.env) == 0) && (!has(c.envFrom) || size(c.envFrom) == 0)) &&
				 size(object.spec.volumes) == 1 && object.spec.volumes.all(v, v.name == 'probe' &&
				 has(v.configMap) && v.configMap.name == object.metadata.name) &&
				 (request.operation != 'CREATE' ||
				  (has(object.spec.schedulingGates) && size(object.spec.schedulingGates) == 1 &&
				   object.spec.schedulingGates[0].name == '${annotation}source-sample')))
			`)] : []),
			validation(
				slot,
				"ACCEPT_RECEIPT_WRITER",
				`
				${resource} != 'secrets' || !${target}.metadata.name.matches('^preview-accept-[1-9][0-9]*-([1-9][0-9]*|started)$') ||
				${active} || (request.operation == 'DELETE' && has(namespaceObject.metadata.deletionTimestamp) &&
				request.userInfo.username in ['system:serviceaccount:kube-system:namespace-controller',
				'system:serviceaccount:kube-system:generic-garbage-collector','system:kube-controller-manager'])
			`,
			),
			validation(
				slot,
				"POD_VOLUMES",
				`
				${sampling ? "request.operation == 'DELETE' || " : ''}${resource} != 'pods' || !has(object.spec.volumes) || object.spec.volumes.all(v,
				has(v.emptyDir) || has(v.secret) || has(v.configMap) || has(v.projected) ||
				has(v.downwardAPI) || has(v.persistentVolumeClaim))
			`,
			),
			validation(
				slot,
				"SERVICE_SCOPE",
				`
				${resource} != 'services' || (object.spec.type == 'ClusterIP' &&
				(!has(object.spec.externalIPs) || size(object.spec.externalIPs) == 0))
			`,
			),
			previewInputVolumeValidation(slot, storageClass),
			validation(
				slot,
				"INGRESS_SCOPE",
				`
				${resource} != 'ingresses' || (object.spec.ingressClassName == '${ingressClass}' &&
				!has(object.spec.defaultBackend) && size(object.spec.rules) > 0 &&
				object.spec.rules.all(r, has(r.host) && ${qualifiedHost("r.host")}) &&
				(!has(object.spec.tls) || object.spec.tls.all(t, has(t.hosts) && t.hosts.all(h, ${qualifiedHost("h")}))) &&
				(!has(object.metadata.annotations) || object.metadata.annotations.all(k,
				!k.startsWith('nginx.ingress.kubernetes.io/') || k in [
				'nginx.ingress.kubernetes.io/backend-protocol','nginx.ingress.kubernetes.io/proxy-read-timeout',
				'nginx.ingress.kubernetes.io/proxy-next-upstream','nginx.ingress.kubernetes.io/ssl-redirect',
				'nginx.ingress.kubernetes.io/force-ssl-redirect','nginx.ingress.kubernetes.io/auth-url',
				'nginx.ingress.kubernetes.io/auth-signin','nginx.ingress.kubernetes.io/auth-response-headers'])))
			`,
			),
			validation(
				slot,
				"CERTIFICATE_SCOPE",
				`
				${resource} != 'certificates' || (object.spec.issuerRef.kind == 'ClusterIssuer' &&
				object.spec.issuerRef.name == '${issuer}' &&
				(!has(object.spec.issuerRef.group) || object.spec.issuerRef.group == 'cert-manager.io') &&
				!has(object.spec.isCA) && !has(object.spec.uris) && !has(object.spec.ipAddresses) &&
				!has(object.spec.emailAddresses) && !has(object.spec.otherNames) && !has(object.spec.commonName) &&
				size(object.spec.dnsNames) > 0 && object.spec.dnsNames.all(h, ${qualifiedHost("h")}))
			`,
			),
		],
	};
}

function logAdmission(slot: InputSlot): AdmissionSpec {
	return {
		matchConstraints: {
			resourceRules: [rule([""], ["secrets"], currentWrite)],
		},
		matchConditions: [condition("selected-logs", `request.namespace == '${namespaceFor(slot)}-logs'`)],
		validations: [
			validation(
				slot,
				"LOG_SECRET_SCOPE",
				`
			object.metadata.name.matches('^preview-log-[1-9][0-9]*-[1-9][0-9]*-[1-9][0-9]*$') &&
			object.type == 'Opaque' && has(object.immutable) && object.immutable &&
			has(object.metadata.labels) && object.metadata.labels['${annotation}preview-log'] == '${slot}' &&
			has(object.data) && size(object.data) == 1 && 'output.log.gz' in object.data
		`,
			),
		],
	};
}

const permission = (group: string, resources: string[], verbs: string[], resourceNames?: string[]) => ({
	apiGroups: [group],
	resources,
	verbs,
	...(resourceNames ? { resourceNames } : {}),
});

export function bootstrapNamespaceGet(slot: InputSlot) {
	return permission("", ["namespaces"], ["get"], [namespaceFor(slot)]);
}

export const candidateAdmissionReadResources = [
	"validatingadmissionpolicies", "validatingadmissionpolicybindings",
] as const;
const candidateAdmissionSuffixes = ["candidate-marker", "candidate-operations"] as const;

export function candidateAdmissionNames(slot: InputSlot) {
	return candidateAdmissionSuffixes.map(suffix => `${namespaceFor(slot)}-${suffix}`);
}

export function installationObjects(profile: GuardProfile, sourceData: Fields, namespaceUid?: string | null): KubeObject[] {
	const { slot, installationId } = profile;
	const namespace = namespaceFor(slot);
	const source = slot + "-input-source";
	const input = slot + "-deploy-input";
	const backup = slot + "-certificate-backup";
	const log = namespace + "-logs";
	const bootstrap = namespace + "-bootstrap";
	const deployer = namespace + "-deployer";
	const inventory = namespace + "-recovery-inventory";
	const operations = namespace + "-operations";
	const meta = (name: string, scope?: string, annotations: Fields = {}) => ({
		name,
		...(scope ? { namespace: scope } : {}),
		annotations: { [marker]: installationId, ...annotations },
	});
	const secret = (name: string, data?: Fields, annotations?: Fields) => ({
		apiVersion: "v1",
		kind: "Secret",
		metadata: meta(name, control, annotations),
		type: "Opaque",
		...(data ? { data } : {}),
	});
	const role = (name: string, scope: string | undefined, rules: ReturnType<typeof permission>[]) => ({
		apiVersion: rbac + "/v1",
		kind: scope ? "Role" : "ClusterRole",
		metadata: meta(name, scope),
		rules,
	});
	const binding = (name: string, scope: string | undefined, user: string) => ({
		apiVersion: rbac + "/v1",
		kind: scope ? "RoleBinding" : "ClusterRoleBinding",
		metadata: meta(name, scope),
		roleRef: { apiGroup: rbac, kind: scope ? "Role" : "ClusterRole", name },
		subjects: [{ apiGroup: rbac, kind: "User", name: user }],
	});
	const policies = Object.entries({
		creator: creator(profile),
		"deploy-scope": deployment(profile),
		"resource-scope": previewResourceScope(profile),
		"candidate-marker": candidateMarker(profile),
		"candidate-operations": candidateOperations(profile),
		"log-secrets": logAdmission(slot),
	}).flatMap(([suffix, spec]) => {
		const name = namespace + "-" + suffix;
		return [
			{
				apiVersion: admission + "/v1",
				kind: "ValidatingAdmissionPolicy",
				metadata: meta(name),
				spec: { failurePolicy: "Fail", ...spec },
			},
			{
				apiVersion: admission + "/v1",
				kind: "ValidatingAdmissionPolicyBinding",
				metadata: meta(name),
				spec: { policyName: name, validationActions: ["Deny"] },
			},
		];
	});
	const namedSecret = (name: string, verbs: string[]) => permission("", ["secrets"], verbs, [name]);
	const maintenance =
		"maintenance-" +
		createHash("sha256")
			.update(namespace + "/agent-infra")
			.digest("hex")
			.slice(0, 24);
	const managed = ["get", "list", "watch", "create", "patch", "update", "delete"];
	return [
		...policies,
		secret(source, sourceData),
		secret(input),
		secret(backup, undefined, { [annotation + "certificate-backup"]: slot }),
		{ apiVersion: "v1", kind: "Namespace", metadata: meta(log) },
		role(slot + "-input-publisher", control, [namedSecret(source, ["get"]), namedSecret(input, ["get", "patch"])]),
		role(slot + "-input-reader", control, [namedSecret(input, ["get"])]),
		role(backup, control, [namedSecret(backup, ["get", "update"])]),
		role(slot + "-log-writer", log, [permission("", ["secrets"], ["create", "get"])]),
		role(deployer, undefined, [
			permission(
				"",
				["pods", "configmaps", "persistentvolumeclaims", "secrets", "serviceaccounts", "services"],
				managed,
			),
			permission("", ["pods/exec", "pods/portforward"], ["get", "create"]),
			permission("", ["pods/log", "endpoints"], ["get"]),
			permission("", ["events", "resourcequotas"], ["get", "list"]),
			permission("apps", ["deployments", "statefulsets"], managed),
			permission("apps", ["deployments/status", "statefulsets/status"], ["get"]),
			permission("apps", ["replicasets"], ["get", "list", "watch"]),
			permission("batch", ["jobs"], managed),
			permission("networking.k8s.io", ["networkpolicies", "ingresses"], managed),
			permission("cert-manager.io", ["certificates"], managed),
			permission("metrics.k8s.io", ["pods"], ["get", "list"]),
			permission(rbac, ["roles", "rolebindings"], ["create"]),
			permission(
				rbac,
				["roles", "rolebindings"],
				["get", "update", "patch", "delete"],
				["agent-infra-operations", "agent-infra-worker", "preview-slot-status"],
			),
		]),
		role(bootstrap, undefined, [
			// The existing writer already has namespace CREATE, node LIST and ImageCache permissions.
			permission("", ["namespaces"], ["patch", "delete"], [namespace]),
			permission(rbac, ["rolebindings"], ["create", "patch"], [deployer]),
			permission(rbac, ["clusterroles"], ["bind"], [deployer]),
			permission(rbac, ["clusterroles", "clusterrolebindings"], ["get"], [operations]),
			permission(
				admission,
				["mutatingadmissionpolicies", "mutatingadmissionpolicybindings"],
				["get"],
				[namespace + "-session-eci", namespace + "-session-image-cache"],
			),
			permission(
				admission,
				[...candidateAdmissionReadResources],
				["get"],
				[
					namespace + "-agent-workload-eci",
					...candidateAdmissionNames(slot),
					namespace + "-session-image-cache",
					maintenance,
					namespace + "-session-network-compute",
				],
			),
			bootstrapNamespaceGet(slot),
		]),
		binding(slot + "-input-publisher", control, publisher),
		binding(slot + "-input-reader", control, writer),
		binding(backup, control, writer),
		binding(slot + "-log-writer", log, writer),
		binding(bootstrap, undefined, writer),
		...(namespaceUid ? [
			role(inventory, namespace, recoveryInventoryResources.map(([group, resource]) => permission(group, [resource], ["list"]))),
			binding(inventory, namespace, writer),
		].map(object => ({ ...object, metadata: meta(inventory, namespace, { [inventoryNamespace]: namespaceUid }) })) : []),
	];
}

export function previewInputPolicyContents(object: KubeObject) {
	const { metadata, status, ...payload } = structuredClone(object);
	const match = payload.spec?.matchConstraints;
	if (match?.matchPolicy === "Equivalent") delete match.matchPolicy;
	for (const rule of match?.resourceRules ?? []) if (rule.scope === "*") delete rule.scope;
	if (payload.spec) {
		for (const field of ["namespaceSelector", "objectSelector"] as const) {
			const constraints = match as Record<string, unknown> | undefined;
			if (constraints?.[field] && isDeepStrictEqual(constraints[field], {})) delete constraints[field];
		}
	}
	return payload;
}
