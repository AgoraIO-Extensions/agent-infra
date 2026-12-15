import { pathToFileURL } from "node:url";
import { sessionComputeRecoveryPathV1 } from "@agent-infra/contracts/pilot";
import {
	type ObservabilityOptions,
	startObservability,
} from "@agent-infra/observability";
import { recordHttpFailureContext } from "@agent-infra/observability/http";
import { sessionRecoveryWriterPodUidV1 } from "@agent-infra/platform-core";
import {
	configureStorePoolMax,
	configureStoreQueryObservability,
	type StoreQueryObservability,
} from "@agent-infra/platform-store";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import {
	createPlatformApp,
	type PlatformAppDependencies,
	platformApiService,
} from "./app";
import {
	assemblePlatformApi,
	type PlatformApiAssembly,
	type PlatformApiAssemblyInput,
} from "./assembly.js";
import {
	deploymentDiagnosticV1,
	platformApiStartupFailureMessageV1,
	withDeploymentDiagnosticV1,
} from "./deployment-diagnostic.js";
import {
	ordinaryProductionReadbackContentType,
	ordinaryProductionReadbackPath,
} from "./ordinary-production-readback.js";
import { startPlatformResourceSampling } from "./resource-sampler.js";
import { SseResourceTracker } from "./sse-resource-tracker.js";

/**
 * Platform API 的 Store 查询观测：失败的查询或事务把 `store.query` 记为请求的失败步骤。
 * 文件 Store 只有在事务回调内做出领域判定（拒绝、冲突）时，事务才以 FileAuthorityError
 * 结束；驱动错误先以原始错误类结束事务，之后才在事务外映射为 FileAuthorityError。所以以
 * FileAuthorityError 结束的事务不是依赖失败，不占用请求的失败步骤，由文件路由记录具体的
 * 拒绝步骤（#3307）。事件本身照常记录。
 */
export function platformApiStoreQueryObservabilityV1(
	observability: StoreQueryObservability | undefined,
): StoreQueryObservability {
	return {
		record(event) {
			observability?.record(event);
			if (
				event.outcome === "failed" &&
				event.errorClass !== "FileAuthorityError"
			)
				recordHttpFailureContext({
					failureStep: event.operationRef,
					error: event.errorClass
						? { constructor: { name: event.errorClass } }
						: undefined,
					sqlState: event.sqlState,
				});
		},
	};
}

interface StartOptions {
	previewFileSdkCredentialsVerified?: boolean;
	dependencies: PlatformAppDependencies;
	browserAuth?: BrowserAuthHandler;
	standardTemplateReleaseApp?: StandardTemplateReleaseApp;
	observability?: ReturnType<typeof startObservability>;
	log?: (message: string) => void;
	port?: number;
	sseResources?: SseResourceTracker;
}

interface BrowserAuthHandler {
	handleRequest(request: Request): Response | null | Promise<Response | null>;
	close?(): Promise<void>;
}

/** Deployment-owned, independently authenticated internal release surface. */
export interface StandardTemplateReleaseApp {
	fetch(request: Request): Response | Promise<Response>;
	close?(): Promise<void>;
}

interface DeploymentStartOptions {
	log?: (message: string) => void;
	moduleSpecifier?: string;
	observabilityOptions?: Omit<ObservabilityOptions, "service">;
	port?: number;
}

interface PlatformApiDeploymentModule {
	previewFileSdkCredentialsVerified?: boolean;
	createDeploymentOperationsApp?: (
		store: PlatformApiAssembly["sessionComputeRecovery"],
		readOrdinaryDeploymentState: PlatformApiAssembly["readOrdinaryDeploymentState"],
		readOrdinaryWorkerCapacity: PlatformApiAssembly["readOrdinaryWorkerCapacity"],
		readWorkerNetworkMounts: PlatformApiAssembly["readWorkerNetworkMounts"],
	) => PlatformApiDeploymentModule["standardTemplateReleaseApp"];
	createPlatformApiAssemblyInput():
		| PlatformApiAssemblyInput
		| Promise<PlatformApiAssemblyInput>;
	browserAuth?: BrowserAuthHandler;
	standardTemplateReleaseApp?:
		| StandardTemplateReleaseApp
		| {
				readonly app: StandardTemplateReleaseApp;
				readonly close?: () => Promise<void>;
		  };
}

