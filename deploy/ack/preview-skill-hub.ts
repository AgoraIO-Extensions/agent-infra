import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import type { PreviewSlot } from "./preview-slot.ts";

export const previewSkillHubInvalid = "PREVIEW_SKILL_HUB_INPUT_INVALID";
export const skillPolicyFile = "skill-admission-policy.json";
export const skillPolicyPath = "config/worker/" + skillPolicyFile;
export const skillPublicKeyFile = "skill-signer-public.pem";
export const skillPublicKeyPath = "material/" + skillPublicKeyFile;
export const skillPrivateKeyPath = "material/skill-signer.pem";
export const skillMount = "/var/run/agent-infra/skill-hub";
export const skillStoreEndpoint = "http://agent-infra-minio:9000";
export const skillReservedRolePaths = ["api", "worker"].flatMap(role =>
	[skillPolicyFile, skillPublicKeyFile, "skill-signer.pem", "signer-private.pem", "access-key-id", "secret-access-key"]
		.map(name => "config/" + role + "/" + name)).filter(path => path !== skillPolicyPath);

const secretName = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u;
const secretKey = /^[A-Za-z0-9._-]+$/u;
const storagePath = /^material\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
const agentVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

type Store = { secretName: string; accessKeyKey: string; secretKeyKey: string; bucket: string };
type Settings = { agentVersion: string; store: Store };
type Items = Record<string, { type?: string; keys: Record<string, string> }>;

export function previewSkillHubSettings(slot: PreviewSlot, [first, second]: any[]): Settings | undefined {
	if (slot !== "p3") return;
	const a = first?.skillHub;
	const b = second?.skillHub;
	assert(a?.previewMaterials === undefined && b?.previewMaterials === undefined, previewSkillHubInvalid);
	const enabled = b?.enabled ?? a?.enabled;
	if (enabled === undefined || enabled === false) return;
	assert(enabled === true && (a?.enabled === undefined || b?.enabled === undefined) &&
		(first?.agentVersion === undefined || second?.agentVersion === undefined) &&
		!a?.scannerImage && !b?.scannerImage, previewSkillHubInvalid);
	const agentVersion = second?.agentVersion ?? first?.agentVersion;
	const storageA = a?.objectStorage;
	const storageB = b?.objectStorage;
	assert(typeof agentVersion === "string" && agentVersionPattern.test(agentVersion) &&
		!(storageA && storageB && Object.keys(storageA).some(key => Object.hasOwn(storageB, key))), previewSkillHubInvalid);
	const storage = { secretName: "agent-infra-skill-store", accessKeyKey: "accessKeyId", secretKeyKey: "secretAccessKey",
		bucket: "agent-infra-skill-packages", ...storageA, ...storageB };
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
	assert([access, secret].every(path => typeof path === "string" && storagePath.test(path) && formats[path] === "text") &&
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
