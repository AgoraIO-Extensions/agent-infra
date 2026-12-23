// One-off production operations run by `production-ops.yml` on the in-cluster deploy runner with the
// production Environment's OIDC identity (deploy/ack/PRODUCTION-DEPLOY.md「生产运维任务」).
//
//   node deploy/ack/production-ops.ts publication-identity
//   node deploy/ack/production-ops.ts read-log <deploy-log-<run>-<attempt>-<plan|apply>> <recipient SPKI DER base64>
//   node deploy/ack/production-ops.ts diagnose <recipient SPKI DER base64>
//
// `publication-identity` adds the deployment-level standing publication identity to the existing authority Secret
// when it is missing or no longer valid; keys are generated in memory and never printed. `read-log` copies one
// protected deploy log sealed to the dispatcher's public key; `diagnose` seals the production namespace's Helm revision
// states, workload readiness, warning events and unready Pod logs. Only diagnose prints SEALED lines.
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

type Kube = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any; text: string }>;

function kubeClient(token: string, ca: Buffer): Kube {
	return (method, path, body) => new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const req = request(new URL(path, inClusterKubernetesServer), {
			method, ca, timeout: 30_000,
			headers: { authorization: `Bearer ${token}`, accept: "application/json, */*",
				...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) },
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer) => chunks.push(chunk));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json: any;
				try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
				resolve({ status: res.statusCode ?? 0, json, text });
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
	console.log("PRODUCTION_OPS_PUBLICATION_IDENTITY_READY");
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

/** Prints a sealed payload into the job log in fixed-size lines; only the recipient can open it. */
function emitSealed(label: string, plain: Buffer, recipient: string) {
	if (!/^[A-Za-z0-9+/=]{100,2000}$/u.test(recipient)) throw new OpsError("PRODUCTION_OPS_RECIPIENT_INVALID");
	const sealed = Buffer.from(JSON.stringify(sealForRecipient(plain, recipient))).toString("base64");
	const size = 4000;
	const total = Math.ceil(sealed.length / size);
	for (let index = 0; index < total; index++)
		console.log(`SEALED ${label} ${index + 1}/${total} ${sealed.slice(index * size, (index + 1) * size)}`);
	const dir = join(process.env.RUNNER_TEMP ?? "/tmp", "production-ops");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(join(dir, `${label}.sealed.b64`), sealed, { mode: 0o600 });
}

export async function readLog(kube: Kube, name: string, recipient: string, temp = process.env.RUNNER_TEMP) {
	if (!/^deploy-log-\d{1,20}-\d{1,4}-(plan|apply)$/u.test(name)) throw new OpsError("PRODUCTION_OPS_LOG_NAME_INVALID");
	if (!temp?.startsWith("/")) throw new OpsError("PRODUCTION_OPS_TEMP_REQUIRED");
	if (!/^[A-Za-z0-9+/=]{100,2000}$/u.test(recipient)) throw new OpsError("PRODUCTION_OPS_RECIPIENT_INVALID");
	for (const logNamespace of logNamespaces) {
		const found = await kube("GET", `/api/v1/namespaces/${logNamespace}/secrets/${name}`);
		if (found.status === 404) continue;
		if (found.status !== 200) throw new OpsError(`PRODUCTION_OPS_LOG_UNREADABLE (HTTP ${found.status})`);
		const data = found.json?.data ?? {};
		if (logNamespace === "agent-infra-deployer") {
			const meta = found.json?.metadata;
			if (found.json?.kind !== "Secret" || meta?.name !== name || meta.namespace !== logNamespace ||
				meta.deletionTimestamp || meta.labels?.["agent-infra.agora.io/deploy-log"] !== "true")
				throw new OpsError("PRODUCTION_OPS_LOG_UNREADABLE");
		}
		const files = { "output.log.gz": data["output.log.gz"] };
		if (typeof files["output.log.gz"] !== "string" || !files["output.log.gz"]) throw new OpsError("PRODUCTION_OPS_LOG_EMPTY");
		const envelope = sealForRecipient(Buffer.from(JSON.stringify(files)), recipient);
		const dir = join(temp, "production-ops");
		mkdirSync(dir, { mode: 0o700 });
		writeFileSync(join(dir, `${name}.sealed.b64`), Buffer.from(JSON.stringify(envelope)).toString("base64"),
			{ mode: 0o600, flag: "wx" });
		return;
	}
	throw new OpsError("PRODUCTION_OPS_LOG_NOT_FOUND");
}

