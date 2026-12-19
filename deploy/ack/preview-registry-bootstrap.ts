import assert from "node:assert/strict";
import type { renderPreviewChart } from "./preview-chart.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { previewImagePullContext } from "./preview-render-values.ts";
import { isPreviewSlot, previewNamespace } from "./preview-slot.ts";
import { bootstrapPreviewRegistrySecret } from "./registry-bootstrap.ts";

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
	const slot = typeof namespace === "string" ? namespace.split("-").at(-1) : undefined;
	assert(isPreviewSlot(slot) && namespace === previewNamespace(slot) && release === "agent-infra" &&
		typeof name === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(name), "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID");
	try {
		bootstrapPreviewRegistrySecret(target, documents, kube);
	} catch (error) {
		const code = error instanceof Error ? error.message : undefined;
		const previewCode = code === undefined ? undefined : previewBootstrapErrors.get(code);
		if (previewCode) assert.fail(previewCode);
		throw error;
	}
}

const previewBootstrapErrors = new Map([
	["REGISTRY_BOOTSTRAP_INPUT_INVALID", "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID"],
	["REGISTRY_BOOTSTRAP_OWNERSHIP_MISMATCH", "PREVIEW_REGISTRY_BOOTSTRAP_OWNERSHIP_INVALID"],
	["REGISTRY_BOOTSTRAP_CREATE_FAILED", "PREVIEW_REGISTRY_BOOTSTRAP_CREATE_FAILED"],
	["REGISTRY_BOOTSTRAP_READBACK_FAILED", "PREVIEW_REGISTRY_BOOTSTRAP_CREATE_FAILED"],
]);
