import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isProxy } from "node:util/types";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { databaseInitialization, previewDatabaseInitializationScript } from "./database-initialization.ts";
import { agentAdmissionResources } from "./preview-agent-admission.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { p3Application, p3Branch } from "./preview-p3-sequence.ts";
import { parsePreviewInputDescriptor } from "./preview-input-guards.ts";
import { currentP3Scope, probeGitEnvironment, reviewedP3Window, type P3Scope } from "./preview-p3-scope.ts";
import { p3ProbePath } from "./networkpolicy-evidence.ts";
import { checkInitialPackage, initialEvidenceFile, initialProbeSource } from "./preview-initial-evidence.ts";
import { bindInitialNodeIntake } from "./preview-initial-node-intake.ts";
import { previewOrdinaryDiffPath } from "./preview-ordinary-diff.ts";
import { projectPreviewPlacementTokens, readPreviewInput } from "./preview-render-values.ts";
import { privateBytes, privateBytesSync } from "./private-input.ts";
import { createInitialRegistrySecret, initialRegistryComparison, protectedRegistryComparison, suppliedInitialRegistry } from "./registry-bootstrap.ts";
import { hostedWriter, previewDeploymentPrincipal } from "./preview-slot-writer.ts";
import { previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { initialRegistryKey, initialRegistryOperation, initialRegistryOrigin, parsePreviewConfigurationPackage, previewConfigurationArchivePath,
	previewConfigurationMarker, previewConfigurationSourceName, protectedPackagePath, readConfigurationArchive, verifyPreviewConfigurationSource,
	type PreviewConfigurationBindingV1, type PreviewConfigurationPackageV1, type PreviewConfigurationSnapshot } from "./preview-configuration-package.ts";

const invalid = "PREVIEW_DEPLOY_MATERIAL_UNAVAILABLE";
const control = "agent-infra-preview-control";
const marker = "agent-infra.agora.io/preview-deploy-material-source";
const rbacGroup = "rbac.authorization.k8s.io";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const commit = /^[a-f0-9]{40}$/u;
const maxBundle = 768 * 1024;
const maxFile = 128 * 1024;
const fileName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const direct = new Set([
	"material/relay-key", "material/encryption-public.json", "material/runtime-grant-public.pem",
	"material/object-storage-credentials.json", "material/file-signing.pem", "material/file-signing-public.pem",
	"material/skill-signer.pem", "material/skill-signer-public.pem",
]);
type Kube = (args: string[], input?: string) => string;
const databaseInitializationTarget = "material/postgres-initialization.sql";
type Format = "text" | "json" | "pem" | "role-passwords";
type Descriptor = { schemaVersion: 1; slot: PreviewSlot; namespace: string; installationId: string; namespaceUid?: string; version: string; files: Record<string, Format>; initialTrialSha256?: string };

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function bytes(value: unknown) {
	assert(typeof value === "string" && value.length > 0 && value.length <= Math.ceil(maxBundle / 3) * 4, invalid);
	const decoded = Buffer.from(value, "base64");
	assert(decoded.toString("base64") === value, invalid);
	return decoded;
}

function json(content: Buffer | string) {
	return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(typeof content === "string" ? Buffer.from(content) : content));
}

async function profile(slot: PreviewInstallationSlot, provisioning = false, approved?: (path: string) => Buffer) {
	const id = previewSlot(slot.id);
	const root = realpathSync(slot.laneRoot);
	const lane = loadPreviewLane(slot);
	const environment = join(root, "environments", id);
	const materials = join(root, ".secrets", id);
	const file = "deploy-materials.json";
	if (!lstatSync(join(environment, file), { throwIfNoEntry: false })) {
		assert(id === "p1" && !provisioning, invalid);
		return;
	}
	const read = async (base: string, path: string) => {
		if (!provisioning) return readPreviewInput(base, path);
		const name = join(base, path);
		if (approved) return approved(relative(root, name));
		assert(realpathSync(name) === name && lstatSync(name).isFile(), invalid);
		return readFileSync(name);
	};
	if (approved) assert((await read(environment, "lane.json")).equals(readFileSync(join(environment, "lane.json"))), invalid);
	const registration = await materialRegistration(id, lane, path => read(environment, path), path => read(materials, path),
		path => !!lstatSync(join(materials, path), { throwIfNoEntry: false }));
	return { ...registration, materials };
}

async function materialRegistration(id: PreviewSlot, lane: ReturnType<typeof loadPreviewLane>,
	configuration: (path: string) => Promise<Buffer>, material: (path: string) => Promise<Buffer>, present: (path: string) => boolean) {
	const spec: Descriptor = json(await configuration("deploy-materials.json"));
	const identity = json(await material("material/installation.json"));
	assert(object(spec) && Object.keys(spec).every(key => ["schemaVersion", "slot", "namespace", "installationId", "namespaceUid", "version", "files", "initialTrialSha256"].includes(key)) &&
		spec.schemaVersion === 1 && spec.slot === id && spec.namespace === lane.namespace && typeof spec.installationId === "string" && uuid.test(spec.installationId) &&
		identity.schemaVersion === 1 && identity.environment === id && identity.namespace === lane.namespace && identity.installationId === spec.installationId &&
		spec.namespaceUid === identity.namespaceUid && (spec.namespaceUid === undefined || typeof spec.namespaceUid === "string" && uuid.test(spec.namespaceUid)) &&
		typeof spec.version === "string" && uuid.test(spec.version) && object(spec.files) && Object.keys(spec.files).length > 0 && Object.keys(spec.files).length <= 64, invalid);
	if (Object.hasOwn(spec, "initialTrialSha256")) {
		assert(id === "p3" && spec.namespaceUid && spec.files[trialReference] === "text" && trialDigest(spec.initialTrialSha256), invalid);
	}
	const allowedRole = new Map<string, Format>([["config/api/wecom-userid-app.json", "json"], ["config/worker/wecom-userid-app.json", "json"]]);
	const fileConfig = "config/api/file-deployment.json";
	if (present(fileConfig)) {
		const cfg = json(await material(fileConfig));
		const candidates: [unknown, Format][] = [[cfg.storage?.credentialsFile, "json"],
			[cfg.checkpoints?.credentialsFile, "json"], [cfg.signing?.privateKeyFile, "pem"],
			...(cfg.signing?.publicKeys ?? []).map((entry: any): [unknown, Format] => [entry.publicKeyFile, "pem"]),
			...(cfg.runtime?.publicKeys ?? []).map((entry: any): [unknown, Format] => [entry.publicKeyFile, "pem"]),
			...(cfg.services ?? []).map((entry: any): [unknown, Format] => [entry.tokenFile, "text"])];
		for (const [candidate, format] of candidates) {
			if (typeof candidate !== "string" || !candidate.startsWith("/app/deployment/")) continue;
			const name = candidate.slice("/app/deployment/".length);
			if (fileName.test(name) && !/\.(?:[cm]?js|tsx?|sh|py)$/iu.test(name) &&
				!["file-deployment.json", "oidc.json", "deployment-identities.json", "directory-identity-bindings.json"].includes(name) &&
				!name.startsWith("template-validation-")) {
				const path = "config/api/" + name;
				assert(!allowedRole.has(path) || allowedRole.get(path) === format, invalid);
				allowedRole.set(path, format);
			}
		}
	}
	const manifest = json(await material("secrets.json"));
	assert(object(manifest.items), invalid);
	const referenced = new Set(Object.values(manifest.items).flatMap(item => object(item) && object(item.keys) ? Object.values(item.keys) : []));
	for (const [path, format] of Object.entries(spec.files)) {
		const base = path.startsWith("material/") ? path.slice(9) : "";
		const validMaterial = fileName.test(base) && base !== "installation.json" && !/\.(?:[cm]?js|tsx?|sh|py)$/iu.test(base) &&
			(!base.endsWith(".sql") || base === "postgres-initialization.sql") && (referenced.has(path) || direct.has(path));
		const expected = allowedRole.get(path) ?? (path === databaseInitializationTarget ? "role-passwords" : path.endsWith(".json") ? "json" : /\.(?:pem|crt|key)$/u.test(path) ? "pem" : "text");
		assert((validMaterial || allowedRole.has(path)) && format === expected && !present(path), invalid);
	}
	const initialization = Object.hasOwn(spec.files, databaseInitializationTarget)
		? (await configuration("postgres-initialization.json")).toString("utf8")
		: undefined;
	const referencedKeys = Object.entries(manifest.items).flatMap(([name, item]) =>
		object(item) && object(item.keys)
			? Object.entries(item.keys).filter(([, path]) => typeof path === "string" && Object.hasOwn(spec.files, path))
				.map(([key, path]) => JSON.stringify([name, key, path]))
			: []);
	const configSha256 = createHash("sha256").update(JSON.stringify({
		files: Object.keys(spec.files).sort().map(path => [path, spec.files[path]]),
		keys: referencedKeys.sort(),
		initialization,
		initialTrialSha256: spec.initialTrialSha256,
	})).digest("hex");
	const name = id === "p3" ? lane.images?.pullSecret : undefined;
	const item = typeof name === "string" ? manifest.items[name] : undefined;
	const path = object(item) && object(item.keys) ? item.keys[".dockerconfigjson"] : undefined;
	const node = typeof path === "string" && Object.hasOwn(spec.files, path) ? { name, path } : undefined;
	return { spec, initialization, configSha256, clusterUid: lane.cluster.kubeSystemUid as string, name: id + "-deploy-material-source", node };
}

