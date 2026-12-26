import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAcceptanceInputJson } from "./acceptance-source.ts";
import type { renderPreviewChart } from "./preview-chart.ts";
import { previewConfigurationArchivePath, type PreviewConfigurationPackageV1, readConfigurationArchive } from "./preview-configuration-package.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { previewImagePullContext, readPreviewInput } from "./preview-render-values.ts";
import { isPreviewSlot, previewNamespace } from "./preview-slot.ts";
import { bootstrapPreviewRegistrySecret, type initialRegistryComparison, readInitialPreviewRegistrySecret, renderedInitialRegistrySecret } from "./registry-bootstrap.ts";

type Client = (args: string[], input?: string) => string;
type InitialSelection = { name: string; namespaceUid: string; configurationSha256: string };

// Cover Pod templates, hooks and nested projections in this render only.
// This cannot establish which live workloads have access to the item.
function checkNodeReferences(value: any, name: string) {
	if (!value || typeof value !== "object") return;
	assert(value.secretName !== name && value.secret?.name !== name &&
		value.secretKeyRef?.name !== name && value.secretRef?.name !== name);
	if (value.kind === "ServiceAccount") {
		for (const ref of [...(value.secrets ?? []), ...(value.imagePullSecrets ?? [])]) assert(ref.name !== name);
	}
	for (const child of Object.values(value)) checkNodeReferences(child, name);
}

