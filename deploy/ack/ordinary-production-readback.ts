import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import { ordinaryReadbackAudienceV1, type OrdinaryReadbackScopeV1 } from "../../packages/contracts/src/pilot/ordinary-production-readback.ts";
import { workerNetworkMountSetSha256V1, type WorkerNetworkMountV1 } from "../../packages/platform-core/src/worker-network-mount.ts";
import { ordinaryWorkerCapacitySha256V1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import { dispatchSha } from "./app-executor.ts";
import { configurationMount } from "./configuration-mount.ts";
import { codexAcsPlacementV1 } from "./networkpolicy-enforcement.mjs";
import { ordinaryManifestRevision } from "./ordinary-manifest-revision.ts";
import {
	HttpFailure, InvalidResponse, readOrdinaryProductionTls, WrongReplica,
} from "./ordinary-production-readback-tls.ts";
import { registerOrdinaryReadback } from "./production-action/register.ts";
import { matchesDeploymentTemplate, publicationCluster, publicationMaterial } from "./publication-channel.ts";
import { protectedJobOidcToken } from "./github-oidc-credential.ts";

const namespace = "agent-infra";
const installationAnnotation = "agent-infra.agora.io/ordinary-readback-installation";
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

export { ordinaryManifestRevision, readOrdinaryProductionTls };

export function readProductionReplicaIdentity(kubeconfig: string, historyNamespace: string, manifest: string) {
	const cluster = publicationCluster(kubeconfig, historyNamespace);
	return (["api", "worker"] as const).map(role => {
		const deployment = liveDeployment(cluster, manifest, kubeconfig, role);
		return { role, deployment: deployment.deploymentUid, namespace: deployment.namespaceUid,
			pods: deployment.ready.map(({ uid, controller, process }) => [uid, controller, process.containerID, process.imageID]) };
	});
}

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

export async function readOrdinaryProductionReplicas(
	binding: object,
	expectedApiUids: readonly string[],
	ca: string,
	signal: AbortSignal,
	tokenFor = protectedJobOidcToken,
	send = readOrdinaryProductionTls,
) {
	const failure = Promise.withResolvers<never>();
	let firstFailure: ReadbackFailure | undefined;
	const recordFailure = (error: unknown) => {
		if (!firstFailure) {
			firstFailure = error instanceof ReadbackFailure ? error : new ReadbackFailure("UNKNOWN");
			failure.reject(firstFailure);
		}
		return firstFailure;
	};
	const requireActive = () => {
		if (firstFailure) throw firstFailure;
	};
	const request = async (round: Round, value: object) => {
		requireActive();
		const body = JSON.stringify(value);
		const digest = sha256(body);
		let token: string;
		try {
			token = await tokenFor(ordinaryReadbackAudienceV1("purpose" in value ? String(value.purpose) : "", digest), signal);
		} catch {
			throw recordFailure(new ReadbackFailure(`${round}_OIDC`));
		}
		return async () => {
			requireActive();
			try {
				const bodyText = await send(ca, body, token, signal);
				return readAtStage(`${round}_RESPONSE`, () => {
					const response = JSON.parse(bodyText);
					if (response.schemaVersion !== 1 || response.requestSha256 !== digest) throw unavailable();
					return response;
				});
			} catch (error) {
				if (round === "REDEEM" && error instanceof WrongReplica) throw error;
				if (error instanceof ReadbackFailure) throw recordFailure(error);
				if (error instanceof HttpFailure) throw recordFailure(new ReadbackFailure(`${round}_HTTP`, error.status));
				const boundary = error instanceof InvalidResponse ? "RESPONSE" : "TRANSPORT";
				throw recordFailure(new ReadbackFailure(`${round}_${boundary}`));
			}
		};
	};
	const pending = new Set(expectedApiUids);
	const responses: Promise<any>[] = [];
	const submitted = async (challenge: { apiPodUid: string; nonce: string }) => {
		const redeem = await request("REDEEM", { ...binding, challenge });
		for (let attempt = 0; attempt < 8 * expectedApiUids.length; attempt++) {
			try {
				const response = await redeem();
				if (response.apiPodUid !== challenge.apiPodUid) throw recordFailure(new ReadbackFailure("REDEEM_RESPONSE"));
				return response;
			} catch (error) {
				if (!(error instanceof WrongReplica)) throw error;
			}
		}
		// Exhaustion requires a 421 from every existing redemption attempt.
		throw recordFailure(new ReadbackFailure("REDEEM_REPLICAS", 421));
	};
	const collect = async () => {
		for (let attempt = 0; pending.size > 0 && attempt < 8 * expectedApiUids.length; attempt++) {
			const discover = await request("DISCOVER", binding);
			const { challenge } = await discover();
			requireActive();
			if (!challenge || !uidPattern.test(challenge.nonce ?? "") || !expectedApiUids.includes(challenge.apiPodUid))
				throw recordFailure(new ReadbackFailure("DISCOVER_RESPONSE"));
			if (pending.delete(challenge.apiPodUid)) {
				const proof = submitted(challenge);
				void proof.catch(recordFailure);
				responses.push(proof);
			}
		}
		if (pending.size > 0) throw recordFailure(new ReadbackFailure("DISCOVER_REPLICAS"));
		return Promise.all(responses);
	};
	// In-flight work retains the original signal and rejection handlers.
	return Promise.race([
		failure.promise,
		collect().catch(error => { throw recordFailure(error); }),
	]);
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

type NetworkProofInput = {
	namespaceUid: string;
	inventorySha256: string;
	direction: "upgrade" | "atomic-recovery" | "rollback";
	primarySha256: string;
	peerSha256: string;
	workers: Array<{ uid: string; mount: WorkerNetworkMountV1 }>;
};

async function networkMountProof(input: NetworkProofInput, env = process.env) {
	const kubeconfig = env.KUBECONFIG ?? "";
	const historyNamespace = env.AGENT_INFRA_HELM_HISTORY_NAMESPACE ?? "";
	const deploymentCommit = env.AGENT_INFRA_NETWORK_MOUNTS_HELM_COMMIT ?? "";
	const expectedHistory = Number(env.AGENT_INFRA_NETWORK_MOUNTS_HISTORY);
	const command = env.AGENT_INFRA_NETWORK_MOUNTS_COMMAND;
	const executorTree = env.AGENT_INFRA_NETWORKPOLICY_SOURCE_TREE ?? "";
	const phase = env.AGENT_INFRA_PRODUCTION_PHASE;
	const source = dispatchSha(env) ?? "";
	const run = env.GITHUB_RUN_ID ?? "";
	const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
	if (!isAbsolute(kubeconfig) || !sha40.test(source) || !sha40.test(deploymentCommit) || !sha40.test(executorTree) ||
		!Number.isSafeInteger(expectedHistory) || expectedHistory < 1 ||
		(command !== "deploy" && command !== "diff" && command !== "rollback") ||
		(phase !== "plan" && phase !== "apply") || (phase === "apply" && command === "diff") ||
		!/^[1-9][0-9]{0,19}$/u.test(run) || !/^[1-9][0-9]{0,19}$/u.test(attempt) ||
		!/^[a-f0-9]{64}$/u.test(input.primarySha256) || !/^[a-f0-9]{64}$/u.test(input.peerSha256) ||
		!uidPattern.test(input.namespaceUid) || !/^[a-f0-9]{64}$/u.test(input.inventorySha256) ||
		!Array.isArray(input.workers) || input.workers.length === 0 || input.workers.length > 64)
		throw unavailable();

	const cluster = publicationCluster(kubeconfig, historyNamespace);
	const baseline = () => {
		const revisions = read("helm", ["--kubeconfig", kubeconfig, "-n", historyNamespace,
			"history", namespace, "--max", "100", "-o", "json"]) as Array<{ revision: number; status: string }>;
		const latest = revisions.at(-1);
		const [active, ...other] = revisions.filter(({ status }) => status === "deployed");
		if (!active || other.length || latest?.revision !== expectedHistory ||
			revisions.some((entry, index) => !Number.isSafeInteger(entry.revision) ||
				(index > 0 && entry.revision !== revisions[index - 1]!.revision + 1) ||
				(entry.revision > active.revision && entry.status !== "failed"))) throw unavailable();
		const installed = cluster.readArchive(active.revision);
		const manifestRevision = ordinaryManifestRevision(installed, cluster.readArchive);
		if (installed.policy.clusterTLS?.deployerPort !== true) throw unavailable();
		const latestManifest = latest.revision === active.revision ? installed.manifest : checkedHelmManifest(kubeconfig, historyNamespace, latest.revision);
		const api = liveDeployment(cluster, installed.manifest, kubeconfig, "api");
		const apiContainer = api.stored.spec.template.spec.containers.find((item: Container) => item.name === "platform-api");
		const apiSettings = apiContainer?.env?.filter((entry: { name: string }) => entry.name === "AGENT_INFRA_ORDINARY_READBACK_INSTALLATION");
		const values = installed.values as { deploymentRelease?: { source?: { sha?: string } } };
		const sourceSha = values.deploymentRelease?.source?.sha ?? "";
		if (!sha40.test(sourceSha) || apiSettings?.length !== 1) throw unavailable();
		const networkRevision = apiContainer?.env?.filter((entry: { name: string }) => entry.name === "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION");
		const installation = JSON.parse(apiSettings[0].value);
		if (installation.namespace !== namespace || installation.release !== namespace ||
			installation.sourceSha !== sourceSha || installation.namespaceUid !== api.namespaceUid ||
			(networkRevision?.length !== 1 || networkRevision[0].value !== String(manifestRevision))) throw unavailable();
		const recoveryRevision = command === "rollback"
			? Number(env.AGENT_INFRA_NETWORK_MOUNTS_ROLLBACK_TARGET)
			: revisions.findLast(({ status }) => status === "deployed" || status === "superseded")?.revision;
		if (!recoveryRevision || (command === "rollback" && recoveryRevision >= latest.revision)) throw unavailable();
		const recoveryArchive = cluster.readArchive(recoveryRevision);
		return {
			target: { namespace, release: namespace, namespaceUid: api.namespaceUid, revision: installed.version, manifestRevision, sourceSha },
			history: { revision: latest.revision, sha256: sha256(latestManifest) },
			liveManifestSha256: sha256(installed.manifest),
			recovery: { revision: recoveryRevision, sha256: sha256(recoveryArchive.manifest) },
			api: { deploymentUid: api.deploymentUid, pods: api.ready },
			ca: publicationMaterial(cluster, installed).ca,
		};
	};
	const { api, ca, ...installed } = baseline();
	if (installed.target.namespaceUid !== input.namespaceUid) throw unavailable();
	const base = {
		schemaVersion: 1, phase, dispatchSha: source, run, attempt, registration: randomUUID(),
		...installed, purpose: "network-mounts", deploymentCommit, executorTree,
		workerSetSha256: workerNetworkMountSetSha256V1(input.workers), inventorySha256: input.inventorySha256,
	} as const;
	let scope: OrdinaryReadbackScopeV1 & { schemaVersion: number };
	if (command === "rollback") {
		if (input.direction !== "rollback" || input.primarySha256 !== installed.recovery.sha256 || input.peerSha256 !== installed.history.sha256) throw unavailable();
		scope = { ...base, command, direction: "rollback" };
	} else {
		const candidatePath = env.AGENT_INFRA_RELEASE_FILE ?? "";
		if (!isAbsolute(candidatePath)) throw unavailable();
		const candidate = JSON.parse(readFileSync(candidatePath, "utf8"));
		if (!sha40.test(candidate.source?.sha ?? "")) throw unavailable();
		const upgrade = input.direction === "upgrade";
		if ((!upgrade && input.direction !== "atomic-recovery") ||
			(upgrade ? input.peerSha256 : input.primarySha256) !== installed.recovery.sha256) throw unavailable();
		scope = { ...base, command, direction: upgrade ? "upgrade" : "atomic-recovery", candidate: {
			sourceSha: candidate.source.sha, version: candidate.version,
			renderSha256: upgrade ? input.primarySha256 : input.peerSha256,
		} };
	}
	registerOrdinaryReadback(scope);
	const signal = AbortSignal.timeout(45_000);
	const replicas = await readOrdinaryProductionReplicas(scope, api.pods.map(({ uid }) => uid), ca, signal);
	if (!isDeepStrictEqual(baseline(), { api, ca, ...installed })) throw unavailable();
	const from = Math.min(...replicas.map((reply) => {
		const proof = reply.networkMounts;
		if (!proof || Object.keys(proof).sort().join(",") !== "observedAt,processesSha256,workerSetSha256" ||
			proof.workerSetSha256 !== scope.workerSetSha256 ||
			!/^[a-f0-9]{64}$/u.test(proof.processesSha256 ?? "") ||
			proof.processesSha256 !== replicas[0]?.networkMounts?.processesSha256 ||
			!Number.isSafeInteger(proof.observedAt)) throw unavailable();
		return proof.observedAt;
	}));
	if (from < Date.now() - 6_000 || from > Date.now() + 1_000) throw unavailable();
	if (scope.phase === "plan")
		registerOrdinaryReadback(scope, replicas[0].networkMounts.processesSha256);
	return { observedAt: from };
}

function checkedHelmManifest(kubeconfig: string, history: string, revision: number) {
	const result = spawnSync("helm", ["--kubeconfig", kubeconfig, "-n", history,
		"get", "manifest", namespace, "--revision", String(revision)], {
		encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
	});
	if (result.status !== 0 || !result.stdout) throw unavailable();
	return result.stdout;
}

if (import.meta.main) {
	try {
		const [kind, rendered, revision, evidenceFile] = process.argv.slice(2);
		if (kind === "network-mounts" && process.argv.length === 3) {
			process.stdout.write(JSON.stringify(await networkMountProof(JSON.parse(readFileSync(0, "utf8")))) + "\n");
		} else {
			if ((kind !== "gate" && kind !== "verify") || (kind === "gate" ? process.argv.length !== 5 : process.argv.length !== 6 || !isAbsolute(evidenceFile))) throw unavailable();
			const expected = kind === "verify" ? readAtStage("SCOPE_INPUT", () => JSON.parse(readFileSync(evidenceFile, "utf8"))) : undefined;
			const result = await projection(kind, rendered, Number(revision), expected);
			if (kind === "verify") {
				const output = process.env.AGENT_INFRA_ORDINARY_READBACK_VERIFY_OUTPUT ?? "";
				if (!isAbsolute(output)) throw unavailable();
				writeFileSync(output, JSON.stringify(result), { mode: 0o600, flag: "wx" });
			}
			process.stdout.write(JSON.stringify(result) + "\n");
		}
	} catch (error) {
		process.exitCode = 1;
		const stage = error instanceof ReadbackFailure ? error.stage : "UNKNOWN";
		const status = error instanceof ReadbackFailure ? error.httpStatus : undefined;
		const http = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
			? `: HTTP ${status}` : "";
		process.stderr.write(`${unavailableCode}\nORDINARY_READBACK_${stage}${http}\n`);
	}
}
