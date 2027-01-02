import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
	createPaseoApi,
	type PaseoAgent,
	type PaseoAgentConfig,
	type PaseoAgentPermissionResponse,
	type PaseoAgentTimelineEvent,
	type PaseoAgentTimelineHandle,
	type PaseoAgentTimelineRefetchOptions,
} from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { z } from "zod";

import {
	paseoPodConnectionAlias,
	paseoPodConnectionServer,
} from "./paseo-pod-connection.js";
import {
	type PaseoProviderSessionBinding,
	PaseoProviderSessionV1Schema,
} from "./paseo-provider-session.js";
import {
	PaseoTransportError,
	type PaseoTransportFailure,
} from "./paseo-transport-error.js";
import type { ProviderTemplate } from "./provider-registry.js";

export { PaseoTransportError } from "./paseo-transport-error.js";

type CodexThreadBinding = {
	expected?: string;
	bind(id: string): Promise<void>;
};

export type PaseoTransportOptions = {
	codexThread?: CodexThreadBinding;
	pilotCodexSession?: true;
	nativeSession?: PaseoProviderSessionBinding;
	stdioCandidate?: { validUntil: number };
	paseoConnection?: {
		readonly alias: string;
		readonly declaration: NonNullable<PaseoAgentConfig["mcpServers"]>;
		readonly piEnvironment: Record<string, string>;
	};
	thinkingOptionId?: string;
	template: ProviderTemplate;
	model: string;
	cwd: string;
	password?: string;
} & ({ url: string; socketPath?: never } | { socketPath: string; url?: never });

const providers: Record<ProviderTemplate, string> = {
	codex: "codex",
	claude: "claude",
	pi: "pi",
	opencode: "agent-infra-opencode",
};

function localEndpoint(input?: string, socketPath?: string) {
	if (socketPath !== undefined) {
		if (
			input !== undefined ||
			!isAbsolute(socketPath) ||
			!/^\/[a-zA-Z0-9/._-]+$/.test(socketPath)
		)
			throw new PaseoTransportError("binding_mismatch");
		return socketPath;
	}
	if (!input) throw new PaseoTransportError("binding_mismatch");
	const url = URL.parse(input);
	if (
		!url ||
		!["ws:", "wss:"].includes(url.protocol) ||
		!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
		!["/", "/ws"].includes(url.pathname) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new PaseoTransportError("binding_mismatch");
	}
	// Pass only the validated local address to the SDK's multi-target parser.
	url.hostname = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
	url.pathname = "/ws";
	return url.href;
}

const storedAgent = (agent: PaseoAgent) =>
	agent.status === "closed" || agent.activeTurn === undefined;

const openCodeConnectionDenied = Object.fromEntries(
	[
		"read",
		"edit",
		"glob",
		"grep",
		"list",
		"bash",
		"task",
		"external_directory",
		"todowrite",
		"question",
		"webfetch",
		"websearch",
		"codesearch",
		"repo_clone",
		"repo_overview",
		"lsp",
		"doom_loop",
		"skill",
	].map((name) => [name, "deny"]),
);

const workspaceWriteOptions = z.object({
	writable_roots: z.array(z.string()).optional(),
});

export class PaseoTransport {
	private readonly daemon;
	private readonly codexThread: CodexThreadBinding | undefined;
	private readonly nativeSession: PaseoProviderSessionBinding | undefined;
	private expectedThread: string | undefined;
	private expectedNativeSession: string | undefined;
	private readonly stdioCandidate;
	private readonly requireBuiltin: boolean;
	private readonly paseoConnection;
	private verifiedCandidate: Promise<void> | undefined;
	private readonly api;
	private readonly provider;
	private readonly model;
	private readonly thinkingOptionId;
	private readonly startupTimeoutMs;
	private readonly cwd;

