import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";

// These are Helm values and Kubernetes resource shapes from the approved release.
type ObjectFields = Record<string, any>;
type Resource = ObjectFields & { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };
type CandidateIds = { replaceCompletedAdminId: string; newCodexId: string };
type RunAttempt = { run: number; attempt: number };
type Declaration = CandidateIds & {
	schemaVersion: 1;
	originalRunAttempt: string;
	failedResumeRunAttempt: string;
	expectedDeployedRevision: number;
	adoptedEnvironmentSha: string;
	appSourceSha: string;
	sdkDigest: string;
};

const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const templates = ["claude", "codex", "opencode", "pi"] as const;
const configName = /^agent-infra-publication-admin-[0-9a-f]{12}$/u;
// Helm 3.18.5 uses a two-way JSON merge for these non-registered Go types.
const ownershipPatchResources = {
	ImageCache: "imagecaches.eci.alibabacloud.com",
	Certificate: "certificates.cert-manager.io",
	MutatingAdmissionPolicy: "mutatingadmissionpolicies.admissionregistration.k8s.io",
	MutatingAdmissionPolicyBinding: "mutatingadmissionpolicybindings.admissionregistration.k8s.io",
} as const;
const inventoryVersions: Record<string, string> = {
	ConfigMap: "v1", Secret: "v1", Service: "v1", ServiceAccount: "v1", PersistentVolumeClaim: "v1",
	Deployment: "apps/v1", StatefulSet: "apps/v1", Ingress: "networking.k8s.io/v1", NetworkPolicy: "networking.k8s.io/v1",
	ClusterRole: "rbac.authorization.k8s.io/v1", ClusterRoleBinding: "rbac.authorization.k8s.io/v1",
	Role: "rbac.authorization.k8s.io/v1", RoleBinding: "rbac.authorization.k8s.io/v1",
	ValidatingAdmissionPolicy: "admissionregistration.k8s.io/v1", ValidatingAdmissionPolicyBinding: "admissionregistration.k8s.io/v1",
	MutatingAdmissionPolicy: "admissionregistration.k8s.io/v1", MutatingAdmissionPolicyBinding: "admissionregistration.k8s.io/v1",
	Certificate: "cert-manager.io/v1", ImageCache: "eci.alibabacloud.com/v1",
};
const pathFor = (publicationId: string, action: string) =>
	`/internal/ops/standard-template-releases/${publicationId}/${action}-automatic`;

export const administratorDeclarationPath = "agent-infra/environments/prod/publication-admin-prepare.json";

function scoped(condition: unknown): asserts condition {
	if (!condition) throw new Error("ADMIN_PREPARE_WRITE_SCOPE");
}

export function administratorRun(value: string): RunAttempt {
	const fields = typeof value === "string" && /^([1-9]\d{0,14})\/([1-9]\d{0,5})$/u.exec(value);
	scoped(fields);
	return { run: Number(fields[1]), attempt: Number(fields[2]) };
}

export function administratorDeclaration(raw: string): Declaration {
	const value = JSON.parse(raw) as Declaration;
	const fields = ["adoptedEnvironmentSha", "appSourceSha", "expectedDeployedRevision", "failedResumeRunAttempt",
		"newCodexId", "originalRunAttempt", "replaceCompletedAdminId", "schemaVersion", "sdkDigest"];
	scoped(value && Object.keys(value).sort().every((field, index) => field === fields[index]) &&
		Object.keys(value).length === fields.length && value.schemaVersion === 1 &&
		Number.isSafeInteger(value.expectedDeployedRevision) && value.expectedDeployedRevision > 0 &&
		[value.adoptedEnvironmentSha, value.appSourceSha].every(sha => typeof sha === "string" && /^[a-f0-9]{40}$/u.test(sha)) &&
		typeof value.sdkDigest === "string" && /^sha256:[a-f0-9]{64}$/u.test(value.sdkDigest) &&
		[value.replaceCompletedAdminId, value.newCodexId].every(field => typeof field === "string" && id.test(field)) &&
		value.replaceCompletedAdminId !== value.newCodexId &&
		administratorRun(value.originalRunAttempt).run !== administratorRun(value.failedResumeRunAttempt).run);
	return value;
}

