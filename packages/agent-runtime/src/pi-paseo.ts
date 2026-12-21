import { join } from "node:path";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import { awaitPaseoSkillSubmission } from "./paseo-fixed-skill-invocation.js";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";
import { piPodPaths } from "./paseo-pod.js";
import type { PaseoDriverProfile } from "./paseo-session-runtime.js";
import {
	configurePiNativeRuntime,
	type PiRuntimeOptions,
	preparePiSessionDirectories,
} from "./pi-bootstrap.js";
import {
	openPiDeploymentSkills,
	piSessionSkillReader,
} from "./pi-deployment-skills.js";
import {
	openPiPaseoBrowser,
	paseoMessagesSupportsInput,
	piPaseoBrowserTools,
} from "./pi-paseo-browser.js";
import {
	openPiNativeSession,
	piNativeSkillPrompt,
	retirePiNativeSession,
} from "./pi-runtime-driver.js";

export interface PaseoPiRuntimeOptions extends PiRuntimeOptions {
	/** Worker-attested Agent and Conversation for this Pod's immutable Deployment View. */
	readonly deploymentSkillScope?: string;
	readonly authorizeInitialModelAction?: PiRuntimeOptions["authorizeModelAction"];
}

export async function configurePaseoPi(
	options: PaseoPiRuntimeOptions,
): Promise<PaseoDriverProfile> {
	const original = await configurePiNativeRuntime(options);
	const { piCatalogModel } = await import("./pi-launch-configuration.js");
	return {
		path: options.path,
		configVersion: options.configVersion,
		defaultModelOptionId: options.defaultModelOptionId,
		defaultReasoningLevel: options.defaultReasoningLevel,
		modelOptions: original.modelOptions,
		browserCapability: options.browserCapability,
		skillDirectory: options.skillDirectory,
		nativeSkillPrompt: piNativeSkillPrompt,
		cursorPrefix: "pi",
		nativeCommandSourceVersion: "0.99.0",
		authorizeModelAction: options.authorizeModelAction,
		supportsConnection: Boolean(
			options.standardConnectionClient || options.dynamicConnectionClient,
		),
		supportsInput: (input, nativeId, browser) =>
			(nativeId !== undefined && !nativeId.startsWith("paseo:")) ||
			paseoMessagesSupportsInput(input, browser, options.browserCapability),
		// Only an existing native reference uses the native session adapter.
		openOriginalNativeSession: openPiNativeSession.bind(undefined, original),
		retireOriginalNativeSession: retirePiNativeSession,
		prepareSession: async (session, startup) => {
			const authorize = options.authorizeModelAction;
			if (
				!authorize ||
				options.modelOptions.some((option) => option.credential !== undefined)
			)
				throw new Error("RUNTIME_AUTHORIZATION_DENIED");
			const option = options.modelOptions.find(
				(option) => option.modelOptionId === session.selection.modelOptionId,
			);
			if (!option) throw new Error("RUNTIME_MODEL_SELECTION_UNSUPPORTED");
			const deploymentSkills =
				options.deploymentSkillScope && session.connectionReference
					? await openPiDeploymentSkills({
							scope: options.deploymentSkillScope,
							execution: session.connectionReference,
							hub: options.skillDirectory,
						})
					: undefined;
			const authorizeTool = options.authorizeToolAction;
			if (deploymentSkills?.folders.length && !authorizeTool)
				throw new Error("RUNTIME_AUTHORIZATION_DENIED");
			const browser = session.browser
				? await openPiPaseoBrowser(
						session,
						() =>
							typeof options.browserCapability === "function"
								? options.browserCapability()
								: options.browserCapability,
						authorizeTool,
					)
				: undefined;
			if (browser) startup.onClose(browser.close);
			const workspaceRead = Boolean(
				deploymentSkills &&
					session.ordinaryTurn &&
					session.executionId &&
					session.recordOperationFact,
			);
			const observedSkillReads =
				deploymentSkills?.folders.length && workspaceRead
					? new Set<string>()
					: undefined;
			const openModelRequest = paseoModelRequest(
				session,
				createPaseoModelAuthorizer(
					options.authorizeInitialModelAction,
					authorize,
				),
				startup.confirmModelTurn,
				() => startup.loseModelStream(),
			);
			let modelFreeCommand: { attempted: boolean } | undefined;
			const proxy = await openRuntimeMessagesTransport({
				...option,
				effort: session.selection.reasoningLevel,
				admit: session.admit,
				openDiagnosticReceipt: session.openDiagnosticReceipt,
				client: "pi",
				maxRequestBytes: piCatalogModel(option.model)?.inputLimits
					?.maxRequestBytes,
				...(session.paseoConnectionToolName
					? {
							permittedClientTools: [session.paseoConnectionToolName],
							paseoConnectionTool: session.paseoConnectionToolName,
						}
					: !browser && !workspaceRead && !deploymentSkills?.folders.length
						? { textOnly: true }
						: {}),
				...(browser
					? {
							permittedClientTools: piPaseoBrowserTools(
								browser.permit.operations,
							),
						}
					: {}),
				...(deploymentSkills?.folders.length && authorizeTool
					? {
							piSkills: {
								folders: deploymentSkills.folders,
								observedReads: observedSkillReads,
								read: piSessionSkillReader(
									deploymentSkills,
									session,
									authorizeTool,
								),
							},
						}
					: {}),
				piWorkspaceRead: workspaceRead,
				piWorkspaceFiles: workspaceRead,
				openRequest: async (purpose) => {
					if (modelFreeCommand) {
						modelFreeCommand.attempted = true;
						throw new Error("RUNTIME_AUTHORIZATION_DENIED");
					}
					await awaitPaseoSkillSubmission(session.paseoSkillInvocation);
					return openModelRequest(purpose);
				},
			});
			startup.onClose(proxy.close);
			try {
				await preparePiSessionDirectories(session.directory);
			} catch {
				throw new Error("RUNTIME_CONFIGURATION_INVALID");
			}
			return {
				model: `configured/${option.model}`,
				permit: {
					model: option.model,
					levels: option.reasoningLevels,
					endpoint: proxy.modelAccess.endpoint,
					proxyToken: proxy.modelAccess.credential,
					...(browser ? { browser: browser.permit } : {}),
					piSkills: Boolean(deploymentSkills?.folders.length),
					piWorkspaceRead: workspaceRead,
					piWorkspaceFiles: workspaceRead,
				},
				nativeOptions: () => ({
					beginModelFreeCommand: () => {
						if (modelFreeCommand) throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
						const command = { attempted: false };
						modelFreeCommand = command;
						return {
							assertNoAttempt() {
								if (command.attempted)
									throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
							},
							end() {
								modelFreeCommand = undefined;
							},
						};
					},
					...(workspaceRead
						? {
								piWorkspaceRead: {
									observedSkillReads,
									tempDirectory: join(
										piPodPaths.state,
										session.runtimeSessionRef,
										"tmp",
									),
								},
							}
						: {}),
				}),
				decorate: (native) => ({
					...native,
					assertUnambiguousSkill: deploymentSkills?.assertUnambiguous,
					...(browser
						? {
								prompt: (input: Parameters<typeof native.prompt>[0]) =>
									native.prompt(input).finally(browser.close),
							}
						: {}),
				}),
			};
		},
	};
}
