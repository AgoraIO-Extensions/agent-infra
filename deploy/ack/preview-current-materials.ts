import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { parseAcceptanceInputJson } from "./acceptance-source.ts";
import { agentAdmissionResources } from "./preview-agent-admission.ts";
import {
	encodePreviewConfigurationPackage, materialTarget, parsePreviewConfigurationPackage,
	previewConfigurationBindingKey, previewConfigurationMarker, previewConfigurationPackageBinding,
	previewConfigurationPackageKey, previewConfigurationSourceName, type PreviewConfigurationBindingV1,
} from "./preview-configuration-package.ts";
import { control, namespaceFor, parsePreviewInputDescriptor } from "./preview-input-guards.ts";
import { p3Application } from "./preview-p3-sequence.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";

const namespace = namespaceFor("p3");
const materialSource = "p3-deploy-material-source";
const materialMarker = "agent-infra.agora.io/preview-deploy-material-source";
const sessionResources = ["mutatingadmissionpolicies", "mutatingadmissionpolicybindings"];
const database = "material/postgres-initialization.sql";
// Same non-Secret targets as the v1 supply profile. Do not enter its
// filesystem-based projection or its grant/repair path to validate them.
const direct = new Set([
	"material/relay-key", "material/encryption-public.json", "material/runtime-grant-public.pem",
	"material/object-storage-credentials.json", "material/file-signing.pem", "material/file-signing-public.pem",
	"material/skill-signer.pem", "material/skill-signer-public.pem",
]);
const max = 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const digest = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/u.test(s);
const commit = (s: unknown) => typeof s === "string" && /^[a-f0-9]{40}$/u.test(s);
const uid = (s: unknown) => typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(s);
type Fields = Record<string, any>;
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: unknown, fields: string[]) => record(value) && isDeepStrictEqual(Object.keys(value).sort(), fields.sort());
class Refusal extends Error {}
function requireInput(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Refusal(reason);
}

function json(bytes: Buffer, part: string): Fields {
	try {
		const value = parseAcceptanceInputJson(decoder.decode(bytes));
		if (record(value)) return value;
	} catch { /* Never expose parser input or diagnostics. */ }
	throw new Refusal(part + "_INVALID");
}

function decode(value: unknown, part: string, limit = max) {
	requireInput(typeof value === "string" && value.length > 0 && value.length <= Math.ceil(limit / 3) * 4, part + "_INVALID");
	const bytes = Buffer.from(value, "base64");
	requireInput(bytes.length <= limit && bytes.toString("base64") === value, part + "_INVALID");
	return bytes;
}

// An already trusted installer supplies these in memory. No CLI, credential
// reader, authentication, arbitrary kubectl command or filesystem fallback.
type Source = typeof previewConfigurationSourceName | typeof materialSource;
type Original = {
	bytes: Buffer;
	realpath: string;
	directory: { uid: bigint; mode: bigint; dev: bigint; ino: bigint };
	stat: { dev: bigint; ino: bigint; ctimeNs: bigint; mtimeNs: bigint; uid: bigint; mode: bigint; nlink: bigint };
};
type ProtectedReader = {
	installer(): {
		home: string; owner: bigint; clusterUid: string; controlUid: string; kubeconfigDigest: string;
		identity: { apiVersion: string; kind: string; status: { userInfo: { username: string; groups: string[] } } };
	};
	original(path: string): Original | undefined;
	getSecret(namespace: typeof control, name: Source): Buffer;
};

function installer(io: ProtectedReader) {
	const { identity, owner, home, clusterUid, controlUid, kubeconfigDigest } = io.installer();
	const { username, groups } = identity?.status?.userInfo ?? {};
	requireInput(identity?.apiVersion === "authentication.k8s.io/v1" && identity.kind === "SelfSubjectReview" &&
		typeof username === "string" && username && username.length <= 256 && username === username.trim() &&
		!/^(github:|system:serviceaccount:|system:anonymous$)/u.test(username) &&
		Array.isArray(groups) && groups.length && groups.every(s => typeof s === "string" && s && s.trim() === s) &&
		typeof owner === "bigint" && owner >= 0n && isAbsolute(home) && home !== sep && resolve(home) === home &&
		uid(clusterUid) && uid(controlUid) && clusterUid !== controlUid && digest(kubeconfigDigest), "INSTALLER_UNVERIFIED");
	return { home, owner, clusterUid, controlUid, kubeconfigDigest,
		installerSha256: hash(username), installerGroupsSha256: hash(JSON.stringify([...groups].sort())) };
}

