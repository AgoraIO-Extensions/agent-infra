import { pathToFileURL } from "node:url";
import {
	type ObservabilityOptions,
	startObservability,
} from "@agent-infra/observability";
import {
	type PlatformConversationWorkerLifecycleStatusV1,
	startPlatformConversationWorkerFromDeploymentV2,
} from "./conversation-worker.js";
import {
	type AttachMaintenancePty,
	registerMaintenanceGateway,
} from "./maintenance-terminal-gateway.js";
import { createPlatformNativeMetadataGatewayOptionsV1 } from "./native-metadata-deployment.js";
import { startOperationsWorkerFromDeploymentV2 } from "./operations-worker.js";
import { createPlatformRuntimeModelDirectoryOptionsV1 } from "./runtime-model-directory-deployment.js";
import {
	composePlatformWorkerInternalGatewayServerOptionsV1,
	type PlatformWorkerInternalGatewayServerOptionsV1,
	type PlatformWorkerNativeMetadataGatewayServerOptionsV1,
	startPlatformWorkerInternalGatewayServerV1,
} from "./runtime-native-metadata-server.js";
import { createPlatformSavedKeyCandidatesOptionsV1 } from "./saved-key-candidates-deployment.js";
import { startPlatformSessionReserveWorkerFromDeploymentV1 } from "./session-reserve-deployment.js";
import { startPlatformWecomWorkerFromDeploymentV1 } from "./wecom-deployment.js";
import { startPlatformWorkloadWorkerFromDeploymentV1 } from "./workload-worker.js";

export * from "./browser-handoff-command.js";
export * from "./connection-host-supply.js";
export * from "./connection-registration-http.js";
export * from "./connection-registration-worker.js";
export * from "./conversation-deployment.js";
export * from "./conversation-runtime.js";
export * from "./conversation-worker.js";
export * from "./kubernetes-client.js";
export * from "./kubernetes-runtime-adapter.js";
export * from "./native-metadata-deployment.js";
export * from "./native-metadata-deployment-assembly.js";
export { parentWorkloadImageProjectionV1 } from "./parent-workload-image-projection.js";
export * from "./runtime-grant-signer.js";
export * from "./runtime-model-directory-client.js";
export * from "./runtime-model-directory-deployment.js";
export * from "./runtime-model-directory-service.js";
export * from "./runtime-native-metadata-client.js";
export * from "./runtime-native-metadata-current-client.js";
export * from "./runtime-native-metadata-gateway.js";
export * from "./runtime-native-metadata-proof.js";
export * from "./runtime-native-metadata-server.js";
export * from "./saved-key-candidates-deployment.js";
export * from "./saved-key-candidates-production.js";
export * from "./saved-key-candidates-service.js";
export {
	readSessionDemandImagesV1,
	type SessionDemandImageAuthorityV1,
} from "./session-demand-images.js";
export * from "./session-reserve-deployment.js";
export * from "./session-reserve-worker.js";
export * from "./skill-hub-delivery.js";
export * from "./skill-materialization.js";
export * from "./skill-materializer-production-assembly.js";
export * from "./skill-materializer-store-adapter.js";
export { projectStandardParentDemandImagesV1 } from "./standard-parent-demand-images.js";
export * from "./wecom-deployment.js";
export { createPlatformWecomWorkerV1 } from "./wecom-worker.js";
export * from "./workload-deployment.js";
export * from "./workload-runtime.js";
export * from "./workload-worker.js";
export { projectWorkspaceSnapshotDemandImagesV1 } from "./workspace-snapshot-demand-images.js";
export * from "./workspace-snapshot-materializer.js";
export * from "./workspace-snapshot-resolver.js";
export * from "./workspace-snapshot-store-resolver.js";

import {
	type ConversationDispatchAuthorizationPortV1,
	createConversationDispatchUseCaseV1,
	createConversationEventUseCaseV1,
	createSecretActivationUseCaseV1,
	createSecretKeyRotationUseCaseV1,
} from "@agent-infra/platform-core";
import {
	configureStoreQueryObservability,
	openPostgresConversationDispatchStoreV1,
	openPostgresSecretActivationStoreV1,
	openPostgresSecretKeyRotationStoreV1,
	PostgresConversationEventTransactionV1,
} from "@agent-infra/platform-store";
import {
	createSecretKeyRotationCryptoV1,
	createSecretKeyringDecryptorV1,
} from "@agent-infra/secret-store/worker";
import {
	createWorkerRuntimeHostClientV1,
	type WorkerRuntimeHostClientOptionsV1,
} from "./runtime-host-client.js";
import {
	createWorkerSecretActivationKubernetesPortV1,
	type WorkerSecretKubernetesClientV1,
} from "./secret-kubernetes-adapter.js";

