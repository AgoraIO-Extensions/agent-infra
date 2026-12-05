import { pathToFileURL } from "node:url";
import {
	type Declaration,
	controllerDeployment,
	controllerNamespace,
	declaredObjects,
	ingressClass,
	issuer,
	namespace,
	type ObjectKind,
	resourceTypes,
	runnerEnvironment,
} from "./objects.ts";

export const bootstrapName = "ack-4438-receivers";
export const namespaceBindingLabel =
	"agent-infra.agora.io/ack-4438-namespace-uid";
export const namespaceUidPattern =
	/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const positiveInteger = /^[1-9][0-9]{0,19}$/u;
export const policyName = (kind: ObjectKind) =>
	`${bootstrapName}-${kind.toLowerCase()}`;

const createdObjectAuditAnnotation = "created-object";
export const createdObjectAuditKey = (kind: ObjectKind) =>
	`${policyName(kind)}/${createdObjectAuditAnnotation}`;

export function writerIdentity(ownerId: string, repositoryId: string) {
	if (!positiveInteger.test(ownerId) || !positiveInteger.test(repositoryId))
		throw new Error("ACK_4438_GITHUB_IDS_INVALID");
	return `repo:AgoraIO-Extensions@${ownerId}/agent-infra@${repositoryId}:environment:${runnerEnvironment}`;
}

const literal = JSON.stringify;
const equal = (path: string, value: unknown) => `${path} == ${literal(value)}`;
const absent = (path: string) => `!has(${path})`;
const empty = (path: string) => `(!has(${path}) || size(${path}) == 0)`;
const off = (path: string) => `(!has(${path}) || !${path})`;
const size = (path: string, n: number) => `size(${path}) == ${n}`;

// Compare declared fields against the typed CEL object. Map-valued selectors,
// annotations and labels need equality on the entire map to exclude extra keys.
// Closed objects check their keys separately and keep typed comparisons for their values.
function declaredFields(
	path: string,
	value: unknown,
	closedObjects = false,
): string[] {
	if (Array.isArray(value)) {
		if (value.every((entry) => typeof entry === "string"))
			return [equal(path, value)];
		return [
			size(path, value.length),
			...value.flatMap((entry, index) =>
				declaredFields(`${path}[${index}]`, entry, closedObjects),
			),
		];
	}
	if (
		value === null ||
		typeof value !== "object" ||
		(/\.(?:annotations|labels|matchLabels|nodeSelector|selector)$/u.test(
			path,
		) &&
			!Object.hasOwn(value, "matchLabels"))
	)
		return [equal(path, value)];
	return [
		...(closedObjects
			? [`dyn(${path}).all(key, key in ${literal(Object.keys(value))})`]
			: []),
		...Object.entries(value).flatMap(([key, entry]) =>
			declaredFields(`${path}.${key}`, entry, closedObjects),
		),
	];
}

function deploymentChecks(object: Declaration) {
	const spec = object.spec as {
		template: {
			metadata: unknown;
			spec: {
				containers: Record<string, unknown>[];
				volumes: unknown[];
				securityContext: unknown;
			} & Record<string, unknown>;
		};
	} & Record<string, unknown>;
	const {
		template: { metadata, spec: podSpec },
		...deployment
	} = spec;
	const {
		containers: [receiver],
		volumes,
		securityContext,
		...pod
	} = podSpec;
	const { resources, ...knownContainer } = receiver!;
	const { requests, limits } = resources as Record<string, unknown>;
	const p = "object.spec.template.spec";
	const c = `${p}.containers[0]`;
	return [
		...declaredFields("object.spec", deployment),
		empty("object.spec.selector.matchExpressions"),
		...declaredFields("object.spec.template.metadata", metadata),
		...declaredFields(p, pod),
		...declaredFields(`${p}.securityContext`, securityContext, true),
		...["hostNetwork", "hostPID", "hostIPC", "shareProcessNamespace"].map(
			(field) => off(`${p}.${field}`),
		),
		...[
			"nodeName",
			"affinity",
			"runtimeClassName",
			"hostAliases",
			"imagePullSecrets",
			"initContainers",
			"ephemeralContainers",
			"resources",
			"resourceClaims",
		].map((field) => absent(`${p}.${field}`)),
		`(!has(${p}.serviceAccountName) || ${p}.serviceAccountName == "default")`,
		size(`${p}.containers`, 1),
		...declaredFields(c, knownContainer),
		equal(`${c}.resources.requests`, requests),
		equal(`${c}.resources.limits`, limits),
		empty(`${c}.resources.claims`),
		...[
			"env",
			"envFrom",
			"lifecycle",
			"livenessProbe",
			"startupProbe",
			"volumeDevices",
			"securityContext.runAsUser",
			"securityContext.runAsGroup",
			"securityContext.seccompProfile",
			"securityContext.capabilities.add",
			"readinessProbe.httpGet.httpHeaders",
		].map((field) => absent(`${c}.${field}`)),
		off(`${c}.securityContext.privileged`),
		`(!has(${c}.securityContext.runAsNonRoot) || ${c}.securityContext.runAsNonRoot)`,
		`(!has(${c}.ports[0].hostPort) || ${c}.ports[0].hostPort == 0)`,
		...declaredFields(`${p}.volumes`, volumes),
		...["0].configMap.optional", "1].secret.optional"].map((field) =>
			off(`${p}.volumes[${field}`),
		),
		...[0, 1].flatMap((index) =>
			["subPath", "subPathExpr", "mountPropagation"].map((field) =>
				absent(`${c}.volumeMounts[${index}].${field}`),
			),
		),
	];
}