function originals(io: ProtectedReader, signal: AbortSignal) {
	signal.throwIfAborted();
	const host = installer(io);
	const inbox = join(host.home, ".local/state/agent-infra/private/inbox");
	const snapshots = new Map<string, ReturnType<typeof snapshot>>();
	function snapshot(path: string, part: string, limit: number) {
		signal.throwIfAborted();
		const input = io.original(path);
		signal.throwIfAborted();
		requireInput(input, part + "_MISSING");
		const { bytes, realpath, stat, directory } = input;
		requireInput(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= limit &&
			realpath === path && stat?.uid === host.owner && stat.mode === 0o100600n && stat.nlink === 1n &&
			directory?.uid === host.owner && directory.mode === 0o40700n &&
			[directory.dev, directory.ino, stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].every(n => typeof n === "bigint" && n >= 0n),
			part + "_UNPROTECTED");
		// Native stat also contains atime, which can move on these reads.
		return { part, limit, directory: [directory.dev, directory.ino],
			stat: { dev: stat.dev, ino: stat.ino, ctimeNs: stat.ctimeNs, mtimeNs: stat.mtimeNs }, bytes: Buffer.from(bytes) };
	}
	function read(path: string, part: string, inInbox = true, limit = max) {
		requireInput(typeof path === "string" && path.startsWith(host.home + sep) && resolve(path) === path &&
			!path.includes("\0") && (!inInbox || dirname(path) === inbox) && !snapshots.has(path), part + "_REFERENCE_INVALID");
		const item = snapshot(path, part, limit);
		requireInput(![...snapshots.values()].some(s => s.stat.dev === item.stat.dev && s.stat.ino === item.stat.ino), "ORIGINAL_ALIAS");
		snapshots.set(path, item);
		return item.bytes;
	}
	function verifyHost() {
		signal.throwIfAborted();
		requireInput(isDeepStrictEqual(installer(io), host), "INSTALLER_CHANGED");
		signal.throwIfAborted();
	}
	function verify() {
		verifyHost();
		for (const [path, original] of snapshots) {
			const current = snapshot(path, original.part, original.limit);
			requireInput(isDeepStrictEqual(current, original), "ORIGINAL_CHANGED");
		}
		verifyHost();
	}
	return { host, read, verify, verifyHost };
}
type Originals = ReturnType<typeof originals>;

function verifyAdmission(files: Originals, family: "SESSION" | "AGENT", ref: Fields, target: {
	binding: PreviewConfigurationBindingV1; descriptorDigest: string; privateSource: string;
	prepare: Fields; identities: Set<string>;
}) {
	const { host, read } = files;
	const { binding, prepare, identities } = target;
	requireInput(exact(ref, ["approval", "directory", "planSha256", "uids"]) && typeof ref.directory === "string" &&
		exact(ref.approval, ["path", "sha256"]) && digest(ref.approval.sha256) &&
		resolve(ref.directory) === ref.directory && digest(ref.planSha256) && Array.isArray(ref.uids) &&
		ref.uids.length === 2 && ref.uids.every(uid), family + "_APPROVAL_INVALID");
	const approval = read(ref.approval.path, family + "_APPROVAL", false);
	requireInput(hash(approval) === ref.approval.sha256, family + "_APPROVAL_CHANGED");
	const request = json(approval, family + "_APPROVAL");
	const raw = read(join(ref.directory, "session-eci-plan.json"), family + "_PLAN", false);
	const plan = json(raw, family + "_PLAN");
	requireInput(hash(raw) === ref.planSha256 && isDeepStrictEqual(request, plan.request) &&
		exact(plan, ["request", "resources", "clusterUid", "predecessor", "definitions", "nonce", "descriptorDigest", "kubeconfigDigest", "privateSource"]) &&
		plan.clusterUid === host.clusterUid && plan.kubeconfigDigest === host.kubeconfigDigest && plan.descriptorDigest === target.descriptorDigest &&
		plan.privateSource === target.privateSource && plan.predecessor === null && isDeepStrictEqual(plan.resources, [null, null]) &&
		uid(plan.nonce) && digest(plan.definitions) && commit(request?.executorSha) &&
		isDeepStrictEqual(request, { slot: "p3", executorSha: request.executorSha, sourceSha: p3Application, privateSha: binding.sourceSha,
			namespaceUid: prepare.namespaceUid, installationId: binding.installationId, branch: "main", prepareAttempt: prepare.attempt,
			configurationVersion: binding.version, ...(family === "AGENT" ? { admission: "agent" } : {}) }), family + "_PLAN_MISMATCH");
	const resources = family === "AGENT" ? agentAdmissionResources : sessionResources;
	for (const [index, resource] of resources.entries()) {
		const part = family + (index ? "_BINDING" : "_POLICY");
		const receipt = json(read(join(ref.directory, resource + ".uid"), part, false), part);
		requireInput(isDeepStrictEqual(receipt, { planId: ref.planSha256, uid: ref.uids[index] }) &&
			!identities.has(receipt.uid), part + "_MISMATCH");
		identities.add(receipt.uid);
	}
	return plan.nonce;
}