export {
	createWorkerRuntimeHostClientV1,
	createWorkerRuntimeHostClientV3,
	type WorkerRuntimeHostClientOptionsV1,
	type WorkerRuntimeHostClientV1,
	type WorkerRuntimeSkillResourceBindingV1,
} from "./runtime-host-client.js";
export {
	createWorkerSecretActivationKubernetesPortV1,
	type WorkerSecretKubernetesClientV1,
} from "./secret-kubernetes-adapter.js";

export const platformWorkerService = "platform-worker";

export function createPlatformConversationDispatchWorkerV1(options: {
	readonly databaseUrl: string;
	readonly authorization: ConversationDispatchAuthorizationPortV1;
	readonly runtimeHost: WorkerRuntimeHostClientOptionsV1;
	readonly leaseDurationMs?: number;
	readonly retryDelayMs?: number;
	readonly recoveryBudgetMs?: number;
}) {
	const store = openPostgresConversationDispatchStoreV1({
		databaseUrl: options.databaseUrl,
	});
	const eventTransaction = new PostgresConversationEventTransactionV1({
		databaseUrl: options.databaseUrl,
	});
	try {
		const dispatch = createConversationDispatchUseCaseV1(
			{
				store,
				authorization: options.authorization,
				runtimeHost: createWorkerRuntimeHostClientV1(options.runtimeHost),
				events: createConversationEventUseCaseV1({
					transaction: eventTransaction,
				}),
			},
			{
				leaseDurationMs: options.leaseDurationMs,
				retryDelayMs: options.retryDelayMs,
				recoveryBudgetMs: options.recoveryBudgetMs,
			},
		);
		return {
			dispatch: dispatch.dispatch,
			close: () => Promise.all([eventTransaction.close(), store.close()]),
		};
	} catch (error) {
		void Promise.allSettled([eventTransaction.close(), store.close()]);
		throw error;
	}
}

export function createPlatformSecretActivationWorkerV1(options: {
	readonly databaseUrl: string;
	readonly kubernetesClient: WorkerSecretKubernetesClientV1;
	readonly keys: readonly {
		readonly keyVersion: string;
		readonly privateKeyPkcs8DerBase64: string;
	}[];
	readonly leaseMs?: number;
}) {
	const store = openPostgresSecretActivationStoreV1({
		databaseUrl: options.databaseUrl,
	});
	try {
		const activation = createSecretActivationUseCaseV1(
			{
				store,
				kubernetes: createWorkerSecretActivationKubernetesPortV1(
					options.kubernetesClient,
				),
				decryptor: createSecretKeyringDecryptorV1({ keys: options.keys }),
			},
			{ leaseMs: options.leaseMs },
		);
		return {
			activate: activation.activate,
			close: () => store.close(),
		};
	} catch (error) {
		void store.close().catch(() => undefined);
		throw error;
	}
}

export function createPlatformSecretRotationWorkerV1(options: {
	readonly databaseUrl: string;
	readonly keys: readonly {
		readonly keyVersion: string;
		readonly privateKeyPkcs8DerBase64: string;
	}[];
	readonly encryptionKeys: unknown;
	readonly now?: () => Date;
}) {
	const store = openPostgresSecretKeyRotationStoreV1({
		databaseUrl: options.databaseUrl,
	});
	try {
		const rotation = createSecretKeyRotationUseCaseV1({
			store,
			crypto: createSecretKeyRotationCryptoV1({
				keys: options.keys,
				encryptionKeys: options.encryptionKeys,
				now: options.now,
			}),
		});
		return {
			rotate: rotation.rotate,
			retire: rotation.retire,
			close: () => store.close(),
		};
	} catch (error) {
		void store.close().catch(() => undefined);
		throw error;
	}
}

interface StartOptions {
	maintenanceTerminal?: {
		serviceToken: string;
		attach: AttachMaintenancePty;
		close?: () => Promise<void>;
	};
	heartbeatMs?: number;
	log?: (message: string) => void;
	nativeMetadataGateway?: PlatformWorkerNativeMetadataGatewayServerOptionsV1;
	modelDirectoryGateway?: PlatformWorkerInternalGatewayServerOptionsV1;
	savedKeyCandidatesGateway?: PlatformWorkerInternalGatewayServerOptionsV1;
}

interface PrimaryWorker {
	readonly listening?: Promise<void> | undefined;
	stop(): void | Promise<void>;
}

