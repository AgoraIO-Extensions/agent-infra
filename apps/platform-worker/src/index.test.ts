import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { beforeEach, describe, expect, it, vi } from "vitest";

const storeMocks = vi.hoisted(() => {
	const activationStore = {
		claimCandidate: vi.fn(),
		close: vi.fn<() => Promise<void>>(),
		commitTransition: vi.fn(),
		recordAudit: vi.fn(),
	};
	const rotationStore = {
		nextCandidate: vi.fn(),
		close: vi.fn<() => Promise<void>>(),
		commitReencryption: vi.fn(),
		recordRejection: vi.fn(),
		retireKey: vi.fn(),
	};
	const dispatchStore = {
		claim: vi.fn(),
		close: vi.fn<() => Promise<void>>(),
		finish: vi.fn(),
		recordRuntimeResponse: vi.fn(),
		renew: vi.fn(),
		retry: vi.fn(),
	};
	const eventTransaction = {
		close: vi.fn<() => Promise<void>>(),
		persistEvent: vi.fn(),
	};
	return {
		openActivation: vi.fn(() => activationStore),
		openDispatch: vi.fn(() => dispatchStore),
		openEvents: vi.fn(
			class {
				readonly close = eventTransaction.close;
				readonly persistEvent = eventTransaction.persistEvent;
			},
		),
		openRotation: vi.fn(() => rotationStore),
		activationStore,
		dispatchStore,
		eventTransaction,
		rotationStore,
	};
});

vi.mock("@agent-infra/platform-store", () => ({
	configureStoreQueryObservability: vi.fn(),
	outboxWakeChannelV1: "agent_infra_outbox_available",
	PostgresCommitWakeupListenerV1: class {
		start = async () => {};
		close = async () => {};
	},
	openPostgresConversationDispatchStoreV1: storeMocks.openDispatch,
	openPostgresSecretActivationStoreV1: storeMocks.openActivation,
	openPostgresSecretKeyRotationStoreV1: storeMocks.openRotation,
	PostgresConversationEventTransactionV1: storeMocks.openEvents,
}));

import type { PlatformConversationWorkerLifecycleStatusV1 } from "./conversation-worker";
import {
	createPlatformConversationDispatchWorkerV1,
	createPlatformSecretActivationWorkerV1,
	createPlatformSecretRotationWorkerV1,
	startPlatformWorker,
	startPlatformWorkerFromDeploymentV1,
	startPlatformWorkerFromDeploymentV2,
} from "./index";

const sourceKeyPair = generateKeyPairSync("rsa", { modulusLength: 3072 });
const sourcePublicKey = sourceKeyPair.publicKey.export({
	format: "der",
	type: "spki",
});
const targetKeyPair = generateKeyPairSync("rsa", { modulusLength: 3072 });
const targetPublicKey = targetKeyPair.publicKey.export({
	format: "der",
	type: "spki",
});
const validKeys = [
	{
		keyVersion: "key_01",
		privateKeyPkcs8DerBase64: sourceKeyPair.privateKey
			.export({ format: "der", type: "pkcs8" })
			.toString("base64"),
	},
] as const;
const validRotationKeys = [
	...validKeys,
	{
		keyVersion: "key_02",
		privateKeyPkcs8DerBase64: targetKeyPair.privateKey
			.export({ format: "der", type: "pkcs8" })
			.toString("base64"),
	},
] as const;
const kubernetesClient = {
	async applyCandidateWorkload() {
		return { workloadUid: "workload_01", workloadGeneration: 1 };
	},
	async applyImmutableSecret() {
		return "created" as const;
	},
	async observeCandidateWorkload() {
		return null;
	},
};

const dispatchAuthorization = {
	async authorize() {
		return { outcome: "denied" as const };
	},
};

