import { stringify } from "yaml";
import type { ReviewRunnerConfig } from "./config.ts";
import {
	cacheAnnotation,
	cacheApiVersion,
	cacheDeadlineSeconds,
	cacheOwnerLabel,
	reviewImage,
	reviewPullImage,
	type VerifiedCache,
} from "./image-cache.ts";

export const hookAccount = "review-hook";
const jobAccount = "review-job";
export const hookConfigMap = "review-job-template";
export const hookTemplatePath = "/etc/review-hooks/pod.yaml";
const jobDeadlineSeconds = cacheDeadlineSeconds;
const admissionApiVersion = "admissionregistration.k8s.io/v1";
export const eciPlacement = {
	nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
	tolerations: [
		{
			key: "virtual-kubelet.io/provider",
			operator: "Equal",
			value: "alibabacloud",
			effect: "NoSchedule",
		},
	],
};
export const noImageCache = { "k8s.aliyun.com/eci-auto-imc": "false" };
export const podSecurity = {
	runAsNonRoot: true,
	seccompProfile: { type: "RuntimeDefault" },
};
export const containerSecurity = {
	privileged: false,
	allowPrivilegeEscalation: false,
	capabilities: { drop: ["ALL"] },
};

function namespace(name: string) {
	return {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			name,
			labels: { "pod-security.kubernetes.io/enforce": "baseline" },
		},
	};
}

function serviceAccount(
	name: string,
	namespace: string,
	automountServiceAccountToken: boolean,
) {
	return {
		apiVersion: "v1",
		kind: "ServiceAccount",
		metadata: { name, namespace },
		automountServiceAccountToken,
	};
}

function hookPermissions(config: ReviewRunnerConfig) {
	const metadata = { name: hookAccount, namespace: config.jobs };
	return [
		{
			apiVersion: "rbac.authorization.k8s.io/v1",
			kind: "Role",
			metadata,
			// The pinned hook checks all these verbs at startup, including list on Secrets for cleanup.
			rules: [
				{
					apiGroups: [""],
					resources: ["pods"],
					verbs: ["get", "list", "create", "delete"],
				},
				{ apiGroups: [""], resources: ["pods/exec"], verbs: ["get", "create"] },
				{
					apiGroups: [""],
					resources: ["pods/log"],
					verbs: ["get", "list", "watch"],
				},
				{
					apiGroups: [""],
					resources: ["secrets"],
					verbs: ["create", "delete", "get", "list"],
				},
			],
		},
		{
			apiVersion: "rbac.authorization.k8s.io/v1",
			kind: "RoleBinding",
			metadata,
			roleRef: {
				apiGroup: "rbac.authorization.k8s.io",
				kind: "Role",
				name: hookAccount,
			},
			subjects: [
				{
					kind: "ServiceAccount",
					name: hookAccount,
					namespace: config.registration,
				},
			],
		},
	];
}

function hookTemplate(config: ReviewRunnerConfig) {
	const template = {
		metadata: { annotations: noImageCache },
		spec: {
			serviceAccountName: jobAccount,
			automountServiceAccountToken: false,
			enableServiceLinks: false,
			dnsPolicy: "None",
			dnsConfig: { nameservers: config.jobDnsAddresses },
			...eciPlacement,
			activeDeadlineSeconds: jobDeadlineSeconds,
			securityContext: {
				...podSecurity,
				runAsUser: 1001,
				runAsGroup: 1001,
				fsGroup: 1001,
			},
			containers: [{ name: "$job", securityContext: containerSecurity }],
		},
	};
	return {
		apiVersion: "v1",
		kind: "ConfigMap",
		metadata: { name: hookConfigMap, namespace: config.registration },
		data: { "pod.yaml": stringify(template) },
	};
}

function hookIdentity(config: ReviewRunnerConfig) {
	return `system:serviceaccount:${config.registration}:${hookAccount}`;
}

function jobNamespaceMatch(config: ReviewRunnerConfig) {
	return {
		namespaceSelector: {
			matchLabels: { "kubernetes.io/metadata.name": config.jobs },
		},
	};
}

function pinnedJobImages(image: string, initializer: string) {
	return `object.spec.containers.size() == 1 && object.spec.containers.all(c, c.name == 'job' && c.image == '${image}') && (!has(object.spec.initContainers) || (object.spec.initContainers.size() == 1 && object.spec.initContainers.all(c, c.name == 'fs-init' && c.image == '${initializer}')))`;
}

