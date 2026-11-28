import { createHash } from "node:crypto";
import { maintenanceConsumerDigestsV1 } from "@agent-infra/model-catalog";
import {
	acsPodMetadataV1,
	matchesComputePodMetadataV1,
} from "@agent-infra/platform-core";
import type { PostgresAgentConfigurationQueryV1 } from "@agent-infra/platform-store";
import type {
	V1Job,
	V1PersistentVolumeClaim,
	V1Pod,
} from "@kubernetes/client-node";
import {
	acceptsAdoptedAgentWorkloadPlacementV1,
	agentWorkloadPlacementRecordV1,
	agentWorkloadPodPlacementV1,
	agentWorkloadPlacementAnnotationV1 as placementKey,
} from "./agent-workload-placement.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import { workloadImagePullSpecV1 } from "./kubernetes-runtime-comparison.js";
import {
	assertMaintenancePodCompute,
	assertMaintenanceResourceOwnership,
	ensureMaintenanceResource,
	type MaintenanceWorkloadOptions,
	maintenanceWorkload,
} from "./maintenance-terminal-workload.js";
import { workloadResourceNameV1 } from "./workload-resource-name.js";

const agentLabel = "agent-infra.agora.io/agent";
export const maintenanceViewClaim = (agentId: string) =>
	`${workloadResourceNameV1(agentId)}-views`;
