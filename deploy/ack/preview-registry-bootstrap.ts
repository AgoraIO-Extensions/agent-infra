import assert from "node:assert/strict";
import type { renderPreviewChart } from "./preview-chart.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { previewImagePullContext } from "./preview-render-values.ts";

type Client = (args: string[], input?: string) => string;

export async function verifyRenderedPreviewRegistry(
	slot: PreviewInstallationSlot,
	release: Parameters<typeof previewImagePullContext>[1],
	chart: Awaited<ReturnType<typeof renderPreviewChart>>,
	kube: Client,
) {
	const { namespace, images } = loadPreviewLane(slot);
	const { digests, prefix, registry } = await previewImagePullContext(slot, release);
	const invalid = "PREVIEW_STANDARD_REGISTRY_INVALID";
	const name = registry?.credentialsSecretRef?.name;
	const key = registry?.credentialsSecretRef?.key;
	assert(typeof name === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(name) && typeof key === "string" && key && prefix === chart.values.prefix, invalid);
	const documents = [...chart.documents];
	if (!documents.some(document => document.kind === "Secret" && document.metadata.name === name)) {
		const keys = kube(["get", "secret", name, "-n", namespace, "-o",
			"go-template={{range $key, $value := .data}}{{println $key}}{{end}}"]).trim().split("\n");
		assert(keys.includes(key), invalid);
		documents.push({ kind: "Secret", metadata: { name, namespace }, data: { [key]: "" } });
	}
	const currentTemplates = Object.fromEntries(["codex", "claude", "opencode", "pi"].map(template => {
		const name = "agent-runtime-" + template;
		return [template, { repository: prefix + "/" + name, digest: digests.get(name)! }];
	}));
	const { validateStandardTemplateRegistryDeploymentV1 } = await import("./standard-template-registry-preflight.ts");
	const result = validateStandardTemplateRegistryDeploymentV1({
		documents, namespace, binding: registry, currentTemplates,
		imagePullSecretName: images.pullSecret, retainedTemplates: [], requiredRetainedTemplates: [],
	});
	assert(result.status === "passed", invalid);
	return result;
}

export function bootstrapPreviewRegistryPull(
	target: { namespace: string; release: string; name: string },
	documents: Record<string, any>[],
	kube: Client,
) {
	const { namespace, release, name } = target;
	const invalid = "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID";
	assert(/^agent-infra-preview-p[1-5]$/u.test(namespace) && release === "agent-infra" && /^[a-z0-9][a-z0-9.-]*$/u.test(name), invalid);
	const type = "kubernetes.io/dockerconfigjson";
	const managed = "app.kubernetes.io/managed-by";
	const releaseLabel = "meta.helm.sh/release-name";
	const releaseNamespace = "meta.helm.sh/release-namespace";
	const ownership = `{{.type}}|{{index .metadata.labels "${managed}"}}|{{index .metadata.annotations "${releaseLabel}"}}|{{index .metadata.annotations "${releaseNamespace}"}}`;
	const expected = [type, "Helm", release, namespace].join("|");
	const exists = () => {
		const actual = kube(["get", "secret", name, "-n", namespace, "--ignore-not-found", "-o", "go-template=" + ownership]).trim();
		assert(!actual || actual === expected, "PREVIEW_REGISTRY_BOOTSTRAP_OWNERSHIP_INVALID");
		return actual === expected;
	};
	const matches = documents.filter(document => document.kind === "Secret" && document.metadata?.name === name);
	const [secret] = matches;
	assert(matches.length === 1 && secret?.apiVersion === "v1" && secret.type === type &&
		(secret.metadata.namespace === undefined || secret.metadata.namespace === namespace) &&
		secret.metadata.labels?.[managed] === "Helm" && typeof secret.data?.[".dockerconfigjson"] === "string" &&
		secret.data[".dockerconfigjson"].length > 0, invalid);
	if (exists()) return;
	const object = structuredClone(secret);
	const annotations = object.metadata.annotations ?? {};
	assert((annotations[releaseLabel] === undefined || annotations[releaseLabel] === release) &&
		(annotations[releaseNamespace] === undefined || annotations[releaseNamespace] === namespace), invalid);
	object.metadata.namespace = namespace;
	object.metadata.annotations = { ...annotations, [releaseLabel]: release, [releaseNamespace]: namespace };
	try {
		kube(["create", "-n", namespace, "-f", "-", "-o", "name"], JSON.stringify(object));
	} catch {
		// Read the exact Helm-owned object when Kubernetes committed without returning an acknowledgment.
	}
	assert(exists(), "PREVIEW_REGISTRY_BOOTSTRAP_CREATE_FAILED");
}
