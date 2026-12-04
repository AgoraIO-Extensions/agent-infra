import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	type AgentVolumeReclamationStoreV1,
	type AgentVolumeReclamationTargetV1,
	createAgentVolumeReclamationV1,
} from "@agent-infra/platform-core";
import { PostgresAgentVolumeReclamationStoreV1 } from "@agent-infra/platform-store";
import {
	AppsV1Api,
	BatchV1Api,
	KubeConfig,
	type V1PersistentVolumeClaim,
	type V1Pod,
	type V1StatefulSet,
} from "@kubernetes/client-node";
import { agentVolumeHasClaimSourceV1 } from "./agent-volume-claim-sources.js";
import { agentVolumeHasControllerDeclarationV1 } from "./agent-volume-controller-declarations.js";
import { agentVolumeHasSandboxDeclarationV1 } from "./agent-volume-sandbox-declarations.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	agentAnnotation,
	ownerLabel,
	revisionLabel,
	workloadResourceNameV1,
} from "./kubernetes-runtime-comparison.js";

export async function runAgentVolumeReclamationV1(
	mode: "dry-run" | "execute" | "inspect",
	policy: { namespace: string; retainedAgentIds: string[] },
	input: unknown,
	config: KubeConfig,
	store: AgentVolumeReclamationStoreV1,
) {
	const client = createWorkerKubernetesClientV1(policy.namespace, config);
	const apps = config.makeApiClient(AppsV1Api);
	const batch = config.makeApiClient(BatchV1Api);
	const command = createAgentVolumeReclamationV1({
		policy,
		store,
		volumes: {
			async read(name) {
				const pvc = await client.read<V1PersistentVolumeClaim>(
					"PersistentVolumeClaim",
					name,
				);
				if (!pvc) return null;
				const m = pvc.metadata;
				const agentId = m?.annotations?.[agentAnnotation];
				if (
					!agentId ||
					`${workloadResourceNameV1(agentId)}-data` !== name ||
					m?.name !== name ||
					m.namespace !== policy.namespace ||
					m.labels?.[ownerLabel] !== workloadResourceNameV1(agentId) ||
					!m.uid ||
					!m.resourceVersion
				)
					throw new Error("AGENT_VOLUME_OWNERSHIP_UNCONFIRMED");
				return {
					agentId,
					name,
					namespace: policy.namespace,
					uid: m.uid,
					resourceVersion: m.resourceVersion,
				};
			},
			async unreferenced(binding) {
				const namespace = policy.namespace;
				const [
					pods,
					controllers,
					deployments,
					replicaSets,
					daemonSets,
					jobs,
					cronJobs,
					pvc,
					sandboxReference,
				] = await Promise.all([
					client.list<V1Pod>("Pod", ""),
					client.list<V1StatefulSet>("StatefulSet", ""),
					apps.listNamespacedDeployment({ namespace }),
					apps.listNamespacedReplicaSet({ namespace }),
					apps.listNamespacedDaemonSet({ namespace }),
					batch.listNamespacedJob({ namespace }),
					batch.listNamespacedCronJob({ namespace }),
					client.read<V1PersistentVolumeClaim>(
						"PersistentVolumeClaim",
						binding.name,
					),
					agentVolumeHasSandboxDeclarationV1(config, namespace, binding.name),
				]);
				if (
					!pvc?.metadata?.uid ||
					pvc.metadata.uid !== binding.uid ||
					pvc.metadata.deletionTimestamp ||
					pvc.metadata.ownerReferences?.length ||
					pvc.status?.phase !== "Bound" ||
					!pvc.spec?.volumeName
				)
					return false;
				const name = workloadResourceNameV1(binding.agentId);
				const isStoppedAgent = (controller: V1StatefulSet) =>
					controller.metadata?.name === name &&
					controller.metadata?.uid === binding.controllerUid &&
					!controller.metadata.deletionTimestamp &&
					controller.metadata.annotations?.[agentAnnotation] ===
						binding.agentId &&
					controller.metadata.annotations?.["agent-infra.agora.io/fence"] ===
						String(binding.fence) &&
					controller.metadata.labels?.[revisionLabel] ===
						String(binding.workloadRevision) &&
					controller.spec?.replicas === 0 &&
					controller.status?.replicas === 0 &&
					controller.status.observedGeneration ===
						controller.metadata.generation;
				return (
					!sandboxReference &&
					controllers.some(isStoppedAgent) &&
					!agentVolumeHasControllerDeclarationV1(
						binding.name,
						[
							...pods.map(({ spec }) => spec),
							...[
								...deployments.items,
								...replicaSets.items,
								...daemonSets.items,
								...jobs.items,
							].map(({ spec }) => spec?.template?.spec),
							...cronJobs.items.map(
								({ spec }) => spec?.jobTemplate.spec?.template.spec,
							),
						],
						controllers,
						isStoppedAgent,
					) &&
					!(await agentVolumeHasClaimSourceV1(config, namespace, binding))
				);
			},
			async remove({ name, namespace, uid, resourceVersion }) {
				await client.delete({
					apiVersion: "v1",
					kind: "PersistentVolumeClaim",
					metadata: { name, namespace, uid, resourceVersion },
				});
			},
		},
	});
	return mode === "dry-run"
		? await command.dryRun(input)
		: mode === "execute"
			? await command.execute(input as AgentVolumeReclamationTargetV1)
			: await command.inspect(input as AgentVolumeReclamationTargetV1);
}

async function main() {
	const [mode, policyFile, inputFile, ...extra] = process.argv.slice(2);
	if (
		!policyFile ||
		!inputFile ||
		extra.length ||
		(mode !== "dry-run" && mode !== "execute" && mode !== "inspect")
	)
		throw new Error("AGENT_VOLUME_COMMAND_INVALID");
	const policy: {
		namespace: string;
		namespaceRef: string;
		retainedAgentIds: string[];
	} = JSON.parse(readFileSync(policyFile, "utf8"));
	const input: unknown = JSON.parse(readFileSync(inputFile, "utf8"));
	const databaseUrl = process.env.PLATFORM_DATABASE_URL;
	const owner = process.env.DEPLOYMENT_OWNER;
	const kubeconfig = process.env.KUBECONFIG;
	if (!databaseUrl || !owner || !kubeconfig)
		throw new Error("AGENT_VOLUME_OPERATOR_CONTEXT_REQUIRED");
	const config = new KubeConfig();
	config.loadFromFile(kubeconfig);
	const store = new PostgresAgentVolumeReclamationStoreV1(
		databaseUrl,
		policy.namespaceRef,
		owner,
	);
	try {
		const result = await runAgentVolumeReclamationV1(
			mode,
			policy,
			input,
			config,
			store,
		);
		process.stdout.write(
			`${JSON.stringify({ schemaVersion: 1, mode, result })}\n`,
		);
	} finally {
		await store.close();
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main().catch((error: unknown) => {
		const message =
			error instanceof Error && /^AGENT_VOLUME_[A-Z_]+$/u.test(error.message)
				? error.message
				: "AGENT_VOLUME_RECLAMATION_FAILED";
		process.stderr.write(
			`${message}; preserve the target and inspect before retry\n`,
		);
		process.exitCode = 1;
	});
}