type Profile = Awaited<ReturnType<typeof materialRegistration>>;

function binding({ spec, configSha256, clusterUid }: Profile) {
	const { schemaVersion, slot, namespace, installationId, namespaceUid, version } = spec;
	return { schemaVersion, slot, namespace, installationId, ...(namespaceUid ? { namespaceUid } : {}), version, configSha256, clusterUid };
}

async function packageRegistration(pkg: PreviewConfigurationPackageV1) {
	const configuration = async (path: string) => bytes(pkg.files["environments/p3/" + path]);
	const material = async (path: string) => bytes(pkg.files[".secrets/p3/" + path]);
	return materialRegistration("p3", json(await configuration("lane.json")), configuration, material,
		path => Object.hasOwn(pkg.files, ".secrets/p3/" + path));
}

// Recompute the original binding from the package in memory. Never project files or repair the reader.
export async function matchesP3MaterialBinding(pkg: PreviewConfigurationPackageV1, expected: unknown) {
	return isDeepStrictEqual(binding(await packageRegistration(pkg)), expected);
}

function verifyCluster(target: Profile, kube: Kube) {
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === target.clusterUid, invalid);
	if (target.spec.namespaceUid) assert(kube(["get", "namespace", target.spec.namespace, "-o", "jsonpath={.metadata.uid}"]) === target.spec.namespaceUid, invalid);
}

function source(target: Profile, kube: Kube, optional = false) {
	const raw = kube(["get", "secret", target.name, "-n", control, ...(optional ? ["--ignore-not-found"] : []), "-o", "json"]);
	if (!raw && optional) return;
	const secret = JSON.parse(raw);
	const meta = secret.metadata;
	assert(secret.apiVersion === "v1" && secret.kind === "Secret" && secret.type === "Opaque" && secret.immutable !== true &&
		meta?.name === target.name && meta.namespace === control && meta.annotations?.[marker] === target.spec.slot &&
		typeof meta.uid === "string" && meta.uid && typeof meta.resourceVersion === "string" && meta.resourceVersion && !meta.deletionTimestamp &&
		object(secret.data) && Object.keys(secret.data).sort().join(",") === "binding.json,material.json", invalid);
	return secret;
}

function postgresInitialization(input: string, configuration: string | undefined, installationId: string, namespace: string) {
	assert(configuration && Buffer.byteLength(configuration) <= maxFile, invalid);
	const settings = json(configuration);
	const passwords = json(input);
	assert(object(settings) && Object.keys(settings).sort().join(",") === "adminRole,directoryMigration,directoryRuntime,platform" &&
		typeof settings.adminRole === "string" && object(passwords) &&
		Object.keys(passwords).sort().join(",") === "DIRECTORY_MIGRATION,DIRECTORY_RUNTIME,PLATFORM", invalid);
	const url = (key: string, entry: unknown) => {
		const password = passwords[key];
		assert(object(entry) && Object.keys(entry).sort().join(",") === "database,role" &&
			typeof entry.role === "string" && typeof entry.database === "string" &&
			typeof password === "string" && /^[!-~]{16,256}$/u.test(password), invalid);
		return "postgresql://" + encodeURIComponent(entry.role) + ":" + encodeURIComponent(password) +
			"@agent-infra-postgres/" + encodeURIComponent(entry.database);
	};
	const { sql } = databaseInitialization({
		namespace, installationId, adminRole: settings.adminRole,
		platformUrl: url("PLATFORM", settings.platform),
		directoryMigrationUrl: url("DIRECTORY_MIGRATION", settings.directoryMigration),
		directoryUrl: url("DIRECTORY_RUNTIME", settings.directoryRuntime),
	});
	const script = previewDatabaseInitializationScript(sql, installationId, settings.adminRole);
	assert(Buffer.byteLength(script) <= maxFile, invalid);
	return Buffer.from(script);
}

function registeredFiles(files: Descriptor["files"], contents: unknown) {
	assert(object(contents) && Object.keys(contents).length === Object.keys(files).length, invalid);
	assert(Buffer.byteLength(JSON.stringify(contents)) <= maxBundle, invalid);
	return Object.entries(files).map(([path, format]) => {
		assert(Object.hasOwn(contents, path), invalid);
		const value = bytes(contents[path]);
		assert(value.length > 0 && value.length <= maxFile, invalid);
		const text = new TextDecoder("utf-8", { fatal: true }).decode(value);
		assert(text.trim() && !text.includes("\0"), invalid);
		if (format === "json" || format === "role-passwords") assert(object(json(text)), invalid);
		if (format === "pem") assert(/^-----BEGIN [A-Z0-9 ]+-----\r?\n/u.test(text) && /\r?\n-----END [A-Z0-9 ]+-----\s*$/u.test(text), invalid);
		return { path, value, text, format };
	});
}

function validateFiles({ spec, initialization }: Profile, contents: unknown) {
	return registeredFiles(spec.files, contents).map(({ path, value, text, format }) => [path, format === "role-passwords"
		? postgresInitialization(text, initialization, spec.installationId, spec.namespace)
		: value] as const);
}

// Compare all original bytes before any deployment transformation. No material, derived password or digest is returned.
export function matchesP3MaterialReadback(files: Descriptor["files"], contents: unknown, readback: Record<string, string>) {
	return registeredFiles(files, contents).every(({ path, value }) =>
		Object.hasOwn(readback, path) && readback[path] === createHash("sha256").update(value).digest("hex"));
}

