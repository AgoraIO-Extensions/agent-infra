import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	browserSiteDeployerRule,
	browserSitePolicyException,
	verifyRegisteredBrowserSiteControls,
} from "./preview-browser-acceptance-control.ts";
import { parsePreviewBrowserSite, type PreviewBrowserSite } from "./preview-browser-acceptance-site.ts";
import { privateBytes } from "./private-input.ts";
import {
	admission,
	bootstrapNamespaceGet,
	candidateAdmissionNames,
	candidateAdmissionReadResources,
	control,
	deployMatch,
	deployValidations,
	installationObjects,
	inventoryNamespace,
	namespaceFor,
	parsePreviewInputDescriptor,
	previewInputRepositoryHost,
	previewResourceScope,
	publisher,
	recoveryInventoryResources,
	writer,
	type GuardProfile,
	type InputSlot,
	type KubeObject,
	previewInputPolicyContents,
} from "./preview-input-guards.ts";
import { isPreviewSlot, type PreviewSlot } from "./preview-slot.ts";
export {
	configurationVersionBytes,
	configurationArchiveBytes,
	decodePreviewConfigurationPackage,
	encodePreviewConfigurationPackage,
	packageFilesFromDirectory,
	parsePreviewConfigurationPackage,
	readConfigurationArchive,
	previewConfigurationPackageBinding,
	provisionPreviewConfigurationPackage,
} from "./preview-configuration-package.ts";

export { isPreviewInputStorageClass, previewInputRepositoryHost } from "./preview-input-guards.ts";

const codes = {
	target: "PREVIEW_INPUT_INSTALLATION_TARGET_INVALID",
	source: "PREVIEW_INPUT_INSTALLATION_SOURCE_INVALID",
	drift: "PREVIEW_INPUT_INSTALLATION_OWNERSHIP_CHANGED",
	denied: "PREVIEW_INPUT_INSTALLATION_ACCESS_DENIED",
	unknown: "PREVIEW_INPUT_INSTALLATION_READBACK_UNKNOWN",
	incomplete: "PREVIEW_INPUT_INSTALLATION_INCOMPLETE",
};
const prefix = "agent-infra.agora.io/";
const routeAnnotation = prefix + "preview-deploy-scope-slots";
const legacyName = "agent-infra-preview-p1-deploy-scope";
const publicRemote = "https://github.com/AgoraIO-Extensions/agent-infra.git";
const commit = /^[0-9a-f]{40}$/u;
const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const name = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const pathPrefix = /^[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9]+(?:[a-z0-9._/-]*[a-z0-9])?$/u;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Operation = "plan" | "apply" | "readback";
type Kube = (args: string[], input?: string) => string;
type Target = {
	profile: GuardProfile;
	publicSource: string;
	privateSource: string;
	controlUid: string;
	legacyUid: string;
	installerSha256: string;
	installerGroupsSha256: string;
	sourceData: Record<string, string>;
	sourceTrustSha256: string;
};
type ObjectReference = {
	kind: string;
	namespace?: string;
	name: string;
	uid: string | null;
	resourceVersion?: string | null;
	contentSha256?: string;
};
type LegacyPredicates = { route: string; expressions: string[] };
type LegacyBaseline = LegacyPredicates & { resourceVersion: string };
type BootstrapChanges = {
	rules: NonNullable<KubeObject["rules"]>;
	add?: ReturnType<typeof bootstrapNamespaceGet>;
	candidateReads?: { ruleIndex: number; resourceNames: string[] };
};
type BootstrapMigration = BootstrapChanges & {
	name: string;
	uid: string;
	resourceVersion: string;
};
type Receipt = {
	slot: InputSlot;
	namespace: string;
	namespaceUid: string | null;
	controlUid: string;
	clusterUid: string;
	legacyUid: string;
	legacyBindingUid: string;
	publicSource: string;
	privateSource: string;
	state: "planned" | "installed";
	objects: ObjectReference[];
};
type Plan = Receipt & {
	installerSha256: string;
	installerGroupsSha256: string;
	sourceTrustSha256: string;
	legacyBaseline: LegacyBaseline;
	proposed: LegacyPredicates;
	bootstrapMigration?: BootstrapMigration;
	samplingMigrations?: { name: string; uid: string; resourceVersion: string; baselineSha256: string }[];
};
type Adapter = {
	kube: Kube;
	legacy: [KubeObject, KubeObject];
	profile: (slot: InputSlot, source?: string) => Omit<GuardProfile, "storageClass">;
	browserSite: (slot: PreviewSlot, source: string) => PreviewBrowserSite | undefined;
};

class InstallationError extends Error {}
function requireValue(value: unknown, message: string): asserts value {
	if (!value) throw new InstallationError(message);
}
function inputSlot(value: unknown): InputSlot {
	requireValue(isPreviewSlot(value) && value !== "p1", codes.target);
	return value;
}

const inventoryObject = (object: KubeObject) => Boolean(object.metadata.annotations?.[inventoryNamespace]);

function reference(object: KubeObject, existing?: KubeObject): ObjectReference {
	const { name, namespace } = object.metadata;
	return {
		kind: object.kind,
		...(namespace ? { namespace } : {}),
		name,
		uid: existing?.metadata.uid ?? null,
		...(inventoryObject(object) ? {
			resourceVersion: existing?.metadata.resourceVersion ?? null,
			contentSha256: createHash("sha256").update(JSON.stringify(object)).digest("hex"),
		} : {}),
	};
}

