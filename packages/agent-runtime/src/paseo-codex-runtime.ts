import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import {
	codexModelOperationFailure,
	openCodexModelTransport,
} from "./codex-model-transport.js";
import type { RuntimeExternalActionAuthorizer } from "./driver.js";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";
import { openPaseoNativeSession } from "./paseo-native-session.js";
import { openPiPodDaemon, piPodPaths } from "./paseo-pod.js";
import type { PaseoTransport } from "./paseo-transport.js";
import { piDeploymentFiles } from "./pi-tools.js";
import { openPublishedDeploymentSkills } from "./published-deployment-skills.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

export interface PaseoCodexRuntimeOption {
	readonly modelOptionId: string;
	readonly model: string;
	readonly reasoningLevels: readonly string[];
	readonly endpoint: string;
	readonly authentication: "api-key" | "bearer";
}

export interface PaseoCodexRuntimeOptions {
	readonly textOnly?: boolean;
	readonly deploymentSkillScope?: string;
	readonly skillDirectory?: RuntimeFilesystemSkillDirectoryV1;
	readonly authorizeInitialModelAction?: RuntimeExternalActionAuthorizer;
	readonly authorizeModelAction: RuntimeExternalActionAuthorizer;
	readonly path: string;
	readonly configVersion: string;
	readonly defaultModelOptionId: string;
	readonly defaultReasoningLevel: string;
	readonly modelOptions: readonly PaseoCodexRuntimeOption[];
}