function verifyPreparation(files: Originals, index: Fields, descriptor: Buffer, binding: PreviewConfigurationBindingV1, legacyUid: string) {
	const { prepare } = index;
	requireInput(exact(prepare, ["path", "sha256", "namespaceUid", "attempt"]) && digest(prepare.sha256) &&
		uid(prepare.namespaceUid) && typeof prepare.attempt === "string" && /^[1-9]\d{0,15}\/[1-9]\d{0,8}$/u.test(prepare.attempt), "PREPARE_APPROVAL_INVALID");
	const raw = files.read(prepare.path, "PREPARE", false);
	const result = json(raw, "PREPARE");
	const dispatch = result.executor?.dispatchSha;
	requireInput(hash(raw) === prepare.sha256 && commit(dispatch) && isDeepStrictEqual(result, {
		slot: "p3", command: "prepare-namespace", passed: true, executor: { dispatchSha: dispatch, sha: dispatch, relation: "dispatch" },
		state: "namespace-prepared", namespace, namespaceUid: prepare.namespaceUid, sourceSha: p3Application,
	}), "PREPARE_MISMATCH");
	const identities = new Set<string>([files.host.controlUid, files.host.clusterUid, legacyUid, binding.installationId, index.configurationUid, prepare.namespaceUid]);
	requireInput(identities.size === 6, "IDENTITY_COLLISION");
	const target = { binding, prepare, identities, descriptorDigest: hash(descriptor), privateSource: hash(JSON.stringify([index.configurationUid, binding])) };
	const session = verifyAdmission(files, "SESSION", index.session, target);
	const agent = verifyAdmission(files, "AGENT", index.agent, target);
	requireInput(session !== agent, "ADMISSION_REUSED");
	return identities;
}

function approvedPackage(input: Buffer, index: Fields) {
	try {
		const bytes = input[0] === 0x1f && input[1] === 0x8b ? gunzipSync(input, { maxOutputLength: 12 * max }) : input;
		const pkg = parsePreviewConfigurationPackage(json(bytes, "CONFIGURATION"));
		const encoded = encodePreviewConfigurationPackage(pkg);
		const binding = previewConfigurationPackageBinding(pkg, encoded);
		requireInput(!Object.hasOwn(pkg, "namespaceUid") && Object.keys(pkg.files).length === 19 &&
			pkg.installationId === index.installationId && binding.packageSha256 === index.packageSha256, "CONFIGURATION_MISMATCH");
		return { pkg, encoded, binding };
	} catch (error) {
		if (error instanceof Refusal) throw error;
		throw new Refusal("CONFIGURATION_INVALID");
	}
}

function roleFormats(encoded: string | undefined) {
	const roles = new Map([["config/api/wecom-userid-app.json", "json"], ["config/worker/wecom-userid-app.json", "json"]]);
	if (!encoded) return roles;
	const config = json(decode(encoded, "ROLE"), "ROLE");
	// parsePreviewConfigurationPackage already checks the mount references and public keys.
	const add = (file: unknown, format: string) => {
		if (typeof file !== "string" || !file.startsWith("/app/deployment/")) return;
		const name = file.slice("/app/deployment/".length);
		const path = "config/api/" + name;
		requireInput(!name.startsWith("template-validation-") &&
			!["file-deployment.json", "oidc.json", "deployment-identities.json", "directory-identity-bindings.json"].includes(name) &&
			(!roles.has(path) || roles.get(path) === format), "REGISTRATION_INVALID");
		roles.set(path, format);
	};
	add(config.storage?.credentialsFile, "json");
	add(config.checkpoints?.credentialsFile, "json");
	add(config.signing?.privateKeyFile, "pem");
	for (const entry of [...(config.signing?.publicKeys ?? []), ...(config.runtime?.publicKeys ?? [])]) add(entry.publicKeyFile, "pem");
	for (const service of config.services ?? []) add(service.tokenFile, "text");
	return roles;
}

