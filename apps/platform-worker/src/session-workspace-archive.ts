import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	WorkspaceCheckpointOperationIdV1Schema,
	type WorkspaceCheckpointPodProfileV1,
	WorkspaceCheckpointPodProfileV1Schema,
} from "@agent-infra/contracts/files";
import {
	type SessionWorkspacePvcPortV1,
	sessionSandboxArchiveTokenV1,
} from "@agent-infra/platform-core";
import type { PostgresSessionWorkspaceReclamationStoreV1 } from "@agent-infra/platform-store";
import type {
	KubernetesObject,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
	V1Secret,
} from "@kubernetes/client-node";
import { agentWorkloadPodPlacementV1 } from "./agent-workload-placement.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import type { KubernetesWorkloadPolicyV1 } from "./kubernetes-runtime-adapter.js";
import { matchesNetworkPolicySpec } from "./kubernetes-runtime-comparison.js";
import {
	hasAdditionalEgressPolicyV1,
	workloadEgressRulesV1,
} from "./workload-network.js";

type Intent = NonNullable<
	Awaited<
		ReturnType<PostgresSessionWorkspaceReclamationStoreV1["readPvcArchive"]>
	>
>;

export function createSessionWorkspaceArchiver(input: {
	store: Pick<
		PostgresSessionWorkspaceReclamationStoreV1,
		| "pendingPvcArchives"
		| "withPvcArchiveLock"
		| "readPvcArchive"
		| "duePvcArchives"
		| "preparePvcArchive"
		| "authorizePvcArchiveCopy"
		| "releasePvcArchivePod"
		| "prepareArchivedPvcDeletion"
		| "completePvcArchive"
		| "completePvcArchiveOverLimit"
	>;
	pvc: SessionWorkspacePvcPortV1;
	client: WorkerKubernetesClientV1;
	admission?: {
		policy: KubernetesWorkloadPolicyV1;
		profile: WorkspaceCheckpointPodProfileV1;
		serviceToken: string;
	};
}) {
	const { store, pvc, client, admission } = input;
	const origin = admission?.policy.runtimeAuth?.fileExchangeOrigin;
	if (
		admission &&
		(!origin ||
			!admission.policy.fileExchangeEgress?.length ||
			client.namespace !== admission.profile.namespace)
	)
		throw new Error("WORKSPACE_ARCHIVE_CONFIGURATION_INVALID");
	const egress =
		admission &&
		workloadEgressRulesV1({
			fileExchangeEgress: admission.policy.fileExchangeEgress,
			dnsEgress: admission.policy.dnsEgress,
		});
	let afterCandidate = "";
	let afterIntent = "";

	function assertOwned(
		resource: KubernetesObject,
		metadata: NonNullable<KubernetesObject["metadata"]>,
	) {
		if (
			resource.metadata?.name !== metadata.name ||
			resource.metadata?.namespace !== metadata.namespace ||
			!resource.metadata?.uid ||
			!resource.metadata.resourceVersion ||
			Object.entries(metadata.labels ?? {}).some(
				([key, value]) => resource.metadata?.labels?.[key] !== value,
			)
		)
			throw new Error("WORKSPACE_ARCHIVE_RESOURCE_CONFLICT");
	}

	async function isUnmounted(target: Intent["target"], converter?: string) {
		const pods = await client.list<V1Pod>("Pod", "");
		return pods.every(
			(pod) =>
				pod.metadata?.name === converter ||
				!pod.spec?.volumes?.some(
					(volume) => volume.persistentVolumeClaim?.claimName === target.name,
				),
		);
	}

	async function reconcile(intent: Intent) {
		const { target, operationId } = intent;
		const profile = WorkspaceCheckpointPodProfileV1Schema.parse(intent.profile);
		if (
			profile.namespace !== target.namespace ||
			target.namespace !== client.namespace
		)
			throw new Error("WORKSPACE_ARCHIVE_PROFILE_CONFLICT");
		const name = `${target.name}-cold-archive`;
		const labels = { "agent-infra.agora.io/workspace-archive": operationId };
		const metadata = { name, namespace: target.namespace, labels };
		const credentialPrefix = `${name}-auth-`;
		const requireOriginal = async () => {
			const current = await client.read<V1PersistentVolumeClaim>(
				"PersistentVolumeClaim",
				target.name,
			);
			if (
				current?.metadata?.uid !== target.uid ||
				current.metadata.resourceVersion !== target.resourceVersion ||
				current.metadata.deletionTimestamp ||
				!current.metadata.finalizers?.includes(
					"kubernetes.io/pvc-protection",
				) ||
				current.status?.phase !== "Bound" ||
				!current.spec?.volumeName
			)
				throw new Error("WORKSPACE_ARCHIVE_PVC_IDENTITY_CONFLICT");
		};

		const removeNetwork = async () => {
			const current = await client.read<V1NetworkPolicy>("NetworkPolicy", name);
			if (!current) return;
			assertOwned(current, metadata);
			await client.delete(current);
		};

		const pod = await client.read<V1Pod>("Pod", name);
		let podUid: string | undefined;
		let credentialName: string | undefined;
		if (pod) {
			assertOwned(pod, metadata);
			podUid = pod.metadata?.uid;
			const volume = pod.spec?.volumes?.find(
				(volume) => volume.name === "source",
			)?.persistentVolumeClaim;
			const credential = pod.spec?.volumes?.find(
				(volume) => volume.name === "token",
			)?.secret;
			credentialName = credential?.secretName;
			const container = pod.spec?.containers[0];
			if (
				volume?.claimName !== target.name ||
				volume.readOnly !== true ||
				!credentialName?.startsWith(credentialPrefix) ||
				!WorkspaceCheckpointOperationIdV1Schema.safeParse(
					credentialName.slice(credentialPrefix.length),
				).success ||
				credential?.optional === true ||
				!podUid ||
				pod.metadata?.deletionTimestamp ||
				pod.spec?.containers.length !== 1 ||
				container?.image !== profile.initImage ||
				!isDeepStrictEqual(container.command, [
					"node",
					"/app/dist/workspaceCheckpointArchive.mjs",
				]) ||
				!container.volumeMounts?.some(
					(mount) =>
						mount.name === "source" &&
						mount.mountPath === "/archive-source" &&
						mount.readOnly === true,
				) ||
				!container.volumeMounts?.some(
					(mount) =>
						mount.name === "token" &&
						mount.mountPath === "/archive-credentials" &&
						mount.readOnly === true,
				) ||
				container.env?.find((env) => env.name === "PLATFORM_CHECKPOINT_POD_UID")
					?.valueFrom?.fieldRef?.fieldPath !== "metadata.uid" ||
				(intent.podUid && intent.podUid !== podUid)
			)
				throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");
		}

		if (intent.result?.outcome === "over_limit") {
			await requireOriginal();
			if (pod) {
				await client.delete(pod);
				return;
			}
			if (!(await isUnmounted(target)))
				throw new Error("WORKSPACE_ARCHIVE_SOURCE_MOUNTED");
			await removeNetwork();
			await store.completePvcArchiveOverLimit(intent);
			return;
		}
		if (!admission || !origin || !egress) return;
		const { policy, serviceToken } = admission;

		const network: V1NetworkPolicy = {
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata,
			spec: {
				podSelector: { matchLabels: labels },
				policyTypes: ["Ingress", "Egress"],
				ingress: [],
				egress,
			},
		};
		const ensureNetwork = async (
			podLabels: Readonly<Record<string, string>>,
			launch = false,
		) => {
			const current = await client.read<V1NetworkPolicy>("NetworkPolicy", name);
			if (current) {
				assertOwned(current, metadata);
				if (
					!matchesNetworkPolicySpec(
						current.spec && {
							...current.spec,
							ingress: current.spec.ingress ?? [],
						},
						network.spec,
					)
				)
					throw new Error("WORKSPACE_ARCHIVE_NETWORK_CONFLICT");
			} else if (launch) await client.create(network);
			else throw new Error("WORKSPACE_ARCHIVE_NETWORK_CONFLICT");
			if (
				hasAdditionalEgressPolicyV1(
					await client.list<V1NetworkPolicy>("NetworkPolicy", ""),
					network,
					podLabels,
				)
			)
				throw new Error("WORKSPACE_ARCHIVE_NETWORK_CONFLICT");
		};

		if (intent.phase === "copy" && pod?.status?.phase === "Failed") {
			await requireOriginal();
			await client.delete(pod);
			return;
		}
		if (intent.phase === "copy" && !pod && intent.podUid) {
			if (!(await isUnmounted(target)))
				throw new Error("WORKSPACE_ARCHIVE_SOURCE_MOUNTED");
			await requireOriginal();
			// A departed Pod cannot keep its upload authority. A new Pod must
			// independently prove it mounted the same protected source.
			await store.releasePvcArchivePod(intent, intent.podUid);
			return;
		}
		if (
			intent.phase === "copy" &&
			(intent.result?.outcome !== "saved" || pod?.status?.phase !== "Succeeded")
		) {
			if (pod && podUid && credentialName) {
				if (!(await isUnmounted(target, name)))
					throw new Error("WORKSPACE_ARCHIVE_SOURCE_MOUNTED");
				await requireOriginal();
				await ensureNetwork(pod.metadata?.labels ?? {});
				const credentialMetadata = { ...metadata, name: credentialName };
				const ownerReferences = [
					{ apiVersion: "v1", kind: "Pod", name, uid: podUid },
				];
				const credential = await client.readMetadata?.(
					"Secret",
					credentialName,
				);
				if (credential) {
					assertOwned(credential, credentialMetadata);
					const owners = credential.metadata?.ownerReferences;
					const [owner] = owners ?? [];
					if (
						owners?.length !== 1 ||
						owner?.apiVersion !== "v1" ||
						owner.kind !== "Pod" ||
						owner.name !== name ||
						owner.uid !== podUid
					)
						throw new Error("WORKSPACE_ARCHIVE_RESOURCE_CONFLICT");
				} else {
					// Kubernetes assigns the UID at creation and starts the container
					// only after this mandatory, Pod-bound Secret can be mounted.
					const token = sessionSandboxArchiveTokenV1(
						serviceToken,
						{
							namespace: target.namespace,
							sandboxId: target.sandboxId,
							generation: target.sessionGeneration,
							resourceFence: target.resourceFence,
						},
						operationId,
						podUid,
					);
					await client.create<V1Secret>({
						apiVersion: "v1",
						kind: "Secret",
						metadata: { ...credentialMetadata, ownerReferences },
						immutable: true,
						stringData: { token },
					});
					return;
				}
				// A running container proves Kubernetes mounted the read-only
				// claim. Its protection finalizer prevents replacement during use.
				if (
					pod.status?.containerStatuses?.some(
						(status) => status.name === "archive" && status.state?.running,
					)
				)
					await store.authorizePvcArchiveCopy(intent, podUid);
				return;
			}
			if (intent.podUid) throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");
			if (!(await isUnmounted(target)))
				throw new Error("WORKSPACE_ARCHIVE_SOURCE_MOUNTED");
			await ensureNetwork(labels, true);
			await requireOriginal();
			await client.create<V1Pod>({
				apiVersion: "v1",
				kind: "Pod",
				metadata,
				spec: {
					...agentWorkloadPodPlacementV1(policy.piSessionPlacement),
					restartPolicy: "OnFailure",
					activeDeadlineSeconds: 3600,
					automountServiceAccountToken: false,
					enableServiceLinks: false,
					...(policy.imagePullSecretName && {
						imagePullSecrets: [{ name: policy.imagePullSecretName }],
					}),
					securityContext: {
						runAsNonRoot: true,
						runAsUser: 1000,
						runAsGroup: 1000,
						seccompProfile: { type: "RuntimeDefault" },
					},
					containers: [
						{
							name: "archive",
							image: profile.initImage,
							command: ["node", "/app/dist/workspaceCheckpointArchive.mjs"],
							securityContext: {
								allowPrivilegeEscalation: false,
								readOnlyRootFilesystem: true,
								capabilities: { drop: ["ALL"] },
							},
							resources: {
								requests: {
									cpu: "100m",
									memory: "128Mi",
									"ephemeral-storage": String(profile.ephemeralStorageBytes),
								},
								limits: {
									memory: "512Mi",
									"ephemeral-storage": String(profile.ephemeralStorageBytes),
								},
							},
							env: [
								{
									name: "PLATFORM_CHECKPOINT_POD_UID",
									valueFrom: { fieldRef: { fieldPath: "metadata.uid" } },
								},
								{
									name: "PLATFORM_CHECKPOINT_SESSION",
									value: target.sessionId,
								},

								{ name: "PLATFORM_CHECKPOINT_AGENT", value: target.agentId },
								{
									name: "PLATFORM_CHECKPOINT_GENERATION",
									value: String(target.sessionGeneration),
								},
								{ name: "PLATFORM_CHECKPOINT_OPERATION", value: operationId },
								{ name: "PLATFORM_CHECKPOINT_ORIGIN", value: origin },
							],
							volumeMounts: [
								{
									name: "source",
									mountPath: "/archive-source",
									readOnly: true,
								},
								{ name: "scratch", mountPath: "/archive-scratch" },
								{
									name: "token",
									mountPath: "/archive-credentials",
									readOnly: true,
								},
							],
						},
					],
					volumes: [
						{
							name: "source",
							persistentVolumeClaim: { claimName: target.name, readOnly: true },
						},
						{
							name: "scratch",
							emptyDir: { sizeLimit: String(profile.volumeBytes) },
						},
						{
							name: "token",
							secret: { secretName: `${credentialPrefix}${randomUUID()}` },
						},
					],
				},
			});
			return;
		}

		if (intent.phase === "copy") {
			if (!pod || !podUid || pod.status?.phase !== "Succeeded")
				throw new Error("WORKSPACE_ARCHIVE_COPY_UNCONFIRMED");
			if (!(await isUnmounted(target, name)))
				throw new Error("WORKSPACE_ARCHIVE_SOURCE_MOUNTED");
			await requireOriginal();
			await store.prepareArchivedPvcDeletion(intent, podUid);
		}
		if (pod) {
			if (pod.status?.phase !== "Succeeded") return;
			await client.delete(pod);
			return;
		}
		if (!(await isUnmounted(target)))
			throw new Error("WORKSPACE_ARCHIVE_SOURCE_MOUNTED");
		const currentPvc = await pvc.read(target.name);
		if (currentPvc?.uid !== target.uid && currentPvc !== null)
			throw new Error("WORKSPACE_ARCHIVE_PVC_IDENTITY_CONFLICT");
		if (!intent.podUid) throw new Error("WORKSPACE_ARCHIVE_POD_CONFLICT");
		await store.prepareArchivedPvcDeletion(intent, intent.podUid);
		if (currentPvc) {
			await requireOriginal();
			await pvc.delete(target);
		}
		if (await pvc.read(target.name)) return;
		// A converter's Secret is collected by its Kubernetes Pod owner reference.
		await removeNetwork();
		await store.completePvcArchive(intent);
	}

	async function resume(intent: Intent, signal: AbortSignal) {
		await store.withPvcArchiveLock(intent.operationId, async () => {
			const current = await store.readPvcArchive(intent.target.sandboxId);
			if (!signal.aborted && current?.operationId === intent.operationId)
				await reconcile(current);
		});
	}

	return {
		async runOnce(signal: AbortSignal) {
			const pending = await store.pendingPvcArchives(afterIntent);
			afterIntent = pending.next;
			for (const entry of pending.targets) {
				if (signal.aborted) return;
				if (!admission && entry.result?.outcome !== "over_limit") continue;
				await resume(entry, signal).catch(() =>
					console.warn("WORKSPACE_ARCHIVE_UNCONFIRMED", entry.target.sandboxId),
				);
			}
			if (!admission) return;
			const due = await store.duePvcArchives(afterCandidate);
			afterCandidate = due.next;
			for (const candidate of due.candidates) {
				if (signal.aborted) return;
				try {
					const current = await pvc.read(candidate.name);
					if (
						current?.uid === candidate.uid &&
						!signal.aborted &&
						(await isUnmounted({
							...candidate,
							resourceVersion: current.resourceVersion,
						}))
					) {
						const initial = await store.preparePvcArchive(
							{ ...candidate, resourceVersion: current.resourceVersion },
							admission.profile,
						);
						if (initial) await resume(initial, signal);
					}
				} catch {
					console.warn("WORKSPACE_ARCHIVE_NOT_STARTED", candidate.sandboxId);
				}
			}
		},
	};
}
