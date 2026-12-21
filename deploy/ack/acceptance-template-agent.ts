import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import protocol from "../../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json" with { type: "json" };
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import type { PlannedApplication } from "./acceptance-p3-applications.ts";
import type { AcceptanceModelChoice, createAcceptanceSessionFlow } from "./acceptance-session.ts";

type Request = Parameters<typeof createAcceptanceSessionFlow>[0]["request"];
type Headers = Parameters<Request>[2]["headers"];
type Runtime = {
	request: Request; cancellation: AcceptanceCancellation; now?: () => number; sleep?: (ms: number) => Promise<unknown>;
};
type Scope = { ownerId: string; name: string; templateId: string };
type Browser = Runtime & { authenticatedHeaders: Headers };
const templates = new Set(["codex", "claude", "opencode", "pi"]);
const timeout = 900_000;
const readInterval = 2_000;
const stateSchema = protocol.components.schemas.AgentProjectionV2.properties;
const statuses: readonly unknown[] = stateSchema.managementStatus.enum;
const availabilities: unknown[] = stateSchema.serviceAvailability.anyOf.flatMap(value => "enum" in value ? value.enum : []);
const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const validId = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && value.isWellFormed() && !/[\x00-\x20\x7f]/u.test(value);

class ApplicationFailure extends Error {}
function fail(code: string): never { throw new ApplicationFailure(code); }

export function acceptanceApplicationFailureMessage(error: unknown) {
	return error instanceof ApplicationFailure ? error.message : undefined;
}

function matchesOwnerScope(value: Record<string, unknown>, { ownerId, name, templateId }: Scope) {
	const configuration = record(value.configuration);
	const source = record(value.source);
	const owners = configuration?.owners;
	return value.schemaVersion === 2 && value.name === name && source?.kind === "standard" && source.templateId === templateId &&
		Array.isArray(owners) && owners.length === 1 && record(owners[0])?.userId === ownerId &&
		Array.isArray(configuration?.availability) && configuration.availability.length === 0;
}

function application(value: unknown, scope: Scope) {
	const row = record(value);
	if (!row || !validId(row.applicationId) || !validId(row.agentId) || !statuses.includes(row.status) || !record(row.applicant))
		return fail("ACCEPTANCE_APPLICATION_RECEIPT_INVALID");
	if (!matchesOwnerScope(row, scope) || record(row.applicant)?.userId !== scope.ownerId)
		return fail("ACCEPTANCE_APPLICATION_SUBJECT_MISMATCH");
	return { id: row.applicationId, agentId: row.agentId, status: row.status, configuration: row.configuration };
}

export type AcceptanceDefaultModel = { optionId: string; modelId: string; reasoningLevel: string };

function defaultModel(value: unknown, error: string): AcceptanceDefaultModel {
	const configuration = record(value);
	const optionId = configuration?.defaultModelOptionId;
	const reasoningLevel = configuration?.defaultReasoningLevel;
	const options = configuration?.modelOptions;
	const choices = Array.isArray(options) ? options.map(record).filter(option => option?.optionId === optionId) : [];
	const [choice] = choices;
	if (choices.length !== 1 || !validId(optionId) || !validId(reasoningLevel) ||
		typeof choice?.modelId !== "string" || !choice.modelId ||
		!Array.isArray(choice.reasoningLevels) || !choice.reasoningLevels.includes(reasoningLevel)) return fail(error);
	return { optionId, modelId: choice.modelId, reasoningLevel };
}

export function requireAcceptanceAgentModel(value: unknown, expected: AcceptanceDefaultModel) {
	const error = "ACCEPTANCE_AGENT_MODEL_MISMATCH";
	if (!isDeepStrictEqual(defaultModel(record(value)?.configuration, error), expected)) fail(error);
}

async function poll({
	request, authenticatedHeaders: headers, cancellation, now = Date.now, sleep = delay,
}: Browser, path: string, onRead: (response: Awaited<ReturnType<Request>>) => boolean, expired: string, unavailable: string, timeoutMs = timeout) {
	const deadline = now() + timeoutMs;
	const budget = AbortSignal.timeout(timeoutMs);
	const signal = AbortSignal.any([budget, cancellation.signal]);
	for (;;) {
		cancellation.signal.throwIfAborted();
		const left = deadline - now();
		if (left <= 0 || budget.aborted) fail(expired);
		let response: Awaited<ReturnType<Request>>;
		const interrupted = Promise.withResolvers<never>();
		const expire = () => interrupted.reject();
		budget.addEventListener("abort", expire, { once: true });
		try {
			response = await cancellation.untilCancelled(() => Promise.race([request("GET", path, {
				headers, signal, timeoutMs: Math.min(60_000, left),
			}), interrupted.promise]));
		} catch {
			cancellation.signal.throwIfAborted();
			return fail(budget.aborted ? expired : unavailable);
		} finally {
			budget.removeEventListener("abort", expire);
		}
		cancellation.signal.throwIfAborted();
		const remaining = deadline - now();
		if (remaining <= 0 || budget.aborted) fail(expired);
		if (onRead(response)) return;
		await cancellation.untilCancelled(() => sleep(Math.min(readInterval, remaining)));
	}
}