function registration(index: Fields, { pkg }: ReturnType<typeof approvedPackage>) {
	const read = (path: string) => decode(pkg.files[path], "CONFIGURATION_FILE", max / 2);
	const lane = json(read("environments/p3/lane.json"), "LANE");
	const spec = json(read("environments/p3/deploy-materials.json"), "REGISTRATION");
	const manifest = json(read(".secrets/p3/secrets.json"), "MANIFEST");
	const identity = json(read(".secrets/p3/material/installation.json"), "INSTALLATION");
	requireInput(lane.cluster?.kubeSystemUid === index.clusterUid &&
		isDeepStrictEqual(identity, { schemaVersion: 1, environment: "p3", namespace, installationId: pkg.installationId }), "INSTALLATION_MISMATCH");
	requireInput(exact(spec, ["schemaVersion", "slot", "namespace", "installationId", "version", "files"]) &&
		spec.schemaVersion === 1 && spec.slot === "p3" && spec.namespace === namespace && spec.installationId === pkg.installationId &&
		spec.version === index.materialVersion && record(spec.files) && Object.keys(spec.files).length === 21, "REGISTRATION_MISMATCH");
	const items = Object.entries<Fields>(manifest.items);
	const paths: string[] = [];
	const keys: string[] = [];
	for (const [name, item] of items) {
		for (const [key, path] of Object.entries<string>(item.keys)) {
			requireInput(Object.hasOwn(spec.files, path), "REGISTRATION_INCOMPLETE");
			paths.push(path);
			keys.push(JSON.stringify([name, key, path]));
		}
	}

	// Reconstruct the original v1 mapping. It commits neither to the selection
	// in lane.json nor to the bytes of any individual delivery.
	const roles = roleFormats(pkg.files[".secrets/p3/config/api/file-deployment.json"]);
	const files = Object.keys(spec.files).sort().map(path => {
		const format = roles.get(path) ?? (path === database ? "role-passwords" : path.endsWith(".json") ? "json" :
			/\.(?:pem|crt|key)$/u.test(path) ? "pem" : "text");
		requireInput(materialTarget.test(path) && path !== "material/installation.json" && !/\.(?:[cm]?js|tsx?|sh|py)$/iu.test(path) &&
			(roles.has(path) || path.startsWith("material/") && (paths.includes(path) || direct.has(path)) && (!path.endsWith(".sql") || path === database)) &&
			spec.files[path] === format, "REGISTRATION_INVALID");
		return [path, format];
	});
	let initialization: string | undefined;
	if (Object.hasOwn(spec.files, database)) {
		const bytes = read("environments/p3/postgres-initialization.json");
		const settings = json(bytes, "INITIALIZATION");
		const clients = ["platform", "directoryMigration", "directoryRuntime"];
		requireInput(bytes.length <= 128 * 1024 && exact(settings, ["adminRole", ...clients]) &&
			typeof settings.adminRole === "string" && clients.every(k => exact(settings[k], ["role", "database"]) &&
				typeof settings[k].role === "string" && typeof settings[k].database === "string"), "INITIALIZATION_INVALID");
		initialization = decoder.decode(bytes);
	}
	const configSha256 = hash(JSON.stringify({ files, keys: keys.sort(), initialization }));
	const binding = { schemaVersion: 1, slot: "p3", namespace, installationId: pkg.installationId,
		version: spec.version, configSha256, clusterUid: index.clusterUid };

	try { previewReleasePullContext(lane, "p3", "p3"); }
	catch { throw new Refusal("PROJECT_MISMATCH"); }
	const registry = lane.standardTemplateRegistry;
	const prefix = lane.images.pullPrefix;
	const host = prefix.split("/")[0];
	requireInput(prefix === index.pullPrefix && !prefix.split("/").some((s: string) => s === "." || s === "..") &&
		registry.imageReferencePrefix === host && ["", "/", "/v2", "/v2/"].some(s => registry.endpoint === "https://" + host + s), "PROJECT_MISMATCH");
	const unique = (path: string) => typeof path === "string" && ["text", "json"].includes(spec.files[path]) &&
		paths.filter(p => p === path).length === 1;
	const name = lane.images.pullSecret;
	const key = ".dockerconfigjson";
	const type = "kubernetes.io/dockerconfigjson";
	const candidates = items.filter(([, item]) => item.type === type || Object.hasOwn(item.keys, key));
	const node = manifest.items[name];
	const path = node?.keys?.[key];
	requireInput(/^[a-z0-9][a-z0-9.-]*$/u.test(name) && candidates.length === 1 && candidates[0]![0] === name && node.type === type && exact(node.keys, [key]) &&
		unique(path) && isDeepStrictEqual(index.node, { name, key, path }), "NODE_SELECTION_MISMATCH");
	const ref = registry.credentialsSecretRef;
	const app = manifest.items[ref?.name];
	const selected = app?.keys?.[ref?.key];
	requireInput(exact(ref, ["name", "key"]) && typeof ref.name === "string" && /^[a-z0-9][a-z0-9.-]*$/u.test(ref.name) &&
		ref.name !== name && typeof ref.key === "string" && /^[a-zA-Z0-9_.-]+$/u.test(ref.key) &&
		(app?.type === undefined || app.type === "Opaque") && unique(selected) && selected !== path &&
		isDeepStrictEqual(index.application, { purpose: "application", name: ref.name, key: ref.key, path: selected }), "APPLICATION_CONFLICT");
	return { binding, files: spec.files, nodePath: path };
}

