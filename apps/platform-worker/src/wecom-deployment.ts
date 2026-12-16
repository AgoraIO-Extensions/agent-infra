import type { WorkspaceCheckpointPodProfileV1 } from "@agent-infra/contracts/files";
import {
	isPlatformConversationChannelCurrentV1,
	isTaskApiChannelV1,
	type TaskRuntimeAuthorizationRecordV1,
} from "@agent-infra/platform-core";
import {
	createPlatformWecomWorkerV1,
	type WecomWorkerDeploymentV1,
} from "./wecom-worker.js";

type WecomWorker = ReturnType<typeof createPlatformWecomWorkerV1>;
type WecomLoop = Pick<WecomWorker, "reconcile" | "dispatch" | "close"> &
	Partial<Pick<WecomWorker, "progress">>;
type WecomConfiguration = WecomWorkerDeploymentV1 & {
	readonly connections: NonNullable<WecomWorkerDeploymentV1["connections"]>;
	readonly setup: NonNullable<WecomWorkerDeploymentV1["setup"]>;
};

type EmployeeAuthority = Pick<WecomConfiguration, "identity"> & {
	directory: WecomConfiguration["setup"]["directory"];
};
function requireWecomConfiguration(
	value: unknown,
	employeeAuthority?: EmployeeAuthority,
): WecomConfiguration {
	try {
		const mounted = value as WecomConfiguration;
		const configuration = employeeAuthority
			? {
					...mounted,
					identity: employeeAuthority.identity,
					userDirectory: employeeAuthority.directory,
					setup: { ...mounted.setup, directory: employeeAuthority.directory },
				}
			: mounted;
		if (
			!configuration ||
			!Number.isSafeInteger(configuration.maximumWaitingTasksPerAgent) ||
			(configuration.maximumWaitingTasksPerAgent ?? 0) < 1 ||
			typeof configuration.identity?.resolveSender !== "function" ||
			typeof configuration.identity.activeUsers !== "function" ||
			typeof configuration.observe !== "function" ||
			typeof configuration.sender?.send !== "function" ||
			typeof configuration.connections?.bindings !== "function" ||
			typeof configuration.connections.protectReply !== "function" ||
			typeof configuration.connections.revealReply !== "function" ||
			typeof configuration.setup?.decryptor?.decrypt !== "function" ||
			typeof configuration.setup.directory?.resolveUser !== "function"
		)
			throw new Error();
		if (
			configuration.media !== undefined &&
			(!configuration.media ||
				typeof configuration.media.storage?.upload !== "function" ||
				typeof configuration.media.storage.inspect !== "function")
		)
			throw new Error();
		return configuration;
	} catch {
		throw new Error("WeCom Worker deployment dependencies are unavailable");
	}
}

/** Shares one channel authority instance with the Conversation Worker. */
export function createWecomDeploymentCoordinatorV1(options: {
	readonly candidateAgentId?: string;
	readonly databaseUrl: string;
	readonly configuration: unknown;
	readonly employeeAuthority?: EmployeeAuthority;
	readonly confirmSavedPersonalRelayKey?: WecomWorkerDeploymentV1["confirmSavedPersonalRelayKey"];
	readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
	readonly sessionSandboxReserves?: import("@agent-infra/platform-core").SessionSandboxReserveConfigurationV1;
	readonly sdkSessionWriteApprovals?: WecomWorkerDeploymentV1["sdkSessionWriteApprovals"];
}) {
	let worker: WecomWorker | undefined;
	return {
		async channelAuthorizationCurrent(
			record: TaskRuntimeAuthorizationRecordV1,
			signal: AbortSignal,
		) {
			signal.throwIfAborted();
			if (record.boundary.channelId === "web")
				return isPlatformConversationChannelCurrentV1(record);
			// Platform API 渠道没有渠道级授权源：授权完全取决于任务边界里的 API 使用授权或
			// 应用授权，它们由 Core 在同一次重验里检查（#2469）。这里不能一票否决，否则
			// 所有 API 任务都会在投递时被判为 authorization_revoked。
			if (
				isTaskApiChannelV1(record.boundary.channelId, record.boundary.principal)
			)
				return true;
			// 其余渠道（WeCom、eval 等）由对应的渠道授权源决定，未知渠道保持 fail-closed。
			return (await worker?.channelAuthorizationCurrent(record)) ?? false;
		},
		start(signal: AbortSignal): WecomLoop {
			signal.throwIfAborted();
			if (worker)
				throw new Error("WeCom Worker deployment dependencies are unavailable");
			const configuration = requireWecomConfiguration(
				options.configuration,
				options.employeeAuthority,
			);
			try {
				const started = createPlatformWecomWorkerV1({
					...configuration,
					candidateAgentId: options.candidateAgentId,
					databaseUrl: options.databaseUrl,
					sessionSandboxReserves: options.sessionSandboxReserves,
					sdkSessionWriteApprovals: options.sdkSessionWriteApprovals,
					workspaceCheckpointProfile: options.workspaceCheckpointProfile,
					confirmSavedPersonalRelayKey: options.confirmSavedPersonalRelayKey,
				});
				worker = started;
				return {
					reconcile: started.reconcile,
					dispatch: started.dispatch,
					progress: started.progress,
					async close() {
						try {
							await started.close();
						} finally {
							if (worker === started) worker = undefined;
						}
					},
				};
			} catch {
				throw new Error("WeCom Worker deployment dependencies are unavailable");
			}
		},
	};
}