function objectChecks(object: Declaration): string[] {
	switch (object.kind) {
		case "ConfigMap":
			return [
				equal("object.immutable", true),
				equal("object.data", object.data),
				empty("object.binaryData"),
			];
		case "Deployment":
			return deploymentChecks(object);
		case "NetworkPolicy": {
			const { egress: _egress, ...spec } = object.spec!;
			return [
				...declaredFields("object.spec", spec),
				empty("object.spec.egress"),
				absent("object.spec.ingress[0].from[0].ipBlock"),
				absent("object.spec.ingress[0].ports[0].endPort"),
				empty("object.spec.podSelector.matchExpressions"),
				empty(
					"object.spec.ingress[0].from[0].namespaceSelector.matchExpressions",
				),
				empty("object.spec.ingress[0].from[0].podSelector.matchExpressions"),
			];
		}
		case "Service":
			return [
				...declaredFields("object.spec", object.spec),
				empty("object.spec.externalIPs"),
				absent("object.spec.externalName"),
				`(!has(object.spec.clusterIP) || object.spec.clusterIP != "None")`,
			];
		case "Ingress":
			return [
				...declaredFields("object.spec", object.spec),
				absent("object.spec.defaultBackend"),
			];
		case "Certificate":
			return [
				...declaredFields("object.spec", object.spec),
				off("object.spec.isCA"),
				...[
					"commonName",
					"literalSubject",
					"subject",
					"uris",
					"ipAddresses",
					"emailAddresses",
					"otherNames",
					"keystores",
					"secretTemplate",
				].map((field) => absent(`object.spec.${field}`)),
			];
	}
}

export function admissionObjects(
	namespaceUid: string,
	writer: string,
	objects: Declaration[],
) {
	if (!namespaceUidPattern.test(namespaceUid))
		throw new Error("ACK_4438_NAMESPACE_UID_INVALID");
	const apiVersion = "admissionregistration.k8s.io/v1";
	return (Object.keys(resourceTypes) as ObjectKind[]).flatMap((kind) => {
		const name = policyName(kind);
		const { group, plural, version } = resourceTypes[kind];
		const declarations = objects.filter((object) => object.kind === kind);
		const names = declarations.map((object) => object.metadata.name);
		return [
			{
				apiVersion,
				kind: "ValidatingAdmissionPolicy",
				metadata: { name },
				spec: {
					failurePolicy: "Fail",
					matchConstraints: {
						matchPolicy: "Equivalent",
						namespaceSelector: {},
						objectSelector: {},
						resourceRules: [
							{
								apiGroups: [group],
								apiVersions: [version],
								operations: ["CREATE", "UPDATE", "DELETE"],
								resources: [plural],
								scope: "Namespaced",
							},
						],
					},
					matchConditions: [
						{
							name: "dedicated-oidc",
							expression: equal("request.userInfo.username", writer),
						},
					],
					// Validating admission sees the UUID assigned by the API Server before storage.
					auditAnnotations: [
						{
							key: createdObjectAuditAnnotation,
							valueExpression:
								'request.operation == "CREATE" ? object.metadata.name + ":" + string(object.metadata.uid) : ""',
						},
					],
					validations: [
						{
							expression: `request.namespace == ${literal(namespace)} && namespaceObject.metadata.labels[${literal(namespaceBindingLabel)}] == ${literal(namespaceUid)}`,
							reason: "Forbidden",
							message: "Receiver namespace UID does not match the installation",
						},
						{
							expression: `request.operation == "DELETE" ? oldObject.metadata.name in ${literal(names)} : object.metadata.name in ${literal(names)}`,
							reason: "Forbidden",
							message: "Receiver name is outside the fixed installation",
						},
						{
							expression: `request.operation != "UPDATE"`,
							reason: "Forbidden",
							message:
								"Receiver objects must be replaced by the approved cleanup/restore sequence",
						},
						...declarations.map((object) => ({
							expression: `request.operation != "CREATE" || object.metadata.name != ${literal(object.metadata.name)} || (${[
								equal("object.metadata.labels", object.metadata.labels),
								equal(
									"object.metadata.annotations",
									object.metadata.annotations,
								),
								empty("object.metadata.ownerReferences"),
								empty("object.metadata.finalizers"),
								...objectChecks(object),
							].join(" && ")})`,
							reason: "Forbidden",
							message: "Receiver object differs from the reviewed declaration",
						})),
					],
				},
			},
			{
				apiVersion,
				kind: "ValidatingAdmissionPolicyBinding",
				metadata: { name },
				spec: { policyName: name, validationActions: ["Deny"] },
			},
		];
	});
}