	constructor({
		url,
		socketPath,
		template,
		model,
		thinkingOptionId,
		cwd,
		password,
		codexThread,
		pilotCodexSession,
		nativeSession,
		stdioCandidate,
		paseoConnection,
	}: PaseoTransportOptions) {
		const endpoint = localEndpoint(url, socketPath);
		if (
			!Object.hasOwn(providers, template) ||
			!model.trim() ||
			!isAbsolute(cwd) ||
			(stdioCandidate && !socketPath) ||
			(pilotCodexSession &&
				(template !== "codex" || !socketPath || stdioCandidate)) ||
			(paseoConnection &&
				(!stdioCandidate ||
					!paseoPodConnectionAlias.test(paseoConnection.alias)))
		) {
			throw new PaseoTransportError("binding_mismatch");
		}
		this.stdioCandidate = stdioCandidate;
		this.requireBuiltin = Boolean(stdioCandidate || pilotCodexSession);
		this.paseoConnection = paseoConnection && structuredClone(paseoConnection);
		this.provider =
			this.stdioCandidate && template === "opencode"
				? template
				: providers[template];
		this.codexThread = codexThread;
		this.nativeSession = stdioCandidate ? nativeSession : undefined;
		this.expectedThread = codexThread?.expected;
		const expected = this.nativeSession?.expected;
		if (expected && expected.provider !== this.provider)
			throw new PaseoTransportError("binding_mismatch");
		this.expectedNativeSession = expected?.sessionId;
		// A cold OpenCode ACP probe and agent creation each exceed 15s on ACK ECI.
		this.startupTimeoutMs = template === "opencode" ? 60_000 : 15_000;
		this.model = model;
		this.thinkingOptionId = thinkingOptionId;
		this.cwd = cwd;
		this.daemon = createHostClient(endpoint, {
			clientId: randomUUID(),
			clientType: "cli",
			password,
			connectTimeoutMs: 5_000,
			reconnect: { enabled: false },
			logger: { debug() {}, info() {}, warn() {}, error() {} },
		});
		this.api = createPaseoApi(this.daemon);
	}

	async close() {
		try {
			await this.api.dispose();
		} finally {
			await this.daemon.close();
		}
	}

	async probe() {
		await this.connect();
		if (
			this.requireBuiltin &&
			this.daemon.getLastServerInfoMessage()?.version !== "0.17.4"
		)
			return false;
		const deadline = performance.now() + this.startupTimeoutMs;
		while (performance.now() < deadline) {
			const snapshot = await safe(
				() => this.api.providers.snapshot({ cwd: this.cwd }),
				"unavailable",
				deadline - performance.now(),
			);
			const selected = snapshot.entries.filter(
				(entry) => entry.provider === this.provider,
			);
			const [entry] = selected;
			if (
				!entry ||
				entry.enabled === false ||
				(this.provider === providers.opencode && entry.source !== "custom") ||
				(this.requireBuiltin &&
					(selected.length !== 1 ||
						entry.source !== "builtin" ||
						entry.enabled !== true ||
						snapshot.entries.some(
							(other) => other !== entry && other.enabled !== false,
						)))
			)
				return false;
			if (entry.status !== "loading")
				return (
					entry.status === "ready" &&
					// Codex accepts the Host's routed model alias even when its fixed native catalog omits it.
					(this.provider === providers.codex ||
						entry.models?.some(
							(model) =>
								model.provider === this.provider &&
								model.id === this.model &&
								model.isSelectable !== false,
						) === true)
				);
			await delay(Math.min(250, deadline - performance.now()));
		}
		return false;
	}

	private async verifyCandidateProvider() {
		if (!this.requireBuiltin) return;
		// This client only connects to its private, non-reconnecting daemon.
		this.verifiedCandidate ??= this.probe().then((ready) => {
			if (!ready) throw new PaseoTransportError("unavailable");
		});
		await this.verifiedCandidate;
	}