describe("Conversation dispatch worker assembly", () => {
	beforeEach(() => {
		storeMocks.openDispatch.mockClear();
		storeMocks.openEvents.mockClear();
		storeMocks.dispatchStore.close.mockReset();
		storeMocks.dispatchStore.close.mockResolvedValue();
		storeMocks.eventTransaction.close.mockReset();
		storeMocks.eventTransaction.close.mockResolvedValue();
	});

	it("returns one closable dispatch entrypoint", async () => {
		const worker = createPlatformConversationDispatchWorkerV1({
			databaseUrl: "postgres://test",
			authorization: dispatchAuthorization,
			runtimeHost: {
				baseUrl: "http://runtime.internal",
				serviceToken: "synthetic-service-token",
				fetch: vi.fn<typeof fetch>(),
			},
		});

		expect(Object.keys(worker).toSorted()).toEqual(["close", "dispatch"]);
		await worker.close();
		expect(storeMocks.dispatchStore.close).toHaveBeenCalledOnce();
		expect(storeMocks.eventTransaction.close).toHaveBeenCalledOnce();
	});

	it("closes both Stores when RuntimeHost client validation fails", () => {
		expect(() =>
			createPlatformConversationDispatchWorkerV1({
				databaseUrl: "postgres://test",
				authorization: dispatchAuthorization,
				runtimeHost: {
					baseUrl: "ftp://runtime.invalid",
					serviceToken: "synthetic-service-token",
				},
			}),
		).toThrow("RuntimeHost base URL is invalid");
		expect(storeMocks.dispatchStore.close).toHaveBeenCalledOnce();
		expect(storeMocks.eventTransaction.close).toHaveBeenCalledOnce();
	});
});

describe("Secret activation worker assembly", () => {
	beforeEach(() => {
		storeMocks.openActivation.mockClear();
		storeMocks.activationStore.close.mockReset();
		storeMocks.activationStore.close.mockResolvedValue();
	});

	it.each([
		["keyring", [], 30_000, "Secret keyring is invalid"],
		["lease", validKeys, 0, "Invalid Secret activation command"],
	] as const)(
		"closes the Store when %s validation fails after opening it",
		(_failure, keys, leaseMs, expectedMessage) => {
			storeMocks.activationStore.close.mockRejectedValueOnce(
				new Error("cleanup failure must not replace startup failure"),
			);

			expect(() =>
				createPlatformSecretActivationWorkerV1({
					databaseUrl: "postgres://test",
					kubernetesClient,
					keys,
					leaseMs,
				}),
			).toThrowError(expectedMessage);
			expect(storeMocks.openActivation).toHaveBeenCalledOnce();
			expect(storeMocks.activationStore.close).toHaveBeenCalledOnce();
		},
	);

	it("returns the normal closable worker after successful assembly", async () => {
		const worker = createPlatformSecretActivationWorkerV1({
			databaseUrl: "postgres://test",
			kubernetesClient,
			keys: validKeys,
		});

		await worker.close();

		expect(storeMocks.activationStore.close).toHaveBeenCalledOnce();
	});
});

describe("Secret rotation worker assembly", () => {
	beforeEach(() => {
		storeMocks.openRotation.mockClear();
		storeMocks.rotationStore.close.mockReset();
		storeMocks.rotationStore.close.mockResolvedValue();
	});

	it("returns a closable rotate/retire worker with Worker-only key material", async () => {
		const worker = createPlatformSecretRotationWorkerV1({
			databaseUrl: "postgres://test",
			keys: validRotationKeys,
			encryptionKeys: {
				schemaVersion: 1,
				activeWrappingKeyVersion: "key_02",
				keys: [
					{
						schemaVersion: 1,
						keyVersion: "key_01",
						wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
						publicKeySpkiDerBase64: sourcePublicKey.toString("base64"),
						publicKeyFingerprint: createHash("sha256")
							.update(sourcePublicKey)
							.digest("hex"),
						rsaModulusBits: 3072,
						status: "retiring",
					},
					{
						schemaVersion: 1,
						keyVersion: "key_02",
						wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
						publicKeySpkiDerBase64: targetPublicKey.toString("base64"),
						publicKeyFingerprint: createHash("sha256")
							.update(targetPublicKey)
							.digest("hex"),
						rsaModulusBits: 3072,
						status: "active",
					},
				],
			},
		});

		expect(Object.keys(worker).toSorted()).toEqual([
			"close",
			"retire",
			"rotate",
		]);
		await worker.close();
		expect(storeMocks.rotationStore.close).toHaveBeenCalledOnce();
		expect(JSON.stringify(worker)).not.toContain("privateKeyPkcs8DerBase64");
	});

	it("closes the Store when rotation key validation fails", () => {
		expect(() =>
			createPlatformSecretRotationWorkerV1({
				databaseUrl: "postgres://test",
				keys: validRotationKeys,
				encryptionKeys: { schemaVersion: 1, keys: [] },
			}),
		).toThrow("Secret rotation keys are invalid");
		expect(storeMocks.rotationStore.close).toHaveBeenCalledOnce();
	});
});