function isAcceptanceAgentReady(value: unknown, scope: Scope & { agentId: string }) {
	const agent = record(value);
	const source = record(agent?.source);
	const configuration = record(agent?.configuration);
	if (!agent || !validId(agent.agentId) || !validId(agent.name) || !validId(source?.kind) ||
		(source.kind === "standard" && !validId(source.templateId)) ||
		!Array.isArray(configuration?.owners) || !configuration.owners.length ||
		!configuration.owners.every(owner => validId(record(owner)?.userId)) || !Array.isArray(configuration.availability) ||
		!statuses.includes(agent.managementStatus) ||
		(agent.serviceAvailability !== null && !availabilities.includes(agent.serviceAvailability)))
		return fail("ACCEPTANCE_AGENT_STATE_INVALID");
	if (agent.agentId !== scope.agentId || !matchesOwnerScope(agent, scope)) return fail("ACCEPTANCE_AGENT_SUBJECT_MISMATCH");
	if (agent.managementStatus === "creation_failed") fail("ACCEPTANCE_AGENT_CREATION_FAILED");
	if (agent.managementStatus === "disabled") fail("ACCEPTANCE_AGENT_DISABLED");
	if (agent.managementStatus === "stopped") fail("ACCEPTANCE_AGENT_STOPPED");
	if (agent.serviceAvailability === "unavailable") fail("ACCEPTANCE_AGENT_SERVICE_UNAVAILABLE");
	return agent.managementStatus === "available" && agent.serviceAvailability === "ready";
}

export function requireAcceptanceAgentReady(value: unknown, scope: Scope & { agentId: string }) {
	if (!isAcceptanceAgentReady(value, scope)) fail("ACCEPTANCE_AGENT_STATE_NOT_READY");
}

export function waitAcceptanceAgentReady(input: Browser & Scope & { agentId: string; timeoutMs?: number }) {
	const { agentId } = input;
	if (!validId(agentId) || (input.timeoutMs !== undefined &&
		(!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > timeout))) return fail("ACCEPTANCE_AGENT_STATE_INVALID");
	return poll(input, `/api/v2/agents/${encodeURIComponent(agentId)}`, response => {
		if (response.status !== 200) fail("ACCEPTANCE_AGENT_STATE_FAILED");
		return isAcceptanceAgentReady(response.json, input);
	}, "ACCEPTANCE_AGENT_STATE_TIMEOUT", "ACCEPTANCE_AGENT_STATE_FAILED", input.timeoutMs);
}

type SubmissionPlan = Pick<PlannedApplication, "applicationId" | "agentId"> & {
	attempted(): boolean;
	beforeSubmit(): void;
	recordExisting(): void;
};