export function administratorCandidate(values: ObjectFields, proposal: CandidateIds) {
	const { replaceCompletedAdminId: replace, newCodexId: next } = proposal;
	const selected: ObjectFields = values.automaticTemplatePublication?.publicationIds;
	const admins: unknown[] = values.publicationAdminIngress?.publicationIds;
	scoped(typeof replace === "string" && id.test(replace) && typeof next === "string" && id.test(next) &&
		selected && Array.isArray(admins) && admins.length === 4 && values.publicationAdminIngress.rollbackPublicationIds === undefined &&
		Object.keys(selected).sort().join(",") === templates.join(",") &&
		templates.every(template => typeof selected[template] === "string" && id.test(selected[template])) &&
		new Set(admins).size === 4 && Object.values(selected).every(publicationId => admins.includes(publicationId)) &&
		admins.includes(replace) && selected.codex !== replace && !admins.includes(next));
	return {
		...values,
		publicationAdminIngress: {
			...values.publicationAdminIngress,
			publicationIds: admins.map(publicationId => publicationId === replace ? next : publicationId),
			rollbackPublicationIds: admins,
		},
	};
}

export function releaseResources(manifest: string) {
	const objects = new Map<string, Resource>();
	for (const document of parseAllDocuments(manifest, { uniqueKeys: true, logLevel: "silent" })) {
		scoped(!document.errors.length);
		const resource = document.toJSON() as Resource | null;
		if (resource === null) continue;
		scoped(typeof resource.kind === "string" && typeof resource.apiVersion === "string" &&
			typeof resource.metadata?.name === "string" && !resource.metadata?.annotations?.["helm.sh/hook"]);
		const key = resourceKey(resource);
		scoped(!objects.has(key));
		objects.set(key, resource);
	}
	scoped(objects.size > 0);
	return objects;
}

export function administratorUpgradeHooks(rendered: string, archived: Array<{ name: string; manifest?: string; events?: string[] }>) {
	const writes = new Map<string, Resource>();
	const allowed = new Map([
		["agent-infra-platform-migration", "pre-install,pre-upgrade"],
		["agent-infra-directory-migration", "pre-install,pre-upgrade"],
		["agent-infra-minio-bucket", "post-install,post-upgrade"],
	]);
	for (const document of parseAllDocuments(rendered, { uniqueKeys: true, logLevel: "silent" })) {
		scoped(!document.errors.length);
		const resource = document.toJSON() as Resource | null;
		const hook = resource?.metadata?.annotations?.["helm.sh/hook"];
		if (!hook || hook === "test") continue;
		scoped(resource?.kind === "Job" && allowed.get(resource.metadata.name) === hook && !writes.has(resource.metadata.name));
		writes.set(resource.metadata.name, resource);
	}
	const baseline = archived.filter(hook => hook.events?.join(",") !== "test");
	scoped(baseline.length === writes.size && new Set(baseline.map(hook => hook.name)).size === writes.size &&
		baseline.every(hook => {
			const current = writes.get(hook.name);
			const [document] = parseAllDocuments(hook.manifest ?? "", { uniqueKeys: true });
			return current && hook.events?.join(",") === allowed.get(hook.name) && document && !document.errors.length &&
				isDeepStrictEqual(current, document.toJSON());
		}));
	return writes.get("agent-infra-minio-bucket");
}

const resourceKey = (resource: Resource) =>
	[resource.apiVersion, resource.kind, resource.metadata.namespace ?? "", resource.metadata.name].join("/");