// This is the original protected projection. Never parse issuer assertions
// from the text credential, a Job, environment variables or Secret metadata.
const trialReference = "material/relay-key";
const trialComparison = "material/.initial-trial";
const trialDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
function trialBytes(materials: string) {
	const file = join(materials, trialReference);
	assert(realpathSync(file) === file && lstatSync(file).nlink === 1, invalid);
	return privateBytesSync(file);
}

// The issuer supplies opaque comparison references. Neither a raw account
// identifier nor a decision to admit a Turn belongs in the projection.
type TrialIssue = {
	reference: typeof trialReference; configurationVersion: string; materialVersion: string;
	clusterUid: string; namespaceUid: string; installationId: string;
	modelId: string; modelOptionId: string; runtimeConfigVersion: string; reasoningLevel: string;
	templateId: string; purpose: string; subject: string;
	payer: string; keyVersion: string; keySha256: string; validFrom: number; expiresAt: number;
};
// The temporary identities only exist after the original issuance. The
// receiver must bind that issuance to the actual intent at admission.
type TrialTurn = Readonly<{
	intentSha256: string; principalId: string; agentId: string; executionId: string;
}>;
type TrialBinding = {
	issued?: Readonly<TrialIssue>;
	// Only the original receiver that enforces revocation at acceptance
	// can own this handoff. A snapshot (even one just read) cannot.
	receiver?: {
		admit(turn: TrialTurn, deliver: (live: TrialIssue & TrialTurn & { revoked: boolean }) => void): void;
	};
};

type TrialMaterial = TrialBinding & {
	readKey(): string;
	nativeOnly?: true;
	// A single named operation keeps its existing binding. An install
	// needs the whole original scope, including repeated entries. Each
	// receiver belongs to its own issuance, not to the shared directory.
	scope?: readonly TrialBinding[];
};

function trialKey(bytes: Buffer) {
	const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
	assert(/^[\x21-\x7e]{32,4096}$/u.test(value), invalid);
	return value;
}

// One original for the protected reference, committed before the probe.
// The issuer's subject, paying Key account and actual Key version stay
// opaque. Do not fill missing facts from the slot, model Job or Key.
function trialScope(raw: Buffer, expected: string) {
	assert(raw.length <= maxFile && createHash("sha256").update(raw).digest("hex") === expected, invalid);
	const record = json(raw);
	const { templates, subject, payer, keyVersion, keySha256, configurationVersion, materialVersion,
		clusterUid, namespaceUid, installationId } = record;
	const common = { reference: trialReference, configurationVersion, materialVersion, clusterUid, namespaceUid,
		installationId, purpose: "isolated-template-validation", subject, payer, keyVersion, keySha256 } as const;
	assert(raw.equals(Buffer.from(JSON.stringify(record))) &&
		isDeepStrictEqual(record, { schemaVersion: 1, transport: "native", ...common, templates }) &&
		[subject, payer, keyVersion, keySha256].every(trialDigest) &&
		[configurationVersion, materialVersion, clusterUid, namespaceUid, installationId].every(id => typeof id === "string" && uuid.test(id)), invalid);
	const remaining = new Set(["codex", "claude", "opencode", "pi"]);
	assert(Array.isArray(templates) && templates.length === remaining.size, invalid);
	return templates.map(({ templateId, modelId, modelOptionId, runtimeConfigVersion, reasoningLevel, validFrom, expiresAt }, i) => {
		const selection = { templateId, modelId, modelOptionId, runtimeConfigVersion, reasoningLevel, validFrom, expiresAt };
		assert(remaining.delete(templateId) && isDeepStrictEqual(templates[i], selection) &&
			[modelId, modelOptionId, runtimeConfigVersion, reasoningLevel].every(value =>
				typeof value === "string" && value && value === value.trim()) &&
			Number.isSafeInteger(validFrom) && Number.isSafeInteger(expiresAt) && validFrom < expiresAt, invalid);
		return { issued: { ...common, ...selection } };
	});
}

function checkTrialSource(target: Profile, configurationVersion: string | undefined, encoded: unknown,
	staged: ReturnType<typeof validateFiles>) {
	const raw = bytes(encoded);
	const { spec, clusterUid } = target;
	assert(spec.initialTrialSha256 && spec.namespaceUid && configurationVersion, invalid);
	const scope = trialScope(raw, spec.initialTrialSha256);
	const { issued } = scope[0]!;
	assert(issued.configurationVersion === configurationVersion && issued.materialVersion === spec.version &&
		issued.namespaceUid === spec.namespaceUid && issued.clusterUid === clusterUid &&
		issued.installationId === spec.installationId, invalid);
	const relay = staged.find(([path]) => path === trialReference);
	assert(relay && createHash("sha256").update(trialKey(relay[1])).digest("hex") === issued.keySha256, invalid);
	return { raw, scope, sha256: spec.initialTrialSha256 };
}

function matchesTrialSelection(issued: TrialIssue, settings: any) {
	const expected = settings.templates?.[issued.templateId];
	return expected && expected.transport === undefined && expected.modelId === issued.modelId &&
		expected.modelOptionId === issued.modelOptionId && expected.reasoningLevel === issued.reasoningLevel &&
		expected.runtimeConfigVersion === issued.runtimeConfigVersion;
}

// Compare the original installation only. Never project a credential, admit a
// new turn or derive a current window from the historical issuance.
export async function matchesInstalledP3MaterialBinding(pkg: PreviewConfigurationPackageV1, expected: unknown, contents: unknown) {
	const target = await packageRegistration(pkg);
	if (!target.spec.initialTrialSha256) return isDeepStrictEqual(binding(target), expected);
	assert(object(expected), invalid);
	const { initialTrial, ...registered } = expected;
	if (!isDeepStrictEqual(binding(target), registered)) return false;
	const original = registeredFiles(target.spec.files, contents).map(({ path, value }) => [path, value] as const);
	const { scope } = checkTrialSource(target, pkg.version, initialTrial, original);
	const settings = json(bytes(pkg.files["environments/p3/template-preflight.json"]));
	return settings?.schemaVersion === 1 && scope.every(({ issued }) => matchesTrialSelection(issued, settings));
}

// One projection, before the dispatch parser is installed. Only compare
// the already checked issuer response; no credential or receiver escapes.
const projectedTrials = new WeakMap<object, Pick<ReturnType<typeof checkTrialSource>, "scope" | "sha256">>();
export function checkProjectedTrial(window: object, sha256: string, settings: any) {
	const projected = projectedTrials.get(window);
	const unavailable = "PREVIEW_MODEL_AUTHORIZATION_UNAVAILABLE";
	assert(projected?.sha256 === sha256 && settings?.schemaVersion === 1, unavailable);
	const now = Date.now();
	for (const { issued } of projected.scope) {
		assert(matchesTrialSelection(issued, settings) && issued.validFrom <= now && now < issued.expiresAt, unavailable);
	}
}

export function readInitialTrialMaterial(directory: string, expected?: string): TrialMaterial {
	const readKey = () => trialKey(trialBytes(directory));
	if (!expected) return { readKey };
	const file = join(directory, trialComparison);
	assert(realpathSync(file) === file && lstatSync(file).nlink === 1, invalid);
	// No live receiver is encoded here. It must independently recognize the
	// actual intent and enforce current use on each original model request.
	return { readKey, nativeOnly: true, scope: trialScope(privateBytesSync(file), expected) };
}

