import { posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { nativeWorkloads } from "./native-preservation.ts";
import { digest, object, type PortalTransport, target } from "./portal.ts";

const namespacePath = `/api/v1/namespaces/${target.namespace}`;
const releases = `${namespacePath}/secrets?${new URLSearchParams({
	labelSelector: `owner=helm,name=${target.release}`,
})}`;
// The approved adapter index pins this HCI cluster's linux/amd64 manifest and config.
const adapterAmd64Manifest = "sha256:17ca1b3358b59c4afd311d631f408a700c84da43fdb48f6c6660d968f960732a";
const adapterAmd64Config = "sha256:700d249867b69ec18a5eb614b21779abb2cefe769a90dee39a87f15d6d41ec46";
const releasePrefix = `sh.helm.release.v1.${target.release}.v`;

function requireSite(
	value: unknown,
	code = "HCI_RELEASE_UNCONFIRMED",
): asserts value {
	if (!value) throw new Error(code);
}

export async function readKubernetes(transport: PortalTransport, path: string) {
	try {
		const response = await transport(path, {
			method: "GET",
			headers: { accept: "application/json" },
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.timeout(15_000),
		});
		requireSite(response.ok && !response.redirected);
		return object(await response.json());
	} catch {
		throw new Error("HCI_SITE_READ_FAILED");
	}
}

export async function readInstalledRelease(transport: PortalTransport, includeManifest = false) {
	const list = await readKubernetes(transport, releases);
	requireSite(
		list.kind === "SecretList" &&
			Array.isArray(list.items) &&
			!object(list.metadata).continue,
	);
	const revisions = list.items
		.map((value) => {
			const entry = object(value);
			const meta = object(entry.metadata);
			const labels = object(meta.labels);
			const revision = Number(labels.version);
			requireSite(
				Number.isSafeInteger(revision) &&
					revision > 0 &&
					entry.type === "helm.sh/release.v1" &&
					meta.name === `${releasePrefix}${revision}` &&
					meta.namespace === target.namespace &&
					labels.owner === "helm" &&
					labels.name === target.release,
			);
			return { entry, revision, status: labels.status };
		})
		.sort((a, b) => b.revision - a.revision);
	requireSite(
		new Set(revisions.map(({ revision }) => revision)).size ===
			revisions.length,
	);
	const latest = revisions[0];
	requireSite(latest?.status === "deployed");
	try {
		const encoded = object(latest.entry.data).release;
		requireSite(
			typeof encoded === "string" && encoded.length <= 2 * 1024 * 1024,
		);
		const compressed = Buffer.from(
			Buffer.from(encoded, "base64").toString("ascii"),
			"base64",
		);
		const record = object(
			JSON.parse(
				gunzipSync(compressed, { maxOutputLength: 16 * 1024 * 1024 }).toString(
					"utf8",
				),
			),
		);
		const chart = object(object(record.chart).metadata);
		requireSite(
			record.name === target.release &&
				record.namespace === target.namespace &&
				record.version === latest.revision &&
				object(record.info).status === "deployed" &&
				chart.name === "agents-anywhere" &&
				typeof chart.version === "string" &&
				typeof record.manifest === "string" &&
				record.manifest.length > 0,
		);
		const { adapter, ...native } = object(record.config);
		return {
			revision: latest.revision,
			chartVersion: chart.version,
			nativeConfig: digest(native),
			manifestDigest: digest(record.manifest),
			...(includeManifest ? { manifest: record.manifest } : {}),
			adapter,
		};
	} catch {
		throw new Error("HCI_RELEASE_UNCONFIRMED");
	}
}

export async function readNamespaceUid(
	transport: PortalTransport,
	expected: string,
) {
	const [version, namespace] = await Promise.all([
		readKubernetes(transport, "/version"),
		readKubernetes(transport, namespacePath),
	]);
	const metadata = object(namespace.metadata);
	requireSite(
		version.gitVersion === "v1.16.14" &&
			namespace.kind === "Namespace" &&
			metadata.name === target.namespace &&
			!metadata.deletionTimestamp &&
			metadata.uid === expected,
		"HCI_TARGET_MISMATCH",
	);
	return expected;
}

const apps = `/apis/apps/v1/namespaces/${target.namespace}`;
const deployments = `${apps}/deployments`;

export function readNativeWorkloads(transport: PortalTransport) {
	return Promise.all(nativeWorkloads.map(({ resource, name }) =>
		readKubernetes(transport, `${apps}/${resource}/${name}`),
	));
}

async function readyDeployment(
	transport: PortalTransport,
	component: "api" | "adapter",
) {
	const name = `${target.release}-${component}`;
	const deployment = await readKubernetes(transport, `${deployments}/${name}`);
	const metadata = object(deployment.metadata);
	const spec = object(deployment.spec);
	const status = object(deployment.status);
	requireSite(
		deployment.kind === "Deployment" &&
			metadata.name === name &&
			metadata.namespace === target.namespace &&
			!metadata.deletionTimestamp &&
			typeof metadata.generation === "number" &&
			metadata.generation === status.observedGeneration &&
			typeof spec.replicas === "number" &&
			spec.replicas > 0 &&
			status.replicas === spec.replicas &&
			status.readyReplicas === spec.replicas &&
			status.updatedReplicas === spec.replicas &&
			status.availableReplicas === spec.replicas,
		"HCI_WORKLOAD_NOT_READY",
	);
	return { metadata, spec, name };
}

function verifyAdapterMounts(
	podSpec: Record<string, unknown>,
	container: Record<string, unknown>,
) {
	requireSite(
		Array.isArray(podSpec.volumes) && Array.isArray(container.volumeMounts),
		"HCI_ADAPTER_MISMATCH",
	);
	const volumes = podSpec.volumes.map(object);
	const mounts = container.volumeMounts.map(object);

	function hasWholeVolume(name: string, path: string, readOnly: boolean) {
		const overlapping = mounts.filter(({ mountPath }) => {
			if (typeof mountPath !== "string") return false;
			const normalized = posix.normalize(mountPath);
			return normalized === path || normalized.startsWith(`${path}/`);
		});
		const [mount] = overlapping;
		return (
			overlapping.length === 1 &&
			mount?.name === name &&
			mount.mountPath === path &&
			(mount.readOnly ?? false) === readOnly &&
			(mount.subPath ?? "") === "" &&
			(mount.subPathExpr ?? "") === ""
		);
	}

	const accounts = object(
		volumes.find((entry) => entry.name === "accounts")?.secret ?? {},
	);
	const operations = object(
		volumes.find((entry) => entry.name === "operations")?.persistentVolumeClaim ??
			{},
	);
	requireSite(
		accounts.secretName === "agents-anywhere-adapter-accounts" &&
			operations.claimName === "agents-anywhere-adapter-operations" &&
			(operations.readOnly ?? false) === false &&
			hasWholeVolume("accounts", "/run/agents-anywhere", true) &&
			hasWholeVolume("operations", "/var/lib/agents-anywhere-adapter", false),
		"HCI_ADAPTER_MISMATCH",
	);
}

export async function verifySupplierWorkloads(
	transport: PortalTransport,
	expectedImage: string,
) {
	const [, { metadata, spec, name }] = await Promise.all([
		readyDeployment(transport, "api"),
		readyDeployment(transport, "adapter"),
	]);
	const podTemplate = object(object(spec.template).spec);
	const match = object(object(spec.selector).matchLabels);
	const selector = Object.entries(match)
		.map(([key, value]) => {
			requireSite(
				/^[a-zA-Z0-9./_-]+$/u.test(key) &&
					typeof value === "string" &&
					/^[a-zA-Z0-9._-]+$/u.test(value),
			);
			return `${key}=${value}`;
		})
		.join(",");
	requireSite(
		selector &&
			spec.replicas === 1 &&
			object(spec.strategy).type === "Recreate" &&
			podTemplate.automountServiceAccountToken === false &&
			Array.isArray(podTemplate.containers) &&
			podTemplate.containers.length === 1 &&
			object(podTemplate.containers[0]).image === expectedImage,
		"HCI_ADAPTER_MISMATCH",
	);
	verifyAdapterMounts(podTemplate, object(podTemplate.containers[0]));
	const pods = await readKubernetes(
		transport,
		`${namespacePath}/pods?${new URLSearchParams({ labelSelector: selector })}`,
	);
	requireSite(
		pods.kind === "PodList" &&
			Array.isArray(pods.items) &&
			pods.items.length === 1 &&
			!object(pods.metadata).continue,
	);
	const pod = object(pods.items[0]);
	const podMeta = object(pod.metadata);
	const state = object(pod.status);
	const podSpec = object(pod.spec);
	const [podContainer] = Array.isArray(podSpec.containers)
		? podSpec.containers.map(object)
		: [];
	const [container] = Array.isArray(state.containerStatuses)
		? state.containerStatuses.map(object)
		: [];
	const [owner] = Array.isArray(podMeta.ownerReferences)
		? podMeta.ownerReferences
				.map(object)
				.filter((value) => value.controller === true)
		: [];
	const reportedImage = typeof container?.imageID === "string"
		? container.imageID.replace(/^(?:docker-pullable|docker|containerd):\/\//u, "")
		: "";
	const repository = expectedImage.split("@")[0];
	requireSite(
		!podMeta.deletionTimestamp &&
			podMeta.namespace === target.namespace &&
			state.phase === "Running" &&
			podSpec.automountServiceAccountToken === false &&
			container?.ready === true &&
			container.name === "adapter" &&
			podContainer?.image === expectedImage &&
			podContainer.name === "adapter" &&
			[expectedImage, `${repository}@${adapterAmd64Manifest}`, adapterAmd64Config].includes(reportedImage) &&
			owner?.kind === "ReplicaSet" &&
			typeof owner.name === "string" &&
			owner.name.startsWith(`${name}-`) &&
			/^[a-z0-9-]+$/u.test(owner.name),
		"HCI_ADAPTER_MISMATCH",
	);
	const replicaSet = await readKubernetes(
		transport,
		`/apis/apps/v1/namespaces/${target.namespace}/replicasets/${owner.name}`,
	);
	const replicaMeta = object(replicaSet.metadata);
	requireSite(
		replicaSet.kind === "ReplicaSet" &&
			replicaMeta.uid === owner.uid &&
			Array.isArray(replicaMeta.ownerReferences) &&
			replicaMeta.ownerReferences
				.map(object)
				.some(
					(value) =>
						value.controller === true &&
						value.kind === "Deployment" &&
						value.name === name &&
						value.uid === metadata.uid,
				),
		"HCI_ADAPTER_MISMATCH",
	);
	verifyAdapterMounts(podSpec, podContainer);
}
