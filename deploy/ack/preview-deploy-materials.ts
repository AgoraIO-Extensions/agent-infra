import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { databaseInitialization, previewDatabaseInitializationScript } from "./database-initialization.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput } from "./preview-render-values.ts";
import { privateBytes, privateBytesSync } from "./private-input.ts";
import { hostedWriter, previewDeploymentPrincipal } from "./preview-slot-writer.ts";
import { previewSlot, type PreviewSlot } from "./preview-slot.ts";
import { previewConfigurationArchivePath, readConfigurationArchive, verifyPreviewConfigurationSource, type PreviewConfigurationPackageV1 } from "./preview-configuration-package.ts";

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
type Descriptor = { schemaVersion: 1; slot: PreviewSlot; namespace: string; installationId: string; namespaceUid?: string; version: string; files: Record<string, Format> };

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
	assert(object(spec) && Object.keys(spec).every(key => ["schemaVersion", "slot", "namespace", "installationId", "namespaceUid", "version", "files"].includes(key)) &&
		spec.schemaVersion === 1 && spec.slot === id && spec.namespace === lane.namespace && typeof spec.installationId === "string" && uuid.test(spec.installationId) &&
		identity.schemaVersion === 1 && identity.environment === id && identity.namespace === lane.namespace && identity.installationId === spec.installationId &&
		spec.namespaceUid === identity.namespaceUid && (spec.namespaceUid === undefined || typeof spec.namespaceUid === "string" && uuid.test(spec.namespaceUid)) &&
		typeof spec.version === "string" && uuid.test(spec.version) && object(spec.files) && Object.keys(spec.files).length > 0 && Object.keys(spec.files).length <= 64, invalid);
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
	})).digest("hex");
	return { spec, initialization, configSha256, clusterUid: lane.cluster.kubeSystemUid as string, name: id + "-deploy-material-source" };
}

type Profile = Awaited<ReturnType<typeof materialRegistration>>;

function binding({ spec, configSha256, clusterUid }: Profile) {
	const { schemaVersion, slot, namespace, installationId, namespaceUid, version } = spec;
	return { schemaVersion, slot, namespace, installationId, ...(namespaceUid ? { namespaceUid } : {}), version, configSha256, clusterUid };
}

