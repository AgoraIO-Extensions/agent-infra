import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pickAcceptanceCandidate } from "./acceptance-session.ts";
import { runFilesJourney, runSkillsJourney } from "./acceptance-features-journeys.ts";
import { bindingsPath, encode, featureFailureMessage, opaque, positive, record, reject, responseError,
	type FeatureOperations, type FeatureOptions, type FeatureOwner, type Method, type RequestOptions } from "./acceptance-features-protocol.ts";

function ownedFeatureAgent(value: unknown, user: FeatureOwner, name: string) {
	const agent = record(value);
	const configuration = record(agent?.configuration);
	const source = record(agent?.source);
	const owners = configuration?.owners;
	const availability = configuration?.availability;
	if (agent?.schemaVersion !== 2 || agent.name !== name || !opaque(agent.agentId) ||
		typeof agent.managementStatus !== "string" || source?.kind !== "standard" || source.templateId !== "codex" ||
		!Array.isArray(owners) || owners.length !== 1 || record(owners[0])?.userId !== user.userId ||
		!Array.isArray(availability) || availability.length !== 0)
		return reject("ACCEPTANCE_FEATURE_AGENT_OWNERSHIP_MISMATCH");
	return { agentId: agent.agentId, managementStatus: agent.managementStatus };
}

function models(value: unknown) {
	const rows = record(value)?.candidates;
	if (!Array.isArray(rows)) return reject("ACCEPTANCE_MODEL_CANDIDATES_INVALID");
	return rows.map((row: unknown) => {
		const model = record(row);
		if (typeof model?.endpointId !== "string" || typeof model.modelId !== "string" ||
			!Array.isArray(model.reasoningLevels) || !model.reasoningLevels.length ||
			!model.reasoningLevels.every(level => typeof level === "string")) return reject("ACCEPTANCE_MODEL_CANDIDATES_INVALID");
		return { endpointId: model.endpointId, modelId: model.modelId, reasoningLevels: model.reasoningLevels as string[] };
	});
}

