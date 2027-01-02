import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import {
	CodexModelTurnBindingMismatch,
	codexModelOperationFailure,
	openCodexModelTransport,
} from "./codex-model-transport.js";
import type { RuntimeExternalActionAuthorizer } from "./driver.js";
import type {
	PaseoCodexCompactModelPermit,
	PaseoCodexSkillModelPermit,
} from "./paseo-codex-compaction.js";
import {
	type PaseoWorkspaceSummary,
	readPaseoWorkspaceSummary,
} from "./paseo-codex-workspace.js";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";
import type { PaseoDriverProfile } from "./paseo-session-runtime.js";
import { piDeploymentFiles } from "./pi-tools.js";
import { openPublishedDeploymentSkills } from "./published-deployment-skills.js";
import type { RuntimeFilesystemSkillDirectoryV1 } from "./skill-hub-directory.js";

export interface PaseoCodexRuntimeOption {
	readonly modelOptionId: string;
	readonly model: string;
	readonly reasoningLevels: readonly string[];
	readonly endpoint: string;
	readonly authentication: "api-key" | "bearer";
}

export interface PaseoCodexRuntimeOptions {
	readonly workspaceSummary?: PaseoWorkspaceSummary;
	readonly textOnly?: boolean;
	readonly deploymentSkillScope?: string;
	readonly skillDirectory?: RuntimeFilesystemSkillDirectoryV1;
	readonly authorizeInitialModelAction?: RuntimeExternalActionAuthorizer;
	readonly authorizeModelAction?: RuntimeExternalActionAuthorizer;
	readonly path: string;
	readonly configVersion: string;
	readonly defaultModelOptionId: string;
	readonly defaultReasoningLevel: string;
	readonly modelOptions: readonly PaseoCodexRuntimeOption[];
}

