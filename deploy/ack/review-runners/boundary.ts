import { stringify } from "yaml";
import type { ReviewRunnerConfig } from "./config.ts";

export const hookAccount = "review-hook";
const jobAccount = "review-job";
export const hookConfigMap = "review-job-template";
export const hookTemplatePath = "/etc/review-hooks/pod.yaml";
const jobDeadlineSeconds = 960;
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
const reviewImage =
	"pragent/pr-agent@sha256:31b9aac6ab067bada9a0c1b001d30ebc500ea4487e00a93c18c59b9ef5fa66db";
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

function jobAdmission(config: ReviewRunnerConfig, pullImage: string) {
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
						expression:
							"has(object.metadata.annotations) && object.metadata.annotations['k8s.aliyun.com/eci-auto-imc'] == 'false' && !('k8s.aliyun.com/eci-imc-id' in object.metadata.annotations)",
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

export function reviewBoundary(config: ReviewRunnerConfig) {
	const pullImage = config.jobImageRegistryHost
		? `${config.jobImageRegistryHost}/${reviewImage}`
		: reviewImage;
	return [
		namespace(config.registration),
		namespace(config.jobs),
		networkPolicy(config, config.registration, config.registrationHttpsCidrs),
		networkPolicy(config, config.jobs, config.jobHttpsCidrs),
		...jobAdmission(config, pullImage),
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