function webAdminVolume(web: Resource) {
	const volumes: ObjectFields[] = web.spec?.template?.spec?.volumes;
	scoped(Array.isArray(volumes));
	const selected = volumes.filter(volume => volume.name === "publication-admin");
	scoped(selected.length === 1 && configName.test(selected[0]?.configMap?.name));
	return selected[0]!;
}

export function requireAdministratorDiff(before: string, after: string, { replaceCompletedAdminId, newCodexId }: CandidateIds) {
	const original = releaseResources(before);
	const candidate = releaseResources(after);
	const expected = structuredClone(original);
	const find = (kind: string, name: string) => {
		const objects = [...expected.values()].filter(item => item.kind === kind && item.metadata.name === name);
		scoped(objects.length === 1);
		return objects[0]!;
	};
	const web = find("Deployment", "agent-infra-web");
	const ingress = find("Ingress", "agent-infra-publication-admin");
	const previousName = webAdminVolume(web).configMap.name as string;
	const previous = find("ConfigMap", previousName);
	const nextWeb = candidate.get(resourceKey(web));
	scoped(nextWeb);
	const nextName = webAdminVolume(nextWeb).configMap.name as string;
	scoped(previousName !== nextName && ![...original.values()].some(item => item.kind === "ConfigMap" && item.metadata.name === nextName));
	const next = structuredClone(previous);
	next.metadata.name = nextName;
	const preparePath = pathFor(newCodexId, "prepare");
	scoped(typeof next.data?.["admin.conf"] === "string" && next.immutable === true);
	for (const action of ["prepare", "revoke"]) {
		const from = pathFor(replaceCompletedAdminId, action);
		const to = pathFor(newCodexId, action);
		const rules: ObjectFields[] = ingress.spec?.rules;
		scoped(rules?.length === 1 && Array.isArray(rules[0]?.http?.paths));
		const paths = (rules[0]!.http.paths as ObjectFields[]).filter(path => path.path === from);
		scoped(paths.length === 1 && paths[0]?.pathType === "Exact" &&
			isDeepStrictEqual(paths[0].backend, { service: { name: "agent-infra-web", port: { number: 8081 } } }) &&
			next.data["admin.conf"].includes(`location = ${from} {`) &&
			next.data["admin.conf"].includes(`$request_uri != "${from}"`));
		paths[0].path = to;
		next.data["admin.conf"] = next.data["admin.conf"].replaceAll(from, to);
	}
	webAdminVolume(web).configMap.name = nextName;
	expected.set(resourceKey(next), next);
	scoped(isDeepStrictEqual(candidate, expected));
	const patches = [
		{ verb: "patch", kind: web.kind, name: web.metadata.name },
		{ verb: "patch", kind: ingress.kind, name: ingress.metadata.name },
	];
	return {
		preparePath, previousName, nextName,
		writes: [{ verb: "create", kind: next.kind, name: nextName }, ...patches],
		rollbackWrites: [...patches, { verb: "delete", kind: next.kind, name: nextName }],
	};
}

type AllowedWrites = ReturnType<typeof requireAdministratorDiff>["writes"];

export function requireAdministratorLiveDiff(json: string, allowed: AllowedWrites, proposal: CandidateIds, previousName: string) {
	const value = JSON.parse(json);
	scoped(Array.isArray(value) && value.length === allowed.length &&
		allowed.every(write => value.filter(entry => entry.kind === write.kind && entry.name === write.name &&
			entry.namespace === "agent-infra" && entry.changesSuppressed !== true &&
			entry.changeType === ({ create: "ADD", patch: "MODIFY", delete: "REMOVE" } as const)[write.verb as "create" | "patch" | "delete"]).length === 1));
	for (const entry of value.filter(entry => entry.changeType === "MODIFY")) {
		const changes: ObjectFields[] = entry.changes;
		scoped(Array.isArray(changes) && changes.every(change => change.change === "replace"));
		if (entry.kind === "Deployment") {
			const [change] = changes;
			scoped(changes.length === 1 && change?.field === "name" &&
				/^spec\.template\.spec\.volumes\[\d+\]\.configMap$/u.test(change.path) &&
				change.oldValue === previousName &&
				change.newValue === allowed.find(write => write.verb === "create")?.name);
		} else {
			scoped(changes.length === 2 && ["prepare", "revoke"].every(action => changes.some(change =>
				change.field === "path" && /^spec\.rules\[0\]\.http\.paths\[\d+\]$/u.test(change.path) &&
				change.oldValue === pathFor(proposal.replaceCompletedAdminId, action) &&
				change.newValue === pathFor(proposal.newCodexId, action))));
		}
	}
}