describe("platform worker lifecycle", () => {
	it("reports ready and stops idempotently", () => {
		const messages: string[] = [];
		const worker = startPlatformWorker({
			heartbeatMs: 10,
			log: (message) => messages.push(message),
		});

		worker.stop();
		worker.stop();

		expect(messages.map((message) => JSON.parse(message))).toEqual([
			{ service: "platform-worker", status: "ready" },
			{ service: "platform-worker", status: "stopped" },
		]);
	});

	it.each(["gateway", "maintenance"] as const)(
		"awaits both primary closures before shared deployment cleanup when %s fails",
		async (failed) => {
			const pending = Promise.withResolvers<void>();
			const fail = new Error("synthetic close failure");
			const close = (side: typeof failed) =>
				vi.fn(() => (side === failed ? Promise.reject(fail) : pending.promise));
			const gatewayClose = close("gateway");
			const maintenanceClose = close("maintenance");
			const closeDeployment = vi.fn(async () => {});
			const primary = startPlatformWorker({
				log: () => undefined,
				nativeMetadataGateway: {
					port: 0,
					hostname: "127.0.0.1",
					app: { fetch: async () => new Response(null, { status: 404 }) },
					close: gatewayClose,
				},
				maintenanceTerminal: {
					serviceToken: "fixture-maintenance-transport-credential",
					attach: async () => {
						throw new Error("unexpected attach");
					},
					close: maintenanceClose,
				},
			});
			const worker = await startPlatformWorkerFromDeploymentV2({
				startPrimary: () => primary,
				startWorkload: async () => ({ stop: async () => {} }),
				startConversation: async () => ({
					status: () => "running",
					stop: async () => {},
				}),
				closeDeployment,
			});
			const signalStop = primary.stop();
			const processStop = worker.stop();
			const results = Promise.allSettled([signalStop, processStop]);
			try {
				await vi.waitFor(() => {
					expect(gatewayClose).toHaveBeenCalledOnce();
					expect(maintenanceClose).toHaveBeenCalledOnce();
				});
				expect(closeDeployment).not.toHaveBeenCalled();
			} finally {
				pending.resolve();
				await results;
			}
			const [signalResult, processResult] = await results;
			expect(signalResult?.status).toBe("rejected");
			expect(processResult).toEqual(signalResult);
			expect(closeDeployment).toHaveBeenCalledOnce();
		},
	);

	it("closes acquired resources exactly once when the CLI cannot bind the gateway", async () => {
		const occupied = createServer().listen(0, "127.0.0.1");
		try {
			await once(occupied, "listening");
			const address = occupied.address();
			if (!address || typeof address === "string")
				throw new Error("Missing port");
			const deployment = `data:text/javascript,${encodeURIComponent(`
				export async function createPlatformNativeMetadataGatewayOptionsV1() {
					console.info("shared directory opened");
					return {
						port: ${address.port},
						hostname: "127.0.0.1",
						app: { fetch: async () => new Response(null, { status: 404 }) },
						close: async () => console.info("gateway released"),
					};
				}
				export async function createPlatformWorkloadWorkerOptionsV1() {
					console.info("workload startup attempted");
					await new Promise(() => {});
				}
				export async function closePlatformWorkerSharedDeploymentV1() {
					console.info("shared directory released");
				}
			`)}`;
			const run = promisify(execFile)(
				process.execPath,
				[
					"--import",
					"tsx",
					fileURLToPath(new URL("./index.ts", import.meta.url)),
				],
				{
					cwd: fileURLToPath(new URL("..", import.meta.url)),
					env: {
						PATH: process.env.PATH,
						PLATFORM_WORKER_DEPLOYMENT_MODULE: deployment,
					},
					timeout: 10_000,
				},
			);
			await expect(run).rejects.toMatchObject({
				code: 1,
				stdout:
					"shared directory opened\ngateway released\nshared directory released\n",
				stderr:
					"Platform Worker failed to start; check deployment configuration\n",
			});
		} finally {
			await new Promise<void>((resolve) => occupied.close(() => resolve()));
		}
	}, 15_000);

	it.each([
		"maintenance factory",
		"observability",
		"maintenance credential",
	] as const)(
		"releases primary resources before the shared directory when CLI %s fails",
		async (failure) => {
			const originalArgv = process.argv[1];
			const originalExitCode = process.exitCode;
			const signals = ["SIGINT", "SIGTERM"] as const;
			const originalHandlers = signals.map((signal) =>
				process.listeners(signal),
			);
			const events: string[] = [];
			const info = vi.spyOn(console, "info").mockImplementation((event) => {
				events.push(String(event));
			});
			const failed = Promise.withResolvers<void>();
			const reportStartupFailure = vi
				.spyOn(console, "error")
				.mockImplementation(() => {
					failed.resolve();
				});
			const module = `data:text/javascript,${encodeURIComponent(`
			export async function createMaintenanceTerminalOptions() {
				if (${JSON.stringify(failure)} === "maintenance factory")
					throw new Error("synthetic maintenance configuration failure");
				return {
					serviceToken: "invalid",
					attach: async () => { throw new Error("unexpected attach"); },
					close: async () => console.info("maintenance released"),
				};
			}
			export async function closePlatformWorkerSharedDeploymentV1() {
				console.info("shared directory closed");
			}
		`)}`;
			try {
				vi.resetModules();
				vi.stubEnv(
					"PLATFORM_MAINTENANCE_IMAGE",
					failure === "observability" ? undefined : "fixture-image",
				);
				vi.stubEnv(
					"AGENT_INFRA_OBSERVABILITY_OTLP_ENDPOINT",
					failure === "observability" ? "invalid-endpoint" : undefined,
				);
				vi.stubEnv("PLATFORM_WORKER_DEPLOYMENT_MODULE", module);
				vi.doMock("./native-metadata-deployment.js", () => ({
					createPlatformNativeMetadataGatewayOptionsV1: async () => {
						events.push("shared directory open");
						return {
							port: 0,
							hostname: "127.0.0.1",
							app: { fetch: async () => new Response(null, { status: 404 }) },
							close: async () => {
								await new Promise<void>((resolve) => setImmediate(resolve));
								events.push("gateway released");
							},
						};
					},
				}));
				vi.doMock("./runtime-model-directory-deployment.js", () => ({
					createPlatformRuntimeModelDirectoryOptionsV1: async () => undefined,
				}));
				vi.doMock("./saved-key-candidates-deployment.js", () => ({
					createPlatformSavedKeyCandidatesOptionsV1: async () => undefined,
				}));
				process.argv[1] = fileURLToPath(new URL("./index.ts", import.meta.url));
				if (failure === "maintenance factory") {
					await expect(import("./index.js")).rejects.toThrow(
						"synthetic maintenance configuration failure",
					);
				} else {
					await import("./index.js");
					await failed.promise;
					expect(reportStartupFailure).toHaveBeenCalledOnce();
				}
				expect(events.at(0)).toBe("shared directory open");
				expect(events.at(-1)).toBe("shared directory closed");
				expect(events.slice(1, -1).toSorted()).toEqual(
					failure === "maintenance credential"
						? ["gateway released", "maintenance released"]
						: ["gateway released"],
				);
			} finally {
				if (originalArgv === undefined) process.argv.splice(1, 1);
				else process.argv[1] = originalArgv;
				process.exitCode = originalExitCode;
				for (const [index, signal] of signals.entries()) {
					for (const listener of process.listeners(signal)) {
						if (!originalHandlers[index]?.includes(listener))
							process.removeListener(signal, listener);
					}
				}
				vi.doUnmock("./native-metadata-deployment.js");
				vi.doUnmock("./runtime-model-directory-deployment.js");
				vi.doUnmock("./saved-key-candidates-deployment.js");
				vi.unstubAllEnvs();
				info.mockRestore();
				reportStartupFailure.mockRestore();
			}
		},
	);

	it("starts and stops the existing and workload loops together", async () => {
		const primary = { stop: vi.fn() };
		const workload = { stop: vi.fn(async () => undefined) };
		const startPrimary = vi.fn(() => primary);
		const startWorkload = vi.fn(async () => workload);

		const worker = await startPlatformWorkerFromDeploymentV1({
			startPrimary,
			startWorkload,
		});
		expect(startPrimary).toHaveBeenCalledOnce();
		expect(startWorkload).toHaveBeenCalledOnce();
		const stopping = worker.stop();
		expect(worker.stop()).toBe(stopping);
		await stopping;
		expect(primary.stop).toHaveBeenCalledOnce();
		expect(workload.stop).toHaveBeenCalledOnce();
	});
	it("still stops the workload loop when the existing loop throws synchronously", async () => {
		const primary = {
			stop: vi.fn(() => {
				throw new Error("primary shutdown failed");
			}),
		};
		const workload = { stop: vi.fn(async () => undefined) };
		const worker = await startPlatformWorkerFromDeploymentV1({
			startPrimary: () => primary,
			startWorkload: async () => workload,
		});

		await expect(worker.stop()).rejects.toThrow("primary shutdown failed");
		expect(primary.stop).toHaveBeenCalledOnce();
		expect(workload.stop).toHaveBeenCalledOnce();
	});

	it("waits for workload shutdown to drain before surfacing a primary failure", async () => {
		const primary = {
			stop: vi.fn(() => {
				throw new Error("primary shutdown failed");
			}),
		};
		let finishWorkloadStop: (() => void) | undefined;
		const workload = {
			stop: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						finishWorkloadStop = resolve;
					}),
			),
		};
		const worker = await startPlatformWorkerFromDeploymentV1({
			startPrimary: () => primary,
			startWorkload: async () => workload,
		});

		let settled = false;
		const stopping = worker.stop().finally(() => {
			settled = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(primary.stop).toHaveBeenCalledOnce();
		expect(workload.stop).toHaveBeenCalledOnce();
		expect(settled).toBe(false);
		finishWorkloadStop?.();
		await expect(stopping).rejects.toThrow("primary shutdown failed");
	});

	it("stops the existing loop when workload assembly fails", async () => {
		const primary = { stop: vi.fn() };
		await expect(
			startPlatformWorkerFromDeploymentV1({
				startPrimary: () => primary,
				startWorkload: async () => {
					throw new Error("deployment unavailable");
				},
			}),
		).rejects.toThrow("deployment unavailable");
		expect(primary.stop).toHaveBeenCalledOnce();
	});
	it.each([false, true])(
		"awaits asynchronous primary cleanup on assembly failure (rejects: %s)",
		async (rejects) => {
			const deploymentFailure = new Error("deployment unavailable");
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const cleanup = gate.then(() => {
				if (rejects) throw new Error("primary shutdown failed");
			});
			void cleanup.catch(() => undefined);
			const primary = { stop: vi.fn(() => cleanup) };
			let settled = false;
			const failure = startPlatformWorkerFromDeploymentV1({
				startPrimary: () => primary,
				startWorkload: async () => {
					throw deploymentFailure;
				},
			}).catch((error) => {
				settled = true;
				return error;
			});
			await vi.waitFor(() => expect(primary.stop).toHaveBeenCalledOnce());
			try {
				expect(settled).toBe(false);
			} finally {
				release();
			}
			expect(await failure).toBe(deploymentFailure);
		},
	);
	it("preserves the workload assembly failure when primary cleanup also fails", async () => {
		const deploymentFailure = new Error("deployment unavailable");
		const primary = {
			stop: vi.fn(() => {
				throw new Error("primary shutdown failed");
			}),
		};
		await expect(
			startPlatformWorkerFromDeploymentV1({
				startPrimary: () => primary,
				startWorkload: async () => {
					throw deploymentFailure;
				},
			}),
		).rejects.toBe(deploymentFailure);
		expect(primary.stop).toHaveBeenCalledOnce();
	});

	it.each(
		(["SIGINT", "SIGTERM"] as const).flatMap((signal) => [
			{
				signal,
				duringAssembly: false,
				rejectsAssembly: false,
				rejectsShutdown: false,
			},
			{
				signal,
				duringAssembly: false,
				rejectsAssembly: false,
				rejectsShutdown: true,
			},
			{
				signal,
				duringAssembly: true,
				rejectsAssembly: false,
				rejectsShutdown: true,
			},
			{
				signal,
				duringAssembly: true,
				rejectsAssembly: true,
				rejectsShutdown: false,
			},
		]),
	)(
		"handles $signal assembly and shutdown (pending: $duringAssembly, assembly rejects: $rejectsAssembly, shutdown rejects: $rejectsShutdown)",
		async ({ signal, duringAssembly, rejectsAssembly, rejectsShutdown }) => {
			const originalArgv = process.argv[1];
			const originalExitCode = process.exitCode;
			vi.useFakeTimers();
			const workload = {
				stop: vi.fn(async () => {
					if (rejectsShutdown) throw new Error("synthetic shutdown failure");
				}),
			};
			let finishAssembly!: () => void;
			const assembly = new Promise<void>((resolve) => {
				finishAssembly = resolve;
			});
			let startupSignal: AbortSignal | undefined;
			const startWorkload = vi.fn(
				async (_module?: string, signal?: AbortSignal) => {
					startupSignal = signal;
					if (duringAssembly) await assembly;
					if (rejectsAssembly) throw new Error("synthetic assembly failure");
					return workload;
				},
			);
			const unhandled: unknown[] = [];
			const onUnhandled = (error: unknown) => unhandled.push(error);
			const on = vi.spyOn(process, "on");
			const exit = vi
				.spyOn(process, "exit")
				.mockImplementation((() => undefined) as never);
			const info = vi
				.spyOn(console, "info")
				.mockImplementation(() => undefined);
			const error = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);
			// The entry module is loaded again after vi.resetModules(); on a busy
			// runner that takes longer than vi.waitFor's default second (#5512).
			let loading: Promise<unknown> | undefined;
			try {
				vi.resetModules();
				vi.doMock("./conversation-worker.js", () => ({
					startPlatformConversationWorkerFromDeploymentV2: async () => ({
						stop: async () => {},
					}),
				}));
				vi.doMock("./workload-worker.js", () => ({
					startPlatformWorkloadWorkerFromDeploymentV1: startWorkload,
				}));
				process.argv[1] = fileURLToPath(new URL("./index.ts", import.meta.url));
				process.exitCode = undefined;
				process.on("unhandledRejection", onUnhandled);

				loading = import("./index.js");
				if (duringAssembly) {
					await vi.waitFor(() => expect(startWorkload).toHaveBeenCalledOnce(), {
						timeout: 30_000,
					});
					process.emit(signal);
					expect(startupSignal?.aborted).toBe(true);
					await vi.waitFor(() =>
						expect(
							info.mock.calls.map(([message]) => JSON.parse(String(message))),
						).toContainEqual({ service: "platform-worker", status: "stopped" }),
					);
					expect(workload.stop).not.toHaveBeenCalled();
					finishAssembly();
					await loading;
				} else {
					await loading;
					process.emit(signal);
				}
				await vi.advanceTimersByTimeAsync(0);

				expect(startWorkload).toHaveBeenCalledOnce();
				expect(workload.stop).toHaveBeenCalledTimes(rejectsAssembly ? 0 : 1);
				expect(process.exitCode).toBe(
					rejectsAssembly || rejectsShutdown ? 1 : undefined,
				);
				expect(unhandled).toEqual([]);
				expect(
					info.mock.calls.map(([message]) => JSON.parse(String(message))),
				).toEqual([
					{ service: "platform-worker", status: "ready" },
					{ service: "platform-worker", status: "stopped" },
				]);
				expect(error.mock.calls).toEqual(
					rejectsAssembly
						? [
								[
									"Platform Worker failed to start; check deployment configuration",
								],
							]
						: [],
				);
				const failed = rejectsAssembly || rejectsShutdown;
				expect(vi.getTimerCount()).toBe(failed ? 1 : 0);
				process.emit(signal);
				process.emit(signal === "SIGINT" ? "SIGTERM" : "SIGINT");
				expect(vi.getTimerCount()).toBe(failed ? 1 : 0);
				expect(exit).not.toHaveBeenCalled();
				await vi.runOnlyPendingTimersAsync();
				if (failed) {
					expect(exit).toHaveBeenCalledOnce();
					expect(exit).toHaveBeenCalledWith(1);
				} else expect(exit).not.toHaveBeenCalled();
			} finally {
				finishAssembly();
				// A load still running must finish against this case's mocks, not
				// the next case's.
				await loading?.catch(() => undefined);
				await vi.advanceTimersByTimeAsync(0);
				process.off("unhandledRejection", onUnhandled);
				for (const [signal, listener] of on.mock.calls)
					if (signal === "SIGINT" || signal === "SIGTERM")
						process.off(signal, listener);
				if (originalArgv === undefined) process.argv.splice(1, 1);
				else process.argv[1] = originalArgv;
				process.exitCode = originalExitCode;
				vi.doUnmock("./workload-worker.js");
				vi.doUnmock("./conversation-worker.js");
				on.mockRestore();
				exit.mockRestore();
				info.mockRestore();
				error.mockRestore();
				vi.useRealTimers();
			}
		},
		60_000,
	);
});