interface LoadedPlatformApiAssembly extends PlatformApiAssembly {
	previewFileSdkCredentialsVerified?: boolean;
	observeSessionRecoveryWriterV1(isAccepting: () => boolean): void;
	browserAuth?: BrowserAuthHandler;
	standardTemplateReleaseApp?: StandardTemplateReleaseApp;
}

/**
 * Deployment entrypoints historically returned the Hono app together with a
 * close hook. Keep that resource owner shape at the deployment boundary while
 * the HTTP process consumes the stable fetch/close contract.
 */
function normalizeStandardTemplateReleaseAppV1(
	value: PlatformApiDeploymentModule["standardTemplateReleaseApp"],
): StandardTemplateReleaseApp | undefined {
	if (value === undefined) return undefined;
	const object =
		typeof value === "object" && value !== null
			? (value as Record<string, unknown>)
			: undefined;
	const wrapped = object && "app" in object ? object : undefined;
	const app = wrapped ? wrapped.app : value;
	if (!app || typeof app !== "object")
		throw new Error("Invalid standard-template release app");
	const fetch = (app as { readonly fetch?: unknown }).fetch;
	const appClose = (app as { readonly close?: unknown }).close;
	const wrapperClose = wrapped?.close;
	if (
		typeof fetch !== "function" ||
		(appClose !== undefined && typeof appClose !== "function") ||
		(wrapperClose !== undefined && typeof wrapperClose !== "function")
	)
		throw new Error("Invalid standard-template release app");
	return {
		fetch: (request) =>
			(
				fetch as (
					this: unknown,
					request: Request,
				) => Response | Promise<Response>
			).call(app, request),
		...(typeof wrapperClose === "function"
			? {
					close: () =>
						(wrapperClose as (this: unknown) => Promise<void>).call(wrapped),
				}
			: typeof appClose === "function"
				? {
						close: () =>
							(appClose as (this: unknown) => Promise<void>).call(app),
					}
				: {}),
	};
}

function runtimePort(value: string | undefined, fallback: number) {
	const port = Number(value ?? fallback);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error(`Invalid PORT: ${value}`);
	}
	return port;
}

function authUnavailable(): Response {
	return new Response(null, {
		status: 503,
		headers: { "Cache-Control": "no-store" },
	});
}

