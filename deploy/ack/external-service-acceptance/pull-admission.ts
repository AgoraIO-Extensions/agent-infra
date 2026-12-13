import { isIP } from "node:net";
import { declaredFields, installedNamespaceUid, namespaceBindingLabel, receiverPodTemplate } from "./bootstrap.ts";
import { declaredObjects, managedKey, namespace, receiverName, runtimePullSecret, sha256, sideKey, type Declaration } from "./objects.ts";

export const runtimeProbeName = "aa4438-mock-runtime-probe";
export const pullGuardName = "ack-4438-receiver-pull";
export const pullOwnerLabel = "agent-infra.agora.io/ack-4438-pull-namespace-uid";
const placementSha256 = "9b9e4b947cd966bbd46643edf296bc2bde13f886e41277d12ea201999fcdb7d4";
const admissionApi = "admissionregistration.k8s.io/v1";
const nodeTolerations = ["not-ready", "unreachable"].map((node) => ({
	key: `node.kubernetes.io/${node}`, operator: "Exists", effect: "NoExecute", tolerationSeconds: 300,
}));

export function reviewedProbeNodes(nodes: unknown): string[] {
	if (!Array.isArray(nodes) || nodes.length !== 4 || sha256(JSON.stringify(nodes)) !== placementSha256)
		throw new Error("ACK_4438_PROBE_PLACEMENT_MISMATCH");
	return nodes;
}

function normalizedPod(template: ReturnType<typeof receiverPodTemplate>["spec"]) {
	return {
		...template, serviceAccountName: "default", serviceAccount: "default",
		priority: 0, preemptionPolicy: "PreemptLowerPriority",
		tolerations: [...template.tolerations, ...nodeTolerations],
	};
}

export function runtimeColdStartPods(deployments: Declaration[], nodes: readonly string[], egress: { ip: string; port: number }) {
	if (!isIP(egress.ip) || !Number.isInteger(egress.port) || egress.port < 1 || egress.port > 65535)
		throw new Error("ACK_4438_PROBE_NETWORK_TARGET_INVALID");
	const template = receiverPodTemplate(deployments[0]).spec;
	const { args, volumeMounts, ...container } = template.containers[0] as Record<string, unknown>;
	const { volumes, ...spec } = normalizedPod(template) as Record<string, unknown>;
	const command = ["node", "--input-type=module", "-e", [
		'import { createServer } from "node:http";',
		'import { connect } from "node:net";',
		'createServer((req, res) => { res.statusCode = req.method === "GET" && req.url === "/readyz" ? 200 : 404; res.end(); }).listen(8080, "0.0.0.0");',
		`const socket = connect({ host: ${JSON.stringify(egress.ip)}, port: ${egress.port} });`,
		'socket.setTimeout(5000);',
		'socket.once("connect", () => { console.log("EGRESS_CONNECTED"); socket.destroy(); });',
		'socket.once("timeout", () => { console.log("EGRESS_TIMEOUT"); socket.destroy(); });',
		'socket.once("error", () => console.log("EGRESS_ERROR"));',
	].join("\n")];
	return nodes.map((node) => ({
		apiVersion: "v1", kind: "Pod",
		metadata: { namespace, name: runtimeProbeName, labels: { [managedKey]: receiverName } },
		spec: {
			...spec, restartPolicy: "Never", activeDeadlineSeconds: 600,
			nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64", "kubernetes.io/hostname": node },
			containers: [{ ...container, imagePullPolicy: "Always", command }],
		},
	}));
}

const literal = JSON.stringify;
const empty = (path: string) => `(!has(${path}) || size(${path}) == 0)`;
const same = (path: string, value: string) => `${path} == ${literal(value)}`;
const count = (path: string, n: number) => `has(${path}) && size(${path}) == ${n}`;
const ownerPrefix = (path: string, kind: string) =>
	`${count(path, 1)} && ${same(path + "[0].apiVersion", "apps/v1")} && ${same(path + "[0].kind", kind)} && has(${path}[0].controller) && ${path}[0].controller && ${path}[0].uid != ""`;