/** Helm revision states, workload readiness, warning events and the logs of unready Pods in the production namespace. */
async function diagnose(kube: Kube, recipient: string) {
	const list = async (path: string) => {
		const result = await kube("GET", path);
		if (result.status !== 200) throw new OpsError(`PRODUCTION_OPS_READ_FAILED (HTTP ${result.status}) ${path.split("?")[0]}`);
		return result.json?.items ?? [];
	};
	// Production keeps its Helm history in the workload namespace (helm environments/prod/lane.json); the dedicated
	// namespace only holds the copied history.
	const history: any[] = [];
	for (const historyNamespace of [namespace, "agent-infra-helm-history"])
		history.push(...(await list(`/api/v1/namespaces/${historyNamespace}/secrets?labelSelector=owner%3Dhelm%2Cname%3Dagent-infra`))
			.map((item: any) => ({ namespace: historyNamespace, revision: Number(item.metadata.labels?.version), status: item.metadata.labels?.status,
				created: item.metadata.creationTimestamp, modified: item.metadata.labels?.modifiedAt }))
			.sort((a: any, b: any) => a.revision - b.revision).slice(-8));
	const deployments = (await list(`/apis/apps/v1/namespaces/${namespace}/deployments`)).map((item: any) => ({
		name: item.metadata.name, generation: item.metadata.generation, observed: item.status?.observedGeneration,
		replicas: item.spec?.replicas, ready: item.status?.readyReplicas ?? 0, updated: item.status?.updatedReplicas ?? 0,
		available: item.status?.availableReplicas ?? 0,
		conditions: (item.status?.conditions ?? []).map((c: any) => `${c.type}=${c.status} ${c.reason ?? ""}: ${c.message ?? ""}`),
		images: (item.spec?.template?.spec?.containers ?? []).map((c: any) => `${c.name}=${String(c.image).split("@")[1]?.slice(7, 19) ?? c.image}`),
	}));
	const jobs = (await list(`/apis/batch/v1/namespaces/${namespace}/jobs`)).map((item: any) => ({
		name: item.metadata.name, active: item.status?.active ?? 0, succeeded: item.status?.succeeded ?? 0, failed: item.status?.failed ?? 0,
		conditions: (item.status?.conditions ?? []).map((c: any) => `${c.type}=${c.status} ${c.reason ?? ""}: ${c.message ?? ""}`),
	}));
	const pods = (await list(`/api/v1/namespaces/${namespace}/pods`)).map((item: any) => ({
		name: item.metadata.name, created: item.metadata.creationTimestamp, phase: item.status?.phase,
		owner: item.metadata.ownerReferences?.map((o: any) => `${o.kind}/${o.name}`).join(","),
		conditions: (item.status?.conditions ?? []).filter((c: any) => c.status !== "True").map((c: any) => `${c.type} ${c.reason ?? ""}: ${c.message ?? ""}`),
		containers: [...(item.status?.initContainerStatuses ?? []), ...(item.status?.containerStatuses ?? [])].map((c: any) => ({
			name: c.name, ready: c.ready, restarts: c.restartCount, state: c.state, lastState: c.lastState, image: String(c.image).split("@")[1]?.slice(7, 19),
		})),
	}));
	const unready = pods.filter((p: any) => p.phase !== "Succeeded" && p.containers.some((c: any) => !c.ready || c.restarts > 0));
	console.log(`pods: ${pods.length}, not ready or restarted: ${unready.length}`);
	const events = (await list(`/api/v1/namespaces/${namespace}/events?fieldSelector=type%3DWarning`))
		.map((e: any) => ({ at: e.lastTimestamp ?? e.eventTime ?? e.metadata.creationTimestamp, object: `${e.involvedObject?.kind}/${e.involvedObject?.name}`,
			reason: e.reason, count: e.count, message: String(e.message ?? "").slice(0, 600) }))
		.sort((a: any, b: any) => String(a.at).localeCompare(String(b.at))).slice(-300);
	const logs: Record<string, string> = {};
	for (const pod of unready.filter((p: any) => !/^ack-preflight-|^agent-/u.test(p.name)).slice(0, 12))
		for (const container of pod.containers)
			for (const previous of [false, true]) {
				const result = await kube("GET", `/api/v1/namespaces/${namespace}/pods/${pod.name}/log?container=${container.name}&tailLines=150${previous ? "&previous=true" : ""}`);
				if (result.status === 200 && result.text) logs[`${pod.name}/${container.name}${previous ? " (previous)" : ""}`] = result.text.slice(-48 * 1024);
			}
	emitSealed("diagnose", Buffer.from(JSON.stringify({ history, deployments, jobs, pods, events, logs }, null, 1)), recipient);
}

export async function requireOpsIdentity(kube: Kube) {
	const review = await kube("POST", "/apis/authentication.k8s.io/v1/selfsubjectreviews",
		{ apiVersion: "authentication.k8s.io/v1", kind: "SelfSubjectReview" });
	const actor = review.json?.status?.userInfo;
	if (review.status !== 201 || review.json?.apiVersion !== "authentication.k8s.io/v1" || review.json.kind !== "SelfSubjectReview" ||
		actor?.username !== "github:repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production" ||
		!Array.isArray(actor.groups) || !actor.groups.includes("system:authenticated") ||
		actor.groups.includes("system:masters") || actor.groups.includes("system:unauthenticated"))
		throw new OpsError("PRODUCTION_OPS_IDENTITY_UNVERIFIED");
}

async function main(argv: string[]) {
	const audience = process.env.KUBERNETES_OIDC_AUDIENCE ?? "";
	const kube = kubeClient(await kubernetesOidcToken(audience), readFileSync(process.env.KUBERNETES_CA_FILE || kubernetesRunnerCaFile));
	return runProductionOps(kube, argv);
}

export async function runProductionOps(kube: Kube, argv: string[]) {
	const [task, ...args] = argv;
	await requireOpsIdentity(kube);
	console.log("PRODUCTION_OPS_IDENTITY_VERIFIED");
	if (task === "publication-identity") return publicationIdentity(kube);
	if (task === "read-log") return readLog(kube, args[0] ?? "", args[1] ?? "");
	if (task === "diagnose") return diagnose(kube, args[0] ?? "");
	throw new OpsError("usage: production-ops.ts publication-identity | read-log <name> <recipient> | diagnose <recipient>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((error) => {
		// Fixed codes only; Kubernetes response bodies can carry Secret data.
		console.error(error instanceof OpsError ? error.message : "PRODUCTION_OPS_FAILED");
		process.exitCode = 1;
	});
}
