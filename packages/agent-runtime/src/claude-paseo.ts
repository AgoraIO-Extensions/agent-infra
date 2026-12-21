import { CLAUDE_NATIVE_PROVENANCE } from "./claude-installation.js";
import type { ClaudeRuntimeDriverOptions } from "./claude-runtime-driver.js";
import { openRuntimeMessagesTransport } from "./messages-model-transport.js";
import { awaitPaseoSkillSubmission } from "./paseo-fixed-skill-invocation.js";
import {
	createPaseoModelAuthorizer,
	paseoModelRequest,
} from "./paseo-model-request.js";
import type { PaseoDriverProfile } from "./paseo-session-runtime.js";
import {
	openPiPaseoBrowser,
	paseoMessagesSupportsInput,
	piPaseoBrowserTools,
} from "./pi-paseo-browser.js";

export type PaseoClaudeRuntimeOptions = Pick<
	ClaudeRuntimeDriverOptions,
	| "path"
	| "browserCapability"
	| "authorizeToolAction"
	| "configVersion"
	| "defaultModelOptionId"
	| "defaultReasoningLevel"
	| "modelOptions"
> & {
	readonly authorizeInitialModelAction?: ClaudeRuntimeDriverOptions["authorizeModelAction"];
	readonly authorizeModelAction?: ClaudeRuntimeDriverOptions["authorizeModelAction"];
};

export function configurePaseoClaude(
	options: PaseoClaudeRuntimeOptions,
): PaseoDriverProfile {
	const authorize = options.authorizeModelAction;
	if (
		!authorize ||
		options.modelOptions.some((option) => option.credential !== undefined)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	const readCapability = () =>
		typeof options.browserCapability === "function"
			? options.browserCapability()
			: options.browserCapability;
	return {
		browserCapability: options.browserCapability,
		path: options.path,
		configVersion: options.configVersion,
		defaultModelOptionId: options.defaultModelOptionId,
		defaultReasoningLevel: options.defaultReasoningLevel,
		cursorPrefix: "claude",
		nativeCommandSourceVersion: CLAUDE_NATIVE_PROVENANCE.nativeVersion,
		authorizeModelAction: authorize,
		modelOptions: options.modelOptions.map((option) => ({
			modelOptionId: option.modelOptionId,
			nativeModelId: option.model,
			reasoningLevels: option.reasoningLevels,
		})),
		supportsInput: (input, _nativeId, browser) =>
			paseoMessagesSupportsInput(input, browser, options.browserCapability),
		prepareSession: async (session, startup) => {
			const option = options.modelOptions.find(
				(o) => o.modelOptionId === session.selection.modelOptionId,
			);
			if (!option) throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			const executionAuthorize = createPaseoModelAuthorizer(
				session.nativeId ? undefined : options.authorizeInitialModelAction,
				authorize,
			);
			const browser = session.browser
				? await openPiPaseoBrowser(
						session,
						readCapability,
						options.authorizeToolAction,
					)
				: undefined;
			if (browser) startup.onClose(browser.close);
			const proxy = await openRuntimeMessagesTransport({
				...option,
				effort: session.selection.reasoningLevel,
				client: "claude",
				...(session.paseoConnectionToolName
					? {
							permittedClientTools: [session.paseoConnectionToolName],
							paseoConnectionTool: session.paseoConnectionToolName,
						}
					: browser
						? {
								permittedClientTools: piPaseoBrowserTools(
									browser.permit.operations,
								),
							}
						: { textOnly: true }),
				admit: async () => {
					await awaitPaseoSkillSubmission(session.paseoSkillInvocation);
					await session.admit();
				},
				openDiagnosticReceipt: session.openDiagnosticReceipt,
				openRequest: paseoModelRequest(
					session,
					executionAuthorize,
					startup.confirmModelTurn,
					() => startup.loseModelStream(),
				),
			});
			startup.onClose(proxy.close);
			return {
				model: option.model,
				permit: {
					model: option.model,
					levels: option.reasoningLevels,
					endpoint: proxy.modelAccess.endpoint,
					proxyToken: proxy.modelAccess.credential,
					...(browser ? { browser: browser.permit } : {}),
				},
				nativeOptions: (transport) => ({
					compactProvider: "claude",
					finalAnswerFiles: true,
					prepareSelection: () =>
						transport.selectAgent(session.runtimeSessionRef),
				}),
				decorate: ({
					setAutoCompaction: _piCommand,
					compact,
					prompt,
					...handle
				}) => ({
					...handle,
					reuseFor: (next: { browser?: unknown }) => !browser && !next.browser,
					prompt: (input) =>
						prompt(typeof input === "string" ? input.trim() : input).finally(
							startup.closeTurn,
						),
					...(compact
						? {
								compact: (...args: Parameters<typeof compact>) =>
									compact(...args).finally(startup.closeTurn),
							}
						: {}),
				}),
			};
		},
	};
}
