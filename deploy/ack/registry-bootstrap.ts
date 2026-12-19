import assert from "node:assert/strict";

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
	assert(matches.length === 1, invalid);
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
