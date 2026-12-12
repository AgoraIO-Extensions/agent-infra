import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { ordinaryWorkerCapacitySha256V1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { dispatchSha } from "./app-executor.ts";
import { configurationMount } from "./configuration-mount.ts";
import { codexAcsPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { matchesDeploymentTemplate, publicationCluster, publicationMaterial } from "./publication-channel.ts";
import { getSessionRecoveryOidcToken } from "./session-compute-projection.ts";

const namespace = "agent-infra";
const proxyHost = "agent-infra-template-publication.agent-infra.svc";
const path = "/internal/ops/ordinary-deployment-readback";
const installationConfigMap = "agent-infra-ordinary-production-readback";
const sha40 = /^[0-9a-f]{40}$/u;
const uidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const unavailable = () => new Error("DEPLOY_ORDINARY_READBACK_UNAVAILABLE");
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function read(command: string, args: string[]) {
	const result = spawnSync(command, args, {
		encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) throw unavailable();
	return JSON.parse(result.stdout);
}

type Container = {
	name: string;
	image: string;
	env?: Array<{ name: string; value?: string }>;
};
type Pod = {
	metadata: { name: string; namespace: string; uid: string; deletionTimestamp?: string; ownerReferences?: Owner[] };
	spec: { containers: Container[] };
	status: {
		podIP?: string;
		containerStatuses?: Array<{ name: string; ready: boolean; imageID?: string; containerID?: string; restartCount?: number; state?: { running?: { startedAt?: string } } }>;
		conditions?: Array<{ type: string; status: string }>;
	};
};
type Owner = { name: string; kind: string; uid: string; controller?: boolean };

function liveDeployment(
	cluster: ReturnType<typeof publicationCluster>,
	manifest: string,
	kubeconfig: string,
	role: "api" | "worker",
) {
	const component = `platform-${role}`;
	const name = `agent-infra-${role}`;
	const kube = (...args: string[]) => read("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=20s", ...args, "-o", "json"]);
	const namespaceObject = kube("get", "namespace", namespace);
	const namespaceUid = namespaceObject.metadata?.uid;
	if (namespaceObject.metadata?.name !== namespace || namespaceObject.metadata.deletionTimestamp || !uidPattern.test(namespaceUid ?? "")) throw unavailable();
	const documents = parseAllDocuments(manifest).map(document => {
		if (document.errors.length) throw unavailable();
		return document.toJSON();
	});
	const matching = documents.filter(doc => doc?.kind === "Deployment" && doc.metadata?.name === name);
	const [stored] = matching;
	const replicas = stored?.spec?.replicas;
	const live = cluster.get("Deployment", name);
	if (matching.length !== 1 || !Number.isSafeInteger(replicas) || replicas < 1 ||
		!uidPattern.test(live.metadata?.uid ?? "") || live.metadata.namespace !== namespace || live.metadata.deletionTimestamp ||
		!Number.isSafeInteger(live.metadata.generation) || live.status?.observedGeneration !== live.metadata.generation ||
		live.status.replicas !== replicas || live.status.readyReplicas !== replicas || live.status.updatedReplicas !== replicas ||
		!matchesDeploymentTemplate(live, stored))
		throw unavailable();
	const [container, ...duplicates] = (stored.spec.template.spec.containers as Container[]).filter(item => item.name === component);
	if (!container || duplicates.length) throw unavailable();
	const digest = /@(sha256:[0-9a-f]{64})$/u.exec(container.image)?.[1];
	const pods: Pod[] = kube("-n", namespace, "get", "pods", "-l", `app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=${component}`).items;
	if (!digest || !Array.isArray(pods) || pods.length !== replicas || new Set(pods.map(pod => pod.metadata?.uid)).size !== replicas) throw unavailable();
	const ready = pods.map(pod => {
		const { metadata, spec, status } = pod;
		const controllers = metadata.ownerReferences?.filter(item => item.controller) ?? [];
		const [controller] = controllers;
		const [process, ...other] = status.containerStatuses?.filter(item => item.name === component) ?? [];
		const podContainers = spec.containers?.filter(item => item.name === component) ?? [];
		if (!uidPattern.test(metadata.uid) || metadata.namespace !== namespace || metadata.deletionTimestamp || !status.podIP ||
			!isIP(status.podIP) || !status.conditions?.some(condition => condition.type === "Ready" && condition.status === "True") ||
			controllers.length !== 1 || controller.kind !== "ReplicaSet" || !controller.name.startsWith(`${name}-`) || !/^[a-z0-9-]+$/u.test(controller.name) ||
			!uidPattern.test(controller.uid) || !process?.ready || other.length || !process.imageID?.endsWith("@" + digest) ||
			!process.containerID || !process.state?.running?.startedAt || !Number.isSafeInteger(process.restartCount) ||
			podContainers.length !== 1 || podContainers[0].image !== container.image)
			throw unavailable();
		const rs = kube("-n", namespace, "get", "replicaset", controller.name);
		const parents: Owner[] = rs.metadata?.ownerReferences?.filter((item: Owner) => item.controller) ?? [];
		if (rs.metadata?.namespace !== namespace || rs.metadata.uid !== controller.uid || rs.metadata.deletionTimestamp ||
			parents.length !== 1 || parents[0].kind !== "Deployment" || parents[0].name !== live.metadata.name || parents[0].uid !== live.metadata.uid)
			throw unavailable();
		if (role === "worker" && (!isDeepStrictEqual(configurationMount(spec, "worker"), configurationMount(stored.spec.template.spec, "worker")) ||
			!isDeepStrictEqual(codexAcsPlacementV1({metadata, spec:{template:{spec}}}, namespace), codexAcsPlacementV1(stored, namespace))))
			throw unavailable();
		return { uid: metadata.uid, podIP: status.podIP, controller: controller.uid, process };
	}).sort((left, right) => left.uid.localeCompare(right.uid));
	if (new Set(ready.map(pod => pod.controller)).size !== 1) throw unavailable();
	return { ready, deploymentUid: live.metadata.uid, namespaceUid, documents, stored };
}

function apiTarget(cluster: ReturnType<typeof publicationCluster>, manifest: string, kubeconfig: string, revision: number) {
	const api = liveDeployment(cluster, manifest, kubeconfig, "api");
	const entries = api.documents.filter(doc => doc?.kind === "ConfigMap" && doc.metadata?.name === installationConfigMap);
	const installed = cluster.get("ConfigMap", installationConfigMap);
	if (entries.length !== 1 || installed.metadata.namespace !== namespace || installed.metadata.deletionTimestamp ||
		!isDeepStrictEqual(entries[0].data, installed.data)) throw unavailable();
	const config = JSON.parse(installed.data?.["installation.json"] ?? "");
	if (!sha40.test(config.sourceSha ?? "") || !isDeepStrictEqual(config, { namespace, namespaceUid: api.namespaceUid, release: namespace, revision, sourceSha: config.sourceSha })) throw unavailable();
	return { config, apiPods: api.ready, deploymentUid: api.deploymentUid };
}

export function readOrdinaryProductionTls(podIP: string, ca: string, body: string, token: string, signal: AbortSignal, port = 8444) {
	return new Promise<string>((resolve, reject) => {
		const outgoing = request({
			hostname: podIP, port, servername: proxyHost, ca, method: "POST",
			path, agent: false, signal, rejectUnauthorized: true,
			headers: {
				Host: `${proxyHost}:4443`, Authorization: `Bearer ${token}`,
				"Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
			},
		}, incoming => {
			if (incoming.statusCode !== 200) {
				incoming.destroy();
				reject(unavailable());
				return;
			}
			let response = "";
			incoming.setEncoding("utf8");
			incoming.on("data", (chunk: string) => {
				response += chunk;
				if (response.length > 4_096) incoming.destroy(unavailable());
			});
			incoming.once("error", reject);
			incoming.once("end", () => resolve(response));
		});
		outgoing.once("error", reject);
		outgoing.end(body);
	});
}

async function projection(kind: "gate" | "verify", rendered: string, currentRevision: number, expected: unknown, env = process.env) {
	const kubeconfig = env.KUBECONFIG ?? "";
	const history = env.AGENT_INFRA_HELM_HISTORY_NAMESPACE ?? "";
	const candidatePath = env.AGENT_INFRA_RELEASE_FILE ?? "";
	const phase = env.AGENT_INFRA_PRODUCTION_PHASE;
	const source = dispatchSha(env) ?? "";
	const run = env.GITHUB_RUN_ID ?? "";
	const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
	if (!isAbsolute(kubeconfig) || !isAbsolute(rendered) || !isAbsolute(candidatePath) ||
		!Number.isSafeInteger(currentRevision) || currentRevision <= 0 || !sha40.test(source) ||
		(phase !== "plan" && phase !== "apply") || !/^[1-9][0-9]{0,19}$/u.test(run) || !/^[1-9][0-9]{0,19}$/u.test(attempt))
		throw unavailable();
	const cluster = publicationCluster(kubeconfig, history);
	const installed = cluster.readRelease();
	if (installed.version !== currentRevision || installed.policy.clusterTLS?.deployerPort !== true) throw unavailable();
	const { ca } = publicationMaterial(cluster, installed);
	const target = apiTarget(cluster, installed.manifest, kubeconfig, currentRevision);
	const values = installed.values as { deploymentRelease?: { source?: { sha?: string } } };
	if (values.deploymentRelease?.source?.sha !== target.config.sourceSha) throw unavailable();
	const api = target.apiPods[0];
	const workers = kind === "verify" ? liveDeployment(cluster, installed.manifest, kubeconfig, "worker") : undefined;
	let binding: object;
	let capacitySha256: string | undefined;
	if (workers) {
		if (readFileSync(rendered, "utf8") !== installed.manifest || workers.namespaceUid !== target.config.namespaceUid) throw unavailable();
		const mount = configurationMount(workers.stored.spec.template.spec, "worker");
		const secrets = workers.documents.filter(doc => doc?.kind === "Secret" && doc.metadata?.name === mount.name);
		const [secret] = secrets;
		const actual = cluster.get("Secret", mount.name);
		if (secrets.length !== 1 || secret.immutable !== true || actual.immutable !== true ||
			!isDeepStrictEqual(actual.data, secret.data) || typeof secret.data?.["configuration.mjs"] !== "string")
			throw unavailable();
		const verified = expected as { policy: Parameters<typeof ordinaryWorkerCapacitySha256V1>[0]; profiles: Parameters<typeof ordinaryWorkerCapacitySha256V1>[1] };
		if (verified.policy.namespace !== namespace) throw unavailable();
		capacitySha256 = ordinaryWorkerCapacitySha256V1(verified.policy, verified.profiles, sha256(Buffer.from(secret.data["configuration.mjs"], "base64")));
		binding = { workerUids: workers.ready.map(pod => pod.uid) };
	} else {
		const candidate = JSON.parse(readFileSync(candidatePath, "utf8"));
		if (!sha40.test(candidate.source?.sha ?? "")) throw unavailable();
		binding = { candidate: { sourceSha: candidate.source.sha, renderSha256: sha256(readFileSync(rendered)) } };
	}
	const body = JSON.stringify({
		schemaVersion: 1,
		purpose: kind,
		phase, dispatchSha: source, run, attempt,
		target: { ...target.config, apiPodUid: api.uid },
		...binding,
	});
	const digest = sha256(body);
	const signal = AbortSignal.timeout(15_000);
	const token = await getSessionRecoveryOidcToken(`agent-infra:ordinary-production-readback:v1:${digest}`, signal);
	const response = JSON.parse(await readOrdinaryProductionTls(api.podIP, ca, body, token, signal));
	const confirmed = cluster.readRelease();
	if (response.schemaVersion !== 1 || response.requestSha256 !== digest ||
		confirmed.version !== currentRevision || confirmed.manifest !== installed.manifest ||
		!isDeepStrictEqual(target, apiTarget(cluster, installed.manifest, kubeconfig, currentRevision)))
		throw unavailable();
	if (workers) {
		const confirmed = liveDeployment(cluster, installed.manifest, kubeconfig, "worker");
		if (!isDeepStrictEqual(confirmed.ready, workers.ready) || confirmed.deploymentUid !== workers.deploymentUid ||
			!isDeepStrictEqual(response.workers, workers.ready.map(({uid}) => ({uid, capacitySha256}))))
			throw unavailable();
		return { revision: currentRevision, readyWorkers: workers.ready.length };
	}
	const gate = response.gate;
	const fields = ["activeExecutions", "directoryMigrationTime", "platformMigrationTime"];
	if (!gate || Object.keys(gate).sort().join(",") !== fields.join(",") ||
		fields.some(key => gate[key] !== null && (!Number.isSafeInteger(gate[key]) || gate[key] < 0)))
		throw unavailable();
	return gate;
}

if (import.meta.main) {
	try {
		const [kind, rendered, revision, evidenceFile] = process.argv.slice(2);
		if ((kind !== "gate" && kind !== "verify") || (kind === "gate" ? process.argv.length !== 5 : process.argv.length !== 6 || !isAbsolute(evidenceFile))) throw unavailable();
		const expected = kind === "verify" ? JSON.parse(readFileSync(evidenceFile, "utf8")) : undefined;
		const result = await projection(kind, rendered, Number(revision), expected);
		if (kind === "verify") {
			const output = process.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT ?? "";
			if (!isAbsolute(output)) throw unavailable();
			writeFileSync(output, JSON.stringify(result), { mode: 0o600, flag: "wx" });
		}
		process.stdout.write(JSON.stringify(result) + "\n");
	} catch {
		process.stderr.write("DEPLOY_ORDINARY_READBACK_UNAVAILABLE\n");
		process.exitCode = 1;
	}
}