describe("Platform Worker production V2 lifecycle", () => {
	it("keeps conversation processing available when operations collection cannot start", async () => {
		let running = true;
		const worker = await startPlatformWorkerFromDeploymentV2({
			startPrimary: () => ({ stop: async () => undefined }),
			startWorkload: async () => ({ stop: async () => undefined }),
			startConversation: async () => ({
				status: () => (running ? "running" : "stopped"),
				stop: async () => {
					running = false;
				},
			}),
			startOperations: async () => {
				throw new Error("synthetic operations backend unavailable");
			},
		});
		expect(worker.conversationStatus()).toBe("running");
		await worker.stop();
		expect(worker.conversationStatus()).toBe("stopped");
	});
	it("drains workload and conversation before closing shared deployment resources", async () => {
		const lines: string[] = [];
		const stopOrder: string[] = [];
		const workloadCanStop = Promise.withResolvers<void>();
		let conversationStatus: PlatformConversationWorkerLifecycleStatusV1 =
			"not_started";
		const primary = {
			stop: vi.fn(async () => {
				stopOrder.push("primary");
			}),
		};
		const workload = {
			stop: vi.fn(async () => {
				await workloadCanStop.promise;
				stopOrder.push("workload");
			}),
		};
		const conversation = {
			status: () => conversationStatus,
			stop: vi.fn(() => {
				conversationStatus = "stopping";
				stopOrder.push("conversation");
				return Promise.resolve().then(() => {
					conversationStatus = "stopped";
				});
			}),
		};
		conversationStatus = "running";
		const worker = await startPlatformWorkerFromDeploymentV2({
			startPrimary: () => primary,
			startWorkload: async () => workload,
			startConversation: async () => conversation,
			closeDeployment: async () => {
				stopOrder.push("shared-deployment");
			},
			observabilityOptions: {
				output: new Writable({
					write(chunk, _encoding, done) {
						lines.push(String(chunk));
						done();
					},
				}),
			},
		});
		expect(lines.join("\n")).toContain('"stage":"workload"');
		expect(lines.join("\n")).toContain('"outcome":"completed"');
		expect(worker.conversationStatus()).toBe("running");
		expect(worker.observabilityStatus().state).toBe("active");
		const stopping = worker.stop();
		expect(worker.conversationStatus()).toBe("stopping");
		expect(worker.stop()).toBe(stopping);
		await vi.waitFor(() => expect(workload.stop).toHaveBeenCalledOnce());
		expect(stopOrder).toEqual(["conversation"]);
		workloadCanStop.resolve();
		await stopping;
		expect(worker.conversationStatus()).toBe("stopped");
		expect(primary.stop).toHaveBeenCalledOnce();
		expect(workload.stop).toHaveBeenCalledOnce();
		expect(conversation.stop).toHaveBeenCalledOnce();
		expect(stopOrder).toEqual([
			"conversation",
			"workload",
			"primary",
			"shared-deployment",
		]);
		expect(worker.observabilityStatus().state).toBe("closed");
	});
	it("records unavailable workload startup without replacing the assembly error", async () => {
		const lines: string[] = [];
		await expect(
			startPlatformWorkerFromDeploymentV2({
				startPrimary: () => ({ stop: async () => {} }),
				startWorkload: async () => {
					throw new Error("workload dependency unavailable");
				},
				observabilityOptions: {
					output: new Writable({
						write(chunk, _encoding, done) {
							lines.push(String(chunk));
							done();
						},
					}),
				},
			}),
		).rejects.toThrow("workload dependency unavailable");
		const output = lines.join("\n");
		expect(output).toContain('"stage":"workload"');
		expect(output).toContain('"outcome":"failed"');
		expect(output).toContain('"code":"WORKLOAD_UNAVAILABLE"');
	});
	it("keeps Conversation status stopping when conversation cleanup fails", async () => {
		let conversationStatus: PlatformConversationWorkerLifecycleStatusV1 =
			"running";
		const worker = await startPlatformWorkerFromDeploymentV2({
			startPrimary: () => ({ stop: async () => {} }),
			startWorkload: async () => ({ stop: async () => {} }),
			startConversation: async () => ({
				status: () => conversationStatus,
				stop: () => {
					conversationStatus = "stopping";
					throw new Error("conversation cleanup failed");
				},
			}),
		});
		await expect(worker.stop()).rejects.toThrow("conversation cleanup failed");
		expect(worker.conversationStatus()).toBe("stopping");
	});
	it("starts WeCom authorization before conversation and drains conversation first", async () => {
		const startOrder: string[] = [];
		const stopOrder: string[] = [];
		const worker = await startPlatformWorkerFromDeploymentV2({
			startPrimary: () => ({
				stop: () => {
					stopOrder.push("primary");
				},
			}),
			startWorkload: async () => {
				startOrder.push("workload");
				return {
					stop: async () => {
						stopOrder.push("workload");
					},
				};
			},
			startConversation: async () => {
				startOrder.push("conversation");
				return {
					status: () => "running",
					stop: async () => {
						stopOrder.push("conversation");
					},
				};
			},
			startWecom: async () => {
				startOrder.push("wecom");
				return {
					stop: async () => {
						stopOrder.push("wecom");
					},
				};
			},
		});
		expect(startOrder).toEqual(["workload", "wecom", "conversation"]);
		await worker.stop();
		expect(stopOrder).toEqual(["conversation", "wecom", "workload", "primary"]);
	});
	it("holds conversation polling while WeCom authorization is assembling", async () => {
		const ready = Promise.withResolvers<{
			status(): PlatformConversationWorkerLifecycleStatusV1;
			stop(): Promise<void>;
		}>();
		const startWecom = vi.fn(() => ready.promise);
		const startConversation = vi.fn(async () => ({
			status: () => "running" as const,
			stop: async () => {},
		}));
		const starting = startPlatformWorkerFromDeploymentV2({
			startPrimary: () => ({ stop: () => {} }),
			startWorkload: async () => ({ stop: async () => {} }),
			startWecom,
			startConversation,
		});
		await vi.waitFor(() => expect(startWecom).toHaveBeenCalledOnce());
		expect(startConversation).not.toHaveBeenCalled();
		ready.resolve({ status: () => "running", stop: async () => {} });
		const worker = await starting;
		expect(startConversation).toHaveBeenCalledOnce();
		await worker.stop();
	});
	it("drains workload before conversation starts when required WeCom assembly fails", async () => {
		const lifecycle: string[] = [];
		const stops = {
			primary: vi.fn(),
			workload: vi.fn(async () => {
				await Promise.resolve();
				lifecycle.push("workload");
				throw new Error("workload stop failure");
			}),
			conversation: vi.fn(async () => {}),
		};
		const startConversation = vi.fn(async () => ({
			status: () => "running" as const,
			stop: stops.conversation,
		}));
		await expect(
			startPlatformWorkerFromDeploymentV2({
				startPrimary: () => ({ stop: stops.primary }),
				startWorkload: async () => ({ stop: stops.workload }),
				startConversation,
				startWecom: async () => {
					throw new Error("missing trusted WeCom deployment");
				},
				closeDeployment: async () => {
					lifecycle.push("shared-deployment");
				},
			}),
		).rejects.toThrow("missing trusted WeCom deployment");
		expect(stops.primary).toHaveBeenCalledOnce();
		expect(stops.workload).toHaveBeenCalledOnce();
		expect(startConversation).not.toHaveBeenCalled();
		expect(stops.conversation).not.toHaveBeenCalled();
		expect(lifecycle).toEqual(["workload", "shared-deployment"]);
	});
	it("drains already-started loops when conversation assembly fails", async () => {
		const primary = { stop: vi.fn(async () => {}) };
		const workload = { stop: vi.fn(async () => {}) };
		await expect(
			startPlatformWorkerFromDeploymentV2({
				startPrimary: () => primary,
				startWorkload: async () => workload,
				startConversation: async () => {
					throw new Error("synthetic conversation assembly failure");
				},
			}),
		).rejects.toThrow("synthetic conversation assembly failure");
		expect(primary.stop).toHaveBeenCalledOnce();
		expect(workload.stop).toHaveBeenCalledOnce();
	});
});

