import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import protocol from "../../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json" with { type: "json" };
import { acceptanceP3FailureMessage, type P3Applications } from "./acceptance-p3-applications.ts";
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { acceptanceApplicationFailureMessage, requireAcceptanceAgentModel, requireAcceptanceAgentReady, type AcceptanceDefaultModel } from "./acceptance-template-agent.ts";
import { AcceptanceSseError, openAcceptanceEventStream, type AcceptanceEventConnect, type AcceptanceSseDiagnostics } from "./acceptance-session-stream.ts";

type Headers = Readonly<Record<PropertyKey, unknown>>;
type RequestOptions = { headers: Headers; body?: object; timeoutMs?: number; signal?: AbortSignal };
type ApiResponse = { status: number; code?: string; json?: unknown };
type Request = (method: "GET" | "POST", path: string, options: RequestOptions) => Promise<ApiResponse>;
type Owner = { userId: string };
type Context<User extends Owner> = {
	request: Request;
	openEvents(user: User, path: string, request: { method: "GET"; lastEventId: string | undefined },
		receive: Parameters<AcceptanceEventConnect>[1]): ReturnType<AcceptanceEventConnect>;
	authenticatedHeaders(user: User): Headers;
	ownedHeaders(user: User): Headers;
	cancellation?: AcceptanceCancellation;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
};
type Conversation = { conversationId: string; detailPath: string };
type CompletedSse = AcceptanceSseDiagnostics & {
	textDeltas: number; terminal: string; firstDeltaSeconds: number | null; completedSeconds: number;
};
export type TemplateAcceptanceReceipt = {
	stage: string; passed?: boolean; resumed?: boolean; seconds?: number; error?: string;
	model?: { endpointId: string; modelId: string; reasoningLevel: string | undefined };
	agent?: string; agentId?: string; agentReadySeconds?: number; conversation?: string;
	sessionReadySeconds?: number; sse?: AcceptanceSseDiagnostics | CompletedSse; replyMatched?: boolean;
};
const sessionModes: readonly unknown[] = protocol.components.schemas.ConversationDetailProjectionV2.properties.sessionAvailability.enum;
const codes = new Set<string>(protocol.components.schemas.PilotProtocolErrorV1.anyOf.flatMap(variant => variant.properties.code.enum));
const terminalStatuses = new Set(["completed", "failed", "cancelled", "unknown"]);
const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
const seconds = (ms: number) => Math.round(ms / 100) / 10;
const status = ({ status }: ApiResponse) => Number.isInteger(status) && status >= 100 && status <= 599 ? status : "unknown";
const responseCode = ({ code }: ApiResponse) => code && codes.has(code) ? ` ${code}` : "";

class AcceptanceFailure extends Error {
	readonly #receiptMessage: string;

	constructor(message: string) {
		super(message);
		this.#receiptMessage = message;
	}