/** Use the same Owner and cancellation boundary for Agent reuse, files and private Skill acceptance. */
export function createAcceptanceFeatures<User extends FeatureOwner>({
	environment, codex, request, authenticatedHeaders, ownedHeaders, session, cancellation, waitAgentReady, files,
	now = Date.now, sleep = delay, uuid = randomUUID,
}: FeatureOptions<User>) {
	if (!/^[a-z][a-z0-9-]{0,30}$/u.test(environment)) return reject("ACCEPTANCE_FEATURE_ENVIRONMENT_INVALID");
	const name = `acceptance-${environment}-features`;
	async function call(method: Method, path: string, options: RequestOptions) {
		try {
			const response = await (method === "GET"
				? cancellation.untilCancelled(() => request(method, path, { ...options, signal: cancellation.signal }))
				: cancellation.request(method, () => request(method, path, options)));
			cancellation.signal.throwIfAborted();
			return response;
		} catch {
			cancellation.signal.throwIfAborted();
			return reject("ACCEPTANCE_FEATURE_REQUEST_FAILED");
		}
	}
	const read: FeatureOperations<User>["read"] = (user, path) => call("GET", path, { headers: authenticatedHeaders(user) });
	const write: FeatureOperations<User>["write"] = (user, method, path, { headers, ...options }) =>
		call(method, path, { ...options, headers: { ...ownedHeaders(user), ...headers } });
	const ready = (agentId: string, token: string) => cancellation.untilCancelled(() => waitAgentReady(agentId, token));
	const wait = (ms: number) => cancellation.untilCancelled(() => sleep(ms));

	async function requireAgent(user: User, agentId: string) {
		if (!opaque(user.userId) || !opaque(agentId)) return reject("ACCEPTANCE_FEATURE_AGENT_OWNERSHIP_MISMATCH");
		const response = await read(user, `/api/v2/agents/${encode(agentId)}`);
		if (response.status !== 200) responseError("owner agent read", response);
		const selected = ownedFeatureAgent(response.json, user, name);
		if (selected.agentId !== agentId) return reject("ACCEPTANCE_FEATURE_AGENT_OWNERSHIP_MISMATCH");
		return selected;
	}

	async function currentVersion(user: User, agentId: string) {
		const response = await read(user, `/api/v2/agents/${encode(agentId)}/skills/current-version`);
		if (response.status !== 200) responseError("agent current version", response);
		const value = record(response.json);
		if (value?.agentId !== agentId || !opaque(value.agentVersion) || !positive(value.configurationRevision))
			return reject("ACCEPTANCE_FEATURE_AGENT_VERSION_MISMATCH");
		return { version: value.agentVersion, configurationRevision: value.configurationRevision };
	}

	async function bindingStatus(user: User, agentId: string, version: string) {
		const response = await read(user, bindingsPath(agentId, version));
		if (response.status !== 200) responseError("skill binding status", response);
		const value = record(response.json);
		if (value?.agentId !== agentId || value.agentVersion !== version ||
			!positive(value.configurationRevision) || !Array.isArray(value.bindings)) return reject("ACCEPTANCE_SKILL_BINDING_MISMATCH");
		return { entries: value.bindings as unknown[], configurationRevision: value.configurationRevision };
	}

	async function unbindSkills(user: User, agentId: string) {
		const current = await currentVersion(user, agentId);
		const bound = await bindingStatus(user, agentId, current.version);
		if (bound.configurationRevision !== current.configurationRevision) return reject("ACCEPTANCE_SKILL_BINDING_MISMATCH");
		if (!bound.entries.length) return;
		await requireAgent(user, agentId);
		const cleared = await write(user, "PUT", bindingsPath(agentId, current.version), { headers: { "idempotency-key": uuid() },
			body: { schemaVersion: 1, expectedConfigurationRevision: current.configurationRevision, bindings: [] } });
		if (![200, 201].includes(cleared.status)) responseError("skill unbind", cleared);
	}

	async function findAgent(user: User) {
		let cursor: string | null = null;
		let found: ReturnType<typeof ownedFeatureAgent> | undefined;
		const seen = new Set<string>();
		do {
			const response = await read(user, `/api/v2/agents${cursor ? `?cursor=${encode(cursor)}` : ""}`);
			if (response.status !== 200) responseError("agent list", response);
			const page = record(response.json);
			if (!Array.isArray(page?.items) || (page.nextCursor !== null && !opaque(page.nextCursor)))
				return reject("ACCEPTANCE_FEATURE_AGENT_LIST_INVALID");
			for (const agent of page.items) {
				if (record(agent)?.name !== name) continue;
				if (found) return reject("ACCEPTANCE_FEATURE_AGENT_AMBIGUOUS");
				found = ownedFeatureAgent(agent, user, name);
			}
			cursor = page.nextCursor;
			if (cursor && (seen.has(cursor) || seen.size >= 1000)) return reject("ACCEPTANCE_FEATURE_AGENT_LIST_INVALID");
			if (cursor) seen.add(cursor);
		} while (cursor);
		return found;
	}

	async function createAgent(user: User, token: string, relayKey: string) {
		const candidates = await write(user, "POST", "/api/v2/agent-applications/model-candidates", {
			body: { templateId: "codex", defaultRelayKey: relayKey },
		});
		if (candidates.status !== 200) responseError("model candidates", candidates);
		const choice = pickAcceptanceCandidate(models(candidates.json), codex.preferredModelId ?? "gpt-5.6-sol", codex.modelId);
		if (!choice) return reject("relay key offers no model for codex");
		const optionId = `${encode(choice.endpointId)}:${encode(choice.modelId)}`;
		const level = choice.reasoningLevels.includes(codex.reasoningLevel) ? codex.reasoningLevel : choice.reasoningLevels[0];
		const created = await call("POST", "/api/v2/agents", {
			headers: { authorization: `Bearer ${token}`, "idempotency-key": name }, timeoutMs: 190_000,
			body: { schemaVersion: 3, name, description: `agent-infra ${environment} feature acceptance (files, skills)`,
				source: { kind: "standard", templateId: "codex" }, coOwnerIds: [], availability: [],
				modelConfiguration: { options: [{ ...choice, optionId }], defaultOptionId: optionId, defaultReasoningLevel: level },
				environment: [], secrets: [], defaultRelayKey: relayKey },
		});
		if (![200, 201].includes(created.status)) responseError("feature agent creation", created);
		const agentId = record(created.json)?.agentId;
		if (!opaque(agentId)) return reject("ACCEPTANCE_FEATURE_AGENT_INVALID");
		await requireAgent(user, agentId);
		return agentId;
	}

	async function ensureFeatureAgent(user: User, token: string, relayKey: string) {
		try {
			if (!opaque(user.userId)) return reject("ACCEPTANCE_FEATURE_AGENT_OWNERSHIP_MISMATCH");
			const existing = await findAgent(user);
			const agentId = existing?.agentId ?? await createAgent(user, token, relayKey);
			if (existing) {
				await requireAgent(user, agentId);
				await unbindSkills(user, agentId);
				const current = await requireAgent(user, agentId);
				if (current.managementStatus === "stopped") {
					const started = await call("POST", `/api/v2/agents/${encode(agentId)}/commands`, {
						headers: { authorization: `Bearer ${token}`, "idempotency-key": uuid() },
						body: { schemaVersion: 1, command: "start" },
					});
					if (![200, 202].includes(started.status)) responseError("feature agent start", started);
				}
			}
			await ready(agentId, token);
			return agentId;
		} catch (error) {
			cancellation.signal.throwIfAborted();
			return reject(featureFailureMessage(error));
		}
	}

	const operations: FeatureOperations<User> = { read, write, requireAgent, currentVersion, bindingStatus, ready, wait,
		session, cancellation, files, now, uuid };
	return { ensureFeatureAgent,
		filesJourney: (agentId: string, user: User) => runFilesJourney(operations, agentId, user),
		skillsJourney: (agentId: string, user: User, token: string, stamp: string) => runSkillsJourney(operations, agentId, user, token, stamp),
	};
}