export function startPlatformApi(options: StartOptions) {
	const port = options.port ?? runtimePort(process.env.PORT, 3000);
	const log = options.log ?? console.info;
	const app = createPlatformApp(
		options.dependencies,
		options.observability,
		options.sseResources,
	);
	const browserAuth = options.browserAuth;
	const standardTemplateReleaseApp = options.standardTemplateReleaseApp;
	if (browserAuth) {
		for (const path of [
			"/auth/logout",
			"/auth/oidc/login",
			"/auth/oidc/callback",
			"/auth/oidc/backchannel-logout",
		] as const) {
			app.all(path, async (context) => {
				try {
					const response = await browserAuth.handleRequest(context.req.raw);
					if (response instanceof Response) return response;
					return authUnavailable();
				} catch {
					return authUnavailable();
				}
			});
		}
	}
	// 保留的 release 命名空间不能回落到普通 API：未装配 release app 时显式 404，
	// 避免部署漏装后被普通路由意外承接（fail closed，契约见 #3234）。
	const releaseNamespace = "/internal/ops/standard-template-releases";
	const releasePrefix = `${releaseNamespace}/`;
	const fetch: Parameters<typeof serve>[0]["fetch"] = async (
		request,
		bindings,
	) => {
		const url = new URL(request.url);
		const path = url.pathname;
		if (path === sessionComputeRecoveryPathV1) {
			const peer = bindings.incoming.socket.remoteAddress;
			if (
				standardTemplateReleaseApp &&
				(peer === "127.0.0.1" || peer === "::ffff:127.0.0.1") &&
				request.headers.get("x-platform-recovery-proxy") === "1"
			) {
				if (
					request.headers.get("content-type") ===
					ordinaryProductionReadbackContentType
				) {
					url.pathname = ordinaryProductionReadbackPath;
					return standardTemplateReleaseApp.fetch(new Request(url, request));
				}
				return standardTemplateReleaseApp.fetch(request);
			}
			return new Response(null, {
				status: 404,
				headers: { "Cache-Control": "no-store" },
			});
		}
		if (path === ordinaryProductionReadbackPath)
			return new Response(null, {
				status: 404,
				headers: { "Cache-Control": "no-store" },
			});
		if (path === releaseNamespace || path.startsWith(releasePrefix)) {
			if (standardTemplateReleaseApp)
				return standardTemplateReleaseApp.fetch(request);
			return new Response(null, {
				status: 404,
				headers: { "Cache-Control": "no-store" },
			});
		}
		const response = await app.fetch(request, bindings);
		if (
			path === "/healthz" &&
			response.ok &&
			options.previewFileSdkCredentialsVerified === true
		) {
			response.headers.set("x-agent-infra-file-sdk-credentials", "verified");
		}
		return response;
	};
	const server = serve(
		{
			fetch,
			port,
			...(options.dependencies.maintenanceTerminalAccess?.transport
				? {
						websocket: {
							server: new WebSocketServer({
								noServer: true,
								perMessageDeflate: false,
								maxPayload: 32768,
							}),
						},
					}
				: {}),
		},
		(info) =>
			log(
				JSON.stringify({
					service: platformApiService,
					status: "ready",
					port: info.port,
				}),
			),
	);
	const ssh = options.dependencies.maintenanceTerminalAccess?.ssh?.start();
	if (ssh) {
		ssh.server.once("error", () => server.close());
		server.once("close", () => ssh.close());
	}
	return server;
}

