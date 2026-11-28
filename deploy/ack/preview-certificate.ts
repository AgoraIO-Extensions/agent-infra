import { spawnSync } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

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

const controlNamespace = "agent-infra-preview-control";
const tlsType = "kubernetes.io/tls";
const backupKey = "certificate.json";
const marker = "agent-infra.agora.io/certificate-backup";

/** Raw Kubernetes errors can contain submitted Secret data. Only static errors leave this process. */
function kubectl(args: string[], input?: Secret): string {
	const kubeconfig = process.env.AGENT_INFRA_KUBECONFIG;
	if (!kubeconfig) throw Error("missing kubeconfig");
	const command = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args], {
		input: input && JSON.stringify(input), encoding: "utf8", timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
	});
	if (command.status !== 0) throw Error("Kubernetes request failed");
	return command.stdout.trim();
}

function getSecret(namespace: string, name: string, optional = false): Secret | undefined {
	const output = kubectl(["-n", namespace, "get", "secret", name, ...(optional ? ["--ignore-not-found"] : []), "-o", "json"]);
	if (!output && optional) return undefined;
	const object = JSON.parse(output) as Secret;
	if (object.kind !== "Secret" || object.metadata.name !== name || object.metadata.namespace !== namespace ||
		!object.metadata.uid || !object.metadata.resourceVersion || object.metadata.deletionTimestamp) throw Error("invalid Secret identity");
	return object;
}

function validateMaterial(material: Material, target: Target): Material {
	const { data, annotations } = material;
	const values = Object.entries(data);
	if (values.some(([name, value]) => !["tls.crt", "tls.key", "ca.crt"].includes(name) ||
		typeof value !== "string" || !value || Buffer.from(value, "base64").toString("base64") !== value))
		throw Error("invalid TLS data");
	const certificate = new X509Certificate(Buffer.from(data["tls.crt"]!, "base64"));
	const key = createPrivateKey(Buffer.from(data["tls.key"]!, "base64"));
	const now = Date.now();
	// The single-slot ingress must never borrow a wildcard or a shared certificate from another lane.
	if (certificate.subjectAltName !== "DNS:" + target.host || !certificate.checkPrivateKey(key) ||
		Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) throw Error("invalid TLS binding");
	if (annotations["cert-manager.io/certificate-name"] !== target.name ||
		annotations["cert-manager.io/issuer-name"] !== target.issuer ||
		annotations["cert-manager.io/issuer-kind"] !== "ClusterIssuer" ||
		annotations["cert-manager.io/issuer-group"] !== "cert-manager.io") throw Error("invalid issuer binding");
	if (Object.keys(annotations).some(name => !name.startsWith("cert-manager.io/"))) throw Error("invalid annotations");
	return { data, annotations };
}

function materialOf(secret: Secret, target: Target): Material {
	if (secret.type !== tlsType || !secret.data) throw Error("invalid TLS Secret");
	const annotations = Object.fromEntries(Object.entries(secret.metadata.annotations ?? {})
		.filter(([name]) => name.startsWith("cert-manager.io/")));
	return validateMaterial({ data: secret.data, annotations }, target);
}

function main() {
	const [action, slot, namespace, file] = process.argv.slice(2);
	if ((action !== "save" && action !== "restore") || slot !== "p1" || namespace !== "agent-infra-preview-" + slot || !file)
		throw Error("invalid preview target");
	const values = JSON.parse(readFileSync(file, "utf8"));
	const ingress = values.ingress;
	const cert = values.certificates?.[0];
	const dnsName = /^[a-z0-9](?:[-a-z0-9.]*[a-z0-9])?$/u;
	if (values.certificates?.length !== 1 || cert?.name !== ingress?.tlsSecret || cert?.secretName !== cert?.name ||
		!isDeepStrictEqual(cert?.dnsNames, [ingress?.host]) ||
		![cert.name, cert.clusterIssuer, ingress.host].every(v => typeof v === "string" && dnsName.test(v))) throw Error("invalid certificate values");
	const target: Target = { name: cert.name, host: ingress.host, issuer: cert.clusterIssuer };
	const backupName = slot + "-certificate-backup";
	const backup = getSecret(controlNamespace, backupName);
	if (!backup || backup.type !== "Opaque" || backup.metadata.annotations?.[marker] !== slot)
		throw Error("missing backup slot");
	const secret = getSecret(namespace, target.name, true);

	if (action === "save") {
		if (!secret) throw Error("source certificate missing");
		const material = materialOf(secret, target);
		const encoded = Buffer.from(JSON.stringify(material)).toString("base64");
		if (Object.keys(backup.data ?? {}).some(key => key !== backupKey)) throw Error("foreign backup data");
		if (backup.data?.[backupKey] !== encoded) {
			kubectl(["replace", "-f", "-", "-o", "name"], { ...backup, data: { [backupKey]: encoded } });
		}
		const stored = getSecret(controlNamespace, backupName);
		const current = getSecret(namespace, target.name);
		if (stored?.metadata.uid !== backup.metadata.uid || stored?.data?.[backupKey] !== encoded ||
			current?.metadata.uid !== secret.metadata.uid || current?.metadata.resourceVersion !== secret.metadata.resourceVersion)
			throw Error("backup or source changed");
		return;
	}
	if (secret) {
		// An existing slot can contain a newer, normally renewed certificate. Never roll it back.
		materialOf(secret, target);
		return;
	}
	if (!Object.keys(backup.data ?? {}).length) return; // Pre-provisioned empty backup on first install.
	if (Object.keys(backup.data!).length !== 1 || !backup.data?.[backupKey]) throw Error("invalid backup contents");
	const material = validateMaterial(JSON.parse(Buffer.from(backup.data[backupKey], "base64").toString("utf8")), target);
	kubectl(["create", "-f", "-", "-o", "name"], {
		apiVersion: "v1", kind: "Secret", type: tlsType, data: material.data,
		metadata: { namespace, name: target.name, annotations: material.annotations },
	});
	const restored = getSecret(namespace, target.name);
	if (!restored || !isDeepStrictEqual(materialOf(restored, target), material)) throw Error("restore readback failed");
}

try {
	main();
} catch {
	console.error("PREVIEW_CERTIFICATE_FAILED");
	process.exitCode = 1;
}
