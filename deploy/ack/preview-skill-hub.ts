import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import type { PreviewSlot } from "./preview-slot.ts";

export const previewSkillHubInvalid = "PREVIEW_SKILL_HUB_INPUT_INVALID";
export const previewSkillHubIsolationUnavailable = "PREVIEW_SKILL_HUB_ISOLATION_UNAVAILABLE";
export const skillPolicyFile = "skill-admission-policy.json";
export const skillPolicyPath = "config/worker/" + skillPolicyFile;
export const skillPublicKeyFile = "skill-signer-public.pem";
export const skillPublicKeyPath = "material/" + skillPublicKeyFile;
export const skillPrivateKeyPath = "material/skill-signer.pem";
export const skillMount = "/var/run/agent-infra/skill-hub";
export const skillStoreEndpoint = "http://agent-infra-minio:9000";
const roleFiles = [skillPolicyFile, skillPublicKeyFile, "skill-signer.pem", "signer-private.pem", "access-key-id", "secret-access-key"];
export const skillReservedRolePaths = ["api", "worker"].flatMap(role =>
	roleFiles.map(name => "config/" + role + "/" + name)).filter(path => path !== skillPolicyPath);
// These paths have consumers beyond the manifest Secret references.
const otherRoleMaterials = new Set([
	"material/relay-key", "material/encryption-public.json", "material/runtime-grant-public.pem",
	"material/postgres-initialization.sql", "material/object-storage-credentials.json",
	"material/file-signing.pem", "material/file-signing-public.pem", "material/installation.json",
	"material/task-acceptance.json",
]);

const secretName = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u;
const secretKey = /^[A-Za-z0-9._-]+$/u;
const storagePath = /^material\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const agentVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

type Store = { secretName: string; accessKeyKey: string; secretKeyKey: string; bucket: string };
type Settings = { agentVersion: string; store: Store };
type Items = Record<string, { type?: string; keys: Record<string, string> }>;

export function previewSkillHubSettings(slot: PreviewSlot, [slotValues, genericValues, certificate]: any[]): Settings | undefined {
	if (slot !== "p3") return;
	const slotHub = slotValues?.skillHub;
	const genericHub = genericValues?.skillHub;
	assert(!Object.hasOwn(certificate ?? {}, "skillHub") && !Object.hasOwn(certificate ?? {}, "agentVersion"), previewSkillHubInvalid);
	for (const layer of [slotValues, genericValues, certificate]) {
		assert(!Object.hasOwn(layer?.skillHub ?? {}, "previewMaterials") &&
			["api", "worker"].every(role =>
				roleFiles.every(name => !Object.hasOwn(layer?.configuration?.[role] ?? {}, name))), previewSkillHubInvalid);
	}
	const slotStorage = slotHub?.objectStorage;
	const genericStorage = genericHub?.objectStorage;
	assert(!(slotHub && genericHub && Object.keys(slotHub).some(key => key !== "objectStorage" && Object.hasOwn(genericHub, key))) &&
		!(Object.hasOwn(slotValues ?? {}, "agentVersion") && Object.hasOwn(genericValues ?? {}, "agentVersion")) &&
		!(slotStorage && genericStorage && Object.keys(slotStorage).some(key => Object.hasOwn(genericStorage, key))), previewSkillHubInvalid);
	const enabled = genericHub?.enabled ?? slotHub?.enabled;
	if (enabled === undefined || enabled === false) return;
	assert(enabled === true && !slotHub?.scannerImage && !genericHub?.scannerImage, previewSkillHubInvalid);
	const agentVersion = genericValues?.agentVersion ?? slotValues?.agentVersion;
	assert(typeof agentVersion === "string" && agentVersionPattern.test(agentVersion), previewSkillHubInvalid);
	const storage = { secretName: "agent-infra-skill-store", accessKeyKey: "accessKeyId", secretKeyKey: "secretAccessKey",
		bucket: "agent-infra-skill-packages", ...slotStorage, ...genericStorage };
	const { secretName: name, accessKeyKey, secretKeyKey, bucket } = storage;
	assert(storage.enabled === true && !storage.image && typeof name === "string" && secretName.test(name) &&
		typeof accessKeyKey === "string" && secretKey.test(accessKeyKey) &&
		typeof secretKeyKey === "string" && secretKey.test(secretKeyKey) && accessKeyKey !== secretKeyKey &&
		typeof bucket === "string" && /^[a-z0-9][a-z0-9.-]{2,62}$/u.test(bucket), previewSkillHubInvalid);
	return { agentVersion, store: { secretName: name, accessKeyKey, secretKeyKey, bucket } };
}