it("stops reserve replenishment before draining conversations and closes each loop once", async () => {
	const order: string[] = [];
	const loop = (name: string) => ({
		stop: vi.fn(async () => {
			order.push(name);
		}),
	});
	const reserve = loop("reserves");
	const conversation = {
		...loop("conversation"),
		status: () => "running" as const,
	};
	const worker = await startPlatformWorkerFromDeploymentV2({
		startPrimary: () => loop("primary"),
		startWorkload: async () => loop("workload"),
		startReserves: async () => reserve,
		startConversation: async () => conversation,
	});
	const stopping = worker.stop();
	expect(worker.stop()).toBe(stopping);
	await stopping;
	expect(order).toEqual(["reserves", "conversation", "workload", "primary"]);
	expect(reserve.stop).toHaveBeenCalledOnce();
});
it("closes reserve resources if later conversation startup fails", async () => {
	const reserve = { stop: vi.fn(async () => {}) };
	const workload = { stop: vi.fn(async () => {}) };
	const primary = { stop: vi.fn(async () => {}) };
	await expect(
		startPlatformWorkerFromDeploymentV2({
			startPrimary: () => primary,
			startWorkload: async () => workload,
			startReserves: async () => reserve,
			startConversation: async () => {
				throw new Error("conversation-start-failed");
			},
		}),
	).rejects.toThrow("conversation-start-failed");
	expect(reserve.stop).toHaveBeenCalledOnce();
	expect(workload.stop).toHaveBeenCalledOnce();
	expect(primary.stop).toHaveBeenCalledOnce();
});