function preparePlatformWorker(options: StartOptions) {
	const log = options.log ?? console.info;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let closing: Promise<void> | undefined;
	let closeMaintenance: (() => void) | undefined;
	let gateway:
		| ReturnType<typeof startPlatformWorkerInternalGatewayServerV1>
		| undefined;
	let ready = false;

	function stop() {
		if (closing) return closing;
		clearInterval(heartbeat);
		const listener = gateway;
		const gatewayStops = listener
			? [() => listener.stop()]
			: [
					options.nativeMetadataGateway,
					options.modelDirectoryGateway,
					options.savedKeyCandidatesGateway,
				].map((option) => () => option?.close?.());
		closing = Promise.allSettled([
			Promise.resolve().then(closeMaintenance),
			...gatewayStops.map((stopGateway) => Promise.resolve().then(stopGateway)),
			Promise.resolve().then(() => options.maintenanceTerminal?.close?.()),
		]).then((results) => {
			const failed = results.find((result) => result.status === "rejected");
			if (failed?.status === "rejected") throw failed.reason;
		});
		if (ready)
			log(
				JSON.stringify({ service: platformWorkerService, status: "stopped" }),
			);
		return closing;
	}

	function markReady() {
		if (closing) return;
		heartbeat = setInterval(() => undefined, options.heartbeatMs ?? 60_000);
		log(JSON.stringify({ service: platformWorkerService, status: "ready" }));
		ready = true;
	}

	return {
		start() {
			const gatewayOptions =
				composePlatformWorkerInternalGatewayServerOptionsV1({
					nativeMetadata: options.nativeMetadataGateway,
					modelDirectory: options.modelDirectoryGateway,
					savedKeyCandidates: options.savedKeyCandidatesGateway,
				});
			if (gatewayOptions)
				gateway = startPlatformWorkerInternalGatewayServerV1(gatewayOptions);
			if (options.maintenanceTerminal) {
				if (!gateway)
					throw new Error("Maintenance requires the Worker internal listener");
				closeMaintenance = registerMaintenanceGateway(
					gateway.server,
					options.maintenanceTerminal.serviceToken,
					options.maintenanceTerminal.attach,
				);
			}
			const listening = gateway?.listening.then(markReady);
			if (!listening) markReady();
			return {
				nativeMetadataGatewayServer: gateway?.server,
				modelDirectoryGatewayServer: gateway?.server,
				listening,
				stop,
			};
		},
		stop,
	};
}

export function startPlatformWorker(options: StartOptions = {}) {
	const primary = preparePlatformWorker(options);
	try {
		const worker = primary.start();
		void worker.listening?.catch(() => primary.stop()).catch(() => undefined);
		return worker;
	} catch (error) {
		void primary.stop().catch(() => undefined);
		throw error;
	}
}

export async function startPlatformWorkerFromDeploymentV1(
	options: {
		readonly startPrimary?: () => PrimaryWorker;
		readonly startWorkload?: () => Promise<{ stop(): Promise<void> }>;
	} = {},
) {
	const primary = (options.startPrimary ?? startPlatformWorker)();
	try {
		if (primary.listening) await primary.listening;
		const workload = await (
			options.startWorkload ?? startPlatformWorkloadWorkerFromDeploymentV1
		)();
		let stopping: Promise<void> | undefined;
		return {
			stop() {
				stopping ??= Promise.allSettled([
					Promise.resolve().then(() => primary.stop()),
					Promise.resolve().then(() => workload.stop()),
				]).then((results) => {
					const failure = results.find(
						(result): result is PromiseRejectedResult =>
							result.status === "rejected",
					);
					if (failure) throw failure.reason;
				});
				return stopping;
			},
		};
	} catch (error) {
		try {
			await primary.stop();
		} catch {
			// Preserve the workload assembly error; primary cleanup is best effort here.
		}
		throw error;
	}
}