type NativeProject = "claude" | "codex" | "opencode" | "opencode-paseo" | "pi";
export interface MaintenanceViewBinding {
	agentId: string;
	sessionId: string;
	sandboxId: string;
}
export function createSessionMaintenanceViews(
	client: WorkerKubernetesClientV1,
	settings: Omit<MaintenanceWorkloadOptions, "directoryId">,
	consumerImages: string,
	store: Pick<
		PostgresAgentConfigurationQueryV1,
		"readSessionMaintenanceBinding" | "recordMaintenanceView"
	>,
) {
	const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
	function metadata(agentId: string, name: string) {
		return {
			namespace: client.namespace,
			name,
			labels: {
				"app.kubernetes.io/component": "agent-maintenance-view",
				...(settings.placement
					? { [agentLabel]: workloadResourceNameV1(agentId) }
					: {}),
				"app.kubernetes.io/instance": settings.release ?? "agent-infra",
				"agent-infra.agora.io/maintenance-directory":
					workloadResourceNameV1(agentId),
			},
		};
	}
	async function volumeUid(agentId: string, provision: boolean) {
		const claim: V1PersistentVolumeClaim = {
			apiVersion: "v1",
			kind: "PersistentVolumeClaim",
			metadata: metadata(agentId, maintenanceViewClaim(agentId)),
			spec: {
				storageClassName: settings.storageClass,
				accessModes: ["ReadWriteMany"],
				resources: { requests: { storage: "1Gi" } },
			},
		};
		const actual = provision
			? await ensureMaintenanceResource(client, claim)
			: await client.read<V1PersistentVolumeClaim>(
					"PersistentVolumeClaim",
					maintenanceViewClaim(agentId),
				);
		if (!actual) throw new Error("Missing maintenance view volume");
		if (!provision) assertMaintenanceResourceOwnership(actual, claim);
		if (
			actual.metadata?.deletionTimestamp ||
			actual.spec?.storageClassName !== settings.storageClass ||
			!actual.spec.accessModes?.includes("ReadWriteMany") ||
			actual.spec.dataSource ||
			actual.spec.dataSourceRef
		)
			throw new Error("Invalid maintenance view volume");
		const uid = actual.metadata?.uid;
		if (!uid) throw new Error("Missing view volume identity");
		return uid;
	}
	return {
		consumerDigests: maintenanceConsumerDigestsV1(consumerImages),

		reserve: (agentId: string) => volumeUid(agentId, true),
		async isPublished(
			agentId: string,
			binding: NonNullable<
				Awaited<ReturnType<typeof store.readSessionMaintenanceBinding>>
			>,
		) {
			const uid = await volumeUid(agentId, false);
			return (
				!binding.directoryId ||
				(binding.receipt?.claimUid === uid &&
					/^[0-9a-f]{64}$/.test(binding.receipt.digest))
			);
		},
		async bind(
			scope: MaintenanceViewBinding,
			resourceFence: number,
			nativeProject?: NativeProject,
		) {
			if (!uuid.test(scope.sandboxId))
				throw new Error("Invalid maintenance Sandbox");
			const binding = await store.readSessionMaintenanceBinding(scope);
			if (!binding)
				throw new Error("Missing original maintenance view binding");
			const directory = binding.directoryId;
			const claimUid = await volumeUid(scope.agentId, true);
			if (!directory) return true;
			const receipt = binding.receipt;
			if (receipt && receipt.claimUid !== claimUid)
				throw new Error("Original view volume disappeared");
			const fenceKey = createHash("sha256")
				.update(`${scope.sandboxId}/${resourceFence}`)
				.digest("hex")
				.slice(0, 40);
			const project =
				nativeProject === "opencode-paseo" ? "opencode" : nativeProject;
			// Both Worker versions finish the original Job under its existing UID and argv.
			const original = await runSnapshotJob(
				scope,
				directory,
				project,
				receipt ? `maint-check-${fenceKey}` : `maint-view-${scope.sandboxId}`,
				receipt ?? undefined,
			);
			if (!original) return false;
			if (nativeProject === "opencode-paseo") {
				// Only the immutable view is mounted when adding references for the SDK.
				const references = await runSnapshotJob(
					scope,
					directory,
					project,
					`maint-refs-${fenceKey}`,
					{ digest: original.digest, includeReferences: true },
				);
				if (!references) return false;
			}
			if (!receipt) {
				await store.recordMaintenanceView(scope, directory, {
					claimUid,
					digest: original.digest,
				});
				await client.delete(original.job).catch(() => undefined);
			}
			return true;
		},
	};

	async function runSnapshotJob(
		scope: MaintenanceViewBinding,
		directory: string,
		project: Exclude<NativeProject, "opencode-paseo"> | undefined,
		name: string,
		verify?: { digest: string; includeReferences?: true },
	) {
		const meta = metadata(scope.agentId, name);
		const placement = settings.placement;
		const compute = placement?.compute ?? "eci";
		const computeMetadata = acsPodMetadataV1(compute);
		const record = agentWorkloadPlacementRecordV1(placement);
		const containerName = placement ? `snapshot-${compute}` : "snapshot";
		let sourceVolume:
			| {
					name: string;
					persistentVolumeClaim: { claimName: string; readOnly: true };
			  }
			| { name: string; emptyDir: Record<string, never> } = {
			name: "source",
			emptyDir: {},
		};
		if (!verify) {
			const sourceClaim = maintenanceWorkload({
				...settings,
				directoryId: directory,
			}).claim;
			const actual = await ensureMaintenanceResource(client, sourceClaim);
			if (
				actual.spec?.storageClassName !== settings.storageClass ||
				actual.spec.dataSource ||
				actual.spec.dataSourceRef ||
				actual.metadata?.deletionTimestamp
			)
				throw new Error("Invalid deployment source");
			sourceVolume = {
				name: "source",
				persistentVolumeClaim: {
					claimName: `maint-${directory}`,
					readOnly: true,
				},
			};
		}
		const command = [
			"node",
			"/app/dist/maintenance-view.mjs",
			...(project ? [`--${project}-native`] : []),
			scope.sandboxId,
			...(verify ? [verify.digest] : []),
			...(verify?.includeReferences ? ["--skill-references"] : []),
		];
		const job: V1Job = {
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: { ...meta, ...(placement ? { annotations: record } : {}) },
			spec: {
				ttlSecondsAfterFinished: 300,
				backoffLimit: 2,
				activeDeadlineSeconds: 180,
				template: {
					metadata: {
						labels: { ...meta.labels, ...computeMetadata.labels },
						...(placement
							? { annotations: { ...record, ...computeMetadata.annotations } }
							: {}),
					},
					spec: {
						automountServiceAccountToken: false,
						enableServiceLinks: false,
						restartPolicy: "Never",
						...agentWorkloadPodPlacementV1(settings.placement),
						...workloadImagePullSpecV1(settings.imagePullSecretName),
						securityContext: {
							runAsNonRoot: true,
							runAsUser: 1000,
							runAsGroup: 1000,
							seccompProfile: { type: "RuntimeDefault" },
						},
						containers: [
							{
								name: containerName,
								image: settings.image,
								command,
								securityContext: {
									allowPrivilegeEscalation: false,
									readOnlyRootFilesystem: true,
									capabilities: { drop: ["ALL"] },
								},
								resources: {
									requests: { cpu: "100m", memory: "128Mi" },
									limits: { cpu: "1", memory: "256Mi" },
								},
								volumeMounts: [
									{ name: "source", mountPath: "/source", readOnly: true },
									{ name: "views", mountPath: "/views" },
								],
							},
						],
						volumes: [
							sourceVolume,
							{
								name: "views",
								persistentVolumeClaim: {
									claimName: maintenanceViewClaim(scope.agentId),
								},
							},
						],
					},
				},
			},
		};
		const actual = await ensureMaintenanceResource(
			client,
			job,
			async (created) => {
				if (
					created.metadata?.annotations?.[placementKey] ===
						record[placementKey] &&
					created.spec?.template.metadata?.annotations?.[placementKey] ===
						record[placementKey] &&
					created.spec?.template.spec?.containers[0]?.name === containerName &&
					created.metadata?.labels?.[agentLabel] === meta.labels[agentLabel]
				)
					return;
				// Only remove the rejected create response, with its UID/resourceVersion preconditions.
				await client.delete(created);
				throw new Error("Invalid maintenance snapshot placement");
			},
		);
		const recorded = actual.metadata?.annotations?.[placementKey];
		const labels = actual.metadata?.labels;
		const owner = labels?.[agentLabel];
		if (!actual.spec) throw new Error("Invalid maintenance snapshot Pod");
		const template = actual.spec.template;
		const templateRecord = template?.metadata?.annotations?.[placementKey];
		// The fixed Job's container name separates new cloud Jobs from pre-record snapshots across retries.
		const receiptContainer = template?.spec?.containers[0]?.name;
		const legacyContainer = receiptContainer === "snapshot";
		const matchesJobLabels = (candidate: V1Pod["metadata"]) =>
			[
				agentLabel,
				"agent-infra.agora.io/maintenance-directory",
				"app.kubernetes.io/instance",
				"app.kubernetes.io/component",
			].every((key) => candidate?.labels?.[key] === labels?.[key]);
		// Workers before placement records wrote the Agent owner and exact ECI template.
		const originalRecord =
			recorded ??
			(owner === undefined || !legacyContainer
				? undefined
				: template?.spec?.nodeSelector?.["kubernetes.io/arch"]);
		const originalCompute = originalRecord === "acs:amd64" ? "acs" : "eci";
		if (
			(actual.spec.suspend && originalRecord !== undefined) ||
			(!legacyContainer &&
				(!recorded || receiptContainer !== `snapshot-${originalCompute}`)) ||
			((!legacyContainer || templateRecord !== undefined) &&
				recorded !== templateRecord) ||
			(owner !== undefined &&
				(owner !== workloadResourceNameV1(scope.agentId) ||
					originalRecord === undefined)) ||
			(owner === undefined && recorded !== undefined) ||
			!matchesJobLabels(template?.metadata) ||
			!matchesComputePodMetadataV1(originalCompute, template?.metadata) ||
			(recorded === undefined &&
				Object.keys(acsPodMetadataV1("acs").annotations).some((key) =>
					Object.hasOwn(template?.metadata?.annotations ?? {}, key),
				))
		)
			throw new Error("Invalid maintenance snapshot placement");
		const complete = actual.status?.conditions?.some(
			(c) => c.type === "Complete" && c.status === "True",
		);
		const checkPod = (spec: V1Pod["spec"], live: boolean) => {
			if (
				originalRecord !== undefined || placement !== undefined
					? !acceptsAdoptedAgentWorkloadPlacementV1(
							undefined,
							originalRecord,
							spec,
							live,
						)
					: spec?.nodeSelector?.type === "virtual-kubelet" ||
						spec?.tolerations?.some(
							(t) =>
								t.key === "virtual-kubelet.io/provider" &&
								t.value === "alibabacloud",
						)
			)
				throw new Error("Invalid maintenance snapshot placement");
			const container = spec?.containers[0];
			if (
				!spec ||
				!container ||
				spec.hostIPC ||
				spec.hostPID ||
				spec.hostNetwork ||
				spec.shareProcessNamespace ||
				spec.automountServiceAccountToken !== false ||
				spec.enableServiceLinks !== false ||
				spec.containers.length !== 1 ||
				spec.initContainers?.length ||
				spec.ephemeralContainers?.length ||
				spec.securityContext?.runAsUser !== 1000 ||
				spec.securityContext.runAsGroup !== 1000 ||
				!spec.securityContext.runAsNonRoot ||
				spec.securityContext.seccompProfile?.type !== "RuntimeDefault" ||
				container.name !== receiptContainer ||
				container.image !== settings.image ||
				JSON.stringify(container.command) !== JSON.stringify(command) ||
				container.args?.length ||
				container.env?.length ||
				container.envFrom?.length ||
				container.lifecycle ||
				container.volumeDevices?.length ||
				container.securityContext?.privileged ||
				container.securityContext?.allowPrivilegeEscalation !== false ||
				container.securityContext.readOnlyRootFilesystem !== true ||
				container.securityContext.capabilities?.add?.length ||
				!container.securityContext.capabilities?.drop?.includes("ALL") ||
				(container.securityContext.runAsUser !== undefined &&
					container.securityContext.runAsUser !== 1000) ||
				spec.volumes?.length !== 2 ||
				!spec.volumes.some(
					(v) =>
						v.name === "views" &&
						v.persistentVolumeClaim?.claimName ===
							maintenanceViewClaim(scope.agentId) &&
						!v.persistentVolumeClaim.readOnly,
				) ||
				!spec.volumes.some(
					(v) =>
						v.name === "source" &&
						(verify
							? v.emptyDir != null
							: v.persistentVolumeClaim?.claimName === `maint-${directory}` &&
								v.persistentVolumeClaim.readOnly === true),
				) ||
				container.volumeMounts?.length !== 2 ||
				!container.volumeMounts.every(
					(m) =>
						!m.subPath &&
						!m.subPathExpr &&
						(!m.mountPropagation || m.mountPropagation === "None") &&
						((m.name === "views" && m.mountPath === "/views" && !m.readOnly) ||
							(m.name === "source" &&
								m.mountPath === "/source" &&
								m.readOnly === true)),
				)
			)
				throw new Error("Invalid maintenance snapshot Pod");
		};
		checkPod(actual.spec?.template.spec, false);
		if (actual.metadata?.deletionTimestamp) return undefined;
		const failed = actual.status?.conditions?.some(
			(c) => c.type === "Failed" && c.status === "True",
		);
		if (
			actual.spec.suspend ||
			(!complete &&
				!failed &&
				originalRecord === undefined &&
				placement?.legacyUnplaced === "reject")
		) {
			// Removing this UID from the active component also fences readers rolled back to the old Worker.
			await client.replace<V1Job>({
				...actual,
				metadata: {
					...actual.metadata,
					labels: {
						...labels,
						"app.kubernetes.io/component": "agent-maintenance-view-retired",
					},
				},
				spec: {
					...actual.spec,
					suspend: false,
					parallelism: 0,
					activeDeadlineSeconds: 1,
					ttlSecondsAfterFinished: 0,
				},
			});
			return undefined;
		}
		if (failed) throw new Error("Maintenance view preparation failed");
		if (!complete) return undefined;
		const jobUid = actual.metadata?.uid;
		if (!jobUid) throw new Error("Missing maintenance Job identity");
		const pods = await client.list<V1Pod>(
			"Pod",
			`batch.kubernetes.io/controller-uid=${jobUid}`,
		);
		const result = pods
			.filter(
				(p) =>
					p.metadata?.namespace === client.namespace &&
					p.metadata.ownerReferences?.some(
						(o) =>
							o.controller === true &&
							o.kind === "Job" &&
							o.name === name &&
							o.uid === jobUid,
					),
			)
			.map((p) => {
				checkPod(p.spec, true);
				if (p.status?.phase !== "Succeeded") return undefined;
				const completed = p.status.containerStatuses?.find(
					(c) =>
						c.name === receiptContainer && c.state?.terminated?.exitCode === 0,
				);
				if (completed) {
					if (
						!matchesJobLabels(p.metadata) ||
						p.metadata?.annotations?.[placementKey] !== templateRecord ||
						!matchesComputePodMetadataV1(originalCompute, p.metadata)
					)
						throw new Error("Invalid maintenance snapshot placement");
					if (originalRecord !== undefined)
						assertMaintenancePodCompute(p, originalCompute);
				}
				return completed;
			})
			.find((completed) => completed !== undefined);
		const digest = result?.state?.terminated?.message;
		if (!digest || !/^[a-f0-9]{64}$/.test(digest))
			throw new Error("Missing maintenance view digest");
		if (verify && verify.digest !== digest)
			throw new Error("View digest differs from the Session");
		return { job: actual, digest };
	}
}