/** One Session Pod owns the SDK daemon; only its loopback proxy receives execution credentials. */
export async function openPaseoCodexRuntime(options: PaseoCodexRuntimeOptions) {
	if (
		!options.authorizeModelAction ||
		options.modelOptions.some(
			(option) => option.authentication !== "bearer" || "credential" in option,
		)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return SessionRuntimeDriver.open({
		path: options.path,
		workspaceRoot: piPodPaths.workspaces,
		configVersion: options.configVersion,
		defaultModelOptionId: options.defaultModelOptionId,
		defaultReasoningLevel: options.defaultReasoningLevel,
		modelOptions: options.modelOptions.map((option) => ({
			modelOptionId: option.modelOptionId,
			nativeModelId: option.model,
			reasoningLevels: option.reasoningLevels,
		})),
		supportsAttachments: true,
		workspaceAttachments: true,
		supportsResultFiles: true,
		sandboxReferences: true,
		supportsInput: (input) => {
			const text = "text" in input ? input.text : "";
			return (
				(text.trim().length > 0 || input.attachments.length > 0) &&
				!text.trimStart().startsWith("/")
			);
		},
		cursorPrefix: "codex",
		nativeCommandSourceVersion: "0.153.0",
		paseoCommandDiscovery: true,
		// The companion retires the original process tree when the Host pipe closes.
		retireSession: async () => {},
		completionStatus: (reason) =>
			reason === "stop"
				? "completed"
				: reason === "aborted"
					? "cancelled"
					: reason === "error"
						? "failed"
						: "unknown",
		openSession: async (session) => {
			let submission: { session: typeof session } | undefined;
			const option = options.modelOptions.find(
				(value) => value.modelOptionId === session.selection.modelOptionId,
			);
			if (!option || session.browser || !session.codexThread)
				throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
			await mkdir(session.directory, { recursive: true, mode: 0o700 });
			if ((await realpath(session.directory)) !== session.directory)
				throw new Error("RUNTIME_CONFIGURATION_INVALID");
			let confirmed = false;
			const modelUnknown = Promise.withResolvers<void>();
			let markingUnknown: Promise<void> | undefined;
			const markUnknown = (source: typeof session) =>
				(markingUnknown ??= source.markUnknown?.() ?? Promise.resolve());
			const authorize = createPaseoModelAuthorizer(
				options.authorizeInitialModelAction,
				options.authorizeModelAction,
			);
			const openRequest = (source: typeof session) =>
				paseoModelRequest(
					source,
					authorize,
					() => {
						confirmed = true;
					},
					async () => {
						modelUnknown.resolve();
						await markUnknown(source);
					},
				);
			const model = option.model;
			const proxy = await openCodexModelTransport(
				[
					{
						internalModel: model,
						model: option.model,
						endpoint: option.endpoint,
					},
				],
				{
					officialLane: options.textOnly ? "text-only" : true,
					hasSubmittedExecution: () => submission !== undefined,
					beforeRequest: async (context, signal) => {
						const original = submission;
						if (!original) throw new Error("RUNTIME_AUTHORIZATION_DENIED");
						const source = original.session;
						const assertSubmitted = () => {
							signal.throwIfAborted();
							if (original !== submission)
								throw new Error("RUNTIME_AUTHORIZATION_DENIED");
						};
						signal.throwIfAborted();
						confirmed = false;
						await source.admit();
						assertSubmitted();
						if (!transport)
							throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
						try {
							await transport.bindCodexModelThread(context.threadId);
						} catch (error) {
							assertSubmitted();
							modelUnknown.resolve();
							await markUnknown(source);
							throw error;
						}
						assertSubmitted();
						const request = await openRequest(source)("main");
						let credential: string | undefined;
						const assertCurrent = () => {
							assertSubmitted();
							request.revalidate?.();
						};
						try {
							assertSubmitted();
							credential = await request.resolveCredential?.();
							assertCurrent();
						} catch (error) {
							await request.receipt?.("failed", false);
							throw error;
						}
						return {
							credential,
							assertCurrent,
							started: async () => {
								await request.receipt?.("sent", false);
							},
							finish: async (outcome) => {
								await request.receipt?.(
									outcome.phase === "succeeded" ? "completed" : outcome.phase,
									outcome.phase === "succeeded",
									{
										stage: "stream_validation",
										sent: true,
										durationMs: outcome.durationMs ?? 0,
										...(outcome.phase === "succeeded"
											? { usage: outcome.usage }
											: {
													failureCode: codexModelOperationFailure(
														outcome.failureCode,
													),
												}),
									},
								);
							},
						};
					},
				},
				{
					sessionSelection: {
						internalModel: model,
						reasoningLevel: session.selection.reasoningLevel,
					},
				},
			);
			const access = proxy.modelAccessFor(
				createHash("sha256").update(session.runtimeSessionRef).digest("hex"),
			);
			let daemon: Awaited<ReturnType<typeof openPiPodDaemon>> | undefined;
			let transport: PaseoTransport | undefined;
			const close = async () => {
				submission = undefined;
				try {
					await proxy.close();
				} finally {
					try {
						await transport?.close();
					} finally {
						await daemon?.close();
					}
				}
			};
			try {
				const reference = session.connectionReference;
				const selected =
					options.deploymentSkillScope && reference && !options.textOnly
						? await openPublishedDeploymentSkills({
								root: piDeploymentFiles,
								scope: options.deploymentSkillScope,
								sessionScope: `${reference.agentId}:${reference.conversationId}`,
								hub: options.skillDirectory,
								// System entries shipped by the pinned Codex 0.153.0 binary (skills/list).
								bundledNames: [
									"imagegen",
									"openai-docs",
									"plugin-creator",
									"review-agent",
									"skill-creator",
									"skill-installer",
								],
							})
						: undefined;
				daemon = await openPiPodDaemon({
					...(selected &&
					(selected.entries.length || selected.conflictingNames.length)
						? {
								codexSkills: {
									ownerEntries: selected.entries,
									conflictingNames: selected.conflictingNames,
								},
							}
						: {}),
					textOnly: options.textOnly,
					sessionRef: session.runtimeSessionRef,
					model,
					effort: session.selection.reasoningLevel,
					levels: option.reasoningLevels,
					endpoint: access.endpoint,
					proxyToken: access.credential,
				});
				const { PaseoTransport } = await import("./paseo-transport.js");
				transport = new PaseoTransport({
					socketPath: daemon.socketPath,
					password: daemon.password,
					template: "codex",
					codexThread: session.codexThread,
					model,
					cwd: session.cwd,
					thinkingOptionId: session.selection.reasoningLevel,
				});
				return await openPaseoNativeSession({
					session: { ...session, markUnknown: () => markUnknown(session) },
					model,
					transport,
					close,
					exited: daemon.exited,
					turnInterrupted: modelUnknown.promise,
					hasConfirmedModelTurn: () => confirmed,
					...(session.executionId
						? {
								prepareSelection: () =>
									transport?.selectAgent(session.runtimeSessionRef) ??
									Promise.reject(
										new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE"),
									),
							}
						: {}),
					assertModelIdle: proxy.assertSessionIdle,
					beginModelExecution: (next = session) => {
						proxy.assertSessionIdle();
						const original = { session: next };
						submission = original;
						confirmed = false;
						markingUnknown = undefined;
						return () => {
							if (submission === original) submission = undefined;
						};
					},
				});
			} catch (error) {
				await close().catch(() => {});
				throw error;
			}
		},
	});
}