	private async assertCandidateNativeSession(agent: PaseoAgent) {
		if (!this.stdioCandidate) return;
		const persistence = agent.persistence;
		const expected =
			this.nativeSession?.expected?.sessionId ?? this.expectedNativeSession;
		if (
			(persistence &&
				(persistence.provider !== this.provider || !persistence.sessionId)) ||
			(!persistence && storedAgent(agent)) ||
			(expected !== undefined && persistence?.sessionId !== expected)
		)
			throw new PaseoTransportError("binding_mismatch");
		if (persistence && this.nativeSession && expected === undefined) {
			this.assertCandidateCurrent();
			const identity = PaseoProviderSessionV1Schema.safeParse({
				provider: persistence.provider,
				sessionId: persistence.sessionId,
			});
			if (!identity.success) throw new PaseoTransportError("binding_mismatch");
			await this.nativeSession.bind(identity.data);
		}
		this.expectedNativeSession ??= persistence?.sessionId;
	}

	private connect() {
		return safe(() => this.daemon.connect());
	}

	// Bind only a real native identity from the Session's authenticated model proxy.
	async bindCodexModelThread(threadId: string) {
		// The proxy uses this sentinel for older requests without native headers.
		// It can never establish or replace an already observed Codex thread.
		if (threadId === "paseo-sdk" && !this.expectedThread && this.codexThread)
			return;
		if (
			!this.codexThread ||
			!z.uuid().safeParse(threadId).success ||
			(this.expectedThread !== undefined && this.expectedThread !== threadId)
		)
			throw new PaseoTransportError("thread_conflict");
		if (this.expectedThread === threadId) return;
		await this.codexThread.bind(threadId);
		this.expectedThread = threadId;
	}

	private assertCodexThread(agent: PaseoAgent) {
		const expected = this.expectedThread;
		if (
			expected !== undefined &&
			(agent.persistence?.provider !== "codex" ||
				agent.persistence.sessionId !== expected)
		)
			throw new PaseoTransportError("thread_conflict");
	}

	private async assertBinding(agentId: string, agent: PaseoAgent | null) {
		if (
			!agent ||
			agent.id !== agentId ||
			agent.provider !== this.provider ||
			agent.model !== this.model ||
			agent.cwd !== this.cwd ||
			(this.thinkingOptionId !== undefined &&
				agent.thinkingOptionId !== this.thinkingOptionId) ||
			agent.archivedAt
		) {
			throw new PaseoTransportError("binding_mismatch");
		}
		this.assertCodexThread(agent);
		await this.assertCandidateNativeSession(agent);
	}

	private async adoptPersistedCodexThread(agent: PaseoAgent) {
		if (!this.codexThread || this.expectedThread !== undefined) return;
		const handle = agent.persistence;
		if (!handle && !storedAgent(agent)) return;
		if (
			handle?.provider !== "codex" ||
			!z.uuid().safeParse(handle.sessionId).success
		)
			throw new PaseoTransportError("thread_conflict");
		await this.bindCodexModelThread(handle.sessionId);
	}

	private async fetchAgent(agentId: string) {
		// The daemon also resolves human-readable prefixes. Only ask for exact IDs.
		if (!z.uuid().safeParse(agentId).success)
			throw new PaseoTransportError("binding_mismatch");
		await this.verifyCandidateProvider();
		await this.connect();
		const result = await safe(() => this.api.agents.ref(agentId).refresh());
		if (!result) {
			if (this.expectedThread !== undefined)
				throw new PaseoTransportError("thread_conflict");
			if (
				this.nativeSession?.expected ||
				this.expectedNativeSession !== undefined
			)
				throw new PaseoTransportError("binding_mismatch");
			return null;
		}
		await this.assertBinding(agentId, result.agent);
		await this.adoptPersistedCodexThread(result.agent);
		return result.agent;
	}

	private assertEffectivePermissions(agent: PaseoAgent) {
		if (
			this.stdioCandidate &&
			this.provider === "opencode" &&
			(agent.currentModeId === "full-access" ||
				agent.options?.auto_accept !== false ||
				(agent.options.permission !== "deny" &&
					(!this.paseoConnection ||
						!isDeepStrictEqual(
							agent.options.permission,
							openCodeConnectionDenied,
						))))
		)
			throw new PaseoTransportError("permission_conflict");
		if (this.provider !== "codex") return;
		// This companion starts the provider next to Paseo's writable control state.
		// A retained SDK mode or explicit provider option must not elevate that process.
		const policy = workspaceWriteOptions
			.optional()
			.safeParse(agent.options?.sandbox_workspace_write);
		if (
			agent.currentModeId === "full-access" ||
			agent.options?.sandbox_mode === "danger-full-access" ||
			!policy.success ||
			policy.data?.writable_roots?.some((path) => path !== this.cwd)
		) {
			console.warn("RUNTIME_PASEO_CODEX_PERMISSION_CONFLICT");
			throw new PaseoTransportError("permission_conflict");
		}
	}