export function declaredFieldsMatch(declared: unknown, live: unknown): boolean {
	if (!declared || typeof declared !== "object") return isDeepStrictEqual(declared, live);
	if (Array.isArray(declared))
		return Array.isArray(live) && declared.length === live.length &&
			declared.every((item, index) => declaredFieldsMatch(item, live[index]));
	return !!live && typeof live === "object" && !Array.isArray(live) &&
		Object.entries(declared).every(([key, value]) => declaredFieldsMatch(value, (live as ObjectFields)[key]));
}

export function requireAdminConfigMapCreation(manifest: string, name: string, dryRun: (object: Resource) => Resource) {
	const configs = [...releaseResources(manifest).values()].filter(resource => resource.kind === "ConfigMap" && resource.metadata.name === name);
	scoped(configName.test(name) && configs.length === 1);
	const expected = configs[0]!;
	expected.metadata.namespace = "agent-infra";
	expected.metadata.labels = { ...expected.metadata.labels, "app.kubernetes.io/managed-by": "Helm" };
	expected.metadata.annotations = { ...expected.metadata.annotations, "meta.helm.sh/release-name": "agent-infra",
		"meta.helm.sh/release-namespace": "agent-infra" };
	const actual = dryRun(expected);
	for (const field of ["uid", "resourceVersion", "creationTimestamp", "managedFields"]) delete actual.metadata[field];
	scoped(isDeepStrictEqual(actual, expected));
}

export function checkAdministratorOwnership(
	manifest: string, read: () => Resource[],
	dryRun: (resource: string, namespace: string | undefined, name: string, patch: string) => Resource,
) {
	const declarations = [...releaseResources(manifest).values()];
	const inventory = read();
	scoped(inventory.length === declarations.length);
	const byKindName = ({ kind, metadata }: Resource) => kind + "/" + metadata.name;
	const live = new Map(inventory.map(resource => [byKindName(resource), resource]));
	scoped(live.size === inventory.length && new Set(declarations.map(byKindName)).size === declarations.length);
	const owner = { "meta.helm.sh/release-name": "agent-infra", "meta.helm.sh/release-namespace": "agent-infra" };
	const before = new Map<string, Resource>();
	for (const declared of declarations) {
		const key = byKindName(declared);
		const observed = live.get(key);
		scoped(inventoryVersions[declared.kind] === declared.apiVersion &&
			observed?.apiVersion === declared.apiVersion && observed.metadata.uid && observed.metadata.resourceVersion &&
			!observed.metadata.deletionTimestamp && declaredFieldsMatch(declared, observed) &&
			observed.metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm" &&
			Object.entries(owner).every(([annotation, value]) => observed.metadata.annotations?.[annotation] === value));
		const kind = declared.kind as keyof typeof ownershipPatchResources;
		if (!Object.hasOwn(ownershipPatchResources, kind) ||
			Object.entries(owner).every(([annotation, value]) => declared.metadata.annotations?.[annotation] === value)) continue;
		const validManager = observed.metadata.managedFields?.some((entry: ObjectFields) =>
			entry.manager === "helm" && entry.operation === "Update" && entry.apiVersion === observed.apiVersion &&
			Object.keys(owner).every(annotation => Object.hasOwn(entry.fieldsV1?.["f:metadata"]?.["f:annotations"] ?? {}, `f:${annotation}`)));
		scoped(validManager && Object.entries(owner).every(([annotation, value]) =>
			declared.metadata.annotations?.[annotation] === undefined || declared.metadata.annotations[annotation] === value));
		const patch = JSON.stringify({ metadata: { annotations: owner } });
		const projection = dryRun(ownershipPatchResources[kind], observed.metadata.namespace, observed.metadata.name, patch);
		scoped(isDeepStrictEqual(projection, observed));
		before.set(key, observed);
	}
	const confirm = () => {
		const after = new Map(read().map(resource => [byKindName(resource), resource]));
		scoped(after.size === live.size && [...live].every(([key, resource]) => isDeepStrictEqual(after.get(key), resource)));
	};
	if (before.size) confirm();
	return { reassertedOwnership: before.size, confirm, resources: inventory.map(resource => ({
		kind: resource.kind, name: resource.metadata.name, uid: resource.metadata.uid,
	})).sort((a, b) => `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`)) };
}