	static receiptMessage(error: unknown) {
		if (typeof error === "object" && error !== null && #receiptMessage in error) return error.#receiptMessage;
	}
}

/** Read the fixed diagnostic assigned by the session layer, without trusting an exception's message. */
export function acceptanceSessionFailureMessage(error: unknown) {
	return AcceptanceFailure.receiptMessage(error);
}

type ModelCandidate = { endpointId: string; modelId: string; reasoningLevels: string[] };
type ModelSettings = { modelId: string; reasoningLevel: string; preferredModelId: string };
export type AcceptanceModelChoice = {
	options: (ModelCandidate & { optionId: string })[];
	defaultOptionId: string;
	defaultReasoningLevel: string | undefined;
};
type TemplateJourney = {
	agentName: string;
	templateId: string;
	relayKey: string;
	settings: ModelSettings;
	idempotencyKey: string;
	createAgent(model: AcceptanceModelChoice): Promise<string>;
	recoverAgent?(): Promise<string | undefined>;
	readApprovedModel?(): AcceptanceDefaultModel;
	business?: ReturnType<P3Applications["business"]>;
	waitAgentReady(agentId: string): Promise<void>;
};

/** Model preferences come from the acceptance input, with the preflight model as the first fallback. */
export function pickAcceptanceCandidate<Candidate extends { modelId: string }>(
	candidates: readonly Candidate[], preferredModelId: string, preflightModelId: string,
) {
	return candidates.find(candidate => candidate.modelId === preferredModelId)
		?? candidates.find(candidate => candidate.modelId === preflightModelId) ?? candidates[0];
}

function modelCandidates(value: unknown): ModelCandidate[] {
	const candidates = record(value)?.candidates;
	if (!Array.isArray(candidates)) throw new AcceptanceFailure("ACCEPTANCE_MODEL_CANDIDATES_INVALID");
	return candidates.map((value: unknown) => {
		const candidate = record(value);
		if (typeof candidate?.modelId !== "string" || typeof candidate.endpointId !== "string" ||
			!Array.isArray(candidate.reasoningLevels) || !candidate.reasoningLevels.every((level: unknown) => typeof level === "string"))
			throw new AcceptanceFailure("ACCEPTANCE_MODEL_CANDIDATES_INVALID");
		return { endpointId: candidate.endpointId, modelId: candidate.modelId, reasoningLevels: candidate.reasoningLevels };
	});
}

const modelOptionId = ({ endpointId, modelId }: ModelCandidate) =>
	`${encodeURIComponent(endpointId)}:${encodeURIComponent(modelId)}`;

export function createAcceptanceSessionFlow<User extends Owner>({
	request, openEvents, authenticatedHeaders, ownedHeaders, cancellation, now = Date.now, sleep = delay,
}: Context<User>) {
	const wait = (ms: number) => cancellation ? cancellation.untilCancelled(() => sleep(ms)) : sleep(ms);

	async function call(method: "GET" | "POST", path: string, options: RequestOptions) {
		try {
			const send = () => request(method, path, options);
			const result = await (cancellation ? cancellation.request(method, send) : send());
			cancellation?.signal.throwIfAborted();
			return result;
		} catch {
			cancellation?.signal.throwIfAborted();
			throw new AcceptanceFailure("ACCEPTANCE_REQUEST_FAILED");
		}
	}

	async function createConversation(user: User, agentId: string): Promise<Conversation> {
		const result = await call("POST", `/api/v1/agents/${encodeURIComponent(agentId)}/conversations`, {
			headers: { ...ownedHeaders(user), "idempotency-key": randomUUID() }, body: { schemaVersion: 1 },
		});
		if (result.status !== 201)
			throw new AcceptanceFailure(`conversation creation returned ${status(result)}${responseCode(result)}`);
		const conversationId = record(result.json)?.conversationId;
		if (typeof conversationId !== "string" || !conversationId)
			throw new AcceptanceFailure("ACCEPTANCE_CONVERSATION_INVALID");
		return { conversationId, detailPath: `/api/v2/conversations/${encodeURIComponent(conversationId)}` };
	}

	async function waitForSessionReady(user: User, detailPath: string) {
		const started = now();
		const budget = 900_000;
		const deadline = started + budget;
		const timeout = AbortSignal.timeout(budget);
		const signal = cancellation ? AbortSignal.any([timeout, cancellation.signal]) : timeout;
		let lastError = "session readiness timed out";
		for (;;) {
			const remaining = deadline - now();
			if (remaining <= 0) throw new AcceptanceFailure(lastError);
			const detail = await call("GET", detailPath, {
				headers: authenticatedHeaders(user), timeoutMs: Math.min(60_000, remaining), signal,
			});
			if (detail.status === 200) {
				const state = record(detail.json)?.sessionAvailability;
				if (state === "ready") {
					if (now() > deadline) throw new AcceptanceFailure("session readiness timed out");
					return seconds(now() - started);
				}
				lastError = sessionModes.includes(state) ? `session ${state}` : "session readiness timed out";
				if (state === "unavailable") throw new AcceptanceFailure(lastError);
			} else {
				lastError = `conversation read returned ${status(detail)}`;
				if (detail.status !== 503) throw new AcceptanceFailure(lastError);
			}
			const pause = Math.min(2_000, deadline - now());
			if (pause <= 0) throw new AcceptanceFailure(lastError);
			await wait(pause);
		}
	}

	async function openConversation(user: User, agentId: string) {
		const conversation = await createConversation(user, agentId);
		return { ...conversation, sessionReadySeconds: await waitForSessionReady(user, conversation.detailPath) };
	}

	async function sendAndWait(user: User, conversation: Conversation, text: string, attachments: readonly unknown[] = [],
		onTerminal?: (sse: CompletedSse) => void) {
		cancellation?.signal.throwIfAborted();
		const detailPath = `/api/v2/conversations/${encodeURIComponent(conversation.conversationId)}`;
		if (!conversation.conversationId || detailPath !== conversation.detailPath) throw new AcceptanceFailure("ACCEPTANCE_CONVERSATION_INVALID");
		const stream = openAcceptanceEventStream((lastEventId, receive) =>
			openEvents(user, `${detailPath}/events`, { method: "GET", lastEventId }, receive), conversation.conversationId);
		const close = () => stream.close();
		cancellation?.signal.addEventListener("abort", close, { once: true });
		try {
			const sentAt = now();
			const deadline = sentAt + 300_000;
			let accepted: ApiResponse;
			stream.throwIfSubmissionBlocked();
			for (;;) {
				accepted = await call("POST", `/api/v1/conversations/${encodeURIComponent(conversation.conversationId)}/messages`, {
					headers: { ...ownedHeaders(user), "idempotency-key": randomUUID() },
					body: { schemaVersion: 1, text, ...(attachments.length ? { attachments } : {}) },
				});
				// An explicit starting response is a rejection. Every other response ends submission.
				if (accepted.status !== 409 || accepted.code !== "AGENT_STARTING") break;
				stream.throwIfSubmissionBlocked(sentAt);
				const remaining = deadline - now();
				if (remaining <= 0) break;
				await wait(Math.min(3_000, remaining));
				stream.throwIfSubmissionBlocked(sentAt);
				if (now() >= deadline) break;
			}
			const executionId = record(accepted.json)?.executionId;
			if (accepted.status !== 202 || typeof executionId !== "string" || !executionId)
				throw new AcceptanceFailure(`message returned ${status(accepted)}${responseCode(accepted)}`);
			const mine = (event: { executionId: string }) => event.executionId === executionId;
			const terminal = await stream.wait(event => mine(event) && event.type === "execution.status" &&
				terminalStatuses.has(event.payload?.status ?? ""), 600_000, { executionId, sentAt });
			const terminalStatus = terminal.payload?.status;
			if (!terminalStatus) throw new AcceptanceFailure("SSE_FRAME_INVALID");
			const completedSeconds = seconds(terminal.receivedAt - sentAt);
			if (onTerminal) {
				const deltas = stream.events.filter(event => mine(event) && event.type === "text.delta");
				onTerminal({ ...stream.diagnostics(), textDeltas: deltas.length, terminal: terminalStatus,
					firstDeltaSeconds: deltas[0] ? seconds(deltas[0].receivedAt - sentAt) : null, completedSeconds });
			}
			if (terminalStatus !== "completed") throw new AcceptanceFailure(`execution ${terminalStatus}`);
			const detail = await call("GET", conversation.detailPath, { headers: authenticatedHeaders(user) });
			const messages = record(detail.json)?.messages;
			const reply = Array.isArray(messages) ? messages.map(record).find(message =>
				message?.role === "assistant" && message.executionId === executionId && message.status === "completed") : undefined;
			return { sse: stream.diagnostics(), text: typeof reply?.text === "string" ? reply.text : "", completedSeconds };
		} finally {
			cancellation?.signal.removeEventListener("abort", close);
			close();
		}
	}

	/** Run the existing Owner template flow. Agent provisioning and readiness use the supplied operations. */
	async function runTemplateJourney(user: User, { agentName, templateId, relayKey, settings, idempotencyKey, createAgent, recoverAgent, readApprovedModel, waitAgentReady, business }: TemplateJourney) {
		const result: TemplateAcceptanceReceipt = { stage: "candidates" };
		const started = now();
		try {
			if (recoverAgent) result.stage = "application";
			let agentId = await recoverAgent?.();
			result.stage = "candidates";
			const candidates = await call("POST", "/api/v2/agent-applications/model-candidates", {
				headers: { ...ownedHeaders(user), "idempotency-key": idempotencyKey }, body: { templateId, defaultRelayKey: relayKey },
			});
			if (candidates.status !== 200)
				throw new AcceptanceFailure(`model candidates returned ${status(candidates)}${responseCode(candidates)}`);
			const available = modelCandidates(candidates.json);
			const original = agentId ? readApprovedModel?.() : undefined;
			const candidate = original
				? available.find(candidate => candidate.modelId === original.modelId && modelOptionId(candidate) === original.optionId &&
					candidate.reasoningLevels.includes(original.reasoningLevel))
				: pickAcceptanceCandidate(available, settings.preferredModelId, settings.modelId);
			if (!candidate && original) throw new AcceptanceFailure("ACCEPTANCE_APPLICATION_MODEL_UNAVAILABLE");
			if (!candidate) throw new AcceptanceFailure(`relay key offers no model for ${templateId}`);
			const { endpointId, modelId, reasoningLevels } = candidate;
			const optionId = modelOptionId(candidate);
			const level = original?.reasoningLevel ?? (reasoningLevels.includes(settings.reasoningLevel) ? settings.reasoningLevel : reasoningLevels[0]);
			const model = { endpointId, modelId, reasoningLevel: level };
			if (!readApprovedModel) result.model = model;
			result.stage = "create-agent";
			const provision = () => createAgent({
				options: [{ ...candidate, optionId }], defaultOptionId: optionId, defaultReasoningLevel: level,
			});
			agentId ??= await (cancellation ? cancellation.request("POST", provision) : provision());
			result.agent = digest(agentId);
			result.stage = "agent-ready";
			cancellation?.signal.throwIfAborted();
			await waitAgentReady(agentId);
			result.agentReadySeconds = seconds(now() - started);
			const agent = await call("GET", `/api/v2/agents/${encodeURIComponent(agentId)}`, { headers: authenticatedHeaders(user) });
			if (agent.status !== 200) throw new AcceptanceFailure(`owner agent read returned ${status(agent)}`);
			requireAcceptanceAgentReady(agent.json, { agentId, name: agentName, templateId, ownerId: user.userId });
			if (readApprovedModel) {
				requireAcceptanceAgentModel(agent.json, readApprovedModel());
				result.model = model;
			}

			if (business?.completed()) return {
				stage: "passed", passed: true, resumed: true, agentId, agent: result.agent, seconds: seconds(now() - started),
			};
			business?.start();
			result.stage = "conversation";
			const conversation = await createConversation(user, agentId);
			result.conversation = digest(conversation.conversationId);
			result.sessionReadySeconds = await waitForSessionReady(user, conversation.detailPath);

			result.stage = "message";
			const reply = await sendAndWait(user, conversation, "Reply with exactly the single word READY and nothing else.", [],
				sse => { result.sse = sse; });
			cancellation?.signal.throwIfAborted();
			result.replyMatched = /\bREADY\b/u.test(reply.text);
			if (!result.replyMatched) throw new AcceptanceFailure("persisted reply does not contain READY");
			business?.complete();
			result.agentId = agentId;
			result.stage = "passed";
			result.passed = true;
		} catch (error) {
			cancellation?.signal.throwIfAborted();
			result.passed = false;
			if (error instanceof AcceptanceSseError) {
				result.error = error.message;
				result.sse = error.sse;
			} else {
				result.error = error instanceof AcceptanceFailure ? error.message : acceptanceApplicationFailureMessage(error) ?? acceptanceP3FailureMessage(error) ?? "ACCEPTANCE_TEMPLATE_FAILED";
			}
		}
		result.seconds = seconds(now() - started);
		return result;
	}

	return { openConversation, sendAndWait, runTemplateJourney };
}

type AgentCleanupScope = {
	prefix: string;
	suffix: string;
	feature?: { name: string; agentId: string };
};
export type StoppedAcceptanceAgent =
	| { agent: string; status: number }
	| { agent: string; pending: "creating" | "pending_approval" };

/** Use the release transport after cancellation. Only this run's solely owned Agents may be stopped. */
export async function stopAcceptanceRunAgents({
	owner, scope, request, authenticatedHeaders, ownedHeaders,
}: {
	owner: Owner;
	scope: AgentCleanupScope;
	request: Request;
	authenticatedHeaders: Headers;
	ownedHeaders: Headers;
}): Promise<StoppedAcceptanceAgent[]> {
	if (!owner.userId || !scope.prefix || !scope.suffix) throw new AcceptanceFailure("ACCEPTANCE_CLEANUP_SCOPE_INVALID");
	const stopped: StoppedAcceptanceAgent[] = [];
	const cursors = new Set<string>();
	const listed = new Set<string>();
	let cursor: string | undefined;
	const call: Request = async (method, path, options) => {
		try { return await request(method, path, options); }
		catch { throw new AcceptanceFailure("ACCEPTANCE_REQUEST_FAILED"); }
	};
	do {
		const page = await call("GET", `/api/v2/agents?scope=owner${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			{ headers: authenticatedHeaders });
		if (page.status !== 200) throw new AcceptanceFailure(`agent list returned ${status(page)}`);
		const document = record(page.json);
		if (!Array.isArray(document?.items)) throw new AcceptanceFailure("ACCEPTANCE_AGENT_LIST_INVALID");
		for (const item of document.items) {
			const agent = record(item);
			const id = agent?.agentId;
			const name = agent?.name;
			const owners = record(agent?.configuration)?.owners;
			if (typeof id !== "string" || !id || typeof name !== "string" || !name.startsWith(scope.prefix) ||
				!Array.isArray(owners) || owners.length !== 1 || record(owners[0])?.userId !== owner.userId) continue;
			if (!name.endsWith(scope.suffix) && (scope.feature?.name !== name || scope.feature?.agentId !== id)) continue;
			if (listed.has(id)) continue;
			listed.add(id);
			const managementStatus = agent?.managementStatus;
			if (managementStatus === "available") {
				const outcome = await call("POST", `/api/v2/agents/${encodeURIComponent(id)}/lifecycle`, {
					headers: { ...ownedHeaders, "idempotency-key": randomUUID() }, body: { schemaVersion: 1, command: "stop" },
				});
				stopped.push({ agent: digest(id), status: outcome.status });
			} else if (managementStatus === "creating" || managementStatus === "pending_approval") {
				stopped.push({ agent: digest(id), pending: managementStatus });
			}
		}
		const next = document.nextCursor;
		if (next && (typeof next !== "string" || cursors.has(next))) throw new AcceptanceFailure("ACCEPTANCE_AGENT_LIST_INVALID");
		cursor = typeof next === "string" && next ? next : undefined;
		if (cursor) cursors.add(cursor);
	} while (cursor);
	return stopped;
}