function jobImageMutation(config: ReviewRunnerConfig, pullImage: string) {
	const name = `${config.name}-job-image`;
	const metadata = { name };
	return [
		{
			apiVersion: admissionApiVersion,
			kind: "MutatingAdmissionPolicy",
			metadata,
			spec: {
				failurePolicy: "Fail",
				reinvocationPolicy: "Never",
				matchConstraints: {
					...jobNamespaceMatch(config),
					matchPolicy: "Exact",
					resourceRules: [
						{
							apiGroups: [""],
							apiVersions: ["v1"],
							operations: ["CREATE"],
							resources: ["pods"],
						},
					],
				},
				matchConditions: [
					{
						name: "dedicated-hook",
						expression: `request.namespace == '${config.jobs}' && request.userInfo.username == '${hookIdentity(config)}'`,
					},
					{
						name: "review-job",
						expression: `object.spec.serviceAccountName == '${jobAccount}' && has(object.metadata.labels) && 'runner-pod' in object.metadata.labels && ${pinnedJobImages(reviewImage, config.runnerImage)}`,
					},
				],
				mutations: [
					{
						patchType: "JSONPatch",
						jsonPatch: {
							expression: `[JSONPatch{op: "replace", path: "/spec/containers/0/image", value: "${pullImage}"}]`,
						},
					},
				],
			},
		},
		{
			apiVersion: admissionApiVersion,
			kind: "MutatingAdmissionPolicyBinding",
			metadata,
			spec: {
				policyName: name,
				matchResources: jobNamespaceMatch(config),
			},
		},
	];
}

function cachePodImages(
	config: ReviewRunnerConfig,
	cache: VerifiedCache,
	image: string,
) {
	const initializer =
		cache.kind === "job"
			? `has(object.spec.initContainers) && object.spec.initContainers.size() == 1 && object.spec.initContainers.all(c, c.name == 'fs-init' && c.image == '${config.runnerImage}')`
			: "(!has(object.spec.initContainers) || object.spec.initContainers.size() == 0)";
	return `(object.spec.containers.size() == 1 && object.spec.containers.all(c, c.name == 'job' && c.image == '${image}') && ${initializer})`;
}

const cacheKindLabel = "agent-infra.agora.io/review-cache-kind";
const hasCacheKind = `has(object.metadata.labels) && '${cacheKindLabel}' in object.metadata.labels`;
const hasCacheId = `has(object.metadata.annotations) && '${cacheAnnotation}' in object.metadata.annotations`;
const selectedCacheId = `object.metadata.annotations['${cacheAnnotation}']`;

function cacheValidation(
	config: ReviewRunnerConfig,
	pullImage: string,
	caches: VerifiedCache[],
) {
	const disabled = `!(${hasCacheId})`;
	if (!caches.length) return disabled;
	const selections = caches
		.map(
			(cache) =>
				`(${selectedCacheId} == '${cache.id}' && (${hasCacheKind}) && object.metadata.labels['${cacheKindLabel}'] == '${cache.kind}' && ${cachePodImages(config, cache, pullImage)})`,
		)
		.join(" || ");
	const noAlternateSelection = [
		"eci-image-cache",
		"imc-perfect-match",
		"imc-match-count-request",
	]
		.map((key) => `!('k8s.aliyun.com/${key}' in object.metadata.annotations)`)
		.join(" && ");
	return `(${noAlternateSelection}) && ((!(${hasCacheId}) && !(${hasCacheKind})) || ((${hasCacheId}) && (${selections}) && (request.operation == 'CREATE' || (has(oldObject.metadata.annotations) && '${cacheAnnotation}' in oldObject.metadata.annotations && oldObject.metadata.annotations['${cacheAnnotation}'] == ${selectedCacheId}))))`;
}

function verifiedCacheSource(config: ReviewRunnerConfig, cache: VerifiedCache) {
	return [
		"params != null",
		`params.metadata.name == '${cache.name}' && params.metadata.uid == '${cache.uid}'`,
		"!has(params.metadata.deletionTimestamp)",
		`has(params.metadata.labels) && '${cacheOwnerLabel}' in params.metadata.labels && params.metadata.labels['${cacheOwnerLabel}'] == '${config.name}'`,
		"has(params.metadata.annotations) && 'k8s.aliyun.com/imc-enable-reuse' in params.metadata.annotations && params.metadata.annotations['k8s.aliyun.com/imc-enable-reuse'] == 'false'",
		"(!('k8s.aliyun.com/imc-enable-flash' in params.metadata.annotations) || params.metadata.annotations['k8s.aliyun.com/imc-enable-flash'] != 'true')",
		"has(params.spec) && has(params.spec.images)",
		`params.spec.images.size() == ${cache.images.length} && ${JSON.stringify(cache.images)}.all(image, image in params.spec.images)`,
		"(!has(params.spec.imagePullSecrets) || params.spec.imagePullSecrets.size() == 0)",
		"has(params.status) && has(params.status.imageCacheId) && has(params.status.phase) && has(params.status.progress) && has(params.status.expireDateTime)",
		`params.status.imageCacheId == '${cache.id}' && params.status.phase == 'Ready' && params.status.progress == '100%' && params.status.expireDateTime == '${cache.expiresAt}'`,
	].join(" && ");
}