	async refetchAgent(agentId: string) {
		return (await this.fetchAgent(agentId)) !== null;
	}

	async selectAgent(agentId: string) {
		if (!z.uuid().safeParse(agentId).success)
			throw new PaseoTransportError("binding_mismatch");
		await this.verifyCandidateProvider();
		await this.connect();
		const handle = this.api.agents.ref(agentId);
		const agent = (await safe(() => handle.refresh()))?.agent;
		if (!agent && this.expectedThread !== undefined)
			throw new PaseoTransportError("thread_conflict");
		if (
			!agent ||
			agent.id !== agentId ||
			agent.provider !== this.provider ||
			agent.cwd !== this.cwd ||
			agent.archivedAt ||
			agent.activeTurn ||
			agent.status === "running"
		)
			throw new PaseoTransportError("binding_mismatch");
		this.assertCodexThread(agent);
		await this.assertCandidateNativeSession(agent);
		await this.adoptPersistedCodexThread(agent);
		if (
			this.provider === "codex" &&
			storedAgent(agent) &&
			(agent.persistence?.provider !== "codex" || !agent.persistence.sessionId)
		)
			throw new PaseoTransportError("binding_mismatch");
		this.assertEffectivePermissions(agent);
		if (agent.model !== this.model) {
			this.assertCandidateCurrent();
			await safe(() => this.daemon.setAgentModel(agentId, this.model));
		}
		if (
			this.thinkingOptionId !== undefined &&
			agent.thinkingOptionId !== this.thinkingOptionId
		) {
			this.assertCandidateCurrent();
			await safe(() =>
				this.daemon.setAgentThinkingOption(
					agentId,
					this.thinkingOptionId ?? null,
				),
			);
		}
		if (!(await this.refetchAgent(agentId)))
			throw new PaseoTransportError("unavailable");
	}

	private assertCandidateCurrent() {
		if (this.stdioCandidate && this.stdioCandidate.validUntil <= Date.now())
			throw new PaseoTransportError("unavailable");
	}

	async ensureAgent(agentId: string) {
		this.assertCandidateCurrent();
		const existing = await this.fetchAgent(agentId);
		this.assertCandidateCurrent();
		if (existing) {
			this.assertEffectivePermissions(existing);
			return;
		}
		if (!this.requireBuiltin && !(await this.probe()))
			throw new PaseoTransportError("unavailable");
		this.assertCandidateCurrent();
		const handle = await safe(
			() =>
				this.api.agents.create({
					agentId,
					idempotencyKey: agentId,
					cwd: this.cwd,
					...(this.paseoConnection &&
						this.provider === "pi" && {
							env: this.paseoConnection.piEnvironment,
						}),
					config: {
						provider: `${this.provider}/${this.model}`,
						thinkingOptionId: this.thinkingOptionId,
						...(this.paseoConnection && {
							mcpServers: this.paseoConnection.declaration,
							...((this.provider === "codex" || this.provider === "claude") && {
								toolPolicy: {
									preapproved: [
										{
											kind: "mcp" as const,
											server: paseoPodConnectionServer,
											tool: this.paseoConnection.alias,
										},
									],
								},
							}),
						}),
						...(this.stdioCandidate &&
							this.provider === "opencode" && {
								options: {
									auto_accept: false,
									permission: this.paseoConnection
										? openCodeConnectionDenied
										: "deny",
								},
							}),
					},
				}),
			"acceptance_unknown",
			this.startupTimeoutMs,
		).catch(async (error: unknown) => {
			// Dispose pending creation observations before a later SDK reconnect can resubmit.
			await this.close();
			throw error;
		});
		this.assertCandidateCurrent();
		const created = handle.current();
		await this.assertBinding(agentId, created);
		if (created) {
			await this.adoptPersistedCodexThread(created);
			this.assertCandidateCurrent();
			this.assertEffectivePermissions(created);
		}
	}

