import type { PaseoReadOnlyConnectionActionV1 } from "@agent-infra/contracts/runtime";
import type { RuntimeExternalActionAuthorizer } from "./driver.js";
import {
	type PaseoConnectionOptions,
	type PaseoConnectionToolExecution,
	paseoReadOnlyConnectionTool,
	servePaseoConnection,
} from "./paseo-connection-tool.js";
import { openPaseoConnectionTurn } from "./paseo-connection-turn.js";
import type { PaseoSessionSkill } from "./paseo-fixed-skill-invocation.js";
import { openPaseoNativeSession } from "./paseo-native-session.js";
import {
	openPiPodDaemon,
	paseoClaudeSkillWorkspace,
	piPodPaths,
} from "./paseo-pod.js";
import { paseoConnectionProviderTool } from "./paseo-pod-connection.js";
import type { PaseoTransport } from "./paseo-transport.js";
import type { ProviderTemplate } from "./provider-registry.js";
import type { RuntimeOriginalExecutionRef } from "./runtime-authorization.js";
import {
	type NativeSession,
	type NativeSessionOptions,
	SessionRuntimeDriver,
	type SessionRuntimeDriverOptions,
} from "./session-runtime-driver.js";

type Daemon = Awaited<ReturnType<typeof openPiPodDaemon>>;
type NativeOptions = Parameters<typeof openPaseoNativeSession>[0];
type OpenedSession = Awaited<ReturnType<typeof openPaseoNativeSession>>;

export interface PaseoSessionStartup {
	readonly transport: PaseoTransport | undefined;
	readonly daemon: Daemon | undefined;
	onClose(close: () => Promise<void>): void;
	closeTurn(): Promise<void>;
	confirmModelTurn(): void;
	clearModelConfirmation(): void;
	resetModelTurn(): void;
	loseModelStream(source?: NativeSessionOptions): Promise<void>;
}

type PreparedSession = {
	model: string;
	permit: Omit<Parameters<typeof openPiPodDaemon>[0], "sessionRef" | "effort">;
	nativeOptions?: (
		transport: PaseoTransport,
		daemon: Daemon,
	) => Partial<
		Pick<
			NativeOptions,
			| "assertModelIdle"
			| "beginModelExecution"
			| "beginModelFreeCommand"
			| "cancelCodexModelTurn"
			| "compactProvider"
			| "confirmOpenCodeReview"
			| "finalAnswerFiles"
			| "openCodeRead"
			| "piWorkspaceRead"
			| "prepareSelection"
		>
	>;
	decorate?: (session: OpenedSession) => NativeSession;
};

export type PaseoDriverProfile = Omit<
	SessionRuntimeDriverOptions,
	| "openSession"
	| "workspaceRoot"
	| "paseoCommandDiscovery"
	| "retireSession"
	| "completionStatus"
> & {
	prepareSession(
		session: NativeSessionOptions,
		startup: PaseoSessionStartup,
	): Promise<PreparedSession>;
	openOriginalNativeSession?: SessionRuntimeDriverOptions["openSession"];
	retireOriginalNativeSession?: SessionRuntimeDriverOptions["retireSession"];
};

export type PaseoSessionConnection = Pick<
	PaseoConnectionOptions,
	"standardConnectionClient" | "dynamicConnectionClient"
> & {
	readonly action: PaseoReadOnlyConnectionActionV1;
	readonly authorize: RuntimeExternalActionAuthorizer;
	assertOriginal(reference: RuntimeOriginalExecutionRef): Promise<unknown>;
	awaitAck(
		reference: PaseoConnectionToolExecution["binding"],
		cursor: string,
		signal: AbortSignal,
	): Promise<void>;
};