function cacheAdmission(
	config: ReviewRunnerConfig,
	pullImage: string,
	cache: VerifiedCache,
) {
	const name = `${config.name}-cache-${cache.kind}`;
	const metadata = { name };
	const paramKind = { apiVersion: cacheApiVersion, kind: "ImageCache" };
	const matchConstraints = {
		...jobNamespaceMatch(config),
		matchPolicy: "Exact",
		resourceRules: [
			{
				apiGroups: [""],
				apiVersions: ["v1"],
				operations: ["CREATE"],
				resources: ["pods"],
			},
		],
	};
	const source = verifiedCacheSource(config, cache);
	// The API server has not filled creationTimestamp when mutation runs.
	// Its field manager supplies the CREATE time on normal hook requests.
	// Use that time only to skip an unsuitable cache early; validation still
	// checks the authoritative, server-filled creationTimestamp.
	const selectionTime = `has(object.metadata.managedFields) && object.metadata.managedFields.size() > 0 && object.metadata.managedFields.all(f, has(f.time) && timestamp('${cache.expiresAt}') > timestamp(f.time) + duration('${cacheDeadlineSeconds + 2}s'))`;
	const identity = `request.namespace == '${config.jobs}' && request.userInfo.username == '${hookIdentity(config)}' && object.spec.serviceAccountName == '${jobAccount}' && has(object.metadata.labels) && 'runner-pod' in object.metadata.labels`;
	const podImages = cachePodImages(config, cache, reviewImage);
	const targetImages = cachePodImages(config, cache, pullImage);
	const patchPath = "/metadata/annotations/k8s.aliyun.com~1eci-imc-id";
	const labelPath = "/metadata/labels/agent-infra.agora.io~1review-cache-kind";
	return [
		{
			apiVersion: admissionApiVersion,
			kind: "ValidatingAdmissionPolicy",
			metadata,
			spec: {
				failurePolicy: "Fail",
				paramKind,
				matchConstraints: {
					...matchConstraints,
					objectSelector: { matchLabels: { [cacheKindLabel]: cache.kind } },
				},
				validations: [
					{
						expression: `(${hasCacheId}) && ${selectedCacheId} == '${cache.id}' && ${identity} && ${targetImages} && ${source} && has(object.metadata.creationTimestamp) && timestamp('${cache.expiresAt}') > timestamp(object.metadata.creationTimestamp) + duration('${cacheDeadlineSeconds}s')`,
						message:
							"The dedicated review ImageCache must have a valid live source and exact images.",
					},
				],
			},
		},
		{
			apiVersion: admissionApiVersion,
			kind: "ValidatingAdmissionPolicyBinding",
			metadata,
			spec: {
				policyName: name,
				validationActions: ["Deny"],
				matchResources: jobNamespaceMatch(config),
				paramRef: { name: cache.name, parameterNotFoundAction: "Deny" },
			},
		},
		{
			apiVersion: admissionApiVersion,
			kind: "MutatingAdmissionPolicy",
			metadata,
			spec: {
				failurePolicy: "Fail",
				reinvocationPolicy: "Never",
				paramKind,
				matchConstraints,
				matchConditions: [
					{ name: "dedicated-hook", expression: identity },
					{
						name: "exact-images",
						expression: `${podImages} || ${targetImages}`,
					},
					{
						name: "manual-cache-only",
						expression:
							"has(object.metadata.annotations) && 'k8s.aliyun.com/eci-auto-imc' in object.metadata.annotations && object.metadata.annotations['k8s.aliyun.com/eci-auto-imc'] == 'false'",
					},
				],
				mutations: [
					{
						patchType: "JSONPatch",
						jsonPatch: {
							// An incoming ID, even the selected ID, is rejected by the validating policy.
							expression: `((${hasCacheId}) || (${hasCacheKind})) ? [JSONPatch{op: "add", path: "${patchPath}", value: "rejected"}] : ((${source}) && (${selectionTime}) ? [JSONPatch{op: "add", path: "${patchPath}", value: "${cache.id}"}, JSONPatch{op: "add", path: "${labelPath}", value: "${cache.kind}"}] : [])`,
						},
					},
				],
			},
		},
		{
			apiVersion: admissionApiVersion,
			kind: "MutatingAdmissionPolicyBinding",
			metadata,
			spec: {
				policyName: name,
				matchResources: jobNamespaceMatch(config),
				paramRef: { name: cache.name, parameterNotFoundAction: "Allow" },
			},
		},
	];
}

