import { spawnSync } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isPreviewSlot, previewNamespace } from "./preview-slot.ts";

type Fields = Record<string, string>;
type Secret = {
	apiVersion: "v1";
	kind: "Secret";
	metadata: { name: string; namespace: string; uid?: string; resourceVersion?: string; annotations?: Fields; deletionTimestamp?: string };
	type: string;
	data?: Fields;
};
type Target = { name: string; host: string; issuer: string };
type Material = { data: Fields; annotations: Fields };

const tlsType = "kubernetes.io/tls";
const backupKey = "certificate.json";
const marker = "agent-infra.agora.io/certificate-backup";

class CertificateError extends Error {}

/** Raw Kubernetes errors can contain submitted Secret data. Only static errors leave this process. */
function kubectl(env: NodeJS.ProcessEnv, args: string[], input?: Secret): string {
	const kubeconfig = env.AGENT_INFRA_KUBECONFIG;
	if (!kubeconfig) throw Error("missing kubeconfig");
	const command = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args], {
		env, input: input && JSON.stringify(input), encoding: "utf8", timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
	});
	if (command.status !== 0) throw new CertificateError("KUBERNETES_REQUEST_FAILED");
	return command.stdout.trim();
}

function getSecret(env: NodeJS.ProcessEnv, namespace: string, name: string, optional = false): Secret | undefined {
	const output = kubectl(env, ["-n", namespace, "get", "secret", name, ...(optional ? ["--ignore-not-found"] : []), "-o", "json"]);
	if (!output && optional) return undefined;
	const object = JSON.parse(output) as Secret;
	if (object.kind !== "Secret" || object.metadata.name !== name || object.metadata.namespace !== namespace ||
		!object.metadata.uid || !object.metadata.resourceVersion || object.metadata.deletionTimestamp) throw Error("invalid Secret identity");
	return object;
}

function parseChain(base64: string): X509Certificate[] {
	const pem = Buffer.from(base64, "base64").toString("utf8").trim();
	const blocks = pem.split(/(?<=-----END CERTIFICATE-----)\s*(?=-----BEGIN CERTIFICATE-----)/u);
	return blocks.map(block => {
		if (!/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/u.test(block))
			throw new CertificateError("INVALID_CERTIFICATE_CHAIN");
		return new X509Certificate(block);
	});
}

function validateMaterial(material: Material, target: Target): Material {
	const { data, annotations } = material;
	const values = Object.entries(data);
	if (values.some(([name, value]) => !["tls.crt", "tls.key", "ca.crt"].includes(name) ||
		typeof value !== "string" || !value || Buffer.from(value, "base64").toString("base64") !== value))
		throw Error("invalid TLS data");
	const [certificate] = parseChain(data["tls.crt"]!);
	if (data["ca.crt"]) parseChain(data["ca.crt"]);
	const key = createPrivateKey(Buffer.from(data["tls.key"]!, "base64"));
	// The single-slot ingress must never borrow a wildcard or a shared certificate from another lane.
	// An expired but correctly bound pair must be visible to cert-manager so renewal can proceed.
	if (!certificate || certificate.subjectAltName !== "DNS:" + target.host || !certificate.checkPrivateKey(key) ||
		Date.parse(certificate.validFrom) > Date.now()) throw new CertificateError("INVALID_TLS_BINDING");
	if (annotations["cert-manager.io/certificate-name"] !== target.name ||
		annotations["cert-manager.io/issuer-name"] !== target.issuer ||
		annotations["cert-manager.io/issuer-kind"] !== "ClusterIssuer" ||
		annotations["cert-manager.io/issuer-group"] !== "cert-manager.io") throw new CertificateError("INVALID_ISSUER_BINDING");
	if (Object.keys(annotations).some(name => !name.startsWith("cert-manager.io/"))) throw Error("invalid annotations");
	return { data, annotations };
}

function materialOf(secret: Secret, target: Target): Material {
	if (secret.type !== tlsType || !secret.data) throw Error("invalid TLS Secret");
	const annotations = Object.fromEntries(Object.entries(secret.metadata.annotations ?? {})
		.filter(([name]) => name.startsWith("cert-manager.io/")));
	return validateMaterial({ data: secret.data, annotations }, target);
}