function matchesReference(approved: ObjectReference | undefined, current: ObjectReference) {
	if (!approved) return false;
	return isDeepStrictEqual(
		{ ...approved, uid: null, resourceVersion: undefined },
		{ ...current, uid: null, resourceVersion: undefined },
	) && (approved.uid === null
		? approved.resourceVersion === (current.contentSha256 ? null : undefined)
		: approved.uid === current.uid && approved.resourceVersion === current.resourceVersion);
}
function apiResource(object: KubeObject) {
	const [group, version] = object.apiVersion.split("/");
	const resource = {
		Namespace: "namespaces",
		Secret: "secrets",
		Role: "roles",
		RoleBinding: "rolebindings",
		ClusterRole: "clusterroles",
		ClusterRoleBinding: "clusterrolebindings",
		ValidatingAdmissionPolicy: "validatingadmissionpolicies",
		ValidatingAdmissionPolicyBinding: "validatingadmissionpolicybindings",
	}[object.kind];
	requireValue(resource, codes.source);
	return { group: version ? group! : "", resource };
}
function locator(object: KubeObject) {
	const { group, resource } = apiResource(object);
	const { name, namespace } = object.metadata;
	return [group ? `${resource}.${group}` : resource, name, ...(namespace ? ["-n", namespace] : [])];
}
function json<T>(raw: string): T {
	try {
		return JSON.parse(raw) as T;
	} catch {
		throw new InstallationError(codes.unknown);
	}
}
function isResourceVersion(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function readObject(raw: string, expected: KubeObject): KubeObject {
	const object = json<KubeObject>(raw);
	requireValue(
		object?.apiVersion === expected.apiVersion &&
			object.kind === expected.kind &&
			object.metadata?.name === expected.metadata.name &&
			object.metadata?.namespace === expected.metadata.namespace &&
			object.metadata.uid &&
			uid.test(object.metadata.uid) &&
			isResourceVersion(object.metadata.resourceVersion) &&
			!object.metadata.deletionTimestamp &&
			!object.metadata.ownerReferences?.length,
		codes.drift,
	);
	return object;
}
function read(kube: Kube, expected: KubeObject): KubeObject | undefined {
	const raw = kube(["get", ...locator(expected), "--ignore-not-found", "-o", "json"]);
	return raw ? readObject(raw, expected) : undefined;
}
const namespaceRef = (name: string) => ({
	apiVersion: "v1",
	kind: "Namespace",
	metadata: { name },
});


type VerifyBrowserSite = (slot: PreviewSlot) => void;
type VerifiedBrowserSiteProfile = (slot: PreviewSlot) => GuardProfile | undefined;

function policyContents(object: KubeObject, verifySite: VerifyBrowserSite) {
	const actual = previewInputPolicyContents(object);
	const seen = new Set<PreviewSlot>();
	if (actual.spec?.matchConditions) {
		actual.spec.matchConditions = actual.spec.matchConditions.filter((condition) => {
			const prefix = "browser-acceptance-";
			if (!condition.name.startsWith(prefix)) return true;
			const slot = condition.name.slice(prefix.length);
			requireValue(
				isPreviewSlot(slot) && !seen.has(slot) &&
					isDeepStrictEqual(condition, browserSitePolicyException(slot, object.metadata.name)),
				codes.drift,
			);
			verifySite(slot);
			seen.add(slot);
			return false;
		});
	}
	return actual;
}

function previousSamplingScopes(object: KubeObject, profile: GuardProfile): KubeObject[] {
	return [false, true].map(sampling => ({
		...object, spec: { ...object.spec, ...previewResourceScope(profile, sampling, false) },
	}));
}

// Kubernetes checks each expression against every matched built-in kind.
// These diagnostics were observed in the writer-only policy on Kubernetes 1.36.1.
const crossKindWarnings = new Map([
	[1, {
		kinds: ["PersistentVolumeClaim", "Service", "Ingress", "NetworkPolicy"],
		fields: ["activeDeadlineSeconds", "automountServiceAccountToken", "containers", "initContainers",
			"restartPolicy", "schedulingGates", "volumes"],
	}],
	[3, {
		kinds: ["PersistentVolumeClaim", "Service", "Ingress", "NetworkPolicy"],
		fields: ["volumes"],
	}],
	[4, {
		kinds: ["PersistentVolumeClaim", "Pod", "Ingress", "NetworkPolicy"],
		fields: ["externalIPs", "type"],
	}],
	[5, {
		kinds: ["Pod", "Service", "Ingress", "NetworkPolicy"],
		fields: ["dataSource", "dataSourceRef", "selector", "storageClassName", "volumeName"],
	}],
	[6, {
		kinds: ["PersistentVolumeClaim", "Pod", "Service", "NetworkPolicy"],
		fields: ["defaultBackend", "ingressClassName", "rules", "tls"],
	}],
	[7, {
		kinds: ["PersistentVolumeClaim", "Pod", "Service", "Ingress", "NetworkPolicy"],
		fields: ["commonName", "dnsNames", "emailAddresses", "ipAddresses", "isCA", "issuerRef", "otherNames", "uris"],
	}],
]);

function knownSamplingTypeWarning(value: unknown) {
	if (typeof value !== "object" || value === null || !("fieldRef" in value) ||
		typeof value.fieldRef !== "string" || !("warning" in value) || typeof value.warning !== "string") return false;
	const field = /^spec\.validations\[(\d)\]\.expression$/u.exec(value.fieldRef);
	const legacy = field && crossKindWarnings.get(Number(field[1]));
	if (!legacy) return false;

	return value.warning.trimEnd().split("\n\n").every(block => {
		const header = /^(\/v1, Kind=(ConfigMap|Secret|PersistentVolumeClaim|Pod|Service)|networking\.k8s\.io\/v1, Kind=(Ingress|NetworkPolicy)): /u.exec(block);
		if (!header) return false;
		const kind = header[2] ?? header[3]!;
		const lacksSpec = kind === "ConfigMap" || kind === "Secret";
		if (!lacksSpec && !legacy.kinds.includes(kind)) return false;
		const lines = block.slice(header[0].length).split("\n");
		return lines.length % 3 === 0 && lines.every((line, index) => {
			if (index % 3 === 1) return line.startsWith(" | ");
			if (index % 3 === 2) return /^ \| \.*\^$/u.test(line);
			const diagnostic = /^ERROR: <input>:\d+:\d+: undefined field '([a-zA-Z]+)'$/u.exec(line);
			const missingField = diagnostic?.[1];
			if (!missingField) return false;
			if (lacksSpec) return missingField === "spec";
			// The Service schema already has spec.selector.
			return legacy.fields.includes(missingField) && !(kind === "Service" && missingField === "selector");
		});
	});
}

function verifySamplingPolicyReady(policy: KubeObject) {
	requireValue(policy.metadata.generation && policy.status?.observedGeneration === policy.metadata.generation &&
		policy.status.typeChecking, codes.incomplete);
	const warnings = policy.status.typeChecking.expressionWarnings;
	requireValue(warnings === undefined ||
		(Array.isArray(warnings) && warnings.every(knownSamplingTypeWarning)), codes.drift);
}

function verifyOwned(object: KubeObject, expected: KubeObject, slot: InputSlot, verifySite: VerifyBrowserSite) {
	for (const [key, value] of Object.entries(expected.metadata.annotations ?? {}))
		requireValue(object.metadata.annotations?.[key] === value, codes.drift);
	if (expected.kind === "Namespace") return;
	const actual = expected.kind === "ValidatingAdmissionPolicy"
		? policyContents(object, verifySite) : previewInputPolicyContents(object);
	if (expected.kind === "ClusterRole" && expected.metadata.name === namespaceFor(slot) + "-deployer" &&
		"rules" in actual && Array.isArray(actual.rules)) {
		const baseline = actual.rules.filter((rule) => !isDeepStrictEqual(rule, browserSiteDeployerRule));
		const added = actual.rules.length - baseline.length;
		requireValue(added <= 1, codes.drift);
		if (added) verifySite(slot);
		actual.rules = baseline;
	}
	// Publisher and certificate writer own the evolving payloads of their pre-created slots.
	if (expected.kind === "Secret" && !expected.data) {
		requireValue(object.immutable !== true, codes.drift);
		delete actual.data;
		delete actual.immutable;
	}
	requireValue(isDeepStrictEqual(actual, previewInputPolicyContents(expected)), codes.drift);
}

function routeLegacy(base: KubeObject, slots: InputSlot[], profile: Adapter["profile"]) {
	const object = structuredClone(base);
	const validations = object.spec?.validations;
	requireValue(
		validations?.length === 3 &&
			validations.map((v) => v.message).join(",") === "P1_NAMESPACE_SCOPE,P1_ROLE_BINDING_SCOPE,P1_IMAGE_CACHE_SCOPE",
		codes.source,
	);
	for (const slot of slots) {
		const allowed = deployValidations(profile(slot));
		for (const [index, entry] of validations.entries()) {
			entry.expression = `(${entry.expression}) || ((${deployMatch(slot)}) && (${allowed[index]!.expression}))`;
		}
	}
	return object;
}
function predicates(policy: KubeObject, route: string): LegacyPredicates {
	return { route, expressions: policy.spec!.validations!.map(({ expression }) => expression) };
}
function legacyState(target: Target, io: Adapter, verifySite: VerifiedBrowserSiteProfile) {
	const [base, binding] = io.legacy;
	const current = read(io.kube, base);
	const liveBinding = read(io.kube, binding);
	requireValue(
		current?.metadata.uid === target.legacyUid &&
			liveBinding &&
			isDeepStrictEqual(previewInputPolicyContents(liveBinding), previewInputPolicyContents(binding)),
		codes.drift,
	);
	const active = current.metadata.annotations?.[routeAnnotation];
	const slots = active === undefined ? [] : active.split(",").map(inputSlot);
	requireValue(slots.join(",") === [...new Set(slots)].sort().join(","), codes.drift);
	const registered = new Map<InputSlot, GuardProfile>();
	const actual = policyContents(current, (slot) => {
		requireValue(slot === "p1" || slots.includes(slot), codes.drift);
		const profile = verifySite(slot);
		if (slot !== "p1") {
			requireValue(profile?.slot === slot, codes.drift);
			registered.set(slot, profile);
		}
	});
	// A pending private-main change cannot alter another slot's installed predicates.
	const profile = (slot: InputSlot) =>
		slot === target.profile.slot ? target.profile : registered.get(slot) ?? io.profile(slot);
	requireValue(isDeepStrictEqual(actual, previewInputPolicyContents(routeLegacy(base, slots, profile))), codes.drift);
	const selected = [...new Set([...slots, target.profile.slot])].sort();
	return {
		current,
		bindingUid: liveBinding.metadata.uid!,
		active: slots.includes(target.profile.slot),
		baseline: { ...predicates(current, active ?? ""), resourceVersion: current.metadata.resourceVersion! },
		proposed: predicates(routeLegacy(base, selected, profile), selected.join(",")),
	};
}

function review(
	kube: Kube,
	user: string | undefined,
	attributes: {
		group: string;
		resource: string;
		verb: string;
		name?: string;
		namespace?: string;
	},
	allow: boolean,
) {
	const apiVersion = "authorization.k8s.io/v1";
	const kind = user ? "SubjectAccessReview" : "SelfSubjectAccessReview";
	const answer = json<{
		apiVersion: string;
		kind: string;
		status?: { allowed: boolean; denied?: boolean; evaluationError?: string };
	}>(
		kube(
			["create", "--raw", "/apis/" + apiVersion + "/" + kind.toLowerCase() + "s", "-f", "-"],
			JSON.stringify({
				apiVersion,
				kind,
				spec: {
					resourceAttributes: attributes,
					...(user ? { user, groups: ["system:authenticated"] } : {}),
				},
			}),
		),
	);
	requireValue(
		answer.apiVersion === apiVersion &&
			answer.kind === kind &&
			answer.status &&
			typeof answer.status.allowed === "boolean" &&
			!answer.status.evaluationError &&
			!(answer.status.allowed && answer.status.denied),
		codes.unknown,
	);
	requireValue(answer.status.allowed === allow, codes.denied);
}

function verifyGrant(kube: Kube, slot: InputSlot, namespaceUid: string | null) {
	const checkSecret = (user: string, verb: string, namespace: string, allow: boolean, name?: string) =>
		review(
			kube,
			user,
			{
				group: "",
				resource: "secrets",
				verb,
				namespace,
				...(name ? { name } : {}),
			},
			allow,
		);
	checkSecret(publisher, "get", control, true, slot + "-input-source");
	checkSecret(publisher, "get", control, true, slot + "-deploy-input");
	checkSecret(publisher, "patch", control, true, slot + "-deploy-input");
	checkSecret(publisher, "patch", control, false, slot + "-input-source");
	checkSecret(publisher, "get", control, false, slot + "-deploy-material-source");
	checkSecret(writer, "get", control, true, slot + "-deploy-input");
	checkSecret(writer, "patch", control, false, slot + "-deploy-input");
	checkSecret(writer, "get", control, false, slot + "-input-source");
	checkSecret(writer, "get", control, true, slot + "-certificate-backup");
	checkSecret(writer, "update", control, true, slot + "-certificate-backup");
	checkSecret(writer, "create", namespaceFor(slot) + "-logs", true);
	checkSecret(publisher, "create", namespaceFor(slot) + "-logs", false);
	for (const principal of [publisher, writer]) {
		for (const verb of ["list", "watch"]) checkSecret(principal, verb, control, false);
		checkSecret(principal, "get", "agent-infra-deployer", false, "production-deployer");
		checkSecret(principal, "create", "agent-infra", false);
	}
	const checkNamespace = (verb: string, allow: boolean, name?: string) =>
		review(kube, writer, { group: "", resource: "namespaces", verb, ...(name ? { name } : {}) }, allow);
	checkNamespace("create", true);
	checkNamespace("get", true, namespaceFor(slot));
	checkNamespace("patch", true, namespaceFor(slot));
	checkNamespace("patch", false, "agent-infra");
	checkNamespace("list", false);
	checkNamespace("watch", false);
	for (const resource of candidateAdmissionReadResources) {
		for (const name of candidateAdmissionNames(slot))
			review(kube, writer, { group: admission, resource, verb: "get", name }, true);
	}
	if (namespaceUid) {
		for (const [group, resource] of recoveryInventoryResources)
			review(kube, writer, { group, resource, verb: "list", namespace: namespaceFor(slot) }, true);
	}
}
function resourceAccess(kube: Kube, object: KubeObject, verb: "create" | "patch") {
	const { group, resource } = apiResource(object);
	const { namespace, name } = object.metadata;
	review(
		kube,
		undefined,
		{
			group,
			resource,
			verb,
			...(namespace ? { namespace } : {}),
			...(verb === "patch" ? { name } : {}),
		},
		true,
	);
}

function patchLegacy(kube: Kube, shared: KubeObject, baseline: LegacyBaseline, desired: LegacyPredicates) {
	const operations = [
		{ op: "test", path: "/metadata/uid", value: shared.metadata.uid },
		{ op: "test", path: "/metadata/resourceVersion", value: baseline.resourceVersion },
		...baseline.expressions.map((value, index) => ({
			op: "test",
			path: `/spec/validations/${index}/expression`,
			value,
		})),
		...desired.expressions.map((value, index) => ({
			op: "replace",
			path: `/spec/validations/${index}/expression`,
			value,
		})),
		shared.metadata.annotations
			? { op: "add", path: `/metadata/annotations/${routeAnnotation.replace("/", "~1")}`, value: desired.route }
			: { op: "add", path: "/metadata/annotations", value: { [routeAnnotation]: desired.route } },
	];
	kube(
		["patch", ...locator(shared), "--type=json", "--patch-file=/dev/stdin", "-o", "name"],
		JSON.stringify(operations),
	);
}

function patchBootstrap(kube: Kube, role: KubeObject, migration: BootstrapMigration) {
	kube(
		["patch", ...locator(role), "--type=json", "--patch-file=/dev/stdin", "-o", "name"],
		JSON.stringify([
			{ op: "test", path: "/metadata/uid", value: migration.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: migration.resourceVersion },
			{ op: "test", path: "/rules", value: migration.rules },
			...(migration.candidateReads ? [{
				op: "replace",
				path: `/rules/${migration.candidateReads.ruleIndex}/resourceNames`,
				value: migration.candidateReads.resourceNames,
			}] : []),
			...(migration.add ? [{ op: "add", path: "/rules/-", value: migration.add }] : []),
		]),
	);
}

function toReceipt(plan: Plan): Receipt {
	const {
		legacyBaseline, proposed, sourceTrustSha256, bootstrapMigration, samplingMigrations,
		installerSha256, installerGroupsSha256,
		...receipt
	} = plan;
	return receipt;
}

function verifyInstallerIdentity(kube: Kube, installerSha256: string, installerGroupsSha256: string) {
	const identity = json<{
		kind?: string;
		status?: { userInfo?: { username?: string; groups?: string[] } };
	}>(kube(["auth", "whoami", "-o", "json"]));
	const { username, groups } = identity.status?.userInfo ?? {};
	requireValue(
		identity.kind === "SelfSubjectReview" &&
			typeof username === "string" &&
			username &&
			!username.startsWith("github:") &&
			!username.startsWith("system:serviceaccount:") &&
			digest(username) === installerSha256 &&
			Array.isArray(groups) &&
			groups.every((group) => typeof group === "string") &&
			digest(JSON.stringify([...groups].sort())) === installerGroupsSha256,
		codes.denied,
	);
}

export function installPreviewInputs(operation: Operation, target: Target, io: Adapter, approved?: Plan): Plan {
	const { profile, controlUid, legacyUid, installerSha256, installerGroupsSha256, publicSource, privateSource } =
		target;
	const slot = inputSlot(profile.slot);
	const { sourceTrustSha256 } = target;
	requireValue(
		/^[a-f0-9]{64}$/u.test(sourceTrustSha256) &&
			(operation === "plan" || approved?.sourceTrustSha256 === sourceTrustSha256),
		codes.source,
	);
	const namespace = namespaceFor(slot);
	const kube = io.kube;
	verifyInstallerIdentity(kube, installerSha256, installerGroupsSha256);

	requireValue(
		operation === "plan" ||
			(approved?.installerSha256 === installerSha256 && approved.installerGroupsSha256 === installerGroupsSha256),
		codes.denied,
	);

	function fence() {
		const cluster = read(kube, namespaceRef("kube-system"));
		const controls = read(kube, namespaceRef(control));
		const live = read(kube, namespaceRef(namespace));
		requireValue(
			cluster?.metadata.uid === profile.clusterUid &&
				controls?.metadata.uid === controlUid &&
				(!profile.namespaceUid || profile.namespaceUid === live?.metadata.uid) &&
				(!live ||
					(live.metadata.labels?.[prefix + "environment"] === slot &&
						live.metadata.labels?.[prefix + "bootstrap-id"] === profile.installationId)),
			codes.drift,
		);
		return live?.metadata.uid ?? null;
	}
	const namespaceUid = fence();
	const desired = installationObjects(profile, target.sourceData, namespaceUid);
	const browserSites = new Map<PreviewSlot, GuardProfile | undefined>();
	const verifySite: VerifiedBrowserSiteProfile = (siteSlot) => {
		if (browserSites.has(siteSlot)) return browserSites.get(siteSlot);
		let verified: GuardProfile | undefined;
		try {
			const { site, source, storageClass } = verifyRegisteredBrowserSiteControls(siteSlot, io.browserSite, kube);
			requireValue(site.clusterUid === profile.clusterUid, codes.drift);
			if (siteSlot !== "p1") {
				requireValue(storageClass && (siteSlot !== slot || profile.storageClass === storageClass), codes.drift);
				const siteProfile = { ...io.profile(siteSlot, source), storageClass };
				const siteNamespace = namespaceFor(siteSlot);
				const live = read(kube, namespaceRef(siteNamespace));
				requireValue(
					siteProfile.slot === siteSlot &&
						siteProfile.clusterUid === site.clusterUid &&
						(!siteProfile.namespaceUid || siteProfile.namespaceUid === live?.metadata.uid) &&
						(!live || live.metadata.labels?.[prefix + "bootstrap-id"] === siteProfile.installationId),
					codes.drift,
				);
				for (const expected of installationObjects(siteProfile, {}).filter((object) =>
					["-deployer", "-deploy-scope", "-resource-scope"].some((suffix) =>
						object.metadata.name === siteNamespace + suffix))) {
					const live = read(kube, expected);
					requireValue(live, codes.drift);
					const verifyBoundSite = (boundSlot: PreviewSlot) => requireValue(boundSlot === siteSlot, codes.drift);
					const previous = expected.metadata.name === siteNamespace + "-resource-scope"
						? previousSamplingScopes(expected, siteProfile).find(candidate =>
							isDeepStrictEqual(policyContents(live, verifyBoundSite), previewInputPolicyContents(candidate))) : undefined;
					verifyOwned(live, previous ?? expected,
						siteSlot, verifyBoundSite);
				}
				verified = siteProfile;
			}
		} catch (error) {
			if (error instanceof InstallationError && error.message !== codes.source) throw error;
			throw new InstallationError(codes.drift);
		}
		browserSites.set(siteSlot, verified);
		return verified;
	};
	const bootstrap = desired.find((object) =>
		object.kind === "ClusterRole" && object.metadata.name === namespace + "-bootstrap");
	requireValue(bootstrap?.rules, codes.drift);
	const verifyBootstrap = (actual: KubeObject, expected: KubeObject) => {
		// Extra labels can select this ClusterRole for aggregation into other roles.
		requireValue(isDeepStrictEqual(actual.metadata.labels ?? {}, expected.metadata.labels ?? {}), codes.drift);
		verifyOwned(actual, expected, slot, verifySite);
	};
	const resourceScope = desired.find(object => object.kind === "ValidatingAdmissionPolicy" && object.metadata.name === namespace + "-resource-scope");
	requireValue(resourceScope?.spec, codes.drift);
	const [beforeSampling, beforeScheduler] = previousSamplingScopes(resourceScope, profile);
	requireValue(beforeSampling && beforeScheduler, codes.drift);
	const logRole = desired.find(object => object.kind === "Role" && object.metadata.name === slot + "-log-writer");
	requireValue(logRole?.rules?.length === 1, codes.drift);
	const previousLogRole = { ...logRole, rules: [{ ...logRole.rules[0]!, verbs: ["create"] }] };
	const sampling = [
		{ desired: resourceScope, previousShapes: [beforeSampling, beforeScheduler], field: "spec" as const },
		{ desired: logRole, previousShapes: [previousLogRole], field: "rules" as const },
	].map(entry => {
		const found = read(kube, entry.desired);
		const observed = found && (entry.field === "spec" ? policyContents(found, verifySite) : previewInputPolicyContents(found));
		const previous = entry.previousShapes.find(candidate => isDeepStrictEqual(observed, previewInputPolicyContents(candidate)));
		const migration = found && previous
			? { name: found.metadata.name, uid: found.metadata.uid!, resourceVersion: found.metadata.resourceVersion!,
				baselineSha256: createHash("sha256").update(JSON.stringify(found[entry.field])).digest("hex") }
			: undefined;
		return { ...entry, found, previous, migration };
	});
	const readOwned = (object: KubeObject) => {
		const found = read(kube, object);
		if (found && object === bootstrap) verifyBootstrap(found, object);
		else if (found) {
			const entry = sampling.find(candidate => candidate.desired === object && candidate.migration?.resourceVersion === found.metadata.resourceVersion);
			verifyOwned(found, entry?.previous ?? object, slot, verifySite);
		}
		return found;
	};
	const add = bootstrapNamespaceGet(slot);
	const withoutNamespaceGet = (rules: BootstrapChanges["rules"]) =>
		rules.filter(rule => !isDeepStrictEqual(rule, add));
	const candidateNames = candidateAdmissionNames(slot);
	const ruleIndex = bootstrap.rules.findIndex(rule =>
		isDeepStrictEqual(rule.apiGroups, [admission]) &&
		isDeepStrictEqual(rule.resources, candidateAdmissionReadResources) &&
		isDeepStrictEqual(rule.verbs, ["get"]));
	const resourceNames = bootstrap.rules[ruleIndex]?.resourceNames;
	requireValue(resourceNames && candidateNames.every(name => resourceNames.includes(name)), codes.drift);
	const candidateReads = { ruleIndex, resourceNames };
	const withoutCandidateReads = bootstrap.rules.map((rule, index) => index === ruleIndex ? {
		...rule, resourceNames: resourceNames.filter(name => !candidateNames.includes(name)),
	} : rule);
	// Exact projections before #5262, before #5562, and for the namespace-only migration.
	const knownChanges: BootstrapChanges[] = [
		{ rules: withoutNamespaceGet(withoutCandidateReads), add, candidateReads },
		{ rules: withoutCandidateReads, candidateReads },
		{ rules: withoutNamespaceGet(bootstrap.rules), add },
	];
	const foundBootstrap = read(kube, bootstrap);
	const changes = foundBootstrap && knownChanges.find(({ rules }) => isDeepStrictEqual(foundBootstrap.rules, rules));
	if (foundBootstrap)
		verifyBootstrap(foundBootstrap, changes ? { ...bootstrap, rules: changes.rules } : bootstrap);
	const bootstrapSnapshot = (current: KubeObject, changes: BootstrapChanges, resourceVersion = current.metadata.resourceVersion!): BootstrapMigration => ({
		name: bootstrap.metadata.name,
		uid: current.metadata.uid!,
		resourceVersion,
		...changes,
	});
	const bootstrapMigration = changes && foundBootstrap ? bootstrapSnapshot(foundBootstrap, changes) : undefined;
	const receipts = desired.map((object) =>
		reference(object, object === bootstrap ? foundBootstrap : readOwned(object)));
	const share = legacyState(target, io, verifySite);
	const schedulerUpgrade = sampling[0]?.previous === beforeScheduler;
	if (schedulerUpgrade)
		requireValue(share.active && receipts.every(entry => entry.uid) &&
			!bootstrapMigration && !sampling[1]?.migration, codes.drift);
	const header = {
		slot,
		namespace,
		namespaceUid,
		controlUid,
		clusterUid: profile.clusterUid,
		legacyUid,
		legacyBindingUid: share.bindingUid,
		publicSource,
		privateSource,
	};
	const plan: Plan = {
		...header,
		state: "planned",
		objects: receipts,
		installerSha256,
		installerGroupsSha256,
		sourceTrustSha256,
		legacyBaseline: share.baseline,
		proposed: share.proposed,
		...(bootstrapMigration ? { bootstrapMigration } : {}),
		...(sampling.some(entry => entry.migration) ? { samplingMigrations: sampling.flatMap(entry => entry.migration ? [entry.migration] : []) } : {}),
	};
	if (operation === "plan") return plan;
	requireValue(
		approved &&
			(approved.state === "planned" || approved.state === "installed") &&
			isDeepStrictEqual(
				{ ...toReceipt(approved), objects: undefined, state: undefined },
				{ ...header, objects: undefined, state: undefined },
			) &&
			Array.isArray(approved.objects) &&
			approved.objects.length === receipts.length &&
			receipts.every((entry, index) => matchesReference(approved.objects[index], entry)),
		codes.drift,
	);

	const approvedMigration = approved.bootstrapMigration;
	requireValue(
		approvedMigration
			? foundBootstrap &&
				typeof approvedMigration.resourceVersion === "string" &&
				approvedMigration.resourceVersion.length > 0 &&
				(bootstrapMigration
					? isDeepStrictEqual(approvedMigration, bootstrapMigration)
					: foundBootstrap.metadata.resourceVersion !== approvedMigration.resourceVersion &&
						knownChanges.some(change => isDeepStrictEqual(approvedMigration,
							bootstrapSnapshot(foundBootstrap, change, approvedMigration.resourceVersion))))
			: !bootstrapMigration,
		codes.drift,
	);
	if (operation === "readback") requireValue(!bootstrapMigration, codes.incomplete);
	const approvedSampling = approved.samplingMigrations ?? [];
	requireValue(Array.isArray(approvedSampling) && new Set(approvedSampling.map(entry => entry.name)).size === approvedSampling.length &&
		approvedSampling.every(entry => sampling.some(candidate => candidate.desired.metadata.name === entry.name)), codes.drift);
	for (const entry of sampling) {
		const authorization = approvedSampling.find(candidate => candidate.name === entry.desired.metadata.name);
		requireValue(authorization
			? entry.found?.metadata.uid === authorization.uid &&
				(entry.migration ? isDeepStrictEqual(authorization, entry.migration) : entry.found.metadata.resourceVersion !== authorization.resourceVersion)
			: !entry.migration, codes.drift);
		if (operation === "readback") requireValue(!entry.migration, codes.incomplete);
	}

	const alreadyInstalled =
		share.active &&
		receipts.every((entry) => entry.uid) &&
		isDeepStrictEqual(approved.proposed, predicates(share.current, share.baseline.route));
	requireValue(
		alreadyInstalled ||
			(isDeepStrictEqual(approved.legacyBaseline, share.baseline) &&
				isDeepStrictEqual(approved.proposed, share.proposed)),
		codes.drift,
	);
	const verifyOwnedReferences = (include = (_object: KubeObject) => true) => {
		for (const [index, object] of desired.entries()) {
			if (include(object)) requireValue(isDeepStrictEqual(reference(object, readOwned(object)), receipts[index]), codes.drift);
		}
	};

	if (operation === "apply" && !alreadyInstalled) {
		for (const [index, object] of desired.entries()) if (!receipts[index]!.uid) resourceAccess(kube, object, "create");
		if (!share.active) resourceAccess(kube, share.current, "patch");
	}
	if (operation === "apply") {
		for (const { desired: object, migration } of sampling) if (migration) resourceAccess(kube, object, "patch");
	}
	if (operation === "apply" && (!alreadyInstalled || bootstrapMigration) && namespaceUid) {
		requireValue(fence() === namespaceUid, codes.drift);
		verifyOwnedReferences(inventoryObject);
	}
	if (operation === "apply" && bootstrapMigration) {
		resourceAccess(kube, bootstrap, "patch");
		requireValue(fence() === namespaceUid, codes.drift);
		const before = read(kube, bootstrap);
		requireValue(
			before?.metadata.uid === bootstrapMigration.uid &&
				before.metadata.resourceVersion === bootstrapMigration.resourceVersion,
			codes.drift,
		);
		verifyBootstrap(before, { ...bootstrap, rules: bootstrapMigration.rules });
		verifyOwnedReferences(inventoryObject);
		let failure: unknown;
		try {
			patchBootstrap(kube, before, bootstrapMigration);
		} catch (error) {
			failure = error;
		}
		const after = read(kube, bootstrap);
		if (failure instanceof InstallationError && failure.message === codes.denied) throw failure;
		requireValue(after?.metadata.uid === bootstrapMigration.uid, codes.drift);
		if (failure && after.metadata.resourceVersion === bootstrapMigration.resourceVersion) throw failure;
		requireValue(after.metadata.resourceVersion !== bootstrapMigration.resourceVersion, codes.drift);
		verifyBootstrap(after, bootstrap);
	}
	for (const { desired: object, previous, field, migration } of sampling) {
		if (operation !== "apply" || !migration || !previous) continue;
		requireValue(fence() === namespaceUid, codes.drift);
		const before = read(kube, object);
		requireValue(before?.metadata.uid === migration.uid && before.metadata.resourceVersion === migration.resourceVersion &&
			createHash("sha256").update(JSON.stringify(before[field])).digest("hex") === migration.baselineSha256, codes.drift);
		verifyOwned(before, previous, slot, verifySite);
		if (schedulerUpgrade) {
			browserSites.clear();
			const route = legacyState(target, io, verifySite);
			requireValue(route.bindingUid === share.bindingUid && route.active &&
				isDeepStrictEqual(route.baseline, share.baseline), codes.drift);
			verifyOwnedReferences();
		} else {
			verifyOwnedReferences(inventoryObject);
		}
		const exceptions = before.spec?.matchConditions?.filter(condition => condition.name.startsWith("browser-acceptance-")) ?? [];
		const value = field === "spec" ? { ...object.spec, matchConditions: [...(object.spec?.matchConditions ?? []), ...exceptions] } : object.rules;
		let failure: unknown;
		try {
			kube(["patch", ...locator(object), "--type=json", "--patch-file=/dev/stdin", "-o", "name"], JSON.stringify([
				{ op: "test", path: "/metadata/uid", value: migration.uid },
				{ op: "test", path: "/metadata/resourceVersion", value: migration.resourceVersion },
				{ op: "replace", path: "/" + field, value },
			]));
		} catch (error) {
			failure = error;
		}
		const after = read(kube, object);
		if (failure instanceof InstallationError && failure.message === codes.denied) throw failure;
		requireValue(after?.metadata.uid === migration.uid, codes.drift);
		if (failure && after.metadata.resourceVersion === migration.resourceVersion) throw failure;
		requireValue(after.metadata.resourceVersion !== migration.resourceVersion, codes.drift);
		verifyOwned(after, object, slot, verifySite);
		requireValue(isDeepStrictEqual(after.spec?.matchConditions?.filter(condition => condition.name.startsWith("browser-acceptance-")) ?? [], exceptions), codes.drift);
	}
	if (operation === "apply" && !alreadyInstalled) {
		for (const [index, object] of desired.entries()) {
			requireValue(fence() === namespaceUid, codes.drift);
			const before = readOwned(object);
			const entry = receipts[index]!;
			const observed = reference(object, before);
			const inventory = inventoryObject(object);
			requireValue(inventory ? isDeepStrictEqual(entry, observed) : matchesReference(entry, observed), codes.drift);
			if (before) {
				receipts[index] = observed;
				continue;
			}
			verifyOwnedReferences(inventoryObject);
			let failure: unknown;
			let written: KubeObject | undefined;
			try {
				written = readObject(kube(["create", "-f", "-", "-o", "json"], JSON.stringify(object)), object);
			} catch (error) {
				failure = error;
			}
			// A rejected or uncertain POST is resolved against the same object, never retried here.
			const saved = readOwned(object);
			if (failure instanceof InstallationError && failure.message === codes.denied) throw failure;
			if (!saved && failure) throw failure;
			requireValue(saved, codes.unknown);
			const savedReference = reference(object, saved);
			requireValue(!written || isDeepStrictEqual(savedReference, reference(object, written)), codes.drift);
			receipts[index] = savedReference;
		}
		requireValue(fence() === namespaceUid, codes.drift);
		browserSites.clear();
		const current = legacyState(target, io, verifySite);
		requireValue(
			current.bindingUid === share.bindingUid &&
				isDeepStrictEqual(current.baseline, approved.legacyBaseline) &&
				isDeepStrictEqual(current.proposed, approved.proposed),
			codes.drift,
		);
		if (!current.active) {
			verifyOwnedReferences(object => object.apiVersion === `${admission}/v1`);
			verifyOwnedReferences(inventoryObject);
			let failure: unknown;
			try {
				patchLegacy(kube, current.current, approved.legacyBaseline, approved.proposed);
			} catch (error) {
				failure = error;
			}
			browserSites.clear();
			const after = legacyState(target, io, verifySite);
			const saved = isDeepStrictEqual(approved.proposed, predicates(after.current, after.baseline.route));
			if ((failure instanceof InstallationError && failure.message === codes.denied) || (!saved && failure))
				throw failure;
			requireValue(saved, codes.unknown);
		}
	}

	browserSites.clear();
	const applied = legacyState(target, io, verifySite);
	requireValue(applied.bindingUid === share.bindingUid, codes.drift);
	requireValue(applied.active && receipts.every((entry) => entry.uid), codes.incomplete);
	requireValue(isDeepStrictEqual(approved.proposed, predicates(applied.current, applied.baseline.route)), codes.drift);
	verifyGrant(kube, slot, namespaceUid);
	requireValue(fence() === namespaceUid, codes.drift);
	verifyOwnedReferences();
	if (approvedSampling.some(entry => entry.name === resourceScope.metadata.name)) {
		const current = readOwned(resourceScope);
		requireValue(current?.metadata.generation && current.metadata.uid === sampling[0]!.found?.metadata.uid, codes.drift);
		verifySamplingPolicyReady(current);
	}
	return {
		...header,
		state: "installed",
		objects: receipts,
		installerSha256,
		installerGroupsSha256,
		sourceTrustSha256,
		legacyBaseline: applied.baseline,
		proposed: applied.proposed,
		...(approvedMigration ? { bootstrapMigration: approvedMigration } : {}),
		...(approvedSampling.length ? { samplingMigrations: approvedSampling } : {}),
	};
}

type RotationTarget = Target & { keyFingerprint: string };
type OriginalInstallation = { target: RotationTarget; plan: Plan; receipt: Receipt };
type SourceRotationPlan = {
	kind: "p3-source-rotation";
	state: "planned" | "installed";
	target: Omit<Receipt, "state"> & { installationId: string };
	installerSha256: string;
	installerGroupsSha256: string;
	originalEvidenceSha256: string;
	legacyResourceVersion: string;
	previous: ReturnType<typeof rotationBinding>;
	replacement: ReturnType<typeof rotationBinding>;
	secret: { name: string; namespace: string; uid: string; resourceVersion: string; retainedSha256: string };
	installedResourceVersion?: string;
};

const repositoryKey = "helm-deploy-key";

function rotationBinding(target: RotationTarget) {
	const data = target.sourceData;
	const repository = Buffer.from(data?.["helm-repository"] ?? "", "base64").toString("utf8");
	const knownHosts = data?.["known-hosts"];
	const encodedKey = data?.[repositoryKey];
	requireValue(previewInputRepositoryHost(repository) &&
		Buffer.from(repository).toString("base64") === data?.["helm-repository"] &&
		typeof knownHosts === "string" && knownHosts.length > 0 &&
		typeof encodedKey === "string" && encodedKey.length > 0 &&
		Object.keys(data).length === 3 &&
		/^SHA256:[A-Za-z0-9+/]{43}$/u.test(target.keyFingerprint) &&
		digest(JSON.stringify([repository, target.keyFingerprint, knownHosts])) === target.sourceTrustSha256, codes.source);
	return {
		repository,
		keyFingerprint: target.keyFingerprint,
		sourceTrustSha256: target.sourceTrustSha256,
		keySha256: digest(encodedKey),
	};
}

function installedApproval(plan: Plan, receipt: Receipt): Plan {
	const { objects, state, ...scope } = receipt;
	const { objects: plannedObjects, state: _plannedState, ...plannedScope } = toReceipt(plan);
	requireValue(
		state === "installed" &&
		isDeepStrictEqual(scope, plannedScope) &&
		Array.isArray(objects) && Array.isArray(plannedObjects) &&
		objects.length === plannedObjects.length &&
		objects.every((entry, index) => entry?.uid && uid.test(entry.uid) && matchesReference(plannedObjects[index], entry)),
		codes.drift,
	);
	return { ...plan, objects, state };
}

// JSONObject key order can differ between Kubernetes reads. The API manages these two metadata fields.
function retainedSourceDigest(source: KubeObject) {
	const { resourceVersion, managedFields, ...metadata } = source.metadata as KubeObject["metadata"] & { managedFields?: unknown };
	const { [repositoryKey]: key, ...data } = source.data!;
	const canonical = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(Object.keys(value).sort().map(key => [key, (value as Record<string, unknown>)[key]]))
		: value;
	return digest(JSON.stringify({ ...source, metadata, data }, canonical));
}

export function rotatePreviewInputSource(
	operation: Operation, target: RotationTarget, io: Adapter, original: OriginalInstallation, approved?: SourceRotationPlan,
): SourceRotationPlan {
	try {
		return rotateSource(operation, target, io, original, approved);
	} catch (error) {
		if (error instanceof InstallationError) throw error;
		throw new InstallationError(codes.unknown);
	}
}

function rotateSource(
	operation: Operation, target: RotationTarget, io: Adapter, original: OriginalInstallation, approved?: SourceRotationPlan,
): SourceRotationPlan {
	const old = original.target;
	requireValue(target.profile.slot === "p3" && old.profile.slot === "p3" &&
		(operation === "plan" || operation === "apply" || operation === "readback"), codes.target);
	requireValue(isDeepStrictEqual(target.profile, old.profile) &&
		target.controlUid === old.controlUid && target.legacyUid === old.legacyUid &&
		target.installerSha256 === old.installerSha256 && target.installerGroupsSha256 === old.installerGroupsSha256 &&
		commit.test(old.publicSource) && commit.test(old.privateSource) &&
		commit.test(target.publicSource) && commit.test(target.privateSource), codes.drift);
	const previous = rotationBinding(old);
	const replacement = rotationBinding(target);
	requireValue(previous.repository === replacement.repository &&
		previous.keyFingerprint !== replacement.keyFingerprint &&
		previous.keySha256 !== replacement.keySha256 &&
		old.sourceData["known-hosts"] === target.sourceData["known-hosts"], codes.source);
	requireValue(operation === "plan" || approved?.kind === "p3-source-rotation" && approved.state === "planned", codes.drift);
	const baseline = original.plan?.legacyBaseline;
	requireValue(
		original.plan?.state === "planned" &&
			typeof baseline?.route === "string" &&
			isResourceVersion(baseline.resourceVersion) &&
			Array.isArray(baseline.expressions) &&
			baseline.expressions.length === io.legacy[0].spec?.validations?.length &&
			baseline.expressions.every(expression => typeof expression === "string" && expression.length > 0),
		codes.drift,
	);
	const historical = installedApproval(original.plan, original.receipt);
	verifyInstallerIdentity(io.kube, target.installerSha256, target.installerGroupsSha256);
	const expected = installationObjects(target.profile, target.sourceData).find(object => object.metadata.name === "p3-input-source")!;
	const sourceRef = historical.objects.find(object => object.kind === expected.kind &&
		object.namespace === control && object.name === expected.metadata.name);
	requireValue(sourceRef?.uid, codes.drift);
	const readSource = () => {
		const source = read(io.kube, expected);
		requireValue(source?.metadata.uid === sourceRef.uid && source.type === "Opaque" && !source.immutable &&
			source.data, codes.drift);
		return source;
	};
	const source = readSource();
	const changed = isDeepStrictEqual(source.data, target.sourceData);
	requireValue(changed ? operation !== "plan" : isDeepStrictEqual(source.data, old.sourceData), codes.drift);
	const originalVersion = changed ? approved?.secret?.resourceVersion : source.metadata.resourceVersion;
	requireValue(isResourceVersion(originalVersion), codes.drift);
	// Existing readback verifies the historical objects, installer identity/target, complete routing and effective grants.
	const verified = installPreviewInputs("readback", { ...old, sourceData: changed ? target.sourceData : old.sourceData }, io, historical);
	const { state, ...scope } = toReceipt(verified);
	const plan: SourceRotationPlan = {
		kind: "p3-source-rotation",
		state: "planned",
		target: { ...scope, publicSource: target.publicSource, privateSource: target.privateSource, installationId: target.profile.installationId },
		installerSha256: target.installerSha256,
		installerGroupsSha256: target.installerGroupsSha256,
		originalEvidenceSha256: digest(JSON.stringify([original.plan, original.receipt])),
		legacyResourceVersion: verified.legacyBaseline.resourceVersion,
		previous,
		replacement,
		secret: { name: expected.metadata.name, namespace: control, uid: source.metadata.uid!,
			resourceVersion: originalVersion,
			retainedSha256: retainedSourceDigest(source) },
	};
	if (operation === "plan") {
		resourceAccess(io.kube, expected, "patch");
		return plan;
	}
	requireValue(isDeepStrictEqual(approved, plan), codes.drift);
	const installed = (current: KubeObject): SourceRotationPlan => {
		requireValue(current.metadata.resourceVersion !== plan.secret.resourceVersion &&
			isDeepStrictEqual(current.data, target.sourceData) &&
			retainedSourceDigest(current) === plan.secret.retainedSha256, codes.drift);
		return { ...plan, state: "installed", installedResourceVersion: current.metadata.resourceVersion! };
	};
	if (changed) return installed(readSource());
	requireValue(operation === "apply", codes.incomplete);
	resourceAccess(io.kube, expected, "patch");
	const before = readSource();
	requireValue(before.metadata.resourceVersion === plan.secret.resourceVersion &&
		isDeepStrictEqual(before.data, old.sourceData) && retainedSourceDigest(before) === plan.secret.retainedSha256, codes.drift);
	let failure: unknown;
	try {
		io.kube(["patch", ...locator(expected), "--type=json", "--patch-file=/dev/stdin", "-o", "name"], JSON.stringify([
			{ op: "test", path: "/metadata/uid", value: plan.secret.uid },
			{ op: "test", path: "/metadata/resourceVersion", value: plan.secret.resourceVersion },
			{ op: "replace", path: "/data/" + repositoryKey, value: target.sourceData[repositoryKey] },
		]));
	} catch (error) {
		failure = error;
	}
	// Resolve any unsuccessful or uncertain reply by reading this one Secret. There is no write retry.
	const after = readSource();
	if (failure instanceof InstallationError && failure.message === codes.denied) throw failure;
	if (failure && after.metadata.resourceVersion === plan.secret.resourceVersion) throw failure;
	return installed(after);
}

function run(tool: string, args: string[], input?: string, options?: { cwd?: string; env?: NodeJS.ProcessEnv }, stdinFile = false) {
	// kubectl reopens --patch-file by path. Give it a pipe instead of Node's Linux stdin socket.
	const result = spawnSync(stdinFile ? "/bin/sh" : tool,
		stdinFile ? ["-c", '/bin/cat | "$@"', "preview-input-patch", tool, ...args] : args, {
		...options,
		input,
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 4 * 1024 * 1024,
		stdio: ["pipe", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		const denied = /^Error from server \(Forbidden\):|^error: You must be logged in/mu.test(result.stderr ?? "");
		throw new InstallationError(
			denied && tool === "kubectl" ? codes.denied : tool === "kubectl" ? codes.unknown : codes.source,
		);
	}
	return result.stdout.trim();
}
function git(args: string[]) {
	return run("git", ["--no-replace-objects", ...args]);
}
function upstream(remote: string, sha: string, ssh?: string) {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		// ls-remote needs no local repository. Disable Git's repository discovery.
		GIT_DIR: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "remote.reviewed-source.url",
		GIT_CONFIG_VALUE_0: remote,
		...(ssh ? { GIT_SSH_COMMAND: ssh } : {}),
	};
	if (remote === publicRemote) {
		for (const name of ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"]) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
	}
	requireValue(
		run("git", ["ls-remote", "--exit-code", "reviewed-source", "refs/heads/main"], undefined, {
			cwd: "/",
			env,
		}) ===
			sha + "\trefs/heads/main",
		codes.source,
	);
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
function publicCheckout(sha: string) {
	const root = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "");
	requireValue(
		commit.test(sha) &&
			git(["-C", root, "rev-parse", "HEAD"]) === sha &&
			!git(["-C", root, "status", "--porcelain", "--untracked-files=all"]),
		codes.source,
	);
	upstream(publicRemote, sha);
}
function privateCheckout(laneRoot: string, sha: string, repository: string, host: string) {
	requireValue(commit.test(sha) && isAbsolute(laneRoot), codes.source);
	const root = git(["-C", laneRoot, "rev-parse", "--show-toplevel"]);
	requireValue(
		realpathSync(laneRoot) === join(root, "agent-infra") &&
			[repository, `git@${host}:ai/helm.git`].includes(git(["-C", root, "remote", "get-url", "origin"])) &&
			git(["-C", root, "rev-parse", "HEAD"]) === sha,
		codes.source,
	);
	let firstParent: Set<string> | undefined;
	return (path: string, source = sha) => {
		if (source !== sha) {
			requireValue(commit.test(source), codes.source);
			firstParent ??= new Set(git(["-C", root, "rev-list", "--first-parent", sha]).split("\n"));
			requireValue(firstParent.has(source), codes.source);
		}
		const object = source + ":agent-infra/" + path;
		requireValue(git(["-C", root, "cat-file", "-t", object]) === "blob", codes.source);
		return git(["-C", root, "cat-file", "blob", object]);
	};
}
function selectedProfile(slot: InputSlot, read: (path: string) => string): Omit<GuardProfile, "storageClass"> {
	const namespace = namespaceFor(slot);
	const lane = JSON.parse(read("environments/" + slot + "/lane.json"));
	const certificate = JSON.parse(read("environments/" + slot + "/certificate.json"));
	const installation = JSON.parse(read(".secrets/" + slot + "/material/installation.json"));
	const ingress = certificate.ingress;
	const cert = certificate.certificates?.find(
		(entry: { secretName?: string }) => entry.secretName === ingress?.tlsSecret,
	);
	const image = lane.images;
	requireValue(
		lane.environment === slot &&
			lane.namespace === namespace &&
			lane.release === "agent-infra" &&
			uid.test(lane.cluster?.kubeSystemUid) &&
			lane.previewCertificateBackup?.namespace === control &&
			lane.previewCertificateBackup?.name === slot + "-certificate-backup" &&
			installation.schemaVersion === 1 &&
			installation.environment === slot &&
			installation.namespace === namespace &&
			uid.test(installation.installationId) &&
			(installation.namespaceUid === undefined || uid.test(installation.namespaceUid)) &&
			ingress?.enabled === true &&
			typeof ingress.host === "string" &&
			name.test(ingress.host) &&
			ingress.host.startsWith(slot + ".") &&
			certificate.publicOrigin === "https://" + ingress.host &&
			Array.isArray(lane.productionHosts) &&
			!lane.productionHosts.includes(ingress.host) &&
			typeof ingress.className === "string" &&
			name.test(ingress.className) &&
			cert &&
			isDeepStrictEqual(cert.dnsNames, [ingress.host]) &&
			typeof cert.clusterIssuer === "string" &&
			name.test(cert.clusterIssuer) &&
			typeof image?.pullSecret === "string" &&
			name.test(image.pullSecret) &&
			image.pullSecret.startsWith(slot + "-") &&
			typeof image.pullPrefix === "string" &&
			pathPrefix.test(image.pullPrefix) &&
			!image.pullPrefix.split("/").includes("..") &&
			image.releasePullPrefix === image.pullPrefix + "/preview/" + slot,
		codes.source,
	);
	return {
		slot,
		installationId: installation.installationId,
		namespaceUid: installation.namespaceUid,
		clusterUid: lane.cluster.kubeSystemUid,
		host: ingress.host,
		ingressClass: ingress.className,
		issuer: cert.clusterIssuer,
		pullSecret: image.pullSecret,
		imagePrefix: image.pullPrefix,
		releasePrefix: image.releasePullPrefix,
	};
}
function selectedBrowserSite(slot: PreviewSlot, read: (path: string) => string) {
	const directory = "environments/" + slot + "/";
	const config = JSON.parse(read(directory + "browser-acceptance-site.json"));
	const lane = JSON.parse(read(directory + "lane.json"));
	const certificate = JSON.parse(read(directory + "certificate.json"));
	// A retained registration may be inspected after expiry. Runtime admission still checks the current time.
	return parsePreviewBrowserSite(slot, config, lane, certificate,
		Math.min(Date.now(), Date.parse(config.expiresAt) - 1));
}

function verifyProtectedParent(path: string) {
	const inbox = realpathSync(join(homedir(), ".local/state/agent-infra/private/inbox"));
	requireValue(
		isAbsolute(path) && path.startsWith(inbox + "/") && join(realpathSync(dirname(path)), basename(path)) === path,
		codes.source,
	);
	for (let parent = dirname(path); parent.startsWith(inbox); parent = dirname(parent)) {
		const directory = lstatSync(parent);
		requireValue(
			directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0,
			codes.source,
		);
		if (parent === inbox) break;
	}
}
async function protectedFile(path: string) {
	verifyProtectedParent(path);
	const file = lstatSync(path);
	requireValue(file.isFile() && file.nlink === 1 && (file.mode & 0o777) === 0o600, codes.source);
	return await privateBytes(path);
}

async function readSourceDescriptor(descriptorFile: string, slot: InputSlot) {
	const parsed = parsePreviewInputDescriptor(JSON.parse((await protectedFile(descriptorFile)).toString("utf8")), slot);
	requireValue(parsed, codes.source);
	const { descriptor } = parsed;
	const { repository, keyFile, knownHostsFile } = descriptor;
	const key = await protectedFile(keyFile);
	const knownHosts = await protectedFile(knownHostsFile);
	const publicKey = run("ssh-keygen", ["-y", "-P", "", "-f", keyFile]).split(/\s+/u);
	const fingerprint =
		"SHA256:" +
		createHash("sha256")
			.update(Buffer.from(publicKey[1] ?? "", "base64"))
			.digest("base64")
			.replace(/=+$/u, "");
	requireValue(
		isAbsolute(keyFile) &&
			isAbsolute(knownHostsFile) &&
			key.length > 0 &&
			knownHosts.length > 0 &&
			fingerprint === descriptor.keyFingerprint,
		codes.source,
	);
	// Bind the source before using the deploy key. Its private bytes are never part of the plan.
	const sourceTrustSha256 = createHash("sha256")
		.update(JSON.stringify([repository, fingerprint, knownHosts.toString("base64")]))
		.digest("hex");
	requireValue(key.equals(await protectedFile(keyFile)) && knownHosts.equals(await protectedFile(knownHostsFile)), codes.source);
	return {
		...parsed, key, knownHosts, sourceTrustSha256, keyFingerprint: fingerprint,
		sourceData: {
			"helm-repository": Buffer.from(repository).toString("base64"),
			[repositoryKey]: key.toString("base64"),
			"known-hosts": knownHosts.toString("base64"),
		},
	};
}

async function main(args: string[]) {
	const [command, requested, laneRoot, publicSource, descriptorFile, planFile] = args;
	const rotating = command === "rotate-plan" || command === "rotate-apply" || command === "rotate-readback";
	const operation = rotating ? command.slice("rotate-".length) : command;
	const slot = inputSlot(requested);
	const config = process.env.AGENT_INFRA_KUBECONFIG;
	requireValue(
		(operation === "plan" || operation === "apply" || operation === "readback") &&
			(rotating ? slot === "p3" && args.length === 9 : args.length === 6 || operation === "readback" && args.length === 7) &&
			laneRoot && publicSource && descriptorFile && planFile &&
			config && isAbsolute(config) && !process.env.GITHUB_ACTIONS,
		codes.target,
	);
	publicCheckout(publicSource);
	verifyProtectedParent(planFile);
	const source = await readSourceDescriptor(descriptorFile, slot);
	const { descriptor, host: privateHost } = source;
	const { privateSource, repository, keyFile, knownHostsFile } = descriptor;
	const readPlan = async <T>(path: string) => json<T>((await protectedFile(path)).toString("utf8"));
	const approved = !rotating && operation !== "plan" ? await readPlan<Plan>(planFile) : undefined;
	const approvedRotation = rotating && operation !== "plan" ? await readPlan<SourceRotationPlan>(planFile) : undefined;
	const previous = rotating ? await readSourceDescriptor(args[6]!, slot) : undefined;
	const originalPlan = rotating ? await readPlan<Plan>(args[7]!) : undefined;
	const originalReceipt = rotating ? await readPlan<Receipt>(args[8]!) : undefined;
	if (previous) {
		requireValue(previous.descriptor.repository === repository &&
			previous.knownHosts.equals(source.knownHosts) && previous.keyFingerprint !== source.keyFingerprint &&
			originalPlan?.sourceTrustSha256 === previous.sourceTrustSha256 && originalReceipt, codes.source);
		installedApproval(originalPlan, originalReceipt);
	}
	requireValue(operation === "plan" || (rotating
		? approvedRotation?.kind === "p3-source-rotation" && approvedRotation.state === "planned" &&
			approvedRotation.replacement?.sourceTrustSha256 === source.sourceTrustSha256 &&
			approvedRotation.replacement.keySha256 === digest(source.sourceData[repositoryKey])
		: approved?.sourceTrustSha256 === source.sourceTrustSha256), codes.source);
	const ssh =
		"ssh -F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes" +
		" -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=" +
		quote(knownHostsFile) + " -i " + quote(keyFile);
	upstream(repository, privateSource, ssh);
	requireValue(source.key.equals(await protectedFile(keyFile)) && source.knownHosts.equals(await protectedFile(knownHostsFile)), codes.source);
	const readPrivate = privateCheckout(laneRoot, privateSource, repository, privateHost);
	const kube: Kube = (commands, input) => {
		const args = ["--kubeconfig", config, "--request-timeout=20s", ...commands];
		const patchFile = args.indexOf("--patch-file=/dev/stdin");
		if (patchFile === -1) return run("kubectl", args, input);
		requireValue(typeof input === "string", codes.source);
		if (rotating) return run("kubectl", args, input, undefined, true);
		// Linux cannot reopen Node's spawnSync input socket through /dev/stdin.
		const directory = mkdtempSync(join(tmpdir(), "preview-input-patch-"));
		try {
			const path = join(directory, "patch.json");
			writeFileSync(path, input, { flag: "wx", mode: 0o600 });
			args[patchFile] = "--patch-file=" + path;
			return run("kubectl", args);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	};
	const legacyDocuments = readPrivate("runners/preview-deploy-admission.yaml")
		.split(/^---[ \t]*$/mu)
		.filter(Boolean)
		.slice(0, 2)
		.map((text) =>
			json<KubeObject>(kube(["create", "--dry-run=client", "--validate=false", "-f", "-", "-o", "json"], text)),
		);
	requireValue(
		legacyDocuments.length === 2 &&
			legacyDocuments[0]?.metadata.name === legacyName &&
			legacyDocuments[0]?.kind === "ValidatingAdmissionPolicy" &&
			legacyDocuments[1]?.metadata.name === legacyName &&
			legacyDocuments[1]?.kind === "ValidatingAdmissionPolicyBinding",
		codes.source,
	);
	const profile = (slot: InputSlot, source = privateSource) =>
		selectedProfile(slot, (path) => readPrivate(path, source));
	const io: Adapter = {
		kube, legacy: legacyDocuments as Adapter["legacy"], profile,
		browserSite: (slot, source) => selectedBrowserSite(slot, (path) => readPrivate(path, source)),
	};
	const buildTarget = (input: Awaited<ReturnType<typeof readSourceDescriptor>>, sourceCommit: string): RotationTarget => ({
		profile: { ...profile(slot, input.descriptor.privateSource), storageClass: input.descriptor.storageClass },
		sourceData: input.sourceData,
		sourceTrustSha256: input.sourceTrustSha256,
		keyFingerprint: input.keyFingerprint,
		publicSource: sourceCommit,
		privateSource: input.descriptor.privateSource,
		controlUid: input.descriptor.controlUid,
		legacyUid: input.descriptor.legacyUid,
		installerSha256: input.descriptor.installerSha256,
		installerGroupsSha256: input.descriptor.installerGroupsSha256,
	});
	const savePlan = (result: Plan | SourceRotationPlan) =>
		writeFileSync(planFile, JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
	const target = buildTarget(source, publicSource);
	if (previous && originalPlan && originalReceipt) {
		const result = rotatePreviewInputSource(operation, target, io, {
			target: buildTarget(previous, originalPlan.publicSource), plan: originalPlan, receipt: originalReceipt,
		}, approvedRotation);
		if (operation === "plan") savePlan(result);
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	const receiptFile = args[6];
	const approval = receiptFile && approved
		? installedApproval(approved, json<Receipt>(readFileSync(receiptFile, "utf8"))) : approved;
	const result = installPreviewInputs(operation, target, io, approval);
	if (operation === "plan") savePlan(result);
	console.log(JSON.stringify(toReceipt(result), null, 2));
}

if (import.meta.main) {
	try {
		await main(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof InstallationError ? error.message : codes.source);
		process.exitCode = 1;
	}
}