export async function startPlatformWorkerFromDeploymentV2(
	options: {
		readonly startPrimary?: () => PrimaryWorker;
		readonly startWorkload?: (
			observability: ReturnType<typeof startObservability>,
		) => Promise<{ stop(): Promise<void> }>;
		readonly startConversation?: (
			observability: ReturnType<typeof startObservability>,
		) => Promise<{
			status(): PlatformConversationWorkerLifecycleStatusV1;
			stop(): Promise<void>;
		}>;
		readonly startWecom?: () => Promise<{ stop(): Promise<void> }>;
		readonly startReserves?: () => Promise<
			{ stop(): Promise<void> } | undefined
		>;
		readonly startOperations?: () => Promise<
			{ stop(): Promise<void> } | undefined
		>;
		readonly closeDeployment?: () => Promise<void>;
		readonly observabilityOptions?: Omit<ObservabilityOptions, "service">;
	} = {},
) {
	let startingObservability: ReturnType<typeof startObservability> | undefined;
	let primary: PrimaryWorker | undefined;
	try {
		startingObservability = startObservability({
			service: platformWorkerService,
			...(process.env.AGENT_INFRA_OBSERVABILITY_OTLP_ENDPOINT
				? {
						otlpEndpoint: process.env.AGENT_INFRA_OBSERVABILITY_OTLP_ENDPOINT,
					}
				: {}),
			...options.observabilityOptions,
		});
		configureStoreQueryObservability({ observability: startingObservability });
		primary = (options.startPrimary ?? startPlatformWorker)();
		if (primary.listening) await primary.listening;
	} catch (error) {
		await Promise.resolve()
			.then(() => primary?.stop())
			.catch(() => undefined);
		await Promise.allSettled([
			Promise.resolve().then(options.closeDeployment),
			Promise.resolve().then(() => startingObservability?.close()),
		]);
		throw error;
	}
	const observability = startingObservability;
	let workload: { stop(): Promise<void> } | undefined;
	let operations: { stop(): Promise<void> } | undefined;
	let conversation:
		| {
				status(): PlatformConversationWorkerLifecycleStatusV1;
				stop(): Promise<void>;
		  }
		| undefined;
	let wecom: { stop(): Promise<void> } | undefined;
	let reserves: { stop(): Promise<void> } | undefined;
	try {
		const workloadStartedAt = performance.now();
		try {
			workload = await (
				options.startWorkload ??
				((telemetry) =>
					startPlatformWorkloadWorkerFromDeploymentV1(
						undefined,
						undefined,
						telemetry,
					))
			)(observability);
			try {
				observability.record({
					stage: "workload",
					outcome: "completed",
					durationMs: performance.now() - workloadStartedAt,
				});
			} catch {
				// Telemetry is observational and must not alter startup.
			}
		} catch (error) {
			try {
				observability.record({
					stage: "workload",
					outcome: "failed",
					code: "WORKLOAD_UNAVAILABLE",
					durationMs: performance.now() - workloadStartedAt,
				});
			} catch {
				// Telemetry is observational and must not alter startup failure.
			}
			throw error;
		}
		reserves = await options.startReserves?.();
		wecom = await options.startWecom?.();
		conversation = await (
			options.startConversation ??
			((telemetry) =>
				startPlatformConversationWorkerFromDeploymentV2(
					undefined,
					undefined,
					telemetry,
				))
		)(observability);
		let stopping: Promise<void> | undefined;
		try {
			operations = await (
				options.startOperations ?? startOperationsWorkerFromDeploymentV2
			)();
		} catch {
			// Observation startup must not stop already-running business workers.
			operations = undefined;
		}
		return {
			observabilityStatus: observability.status,
			conversationStatus() {
				return conversation?.status() ?? "not_started";
			},
			stop() {
				stopping ??= (async () => {
					const results: PromiseSettledResult<void>[] = [];
					const operationsStopped = Promise.resolve()
						.then(() => operations?.stop())
						.catch(() => undefined);
					try {
						for (const stop of [
							...(reserves ? [reserves.stop.bind(reserves)] : []),
							() => conversation?.stop(),
							() => wecom?.stop(),
							() => workload?.stop(),
							() => primary.stop(),
							() => operationsStopped,
							() => options.closeDeployment?.(),
						]) {
							let result: Promise<void>;
							try {
								result = Promise.resolve(stop());
							} catch (error) {
								result = Promise.reject(error);
							}
							results.push(...(await Promise.allSettled([result])));
						}
					} finally {
						await operationsStopped;
						await observability.close();
					}
					const failure = results.find(
						(result): result is PromiseRejectedResult =>
							result.status === "rejected",
					);
					if (failure) throw failure.reason;
				})();
				return stopping;
			},
		};
	} catch (error) {
		await Promise.allSettled([
			Promise.resolve().then(() => primary.stop()),
			Promise.resolve().then(() => workload?.stop()),
			Promise.resolve().then(() => conversation?.stop()),
			Promise.resolve().then(() => wecom?.stop()),
			Promise.resolve().then(() => reserves?.stop()),
			Promise.resolve().then(() => operations?.stop()),
		]);
		await Promise.allSettled([
			Promise.resolve().then(options.closeDeployment),
			observability.close(),
		]);
		throw error;
	}
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
	const shutdownDeadlineMs = 10_000;
	const termination = new AbortController();
	const wecomSetting = process.env.PLATFORM_WORKER_WECOM_ENABLED;
	if (wecomSetting !== undefined && !["true", "false"].includes(wecomSetting))
		throw new Error("PLATFORM_WORKER_WECOM_ENABLED must be true or false");
	const wecomEnabled = wecomSetting === "true";
	const deploymentModule = process.env.PLATFORM_WORKER_DEPLOYMENT_MODULE;
	const primaryOptions: StartOptions = {};
	const primary = preparePlatformWorker(primaryOptions);
	const closeDeployment = async () => {
		try {
			await primary.stop();
		} finally {
			if (deploymentModule) {
				const deployment = (await import(deploymentModule)) as {
					closePlatformWorkerSharedDeploymentV1?: () => Promise<void>;
				};
				await deployment.closePlatformWorkerSharedDeploymentV1?.();
			}
		}
	};
	try {
		primaryOptions.nativeMetadataGateway =
			await createPlatformNativeMetadataGatewayOptionsV1(termination.signal);
		primaryOptions.modelDirectoryGateway =
			await createPlatformRuntimeModelDirectoryOptionsV1(termination.signal);
		primaryOptions.savedKeyCandidatesGateway =
			await createPlatformSavedKeyCandidatesOptionsV1(termination.signal);
		if (process.env.PLATFORM_MAINTENANCE_IMAGE) {
			if (!deploymentModule)
				throw new Error("Maintenance Worker deployment module required");
			const deployment = await import(deploymentModule);
			primaryOptions.maintenanceTerminal =
				await deployment.createMaintenanceTerminalOptions();
		}
	} catch (error) {
		await closeDeployment().catch(() => undefined);
		throw error;
	}
	const workerPromise = startPlatformWorkerFromDeploymentV2({
		closeDeployment,
		startPrimary: primary.start,
		startReserves: () =>
			startPlatformSessionReserveWorkerFromDeploymentV1(
				undefined,
				termination.signal,
			),
		startConversation: (observability) =>
			startPlatformConversationWorkerFromDeploymentV2(
				undefined,
				termination.signal,
				observability,
			),
		startWorkload: () =>
			startPlatformWorkloadWorkerFromDeploymentV1(
				undefined,
				termination.signal,
			),
		...(wecomEnabled
			? {
					startWecom: () =>
						startPlatformWecomWorkerFromDeploymentV1(
							undefined,
							termination.signal,
						),
				}
			: {}),
	});
	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		const deadline = setTimeout(() => process.exit(1), shutdownDeadlineMs);
		deadline.unref();
		termination.abort();
		let primaryStop: Promise<void>;
		try {
			primaryStop = primary.stop();
		} catch {
			primaryStop = Promise.reject();
		}
		void Promise.all([
			primaryStop,
			workerPromise.then((worker) => worker.stop()),
		]).then(
			() => clearTimeout(deadline),
			() => {
				process.exitCode = 1;
			},
		);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	void workerPromise.catch(() => {
		console.error(
			"Platform Worker failed to start; check deployment configuration",
		);
		process.exitCode = 1;
	});
}

