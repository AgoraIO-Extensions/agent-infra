// One-off production operations run by `production-ops.yml` on the in-cluster deploy runner with the
// production Environment's OIDC identity (deploy/ack/PRODUCTION-DEPLOY.md「生产运维任务」).
//
//   node deploy/ack/production-ops.ts publication-identity
//   node deploy/ack/production-ops.ts read-log <deploy-log-<run>-<attempt>-<plan|apply>> <recipient SPKI DER base64>
//
// `publication-identity` adds the deployment-level standing publication identity to the existing authority Secret
// when it is missing or no longer valid; keys are generated in memory and never printed. `read-log` copies one
// protected deploy log, encrypted to the dispatcher's public key, into $RUNNER_TEMP/production-ops/ for upload.
import { constants, createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inClusterKubernetesServer, kubernetesOidcToken, kubernetesRunnerCaFile } from "./github-oidc-credential.ts";

const namespace = "agent-infra";
const authoritySecret = "agent-infra-template-publication-authority";
const authorityKey = "publications.json";
const logNamespaces = ["agent-infra-deploy-logs", "agent-infra-deployer"];
const reference = /^[A-Za-z0-9._~:-]{1,128}$/u;

class OpsError extends Error {}

type Kube = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;

function kubeClient(token: string, ca: Buffer): Kube {
	return (method, path, body) => new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const req = request(new URL(path, inClusterKubernetesServer), {
			method, ca, timeout: 30_000,
			headers: { authorization: `Bearer ${token}`, accept: "application/json",
				...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) },
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json: any;
				try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
				resolve({ status: res.statusCode ?? 0, json });
			});
		});
		req.on("timeout", () => req.destroy(new Error("Kubernetes API request timed out")));
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

const key = (value: unknown) => {
	if (typeof value !== "string") return false;
	const bytes = Buffer.from(value, "base64");
	return bytes.length >= 32 && bytes.length <= 128 && bytes.toString("base64") === value;
};

/** Mirrors the read-only check in PRODUCTION-DEPLOY.md「部署级常设发布身份」. */
export function validStandingIdentity(d: any, now = Date.now()): boolean {
	if (!d || typeof d !== "object") return false;
	const r = d.completedStatusReader ?? {};
	return ["deploymentRef", "principalRef", "issuer", "keyVersion", "authorizationRevision"].every((k) => typeof d[k] === "string" && reference.test(d[k])) &&
		key(d.keyBase64) && Date.parse(d.expiresAt) > now + 30 * 86_400_000 &&
		["principalRef", "issuer", "keyVersion"].every((k) => typeof r[k] === "string" && reference.test(r[k])) &&
		key(r.keyBase64) && Date.parse(r.expiresAt) > now + 30 * 86_400_000 && r.principalRef !== d.principalRef && r.keyBase64 !== d.keyBase64 &&
		(d.revokedPublicationIds === undefined || Array.isArray(d.revokedPublicationIds));
}

/** Builds a fresh standing identity for the installation all existing rows are bound to. */
export function standingIdentity(doc: any, now = new Date(), random = randomBytes) {
	if (doc?.schemaVersion !== 1 || !Array.isArray(doc.publications)) throw new OpsError("PRODUCTION_OPS_AUTHORITY_INVALID");
	const refs = new Set(doc.publications.map((row: any) => row?.binding?.deploymentRef));
	if (doc.deployment?.deploymentRef !== undefined) refs.add(doc.deployment.deploymentRef);
	const [deploymentRef] = [...refs];
	if (refs.size !== 1 || typeof deploymentRef !== "string" || !reference.test(deploymentRef))
		throw new OpsError("PRODUCTION_OPS_DEPLOYMENT_REF_AMBIGUOUS");
	const issuers = new Set(doc.publications.map((row: any) => row?.issuer).filter((value: unknown) => typeof value === "string" && reference.test(value)));
	const issuer = issuers.size === 1 ? [...issuers][0] as string : "agent-infra-deployment";
	const stamp = now.toISOString().slice(0, 10).replaceAll("-", "");
	const expiresAt = new Date(now.getTime() + 365 * 86_400_000).toISOString();
	return {
		deploymentRef,
		principalRef: "agent-infra-deployment-publisher",
		issuer,
		keyVersion: `deployment-${stamp}`,
		keyBase64: random(32).toString("base64"),
		authorizationRevision: `deployment-${stamp}`,
		expiresAt,
		completedStatusReader: {
			principalRef: "agent-infra-deployment-status-reader",
			issuer,
			keyVersion: `deployment-reader-${stamp}`,
			keyBase64: random(32).toString("base64"),
			expiresAt,
		},
		...(Array.isArray(doc.deployment?.revokedPublicationIds) ? { revokedPublicationIds: doc.deployment.revokedPublicationIds } : {}),
	};
}

