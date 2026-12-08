import { digest, object, target } from "./portal.ts";

type Yaml = typeof import("yaml");

export const nativeWorkloads = [
	{ kind: "Deployment", name: `${target.release}-api`, resource: "deployments" },
	{ kind: "StatefulSet", name: `${target.release}-postgresql`, resource: "statefulsets" },
	{ kind: "StatefulSet", name: `${target.release}-redis`, resource: "statefulsets" },
] as const;

function requireEvidence(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function resourceKey(apiVersion: string, kind: string, name: string) {
	return `${apiVersion}/${kind}/${name}`;
}

function identity(resource: Record<string, unknown>) {
	const { apiVersion, kind } = resource;
	const { namespace, name } = object(resource.metadata);
	requireEvidence(
		typeof apiVersion === "string" && apiVersion.length > 0 &&
		typeof kind === "string" && kind.length > 0 &&
		namespace === target.namespace &&
		typeof name === "string" && name.length > 0,
		"HCI_NATIVE_OBJECT_SCOPE_MISMATCH",
	);
	return resourceKey(apiVersion, kind, name);
}

function resources(values: readonly unknown[]) {
	const entries = new Map<string, Record<string, unknown>>();
	for (const value of values) {
		const resource = object(value);
		const key = identity(resource);
		requireEvidence(!entries.has(key), "HCI_NATIVE_OBJECT_DUPLICATE");
		entries.set(key, resource);
	}
	return entries;
}

function manifestResources(text: string, parseAllDocuments: Yaml["parseAllDocuments"]) {
	return resources(parseAllDocuments(text).flatMap((document) => {
		requireEvidence(
			document.errors.length === 0 && document.warnings.length === 0,
			"HCI_NATIVE_MANIFEST_INVALID",
		);
		const value: unknown = document.toJS({ maxAliasCount: 0 });
		return value === null ? [] : [value];
	}));
}

function updateObject(text: unknown, parseDocument: Yaml["parseDocument"]) {
	requireEvidence(typeof text === "string", "HCI_NATIVE_UPDATES_INVALID");
	const document = parseDocument(text, { schema: "json" });
	requireEvidence(
		document.errors.length === 0 && document.warnings.length === 0,
		"HCI_NATIVE_UPDATES_INVALID",
	);
	return object(document.toJS({ maxAliasCount: 0 }));
}

function workload(objectMap: ReturnType<typeof resources>, key: string) {
	const entry = objectMap.get(key);
	requireEvidence(entry, "HCI_NATIVE_WORKLOAD_MISSING");
	const spec = object(entry.spec);
	const template = object(spec.template);
	const replicas = spec.replicas;
	const containers = object(template.spec).containers;
	requireEvidence(
		typeof replicas === "number" && Number.isSafeInteger(replicas) && replicas >= 0 &&
		Array.isArray(containers) && containers.length > 0,
		"HCI_NATIVE_WORKLOAD_SPEC_INVALID",
	);
	return { entry, spec, replicas };
}

function observedWorkload(objectMap: ReturnType<typeof resources>, key: string) {
	const { entry, replicas } = workload(objectMap, key);
	const { uid, resourceVersion, deletionTimestamp } = object(entry.metadata);
	requireEvidence(
		typeof uid === "string" && uid.length > 0 &&
		typeof resourceVersion === "string" && resourceVersion.length > 0 &&
		deletionTimestamp == null,
		"HCI_NATIVE_WORKLOAD_IDENTITY_INVALID",
	);
	return { key, entry, replicas };
}

function withAnnotations(
	entry: Record<string, unknown>,
	annotations: Record<string, string>,
) {
	const metadata = object(entry.metadata);
	return {
		...entry,
		metadata: {
			...metadata,
			annotations: { ...object(metadata.annotations ?? {}), ...annotations },
		},
	};
}

type ProtectedProjection = Readonly<{
	requestDigest: string;
	manifests: string;
	updates: string;
	proposed: readonly unknown[];
	// Resolved from the authenticated Demeter task and effective Helm metadata
	// (including Helm's appVersion normalization) on the protected path.
	appSuite: string;
	version: string;
	appVersion: string;
}>;

export async function verifyNativePreservation(input: {
	requestDigest: string;
	historicalManifest: string;
	live: readonly unknown[];
	// The caller must obtain the full projection through the approved private
	// route and verify its original task, candidate, request digest and site.
	projection: ProtectedProjection | null;
}) {
	const { projection } = input;
	requireEvidence(projection, "HCI_NATIVE_PROPOSED_WRITE_UNAVAILABLE");
	requireEvidence(
		projection.requestDigest === input.requestDigest,
		"HCI_NATIVE_WRITE_SCOPE_MISMATCH",
	);
	// The current supplier runner is dependency-free. Load the pinned repo
	// parser only when the full evidence is available for comparison.
	const { parseAllDocuments, parseDocument } = await import("yaml").catch(() => {
		throw new Error("HCI_NATIVE_MANIFEST_PARSER_UNAVAILABLE");
	});
	const historical = manifestResources(input.historicalManifest, parseAllDocuments);
	const rendered = manifestResources(projection.manifests, parseAllDocuments);
	const { updated, created, deleted, ...extra } = updateObject(projection.updates, parseDocument);
	requireEvidence(
		Array.isArray(updated) && Array.isArray(created) &&
		(deleted === null || (Array.isArray(deleted) && deleted.length === 0)) &&
		Object.keys(extra).length === 0,
		"HCI_NATIVE_UPDATES_INVALID",
	);
	const updates = updated.map((value) => {
		const { from, to, ...extra } = object(value);
		requireEvidence(Object.keys(extra).length === 0, "HCI_NATIVE_UPDATES_INVALID");
		const update = { from: updateObject(from, parseDocument), to: updateObject(to, parseDocument) };
		requireEvidence(identity(update.from) === identity(update.to), "HCI_NATIVE_TARGET_MISMATCH");
		return update;
	});
	const from = resources(updates.map((update) => update.from));
	requireEvidence(
		from.size === historical.size &&
		[...historical].every(([key, resource]) => {
			const previous = from.get(key);
			return previous !== undefined && digest(previous) === digest(resource);
		}),
		"HCI_NATIVE_HISTORY_MISMATCH",
	);
	const views = resources(updates.map((update) => update.to));
	const additions = resources(created);
	const approvedAdditions = [
		resourceKey("apps/v1", "Deployment", `${target.release}-adapter`),
		resourceKey("v1", "Service", `${target.release}-adapter`),
	];
	requireEvidence(
		views.size === historical.size && [...historical.keys()].every((key) => views.has(key)) &&
		additions.size === approvedAdditions.length && approvedAdditions.every((key) => additions.has(key)) &&
		rendered.size === views.size + additions.size &&
		[...views.keys(), ...additions.keys()].every((key) => rendered.has(key)),
		"HCI_NATIVE_TARGET_MISMATCH",
	);
	const { appSuite, version, appVersion } = projection;
	requireEvidence(
		typeof appSuite === "string" && appSuite.length > 0 &&
		typeof version === "string" && version.length > 0 &&
		typeof appVersion === "string",
		"HCI_NATIVE_TARGET_MISMATCH",
	);
	const renderAnnotations = {
		"app.agoralab.co/appsuite": appSuite,
		"app.agoralab.co/cluster": target.cluster,
	};
	const applyAnnotations = {
		...renderAnnotations,
		"meta.helm.sh/release-name": target.release,
		"meta.helm.sh/release-namespace": target.namespace,
		"meta.helm.sh/release-version": version,
		"meta.helm.sh/release-appversion": appVersion,
		"meta.helm.sh/release-appVersion": appVersion,
	};
	const live = resources(input.live);
	const proposed = resources(projection.proposed);
	requireEvidence(
		live.size === nativeWorkloads.length && proposed.size === nativeWorkloads.length,
		"HCI_NATIVE_WORKLOAD_IDENTITY_INVALID",
	);
	const comparisons = nativeWorkloads.map(({ kind, name }) => {
		const key = resourceKey("apps/v1", kind, name);
		const previous = workload(historical, key);
		const observed = observedWorkload(live, key);
		const metadata = object(observed.entry.metadata);
		const ownership = object(metadata.annotations ?? {});
		requireEvidence(
			object(metadata.labels ?? {})["app.kubernetes.io/managed-by"] === "Helm" &&
			(!Object.hasOwn(ownership, "meta.helm.sh/release-name") ||
				ownership["meta.helm.sh/release-name"] === target.release) &&
			(!Object.hasOwn(ownership, "meta.helm.sh/release-namespace") ||
				ownership["meta.helm.sh/release-namespace"] === target.namespace),
			"HCI_NATIVE_WORKLOAD_IDENTITY_INVALID",
		);
		const capacityAdjustedHistory = {
			...previous.entry,
			spec: { ...previous.spec, replicas: observed.replicas },
		};
		requireEvidence(
			digest(workload(rendered, key).entry) === digest(withAnnotations(capacityAdjustedHistory, renderAnnotations)) &&
			digest(workload(views, key).entry) === digest(withAnnotations(capacityAdjustedHistory, applyAnnotations)),
			"HCI_NATIVE_TARGET_DRIFT",
		);
		const admitted = observedWorkload(proposed, key);
		requireEvidence(
			digest(admitted.entry) === digest(withAnnotations(observed.entry, applyAnnotations)),
			"HCI_NATIVE_PROPOSED_WRITE_DRIFT",
		);
		return { key, observed: observed.entry, admitted: admitted.entry };
	});
	return digest({
		requestDigest: input.requestDigest,
		history: digest(input.historicalManifest),
		manifests: digest(projection.manifests),
		updates: digest(projection.updates),
		comparisons,
	});
}
