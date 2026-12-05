import {
	type WorkspaceCheckpointRestoreAdmissionV1,
	WorkspaceCheckpointRestoreEvidenceV1Schema,
} from "@agent-infra/contracts/files";
import type { V1Pod, V1PodSpec } from "@kubernetes/client-node";
import { WorkloadKubernetesError } from "./kubernetes-client.js";

export const checkpointAcceptanceNamespaceEnvV1 =
	"AGENT_INFRA_RUNTIME_CHECKPOINT_NAMESPACE";
export const checkpointRestoreContainerV1 = "workspace-checkpoint-restore";
export const checkpointRestoreCommandV1 = [
	"node",
	"/app/dist/workspaceCheckpointInit.mjs",
];
const receipt = {
	name: "workspace-checkpoint-receipt",
	mountPath: "/run/workspace-checkpoint",
};

export type CheckpointPodSettingsV1 = {
	readonly volumeBytes: number;
	readonly ephemeralStorageBytes: number;
	readonly initImage: string;
	readonly restore?: WorkspaceCheckpointRestoreAdmissionV1;
};

export function observeWorkspaceCheckpointRestoreV1(
	pod: V1Pod,
	expected?: WorkspaceCheckpointRestoreAdmissionV1,
) {
	const init = pod.status?.initContainerStatuses?.find(
		({ name }) => name === checkpointRestoreContainerV1,
	);
	const done = init?.state?.terminated;
	if (!done)
		return {
			status: init?.lastState?.terminated?.exitCode ? "failed" : "pending",
		} as const;
	if (done.exitCode !== 0 || !done.message || done.message.length > 1024)
		return { status: "failed" } as const;
	try {
		const proof = WorkspaceCheckpointRestoreEvidenceV1Schema.parse(
			JSON.parse(done.message),
		);
		if (
			proof.podUid !== pod.metadata?.uid ||
			proof.sequence !== (expected?.sequence ?? 0) ||
			("chainSha256" in proof ? proof.chainSha256 : undefined) !==
				(expected && "chainSha256" in expected
					? expected.chainSha256
					: undefined)
		)
			return { status: "failed" } as const;
		return { status: "complete", proof } as const;
	} catch {
		return { status: "failed" } as const;
	}
}

export function addWorkspaceCheckpointRestoreV1(input: {
	settings: CheckpointPodSettingsV1;
	pod: V1PodSpec;
	namespace: string;
	sessionId: string;
	sandboxId: string;
	sessionGeneration: number;
	resourceFence: number;
	secretName: string;
	origin?: string;
}) {
	const { pod, settings, sessionId, secretName, origin } = input;
	const host = pod.containers[0];
	if (!host || !pod.volumes) throw new WorkloadKubernetesError("policy");
	const storage = {
		"ephemeral-storage": String(settings.ephemeralStorageBytes),
	};
	host.resources = {
		requests: { ...host.resources?.requests, ...storage },
		limits: { ...host.resources?.limits, ...storage },
	};
	host.volumeMounts?.push({ ...receipt, readOnly: true });
	host.env?.push(
		{
			name: "AGENT_INFRA_RUNTIME_CHECKPOINT_RESTORE",
			value: `${receipt.mountPath}/restore.json`,
		},
		{
			name: "AGENT_INFRA_RUNTIME_CHECKPOINT_BINDING",
			value: JSON.stringify({
				sessionId,
				sandboxId: input.sandboxId,
				sessionGeneration: input.sessionGeneration,
				resourceFence: input.resourceFence,
			}),
		},
		{
			name: "AGENT_INFRA_RUNTIME_CHECKPOINT_POD_UID",
			valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.uid" } },
		},
	);
	if (input.namespace === "agent-infra-preview-p1")
		host.env?.push({
			name: checkpointAcceptanceNamespaceEnvV1,
			valueFrom: {
				fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" },
			},
		});
	pod.volumes.push({
		name: receipt.name,
		emptyDir: { medium: "Memory", sizeLimit: "1Mi" },
	});
	const restore = settings.restore;
	const env = [
		{
			name: "PLATFORM_CHECKPOINT_POD_UID",
			valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.uid" } },
		},
	];
	pod.initContainers = [
		{
			name: checkpointRestoreContainerV1,
			image: settings.initImage,
			imagePullPolicy: "IfNotPresent",
			command: checkpointRestoreCommandV1,
			terminationMessagePolicy: "File",
			terminationMessagePath: "/dev/termination-log",
			env: restore
				? [
						...env,
						{ name: "PLATFORM_CHECKPOINT_ORIGIN", value: origin },
						{ name: "PLATFORM_CHECKPOINT_SESSION", value: sessionId },
						{
							name: "PLATFORM_CHECKPOINT_OPERATION",
							value: restore.operationId,
						},
						{
							name: "PLATFORM_CHECKPOINT_SEQUENCE",
							value: String(restore.sequence),
						},
						...("chainSha256" in restore
							? [
									{
										name: "PLATFORM_CHECKPOINT_CHAIN_SHA256",
										value: restore.chainSha256,
									},
								]
							: []),
						{
							name: "PLATFORM_CHECKPOINT_FILE_TOKEN",
							valueFrom: {
								secretKeyRef: { name: secretName, key: "file-exchange-token" },
							},
						},
					]
				: env,
			resources: {
				requests: { cpu: "100m", memory: "128Mi", ...storage },
				limits: { cpu: "1", memory: "256Mi", ...storage },
			},
			securityContext: {
				runAsNonRoot: true,
				runAsUser: 1000,
				runAsGroup: 1000,
				readOnlyRootFilesystem: true,
				allowPrivilegeEscalation: false,
				capabilities: { drop: ["ALL"] },
				seccompProfile: { type: "RuntimeDefault" },
			},
			volumeMounts: [
				{ name: "workspace", mountPath: "/restore/workspace" },
				receipt,
			],
		},
		...(pod.initContainers ?? []),
	];
}