export function startPlatformWecomPollingWorkerV1(
	worker: WecomLoop,
	options: {
		readonly intervalMs?: number;
		readonly log?: (code: string) => void;
	} = {},
) {
	const intervalMs = options.intervalMs ?? 1_000;
	if (
		!Number.isSafeInteger(intervalMs) ||
		intervalMs < 1 ||
		intervalMs > 30_000
	)
		throw new TypeError("WeCom Worker polling interval is invalid");
	let stopped = false;
	let closing: Promise<void> | undefined;
	let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
	let dispatchTimer: ReturnType<typeof setTimeout> | undefined;
	let progressTimer: ReturnType<typeof setTimeout> | undefined;
	let reconciling = Promise.resolve();
	let dispatching = Promise.resolve();
	let progressing = Promise.resolve();
	const writeDiagnostic =
		options.log ??
		((code: string) =>
			console.info(
				JSON.stringify({
					service: "platform-worker",
					status: "dependency_unavailable",
					code,
				}),
			));
	const log = (code: string) => {
		try {
			writeDiagnostic(code);
		} catch {
			// Observation cannot interrupt the channel loop.
		}
	};
	const reconcile = () => {
		if (stopped) return;
		reconciling = Promise.resolve()
			.then(() => worker.reconcile())
			.catch(() => log("WECOM_RECONCILE_UNAVAILABLE"))
			.finally(() => {
				if (!stopped) reconcileTimer = setTimeout(reconcile, intervalMs);
			});
	};
	const dispatch = () => {
		if (stopped) return;
		dispatching = Promise.resolve()
			.then(() => worker.dispatch())
			.then(() => undefined)
			.catch(() => log("WECOM_DELIVERY_UNAVAILABLE"))
			.finally(() => {
				if (!stopped) dispatchTimer = setTimeout(dispatch, intervalMs);
			});
	};
	// #3377：进度帧单独轮询，较慢的终态回复或媒体发送不会让流式进度停下。
	const progress = () => {
		if (stopped || !worker.progress) return;
		progressing = Promise.resolve()
			.then(() => worker.progress?.())
			.then(() => undefined)
			.catch(() => log("WECOM_PROGRESS_UNAVAILABLE"))
			.finally(() => {
				if (!stopped) progressTimer = setTimeout(progress, intervalMs);
			});
	};
	reconcileTimer = setTimeout(reconcile, 0);
	dispatchTimer = setTimeout(dispatch, 0);
	if (worker.progress) progressTimer = setTimeout(progress, 0);
	return {
		stop() {
			closing ??= (async () => {
				stopped = true;
				clearTimeout(reconcileTimer);
				clearTimeout(dispatchTimer);
				clearTimeout(progressTimer);
				await Promise.allSettled([reconciling, dispatching, progressing]);
				await worker.close();
			})();
			return closing;
		},
	};
}

export async function startPlatformWecomWorkerFromDeploymentV1(
	moduleSpecifier = process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE,
	signal: AbortSignal = new AbortController().signal,
) {
	let worker: WecomLoop;
	let candidate: Partial<WecomLoop> | undefined;
	try {
		if (!moduleSpecifier) throw new Error();
		signal.throwIfAborted();
		const deployment = (await import(moduleSpecifier)) as {
			createPlatformWecomWorkerInstanceV1?: (
				signal: AbortSignal,
			) => WecomLoop | Promise<WecomLoop>;
		};
		if (typeof deployment.createPlatformWecomWorkerInstanceV1 !== "function")
			throw new Error();
		signal.throwIfAborted();
		candidate = await deployment.createPlatformWecomWorkerInstanceV1(signal);
		if (
			typeof candidate?.reconcile !== "function" ||
			typeof candidate.dispatch !== "function" ||
			typeof candidate.close !== "function" ||
			(candidate.progress !== undefined &&
				typeof candidate.progress !== "function")
		)
			throw new Error();
		worker = candidate as WecomLoop;
	} catch {
		try {
			await candidate?.close?.();
		} catch {
			// Preserve the startup failure after draining any created resources.
		}
		throw new Error("WeCom Worker deployment dependencies are unavailable");
	}
	if (signal.aborted) {
		try {
			await worker.close();
		} catch {
			throw new Error("WeCom Worker deployment dependencies are unavailable");
		}
		return { stop: async () => {} };
	}
	return startPlatformWecomPollingWorkerV1(worker);
}