export async function projectPreviewDeployMaterials(slot: PreviewInstallationSlot, env: NodeJS.ProcessEnv, kube: Kube, original?: object) {
	try {
		const writer = hostedWriter(env);
		const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8"));
		const privateCommit = env.PREVIEW_PRIVATE_SHA;
		assert(inputs?.command === "deploy" && previewSlot(inputs.slot) === previewSlot(slot.id) && privateCommit && commit.test(privateCommit), invalid);
		const target = await profile(slot);
		if (!target) return;
		if (slot.id === "p3" && lstatSync(join(slot.laneRoot, "environments", "p3", "configuration-version.json"), { throwIfNoEntry: false })) {
			const versionPath = join(slot.laneRoot, "environments", "p3", "configuration-version.json");
			const version = JSON.parse(readFileSync(versionPath, "utf8"));
			assert(version?.schemaVersion === 1 && version.slot === "p3" && version.sourceSha === privateCommit && typeof version.version === "string", invalid);
		}
		verifyCluster(target, kube);
		const secret = source(target, kube);
		const registration = json(bytes(secret.data["binding.json"]));
		const { initialRegistry, initialTrial, ...registered } = registration;
		assert(isDeepStrictEqual(registered, binding(target)) &&
			(initialRegistry === undefined || (slot.id === "p3" && object(initialRegistry))) &&
			(target.spec.initialTrialSha256 ? initialRegistry && typeof initialTrial === "string" : initialTrial === undefined), invalid);
		const staged = validateFiles(target, json(bytes(secret.data["material.json"])));
		let comparison: ReturnType<typeof initialRegistryComparison> | undefined;
		let trial: ReturnType<typeof checkTrialSource> | undefined;
		if (original) {
			assert(target.node, invalid);
			const { path, name } = target.node;
			const { namespace, namespaceUid, installationId, version } = target.spec;
			const clusterUid = target.clusterUid;
			const installationSha256 = networkPolicySpecSha256V1({ sourceCommit: p3Application, namespace, namespaceUid, clusterUid, installationId });
			const supplied = staged.find(([file]) => file === path)?.[1];
			assert(supplied, invalid);
			if ("check" in original) {
				const { takeInitialRegistryRead } = await import("./preview-deployment-inputs.ts");
				const match = takeInitialRegistryRead(original);
				const origin = await match(initialRegistry, writer, registered, name);
				comparison = protectedRegistryComparison(origin, name, supplied, { ...writer, installationSha256 });
				if (initialTrial !== undefined)
					trial = checkTrialSource(target, env.PREVIEW_CONFIGURATION_VERSION, initialTrial, staged);
			} else {
				assert(!initialRegistry, invalid);
				comparison = initialRegistryComparison(original,
					{ name, clusterUid, namespaceUid, installationId, version }, supplied, { ...writer, installationSha256 });
			}
		}
		const assertCurrent = (initialRelayFile?: string) => {
			try {
				assert(env.PREVIEW_PRIVATE_SHA === privateCommit && isDeepStrictEqual(hostedWriter(env), writer), invalid);
				const live = source(target, kube);
				assert(live.metadata.uid === secret.metadata.uid && live.metadata.resourceVersion === secret.metadata.resourceVersion, invalid);
				if (trial || initialRelayFile !== undefined) assert(live.data["binding.json"] === secret.data["binding.json"] &&
					live.data["material.json"] === secret.data["material.json"], invalid);
				if (initialRelayFile !== undefined) {
					const relay = staged.find(([path]) => path === trialReference);
					assert(slot.id === "p3" && target.spec.namespaceUid && relay &&
						initialRelayFile === join(target.materials, trialReference) &&
						trialBytes(target.materials).equals(relay[1]), invalid);
					// Compare the exact files above. Only after finding an issuance
					// compare the credential the runner would send, without reopening it.
					return {
						get keySha256() {
							return createHash("sha256").update(trialKey(relay[1])).digest("hex");
						},
					};
				}
			} catch { throw new Error(invalid); }
		};
		assertCurrent();
		for (const [path, value] of staged) {
			const file = join(target.materials, path);
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
			assert(realpathSync(dirname(file)) === dirname(file), invalid);
			writeFileSync(file, value, { flag: "wx", mode: 0o600 });
		}
		// A private comparison, not an extra deployable item. It cannot be
		// supplied via a Job, a runtime mount or a public configuration file.
		if (trial && original) {
			writeFileSync(join(target.materials, trialComparison), trial.raw, { flag: "wx", mode: 0o600 });
			projectedTrials.set(original, { scope: trial.scope, sha256: trial.sha256 });
		}
		// The two business GETs use the same staged bytes, with no file
		// reread or additional call to the control-source freshness guard.
		if (comparison) return Object.freeze(Object.assign(assertCurrent, { initialRegistry: comparison }));
		return assertCurrent;
	} catch { throw new Error(invalid); }
}

function readerPermission(target: Profile, kube: Kube) {
	const name = target.name + "-reader";
	const metadata = { name, namespace: control, annotations: { [marker]: target.spec.slot } };
	const apiVersion = rbacGroup + "/v1";
	const resources = [
		{ apiVersion, kind: "Role", metadata, rules: [{ apiGroups: [""], resources: ["secrets"], resourceNames: [target.name], verbs: ["get"] }] },
		{ apiVersion, kind: "RoleBinding", metadata, roleRef: { apiGroup: rbacGroup, kind: "Role", name },
			subjects: [{ apiGroup: rbacGroup, kind: "User", name: previewDeploymentPrincipal }] },
	];
	const exists = (expected: typeof resources[number]) => {
		const raw = kube(["get", expected.kind.toLowerCase(), name, "-n", control, "--ignore-not-found", "-o", "json"]);
		if (!raw) return false;
		const live = JSON.parse(raw);
		const { metadata: meta, ...rest } = live;
		assert(meta?.name === name && meta.namespace === control && !meta.deletionTimestamp && meta.annotations?.[marker] === target.spec.slot &&
			isDeepStrictEqual({ ...rest, metadata }, expected), invalid);
		return true;
	};
	for (const expected of resources) exists(expected);
	return () => {
		for (const expected of resources) {
			if (!exists(expected)) kube(["create", "-f", "-", "-o", "name"], JSON.stringify(expected));
			assert(exists(expected), invalid);
		}
	};
}

type Approved = (path: string) => Buffer;
type VerifiedSource = { kube: Kube; value: PreviewConfigurationPackageV1; source: PreviewConfigurationSnapshot; initial?: ReturnType<typeof initialInstaller> };
const verifiedSources = new WeakMap<Approved, VerifiedSource | null>();

// The installer originals bind the selection. Even matching digests do
// not attest the current registry rights or a holder's protection decision.
type Acquisition = {
	draft: PreviewConfigurationPackageV1; scope: P3Scope; directory: string; inboxFile: string;
	descriptor: Buffer; configDigest: () => string;
	session: { plan: Buffer; planSha256: string }; agent: { plan: Buffer; planSha256: string };
};