// Inspect every way a Kubernetes Pod can consume this named material.
function materialReference(spec: string) {
	const name = literal(runtimePullSecret);
	const containers = ["containers", "initContainers", "ephemeralContainers"].map((field) =>
		`(has(${spec}.${field}) && ${spec}.${field}.exists(c, (has(c.envFrom) && c.envFrom.exists(e, has(e.secretRef) && e.secretRef.name == ${name})) || (has(c.env) && c.env.exists(e, has(e.valueFrom) && has(e.valueFrom.secretKeyRef) && e.valueFrom.secretKeyRef.name == ${name}))))`);
	const volume = [
		`has(v.secret) && v.secret.secretName == ${name}`,
		`has(v.projected) && v.projected.sources.exists(s, has(s.secret) && s.secret.name == ${name})`,
		...["azureFile", "cephfs", "cinder", "flexVolume", "iscsi", "rbd", "scaleIO", "storageos"].map((field) =>
			field === "azureFile" ? `has(dyn(v).${field}) && dyn(v).${field}.secretName == ${name}`
				: `has(dyn(v).${field}) && has(dyn(v).${field}.secretRef) && dyn(v).${field}.secretRef.name == ${name}`),
		`has(v.csi) && has(v.csi.nodePublishSecretRef) && v.csi.nodePublishSecretRef.name == ${name}`,
	];
	return [
		`(has(${spec}.imagePullSecrets) && ${spec}.imagePullSecrets.exists(s, s.name == ${name}))`,
		`(has(${spec}.volumes) && ${spec}.volumes.exists(v, ${volume.map((condition) => `(${condition})`).join(" || ")}))`,
		...containers,
	].join(" || ");
}

