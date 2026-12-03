import { setTimeout } from "node:timers/promises";
import {
	registeredSessionPodToken,
	requestCorePodAdmission,
} from "@agent-infra/agent-runtime";
import {
	SessionVolumeUsageV1Schema,
	sessionVolumeMountPath,
	sessionVolumePodUidHeader,
	sessionVolumeUsagePath,
} from "@agent-infra/contracts/runtime";
import { validateRuntimeModelProjectionV4 } from "@agent-infra/model-catalog";
import type { OperationalEvent } from "@agent-infra/observability";
import type {
	SessionSandboxObservationV1,
	SessionSandboxResourceIdentityV1,
} from "@agent-infra/platform-core";
import { boundedResponseText } from "./runtime-host-client.js";
import type { SessionSandboxAllocationV1 } from "./session-workload-adapter.js";

export async function observeSessionVolumeUsageV1(input: {
	readonly allocation: SessionSandboxAllocationV1;
	readonly resources: readonly SessionSandboxResourceIdentityV1[];
	readonly modelProjection: unknown;
	readonly sessionCreatedAt?: number;
	readonly stopReason: "idle_reclaim" | "stop" | "upgrade";
	readonly observeSource: () => Promise<SessionSandboxObservationV1>;
	readonly record: (event: OperationalEvent) => void;
	readonly fetch: typeof fetch;
	readonly signal: AbortSignal;
}) {
	const { allocation, resources, stopReason } = input;
	const pod = resources.find((r) => r.kind === "Pod");
	const pvc = resources.find((r) => r.kind === "PersistentVolumeClaim");
	const deadline = new AbortController();
	const signal = AbortSignal.any([input.signal, deadline.signal]);
	let failureStep = "workspace.volume.source_unverified";
	let templateId: string | undefined;
	let sample: { usedBytes: number; usedInodes: number } | undefined;
	const read = async () => {
		const runtime = allocation.runtime;
		if (
			!pod ||
			!pvc ||
			!runtime ||
			allocation.workspaceMountPath !== sessionVolumeMountPath
		)
			return;
		if (!runtime.custom && input.modelProjection != null)
			templateId = validateRuntimeModelProjectionV4(input.modelProjection)
				.standardTemplateBinding.templateId;
		const live = await input.observeSource();
		signal.throwIfAborted();
		if (
			live.status !== "observed" ||
			!live.resources.some((r) => r.kind === "Pod" && r.uid === pod.uid) ||
			!live.resources.some(
				(r) => r.kind === "PersistentVolumeClaim" && r.uid === pvc.uid,
			)
		)
			return;
		const base = `http://${allocation.serviceName}.${allocation.namespace}.svc:${allocation.containerPort}`;
		failureStep = "workspace.volume.runtime_unavailable";
		const token =
			allocation.podController &&
			runtime.driver === "codex" &&
			runtime.transport === undefined
				? await requestCorePodAdmission(
						base,
						runtime.serviceToken,
						pod.uid,
						input.fetch,
						signal,
					)
				: registeredSessionPodToken(runtime.serviceToken, pod.uid);
		signal.throwIfAborted();
		const response = await input.fetch(new URL(sessionVolumeUsagePath, base), {
			redirect: "error",
			cache: "no-store",
			signal,
			headers: {
				authorization: `Bearer ${token}`,
				[sessionVolumePodUidHeader]: pod.uid,
			},
		});
		if (response.status !== 200) {
			void response.body?.cancel().catch(() => {});
			if (response.status === 503)
				failureStep = "workspace.volume.statfs_unavailable";
			if (response.status === 409)
				failureStep = "workspace.volume.source_unverified";
			return;
		}
		failureStep = "workspace.volume.response_invalid";
		const { usedBytes, usedInodes } = SessionVolumeUsageV1Schema.parse(
			JSON.parse(await boundedResponseText(response, 256)),
		);
		signal.throwIfAborted();
		sample = { usedBytes, usedInodes };
	};
	try {
		await Promise.race([
			read(),
			setTimeout(1500, undefined, { signal }).then(() => {
				failureStep = "workspace.volume.timeout";
				deadline.abort();
			}),
		]);
	} catch {
		// The failure step is fixed before each dependent operation.
	} finally {
		deadline.abort();
	}
	const sampledAt = Date.now();
	try {
		input.record({
			stage: "workload",
			operationRef: "workspace.volume.sample",
			outcome: sample ? "completed" : "failed",
			agentId: allocation.agentId,
			sandboxResourceUid: pod?.uid,
			...(sample ? {} : { failureStep }),
			volumeUsage: {
				source: "statfs",
				namespace: allocation.namespace,
				stopReason,
				sampledAt,
				...(templateId ? { templateId } : {}),
				...(input.sessionCreatedAt === undefined
					? {}
					: {
							sessionAgeMs: Math.max(0, sampledAt - input.sessionCreatedAt),
						}),
				...sample,
			},
		});
	} catch {
		// Telemetry cannot change cleanup decisions.
	}
}