function jobAdmission(
	config: ReviewRunnerConfig,
	pullImage: string,
	caches: VerifiedCache[],
) {
	const containerOverrides = [
		"has(c.securityContext)",
		"(!has(c.securityContext.runAsNonRoot) || c.securityContext.runAsNonRoot)",
		"(!has(c.securityContext.runAsUser) || c.securityContext.runAsUser > 0)",
		"(!has(c.securityContext.runAsGroup) || c.securityContext.runAsGroup > 0)",
		"(!has(c.securityContext.seccompProfile) || c.securityContext.seccompProfile.type == 'RuntimeDefault')",
		"(!has(c.securityContext.privileged) || !c.securityContext.privileged)",
		"(!has(c.securityContext.allowPrivilegeEscalation) || !c.securityContext.allowPrivilegeEscalation)",
		"(!has(c.securityContext.capabilities) || !has(c.securityContext.capabilities.add) || c.securityContext.capabilities.add.size() == 0)",
	].join(" && ");
	const name = `${config.name}-job-pods`;
	const metadata = { name };
	return [
		{
			apiVersion: admissionApiVersion,
			kind: "ValidatingAdmissionPolicy",
			metadata,
			spec: {
				failurePolicy: "Fail",
				matchConstraints: {
					resourceRules: [
						{
							apiGroups: [""],
							apiVersions: ["v1"],
							operations: ["CREATE", "UPDATE"],
							resources: ["pods", "pods/ephemeralcontainers"],
						},
					],
				},
				validations: [
					{
						expression: `request.operation != 'CREATE' || request.userInfo.username == '${hookIdentity(config)}'`,
						message: "Only the dedicated runner hook can create a review pod.",
					},
					{
						expression: [
							"has(object.spec.nodeSelector)",
							"object.spec.nodeSelector['type'] == 'virtual-kubelet'",
							"object.spec.nodeSelector['kubernetes.io/arch'] == 'amd64'",
							"has(object.spec.tolerations) && object.spec.tolerations.exists(t, t.key == 'virtual-kubelet.io/provider' && t.operator == 'Equal' && t.value == 'alibabacloud' && t.effect == 'NoSchedule')",
							"(request.operation != 'CREATE' || !has(object.spec.nodeName) || object.spec.nodeName == '')",
						].join(" && "),
						message: "Review pods must use the ACK ECI scheduler placement.",
					},
					{
						expression: `has(object.metadata.annotations) && object.metadata.annotations['k8s.aliyun.com/eci-auto-imc'] == 'false' && (${cacheValidation(config, pullImage, caches)})`,
						message: "Review pods cannot access the ECI image cache.",
					},
					{
						expression: `object.spec.dnsPolicy == 'None' && has(object.spec.dnsConfig) && object.spec.dnsConfig.nameservers == ${JSON.stringify(config.jobDnsAddresses)} && has(object.spec.enableServiceLinks) && !object.spec.enableServiceLinks`,
						message:
							"Review pods must use the configured public DNS without cluster service links.",
					},
					{
						expression: `object.spec.serviceAccountName == '${jobAccount}' && has(object.spec.automountServiceAccountToken) && !object.spec.automountServiceAccountToken && (!has(object.spec.imagePullSecrets) || object.spec.imagePullSecrets.size() == 0)`,
						message:
							"Review pods must use the tokenless review job account without pull secrets.",
					},
					{
						expression:
							"(!has(object.spec.volumes) || object.spec.volumes.all(v, has(v.emptyDir))) && (!has(object.spec.ephemeralContainers) || object.spec.ephemeralContainers.size() == 0)",
						message:
							"Review pods can use only emptyDir volumes and cannot add ephemeral containers.",
					},
					{
						expression: pinnedJobImages(pullImage, config.runnerImage),
						message:
							"Review pods must use the pinned PR-Agent container and optional pinned filesystem initializer.",
					},
					{
						expression:
							"object.spec.containers.all(c, (!has(c.envFrom) || c.envFrom.size() == 0) && (!has(c.env) || c.env.all(e, !has(e.valueFrom)))) && (!has(object.spec.initContainers) || object.spec.initContainers.all(c, (!has(c.envFrom) || c.envFrom.size() == 0) && (!has(c.env) || c.env.all(e, !has(e.valueFrom)))))",
						message:
							"Review pods cannot load Kubernetes credentials or environment references.",
					},
					{
						expression: [
							"has(object.spec.securityContext)",
							"has(object.spec.securityContext.runAsNonRoot) && object.spec.securityContext.runAsNonRoot",
							"has(object.spec.securityContext.runAsUser) && object.spec.securityContext.runAsUser > 0",
							"has(object.spec.securityContext.runAsGroup) && object.spec.securityContext.runAsGroup > 0",
							"has(object.spec.securityContext.seccompProfile) && object.spec.securityContext.seccompProfile.type == 'RuntimeDefault'",
							`object.spec.containers.all(c, ${containerOverrides} && has(c.securityContext.allowPrivilegeEscalation) && has(c.securityContext.capabilities) && has(c.securityContext.capabilities.drop) && 'ALL' in c.securityContext.capabilities.drop)`,
							// The pinned fs-init sets UID/GID but leaves other controls to the pod/runtime.
							`(!has(object.spec.initContainers) || object.spec.initContainers.all(c, ${containerOverrides}))`,
						].join(" && "),
						message:
							"Review containers must run without root, privilege escalation or added default capabilities.",
					},
					{
						expression: `has(object.spec.activeDeadlineSeconds) && object.spec.activeDeadlineSeconds > 0 && object.spec.activeDeadlineSeconds <= ${jobDeadlineSeconds} && has(object.metadata.labels) && 'runner-pod' in object.metadata.labels`,
						message:
							"Review pods must have a bounded deadline and the hook cleanup label.",
					},
				],
			},
		},
		{
			apiVersion: admissionApiVersion,
			kind: "ValidatingAdmissionPolicyBinding",
			metadata,
			spec: {
				policyName: name,
				validationActions: ["Deny"],
				matchResources: jobNamespaceMatch(config),
			},
		},
	];
}