function initialInstaller(kube: Kube, binding: PreviewConfigurationBindingV1, input: Acquisition) {
	const { scope, configDigest, directory, inboxFile } = input;
	const intake = bindInitialNodeIntake(scope);
	const sessionPlanSha256 = input.session.planSha256;
	const agentPlanSha256 = input.agent.planSha256;
	const window = reviewedP3Window(scope);
	const value = parsePreviewConfigurationPackage(structuredClone(input.draft));
	checkInitialPackage(value, scope);
	assert(scope.action === "acquire" && !binding.namespaceUid && binding.installationId === value.installationId &&
		binding.version !== value.version && !Object.hasOwn(value.files, initialEvidenceFile), invalid);
	const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
	const descriptor = parsePreviewInputDescriptor(json(input.descriptor), "p3")?.descriptor;
	const digest = hash(input.descriptor);
	const client = configDigest();
	assert(descriptor && /^[a-f0-9]{64}$/u.test(client), invalid);
	const { clusterUid } = initialProbeSource(value);
	const plans = [input.session, input.agent].map(({ plan, planSha256 }, i) => {
		assert(hash(plan) === planSha256, invalid);
		const original = json(plan);
		const request = original.request;
		assert(Object.keys(original).length === 9 && original.predecessor === null && isDeepStrictEqual(original.resources, [null, null]) &&
			typeof original.definitions === "string" && /^[a-f0-9]{64}$/u.test(original.definitions) &&
			original.descriptorDigest === digest && original.kubeconfigDigest === client && original.clusterUid === clusterUid &&
			uuid.test(original.nonce) && commit.test(request.executorSha) && isDeepStrictEqual(request, {
				slot: "p3", executorSha: request.executorSha, sourceSha: p3Application, privateSha: binding.sourceSha,
				namespaceUid: value.namespaceUid, installationId: binding.installationId, branch: "main",
				prepareAttempt: "51381248649/1", configurationVersion: binding.version, ...(i ? { admission: "agent" } : {}),
			}), invalid);
		return original;
	});
	assert(plans[0].nonce !== plans[1].nonce && /^[a-f0-9]{64}$/u.test(plans[0].privateSource) &&
		plans[0].privateSource === plans[1].privateSource, invalid);
	const check = () => {
		window.check();
		assert(configDigest() === client, invalid);
	};
	// The plans fix the expected principal. Only the native answer on this
	// client identifies the current installer. Never repeat an unanswered POST.
	check();
	const review = json(kube(["create", "--raw", "/apis/authentication.k8s.io/v1/selfsubjectreviews", "-f", "-"],
		JSON.stringify({ apiVersion: "authentication.k8s.io/v1", kind: "SelfSubjectReview" })));
	const { username, groups } = review.status?.userInfo ?? {};
	assert(review.apiVersion === "authentication.k8s.io/v1" && review.kind === "SelfSubjectReview" &&
		typeof username === "string" && username && username.length <= 256 && username === username.trim() &&
		!/^(github:|system:serviceaccount:|system:anonymous$)/u.test(username) && hash(username) === descriptor.installerSha256 &&
		Array.isArray(groups) && groups.length && groups.every(group => typeof group === "string" && group && group === group.trim()) &&
		hash(JSON.stringify([...groups].sort())) === descriptor.installerGroupsSha256, invalid);
	check();
	return { check, value, scope, directory, inboxFile, intake, sessionPlanSha256, agentPlanSha256, verifySource(uid: string) {
		check();
		assert(hash(JSON.stringify([uid, binding])) === plans[0].privateSource, invalid);
	} };
}

// The protected installer supplies only the selected node item. Render the
// pinned application template, never a caller-supplied chart or manifest.
async function nodeDocuments(name: string, namespace: string, content: Buffer) {
	const { previewChartDocuments } = await import("./preview-chart.ts");
	const work = mkdtempSync(join(tmpdir(), "preview-initial-chart-"));
	try {
		const chart = "deploy/ack/chart";
		const archive = execFileSync("git", ["--no-replace-objects", "-C", join(import.meta.dirname, "../.."),
			"-c", "core.commitGraph=false", "-c", "core.fsmonitor=false", "archive", p3Application, chart],
			{ env: { ...probeGitEnvironment }, timeout: 30_000, stdio: "pipe", maxBuffer: 8 * 1024 * 1024 });
		execFileSync("tar", ["-xf", "-", "-C", work], { input: archive, stdio: "pipe", timeout: 30_000 });
		const node = { type: "kubernetes.io/dockerconfigjson", data: { ".dockerconfigjson": content.toString("base64") } };
		const manifest = execFileSync("helm", ["template", "agent-infra", join(work, chart), "--namespace", namespace,
			"--show-only", "templates/chart-secrets.yaml", "-f", "-"], {
			input: JSON.stringify({ chartSecrets: { enabled: true, items: { [name]: node } } }),
			env: { PATH: process.env.PATH, HOME: work }, timeout: 30_000, stdio: "pipe", encoding: "utf8",
		});
		const documents = previewChartDocuments(manifest, namespace);
		assert(documents.length === 1 && isDeepStrictEqual(documents[0]?.data, node.data), invalid);
		return documents;
	} finally { rmSync(work, { recursive: true, force: true }); }
}

// The old source and reviewed draft determine the item and operation
// before any material is accepted. The source revision is only for CAS.
async function selectInitialNode(verified: VerifiedSource, offer: unknown) {
	const { value: old, source } = verified;
	const { check, scope, value, directory } = verified.initial!;
	const { reviewId, executorSha } = scope;
	check();
	const { uid, resourceVersion } = source.metadata!;
	assert(uid && resourceVersion && /^[1-9]\d{0,30}$/u.test(resourceVersion) && source.data && !Object.hasOwn(source.data, initialRegistryKey), invalid);
	const { verifyInitialRegistryDraft } = await import("./preview-registry-bootstrap.ts");
	const { pull } = initialProbeSource(value);
	verifyInitialRegistryDraft(value, pull.probePullSecret);
	const target = await packageRegistration(value);
	const { spec, node, clusterUid } = target;
	assert(node && node.name === pull.probePullSecret && spec.namespaceUid, invalid);
	// Resolve the reference independently on the old, verified source. The
	// new UID and versions belong to the reviewed draft, never to that archive.
	const { parseAcceptanceInputJson } = await import("./acceptance-source.ts");
	const previous = (path: string) => parseAcceptanceInputJson(
		new TextDecoder("utf8", { fatal: true }).decode(bytes(old.files[path])),
	) as Record<string, any>;
	const lane = previous("environments/p3/lane.json");
	const registration = previous("environments/p3/deploy-materials.json");
	const { items } = previous(".secrets/p3/secrets.json");
	const entries = Object.values<Record<string, any>>(items);
	const key = ".dockerconfigjson";
	const type = "kubernetes.io/dockerconfigjson";
	const prefix = lane.images.pullPrefix;
	assert(lane.cluster.kubeSystemUid === clusterUid && lane.images.pullSecret === node.name &&
		typeof prefix === "string" && !prefix.split("/").some(part => part === "." || part === "..") &&
		prefix + p3ProbePath === pull.probeImage && items[node.name].type === type && items[node.name].keep !== false &&
		isDeepStrictEqual(items[node.name].keys, { [key]: node.path }) &&
		entries.filter(item => item.type === type || Object.hasOwn(item.keys, key)).length === 1 &&
		entries.flatMap(item => Object.values(item.keys)).filter(path => path === node.path).length === 1 &&
		registration.schemaVersion === 1 && registration.slot === old.slot && registration.namespace === old.namespace &&
		registration.installationId === old.installationId && !Object.hasOwn(registration, "namespaceUid") &&
		typeof registration.version === "string" && uuid.test(registration.version) && registration.files[node.path] === spec.files[node.path], invalid);
	// Check the same projection as the initial network render, but keep the
	// reviewed bytes (including placement tokens) in the operation identity.
	const { validatePreviewCapacity } = await import("./preview-material.ts");
	const raw = new TextDecoder("utf8", { fatal: true }).decode(bytes(value.files[".secrets/p3/config/worker/session-capacity.json"]));
	const capacity = JSON.parse(projectPreviewPlacementTokens(raw, {
		AGENT_INFRA_SOURCE_SHA: p3Application, AGENT_INFRA_CLUSTER_UID: clusterUid,
		AGENT_INFRA_NAMESPACE: value.namespace, AGENT_INFRA_NAMESPACE_UID: spec.namespaceUid,
		AGENT_INFRA_INSTALLATION_ID: value.installationId,
	}));
	validatePreviewCapacity(capacity, json(bytes(value.files["environments/p3/template-preflight.json"])));
	const previousVersion = old.version;
	const operation = initialRegistryOperation(value, uid, reviewId, executorSha, previousVersion);
	check();
	// Inspect only the offered key, never a getter, proxy or material value.
	// An interrupted attempt vetoes a new intake; absence is not permission.
	if (offer !== undefined) {
		assert(!isProxy(offer) && object(offer) && Object.getPrototypeOf(offer) === Object.prototype &&
			isDeepStrictEqual(Reflect.ownKeys(offer), [node.path]), invalid);
		const property = Object.getOwnPropertyDescriptor(offer, node.path);
		assert(property?.enumerable && Object.hasOwn(property, "value"), invalid);
	}
	const journal = lstatSync(directory);
	assert(realpathSync(directory) === directory && journal.isDirectory() && journal.uid === process.getuid?.() && !(journal.mode & 0o077) &&
		!lstatSync(join(directory, "initial-registry.started"), { throwIfNoEntry: false }) &&
		!lstatSync(join(directory, "initial-registry.created"), { throwIfNoEntry: false }), invalid);
	return { operation, clusterUid, namespaceUid: spec.namespaceUid, spec, node, uid, previousVersion, reviewId, executorSha, image: pull.probeImage };
}