export function createAcceptanceApplication(input: Browser & Scope & {
	ownedHeaders: Headers; relayKey: string; description: string; planned?: SubmissionPlan;
}) {
	const { name, description, relayKey, templateId, ownerId, ownedHeaders, request, cancellation, planned } = input;
	if (!templates.has(templateId) || !validId(name) || !validId(ownerId) || !relayKey)
		return fail("ACCEPTANCE_AGENT_INPUT_INVALID");
	const headers = { ...ownedHeaders, "idempotency-key": name };

	let approvedModel: AcceptanceDefaultModel | undefined;
	async function waitForApproval(value: unknown, expected?: AcceptanceDefaultModel) {
		const original = application(value, input);
		if (planned && (original.id !== planned.applicationId || original.agentId !== planned.agentId))
			fail("ACCEPTANCE_APPLICATION_SUBJECT_MISMATCH");
		const approved = (status: unknown) => {
			switch (status) {
				case "pending_approval": return false;
				case "rejected": return fail("ACCEPTANCE_APPLICATION_REJECTED");
				case "withdrawn": return fail("ACCEPTANCE_APPLICATION_WITHDRAWN");
				default: return true;
			}
		};
		const ready = approved(original.status);
		const modelError = "ACCEPTANCE_APPLICATION_MODEL_MISMATCH";
		const originalModel = planned ? defaultModel(original.configuration, modelError) : undefined;
		if (expected && !isDeepStrictEqual(originalModel, expected)) fail(modelError);
		if (!ready) {
			await poll(input, `/api/v2/agent-applications/${encodeURIComponent(original.id)}`, read => {
				if (read.status === 401 || read.status === 403 || read.status === 404)
					fail("ACCEPTANCE_APPLICATION_UNAVAILABLE");
				if (read.status !== 200) fail("ACCEPTANCE_APPLICATION_APPROVAL_UNKNOWN");
				const current = application(read.json, input);
				if (current.id !== original.id || current.agentId !== original.agentId)
					fail("ACCEPTANCE_APPLICATION_SUBJECT_MISMATCH");
				const ready = approved(current.status);
				if (originalModel && !isDeepStrictEqual(defaultModel(current.configuration, modelError), originalModel)) fail(modelError);
				return ready;
			}, "ACCEPTANCE_APPLICATION_PENDING_APPROVAL", "ACCEPTANCE_APPLICATION_APPROVAL_UNKNOWN");
		}
		approvedModel = originalModel;
		return original.agentId;
	}
	async function recoverAgent(original: SubmissionPlan) {
		let response: Awaited<ReturnType<Request>>;
		try {
			response = await cancellation.untilCancelled(() => request(
				"GET", `/api/v2/agent-applications/${encodeURIComponent(original.applicationId)}`,
				{ headers: input.authenticatedHeaders, signal: cancellation.signal, timeoutMs: 60_000 },
			));
		} catch {
			cancellation.signal.throwIfAborted();
			return fail("ACCEPTANCE_APPLICATION_APPROVAL_UNKNOWN");
		}
		cancellation.signal.throwIfAborted();
		if (response.status === 404) {
			if (original.attempted()) fail("ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN");
			return undefined;
		}
		if (response.status === 401 || response.status === 403) fail("ACCEPTANCE_APPLICATION_UNAVAILABLE");
		if (response.status !== 200) fail("ACCEPTANCE_APPLICATION_APPROVAL_UNKNOWN");
		original.recordExisting();
		return waitForApproval(response.json);
	}
	let submitted = false;
	return {
		agentName: name,
		idempotencyKey: name,
		waitForApproval,
		recoverAgent: planned && (() => recoverAgent(planned)),
		readApprovedModel: planned && (() => approvedModel ?? fail("ACCEPTANCE_APPLICATION_MODEL_MISMATCH")),
		async createAgent(modelConfiguration: AcceptanceModelChoice) {
			cancellation.signal.throwIfAborted();
			if (submitted) fail("ACCEPTANCE_APPLICATION_ALREADY_ATTEMPTED");
			let expected: AcceptanceDefaultModel | undefined;
			if (planned) {
				const option = modelConfiguration.options.find(option => option.optionId === modelConfiguration.defaultOptionId);
				const reasoningLevel = modelConfiguration.defaultReasoningLevel;
				if (!option || !reasoningLevel || !option.reasoningLevels.includes(reasoningLevel))
					fail("ACCEPTANCE_APPLICATION_MODEL_MISMATCH");
				expected = { optionId: option.optionId, modelId: option.modelId, reasoningLevel };
			}
			planned?.beforeSubmit();
			submitted = true;
			let response: Awaited<ReturnType<Request>>;
			try {
				response = await cancellation.request("POST", () => request("POST", "/api/v2/agent-applications", {
					headers, timeoutMs: 190_000,
					body: { schemaVersion: 2, name, description, source: { kind: "standard", templateId },
						coOwnerIds: [], availability: [], modelConfiguration, environment: [], secrets: [], defaultRelayKey: relayKey },
				}));
			} catch {
				cancellation.signal.throwIfAborted();
				return fail("ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN");
			}
			cancellation.signal.throwIfAborted();
			if (response.status !== 201) {
				if (response.status >= 400 && response.status < 500) fail("ACCEPTANCE_APPLICATION_SUBMIT_REJECTED");
				return fail("ACCEPTANCE_APPLICATION_SUBMIT_UNKNOWN");
			}
			return waitForApproval(response.json, expected);
		},
		waitAgentReady: (agentId: string) => waitAcceptanceAgentReady({ ...input, agentId }),
	};
}

export function createAcceptanceTemplateAgent(input: Browser & {
	environment: string; templateId: string; stamp: string; ownerId: string; ownedHeaders: Headers; relayKey: string;
}) {
	const { environment, templateId, stamp } = input;
	if (!/^[a-z][a-z0-9-]{0,30}$/u.test(environment) || !/^\d{8}T\d{6}Z$/u.test(stamp))
		return fail("ACCEPTANCE_AGENT_INPUT_INVALID");
	return createAcceptanceApplication({ ...input, name: `acceptance-${environment}-${templateId}-${stamp}`,
		description: `agent-infra ${environment} acceptance ${stamp}` });
}