export function pullAdmissionObjects(
	image: string,
	installer: string,
	writer: string,
	nodes: readonly string[],
	egress: { ip: string; port: number },
	namespaceUid = installedNamespaceUid,
) {
	const deployments = declaredObjects(undefined, image, true).objects.filter(({ kind }) => kind === "Deployment");
	const probes = runtimeColdStartPods(deployments, nodes, egress);
	const requestUser = "request.userInfo.username";
	const owner = "object.metadata.ownerReferences";
	const group = (checks: string[]) => `(${checks.join(" && ")})`;
	const specForPod = "object.spec";
	const specForTemplate = "object.spec.template.spec";
	const probe = probes.map((pod) => group(declaredFields(specForPod, pod.spec, true))).join(" || ");
	const probeAllowed = group([
		'request.operation == "CREATE"', same(requestUser, installer), same("object.metadata.name", runtimeProbeName),
		`object.metadata.labels == ${literal(probes[0].metadata.labels)}`,
		empty("object.metadata.annotations"), empty(owner), empty("object.metadata.finalizers"), `(${probe})`,
	]);
	const allowController = (controller: string) =>
		`(${same(requestUser, `system:serviceaccount:kube-system:${controller}`)} || ${same(requestUser, "system:kube-controller-manager")})`;
	const receiverAllowed = deployments.map((deployment) => {
		const template = receiverPodTemplate(deployment);
		const side = (template.metadata as { labels: Record<string, string> }).labels[sideKey];
		const name = deployment.metadata.name;
		const owned = `${owner}[0].name.startsWith(${literal(name + "-")})`;
		return group([
			'request.operation == "CREATE"', allowController("replicaset-controller"),
			ownerPrefix(owner, "ReplicaSet"), owned,
			same(`object.metadata.labels[${literal(sideKey)}]`, side),
			same(`object.metadata.labels[${literal(managedKey)}]`, receiverName),
			`object.metadata.name.startsWith(${owner}[0].name + "-")`,
			...declaredFields(specForPod, normalizedPod(template.spec), true),
		]);
	}).join(" || ");
	const replicaAllowed = deployments.map((deployment) => {
		const template = receiverPodTemplate(deployment);
		return group([
			allowController("deployment-controller"), ownerPrefix(owner, "Deployment"),
			same(owner + "[0].name", deployment.metadata.name),
			`object.metadata.name.startsWith(${literal(deployment.metadata.name + "-")})`,
			...declaredFields(specForTemplate, template.spec, true),
		]);
	}).join(" || ");
	const deployAllowed = deployments.map((deployment) => {
		const template = receiverPodTemplate(deployment);
		return group([
			same(requestUser, writer), same("object.metadata.name", deployment.metadata.name),
			...declaredFields(specForTemplate, template.spec, true),
		]);
	}).join(" || ");
	const bound = same(`namespaceObject.metadata.labels[${literal(namespaceBindingLabel)}]`, namespaceUid);
	const requireBound = (expr: string) => group([bound, `(${expr})`]);
	const changes = ["CREATE", "UPDATE"];
	const specifications = [
		{
			name: pullGuardName, apiGroup: "", apiVersion: "v1", resources: ["pods", "pods/ephemeralcontainers"],
			operations: changes,
			validations: [
				`!(${same("object.metadata.name", runtimeProbeName)} || ${materialReference(specForPod)}) || ${requireBound(`${probeAllowed} || ${receiverAllowed}`)}`,
			],
		},
		{
			name: pullGuardName + "-controllers", apiGroup: "apps", apiVersion: "v1", resources: ["deployments", "replicasets"],
			operations: changes,
			validations: [
				`!(${materialReference(specForTemplate)}) || ${requireBound(`request.kind.kind == "Deployment" ? (${deployAllowed}) : (${replicaAllowed})`)}`,
			],
		},
		{
			name: pullGuardName + "-accounts", apiGroup: "", apiVersion: "v1", resources: ["serviceaccounts"],
			operations: changes,
			validations: [`(!has(object.imagePullSecrets) || object.imagePullSecrets.all(s, s.name != ${literal(runtimePullSecret)})) && (!has(object.secrets) || object.secrets.all(s, s.name != ${literal(runtimePullSecret)}))`],
		},
		{
			name: pullGuardName + "-secret", apiGroup: "", apiVersion: "v1", resources: ["secrets"],
			operations: [...changes, "DELETE"],
			validations: [`(request.operation == "DELETE" ? oldObject.metadata.name : object.metadata.name) != ${literal(runtimePullSecret)} || ${requireBound(group([
				same(requestUser, installer),
				`(request.operation == "DELETE" ? (has(request.options.preconditions) && has(request.options.preconditions.uid) && request.options.preconditions.uid == oldObject.metadata.uid) : ${group([
					'request.operation == "CREATE"',
					'has(object.immutable) && object.immutable',
					same("object.type", "kubernetes.io/dockerconfigjson"),
				`object.metadata.labels == ${literal({ [managedKey]: receiverName, [pullOwnerLabel]: namespaceUid })}`,
					empty(owner), empty("object.metadata.finalizers"),
					'has(object.data) && size(object.data) == 1 && ".dockerconfigjson" in object.data',
				])})`,
			]))}`],
		},
	];
	return specifications.flatMap(({ name, apiGroup, apiVersion, resources, operations, validations }) => [
		{ apiVersion: admissionApi, kind: "ValidatingAdmissionPolicy", metadata: { name },
			spec: {
				failurePolicy: "Fail",
				matchConstraints: {
					matchPolicy: "Equivalent",
					namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } }, objectSelector: {},
					resourceRules: [{ apiGroups: [apiGroup], apiVersions: [apiVersion], operations, resources, scope: "Namespaced" }],
				},
				validations: validations.map((expression) => ({ expression, reason: "Forbidden", message: "Receiver pull material is restricted to the reviewed installation" })),
			} },
		{ apiVersion: admissionApi, kind: "ValidatingAdmissionPolicyBinding", metadata: { name },
			spec: { policyName: name, validationActions: ["Deny"] } },
	]);
}
