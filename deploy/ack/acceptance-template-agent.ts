import { setTimeout as delay } from "node:timers/promises";
import protocol from "../../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json" with { type: "json" };
import type { AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import type { createAcceptanceSessionFlow } from "./acceptance-session.ts";

type Request = Parameters<typeof createAcceptanceSessionFlow>[0]["request"];
type Journey = Parameters<ReturnType<typeof createAcceptanceSessionFlow>["runTemplateJourney"]>[1];
type ModelChoice = Parameters<Journey["createAgent"]>[0];
type Runtime = { request: Request; cancellation: AcceptanceCancellation; now?: () => number; sleep?: (ms: number) => Promise<unknown> };

const templates = new Set(["codex", "claude", "opencode", "pi"]);
const createBudget = 300_000;
const createTimeout = 190_000;
const createInterval = 5_000;
const stateBudget = 900_000;
const stateRequestTimeout = 60_000;
const stateInterval = 2_000;
const createRejected = "ACCEPTANCE_TEMPLATE_AGENT_CREATE_REJECTED";
const createUnknown = "ACCEPTANCE_TEMPLATE_AGENT_CREATE_UNKNOWN";
const invalidState = "ACCEPTANCE_AGENT_STATE_INVALID";
const stateTimeout = "ACCEPTANCE_AGENT_STATE_TIMEOUT";
const stateFailed = "ACCEPTANCE_AGENT_STATE_FAILED";
const stateSchema = protocol.components.schemas.AgentApiStateResponseV1.properties;
const statuses: readonly unknown[] = stateSchema.status.enum;
const availabilities: unknown[] = stateSchema.serviceAvailability.anyOf.flatMap(value => "enum" in value ? value.enum : []);

function validAgentId(value: unknown): value is string {
	return typeof value === "string" && Boolean(value) && value.isWellFormed() && !/[\x00-\x20\x7f]/u.test(value);
}

function authorization(token: string) {
	if (typeof token !== "string" || !/^[\x21-\x7e]+$/u.test(token)) throw new Error("ACCEPTANCE_AGENT_INPUT_INVALID");
	return { authorization: `Bearer ${token}` };
}

async function readUntilDeadline(read: () => ReturnType<Request>, cancellation: AcceptanceCancellation, budget: AbortSignal) {
	const expired = Promise.withResolvers<undefined>();
	const expire = () => expired.resolve(undefined);
	budget.addEventListener("abort", expire, { once: true });
	try {
		if (budget.aborted) return undefined;
		return await cancellation.untilCancelled(() => Promise.race([read(), expired.promise]));
	} finally { budget.removeEventListener("abort", expire); }
}

/** Read the selected Agent's state with the same readiness boundary used by the feature journey. */
export async function waitAcceptanceAgentReady({
	request, cancellation, agentId, token, now = Date.now, sleep = delay, timeoutMs = stateBudget,
}: Runtime & { agentId: string; token: string; timeoutMs?: number }): Promise<void> {
	cancellation.signal.throwIfAborted();
	if (!validAgentId(agentId) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > stateBudget) throw new Error(invalidState);
	const headers = authorization(token);
	const path = `/api/v2/agents/${encodeURIComponent(agentId)}/state`;
	const deadline = now() + timeoutMs;
	const budget = AbortSignal.timeout(timeoutMs);
	const signal = AbortSignal.any([budget, cancellation.signal]);
	function remaining() {
		cancellation.signal.throwIfAborted();
		const time = deadline - now();
		if (time <= 0 || budget.aborted) throw new Error(stateTimeout);
		return time;
	}
	for (;;) {
		const readTimeout = Math.min(stateRequestTimeout, remaining());
		let response: Awaited<ReturnType<Request>> | undefined;
		try {
			response = await readUntilDeadline(() => request("GET", path, { headers, timeoutMs: readTimeout, signal }), cancellation, budget);
		} catch {
			remaining();
			throw new Error(stateFailed);
		}
		const left = remaining();
		if (response?.status !== 200) throw new Error(stateFailed);
		const state = response.json as { agentId?: unknown; status?: unknown; serviceAvailability?: unknown } | undefined;
		if (state?.agentId !== agentId || !statuses.includes(state.status) ||
			(state.serviceAvailability !== null && !availabilities.includes(state.serviceAvailability))) throw new Error(invalidState);
		if (state.status === "available" && state.serviceAvailability === "ready") return;
		if (state.status === "creation_failed") throw new Error("ACCEPTANCE_AGENT_CREATION_FAILED");
		if (state.status === "disabled") throw new Error("ACCEPTANCE_AGENT_DISABLED");
		await cancellation.untilCancelled(() => sleep(Math.min(stateInterval, left)));
	}
}

/** The callbacks supply only provisioning and readiness to the App's existing template session flow. */
export function createAcceptanceTemplateAgent({
	environment, templateId, stamp, token, relayKey, request, cancellation, now = Date.now, sleep = delay,
}: Runtime & { environment: string; templateId: string; stamp: string; token: string; relayKey: string }) {
	if (!/^[a-z][a-z0-9-]{0,30}$/u.test(environment) || !templates.has(templateId) || !/^\d{8}T\d{6}Z$/u.test(stamp) ||
		typeof relayKey !== "string" || !relayKey) throw new Error("ACCEPTANCE_AGENT_INPUT_INVALID");
	const name = `acceptance-${environment}-${templateId}-${stamp}`;
	const headers = { ...authorization(token), "idempotency-key": name };
	let creationStarted = false;
	return {
		async createAgent(modelConfiguration: ModelChoice) {
			cancellation.signal.throwIfAborted();
			if (creationStarted) throw new Error(createUnknown);
			creationStarted = true;
			const body = {
				schemaVersion: 3, name, description: `agent-infra ${environment} acceptance ${stamp}`,
				source: { kind: "standard", templateId }, coOwnerIds: [], availability: [],
				modelConfiguration: structuredClone(modelConfiguration), environment: [], secrets: [], defaultRelayKey: relayKey,
			};
			const deadline = now() + createBudget;
			while (now() < deadline) {
				let response: Awaited<ReturnType<Request>>;
				try {
					response = await cancellation.request("POST", () => request("POST", "/api/v2/agents", { headers, body, timeoutMs: createTimeout }));
				} catch {
					cancellation.signal.throwIfAborted();
					throw new Error(createUnknown);
				}
				cancellation.signal.throwIfAborted();
				if (response?.status === 200 || response?.status === 201) {
					const agentId = (response.json as { agentId?: unknown } | undefined)?.agentId;
					if (validAgentId(agentId)) return agentId;
					throw new Error(createUnknown);
				}
				if (response?.status !== 503 && response?.status !== 504) throw new Error(createRejected);
				const left = deadline - now();
				if (left <= 0) break;
				await cancellation.untilCancelled(() => sleep(Math.min(createInterval, left)));
			}
			throw new Error("ACCEPTANCE_TEMPLATE_AGENT_CREATE_TIMEOUT");
		},
		waitAgentReady: (agentId: string) => waitAcceptanceAgentReady({ request, cancellation, now, sleep, agentId, token }),
	};
}