export function previewSkillHubSignerReference({ store }: Settings, formats: Record<string, string>, items: Items) {
	assert(formats && items && formats[skillPrivateKeyPath] === "pem" &&
		(formats[skillPublicKeyPath] === undefined || formats[skillPublicKeyPath] === "pem") &&
		!Object.hasOwn(formats, skillPolicyPath) &&
		skillReservedRolePaths.every(path => !Object.hasOwn(formats, path)), previewSkillHubInvalid);
	const credentials = items[store.secretName];
	assert(credentials && (credentials.type === undefined || credentials.type === "Opaque") && credentials.keys &&
		Object.keys(credentials.keys).length === 2, previewSkillHubInvalid);
	const access = credentials.keys[store.accessKeyKey];
	const secret = credentials.keys[store.secretKeyKey];
	assert([access, secret].every(path => typeof path === "string" && storagePath.test(path) && !otherRoleMaterials.has(path) && formats[path] === "text") &&
		access !== secret, previewSkillHubInvalid);
	const all = Object.entries(items).flatMap(([name, item]) =>
		Object.entries(item.keys).map(([key, path]) => ({ name, key, path })));
	const signing = all.filter(entry => entry.path === skillPrivateKeyPath);
	assert(signing.length === 1, previewSkillHubInvalid);
	const signer = signing[0]!;
	const signingItem = items[signer.name]!;
	assert(signer.name !== store.secretName && secretName.test(signer.name) && secretKey.test(signer.key) &&
		(signingItem.type === undefined || signingItem.type === "Opaque") && Object.keys(signingItem.keys).length === 1 &&
		all.filter(entry => entry.path === access || entry.path === secret).length === 2 &&
		!all.some(entry => entry.path === skillPolicyPath || skillReservedRolePaths.includes(entry.path)), previewSkillHubInvalid);
	return { name: signer.name, key: signer.key };
}

export function verifyPreviewSkillPolicy(bytes: Buffer) {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		const policy = JSON.parse(text);
		assert(bytes.length <= 8192);
		const { scannerId, policyRevision, maximumReceiptAgeMs, engineVersion, rulesetDigest } = policy;
		assert(Object.keys(policy).sort().join(",") === "engineVersion,maximumReceiptAgeMs,policyRevision,rulesetDigest,scannerId" &&
			[scannerId, policyRevision].every(value => typeof value === "string" && value.trim().length > 0 && !/[\p{C}]/u.test(value) && value.length <= 256) &&
			typeof engineVersion === "string" && /^ClamAV [0-9][^\r\n]{0,255}$/u.test(engineVersion) &&
			typeof rulesetDigest === "string" && /^[a-f0-9]{64}$/u.test(rulesetDigest) &&
			Number.isSafeInteger(maximumReceiptAgeMs) && maximumReceiptAgeMs > 0 && maximumReceiptAgeMs <= 86_400_000);
	} catch { throw new Error(previewSkillHubInvalid); }
}

export function verifyPreviewSkillSigner(publicBytes: Buffer, privateBytes?: Buffer) {
	try {
		assert(publicBytes.length <= 1024 &&
			/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/u.test(publicBytes.toString("utf8")));
		const publicKey = createPublicKey(publicBytes);
		assert(publicKey.asymmetricKeyType === "ed25519");
		if (privateBytes) {
			assert(privateBytes.length <= 1024);
			const signer = createPrivateKey(privateBytes);
			assert(signer.asymmetricKeyType === "ed25519" && createPublicKey(signer).equals(publicKey));
		}
	} catch { throw new Error(previewSkillHubInvalid); }
}