export function openPaseoSessionDriver(
	template: ProviderTemplate,
	profile: PaseoDriverProfile,
	stdioCandidate?: { validUntil: number; sourceCommit?: string },
	paseoFixedSkill?: PaseoSessionSkill,
	configuredConnection?: PaseoSessionConnection,
) {
	const {
		prepareSession,
		pilotCodexSession,
		openOriginalNativeSession,
		retireOriginalNativeSession,
		...options
	} = profile;
	if (
		(pilotCodexSession && (template !== "codex" || stdioCandidate)) ||
		(paseoFixedSkill &&
			(paseoFixedSkill.template !== template ||
				("revalidate" in paseoFixedSkill
					? !pilotCodexSession
					: !stdioCandidate))) ||
		(configuredConnection && !stdioCandidate?.sourceCommit)
	)
		throw new Error("RUNTIME_CONFIGURATION_INVALID");
	return SessionRuntimeDriver.open({
		supportsAttachments: true,
		workspaceAttachments: true,
		supportsResultFiles: true,
		sandboxReferences: true,
		...options,
		supportsConnection:
			options.supportsConnection === true || configuredConnection !== undefined,
		workspaceRoot: piPodPaths.workspaces,
		paseoCommandDiscovery: true,
		paseoStdioCandidate: stdioCandidate !== undefined,
		pilotCodexSession,
		paseoFixedSkill,
		// The companion binds the SDK process tree to the Host connection.
		retireSession: retireOriginalNativeSession ?? (async () => {}),
		completionStatus: (reason) => {
			if (reason === "stop") return "completed";
			if (reason === "aborted") return "cancelled";
			if (reason === "error" || (template === "pi" && reason === "length"))
				return "failed";
			return "unknown";
		},
		openSession: async (original) => {
			let session = original;
			const paseoConnection = original.browser
				? undefined
				: configuredConnection;
			if (session.nativeId && !session.nativeId.startsWith("paseo:")) {
				if (!stdioCandidate && openOriginalNativeSession)
					return openOriginalNativeSession(session);
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			}
			if (
				session.nativeId &&
				session.nativeId !== `paseo:${session.runtimeSessionRef}`
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
			const nativeSession =
				stdioCandidate && template !== "codex"
					? session.paseoProviderSession
					: undefined;
			if (
				stdioCandidate &&
				template !== "codex" &&
				(!nativeSession ||
					(nativeSession.expected &&
						nativeSession.expected.provider !== template) ||
					(session.nativeId && !nativeSession.expected))
			)
				throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");

			let daemon: Daemon | undefined;
			let transport: PaseoTransport | undefined;
			let native: OpenedSession | undefined;
			let confirmed = false;
			let markingUnknown: Promise<void> | undefined;
			const lost = Promise.withResolvers<void>();
			const connectionPermit = new AbortController();
			const connectionTool = paseoConnection && paseoReadOnlyConnectionTool();
			const providerTool =
				connectionTool &&
				paseoConnectionProviderTool(template, connectionTool.name);
			const originalBinding = original.connectionReference && {
				...original.connectionReference,
				nativeSessionRef: original.runtimeSessionRef,
			};
			const record = original.recordOperationFact;
			const cursor = original.connectionFactCursor;
			let blocked = false;
			let connectionService:
				| ReturnType<typeof servePaseoConnection>
				| undefined;
			let connectionClosing = false;
			const connectionTurn =
				paseoConnection &&
				connectionTool &&
				providerTool &&
				record &&
				cursor &&
				originalBinding
					? openPaseoConnectionTurn({
							provider: template,
							alias: connectionTool.name,
							nativeName: providerTool,
							...(template === "codex" && { modelName: connectionTool.name }),
							signal: connectionPermit.signal,
							execution: {
								binding: originalBinding,
								authorize: paseoConnection.authorize,
								assertCurrent() {
									if (
										blocked ||
										!stdioCandidate ||
										stdioCandidate.validUntil <= Date.now()
									)
										throw new Error("RUNTIME_PASEO_CONNECTION_TURN_UNPROVEN");
								},
								record,
								awaitAck(fact, signal) {
									const saved = cursor(fact);
									if (!saved)
										throw new Error("RUNTIME_PASEO_CONNECTION_TURN_UNPROVEN");
									return paseoConnection.awaitAck(
										originalBinding,
										saved,
										signal,
									);
								},
								block() {
									blocked = true;
									lost.resolve();
								},
							},
						})
					: undefined;
			if (connectionTurn)
				session = {
					...original,
					paseoConnectionTurn: connectionTurn,
					paseoConnectionToolName: providerTool,
					paseoConnectionAlias: connectionTool?.name,
				};
			const closeConnection = async () => {
				connectionClosing = true;
				connectionPermit.abort();
				await connectionService?.drained;
			};
			const releaseTurn: (() => Promise<void>)[] = [];
			let releasing: Promise<void> | undefined;
			const closeTurn = () =>
				(releasing ??= Promise.all(
					releaseTurn.map((release) => release()),
				).then(() => undefined));
			const markOriginalUnknown = (): Promise<void> => markUnknown(original);
			const markUnknown = (source: NativeSessionOptions): Promise<void> => {
				const mark =
					source.markUnknown === markOriginalUnknown
						? original.markUnknown
						: source.markUnknown;
				markingUnknown ??= paseoConnection
					? closeConnection().then(() => mark?.())
					: (mark?.() ?? Promise.resolve());
				return markingUnknown;
			};
			const close = async () => {
				try {
					await closeConnection();
					await closeTurn();
				} finally {
					try {
						await transport?.close();
					} finally {
						await daemon?.close();
					}
				}
			};
			try {
				const prepared = await prepareSession(session, {
					get daemon() {
						return daemon;
					},
					get transport() {
						return transport;
					},
					onClose: (release) => {
						releaseTurn.push(release);
					},
					closeTurn,
					confirmModelTurn: () => {
						confirmed = true;
					},
					clearModelConfirmation: () => {
						confirmed = false;
					},
					resetModelTurn: () => {
						confirmed = false;
						markingUnknown = undefined;
					},
					loseModelStream: async (source = session) => {
						if (
							template === "codex"
								? native?.isObservingCodexStop(source.executionId)
								: await native?.handleCancellationStreamLoss()
						)
							return;
						lost.resolve();
						await markUnknown(source);
					},
				});
				daemon = await openPiPodDaemon({
					...prepared.permit,
					pilotCodexSession,
					...(paseoConnection &&
						connectionTool &&
						connectionTurn &&
						stdioCandidate?.sourceCommit && {
							paseoConnection: {
								alias: connectionTool.name,
								sourceCommit: stdioCandidate.sourceCommit,
								onPeer({ instance, stream }) {
									connectionTurn.register(instance);
									connectionService = servePaseoConnection(stream, {
										standardConnectionClient:
											paseoConnection.standardConnectionClient,
										dynamicConnectionClient:
											paseoConnection.dynamicConnectionClient,
										approvedAction: paseoConnection.action,
										tools: [connectionTool],
										signal: connectionPermit.signal,
										onClosed() {
											if (!connectionClosing) connectionTurn.block();
										},
										async claim(request, signal) {
											const execution = await connectionTurn.claim(
												instance,
												request,
												signal,
											);
											await paseoConnection.assertOriginal(execution.binding);
											signal.throwIfAborted();
											execution.assertCurrent();
											return execution;
										},
									});
								},
							},
						}),
					...(stdioCandidate && { stdioCandidate: true }),
					...((stdioCandidate || pilotCodexSession) &&
						template === "codex" && { observeCodexCompaction: true }),
					...(paseoFixedSkill &&
						"revalidate" in paseoFixedSkill && { workspaceSummary: true }),
					...(stdioCandidate &&
						paseoFixedSkill && {
							paseoFixedSkill: {
								provider: template,
								sourceCommit: paseoFixedSkill.sourceRevision,
							},
						}),
					sessionRef: session.runtimeSessionRef,
					effort: session.selection.reasoningLevel,
				});
				if (pilotCodexSession && !daemon.codexObservation)
					throw new Error("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
				const { PaseoTransport } = await import("./paseo-transport.js");
				transport = new PaseoTransport({
					template,
					pilotCodexSession,
					stdioCandidate,
					paseoConnection: daemon.paseoConnection,
					model: prepared.model,
					cwd:
						template === "claude" && paseoFixedSkill
							? paseoClaudeSkillWorkspace
							: session.cwd,
					thinkingOptionId: session.selection.reasoningLevel,
					socketPath: daemon.socketPath,
					password: daemon.password,
					nativeSession,
					...(template === "codex" ? { codexThread: session.codexThread } : {}),
				});
				native = await openPaseoNativeSession({
					...prepared.nativeOptions?.(transport, daemon),
					session: { ...session, markUnknown: markOriginalUnknown },
					model: prepared.model,
					transport,
					stdioCandidate: stdioCandidate !== undefined,
					observeCodexCompaction: daemon.codexObservation?.compact,
					observeCodexSkill: daemon.codexObservation?.skill,
					observeCodexSkillCatalog: daemon.codexObservation?.catalog,
					paseoFixedSkill,
					observeProviderSkill: daemon.observeProviderSkill,
					close,
					exited:
						template === "codex"
							? daemon.exited
							: Promise.race([daemon.exited, lost.promise]),
					...(template === "codex" ? { turnInterrupted: lost.promise } : {}),
					hasConfirmedModelTurn: () => confirmed,
				});
				return prepared.decorate?.(native) ?? native;
			} catch (error) {
				await close().catch(() => {});
				throw error;
			}
		},
	});
}