export {
	type BrowserFileExecutionBindingV1,
	type BrowserFileGrantBridgeV1,
	createBrowserFileGrantBridgeV1,
} from "./browser-file-bridge.js";
export {
	type BrowserHandoffDispatchInputV1,
	type BrowserHandoffEventInputV1,
	type BrowserHandoffRuntimeClientV1,
	createBrowserHandoffEventAdapterV1,
} from "./browser-handoff-events.js";
export {
	type BrowserResultFileEventBindingV1,
	type BrowserResultFileEventInputV1,
	type BrowserResultFileEventResultV1,
	createBrowserResultFileEventAdapterV1,
} from "./browser-result-file-event.js";
export {
	createWorkerFileClientV1,
	createWorkerRuntimeFileBridgeFactoryV1,
	type WorkerRuntimeFileExchangeOptionsV1,
} from "./file-client.js";
export { createPlatformFileReconciliationWorkerV1 } from "./file-worker.js";
export {
	createSessionSandboxEgressV1,
	type SessionSandboxEgressBindingV1,
	type SessionSandboxEgressReceiptV1,
} from "./session-sandbox-egress.js";
export * from "./session-workload-adapter.js";
export * from "./skill-materializer-production-assembly.js";

export {
	createWorkerTemplatePublicationV1,
	type WorkerTemplatePublicationV1,
} from "./template-publication-worker.js";