// Recompute the original binding from the package in memory. Never project files or repair the reader.
export async function matchesP3MaterialBinding(pkg: PreviewConfigurationPackageV1, expected: unknown) {
	const configuration = async (path: string) => bytes(pkg.files["environments/p3/" + path]);
	const material = async (path: string) => bytes(pkg.files[".secrets/p3/" + path]);
	const target = await materialRegistration("p3", json(await configuration("lane.json")), configuration, material,
		path => Object.hasOwn(pkg.files, ".secrets/p3/" + path));
	return isDeepStrictEqual(binding(target), expected);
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
function trialBytes(materials: string) {
	const file = join(materials, trialReference);
	assert(realpathSync(file) === file && lstatSync(file).nlink === 1, invalid);
	return privateBytesSync(file);
}

// Private, in-process facts only. The issuing principal and the authority
// enforcing revocation at acceptance must refer to the same issuance. The
// ephemeral Grant reference/version and a snapshot of this Secret cannot
// supply either fact. Never persist or forward these records to a child.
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
type TrialMaterial = {
	readKey(): string;
	issued?: Readonly<TrialIssue>;
	// Only the original receiver that enforces revocation at acceptance
	// can own this handoff. A snapshot (even one just read) cannot.
	receiver?: {
		admit(turn: TrialTurn, deliver: (live: TrialIssue & TrialTurn & { revoked: boolean }) => void): void;
	};
};

export function readInitialTrialMaterial(directory: string): TrialMaterial {
	// The two-key source has the selected credential but no authoritative
	// issuance / receiver. Do not even open it in the runner without both.
	return {
		readKey() {
			const value = new TextDecoder("utf-8", { fatal: true }).decode(trialBytes(directory)).trim();
			assert(/^[\x21-\x7e]{32,4096}$/u.test(value), invalid);
			return value;
		},
	};
}

export async function projectPreviewDeployMaterials(slot: PreviewInstallationSlot, env: NodeJS.ProcessEnv, kube: Kube) {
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
		assert(isDeepStrictEqual(json(bytes(secret.data["binding.json"])), binding(target)), invalid);
		const staged = validateFiles(target, json(bytes(secret.data["material.json"])));
		const assertCurrent = (initialRelayFile?: string) => {
			try {
				assert(env.PREVIEW_PRIVATE_SHA === privateCommit && isDeepStrictEqual(hostedWriter(env), writer), invalid);
				const live = source(target, kube);
				assert(live.metadata.uid === secret.metadata.uid && live.metadata.resourceVersion === secret.metadata.resourceVersion, invalid);
				if (initialRelayFile !== undefined) {
					const relay = staged.find(([path]) => path === trialReference);
					assert(slot.id === "p3" && target.spec.namespaceUid && relay &&
						initialRelayFile === join(target.materials, trialReference) &&
						live.data["binding.json"] === secret.data["binding.json"] &&
						live.data["material.json"] === secret.data["material.json"] &&
						trialBytes(target.materials).equals(relay[1]), invalid);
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

export async function provisionPreviewDeployMaterials(slot: PreviewInstallationSlot, privateCommit: string, input: unknown, kube: Kube, approved?: (path: string) => Buffer) {
	try {
		assert(commit.test(privateCommit), invalid);
		const target = await profile(slot, true, approved);
		assert(target, invalid);
		verifyCluster(target, kube);
		validateFiles(target, input);
		const expected = binding(target);
		const grantReader = readerPermission(target, kube);
		const before = source(target, kube, true);
		if (before) {
			const old = json(bytes(before.data["binding.json"]));
			assert(old?.slot === target.spec.slot && old.namespace === target.spec.namespace && uuid.test(old.version), invalid);
			if (old.version === target.spec.version) {
				assert(isDeepStrictEqual(old, expected) && isDeepStrictEqual(json(bytes(before.data["material.json"])), input), invalid);
				grantReader();
				return;
			}
		}
		const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
		const object = { apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: {
			name: target.name, namespace: control, annotations: { [marker]: target.spec.slot },
			...(before ? { uid: before.metadata.uid, resourceVersion: before.metadata.resourceVersion } : {}),
		}, data: { "binding.json": encoded(expected), "material.json": encoded(input) } };
		kube([before ? "replace" : "create", "-f", "-", "-o", "name"], JSON.stringify(object));
		const saved = source(target, kube);
		assert((!before || saved.metadata.uid === before.metadata.uid) &&
			isDeepStrictEqual(json(bytes(saved.data["binding.json"])), expected) && isDeepStrictEqual(json(bytes(saved.data["material.json"])), input), invalid);
		grantReader();
	} catch { throw new Error(invalid); }
}

export function approvedPreviewConfig(slot: PreviewSlot, laneRoot: string, privateCommit: string, historicalRevoke = false, kube?: Kube) {
	assert(commit.test(privateCommit), invalid);
	if (slot === "p3") {
		const archivePath = join(realpathSync(laneRoot), previewConfigurationArchivePath);
		const info = lstatSync(archivePath);
		assert(kube && realpathSync(archivePath) === archivePath && info.isFile() && info.nlink === 1 &&
			info.uid === process.getuid?.() && (info.mode & 0o077) === 0, invalid);
		const archiveBytes = readFileSync(archivePath);
		const archive = readConfigurationArchive(archiveBytes);
		assert(archive.package.sourceSha === privateCommit, invalid);
		verifyPreviewConfigurationSource(kube, archive.binding, historicalRevoke);
		return (path: string) => {
			assert(readFileSync(archivePath).equals(archiveBytes), invalid);
			const encoded = archive.package.files[path];
			assert(encoded, invalid);
			return Buffer.from(encoded, "base64");
		};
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

if (import.meta.main) {
	try {
		const [operation, id, laneRoot, privateCommit, inboxFile] = process.argv.slice(2);
		const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
		assert(process.argv.length === 7 && operation === "provision" && id && laneRoot && isAbsolute(laneRoot) && privateCommit && kubeconfig && isAbsolute(kubeconfig) && inboxFile && isAbsolute(inboxFile), invalid);
		const slot = previewSlot(id);
		const inbox = realpathSync(join(homedir(), ".local/state/agent-infra/private/inbox"));
		const directory = lstatSync(inbox);
		assert(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0, invalid);
		const file = lstatSync(inboxFile);
		const path = relative(inbox, inboxFile);
		assert(path && !path.startsWith(".." + sep) && !isAbsolute(path) && dirname(inboxFile) === inbox && realpathSync(inboxFile) === inboxFile &&
			file.isFile() && file.nlink === 1 && file.uid === process.getuid?.() && (file.mode & 0o077) === 0 && file.size <= maxBundle, invalid);
		const kube = (args: string[], input?: string) => execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args], {
			input, encoding: "utf8", timeout: 25_000, maxBuffer: 2 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		const approved = approvedPreviewConfig(slot, laneRoot, privateCommit, false, kube);
		await provisionPreviewDeployMaterials({ id: slot, laneRoot, kubeconfig }, privateCommit, json(await privateBytes(inboxFile)), kube, approved);
		console.log("PREVIEW_DEPLOY_MATERIAL_PROVISIONED");
	} catch {
		console.error(invalid);
		process.exitCode = 1;
	}
}