async function provisionInitialNode(verified: VerifiedSource, selection: Awaited<ReturnType<typeof selectInitialNode>>, offer: unknown) {
	const { kube, value: old, source } = verified;
	const { check: verify, directory, inboxFile, intake, value, sessionPlanSha256, agentPlanSha256 } = verified.initial!;
	const { operation, clusterUid, namespaceUid, spec, node, uid, previousVersion, reviewId, executorSha, image } = selection;
	// The ordinary in-memory supply cannot take the place of the original
	// single-item delivery. All lookups precede the only open of that item.
	assert(offer === undefined && typeof inboxFile === "string" && isAbsolute(inboxFile), invalid);
	const { parseAcceptanceInputJson } = await import("./acceptance-source.ts");
	const { itemSha256, check, checkGrant } = intake({
		operation, clusterUid, namespace: spec.namespace, namespaceUid, installationId: spec.installationId,
		configurationVersion: value.version, materialVersion: spec.version, sessionPlanSha256, agentPlanSha256,
		name: node.name, path: node.path, key: ".dockerconfigjson", image,
	}, inboxFile, verify);
	const stat = protectedPackagePath(inboxFile);
	assert((stat.mode & 0o777) === 0o600 && stat.size <= maxBundle, invalid);
	checkGrant();
	const raw = privateBytesSync(inboxFile, stat);
	check();
	const input = parseAcceptanceInputJson(new TextDecoder("utf8", { fatal: true }).decode(raw));
	const [item] = registeredFiles({ [node.path]: spec.files[node.path]! }, input);
	assert(item && createHash("sha256").update(item.value).digest("hex") === itemSha256, invalid);
	// The pinned bytes must also be usable by the same registry selection
	// as verifyPreviewPullImages. Never rewrite the original projection.
	const config = parseAcceptanceInputJson(item.text);
	const host = image.split("/")[0]!;
	assert(object(config) && object(config.auths) && isDeepStrictEqual(Object.keys(config.auths), [host]), invalid);
	const login = config.auths[host];
	assert(object(login) && (login.auth !== undefined
		? typeof login.auth === "string" && /^[^\s\p{Cc}]+$/u.test(login.auth)
		: typeof login.username === "string" && login.username && typeof login.password === "string" && login.password), invalid);
	check();
	const documents = await nodeDocuments(node.name, spec.namespace, item.value);
	check();
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]) === clusterUid, invalid);
	check();
	const space = json(kube(["get", "namespace", spec.namespace, "-o", "json"]));
	const meta = space.metadata;
	const key = "agent-infra.agora.io/";
	const prefix = key + "p3-";
	assert(space.apiVersion === "v1" && space.kind === "Namespace" && meta.name === spec.namespace && meta.uid === namespaceUid &&
		!meta.deletionTimestamp && meta.labels[key + "bootstrap-id"] === spec.installationId && meta.labels[key + "preview-status"] === "initializing" &&
		meta.annotations[prefix + "created-attempt"] === "51381248649/1" && meta.annotations[prefix + "prepared-source"] === p3Application &&
		meta.annotations[prefix + "created-branch-sha256"] === p3Branch && meta.annotations[prefix + "previous-uid"] === "" &&
		!meta.annotations[prefix + "bootstrap-attempt"] && !meta.annotations[prefix + "destroy-uid"] && meta.finalizers.includes(prefix + "bootstrap"), invalid);
	check();
	// Each conditional update returns the only admissible revision for the next
	// step. A conflict or missing answer leaves the original prefix in place.
	let current = source;
	const replace = (record: object) => {
		const data = { ...current.data, [initialRegistryKey]: Buffer.from(JSON.stringify(record)).toString("base64") };
		const payload = JSON.stringify({ ...current, data });
		checkGrant();
		const result = json(kube(["replace", "-f", "-", "-o", "json"], payload));
		const meta = result.metadata;
		assert(result.apiVersion === "v1" && result.kind === "Secret" && result.type === "Opaque" &&
			meta?.name === previewConfigurationSourceName && meta.namespace === control && meta.uid === uid && !meta.deletionTimestamp &&
			meta.annotations?.[previewConfigurationMarker] === old.installationId && typeof meta.resourceVersion === "string" &&
			/^[1-9]\d{0,30}$/u.test(meta.resourceVersion) && meta.resourceVersion !== current.metadata!.resourceVersion && isDeepStrictEqual(result.data, data), invalid);
		current = result;
		check();
	};
	createInitialRegistrySecret(directory, { name: node.name, operation, installationId: spec.installationId,
		namespaceUid, clusterUid, version: spec.version }, documents, (args, input) => {
			checkGrant();
			return kube(args, input);
		}, () => replace({ operation }),
		(receipt, supplied) => replace({ reviewId, executorSha, previousVersion, operation, receipt, supplied }));
}

export async function provisionPreviewDeployMaterials(slot: PreviewInstallationSlot, privateCommit: string, input: unknown, kube: Kube, approved?: Approved) {
	return provision(slot, privateCommit, { input }, kube, approved);
}

type Supply = { input: unknown } | { read: () => unknown } | { acquire: true };