// Pods (including Helm hooks) and ECI caches use separate Helm values.
// Check the effective selection on each consumer of the merged render.
function checkInitialPullConsumers(documents: Record<string, any>[], namespace: string, name: string) {
	let pods = 0;
	for (const { kind, spec } of documents) {
		if (kind === "ImageCache") {
			assert(Array.isArray(spec?.images) && spec.images.length > 0 &&
				isDeepStrictEqual(spec.imagePullSecrets, [namespace + ":" + name]));
			continue;
		}
		if (!["Pod", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"].includes(kind)) continue;
		const workload = kind === "CronJob" ? spec?.jobTemplate?.spec : spec;
		const pod = kind === "Pod" ? spec : workload?.template?.spec;
		assert(Array.isArray(pod?.containers) && pod.containers.length > 0 &&
			isDeepStrictEqual(pod.imagePullSecrets, [{ name }]));
		pods++;
	}
	assert(pods > 0);
}

// Only the declarations in the reviewed package are available to the first
// probe. The ordinary install checks the same mapping against the projection.
function initialNodeMapping(pkg: PreviewConfigurationPackageV1, selected: string) {
	const read = (path: string) => parseAcceptanceInputJson(
		Buffer.from(pkg.files[path]!, "base64").toString("utf8"),
	) as Record<string, any>;
	const lane = read("environments/p3/lane.json");
	const spec = read("environments/p3/deploy-materials.json");
	const { items } = read(".secrets/p3/secrets.json");
	assert(pkg.namespaceUid && spec.schemaVersion === 1 && spec.slot === "p3" && spec.namespace === pkg.namespace &&
		spec.installationId === pkg.installationId && spec.namespaceUid === pkg.namespaceUid && typeof spec.version === "string" &&
		/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(spec.version));
	const name = lane.images.pullSecret;
	const key = ".dockerconfigjson";
	const type = "kubernetes.io/dockerconfigjson";
	const entries = Object.values<Record<string, any>>(items);
	const paths = entries.flatMap(item => Object.values(item.keys));
	const unique = (file: string) => typeof file === "string" && Object.hasOwn(spec.files, file) && ["json", "text"].includes(spec.files[file]) &&
		paths.filter(value => value === file).length === 1;
	const node = items[name];
	const file = node.keys[key];
	const app = lane.standardTemplateRegistry.credentialsSecretRef;
	// The Worker also uses this name for Agent and Session Pods (workloadImagePullSpecV1).
	assert(typeof name === "string" && name === selected && name.length <= 253 && /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u.test(name) &&
		// config/api and config/worker are also projected into processes.
		node.type === type && node.keep !== false && Object.keys(node.keys).length === 1 && unique(file) && file.startsWith("material/") &&
		entries.filter(item => item.type === type || Object.hasOwn(item.keys, key)).length === 1 &&
		typeof app.name === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(app.name) && app.name !== name);
	return { name, key, file, app, items, unique, release: lane.release };
}

// The probe selects just the node, but render binds both declarations and
// their file registrations. Only network evidence can be added later.
function initialRegistryMappings(pkg: PreviewConfigurationPackageV1, selected: string) {
	const { name, key, file, app, items, unique, release } = initialNodeMapping(pkg, selected);
	const application = items[app.name];
	const appFile = application?.keys[app.key];
	assert(application && typeof app.key === "string" && /^[a-zA-Z0-9_.-]+$/u.test(app.key) &&
		(application.type === undefined || application.type === "Opaque") && unique(appFile) && file !== appFile);
	return { name, key, file, app, appFile, release };
}

export function verifyInitialRegistryDraft(pkg: PreviewConfigurationPackageV1, selected: string) {
	try {
		initialRegistryMappings(pkg, selected);
	} catch {
		throw new Error("PREVIEW_INITIAL_REGISTRY_INVALID");
	}
}

// Only after the network gate are both materials available in the projection.
export async function verifyInitialRegistrySelection(
	slot: PreviewInstallationSlot, documents: Record<string, any>[], initial: InitialSelection,
) {
	try {
		assert(slot.id === "p3");
		const root = realpathSync(slot.laneRoot);
		const path = join(root, previewConfigurationArchivePath);
		const stat = lstatSync(path);
		assert(realpathSync(path) === path && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
			!(stat.mode & 0o077) && stat.size <= 18 * 1024 * 1024);
		const { binding, package: pkg } = readConfigurationArchive(readFileSync(path));
		assert(binding.packageSha256 === initial.configurationSha256 && binding.namespaceUid && binding.namespaceUid === initial.namespaceUid);
		const environment = "environments/p3";
		const secrets = ".secrets/p3";
		const sealed = async (base: string, file: string) => {
			const bytes = await readPreviewInput(join(root, base), file);
			assert(bytes.toString("base64") === pkg.files[base + "/" + file]);
		};
		await sealed(environment, "lane.json");
		await sealed(environment, "deploy-materials.json");
		await sealed(secrets, "secrets.json");
		const { name, key, file, app, appFile, release } = initialRegistryMappings(pkg, initial.name);
		// bindInstallation rewrites the marker with indentation. The sealed
		// version already has to contain this UID, with no added fields.
		const marker = "material/installation.json";
		const stored = await readPreviewInput(join(root, secrets), marker);
		const original = Buffer.from(pkg.files[secrets + "/" + marker]!, "base64");
		assert(isDeepStrictEqual(parseAcceptanceInputJson(stored.toString("utf8")), parseAcceptanceInputJson(original.toString("utf8"))));
		const pull = renderedInitialRegistrySecret({ name, namespace: binding.namespace, release }, documents);
		checkNodeReferences(documents, name);
		checkInitialPullConsumers(documents, binding.namespace, name);
		const matches = documents.filter(doc => doc.kind === "Secret" && doc.metadata.name === app.name);
		const match = matches[0];
		assert(matches.length === 1 && match && match.apiVersion === "v1" && match.type === "Opaque" &&
			(match.metadata.namespace === undefined || match.metadata.namespace === binding.namespace) && !Object.hasOwn(match, "stringData"));
		const projected = async (path: string) => (await readPreviewInput(join(root, secrets), path)).toString("base64");
		const value = await projected(file);
		const separate = await projected(appFile);
		assert(value && separate && value !== separate && pull.data[key] === value && match.data?.[app.key] === separate);
	} catch {
		throw new Error("PREVIEW_INITIAL_REGISTRY_INVALID");
	}
}

export async function verifyRenderedPreviewRegistry(
	slot: PreviewInstallationSlot,
	release: Parameters<typeof previewImagePullContext>[1],
	chart: Awaited<ReturnType<typeof renderPreviewChart>>,
	kube: Client,
	initial?: InitialSelection,
) {
	if (initial !== undefined) await verifyInitialRegistrySelection(slot, chart.documents, initial);
	const { namespace, images } = loadPreviewLane(slot);
	const { digests, prefix, registry } = await previewImagePullContext(slot, release);
	const invalid = "PREVIEW_STANDARD_REGISTRY_INVALID";
	const name = registry?.credentialsSecretRef?.name;
	const key = registry?.credentialsSecretRef?.key;
	assert(typeof name === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(name) && typeof key === "string" && key && prefix === chart.values.prefix, invalid);
	const documents = [...chart.documents];
	if (!documents.some(document => document.kind === "Secret" && document.metadata.name === name)) {
		assert(!initial, invalid);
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

type InitialRead = {
	materials?: (() => void) & { readonly initialRegistry?: ReturnType<typeof initialRegistryComparison> };
	installationSha256: string; runId: string | undefined; attempt: string;
} & ({ phase: "pending" } | { phase: "final"; first: object | undefined });

// The caller carries an opaque reference, never a digest usable as proof.
const pendingReads = new WeakMap<NonNullable<InitialRead["materials"]>, { first: object; observation: string } | null>();

export function bootstrapPreviewRegistryPull(
	target: { namespace: string; release: string; name: string },
	documents: Record<string, any>[],
	kube: Client,
	initial?: InitialRead,
) {
	const { namespace, release, name } = target;
	const slot = typeof namespace === "string" ? namespace.split("-").at(-1) : undefined;
	assert(isPreviewSlot(slot) && namespace === previewNamespace(slot) && release === "agent-infra" &&
		typeof name === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(name), "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID");
	try {
		if (initial !== undefined) {
			const { materials, runId, attempt, installationSha256 } = initial;
			assert(slot === "p3" && runId && typeof materials === "function" && materials.initialRegistry,
				"REGISTRY_BOOTSTRAP_INPUT_INVALID");
			const prior = pendingReads.get(materials);
			assert(initial.phase === "pending" && prior === undefined ||
				initial.phase === "final" && prior && prior.first === initial.first, "REGISTRY_BOOTSTRAP_INPUT_INVALID");
			const matches = materials.initialRegistry(target, documents, { runId, attempt, installationSha256 });
			assert(typeof matches === "function", "REGISTRY_BOOTSTRAP_INPUT_INVALID");
			// A failed or unanswered GET cannot be replayed with the same projection.
			pendingReads.set(materials, null);
			const current = readInitialPreviewRegistrySecret(target, documents, kube);
			assert(matches(current) === true, "REGISTRY_BOOTSTRAP_READBACK_INVALID");
			if (initial.phase === "pending") {
				const first = Object.freeze({});
				pendingReads.set(materials, { first, observation: current });
				return first;
			}
			assert(current === prior?.observation, "REGISTRY_BOOTSTRAP_READBACK_INVALID");
			return;
		}
		bootstrapPreviewRegistrySecret(target, documents, kube);
	} catch (error) {
		const code = error instanceof Error ? error.message : undefined;
		const previewCode = code === undefined ? undefined : previewBootstrapErrors.get(code);
		if (previewCode) assert.fail(previewCode);
		if (initial !== undefined) throw new Error("PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID");
		throw error;
	}
}

const previewBootstrapErrors = new Map([
	["REGISTRY_BOOTSTRAP_READ_FAILED", "PREVIEW_REGISTRY_BOOTSTRAP_READ_FAILED"],
	["REGISTRY_BOOTSTRAP_READBACK_INVALID", "PREVIEW_REGISTRY_BOOTSTRAP_READBACK_INVALID"],
	["REGISTRY_BOOTSTRAP_INPUT_INVALID", "PREVIEW_REGISTRY_BOOTSTRAP_INPUT_INVALID"],
	["REGISTRY_BOOTSTRAP_OWNERSHIP_MISMATCH", "PREVIEW_REGISTRY_BOOTSTRAP_OWNERSHIP_INVALID"],
	["REGISTRY_BOOTSTRAP_CREATE_FAILED", "PREVIEW_REGISTRY_BOOTSTRAP_CREATE_FAILED"],
	["REGISTRY_BOOTSTRAP_READBACK_FAILED", "PREVIEW_REGISTRY_BOOTSTRAP_CREATE_FAILED"],
]);