	private async existingAgent(agentId: string) {
		if (!(await this.refetchAgent(agentId)))
			throw new PaseoTransportError("unavailable");
		return this.api.agents.ref(agentId);
	}

	async commands(
		agentId: string,
		signal?: AbortSignal,
		revalidate?: () => Promise<void>,
		canResume?: () => boolean,
	) {
		signal?.throwIfAborted();
		const agent = await this.fetchAgent(agentId);
		// Paseo 0.17.4 sets activeTurn (null when idle) on live snapshots only.
		// A fresh daemon reports a persisted agent as closed. Only invocation may resume it.
		if (!agent || agent.status === "error")
			throw new PaseoTransportError("unavailable");
		const needsRestore = storedAgent(agent);
		signal?.throwIfAborted();
		await revalidate?.();
		signal?.throwIfAborted();
		if (needsRestore && !(canResume?.() && agent.persistence?.sessionId))
			throw new PaseoTransportError("unavailable");
		this.assertCandidateCurrent();
		this.assertEffectivePermissions(agent);
		// Listing a persisted agent's commands starts its ACP process on the new daemon.
		const result = await safe(
			() => this.api.agents.ref(agentId).commands(),
			"unavailable",
			needsRestore ? this.startupTimeoutMs : undefined,
		);
		if (this.stdioCandidate) {
			signal?.throwIfAborted();
			this.assertCandidateCurrent();
		}
		if (result.agentId !== agentId)
			throw new PaseoTransportError("binding_mismatch");
		if (result.error) throw new PaseoTransportError("unavailable");
		return result.commands;
	}

	async send(
		agentId: string,
		clientMessageId: string,
		text: string,
		assertCurrent?: () => void,
	) {
		if (!clientMessageId.trim())
			throw new PaseoTransportError("binding_mismatch");
		const agent = await this.fetchAgent(agentId);
		if (!agent) throw new PaseoTransportError("unavailable");
		this.assertEffectivePermissions(agent);
		this.assertCandidateCurrent();
		assertCurrent?.();
		await safe(
			() =>
				this.api.agents.ref(agentId).send(text, { messageId: clientMessageId }),
			"acceptance_unknown",
			storedAgent(agent) ? this.startupTimeoutMs : undefined,
		);
	}

	async timeline(
		agentId: string,
		options?: PaseoAgentTimelineRefetchOptions,
		authorizeRestore?: () => Promise<void>,
	): ReturnType<PaseoAgentTimelineHandle["refetch"]> {
		const agent = await this.fetchAgent(agentId);
		if (!agent) throw new PaseoTransportError("unavailable");
		this.assertEffectivePermissions(agent);
		// A history request can start an interactive Codex process on a cold daemon.
		if (this.provider === "codex" && storedAgent(agent)) {
			if (!authorizeRestore) throw new PaseoTransportError("unavailable");
			await authorizeRestore();
		}
		const result = await safe(() =>
			this.api.agents.ref(agentId).timeline.refetch(options),
		);
		if (result.agentId !== agentId)
			throw new PaseoTransportError("binding_mismatch");
		if (result.agent) {
			await this.assertBinding(agentId, result.agent);
			await this.adoptPersistedCodexThread(result.agent);
		}
		return result;
	}