function networkPolicy(
	config: ReviewRunnerConfig,
	name: string,
	cidrs: string[],
) {
	const publicHttps = {
		to: cidrs.map((cidr) => ({ ipBlock: { cidr } })),
		ports: [{ port: 443, protocol: "TCP" }],
	};
	const registration = name === config.registration;
	const dns = {
		to: registration
			? [
					{
						namespaceSelector: {
							matchLabels: {
								"kubernetes.io/metadata.name": config.dnsNamespace,
							},
						},
						podSelector: { matchLabels: { "k8s-app": config.dnsPodLabel } },
					},
				]
			: config.jobDnsAddresses.map((address) => ({
					ipBlock: { cidr: `${address}/32` },
				})),
		ports: [
			{ port: 53, protocol: "UDP" },
			{ port: 53, protocol: "TCP" },
		],
	};
	const api = registration
		? config.clusterApi.map(({ address, port }) => ({
				to: [{ ipBlock: { cidr: `${address}/32` } }],
				ports: [{ port, protocol: "TCP" }],
			}))
		: [];
	return {
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name: "review-isolation", namespace: name },
		spec: {
			podSelector: {},
			policyTypes: ["Ingress", "Egress"],
			ingress: [],
			egress: [dns, publicHttps, ...api],
		},
	};
}

export function reviewBoundary(
	config: ReviewRunnerConfig,
	caches: VerifiedCache[],
) {
	const pullImage = reviewPullImage(config);
	return [
		namespace(config.registration),
		namespace(config.jobs),
		networkPolicy(config, config.registration, config.registrationHttpsCidrs),
		networkPolicy(config, config.jobs, config.jobHttpsCidrs),
		...caches.flatMap((cache) => cacheAdmission(config, pullImage, cache)),
		...jobAdmission(config, pullImage, caches),
		...(config.jobImageRegistryHost ? jobImageMutation(config, pullImage) : []),
		serviceAccount(hookAccount, config.registration, true),
		serviceAccount(jobAccount, config.jobs, false),
		...hookPermissions(config),
		hookTemplate(config),
		{
			apiVersion: "v1",
			kind: "ResourceQuota",
			metadata: { name: "review-objects", namespace: config.jobs },
			spec: { hard: { "count/pods": "4", "count/secrets": "4" } },
		},
	];
}
