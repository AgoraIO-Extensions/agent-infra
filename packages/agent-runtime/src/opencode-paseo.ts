import { basename, dirname } from "node:path";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import {
	type OpenCodeRuntimeOptions,
	validateInstalledOpenCodeRuntime,
} from "./opencode-bootstrap.js";
import {
	openCodeDeploymentReadActions,
	openOpenCodeDeploymentSkills,
} from "./opencode-deployment-skills.js";
import { OPENCODE_NATIVE_PROVENANCE } from "./opencode-installation.js";
import { openCodeWorkspaceMutations } from "./opencode-workspace-mutations.js";
import { preparedOpenCodeWorkspaceRead } from "./opencode-workspace-read-path.js";
import { awaitPaseoSkillSubmission } from "./paseo-fixed-skill-invocation.js";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";
import {
	openCodeBrowserToolNames,
	openCodeWorkspaceApiModel,
} from "./paseo-pod.js";
import type { PaseoDriverProfile } from "./paseo-session-runtime.js";
import { piDeploymentFiles } from "./pi-deployment-skills.js";
import {
	openPiPaseoBrowser,
	paseoMessagesSupportsInput,
} from "./pi-paseo-browser.js";

export async function configurePaseoOpenCode(
	options: OpenCodeRuntimeOptions & { stdioCandidate?: { validUntil: number } },
): Promise<PaseoDriverProfile> {
	await validateInstalledOpenCodeRuntime(options);
	const authorize = options.authorizeModelAction;
	if (
		!authorize ||
		options.modelOptions.some((option) => option.credential !== undefined)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return {
		path: options.path,
		configVersion: options.configVersion,
		defaultModelOptionId: options.defaultModelOptionId,
		defaultReasoningLevel: options.defaultReasoningLevel,
		cursorPrefix: "acp",
		...(!options.stdioCandidate && {
			browserCapability: options.browserCapability,
		}),
		openCodeReviewVersion: OPENCODE_NATIVE_PROVENANCE.nativeVersion,
		nativeCommandSourceVersion: OPENCODE_NATIVE_PROVENANCE.nativeVersion,
		authorizeModelAction: authorize,
		modelOptions: options.modelOptions.map((option) => ({
			modelOptionId: option.modelOptionId,
			nativeModelId: "anthropic/" + option.model,
			reasoningLevels: option.reasoningLevels,
		})),
		supportsInput: (input, _nativeId, browser) =>
			!(options.stdioCandidate && browser) &&
			paseoMessagesSupportsInput(input, browser, options.browserCapability),
		prepareSession: async (session, startup) => {
			const option = options.modelOptions.find(
				(o) => o.modelOptionId === session.selection.modelOptionId,
			);
			if (!option) throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			const project = options.deploymentInstructions;
			const ref = session.connectionReference;
			const scope = ref && `${ref.agentId}:${ref.conversationId}`;
			const workspaceScope = options.workspaceScope ?? project?.scope;
			const deployment =
				!options.stdioCandidate && project && scope
					? await openOpenCodeDeploymentSkills({
							scope: project.scope,
							sessionScope: scope,
							root: project.root ?? piDeploymentFiles,
							hub: options.skillDirectory,
						})
					: undefined;
			const workspaceRead = Boolean(
				!options.stdioCandidate &&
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
						() => startup.daemon?.openCodeReadRoot,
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
										startup.daemon?.openCodeReadRoot
											? preparedOpenCodeWorkspaceRead(
													startup.daemon.openCodeReadRoot,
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
				!options.stdioCandidate &&
				session.ordinaryTurn &&
				session.recordOperationFact
					? { recordOperationFact: session.recordOperationFact }
					: undefined;
			const browser =
				!options.stdioCandidate && session.browser && session.ordinaryTurn
					? await openPiPaseoBrowser(
							session,
							() =>
								typeof options.browserCapability === "function"
									? options.browserCapability()
									: options.browserCapability,
							options.authorizeToolAction,
						)
					: undefined;
			if (browser) startup.onClose(browser.close);
			const connectionTool = session.paseoConnectionToolName;
			const textOnly = !browser && !reads && !todo && !connectionTool;
			const openModelRequest = paseoModelRequest(
				session,
				createPaseoModelAuthorizer(
					options.authorizeInitialModelAction,
					authorize,
				),
				startup.confirmModelTurn,
				() => startup.loseModelStream(),
			);
			const proxy = await openRuntimeMessagesTransport({
				...option,
				effort: session.selection.reasoningLevel,
				client: "opencode",
				...(mutations && {
					clientModel: openCodeWorkspaceApiModel(option.model),
				}),
				...(connectionTool
					? {
							permittedClientTools: [connectionTool],
							paseoConnectionTool: connectionTool,
						}
					: browser || todo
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
				openRequest: async (purpose) => {
					await awaitPaseoSkillSubmission(session.paseoSkillInvocation);
					return openModelRequest(purpose);
				},
			});
			startup.onClose(proxy.close);
			return {
				model: "anthropic/" + option.model,
				permit: {
					model: option.model,
					levels: option.reasoningLevels,
					endpoint: proxy.modelAccess.endpoint,
					proxyToken: proxy.modelAccess.credential,
					openCodeSkills: Boolean(reads),
					...((textOnly || connectionTool) && { textOnly: true }),
					...(workspaceRead && { openCodeWorkspaceRead: true }),
					...(browser ? { browser: browser.permit } : {}),
				},
				nativeOptions: (transport, daemon) => ({
					finalAnswerFiles: true,
					...(options.stdioCandidate && {
						confirmOpenCodeReview:
							transport.confirmOpenCodeReview.bind(transport),
					}),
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
				}),
				decorate: ({ setAutoCompaction: _piCommand, ...handle }) => ({
					...handle,
					...(browser
						? {
								prompt: (input: Parameters<typeof handle.prompt>[0]) =>
									handle.prompt(input).finally(browser.close),
							}
						: {}),
					assertUnambiguousSkill:
						reads?.assertUnambiguous ?? deployment?.assertUnambiguous,
				}),
			};
		},
	};
}