	async confirmOpenCodeReview(
		agentId: string,
		toolCallId: string,
		childId: string,
	) {
		const agent = await this.fetchAgent(agentId);
		if (
			!this.stdioCandidate ||
			this.provider !== "opencode" ||
			!agent?.persistence?.sessionId ||
			agent.persistence.sessionId === childId ||
			!toolCallId ||
			!childId
		)
			throw new PaseoTransportError("binding_mismatch");
		this.assertEffectivePermissions(agent);
		const result = await safe(() => this.daemon.listProviderSubagents(agentId));
		const matching = result.subagents.filter((child) => child.id === childId);
		const [child] = matching;
		if (
			result.error ||
			result.parentAgentId !== agentId ||
			matching.length !== 1 ||
			!child ||
			child.parentAgentId !== agentId ||
			child.parentSubagentId != null ||
			child.provider !== this.provider ||
			child.status !== "completed" ||
			child.toolCallId !== toolCallId
		)
			throw new PaseoTransportError("binding_mismatch");
		const timeline = await safe(() =>
			this.daemon.fetchProviderSubagentTimeline(agentId, childId, {
				direction: "tail",
				limit: 50,
			}),
		);
		const [request, ...after] = timeline.rows;
		if (
			timeline.error ||
			timeline.parentAgentId !== agentId ||
			timeline.subagentId !== childId ||
			timeline.provider !== this.provider ||
			!timeline.epoch ||
			timeline.gap ||
			timeline.reset ||
			timeline.staleCursor ||
			timeline.hasOlder ||
			timeline.hasNewer ||
			request?.item.type !== "user_message" ||
			!after.some(
				({ item }) => item.type === "assistant_message" && item.text.trim(),
			)
		)
			throw new PaseoTransportError("acceptance_unknown");
	}

	async respondToPermission(
		agentId: string,
		requestId: string,
		choose: () => PaseoAgentPermissionResponse,
	) {
		const handle = await this.existingAgent(agentId);
		const response = choose();
		await safe(
			() => handle.respondToPermission({ requestId, response }),
			"acceptance_unknown",
		);
	}

	async subscribe(
		agentId: string,
		handler: (event: PaseoAgentTimelineEvent) => void,
	) {
		const handle = await this.existingAgent(agentId);
		const subscription = await safe(async () =>
			handle.timeline.subscribe((message) => {
				if (message.agentId !== agentId) return;
				const event = message.event;
				if ("provider" in event && event.provider !== this.provider) return;
				switch (event.type) {
					case "permission_requested":
						if (
							this.provider === providers.opencode ||
							(this.provider === "opencode" && this.paseoConnection)
						)
							handler(message);
						break;
					case "error":
						handler({
							agentId,
							event: { type: "error", error: "unavailable" },
						});
						break;
					case "turn_failed":
						if (!("timestamp" in message)) return;
						handler({
							...message,
							event: {
								type: "turn_failed",
								provider: this.provider,
								turnId: event.turnId,
								error: "unavailable",
							},
						});
						break;
					case "turn_canceled":
						if (!("timestamp" in message)) return;
						handler({
							...message,
							event: {
								type: "turn_canceled",
								provider: this.provider,
								turnId: event.turnId,
								reason: "cancelled",
							},
						});
						break;
					case "timeline":
					case "turn_started":
					case "turn_completed":
					case "subscription_restored":
					case "replacement":
						handler(message);
				}
			}),
		);
		const stopListening = this.daemon.subscribeConnectionStatus(
			({ status }) => {
				if (status !== "connected")
					handler({ agentId, event: { type: "error", error: "unavailable" } });
			},
		);
		const release = () => {
			stopListening();
			return safe(() => subscription.release());
		};
		try {
			await safe(() => subscription.ready);
			return release;
		} catch (error) {
			await release();
			throw error;
		}
	}

	async cancel(agentId: string) {
		await this.existingAgent(agentId);
		await safe(() => this.daemon.cancelAgent(agentId), "acceptance_unknown");
	}
}

// Creation lifecycle requests can outlive their socket and have no SDK timeout.
async function safe<T>(
	operation: () => Promise<T>,
	failure: PaseoTransportFailure = "unavailable",
	timeoutMs = 15_000,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			operation(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new PaseoTransportError(failure)),
					timeoutMs,
				);
			}),
		]);
	} catch {
		throw new PaseoTransportError(failure);
	} finally {
		clearTimeout(timer);
	}
}
