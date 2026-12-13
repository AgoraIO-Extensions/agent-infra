import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	authorizationsPath,
	hostFor,
	manifestPath,
	port,
	type Side,
	sides,
} from "./receiver.ts";

export const namespace = "agent-infra-ext4425";
export const ingressClass = "new-magic-nginx";
export const issuer = "letsencrypt-http01";
export const tlsName = "aa4438-mock-tls";
export const runtimePullSecret = "aa4438-mock-runtime-pull";
export const receiverName = "aa4438-mock-receiver";
export const runnerEnvironment = "ack-4438-receivers";
export const repository = "AgoraIO-Extensions/agent-infra";
export const workflow = "restore-ack-4438-receivers.yml";
export const workflowPath = `.github/workflows/${workflow}`;
export const controllerClass = "agoralab.co/new-magic-ingress-nginx";
export const controllerNamespace = "new-magic-infra";
export const controllerDeployment = "new-magic-ingress-nginx-controller";
export const controllerSelector = {
	"app.kubernetes.io/component": "controller",
	"app.kubernetes.io/instance": "infra",
	"app.kubernetes.io/name": "ingress-nginx",
};
export const nodeSelector = { type: "virtual-kubelet" };
export const image =
	"docker.io/library/node:24-alpine@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81";

export const managedKey = "agent-infra.agora.io/acceptance-receiver";
export const sideKey = "agent-infra.agora.io/receiver-side";
const codeKey = "agent-infra.agora.io/receiver-code-sha256";

export const resourceTypes = {
	ConfigMap: { group: "", plural: "configmaps", version: "v1" },
	NetworkPolicy: {
		group: "networking.k8s.io",
		plural: "networkpolicies",
		version: "v1",
	},
	Deployment: { group: "apps", plural: "deployments", version: "v1" },
	Service: { group: "", plural: "services", version: "v1" },
	Certificate: {
		group: "cert-manager.io",
		plural: "certificates",
		version: "v1",
	},
	Ingress: { group: "networking.k8s.io", plural: "ingresses", version: "v1" },
} as const;
export type ObjectKind = keyof typeof resourceTypes;
export type Descriptor = { kind: ObjectKind; name: string };
export type Declaration = {
	apiVersion: string;
	kind: ObjectKind;
	metadata: {
		name: string;
		namespace: string;
		labels: Record<string, string>;
		annotations: Record<string, string>;
	};
	spec?: Record<string, unknown>;
	immutable?: boolean;
	data?: Record<string, string>;
};

export const sha256 = (data: string) =>
	createHash("sha256").update(data).digest("hex");

export function ordered(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(ordered);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, entry]) => [key, ordered(entry)]),
	);
}

export const digest = (value: unknown) =>
	sha256(JSON.stringify(ordered(value)));
type RoutingResource = {
	metadata: {
		name: string;
		namespace?: string;
		uid: string;
		deletionTimestamp?: string;
		annotations?: Record<string, string>;
		labels?: Record<string, string>;
	};
	spec?: Record<string, unknown>;
	data?: Record<string, string>;
	binaryData?: Record<string, string>;
	status?: { loadBalancer?: unknown };
};

export function routeDefinition({ metadata, spec }: RoutingResource) {
	return {
		name: metadata.name,
		uid: metadata.uid,
		annotations: metadata.annotations,
		labels: metadata.labels,
		terminating: Boolean(metadata.deletionTimestamp),
		spec,
	};
}

export function ingressControllerDigest(
	controller: RoutingResource,
	config: RoutingResource,
	publishService: RoutingResource,
) {
	const { metadata, spec } = controller;
	if (
		[metadata, config.metadata, publishService.metadata].some(
			(object) =>
				object.name !== controllerDeployment ||
				object.namespace !== controllerNamespace ||
				!object.uid ||
				object.deletionTimestamp,
		) ||
		digest(spec?.selector ?? null) !==
			digest({ matchLabels: controllerSelector }) ||
		!spec?.template
	)
		return null;
	return digest({
		uid: metadata.uid,
		selector: spec.selector,
		template: spec.template,
		config: {
			...routeDefinition(config),
			data: config.data,
			binaryData: config.binaryData,
		},
		publishService: {
			...routeDefinition(publishService),
			loadBalancer: publishService.status?.loadBalancer,
		},
	});
}

export const resourceId = ({ kind, name }: Descriptor) => `${kind}/${name}`;
export const resourceName = (side: Side) => `aa4438-mock-${side}`;
export const materialName = (side: Side) => `${resourceName(side)}-auth`;
export const qualified = ({ kind, name }: Descriptor) => {
	const { group, plural } = resourceTypes[kind];
	return `${plural}${group ? `.${group}` : ""}/${name}`;
};
export const restPath = ({ kind, name }: Descriptor) => {
	const { group, plural, version } = resourceTypes[kind];
	const api = group ? `/apis/${group}/${version}` : `/api/${version}`;
	return `${api}/namespaces/${namespace}/${plural}/${name}`;
};

