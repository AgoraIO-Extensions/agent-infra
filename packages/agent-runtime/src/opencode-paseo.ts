import { basename, dirname } from "node:path";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import type { OpenCodeRuntimeOptions } from "./opencode-bootstrap.js";
import {
	openCodeDeploymentReadActions,
	openOpenCodeDeploymentSkills,
} from "./opencode-deployment-skills.js";
import { OPENCODE_NATIVE_PROVENANCE } from "./opencode-installation.js";
import { openCodeWorkspaceMutations } from "./opencode-workspace-mutations.js";
import { preparedOpenCodeWorkspaceRead } from "./opencode-workspace-read-path.js";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";
import { openPaseoNativeSession } from "./paseo-native-session.js";
import {
	openCodeBrowserToolNames,
	openCodeWorkspaceApiModel,
	openPiPodDaemon,
	piPodPaths,
} from "./paseo-pod.js";
import type { PaseoTransport } from "./paseo-transport.js";
import { piDeploymentFiles } from "./pi-deployment-skills.js";
import {
	openPiPaseoBrowser,
	paseoBrowserAcceptsAttachments,
} from "./pi-paseo-browser.js";
import { SessionRuntimeDriver } from "./session-runtime-driver.js";

export function openOpenCodePaseoRuntime(options: OpenCodeRuntimeOptions) {
	const authorize = options.authorizeModelAction;
	if (
		!authorize ||
		options.modelOptions.some((option) => option.credential !== undefined)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return SessionRuntimeDriver.open({
		path: options.path,
		configVersion: options.configVersion,
		defaultModelOptionId: options.defaultModelOptionId,
		defaultReasoningLevel: options.defaultReasoningLevel,
		workspaceRoot: piPodPaths.workspaces,
		cursorPrefix: "acp",
		paseoCommandDiscovery: true,
		browserCapability: options.browserCapability,
		supportsResultFiles: true,
		sandboxReferences: true,
		openCodeReviewVersion: OPENCODE_NATIVE_PROVENANCE.nativeVersion,
		nativeCommandSourceVersion: OPENCODE_NATIVE_PROVENANCE.nativeVersion,
		authorizeModelAction: authorize,
		modelOptions: options.modelOptions.map((option) => ({
			modelOptionId: option.modelOptionId,
			nativeModelId: "anthropic/" + option.model,
			reasoningLevels: option.reasoningLevels,
		})),
		supportsAttachments: true,
		workspaceAttachments: true,
		supportsInput: (input, _nativeId, browser) => {
			const text = "text" in input ? input.text.trim() : "";
			if (text.startsWith("/")) return false;
			return input.attachments.length > 0
				? paseoBrowserAcceptsAttachments(browser, options.browserCapability)
				: text.length > 0;
		},
		// The companion binds daemon lifetime to the Host's connection.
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
			const option = options.modelOptions.find(
				(o) => o.modelOptionId === session.selection.modelOptionId,
			);
			if (
				!option ||
				(session.nativeId && !session.nativeId.startsWith("paseo:"))
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			const project = options.deploymentInstructions;
			const ref = session.connectionReference;
			const scope = ref && `${ref.agentId}:${ref.conversationId}`;
			const workspaceScope = options.workspaceScope ?? project?.scope;
			const deployment =
				project && scope
					? await openOpenCodeDeploymentSkills({
							scope: project.scope,
							sessionScope: scope,
							root: project.root ?? piDeploymentFiles,
							hub: options.skillDirectory,
						})
					: undefined;
			let daemon: Awaited<ReturnType<typeof openPiPodDaemon>> | undefined;
			const workspaceRead = Boolean(
				workspaceScope &&
					workspaceScope === scope &&
					ref?.executionId === session.executionId &&
					session.executionId &&
					session.ordinaryTurn &&
					session.recordOperationFact &&
					options.authorizeToolAction,
			);
			const mutations = workspaceRead
				? openCodeWorkspaceMutations(
						session.cwd,
						() => daemon?.openCodeReadRoot,
					)
				: undefined;
			const reads =
				(deployment?.entries.length || workspaceRead) &&
				options.authorizeToolAction &&
				session.ordinaryTurn
					? openCodeDeploymentReadActions(
							deployment,
							() => session,
							options.authorizeToolAction,
							workspaceRead
								? (id, file) =>
										daemon?.openCodeReadRoot
											? preparedOpenCodeWorkspaceRead(
													daemon.openCodeReadRoot,
													session.cwd,
													id,
													file,
												)
											: Promise.resolve(false)
								: undefined,
							mutations?.identify,
						)
					: undefined;
			const todo =
				session.ordinaryTurn && session.recordOperationFact
					? { recordOperationFact: session.recordOperationFact }
					: undefined;
			let confirmed = false;
			let native:
				| Awaited<ReturnType<typeof openPaseoNativeSession>>
				| undefined;
			const lost = Promise.withResolvers<void>();
			let pending: Promise<void> | undefined;
			const markUnknown = () =>
				(pending ??= session.markUnknown?.() ?? Promise.resolve());
			const browser =
				session.browser && session.ordinaryTurn
					? await openPiPaseoBrowser(
							session,
							() =>
								typeof options.browserCapability === "function"
									? options.browserCapability()
									: options.browserCapability,
							options.authorizeToolAction,
						)
					: undefined;
			const textOnly = !browser && !reads && !todo;
			const proxy = await openRuntimeMessagesTransport({
				...option,
				effort: session.selection.reasoningLevel,
				client: "opencode",
				...(mutations && {
					clientModel: openCodeWorkspaceApiModel(option.model),
				}),
				...(browser || todo
					? {
							permittedClientTools: [
								...(browser ? openCodeBrowserToolNames(browser.permit) : []),
								...(todo ? ["todowrite"] : []),
							],
						}
					: {}),
				...(textOnly && { textOnly: true }),
				...(reads
					? {
							openCodeSkills: {
								...(mutations
									? {
											commitMutation: (
												id: string,
												bytes: AsyncIterable<Uint8Array>,
											) => mutations.commit(id, bytes, reads.checkMutation),
										}
									: {}),
								folders: (deployment?.entries ?? []).map((entry) =>
									basename(dirname(entry.path)),
								),
								verifySources: reads.verifySources,
								revalidate: reads.revalidate,
							},
						}
					: {}),
				admit: session.admit,
				openDiagnosticReceipt: session.openDiagnosticReceipt,
				openRequest: paseoModelRequest(
					session,
					createPaseoModelAuthorizer(
						options.authorizeInitialModelAction,
						authorize,
					),
					() => {
						confirmed = true;
					},
					async () => {
						if (await native?.handleCancellationStreamLoss()) return;
						lost.resolve();
						await markUnknown();
					},
				),
			}).catch(async (error: unknown) => {
				await browser?.close();
				throw error;
			});
			let transport: PaseoTransport | undefined;
			async function close() {
				try {
					await Promise.all([proxy.close(), browser?.close()]);
				} finally {
					try {
						await transport?.close();
					} finally {
						await daemon?.close();
					}
				}
			}
			try {
				daemon = await openPiPodDaemon({
					sessionRef: session.runtimeSessionRef,
					model: option.model,
					effort: session.selection.reasoningLevel,
					levels: option.reasoningLevels,
					endpoint: proxy.modelAccess.endpoint,
					proxyToken: proxy.modelAccess.credential,
					openCodeSkills: Boolean(reads),
					...(textOnly && { textOnly: true }),
					...(workspaceRead && { openCodeWorkspaceRead: true }),
					...(browser ? { browser: browser.permit } : {}),
				});
				const model = "anthropic/" + option.model;
				const { PaseoTransport } = await import("./paseo-transport.js");
				transport = new PaseoTransport({
					template: "opencode",
					model,
					cwd: session.cwd,
					thinkingOptionId: session.selection.reasoningLevel,
					socketPath: daemon.socketPath,
					password: daemon.password,
				});
				native = await openPaseoNativeSession({
					transport,
					model,
					session: { ...session, markUnknown },
					finalAnswerFiles: true,
					...(reads || todo
						? {
								openCodeRead: {
									...(reads ? { actions: reads } : {}),
									...(todo ? { todo } : {}),
									respond: transport.respondToPermission.bind(transport),
									writeInstructions: daemon.writeOpenCodeInstructions,
								},
							}
						: {}),
					close,
					exited: Promise.race([daemon.exited, lost.promise]),
					hasConfirmedModelTurn: () => confirmed,
				});
				const { setAutoCompaction: _piCommand, ...handle } = native;
				return {
					...handle,
					...(browser
						? {
								prompt: (input: Parameters<typeof handle.prompt>[0]) =>
									handle.prompt(input).finally(browser.close),
							}
						: {}),
					assertUnambiguousSkill:
						reads?.assertUnambiguous ?? deployment?.assertUnambiguous,
				};
			} catch (error) {
				await close();
				throw error;
			}
		},
	});
}
