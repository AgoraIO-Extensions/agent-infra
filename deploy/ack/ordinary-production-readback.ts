import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import type { OrdinaryReadbackScopeV1 } from "../../packages/contracts/src/pilot/ordinary-production-readback.ts";
import { ordinaryWorkerCapacitySha256V1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { dispatchSha } from "./app-executor.ts";
import { configurationMount } from "./configuration-mount.ts";
import { codexAcsPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { ordinaryManifestRevision } from "./ordinary-manifest-revision.ts";
import { registerOrdinaryReadback } from "./production-action/register.ts";
import { matchesDeploymentTemplate, publicationCluster, publicationMaterial } from "./publication-channel.ts";
import { protectedJobOidcToken } from "./github-oidc-credential.ts";

const namespace = "agent-infra";
const proxyHost = "agent-infra-template-publication.agent-infra.svc";
const path = "/internal/ops/session-compute-recovery";
const contentType = "application/vnd.agent-infra.ordinary-readback.v1+json";
const installationAnnotation = "agent-infra.agora.io/ordinary-readback-installation";
const maximumResponseBytes = 16_384;
const sha40 = /^[0-9a-f]{40}$/u;
const uidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const unavailableCode = "DEPLOY_ORDINARY_READBACK_UNAVAILABLE";
const unavailable = () => new Error(unavailableCode);
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

type Round = "DISCOVER" | "REDEEM";
type FailureStage =
	| "RELEASE_READ" | "TARGET" | "SCOPE_INPUT" | "REGISTRATION"
	| `${Round}_${"OIDC" | "TRANSPORT" | "HTTP" | "RESPONSE" | "REPLICAS"}`
	| "FINAL_READ" | "FINAL_TARGET" | "PROOF" | "UNKNOWN";

class ReadbackFailure extends Error {
	readonly stage: FailureStage;
	readonly httpStatus?: number;
	constructor(stage: FailureStage, httpStatus?: number) {
		super(unavailableCode);
		this.stage = stage;
		this.httpStatus = httpStatus;
	}
}

function readAtStage<T>(stage: FailureStage, read: () => T): T {
	try {
		return read();
	} catch (error) {
		throw error instanceof ReadbackFailure ? error : new ReadbackFailure(stage);
	}
}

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
	const replicaSets = kube("-n", namespace, "get", "replicasets", "-l", `app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=${component}`).items;
	if (!Array.isArray(replicaSets)) throw unavailable();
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
		const matches = replicaSets.filter(rs => rs.metadata?.name === controller.name);
		if (matches.length !== 1) throw unavailable();
		const [rs] = matches;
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

export { ordinaryManifestRevision };

function apiTarget(cluster: ReturnType<typeof publicationCluster>, manifest: string, kubeconfig: string, revision: number, manifestRevision: number) {
	const api = liveDeployment(cluster, manifest, kubeconfig, "api");
	const workers = api.documents.filter(doc => doc?.kind === "Deployment" && doc.metadata?.name === "agent-infra-worker");
	const [worker] = workers;
	const live = cluster.get("Deployment", "agent-infra-worker");
	const annotation = worker?.metadata?.annotations?.[installationAnnotation];
	if (workers.length !== 1 || typeof annotation !== "string" ||
		live.metadata?.annotations?.[installationAnnotation] !== annotation)
		throw unavailable();
	const installed = JSON.parse(annotation);
	if (!sha40.test(installed.sourceSha ?? "") || !isDeepStrictEqual(installed, { namespaceUid: api.namespaceUid, revision: manifestRevision, sourceSha: installed.sourceSha })) throw unavailable();
	const config = { namespace, release: namespace, namespaceUid: api.namespaceUid, revision, manifestRevision, sourceSha: installed.sourceSha };
	return { config, apiPods: api.ready, deploymentUid: api.deploymentUid };
}

class HttpFailure extends Error {
	readonly status?: number;
	constructor(status: number | undefined) {
		super(unavailableCode);
		this.status = status;
	}
}

class WrongReplica extends HttpFailure {}
class InvalidResponse extends Error {}

export function readOrdinaryProductionTls(ca: string, body: string, token: string, signal: AbortSignal, testTransport?: { port: number; lookup: LookupFunction }) {
	return new Promise<string>((resolve, reject) => {
		const outgoing = request({
			hostname: proxyHost, port: 4443, servername: proxyHost, ca, method: "POST",
			...testTransport,
			path, agent: false, signal, rejectUnauthorized: true,
			headers: {
				Host: `${proxyHost}:4443`, Authorization: `Bearer ${token}`,
				"Content-Type": contentType, "Content-Length": Buffer.byteLength(body),
			},
		}, incoming => {
			if (incoming.statusCode !== 200) {
				incoming.destroy();
				reject(incoming.statusCode === 421 ? new WrongReplica(incoming.statusCode) : new HttpFailure(incoming.statusCode));
				return;
			}
			let response = "";
			let bytes = 0;
			incoming.setEncoding("utf8");
			incoming.on("data", (chunk: string) => {
				response += chunk;
				bytes += Buffer.byteLength(chunk);
				if (bytes > maximumResponseBytes) incoming.destroy(new InvalidResponse(unavailableCode));
			});
			incoming.once("error", reject);
			incoming.once("end", () => resolve(response));
		});
		outgoing.once("error", reject);
		outgoing.end(body);
	});
}

export async function readOrdinaryProductionReplicas(
	binding: object,
	expectedApiUids: readonly string[],
	ca: string,
	signal: AbortSignal,
	tokenFor = protectedJobOidcToken,
	send = readOrdinaryProductionTls,
) {
	const request = async (round: Round, value: object) => {
		const body = JSON.stringify(value);
		const digest = sha256(body);
		let token: string;
		try {
			token = await tokenFor(`agent-infra:ordinary-production-readback:v1:${digest}`, signal);
		} catch {
			throw new ReadbackFailure(`${round}_OIDC`);
		}
		return async () => {
			let bodyText: string;
			try {
				bodyText = await send(ca, body, token, signal);
			} catch (error) {
				if (round === "REDEEM" && error instanceof WrongReplica) throw error;
				if (error instanceof HttpFailure) throw new ReadbackFailure(`${round}_HTTP`, error.status);
				const boundary = error instanceof InvalidResponse ? "RESPONSE" : "TRANSPORT";
				throw new ReadbackFailure(`${round}_${boundary}`);
			}
			return readAtStage(`${round}_RESPONSE`, () => {
				const response = JSON.parse(bodyText);
				if (response.schemaVersion !== 1 || response.requestSha256 !== digest) throw unavailable();
				return response;
			});
		};
	};
	const pending = new Set(expectedApiUids);
	const responses: Promise<any>[] = [];
	const submitted = async (challenge: { apiPodUid: string; nonce: string }) => {
		const redeem = await request("REDEEM", { ...binding, challenge });
		for (let attempt = 0; attempt < 8 * expectedApiUids.length; attempt++) {
			try {
				const response = await redeem();
				if (response.apiPodUid !== challenge.apiPodUid) throw new ReadbackFailure("REDEEM_RESPONSE");
				return response;
			} catch (error) {
				if (!(error instanceof WrongReplica)) throw error;
			}
		}
		// Exhaustion requires a 421 from every existing redemption attempt.
		throw new ReadbackFailure("REDEEM_REPLICAS", 421);
	};
	for (let attempt = 0; pending.size > 0 && attempt < 8 * expectedApiUids.length; attempt++) {
		const discover = await request("DISCOVER", binding);
		const { challenge } = await discover();
		if (!challenge || !uidPattern.test(challenge.nonce ?? "") || !expectedApiUids.includes(challenge.apiPodUid))
			throw new ReadbackFailure("DISCOVER_RESPONSE");
		if (pending.delete(challenge.apiPodUid)) {
			const proof = submitted(challenge);
			void proof.catch(() => {});
			responses.push(proof);
		}
	}
	if (pending.size > 0) throw new ReadbackFailure("DISCOVER_REPLICAS");
	return Promise.all(responses);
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
	const { cluster, installed, ca, manifestRevision } = readAtStage("RELEASE_READ", () => {
		const cluster = publicationCluster(kubeconfig, history);
		const installed = cluster.readRelease();
		if (installed.version !== currentRevision || installed.policy.clusterTLS?.deployerPort !== true) throw unavailable();
		const { ca } = publicationMaterial(cluster, installed);
		const manifestRevision = ordinaryManifestRevision(installed, cluster.readArchive);
		return { cluster, installed, ca, manifestRevision };
	});
	const { target, workers } = readAtStage("TARGET", () => {
		const target = apiTarget(cluster, installed.manifest, kubeconfig, currentRevision, manifestRevision);
		const values = installed.values as { deploymentRelease?: { source?: { sha?: string } } };
		if (values.deploymentRelease?.source?.sha !== target.config.sourceSha) throw unavailable();
		const workers = kind === "verify" ? liveDeployment(cluster, installed.manifest, kubeconfig, "worker") : undefined;
		return { target, workers };
	});
	const base = {
		schemaVersion: 1,
		phase, dispatchSha: source, run, attempt,
		registration: randomUUID(),
		target: target.config,
	};
	const { scope, capacitySha256 } = readAtStage("SCOPE_INPUT", (): {
		scope: OrdinaryReadbackScopeV1 & { schemaVersion: number };
		capacitySha256?: string;
	} => {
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
			const capacitySha256 = ordinaryWorkerCapacitySha256V1(verified.policy, verified.profiles, sha256(Buffer.from(secret.data["configuration.mjs"], "base64")));
			return { scope: { ...base, purpose: "verify", workerUids: workers.ready.map(pod => pod.uid) }, capacitySha256 };
		}
		const candidate = JSON.parse(readFileSync(candidatePath, "utf8"));
		if (!sha40.test(candidate.source?.sha ?? "")) throw unavailable();
		return { scope: { ...base, purpose: "gate", candidate: { sourceSha: candidate.source.sha, version: candidate.version, renderSha256: sha256(readFileSync(rendered)) } } };
	});
	readAtStage("REGISTRATION", () => registerOrdinaryReadback(scope));
	const signal = AbortSignal.timeout(45_000);
	const responses = await readOrdinaryProductionReplicas(scope, target.apiPods.map(({ uid }) => uid), ca, signal);
	readAtStage("FINAL_READ", () => {
		const confirmed = cluster.readRelease();
		if (confirmed.version !== currentRevision || confirmed.manifest !== installed.manifest ||
			ordinaryManifestRevision(confirmed, cluster.readArchive) !== manifestRevision ||
			!isDeepStrictEqual(target, apiTarget(cluster, installed.manifest, kubeconfig, currentRevision, manifestRevision)))
			throw new ReadbackFailure("FINAL_TARGET");
		if (workers) {
			const confirmed = liveDeployment(cluster, installed.manifest, kubeconfig, "worker");
			if (!isDeepStrictEqual(confirmed.ready, workers.ready) || confirmed.deploymentUid !== workers.deploymentUid)
				throw new ReadbackFailure("FINAL_TARGET");
		}
	});
	return readAtStage("PROOF", () => {
		if (workers) {
			if (responses.some(response => !isDeepStrictEqual(response.workers, workers.ready.map(({uid}) => ({uid, capacitySha256})))))
				throw unavailable();
			return { revision: currentRevision, readyWorkers: workers.ready.length };
		}
		const fields = ["activeExecutions", "directoryMigrationTime", "platformMigrationTime"];
		const gates = responses.map(response => response.gate);
		if (gates.some(gate => !gate || Object.keys(gate).sort().join(",") !== fields.join(",") ||
			fields.some(key => gate[key] !== null && (!Number.isSafeInteger(gate[key]) || gate[key] < 0))))
			throw unavailable();
		const first = gates[0];
		if (gates.some(gate => gate.platformMigrationTime !== first.platformMigrationTime || gate.directoryMigrationTime !== first.directoryMigrationTime))
			throw unavailable();
		return {
			platformMigrationTime: first.platformMigrationTime,
			directoryMigrationTime: first.directoryMigrationTime,
			activeExecutions: gates.some(gate => gate.activeExecutions === null) ? null : Math.max(...gates.map(gate => gate.activeExecutions)),
		};
	});
}

if (import.meta.main) {
	try {
		const [kind, rendered, revision, evidenceFile] = process.argv.slice(2);
		if ((kind !== "gate" && kind !== "verify") || (kind === "gate" ? process.argv.length !== 5 : process.argv.length !== 6 || !isAbsolute(evidenceFile))) throw unavailable();
		const expected = kind === "verify" ? readAtStage("SCOPE_INPUT", () => JSON.parse(readFileSync(evidenceFile, "utf8"))) : undefined;
		const result = await projection(kind, rendered, Number(revision), expected);
		if (kind === "verify") {
			const output = process.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT ?? "";
			if (!isAbsolute(output)) throw unavailable();
			writeFileSync(output, JSON.stringify(result), { mode: 0o600, flag: "wx" });
		}
		process.stdout.write(JSON.stringify(result) + "\n");
	} catch (error) {
		process.exitCode = 1;
		const stage = error instanceof ReadbackFailure ? error.stage : "UNKNOWN";
		const status = error instanceof ReadbackFailure ? error.httpStatus : undefined;
		const http = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
			? `: HTTP ${status}` : "";
		process.stderr.write(`${unavailableCode}\nORDINARY_READBACK_${stage}${http}\n`);
	}
}