type Kubectl = (args: string[], input?: string) => string;

export function readAdministratorInventory(manifest: string, kubectl: Kubectl): Resource[] {
	const result = JSON.parse(kubectl(["-n", "agent-infra", "get", "-f", "-", "--show-managed-fields", "-o", "json"], manifest));
	return Array.isArray(result.items) ? result.items : [result];
}

export function checkAdministratorNativeOwnership(manifest: string, work: string, kubectl: Kubectl) {
	const directory = mkdtempSync(join(work, "admin-ownership-"));
	try {
		return checkAdministratorOwnership(manifest, () => readAdministratorInventory(manifest, kubectl), (resource, namespace, name, patch) => {
			// kubectl reopens this path and Linux Node child stdin is a socket.
			const file = join(directory, "patch.json");
			writeFileSync(file, patch, { mode: 0o600, flag: "wx" });
			try {
				return JSON.parse(kubectl([...(namespace ? ["-n", namespace] : []), "patch", resource, name,
					"--type=merge", "--field-manager=helm", "--dry-run=server", `--patch-file=${file}`,
					"--show-managed-fields", "-o", "json"]));
			} finally { rmSync(file); }
		});
	} finally { rmSync(directory, { recursive: true }); }
}

export function requireInstalledAdministratorResources(manifest: string, live: Resource[], original: ReturnType<typeof checkAdministratorOwnership>["resources"],
	writes: AllowedWrites) {
	const expected = [...releaseResources(manifest).values()];
	const key = ({ kind, metadata }: Resource) => kind + "/" + metadata.name;
	const actualByName = new Map(live.map(resource => [key(resource), resource]));
	const previous = new Map(original.map(resource => [resource.kind + "/" + resource.name, resource.uid]));
	scoped(live.length === expected.length && actualByName.size === expected.length);
	for (const resource of expected) {
		const actual = actualByName.get(key(resource));
		scoped(actual?.metadata.uid && !actual.metadata.deletionTimestamp && declaredFieldsMatch(resource, actual) &&
			(previous.has(key(resource)) ? actual.metadata.uid === previous.get(key(resource)) :
				writes.some(write => write.verb === "create" && write.kind === resource.kind && write.name === resource.metadata.name)));
	}
}

export type AdministratorPublicationState = {
	publicationId: string;
	status: string;
	workerReady: boolean;
	bindingSha256: string;
	requestDigest: string;
	validationRef: string;
	catalogId: string | null;
	catalogRevision: string | null;
	activations: number;
	preparations: number;
	outbox: number;
};

type Readback = {
	originals: AdministratorPublicationState[];
	candidateExists: boolean;
	candidate: AdministratorPublicationState | null;
	authoritySha256: string | null;
	otherAuthoritySha256: string;
	references: Array<{ actual: string; transport?: string; omittedTransport?: string }>;
};