export function runPreviewCertificate(args: string[], env: NodeJS.ProcessEnv, beforeRestoreCreate?: () => void) {
	const [action = "", slot, namespace, file, sourceNamespaceUid] = args;
	if (!["check", "save", "save-fresh", "resume", "restore"].includes(action) || !isPreviewSlot(slot) || namespace !== previewNamespace(slot) || !file ||
		(!["check", "restore"].includes(action) && !sourceNamespaceUid))
		throw Error("invalid preview target");
	const values = JSON.parse(readFileSync(file, "utf8"));
	const ingress = values.ingress;
	const cert = values.certificates?.[0];
	const dnsName = /^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/u;
	if (values.certificates?.length !== 1 || cert?.name !== ingress?.tlsSecret || cert?.secretName !== cert?.name ||
		!isDeepStrictEqual(cert?.dnsNames, [ingress?.host]) ||
		![cert.name, cert.clusterIssuer, ingress.host].every(v => typeof v === "string" && dnsName.test(v))) throw Error("invalid certificate values");
	const target: Target = { name: cert.name, host: ingress.host, issuer: cert.clusterIssuer };
	const { name: backupName, namespace: controlNamespace } = values.previewCertificateBackup ?? {};
	if (backupName !== slot + "-certificate-backup" || controlNamespace !== "agent-infra-preview-control")
		throw new CertificateError("INVALID_BACKUP_SLOT");
	const backup = getSecret(env, controlNamespace, backupName, true);
	if (!backup || backup.type !== "Opaque" || backup.metadata.annotations?.[marker] !== slot)
		throw new CertificateError("MISSING_BACKUP_SLOT");
	const receipt = (object: Secret, state: "saved" | "never-issued") => {
		const path = env.AGENT_INFRA_PREVIEW_CERTIFICATE_RECEIPT;
		if (path) writeFileSync(path, JSON.stringify({ uid: object.metadata.uid, resourceVersion: object.metadata.resourceVersion, sourceNamespaceUid, state }), { mode: 0o600 });
	};
	if (Object.keys(backup.data ?? {}).some(key => key !== backupKey)) throw Error("foreign backup data");
	if (action === "check") return;
	const secret = getSecret(env, namespace, target.name, true);
	if (action === "save" || (["resume", "save-fresh"].includes(action) && secret)) {
		if (!secret) throw new CertificateError("MISSING_SOURCE");
		const material = materialOf(secret, target);
		const encoded = Buffer.from(JSON.stringify({ ...material, sourceNamespaceUid })).toString("base64");
		if (backup.data?.[backupKey] !== encoded) {
			kubectl(env, ["replace", "-f", "-", "-o", "name"], { ...backup, data: { [backupKey]: encoded } });
		}
		const stored = getSecret(env, controlNamespace, backupName);
		const current = getSecret(env, namespace, target.name);
		if (stored?.metadata.uid !== backup.metadata.uid || stored?.data?.[backupKey] !== encoded ||
			current?.metadata.uid !== secret.metadata.uid || current?.metadata.resourceVersion !== secret.metadata.resourceVersion)
			throw new CertificateError("SAVE_READBACK_FAILED");
		receipt(stored, "saved");
		return;
	}
	if (secret) {
		// An existing slot can contain a newer, normally renewed certificate. Never roll it back.
		materialOf(secret, target);
		return;
	}
	if (!backup.data?.[backupKey]) {
		if (!Object.keys(backup.data ?? {}).length) {
			if (action === "restore") return;
			if (action === "save-fresh") return receipt(backup, "never-issued");
		}
		throw new CertificateError("MISSING_VERIFIED_BACKUP");
	}
	const archived = JSON.parse(Buffer.from(backup.data[backupKey], "base64").toString("utf8"));
	const material = validateMaterial(archived, target);
	if (action === "save-fresh" && archived.sourceNamespaceUid !== sourceNamespaceUid) {
		if (typeof archived.sourceNamespaceUid !== "string" || !archived.sourceNamespaceUid) throw Error("missing source namespace UID");
		return receipt(backup, "never-issued"); // Keep the verified previous slot's material.
	}
	if (action === "resume" || action === "save-fresh") {
		if (archived.sourceNamespaceUid !== sourceNamespaceUid) throw new CertificateError("SOURCE_NAMESPACE_CHANGED");
		return receipt(backup, "saved");
	}
	beforeRestoreCreate?.();
	kubectl(env, ["create", "-f", "-", "-o", "name"], {
		apiVersion: "v1", kind: "Secret", type: tlsType, data: material.data,
		metadata: { namespace, name: target.name, annotations: material.annotations },
	});
	const restored = getSecret(env, namespace, target.name);
	if (!restored || !isDeepStrictEqual(materialOf(restored, target), material)) throw new CertificateError("RESTORE_READBACK_FAILED");
}

if (import.meta.main) {
	try {
		runPreviewCertificate(process.argv.slice(2), process.env);
	} catch (error) {
		console.error("PREVIEW_CERTIFICATE_" + (error instanceof CertificateError ? error.message : "FAILED"));
		process.exitCode = 1;
	}
}