export async function loadPlatformApiAssembly(
	moduleSpecifier = process.env.PLATFORM_API_DEPLOYMENT_MODULE,
): Promise<LoadedPlatformApiAssembly> {
	if (!moduleSpecifier) {
		throw new Error("PLATFORM_API_DEPLOYMENT_MODULE is required");
	}
	let deployment: PlatformApiDeploymentModule;
	let standardTemplateReleaseApp: StandardTemplateReleaseApp | undefined;
	try {
		const imported = (await import(
			moduleSpecifier
		)) as Partial<PlatformApiDeploymentModule>;
		if (
			typeof imported.createPlatformApiAssemblyInput !== "function" ||
			(imported.browserAuth !== undefined &&
				(typeof imported.browserAuth?.handleRequest !== "function" ||
					(imported.browserAuth.close !== undefined &&
						typeof imported.browserAuth.close !== "function")))
		) {
			throw new Error();
		}
		deployment = imported as PlatformApiDeploymentModule;
		standardTemplateReleaseApp = normalizeStandardTemplateReleaseAppV1(
			deployment.standardTemplateReleaseApp,
		);
		deployment = { ...deployment, standardTemplateReleaseApp };
	} catch {
		throw new Error("Platform API deployment module is invalid");
	}
	let assembly: PlatformApiAssembly;
	try {
		let input: PlatformApiAssemblyInput;
		try {
			input = await deployment.createPlatformApiAssemblyInput();
		} catch (cause) {
			const error = new Error(
				"Platform API deployment dependencies are unavailable",
			);
			// 只转交已校验的原因码与模板 ID，不保留原错误（#2382）。
			const diagnostic = deploymentDiagnosticV1(cause);
			throw diagnostic ? withDeploymentDiagnosticV1(error, diagnostic) : error;
		}
		assembly = assemblePlatformApi(input);
		if (deployment.createDeploymentOperationsApp) {
			try {
				standardTemplateReleaseApp = normalizeStandardTemplateReleaseAppV1(
					deployment.createDeploymentOperationsApp(
						assembly.sessionComputeRecovery,
						assembly.readOrdinaryDeploymentState,
						assembly.readOrdinaryWorkerCapacity,
						assembly.readWorkerNetworkMounts,
					),
				);
			} catch (error) {
				await assembly.close().catch(() => undefined);
				throw error;
			}
		}
	} catch (error) {
		try {
			try {
				await deployment.standardTemplateReleaseApp?.close?.();
			} finally {
				await deployment.browserAuth?.close?.();
			}
		} catch {
			// Keep the startup failure; cleanup errors may contain private material.
		}
		throw error;
	}
	let stopWriterObservation: (() => Promise<void>) | undefined;
	return {
		dependencies: assembly.dependencies,
		readResourceSnapshot: assembly.readResourceSnapshot,
		sessionComputeRecovery: assembly.sessionComputeRecovery,
		readOrdinaryDeploymentState: assembly.readOrdinaryDeploymentState,
		readOrdinaryWorkerCapacity: assembly.readOrdinaryWorkerCapacity,
		readWorkerNetworkMounts: assembly.readWorkerNetworkMounts,
		browserAuth: deployment.browserAuth,
		standardTemplateReleaseApp,
		previewFileSdkCredentialsVerified:
			deployment.previewFileSdkCredentialsVerified === true,
		observeSessionRecoveryWriterV1(readState) {
			try {
				const uid = sessionRecoveryWriterPodUidV1(process.env);
				if (uid)
					stopWriterObservation ??= assembly.sessionComputeRecovery?.observe(
						uid,
						readState,
					);
			} catch {
				// Recovery observation failure has no effect on API startup.
			}
		},
		async close() {
			try {
				await stopWriterObservation?.().catch(() => undefined);
				await assembly.close();
			} finally {
				try {
					await standardTemplateReleaseApp?.close?.();
				} finally {
					await deployment.browserAuth?.close?.();
				}
			}
		},
	};
}

/**
 * #4048：API 进程中每个 Store 连接池的上限。API 有约 50 个独立 Store 池，两个副本叠加
 * 会用尽数据库连接；默认 2，部署可用 `PLATFORM_API_STORE_POOL_MAX`（1–10）覆盖。
 * Worker 不设此上限，避免拖慢派发。
 */
export function platformApiStorePoolMaxV1(
	environment: NodeJS.ProcessEnv,
): number {
	const value = environment.PLATFORM_API_STORE_POOL_MAX;
	if (value === undefined) return 2;
	if (!/^(?:[1-9]|10)$/.test(value))
		throw new Error(
			"PLATFORM_API_STORE_POOL_MAX must be an integer from 1 to 10",
		);
	return Number(value);
}