async function publicationIdentity(kube: Kube) {
	const path = `/api/v1/namespaces/${namespace}/secrets/${authoritySecret}`;
	const current = await kube("GET", path);
	if (current.status !== 200) throw new OpsError(`PRODUCTION_OPS_AUTHORITY_UNREADABLE (HTTP ${current.status})`);
	const encoded = current.json?.data?.[authorityKey];
	if (typeof encoded !== "string") throw new OpsError("PRODUCTION_OPS_AUTHORITY_INVALID");
	let doc: any;
	try { doc = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); } catch { throw new OpsError("PRODUCTION_OPS_AUTHORITY_INVALID"); }
	console.log(`authority rows: ${Array.isArray(doc.publications) ? doc.publications.length : "invalid"}`);
	if (validStandingIdentity(doc.deployment)) {
		console.log("deployment publication identity: ok (already provisioned, unchanged)");
		return;
	}
	const next = { ...doc, deployment: standingIdentity(doc) };
	const body = { ...current.json, data: { ...current.json.data, [authorityKey]: Buffer.from(JSON.stringify(next)).toString("base64") } };
	// The resourceVersion in the body makes the replace conditional on the object just read.
	const written = await kube("PUT", path, body);
	if (written.status !== 200) throw new OpsError(`PRODUCTION_OPS_AUTHORITY_WRITE_FAILED (HTTP ${written.status})`);
	const readback = await kube("GET", path);
	const stored = JSON.parse(Buffer.from(readback.json?.data?.[authorityKey] ?? "", "base64").toString("utf8") || "null");
	if (readback.status !== 200 || !validStandingIdentity(stored?.deployment) ||
		JSON.stringify(stored.publications) !== JSON.stringify(doc.publications))
		throw new OpsError("PRODUCTION_OPS_AUTHORITY_READBACK_FAILED");
	console.log(`deployment publication identity: ok (provisioned for ${stored.deployment.deploymentRef}, expires ${stored.deployment.expiresAt})`);
}

/** Hybrid encryption: AES-256-GCM content key wrapped with RSA-OAEP-SHA256 for the dispatcher's key. */
export function sealForRecipient(plain: Buffer, recipientDerBase64: string) {
	const recipient = createPublicKey({ key: Buffer.from(recipientDerBase64, "base64"), format: "der", type: "spki" });
	const contentKey = randomBytes(32);
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", contentKey, iv);
	const data = Buffer.concat([cipher.update(plain), cipher.final()]);
	return {
		schemaVersion: 1,
		key: publicEncrypt({ key: recipient, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, contentKey).toString("base64"),
		iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"),
	};
}

async function readLog(kube: Kube, name: string, recipient: string) {
	if (!/^deploy-log-\d{1,20}-\d{1,4}-(plan|apply)$/u.test(name)) throw new OpsError("PRODUCTION_OPS_LOG_NAME_INVALID");
	if (!/^[A-Za-z0-9+/=]{100,2000}$/u.test(recipient)) throw new OpsError("PRODUCTION_OPS_RECIPIENT_INVALID");
	for (const logNamespace of logNamespaces) {
		const found = await kube("GET", `/api/v1/namespaces/${logNamespace}/secrets/${name}`);
		if (found.status === 404) continue;
		if (found.status !== 200) throw new OpsError(`PRODUCTION_OPS_LOG_UNREADABLE (HTTP ${found.status})`);
		const data = found.json?.data ?? {};
		const files = Object.fromEntries(Object.entries(data).map(([field, value]) => [field, String(value)]));
		const sealed = sealForRecipient(Buffer.from(JSON.stringify(files)), recipient);
		const dir = join(process.env.RUNNER_TEMP ?? "/tmp", "production-ops");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, `${name}.sealed.json`), JSON.stringify(sealed), { mode: 0o600 });
		console.log(`sealed ${logNamespace}/${name}: fields ${Object.keys(files).join(", ")}`);
		return;
	}
	throw new OpsError("PRODUCTION_OPS_LOG_NOT_FOUND");
}

async function main(argv: string[]) {
	const [task, ...args] = argv;
	const audience = process.env.KUBERNETES_OIDC_AUDIENCE ?? "";
	const kube = kubeClient(await kubernetesOidcToken(audience), readFileSync(process.env.KUBERNETES_CA_FILE || kubernetesRunnerCaFile));
	const review = await kube("POST", "/apis/authentication.k8s.io/v1/selfsubjectreviews",
		{ apiVersion: "authentication.k8s.io/v1", kind: "SelfSubjectReview" });
	console.log(`identity: ${review.json?.status?.userInfo?.username ?? `unknown (HTTP ${review.status})`}`);
	if (task === "publication-identity") return publicationIdentity(kube);
	if (task === "read-log") return readLog(kube, args[0] ?? "", args[1] ?? "");
	throw new OpsError("usage: production-ops.ts publication-identity | read-log <name> <recipient>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((error) => {
		// Fixed codes only; Kubernetes response bodies can carry Secret data.
		console.error(error instanceof OpsError ? error.message : `PRODUCTION_OPS_FAILED: ${(error as Error)?.name ?? "error"}`);
		process.exitCode = 1;
	});
}
