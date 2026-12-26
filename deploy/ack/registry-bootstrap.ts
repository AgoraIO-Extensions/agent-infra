import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseAcceptanceInputJson } from "./acceptance-source.ts";

type Kubectl = (args: string[], input?: string) => string;
type Document = Record<string, any>;
type Target = { namespace: string; release: string; helmHistoryNamespace?: string };

const type = "kubernetes.io/dockerconfigjson";
const managedBy = "app.kubernetes.io/managed-by";
const releaseName = "meta.helm.sh/release-name";
const releaseNamespace = "meta.helm.sh/release-namespace";
const ownership = `{{.type}}|{{index .metadata.labels "${managedBy}"}}|{{index .metadata.annotations "${releaseName}"}}|{{index .metadata.annotations "${releaseNamespace}"}}`;
const resourceName = /^[a-z0-9][a-z0-9.-]*$/u;
const invalid = "REGISTRY_BOOTSTRAP_INPUT_INVALID";

function renderedSecret(documents: Document[], name: string) {
	const matches = documents.filter(document => document?.kind === "Secret" && document.metadata?.name === name);
	assert(matches.length === 1 && matches[0], invalid);
	return matches[0];
}

function validateSecret(secret: Document, namespace: string) {
	const { metadata } = secret;
	const { annotations } = metadata;
	const dockerConfig = secret.data?.[".dockerconfigjson"];
	assert(secret.apiVersion === "v1" && secret.type === type &&
		(metadata.namespace === undefined || metadata.namespace === namespace) &&
		metadata.labels?.[managedBy] === "Helm" && typeof dockerConfig === "string" && dockerConfig.length > 0 &&
		(annotations == null || (typeof annotations === "object" && !Array.isArray(annotations))), invalid);
}

function ensureOwnedSecret(
	{ namespace, release, helmHistoryNamespace = namespace, name }: Target & { name: string },
	kube: Kubectl,
	prepare: () => Document,
) {
	const expected = [type, "Helm", release, helmHistoryNamespace].join("|");
	const exists = () => {
		const actual = kube(["get", "secret", name, "-n", namespace, "--ignore-not-found", "-o", "go-template=" + ownership]).trim();
		assert(!actual || actual === expected, "REGISTRY_BOOTSTRAP_OWNERSHIP_MISMATCH");
		return actual === expected;
	};
	if (exists()) return;

	const secret = prepare();
	const input = JSON.stringify({
		...secret,
		metadata: {
			...secret.metadata,
			namespace,
			annotations: {
				...secret.metadata.annotations,
				[releaseName]: release,
				[releaseNamespace]: helmHistoryNamespace,
			},
		},
	});
	let acknowledged = false;
	try {
		kube(["create", "-n", namespace, "-f", "-", "-o", "name"], input);
		acknowledged = true;
	} catch {
		// Kubernetes may have committed the create before the response was lost.
	}
	assert(exists(), acknowledged ? "REGISTRY_BOOTSTRAP_READBACK_FAILED" : "REGISTRY_BOOTSTRAP_CREATE_FAILED");
}

export function bootstrapRegistryPull(
	lane: Target & { images?: { pullPrefix?: string; pullSecret?: string } },
	documents: Document[],
	kube: Kubectl,
) {
	if (!lane.images?.pullPrefix) return;
	const { namespace, release, helmHistoryNamespace = namespace } = lane;
	const name = lane.images.pullSecret;
	assert(typeof name === "string" && resourceName.test(name) &&
		[namespace, release, helmHistoryNamespace].every(value => typeof value === "string" && resourceName.test(value)), invalid);
	const secret = renderedSecret(documents, name);
	const run: Kubectl = (args, input) => {
		try {
			return kube(args, input);
		} catch {
			throw new Error("REGISTRY_BOOTSTRAP_READ_FAILED");
		}
	};
	ensureOwnedSecret({ namespace, release, helmHistoryNamespace, name }, run, () => {
		validateSecret(secret, namespace);
		return secret;
	});
}