export async function startPlatformApiFromDeployment(
	options: DeploymentStartOptions = {},
) {
	let server: ReturnType<typeof startPlatformApi> | undefined;
	let observability: ReturnType<typeof startObservability> | undefined;
	let resourceSampling:
		| ReturnType<typeof startPlatformResourceSampling>
		| undefined;
	let assembly: LoadedPlatformApiAssembly | undefined;
	const sseResources = new SseResourceTracker();
	try {
		observability = startObservability({
			service: platformApiService,
			...(process.env.AGENT_INFRA_OBSERVABILITY_OTLP_ENDPOINT
				? {
						otlpEndpoint: process.env.AGENT_INFRA_OBSERVABILITY_OTLP_ENDPOINT,
					}
				: {}),
			...options.observabilityOptions,
		});
		configureStorePoolMax(platformApiStorePoolMaxV1(process.env));
		configureStoreQueryObservability({
			observability: platformApiStoreQueryObservabilityV1(observability),
		});
		assembly = await loadPlatformApiAssembly(options.moduleSpecifier);
		server = startPlatformApi({
			dependencies: assembly.dependencies,
			browserAuth: assembly.browserAuth,
			previewFileSdkCredentialsVerified:
				assembly.previewFileSdkCredentialsVerified,
			standardTemplateReleaseApp: assembly.standardTemplateReleaseApp,
			observability,
			sseResources,
			log: options.log,
			port: options.port,
		});
		await new Promise<void>((resolve, reject) => {
			const cleanup = () => {
				server?.off("listening", onListening);
				server?.off("error", onError);
			};
			const onListening = () => {
				cleanup();
				resolve();
			};
			const onError = (error: Error) => {
				cleanup();
				reject(error);
			};
			server?.once("listening", onListening);
			server?.once("error", onError);
			if (server?.listening) onListening();
		});
		if (!assembly) throw new Error("Platform API assembly is unavailable");
		const listener = server;
		assembly.observeSessionRecoveryWriterV1(() => listener.listening);
		if (observability.status().enabled) {
			resourceSampling = startPlatformResourceSampling(
				assembly.readResourceSnapshot,
				observability,
				options.observabilityOptions?.metricIntervalMs ?? 5000,
				sseResources,
			);
		}
		return {
			assembly,
			server,
			observability,
			stopResourceSampling: resourceSampling?.stop,
		};
	} catch (error) {
		if (server?.listening) {
			await new Promise<void>((resolve) => server?.close(() => resolve()));
		}
		try {
			try {
				await resourceSampling?.stop();
			} finally {
				await assembly?.close();
			}
		} finally {
			await observability?.close();
		}
		throw error;
	}
}

export function createPlatformApiShutdown(
	running: Pick<
		Awaited<ReturnType<typeof startPlatformApiFromDeployment>>,
		"assembly" | "server"
	> & {
		readonly observability?: ReturnType<typeof startObservability>;
		readonly stopResourceSampling?: () => Promise<void>;
	},
) {
	let shutdown: Promise<void> | undefined;
	return () => {
		shutdown ??= (async () => {
			const serverClosing = new Promise<void>((resolve, reject) =>
				running.server.close((error) => (error ? reject(error) : resolve())),
			);
			try {
				const settled = await Promise.allSettled([
					serverClosing,
					running.stopResourceSampling?.(),
				]);
				for (const result of settled) {
					if (result.status === "rejected") throw result.reason;
				}
			} finally {
				try {
					await running.assembly.close();
				} finally {
					await running.observability?.close();
				}
			}
		})();
		return shutdown;
	};
}