function approvedOriginals(files: Originals, indexPath: string, approvedDigest: string) {
	const { host, read } = files;
	requireInput(digest(approvedDigest), "APPROVAL_REQUIRED");
	const raw = read(indexPath, "APPROVAL");
	requireInput(hash(raw) === approvedDigest, "APPROVAL_CHANGED");
	const index = json(raw, "APPROVAL");
	requireInput(exact(index, ["schemaVersion", "slot", "purpose", "pullPrefix", "node", "application", "descriptor",
		"installerSha256", "installerGroupsSha256", "controlUid", "configuration", "configurationUid", "packageSha256",
		"clusterUid", "installationId", "delivery", "deliverySha256", "materialVersion", "prepare", "session", "agent"]) &&
		index.schemaVersion === 1 && index.slot === "p3" && index.purpose === "node-pull" && index.application?.purpose === "application" &&
		uid(index.configurationUid) && uid(index.installationId) && uid(index.materialVersion) &&
		digest(index.packageSha256) && digest(index.deliverySha256), "APPROVAL_INVALID");
	const rawDescriptor = read(index.descriptor, "DESCRIPTOR");
	const descriptor = parsePreviewInputDescriptor(json(rawDescriptor, "DESCRIPTOR"), "p3")?.descriptor;
	requireInput(descriptor && descriptor.installerSha256 === host.installerSha256 && host.installerSha256 === index.installerSha256 &&
		descriptor.installerGroupsSha256 === host.installerGroupsSha256 && host.installerGroupsSha256 === index.installerGroupsSha256 &&
		descriptor.controlUid === host.controlUid && host.controlUid === index.controlUid && host.clusterUid === index.clusterUid, "INSTALLER_MISMATCH");
	const configuration = approvedPackage(read(index.configuration, "CONFIGURATION", true, 12 * max), index);
	const material = registration(index, configuration);
	const identities = verifyPreparation(files, index, rawDescriptor, configuration.binding, descriptor.legacyUid);

	// The native supply input is the original path -> base64 inbox file.
	// The provisioner's success line contains no UID or per-item readback.
	const source = read(index.delivery, "DELIVERY", true, 768 * 1024);
	requireInput(hash(source) === index.deliverySha256, "DELIVERY_CHANGED");
	const delivery = json(source, "DELIVERY");
	requireInput(exact(delivery, Object.keys(material.files)), "DELIVERY_INCOMPLETE");
	for (const [path, value] of Object.entries(delivery)) {
		const bytes = decode(value, "DELIVERY", 128 * 1024);
		const text = decoder.decode(bytes);
		requireInput(text.trim() && !text.includes("\0"), "DELIVERY_INVALID");
		const format = material.files[path];
		if (format === "json") json(bytes, "DELIVERY");
		if (format === "pem") requireInput(/^-----BEGIN [A-Z0-9 ]+-----\r?\n/u.test(text) && /\r?\n-----END [A-Z0-9 ]+-----\s*$/u.test(text), "DELIVERY_INVALID");
		if (format === "role-passwords") {
			const roles = json(bytes, "DELIVERY");
			requireInput(exact(roles, ["PLATFORM", "DIRECTORY_MIGRATION", "DIRECTORY_RUNTIME"]) &&
				Object.values(roles).every(v => typeof v === "string" && /^[!-~]{16,256}$/u.test(v)), "DELIVERY_INVALID");
		}
		if (path !== material.nodePath) requireInput(value !== delivery[material.nodePath], "NODE_CONTENT_SHARED");
	}
	return { configuration, configurationUid: index.configurationUid, material, identities, delivery };
}