export function renderedInitialRegistrySecret(
	{ namespace, release, name }: { namespace: string; release: string; name: string },
	documents: Document[],
) {
	const secret = renderedSecret(documents, name);
	validateSecret(secret, namespace);
	const key = ".dockerconfigjson";
	const content = secret.data[key];
	const { annotations } = secret.metadata;
	const secrets = documents.filter(document => document?.kind === "Secret");
	// Only the installer can retire the item before handoff. A matching
	// omission on the live object must not opt it into Helm cleanup.
	assert(Object.keys(secret.data).length === 1 && !Object.hasOwn(secret, "stringData") &&
		annotations?.["helm.sh/resource-policy"] === "keep" &&
		["uid", "resourceVersion", "deletionTimestamp", "deletionGracePeriodSeconds", "ownerReferences", "finalizers"].every(k => !Object.hasOwn(secret.metadata, k)) &&
		Buffer.from(content, "base64").toString("base64") === content &&
		(annotations?.[releaseName] === undefined || annotations[releaseName] === release) &&
		(annotations?.[releaseNamespace] === undefined || annotations[releaseNamespace] === namespace) &&
		secrets.every(other => other === secret || (other.type !== type && !Object.hasOwn(other.data ?? {}, key) &&
			!Object.hasOwn(other.stringData ?? {}, key) && !Object.values(other.data ?? {}).includes(content) &&
			!Object.values(other.stringData ?? {}).some(value => typeof value === "string" && Buffer.from(value).toString("base64") === content))), invalid);
	return secret;
}

// This comparison is local to one install. Neither GET attests to the
// original creation or authorizes a create, replacement or handoff.
export function readInitialPreviewRegistrySecret(
	{ namespace, release, name }: { namespace: string; release: string; name: string },
	documents: Document[],
	kube: Kubectl,
) {
	const secret = renderedInitialRegistrySecret({ namespace, release, name }, documents);
	// Kubernetes defaults an omitted Secret.immutable to false.
	const { immutable = false } = secret;
	assert(typeof immutable === "boolean", invalid);
	const key = ".dockerconfigjson";
	const content = secret.data[key];
	const { labels, annotations } = secret.metadata;
	let live: Document;
	try {
		live = parseAcceptanceInputJson(kube(["get", "secret", name, "-n", namespace, "-o", "json"])) as Document;
	} catch {
		throw new Error("REGISTRY_BOOTSTRAP_READ_FAILED");
	}
	const meta = live?.metadata;
	const empty = (items: unknown) => items === undefined || Array.isArray(items) && items.length === 0;
	const expected = { ...annotations, [releaseName]: release, [releaseNamespace]: namespace };
	assert(live?.apiVersion === "v1" && live.kind === "Secret" && live.type === type &&
		(live.immutable === undefined ? false : live.immutable) === immutable &&
		meta?.name === name && meta.namespace === namespace && typeof meta.uid === "string" &&
		/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(meta.uid) &&
		typeof meta.resourceVersion === "string" && /^\S+$/u.test(meta.resourceVersion) &&
		meta.deletionTimestamp === undefined && meta.deletionGracePeriodSeconds === undefined &&
		empty(meta.ownerReferences) && empty(meta.finalizers) &&
		Object.entries(labels).every(([k, v]) => meta.labels?.[k] === v) &&
		Object.entries(expected).every(([k, v]) => meta.annotations?.[k] === v) &&
		!Object.hasOwn(live, "stringData") && isDeepStrictEqual(live.data, { [key]: content }), "REGISTRY_BOOTSTRAP_READBACK_INVALID");
	return createHash("sha256").update(JSON.stringify([namespace, release, name, meta.uid, meta.resourceVersion, content, immutable])).digest("hex");
}

export function bootstrapPreviewRegistrySecret(
	{ namespace, release, name }: { namespace: string; release: string; name: string },
	documents: Document[],
	kube: Kubectl,
) {
	const secret = renderedSecret(documents, name);
	validateSecret(secret, namespace);
	ensureOwnedSecret({ namespace, release, name }, kube, () => {
		const annotations = secret.metadata.annotations ?? {};
		assert((annotations[releaseName] === undefined || annotations[releaseName] === release) &&
			(annotations[releaseNamespace] === undefined || annotations[releaseNamespace] === namespace), invalid);
		return secret;
	});
}