export function bootstrapObjects(namespaceUid: string, writer: string) {
	const { objects } = declaredObjects();
	const admissions = admissionObjects(namespaceUid, writer, objects);
	const rbac = "rbac.authorization.k8s.io/v1";
	const subject = {
		apiGroup: "rbac.authorization.k8s.io",
		kind: "User",
		name: writer,
	};
	const namedRules = (Object.keys(resourceTypes) as ObjectKind[]).flatMap(
		(kind) => {
			const { group, plural } = resourceTypes[kind];
			return [
				{ apiGroups: [group], resources: [plural], verbs: ["create"] },
				{
					apiGroups: [group],
					resources: [plural],
					verbs: ["get", "delete"],
					resourceNames: objects
						.filter((object) => object.kind === kind)
						.map((object) => object.metadata.name),
				},
			];
		},
	);
	const policyNames = (Object.keys(resourceTypes) as ObjectKind[]).map(
		policyName,
	);
	return [
		...admissions,
		{
			apiVersion: rbac,
			kind: "Role",
			metadata: { name: bootstrapName, namespace },
			rules: namedRules,
		},
		{
			apiVersion: rbac,
			kind: "RoleBinding",
			metadata: { name: bootstrapName, namespace },
			roleRef: {
				apiGroup: "rbac.authorization.k8s.io",
				kind: "Role",
				name: bootstrapName,
			},
			subjects: [subject],
		},
		{
			apiVersion: rbac,
			kind: "Role",
			metadata: { name: bootstrapName, namespace: controllerNamespace },
			rules: [
				{
					apiGroups: ["apps"],
					resources: ["deployments"],
					verbs: ["get"],
					resourceNames: [controllerDeployment],
				},
				{
					apiGroups: [""],
					resources: ["configmaps", "services"],
					verbs: ["get"],
					resourceNames: [controllerDeployment],
				},
			],
		},
		{
			apiVersion: rbac,
			kind: "RoleBinding",
			metadata: { name: bootstrapName, namespace: controllerNamespace },
			roleRef: {
				apiGroup: "rbac.authorization.k8s.io",
				kind: "Role",
				name: bootstrapName,
			},
			subjects: [subject],
		},
		{
			apiVersion: rbac,
			kind: "ClusterRole",
			metadata: { name: bootstrapName },
			rules: [
				{
					apiGroups: [""],
					resources: ["namespaces"],
					verbs: ["get"],
					resourceNames: [namespace],
				},
				{
					apiGroups: ["cert-manager.io"],
					resources: ["clusterissuers"],
					verbs: ["get"],
					resourceNames: [issuer],
				},
				{
					apiGroups: ["networking.k8s.io"],
					resources: ["ingressclasses"],
					verbs: ["get"],
					resourceNames: [ingressClass],
				},
				{
					apiGroups: ["networking.k8s.io"],
					resources: ["ingresses"],
					verbs: ["list"],
				},
				{
					apiGroups: ["admissionregistration.k8s.io"],
					resources: [
						"validatingadmissionpolicies",
						"validatingadmissionpolicybindings",
					],
					verbs: ["get"],
					resourceNames: policyNames,
				},
			],
		},
		{
			apiVersion: rbac,
			kind: "ClusterRoleBinding",
			metadata: { name: bootstrapName },
			roleRef: {
				apiGroup: "rbac.authorization.k8s.io",
				kind: "ClusterRole",
				name: bootstrapName,
			},
			subjects: [subject],
		},
	];
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const [namespaceUid, ownerId, repositoryId] = process.argv.slice(2);
	try {
		console.log(
			JSON.stringify(
				{
					apiVersion: "v1",
					kind: "List",
					items: bootstrapObjects(
						namespaceUid ?? "",
						writerIdentity(ownerId ?? "", repositoryId ?? ""),
					),
				},
				null,
				2,
			),
		);
	} catch {
		console.error("ACK_4438_BOOTSTRAP_INPUT_INVALID");
		process.exitCode = 1;
	}
}