async function provision(slot: PreviewInstallationSlot, privateCommit: string, supply: Supply, kube: Kube, approved?: Approved) {
	try {
		assert(commit.test(privateCommit), invalid);
		const verified = approved && verifiedSources.get(approved);
		assert(verified !== null, invalid);
		// Only p3 registers its archive reader. Other slots use a Git reader.
		if (slot.id === "p3") assert(verified, invalid);
		if (verified) assert(slot.id === "p3" && verified.kube === kube && verified.value.sourceSha === privateCommit, invalid);
		if (verified && !verified.value.namespaceUid) {
			// A prepared archive is not a sealed supply. In particular, an
			// unexpanded archive or a pending reservation cannot fall back to
			// opening the ordinary inbox.
			verifiedSources.set(approved!, null);
			assert(verified.initial && !("read" in supply), invalid);
			const offer = "input" in supply ? supply.input : undefined;
			const selection = await selectInitialNode(verified, offer);
			return await provisionInitialNode(verified, selection, offer);
		}
		assert(!("acquire" in supply), invalid);
		const read = "read" in supply ? supply.read : supply.input === undefined ? undefined : () => supply.input;
		assert(read, invalid);
		const target = await profile(slot, true, approved);
		assert(target, invalid);
		verifyCluster(target, kube);
		const encodedOrigin = verified?.source.data?.[initialRegistryKey];
		const expected: ReturnType<typeof binding> & { initialRegistry?: object; initialTrial?: string } = binding(target);
		// The initial transfer and later comparisons may only use an existing
		// reader. A concurrent deletion is not permission to repair it.
		const existingReader: Kube = args => {
			assert(args[0] === "get", invalid);
			const response = kube(args);
			assert(response, invalid);
			return response;
		};
		if (verified && encodedOrigin === undefined && !verified.value.files[initialEvidenceFile]) {
			// A pinned package without the initial transfer can only compare
			// an unchanged registration, even after both proposals disappear.
			const checkReader = readerPermission(target, existingReader);
			const prior = source(target, kube);
			assert(isDeepStrictEqual(json(bytes(prior.data["binding.json"])), expected), invalid);
			const input = await read();
			validateFiles(target, input);
			assert(isDeepStrictEqual(json(bytes(prior.data["material.json"])), input), invalid);
			checkReader();
			return;
		}
		let origin: ReturnType<typeof initialRegistryOrigin> | undefined;
		if (verified) {
			const { value, source } = verified;
			const { uid, resourceVersion } = source.metadata!;
			// A proposal's package and current RV cannot stand in for the
			// original installation archive and publication receipt.
			assert(!value.files[previewOrdinaryDiffPath] && !value.files["environments/p3/operator/paseo-stdio-candidate.json"], invalid);
			assert(encodedOrigin && uid && resourceVersion && /^[1-9]\d{0,30}$/u.test(resourceVersion) && value.files[initialEvidenceFile] && target.node, invalid);
			origin = initialRegistryOrigin(value, uid, encodedOrigin);
			expected.initialRegistry = { source: { uid, resourceVersion }, encoded: encodedOrigin };
		}
		// Only the UID-bound initial transfer may carry the issuer's one
		// comparison beside the unchanged file map. Never read it in acquire.
		const delivery = await read();
		const pinned = target.spec.initialTrialSha256;
		if (pinned) {
			assert(verified && origin && object(delivery) && typeof delivery.initialTrial === "string" &&
				isDeepStrictEqual(delivery, { files: delivery.files, initialTrial: delivery.initialTrial }), invalid);
			expected.initialTrial = delivery.initialTrial;
		}
		const input = pinned ? (delivery as { files: unknown }).files : delivery;
		const staged = validateFiles(target, input);
		if (pinned) checkTrialSource(target, verified?.value.version, expected.initialTrial, staged);
		if (origin) {
			const supplied = staged.find(([file]) => file === target.node!.path)?.[1];
			assert(supplied && suppliedInitialRegistry(origin.operation, origin.receipt, supplied) === origin.supplied, invalid);
		}
		const grantReader = readerPermission(target, expected.initialRegistry ? existingReader : kube);
		const before = source(target, kube, !expected.initialRegistry);
		if (before) {
			const old = json(bytes(before.data["binding.json"]));
			assert(old?.slot === target.spec.slot && old.namespace === target.spec.namespace && uuid.test(old.version), invalid);
			if (verified && Object.hasOwn(old, "initialRegistry")) assert(old.version === target.spec.version, invalid);
			if (expected.initialRegistry) assert(old.schemaVersion === 1 && old.clusterUid === target.clusterUid &&
				old.installationId === target.spec.installationId && (!Object.hasOwn(old, "namespaceUid") ||
					old.namespaceUid === target.spec.namespaceUid), invalid);
			if (old.version === target.spec.version) {
				assert(isDeepStrictEqual(old, expected) && isDeepStrictEqual(json(bytes(before.data["material.json"])), input), invalid);
				grantReader();
				return;
			}
		}
		const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
		const replacement = { apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: {
			name: target.name, namespace: control, annotations: { [marker]: target.spec.slot },
			...(before ? { uid: before.metadata.uid, resourceVersion: before.metadata.resourceVersion } : {}),
		}, data: { "binding.json": encoded(expected), "material.json": encoded(input) } };
		kube([before ? "replace" : "create", "-f", "-", "-o", "name"], JSON.stringify(replacement));
		const saved = source(target, kube);
		assert((!before || saved.metadata.uid === before.metadata.uid) &&
			(!expected.initialRegistry || saved.metadata.resourceVersion !== before.metadata.resourceVersion) &&
			isDeepStrictEqual(json(bytes(saved.data["binding.json"])), expected) && isDeepStrictEqual(json(bytes(saved.data["material.json"])), input), invalid);
		grantReader();
	} catch { throw new Error(invalid); }
}