export function requireAdministratorReadback(
	readbacks: Readback[], expectedReplicas: number, ids: string[], proposal: CandidateIds, frozen?: Readback,
): Readback {
	const [observed] = readbacks;
	const sha256 = /^[a-f0-9]{64}$/u;
	const readiness = /^template-[a-f0-9]{64}$/u;
	const provedState = (state: AdministratorPublicationState) => typeof state.workerReady === "boolean" &&
		sha256.test(state.bindingSha256) && sha256.test(state.requestDigest) && readiness.test(state.validationRef) &&
		typeof state.catalogId === "string" && id.test(state.catalogId) &&
		typeof state.catalogRevision === "string" && /^[1-9]\d{0,18}$/u.test(state.catalogRevision) &&
		Number.isSafeInteger(state.activations) && Number.isSafeInteger(state.outbox) && state.preparations === 1;
	scoped(observed && readbacks.length === expectedReplicas && expectedReplicas >= 2 && ids.length === 4 &&
		readbacks.every(readback => isDeepStrictEqual(readback.originals, observed.originals) &&
			isDeepStrictEqual(readback.references, observed.references) &&
			readback.otherAuthoritySha256 === observed.otherAuthoritySha256 &&
			(readback.authoritySha256 === null || sha256.test(readback.authoritySha256)) && typeof readback.candidateExists === "boolean") &&
		Array.isArray(observed.originals) && observed.originals.length === ids.length &&
		sha256.test(observed.otherAuthoritySha256) &&
		observed.references?.length === ids.length && observed.references.every(ref => readiness.test(ref.actual)));
	const codex = observed.originals[1]!;
	// The adopted transport must differ from the old five-field ref. Only the latter can match that frozen row.
	scoped(observed.references[1]?.omittedTransport === codex.validationRef &&
		observed.references[1]?.actual !== codex.validationRef &&
		["paseo-sdk", "paseo-sdk-pod"].includes(observed.references[1]?.transport ?? ""));
	for (const [index, state] of observed.originals.entries()) {
		const completed = state.publicationId === proposal.replaceCompletedAdminId;
		scoped(state.publicationId === ids[index] && provedState(state) &&
			state.status === (completed ? "completed" : "prepared") &&
			state.activations === Number(completed) && state.outbox === Number(completed) &&
			(completed ? state.catalogId === state.publicationId : state.catalogId !== state.publicationId) &&
			(index === 1 || state.validationRef === observed.references[index]?.actual));
	}
	if (frozen) {
		scoped(isDeepStrictEqual(observed.originals, frozen.originals) &&
			isDeepStrictEqual(observed.references, frozen.references) &&
			observed.otherAuthoritySha256 === frozen.otherAuthoritySha256);
	} else {
		scoped(readbacks.every(readback => !readback.candidateExists && readback.candidate === null));
	}
	for (const { candidate: state, authoritySha256, candidateExists } of readbacks) {
		if (!state) continue;
		scoped(provedState(state) && authoritySha256 && candidateExists && state.publicationId === proposal.newCodexId &&
			state.validationRef === observed.references[1]?.actual && state.catalogId === codex.catalogId &&
			state.catalogRevision === codex.catalogRevision &&
			state.status === "prepared" && !state.workerReady && state.activations === 0 && state.outbox === 0);
	}
	// The administrator can finish between reads. Freeze all original rows, then query the same new ID again.
	const candidateExists = readbacks.some(readback => readback.candidateExists);
	if (!readbacks.every(readback => readback.authoritySha256 === observed.authoritySha256))
		return { ...observed, authoritySha256: null, candidate: null, candidateExists };
	if (readbacks.every(readback => isDeepStrictEqual(readback.candidate, observed.candidate))) return observed;
	return { ...observed, candidate: null, candidateExists };
}