function source(io: ProtectedReader, files: Originals, expected: ReturnType<typeof approvedOriginals>, name: Source) {
	files.verifyHost();
	const config = name === previewConfigurationSourceName;
	const part = config ? "CONFIGURATION_SOURCE" : "MATERIAL_SOURCE";
	let raw: Buffer;
	try { raw = io.getSecret(control, name); }
	catch { throw new Refusal(part + "_UNREADABLE"); }
	files.verifyHost();
	requireInput(Buffer.isBuffer(raw) && raw.length && raw.length <= 2 * max, part + "_UNREADABLE");
	const secret = json(raw, part);
	const { metadata: meta, data } = secret;
	requireInput(secret.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" &&
		(secret.immutable === undefined || secret.immutable === false) &&
		Object.keys(secret).every(key => ["apiVersion", "kind", "type", "metadata", "data", "immutable"].includes(key)) &&
		meta?.name === name && meta.namespace === control && uid(meta.uid) &&
		typeof meta.resourceVersion === "string" && /^\S+$/u.test(meta.resourceVersion) &&
		meta.deletionTimestamp == null && meta.deletionGracePeriodSeconds == null &&
		(meta.ownerReferences === undefined || isDeepStrictEqual(meta.ownerReferences, [])) && record(meta.annotations) && record(data),
		part + "_IDENTITY_INVALID");
	if (config) {
		const { encoded, binding } = expected.configuration;
		requireInput(meta.uid === expected.configurationUid && meta.annotations[previewConfigurationMarker] === binding.installationId &&
			!Object.hasOwn(meta.annotations, materialMarker) && Object.keys(data).every(key =>
				key === previewConfigurationPackageKey || key === previewConfigurationBindingKey ||
				(["oidc-acceptance.json", "task-acceptance.json"].includes(key) && decode(data[key], part).length > 0)) &&
			data[previewConfigurationPackageKey] === encoded.toString("base64") &&
			isDeepStrictEqual(json(decode(data[previewConfigurationBindingKey], part), part), binding), "CONFIGURATION_SOURCE_MISMATCH");
	} else {
		requireInput(!expected.identities.has(meta.uid) && meta.annotations[materialMarker] === "p3" &&
			!Object.hasOwn(meta.annotations, previewConfigurationMarker) && exact(data, ["binding.json", "material.json"]) &&
			isDeepStrictEqual(json(decode(data["binding.json"], part), part), expected.material.binding), "MATERIAL_SOURCE_MISMATCH");
		const actual = json(decode(data["material.json"], part, 768 * 1024), part);
		// Both sides must have the same complete path set. The independent
		// delivery was already checked for canonical base64 on every path.
		requireInput(isDeepStrictEqual(actual, expected.delivery), "MATERIAL_CONTENT_MISMATCH");
	}
	return secret;
}

/** The only public result is a current consistency decision. The protected
 * caller must supply a separately approved digest, never a hash of an observed object. */
export function checkCurrentP3Materials(io: ProtectedReader, indexPath: string, approvedDigest: string, signal: AbortSignal) {
	const limits = { history: "unknown", deploymentBound: false } as const;
	try {
		const files = originals(io, signal);
		const expected = approvedOriginals(files, indexPath, approvedDigest);
		files.verify();
		const get = (name: Source) => source(io, files, expected, name);
		const configuration = get(previewConfigurationSourceName);
		const material = get(materialSource);
		requireInput(isDeepStrictEqual(material, get(materialSource)), "MATERIAL_SOURCE_CHANGED");
		requireInput(isDeepStrictEqual(configuration, get(previewConfigurationSourceName)), "CONFIGURATION_SOURCE_CHANGED");
		files.verify();
		return { ...limits, currentConsistent: true, configurationMatches: true, deliveryMatches: true,
			nodeUnique: true, applicationIndependent: true, installationMatches: true, reason: "CURRENT_ONLY" };
	} catch (error) {
		const reason = signal?.aborted ? "INTERRUPTED" : error instanceof Refusal ? error.message : "UNVERIFIED";
		return { ...limits, currentConsistent: false, configurationMatches: null, deliveryMatches: null,
			nodeUnique: null, applicationIndependent: null, installationMatches: null, reason };
	}
}