function declaration(
	kind: ObjectKind,
	name: string,
	code: string,
	fields: Pick<Declaration, "spec" | "immutable" | "data">,
): Declaration {
	const { group, version } = resourceTypes[kind];
	return {
		apiVersion: group ? `${group}/${version}` : version,
		kind,
		metadata: {
			namespace,
			name,
			labels: { [managedKey]: receiverName },
			annotations: { [codeKey]: code },
		},
		...fields,
	};
}

function deployment(side: Side, code: string, runtimeImage: string, pullMaterial: boolean) {
	const name = resourceName(side);
	const matchLabels = { [managedKey]: receiverName, [sideKey]: side };
	return declaration("Deployment", name, code, {
		spec: {
			replicas: 1,
			strategy: { type: "Recreate" },
			selector: { matchLabels },
			template: {
				metadata: { labels: matchLabels, annotations: { [codeKey]: code } },
				spec: {
					automountServiceAccountToken: false,
					...(pullMaterial && { imagePullSecrets: [{ name: runtimePullSecret }] }),
					enableServiceLinks: false,
					nodeSelector,
					tolerations: [
						{
							key: "virtual-kubelet.io/provider",
							operator: "Equal",
							value: "alibabacloud",
							effect: "NoSchedule",
						},
					],
					securityContext: {
						runAsNonRoot: true,
						runAsUser: 1000,
						runAsGroup: 1000,
						seccompProfile: { type: "RuntimeDefault" },
					},
					containers: [
						{
							name: "receiver",
							image: runtimeImage,
							imagePullPolicy: "IfNotPresent",
							command: [
								"node",
								"--disable-warning=ExperimentalWarning",
								"/app/receiver.ts",
							],
							args: [side],
							ports: [{ name: "http", containerPort: port, protocol: "TCP" }],
							resources: {
								requests: { cpu: "100m", memory: "64Mi" },
								limits: { cpu: "250m", memory: "128Mi" },
							},
							securityContext: {
								readOnlyRootFilesystem: true,
								allowPrivilegeEscalation: false,
								capabilities: { drop: ["ALL"] },
							},
							readinessProbe: { httpGet: { path: "/readyz", port: "http" } },
							volumeMounts: [
								{ name: "app", mountPath: "/app", readOnly: true },
								{
									name: "material",
									mountPath: "/var/run/receiver",
									readOnly: true,
								},
							],
						},
					],
					volumes: [
						{
							name: "app",
							configMap: {
								name: receiverName,
								items: [{ key: "receiver.ts", path: "receiver.ts" }],
							},
						},
						{
							name: "material",
							secret: {
								secretName: materialName(side),
								items: [{ key: "material.json", path: "material.json" }],
							},
						},
					],
				},
			},
		},
	});
}

export function declaredObjects(
	code = readFileSync(new URL("./receiver.ts", import.meta.url), "utf8"),
	runtimeImage = image,
	pullMaterial = false,
) {
	const codeDigest = sha256(code);
	const hosts = sides.map(hostFor);
	const objects = [
		declaration("ConfigMap", receiverName, codeDigest, {
			immutable: true,
			data: { "receiver.ts": code },
		}),
		declaration("NetworkPolicy", receiverName, codeDigest, {
			spec: {
				podSelector: { matchLabels: { [managedKey]: receiverName } },
				policyTypes: ["Ingress", "Egress"],
				egress: [],
				ingress: [
					{
						from: [
							{
								namespaceSelector: {
									matchLabels: {
										"kubernetes.io/metadata.name": controllerNamespace,
									},
								},
								podSelector: { matchLabels: controllerSelector },
							},
						],
						ports: [{ port, protocol: "TCP" }],
					},
				],
			},
		}),
		...sides.map((side) => deployment(side, codeDigest, runtimeImage, pullMaterial)),
		...sides.map((side) =>
			declaration("Service", resourceName(side), codeDigest, {
				spec: {
					type: "ClusterIP",
					selector: { [managedKey]: receiverName, [sideKey]: side },
					ports: [{ name: "http", port, targetPort: "http", protocol: "TCP" }],
				},
			}),
		),
		declaration("Certificate", tlsName, codeDigest, {
			spec: {
				secretName: tlsName,
				dnsNames: hosts,
				issuerRef: {
					name: issuer,
					kind: "ClusterIssuer",
					group: "cert-manager.io",
				},
				privateKey: { rotationPolicy: "Always" },
			},
		}),
		...sides.map((side) => {
			const host = hostFor(side);
			const name = resourceName(side);
			const object = declaration("Ingress", name, codeDigest, {
				spec: {
					ingressClassName: ingressClass,
					tls: [{ hosts: [host], secretName: tlsName }],
					rules: [
						{
							host,
							http: {
								paths: [manifestPath, authorizationsPath].map((path) => ({
									path,
									pathType: "Exact",
									backend: { service: { name, port: { name: "http" } } },
								})),
							},
						},
					],
				},
			});
			object.metadata.annotations[
				"nginx.ingress.kubernetes.io/enable-access-log"
			] = "false";
			return object;
		}),
	];
	return { codeDigest, objects, declarationDigest: digest(objects) };
}
