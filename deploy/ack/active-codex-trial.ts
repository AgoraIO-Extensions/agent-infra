import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

// Fixed mirror for the original isolated ACK installation.
export const isolatedAckMirrorPrefix = "hub.agoralab.co/server/eep/agent-infra";

export const codexTrialRepository = "ghcr.io/agoraio-extensions/agent-infra/agent-runtime-codex";

export function isolatedCodexMirrorReference(digest: string) {
	return isolatedAckMirrorPrefix + "/agent-runtime-codex@" + digest;
}

export function hasOnlyImagePullSecret(value: unknown, name: string) {
	return Array.isArray(value) && value.length === 1 && value[0]?.name === name &&
		Object.keys(value[0]).length === 1;
}

export function codexTrialImageDigest(reference: unknown): string | undefined {
	const prefix = `${codexTrialRepository}@`;
	if (typeof reference !== "string" || !reference.startsWith(prefix)) return undefined;
	const digest = reference.slice(prefix.length);
	return digest.match(/^sha256:[a-f0-9]{64}$/u)?.[0] === digest ? digest : undefined;
}

type WorkerPodSpec = {
	imagePullSecrets?: unknown;
	containers: {
		name: string;
		image: string;
		env?: { name: string; value?: string; valueFrom?: unknown }[];
		envFrom?: unknown[];
	}[];
};

interface WorkerResource {
	kind: "Pod" | "Deployment" | "ReplicaSet";
	spec: WorkerPodSpec & {
		replicas?: number;
		template?: { spec: WorkerPodSpec };
	};
	status?: { phase?: string; replicas?: number };
}

export function activeWorkerSpecs(items: WorkerResource[]) {
	return items
		.filter((item) =>
			item.kind === "Pod"
				? !["Failed", "Succeeded"].includes(item.status?.phase ?? "")
				: item.kind === "Deployment" ||
					item.spec.replicas !== 0 ||
					(item.status?.replicas ?? 0) > 0,
		)
		.map((item) =>
			item.kind === "Pod" ? item.spec : item.spec.template?.spec,
		);
}

/** Read both desired and still-running Worker bindings before a direct job creates resources. */
export function activeCodexTrialImage(
	namespace: string,
	kubeconfig: string,
	expectedPullSecret?: string,
): string | undefined {
	if (namespace !== "ack-community-m1-4405") return undefined;
	const bytes = execFileSync(
		"kubectl",
		[
			"--kubeconfig",
			kubeconfig,
			"-n",
			namespace,
			"get",
			"pods,deployments,replicasets",
			"-l",
			"app.kubernetes.io/component=platform-worker",
			"--request-timeout=15s",
			"-o",
			"json",
		],
		{ encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] },
	);
	const { items } = JSON.parse(bytes);
	assert(Array.isArray(items), "PREFLIGHT_TRIAL_WORKER_INVALID");
	const images = new Set<string | undefined>();
	for (const spec of activeWorkerSpecs(items)) {
		const workers = spec?.containers.filter(
			(c) => c.name === "platform-worker",
		);
		assert(
			workers?.length === 1 && !workers[0].envFrom?.length,
			"PREFLIGHT_TRIAL_WORKER_INVALID",
		);
		if (expectedPullSecret !== undefined)
			assert(hasOnlyImagePullSecret(spec?.imagePullSecrets, expectedPullSecret),
				"ACK_4405_QUALIFICATION_PULL_REFERENCE_MISMATCH");
		const env =
			workers[0].env?.filter(
				(e) => e.name === "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE",
			) ?? [];
		if (!env.length) {
			images.add(undefined);
			continue;
		}
		assert(
			env.length === 1 &&
				!env[0].valueFrom &&
				env[0].value && codexTrialImageDigest(env[0].value),
			"PREFLIGHT_TRIAL_WORKER_INVALID",
		);
		images.add(env[0].value);
	}
	assert(images.size <= 1, "PREFLIGHT_TRIAL_WORKER_INVALID");
	return images.values().next().value;
}