export function approvedPreviewConfig(slot: PreviewSlot, laneRoot: string, privateCommit: string, historicalRevoke = false, kube?: Kube, acquisition?: Acquisition) {
	assert(commit.test(privateCommit) && (!acquisition || (slot === "p3" && !historicalRevoke)), invalid);
	if (slot === "p3") {
		const archivePath = join(realpathSync(laneRoot), previewConfigurationArchivePath);
		const info = lstatSync(archivePath);
		assert(kube && realpathSync(archivePath) === archivePath && info.isFile() && info.nlink === 1 &&
			info.uid === process.getuid?.() && (info.mode & 0o077) === 0, invalid);
		const archiveBytes = readFileSync(archivePath);
		const archive = readConfigurationArchive(archiveBytes);
		assert(archive.package.sourceSha === privateCommit, invalid);
		const approved = (path: string) => {
			assert(readFileSync(archivePath).equals(archiveBytes), invalid);
			const encoded = archive.package.files[path];
			assert(encoded, invalid);
			return Buffer.from(encoded, "base64");
		};
		try {
			const initial = acquisition && initialInstaller(kube, archive.binding, acquisition);
			verifyPreviewConfigurationSource(kube, archive.binding, historicalRevoke, source => {
				initial?.verifySource(source.metadata!.uid!);
				verifiedSources.set(approved, Object.freeze({ kube, source, value: archive.package, initial }));
			});
		} catch { throw new Error(invalid); }
		return approved;
	}
	const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", "-C", laneRoot, ...args], {
		encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	const root = git("rev-parse", "--show-toplevel");
	assert(join(root, "agent-infra") === realpathSync(laneRoot) && git("rev-parse", "HEAD") === privateCommit &&
		["ssh://git@git.agoralab.co/ai/helm.git", "git@git.agoralab.co:ai/helm.git"].includes(git("remote", "get-url", "origin")) &&
		!git("status", "--porcelain", "--untracked-files=all", "--", join(laneRoot, "environments", slot), join(laneRoot, ".secrets", slot)), invalid);
	const canonical = "ssh://git@git.agoralab.co/ai/helm.git";
	const published = execFileSync("git", ["ls-remote", "--exit-code", canonical, "refs/heads/main"], {
		cwd: tmpdir(), encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
		timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	const tip = /^([a-f0-9]{40})\trefs\/heads\/main$/u.exec(published)?.[1];
	assert(tip, invalid);
	if (historicalRevoke) git("merge-base", "--is-ancestor", privateCommit, tip);
	else assert(tip === privateCommit, invalid);
	return (path: string) => {
		const name = `${privateCommit}:agent-infra/${path}`;
		assert(git("cat-file", "-t", name) === "blob", invalid);
		return execFileSync("git", ["--no-replace-objects", "-C", laneRoot, "cat-file", "blob", name], {
			timeout: 15_000, maxBuffer: maxBundle, stdio: ["ignore", "pipe", "pipe"],
		});
	};
}

// Continue provision p3 with the same descriptor, the two ECI install
// directories and approved plan digests, and the installer's private journal.
// These locate originals only. Do not open the pending delivery as metadata.
async function installerOriginals(args: string[], kubeconfig: string, inboxFile: string): Promise<Acquisition> {
	const [descriptor, session, sessionSha, agent, agentSha, directory] = args;
	const env = process.env;
	const path = env.ACK_P3_INITIAL_PACKAGE;
	const executor = env.ACK_P3_EXECUTOR_SHA;
	assert(args.length === 6 && descriptor && session && sessionSha && agent && agentSha && directory &&
		!env.CI && !env.GITHUB_ACTIONS && !env.GITHUB_WORKFLOW_REF && !env.KUBERNETES_SERVICE_HOST &&
		env.ACK_NAMESPACE === "agent-infra-preview-p3" && env.ACK_PREVIEW_EXTERNAL_AGENT_ADMISSION === "p3" &&
		!env.ACK_RENDERED_MANIFEST_FILE && !env.ACK_BOOTSTRAP_INPUTS_FILE && !env.ACK_ATOMIC_PEER_MANIFEST_FILE &&
		path && executor && commit.test(executor) && new Set([path, descriptor, inboxFile]).size === 3, invalid);
	const scope = currentP3Scope(executor, "acquire");
	const window = reviewedP3Window(scope);
	const ack = join(realpathSync(homedir()), ".local/state/agent-infra/ack");
	for (const folder of [ack, session, agent, directory]) {
		const stat = lstatSync(folder);
		assert(isAbsolute(folder) && realpathSync(folder) === folder && stat.isDirectory() && folder !== dirname(inboxFile) &&
			stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700, invalid);
	}
	const clients = readdirSync(ack).filter(name => /\.(?:config|kubeconfig)$/u.test(name));
	assert(clients.length === 1 && join(ack, clients[0]!) === kubeconfig, invalid);
	const read = (file: string) => {
		window.check();
		const stat = file === path || file === descriptor ? protectedPackagePath(file) : lstatSync(file);
		if (file !== path) assert(realpathSync(file) === file && stat.nlink === 1 && (stat.mode & 0o777) === 0o600, invalid);
		// Only the draft uses the larger limit already checked by protectedPackagePath.
		const content = privateBytesSync(file, stat, file === path ? stat.size : undefined);
		window.check();
		return content;
	};
	const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
	const raw = read(path);
	assert(hash(raw) === env.ACK_P3_DRAFT_SHA256, invalid);
	const { parseAcceptanceInputJson } = await import("./acceptance-source.ts");
	const draft = parsePreviewConfigurationPackage(parseAcceptanceInputJson(new TextDecoder("utf8", { fatal: true }).decode(raw)));
	const { pull } = initialProbeSource(draft);
	assert(pull.probeImage === env.NP_PROBE_IMAGE && pull.probePullSecret === env.NP_PROBE_PULL_SECRET, invalid);
	const seen = new Set<string>();
	const original = (folder: string, planSha256: string, resources: readonly string[]) => {
		const plan = read(join(folder, "session-eci-plan.json"));
		assert(hash(plan) === planSha256, invalid);
		// initialInstaller verifies the request and family on the same bytes.
		// The four policy receipts identify the installation, not a pull grant.
		for (const resource of resources) {
			const receipt = read(join(folder, resource + ".uid"));
			const { uid } = json(receipt);
			assert(typeof uid === "string" && uuid.test(uid) && !seen.has(uid) &&
				receipt.equals(Buffer.from(JSON.stringify({ planId: planSha256, uid }) + "\n")), invalid);
			seen.add(uid);
		}
		return { plan, planSha256 };
	};
	return { draft, scope, directory, inboxFile, descriptor: read(descriptor), configDigest: () => hash(read(kubeconfig)),
		session: original(session, sessionSha, ["mutatingadmissionpolicies", "mutatingadmissionpolicybindings"]),
		agent: original(agent, agentSha, agentAdmissionResources) };
}

if (import.meta.main) {
	try {
		const [operation, id, laneRoot, privateCommit, inboxFile, ...originals] = process.argv.slice(2);
		const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
		assert((!originals.length || id === "p3") && operation === "provision" && id && laneRoot && isAbsolute(laneRoot) &&
			privateCommit && commit.test(privateCommit) && kubeconfig && isAbsolute(kubeconfig) && inboxFile && isAbsolute(inboxFile), invalid);
		const slot = previewSlot(id);
		const inbox = realpathSync(join(homedir(), ".local/state/agent-infra/private/inbox"));
		const directory = lstatSync(inbox);
		assert(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0, invalid);
		const file = lstatSync(inboxFile, { throwIfNoEntry: false });
		const path = relative(inbox, inboxFile);
		assert(path && !path.startsWith(".." + sep) && !isAbsolute(path) && dirname(inboxFile) === inbox && join(inbox, path) === inboxFile, invalid);
		if (file) assert(realpathSync(inboxFile) === inboxFile && file.isFile() && file.nlink === 1 &&
			file.uid === process.getuid?.() && (file.mode & 0o077) === 0 && file.size <= maxBundle, invalid);
		else assert(originals.length, invalid);
		const kube = (args: string[], input?: string) => execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args], {
			input, encoding: "utf8", timeout: 25_000, maxBuffer: 2 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		const acquisition = originals.length ? await installerOriginals(originals, kubeconfig, inboxFile) : undefined;
		const approved = approvedPreviewConfig(slot, laneRoot, privateCommit, false, kube, acquisition);
		const target = { id: slot, laneRoot, kubeconfig };
		const read = async () => json(await privateBytes(inboxFile));
		if (acquisition) await provision(target, privateCommit, { acquire: true }, kube, approved);
		else if (slot === "p3") await provision(target, privateCommit, { read }, kube, approved);
		else await provisionPreviewDeployMaterials(target, privateCommit, await read(), kube, approved);
		console.log("PREVIEW_DEPLOY_MATERIAL_PROVISIONED");
	} catch {
		console.error(invalid);
		process.exitCode = 1;
	}
}