/** One Session Pod owns the SDK daemon; only its loopback proxy receives execution credentials. */
export function configurePaseoCodex(
	options: PaseoCodexRuntimeOptions,
): PaseoDriverProfile {
	const authorizeAction = options.authorizeModelAction;
	if (
		!authorizeAction ||
		options.modelOptions.some(
			(option) => option.authentication !== "bearer" || "credential" in option,
		)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return {
		path: options.path,
		configVersion: options.configVersion,
		defaultModelOptionId: options.defaultModelOptionId,
		defaultReasoningLevel: options.defaultReasoningLevel,
		modelOptions: options.modelOptions.map((option) => ({
			modelOptionId: option.modelOptionId,
			nativeModelId: option.model,
			reasoningLevels: option.reasoningLevels,
		})),
		supportsInput: (input) => {
			const text = "text" in input ? input.text : "";
			return (
				(text.trim().length > 0 || input.attachments.length > 0) &&
				!text.trimStart().startsWith("/")
			);
		},
		cursorPrefix: "codex",
		nativeCommandSourceVersion: "0.153.0",
		prepareSession: async (session, startup) => {
			const scopedSkill = Boolean(session.paseoCodexSkill && !options.textOnly);
			const textOnly = scopedSkill || options.textOnly;
			let workspaceReadClaimed = false;
			let submission:
				| {
						session: typeof session;
						compactPermit?: PaseoCodexCompactModelPermit;
						skillPermit?: PaseoCodexSkillModelPermit;
				  }
				| undefined;
			const option = options.modelOptions.find(
				(value) => value.modelOptionId === session.selection.modelOptionId,
			);
			if (!option || session.browser || !session.codexThread)
				throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
			await mkdir(session.directory, { recursive: true, mode: 0o700 });
			if ((await realpath(session.directory)) !== session.directory)
				throw new Error("RUNTIME_CONFIGURATION_INVALID");
			const authorize = createPaseoModelAuthorizer(
				options.authorizeInitialModelAction,
				authorizeAction,
			);
			const openRequest = (source: typeof session) =>
				paseoModelRequest(
					source,
					authorize,
					startup.confirmModelTurn,
					() => startup.loseModelStream(source),
					source.paseoConnectionTurn?.modelCompleted,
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
					...(session.paseoCodexSkill?.workspaceSummary && {
						workspaceSummaryParameter:
							session.paseoCodexSkill.selection.parameter,
					}),
					officialLane: session.paseoConnectionAlias
						? { connectionAlias: session.paseoConnectionAlias }
						: textOnly
							? "text-only"
							: true,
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
						const nativePermit = original.compactPermit ?? original.skillPermit;
						if (nativePermit) {
							const originalTurn = await nativePermit.binding;
							assertSubmitted();
							if (!originalTurn)
								throw new Error("RUNTIME_AUTHORIZATION_DENIED");
							if (
								(original.compactPermit && context.manualCompaction !== true) ||
								(original.skillPermit && context.manualCompaction === true) ||
								context.threadId !== originalTurn.thread ||
								context.turnId !== originalTurn.turn
							)
								throw new CodexModelTurnBindingMismatch();
							nativePermit.assertCurrent();
						}
						const readSummary = source.paseoCodexSkill?.workspaceSummary;
						if (readSummary) {
							// Claim before yielding. A second model request cannot read or
							// deliver the same file again, even while the first ACK is pending.
							if (
								!original.skillPermit ||
								!options.workspaceSummary ||
								workspaceReadClaimed
							)
								throw new CodexModelTurnBindingMismatch();
							workspaceReadClaimed = true;
						}
						startup.clearModelConfirmation();
						if (!original.compactPermit) await source.admit();
						assertSubmitted();
						if (!startup.transport)
							throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
						try {
							await startup.transport.bindCodexModelThread(context.threadId);
						} catch (error) {
							assertSubmitted();
							await startup.loseModelStream(source);
							throw error;
						}
						assertSubmitted();
						const request = await openRequest(source)("main");
						let credential: string | undefined;
						let workspace:
							| Awaited<ReturnType<typeof readPaseoWorkspaceSummary>>
							| undefined;
						const assertCurrent = () => {
							assertSubmitted();
							nativePermit?.assertCurrent();
							request.revalidate?.();
							workspace?.check();
						};
						try {
							assertSubmitted();
							credential = await request.resolveCredential?.();
							assertCurrent();
							if (readSummary && options.workspaceSummary) {
								workspace = await readPaseoWorkspaceSummary(
									source,
									options.workspaceSummary,
									request.operationRef,
									signal,
									assertCurrent,
								);
								assertCurrent();
							}
						} catch (error) {
							try {
								await request.receipt?.("failed", false);
							} finally {
								if (readSummary) await startup.loseModelStream(source);
							}
							throw error;
						}
						return {
							credential,
							...(workspace && { workspaceRead: workspace.result }),
							assertCurrent,
							...(request.completeToolUse && {
								completeToolUse: (
									calls: Parameters<
										NonNullable<typeof request.completeToolUse>
									>[0],
								) => {
									assertCurrent();
									request.completeToolUse?.(calls);
								},
							}),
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
			startup.onClose(async () => {
				submission = undefined;
				await proxy.close();
			});
			const conversationKey = createHash("sha256")
				.update(session.runtimeSessionRef)
				.digest("hex");
			const access = proxy.modelAccessFor(conversationKey);
			const reference = session.connectionReference;
			const selected =
				options.deploymentSkillScope && reference && !textOnly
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
			return {
				model,
				permit: {
					...(selected &&
					(selected.entries.length || selected.conflictingNames.length)
						? {
								codexSkills: {
									ownerEntries: selected.entries,
									conflictingNames: selected.conflictingNames,
								},
							}
						: {}),
					textOnly,
					model,
					levels: option.reasoningLevels,
					endpoint: access.endpoint,
					proxyToken: access.credential,
				},
				...(scopedSkill && {
					decorate: (native) => ({ ...native, compactRequiresReopen: true }),
				}),
				nativeOptions: (transport) => ({
					...(session.executionId
						? {
								prepareSelection: () =>
									transport.selectAgent(session.runtimeSessionRef),
							}
						: {}),
					assertModelIdle: proxy.assertSessionIdle,
					async cancelCodexModelTurn({ thread, turn }) {
						const original = {
							conversationKey,
							threadId: thread,
							turnId: turn,
						};
						await proxy.cancelTurn(original);
						await proxy.drainTurn(original);
					},
					beginModelExecution: (next, compactPermit, skillPermit) => {
						proxy.assertSessionIdle();
						const original = {
							session: next ?? session,
							compactPermit,
							skillPermit,
						};
						submission = original;
						startup.resetModelTurn();
						return () => {
							if (submission === original) submission = undefined;
						};
					},
				}),
			};
		},
	};
}