export {
	type BrowserSessionInput,
	type BrowserSessionStore,
	createBrowserSessionAdapter,
} from "./browser-session.js";
export {
	createPlatformEntryContextSignerV1,
	createPlatformEntryContextVerifierV1,
} from "./custom-agent-auth.js";
export {
	type CustomAgentAuthDeploymentV1,
	type CustomAgentAuthGatewayRouteOptionsV1,
	createCustomAgentAuthGatewayRouteAdapterV1,
	createCustomAgentAuthGatewayV1,
	registerCustomAgentAuthGatewayRoutesV1,
} from "./custom-agent-auth-gateway.js";
export {
	createProductionNativeMetadataReaderFromWorkerV1,
	createProductionNativeMetadataReaderV1,
	createProductionPlatformApiAssemblyInputV1,
	inspectProductionRelayKeyPolicyV1,
	type ProductionPlatformApiInputV1,
} from "./deployment.js";
export {
	type NativeCapabilityInvocationRouteDependenciesV1,
	registerNativeCapabilityInvocationRoutesV1,
} from "./http/native-capability-invocation-routes.js";
export {
	createNativeMetadataCurrentAppV1,
	type NativeMetadataCurrentRouteDependenciesV1,
	registerNativeMetadataCurrentRoutesV1,
} from "./http/native-metadata-current-routes.js";
export {
	type NativeMetadataRoutesDependenciesV1,
	type RuntimeNativeMetadataPublicReaderV1,
	registerNativeMetadataRoutes,
} from "./http/native-metadata-routes.js";
export { createNativeCapabilityMetadataRevalidationV1 } from "./native-capability-metadata.js";
export { createPostgresOidcBrowserDeployment } from "./oidc-browser-deployment.js";
export { createWorkerRuntimeModelDirectoryTransportV1 } from "./runtime-model-directory-transport.js";
export {
	createRuntimeModelSelectionReaderFromDispatchV1,
	createRuntimeModelSelectionReaderFromStoreV1,
	createRuntimeModelSelectionReaderV1,
	type RuntimeModelDirectoryDispatchTransportV1,
	type RuntimeModelDirectoryTransportV1,
} from "./runtime-model-selection-reader.js";
export {
	createRuntimeNativeMetadataCurrentCheckerV1,
	createRuntimeNativeMetadataRequestRegistryV1,
	type RuntimeNativeMetadataRequestRegistryV1,
} from "./runtime-native-metadata-current.js";
export {
	createRuntimeNativeMetadataReaderV1,
	createRuntimeNativeMetadataWorkerReaderV1,
	type RuntimeNativeMetadataProofIssuerV1,
	type RuntimeNativeMetadataTransportV1,
	type RuntimeNativeMetadataWorkerGatewayV1,
} from "./runtime-native-metadata-reader.js";
export {
	createRuntimeNativeMetadataRequestContextV1,
	type RuntimeNativeMetadataRequestContextV1,
} from "./runtime-native-metadata-request-context.js";
export { createRuntimeNativeMetadataScopeResolverV1 } from "./runtime-native-metadata-scope-resolver.js";
export { createPlatformWorkerNativeMetadataGatewayClientV1 } from "./runtime-native-metadata-worker-client.js";
export { createWorkerSavedKeyCandidatesTransportV1 } from "./saved-key-candidates-transport.js";
export {
	createPendingSecretRecordAttachmentResolverV1,
	type PreparedSecretPlaintextV1,
} from "./secret-preparation.js";
export {
	createProductionSingleAgentTemplateReleaseAppV1,
	type ProductionSingleAgentTemplateReleaseInputV1,
	type ProductionTemplateUpgradeInputV2,
	type StandardTemplateReleaseDeploymentBindingV1,
	type StandardTemplateUpgradeDeploymentBindingV2,
} from "./template-release.js";
export {
	assemblePlatformApi,
	type PlatformApiAssembly,
	type PlatformApiAssemblyInput,
};

const entrypoint = process.argv[1];
const entrypointUrl = entrypoint && pathToFileURL(entrypoint).href;
// Multi-entry builds can move this guard into a sibling shared chunk.
if (
	entrypointUrl &&
	(entrypointUrl === import.meta.url ||
		entrypointUrl === new URL("./index.mjs", import.meta.url).href)
) {
	void startPlatformApiFromDeployment()
		.then((running) => {
			const shutdown = createPlatformApiShutdown(running);
			const handleShutdown = () => {
				void shutdown().catch(() => {
					console.error("Platform API failed to stop");
					process.exitCode = 1;
				});
			};
			process.once("SIGTERM", handleShutdown);
			process.once("SIGINT", handleShutdown);
		})
		.catch((error: unknown) => {
			console.error(platformApiStartupFailureMessageV1(error));
			process.exitCode = 1;
		});
}

export {
	type AutomaticTemplatePublicationInputV1,
	createAutomaticTemplatePublicationAppV1,
} from "./template-publication.js";
