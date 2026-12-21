import { createHash, randomUUID } from "node:crypto";
import { acceptanceP3FailureMessage } from "./acceptance-p3-applications.ts";
import { knownFeatureFailure } from "./acceptance-features-protocol.ts";
import protocol from "../../packages/contracts/artifacts/openapi/pilot-browser.v2.openapi.json" with { type: "json" };
import { closeAcceptanceBrowsers, releaseAcceptanceResources, withAcceptanceCredential,
	type AcceptanceCancellation } from "./acceptance-lifecycle.ts";
import { stopAcceptanceRunAgents, type StoppedAcceptanceAgent, type TemplateAcceptanceReceipt } from "./acceptance-session.ts";
import type { AcceptanceSseDiagnostics } from "./acceptance-session-stream.ts";
import { oidcAcceptanceTransport, type signInEmployee } from "./oidc-acceptance.ts";

const standardTemplates = ["codex", "claude", "opencode", "pi"] as const;
type Template = typeof standardTemplates[number];
type Feature = "files" | "skills";
type User = { name: string; userId: string };
type Login<Owner extends User> = { mode: "compatibility"; user: Owner } |
	{ mode: "oidc"; user: Owner & Awaited<ReturnType<typeof signInEmployee>> };
type Headers = Readonly<Record<PropertyKey, unknown>>;
type Method = "GET" | "POST" | "PUT" | "DELETE";
type Response = { status: number; json?: unknown; code?: string };
type Request = (method: Method, path: string,
	options: { headers: Headers; body?: object; signal?: AbortSignal }) => Promise<Response>;
type BrowserReceipt = {
	stage: string; passed?: boolean; resumed?: boolean; seconds?: number; error?: string;
	createStatus?: number; submitStatus?: number; replySeconds?: number;
};
type BrowserInput = Pick<TemplateAcceptanceReceipt, "passed" | "agentId"> & { browser?: BrowserReceipt };
type PublicTemplate = Omit<TemplateAcceptanceReceipt, "agentId"> & { agentId?: never; browser?: BrowserReceipt };
type Limits = { revision: number; expires: string; action: "kept" | "renewed" | "created" };
type FeatureReceipt = BrowserReceipt & {
	limits?: Record<"deployment" | "agent" | "channel", Limits>;
	publishSeconds?: number; version?: { state: string; provider: string }; syncedSeconds?: number;
	targetPath?: string; agentReadySeconds?: number; sessionReadySeconds?: number;
	completedSeconds?: number; replyMatched?: boolean; sse?: AcceptanceSseDiagnostics;
};
type JourneyInput<Owner extends User> = {
	owner: Owner; token: string; relayKey: string; stamp: string; cancellation: AcceptanceCancellation;
};
type FeatureSteps<Owner extends User> = {
	ensureAgent(input: JourneyInput<Owner>): Promise<string>;
	files?(input: JourneyInput<Owner> & { agentId: string }): Promise<FeatureReceipt>;
	skills?(input: JourneyInput<Owner> & { agentId: string }): Promise<FeatureReceipt>;
};
type Closeable = { close(): Promise<unknown> };
type Desktop = Closeable & { recordRecovery(stamp: string, expiresAt: string): void | Promise<void> };
type Options<Owner extends User> = {
	env: string; origin: string; boundOwnerId?: string; relayKey: string;
	templates?: readonly Template[]; features?: readonly Feature[];
	browser?: boolean; keepAgents?: boolean; stopAgents?: boolean;
	cancellation: AcceptanceCancellation;
	loginOwner(cancellation: AcceptanceCancellation): Promise<Login<Owner>>;
	authenticatedHeaders(user: Owner): Headers;
	ownedHeaders(user: Owner): Headers;
	request: Request;
	/** The authenticated release transport remains available after cancellation. */
	releaseRequest: Request;
	/** Steps return the public fields provided by the acceptance modules and use the shared cancellation. */
	templateJourney?(template: Template, input: JourneyInput<Owner>): Promise<TemplateAcceptanceReceipt>;
	browserJourneys?(templates: Record<string, BrowserInput>, owner: Owner, cancellation: AcceptanceCancellation): Promise<void>;
	featureJourneys?: FeatureSteps<Owner>;
	loginBrowsers: readonly Closeable[];
	desktop?: Desktop;
	now?: () => number;
};

export type AcceptanceRunReceipt = {
	schemaVersion: 1; kind: "agent-infra-acceptance"; env: string; origin: string;
	startedAt: string; finishedAt?: string; passed?: boolean; error?: string;
	subjectCount: 0 | 1; primarySubjectVerified: boolean; humanOwnerVerified: boolean;
	users?: { owner: string; boundInDeploymentIdentities: boolean };
	readiness?: Record<string, string>;
	personalRelayKey?: "installed" | "existing";
	recovery?: { stamp: string; credentialExpiresAt: string };
	templates: Record<string, PublicTemplate>;
	features?: Partial<Record<Feature, FeatureReceipt>>;
	featureAgent?: string; apiCredentialRevoked?: boolean;
	stoppedAgents?: StoppedAcceptanceAgent[]; desktopCleanupFailed?: boolean; cleanupError?: string;
};

const cleanupErrors = new Set([
	"ACCEPTANCE_AGENT_CLEANUP_PENDING", "ACCEPTANCE_AGENT_CLEANUP_FAILED",
	"ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED", "ACCEPTANCE_DESKTOP_CLEANUP_FAILED",
]);
const scopes = ["agent:create", "agent:read", "agent:use", "agent:manage"] as const;
const codes = new Set<string>(protocol.components.schemas.PilotProtocolErrorV1.anyOf.flatMap(variant => variant.properties.code.enum));
const readinessStates = new Set(["ready", "unregistered", "unverified", "failed", "disabled", "stale", "unavailable", "pending"]);
const record = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);
const digestReference = (value: string | undefined) => value && /^[a-f0-9]{16}$/u.test(value) ? value : undefined;
const http = (status: number) => Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
const knownCode = (code: string | undefined) => code && codes.has(code) ? ` ${code}` : "";
class RunFailure extends Error {}
const fail = (message: string): never => { throw new RunFailure(message); };

function readiness(value: unknown, templates: readonly Template[], features: readonly Feature[]) {
	const source = record(value)?.templates;
	if (!Array.isArray(source)) return fail("ACCEPTANCE_DEPLOYMENT_CONFIGURATION_INVALID");
	return Object.fromEntries([...new Set([...templates, ...(features.length ? ["codex" as const] : [])])].map(template => {
		const rows = source.map(record).filter(row => row?.templateId === template);
		if (rows.length > 1) fail("ACCEPTANCE_DEPLOYMENT_CONFIGURATION_INVALID");
		const state = record(rows[0]?.readiness)?.state;
		return [template, typeof state === "string" && readinessStates.has(state) ? state : "missing"];
	}));
}

function browserReceipt({ stage, passed, resumed, error, seconds, createStatus, submitStatus, replySeconds }: BrowserReceipt) {
	return { stage, passed, ...(resumed === true && { resumed }), error, seconds, createStatus, submitStatus, replySeconds };
}

function sseReceipt(value: TemplateAcceptanceReceipt["sse"]) {
	if (!value) return undefined;
	const { status, executionId, startedAt, sentAt, deadlineAt, endedAt, outcome, confirmedCursor,
		cursorKind, reconnects, reconnectLimit, reloads, attempts, frames } = value;
	return { status, executionId, startedAt, sentAt, deadlineAt, endedAt, outcome, confirmedCursor,
		cursorKind, reconnects, reconnectLimit, reloads,
		attempts: attempts.map(({ startedAt, cursor, status, traceId, requestId, endedAt, outcome, causeCode }) =>
			({ startedAt, cursor, status, traceId, requestId, endedAt, outcome, causeCode })),
		frames: frames.map(({ receivedAt, type }) => ({ receivedAt, type })),
		...("terminal" in value && { terminal: value.terminal, completedSeconds: value.completedSeconds,
			firstDeltaSeconds: value.firstDeltaSeconds, textDeltas: value.textDeltas }),
	};
}

function templateReceipt(value: TemplateAcceptanceReceipt): PublicTemplate {
	const { stage, passed, resumed, seconds, error, model, agent, agentReadySeconds, conversation, sessionReadySeconds, sse, replyMatched } = value;
	return { stage, passed, ...(resumed === true && { resumed }), seconds, error, agent: digestReference(agent), agentReadySeconds,
		conversation: digestReference(conversation), sessionReadySeconds,
		sse: sseReceipt(sse), replyMatched,
		model: model && { endpointId: model.endpointId, modelId: model.modelId, reasoningLevel: model.reasoningLevel } };
}

function featureReceipt(value: FeatureReceipt): FeatureReceipt {
	const { stage, passed, resumed, seconds, error, limits, publishSeconds, version, syncedSeconds, targetPath, agentReadySeconds,
		sessionReadySeconds, completedSeconds, replyMatched, sse } = value;
	const limit = ({ revision, expires, action }: Limits) => ({ revision, expires, action });
	return { stage, passed, ...(resumed === true && { resumed }), seconds, error, publishSeconds, syncedSeconds, targetPath, agentReadySeconds, sessionReadySeconds,
		completedSeconds, replyMatched, sse: sseReceipt(sse),
		limits: limits && { deployment: limit(limits.deployment), agent: limit(limits.agent), channel: limit(limits.channel) },
		version: version && { state: version.state, provider: version.provider } };
}

function admittedCredential(value: unknown, expiresAt: string) {
	const body = record(value);
	const metadata = record(body?.metadata);
	if (!id(metadata?.credentialId)) return fail("ACCEPTANCE_CREDENTIAL_METADATA_INVALID");
	const granted = metadata.scopes;
	const matchedScope = Array.isArray(granted) && granted.length === scopes.length && scopes.every(scope => granted.includes(scope));
	const expires = metadata.expiresAt;
	const token = body?.credential;
	return {
		credentialId: metadata.credentialId,
		token: matchedScope && typeof expires === "string" && Date.parse(expires) === Date.parse(expiresAt) &&
			metadata.revokedAt === null && body?.replayed === false &&
			typeof token === "string" && /^papi_[A-Za-z0-9_-]{43}$/u.test(token) ? token : undefined,
	};
}

/** Explicit stop covers the installed environment's older acceptance Agents, without a run stamp. */
async function stopEnvironmentAgents(owner: User, prefix: string, request: Request, authenticated: Headers, owned: Headers) {
	const results: StoppedAcceptanceAgent[] = [];
	const listed = new Set<string>();
	const cursors = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await request("GET", `/api/v2/agents?scope=owner${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			{ headers: authenticated });
		if (page.status !== 200) fail(`agent list returned ${http(page.status) || "unknown"}`);
		const body = record(page.json);
		const items = body?.items;
		if (!Array.isArray(items)) return fail("ACCEPTANCE_AGENT_LIST_INVALID");
		for (const item of items) {
			const agent = record(item);
			const agentId = agent?.agentId;
			const owners = record(agent?.configuration)?.owners;
			if (!id(agentId) || listed.has(agentId) || typeof agent?.name !== "string" || !agent.name.startsWith(prefix) ||
				!Array.isArray(owners) || owners.length !== 1 || record(owners[0])?.userId !== owner.userId ||
				agent.managementStatus !== "available") continue;
			listed.add(agentId);
			const result = await request("POST", `/api/v2/agents/${encodeURIComponent(agentId)}/lifecycle`, {
				headers: { ...owned, "idempotency-key": randomUUID() }, body: { schemaVersion: 1, command: "stop" },
			});
			results.push({ agent: digest(agentId), status: http(result.status) });
		}
		const next = body?.nextCursor;
		if (next && (typeof next !== "string" || cursors.has(next))) fail("ACCEPTANCE_AGENT_LIST_INVALID");
		cursor = typeof next === "string" && next ? next : undefined;
		if (cursor) cursors.add(cursor);
	} while (cursor);
	return results;
}

/** Run the existing acceptance checks and return one receipt without exposing credential material. */
export async function runAcceptance<Owner extends User>({
	env, origin, boundOwnerId, relayKey, templates = standardTemplates, features = [], browser = false, keepAgents = false,
	stopAgents = false, cancellation, loginOwner, request, releaseRequest, authenticatedHeaders, ownedHeaders,
	templateJourney, browserJourneys, featureJourneys, loginBrowsers, desktop, now = Date.now,
}: Options<Owner>): Promise<AcceptanceRunReceipt> {
	const url = URL.parse(origin);
	if (!/^[a-z][a-z0-9-]{0,30}$/u.test(env) || url?.protocol !== "https:" || url.origin !== origin)
		return fail("ACCEPTANCE_TARGET_INVALID");
	const startedAt = new Date(now()).toISOString();
	const stamp = startedAt.replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
	const prefix = `acceptance-${env}-`;
	const receipt: AcceptanceRunReceipt = {
		schemaVersion: 1, kind: "agent-infra-acceptance", env, origin, startedAt,
		subjectCount: 0, primarySubjectVerified: false, humanOwnerVerified: false, templates: {},
	};
	const selected = [...new Set(templates)];
	const featureSet = new Set(features);
	const browserInputs: Record<string, BrowserInput> = {};
	let featureAgent: string | undefined;
	let featureStarted = false;
	const call: Request = async (method, path, options) => {
		try {
			const result = method === "GET" ? await cancellation.untilCancelled(() =>
				request(method, path, { ...options, signal: cancellation.signal }))
				: await cancellation.request(method, () => request(method, path, options));
			if (method === "GET") cancellation.signal.throwIfAborted();
			return result;
		} catch {
			cancellation.signal.throwIfAborted();
			return fail("ACCEPTANCE_REQUEST_FAILED");
		}
	};
	try {
		if (selected.some(template => !standardTemplates.includes(template)) ||
			features.some(feature => feature !== "files" && feature !== "skills") ||
			(!stopAgents && !selected.length && !features.length) || (browser && !selected.length))
			fail("ACCEPTANCE_SELECTION_INVALID");
		if (typeof relayKey !== "string" || !/^[\x21-\x7e]{16,8192}$/u.test(relayKey))
			fail("AGENT_INFRA_RELAY_KEY is not a relay key");
		if (!stopAgents && ((selected.length && !templateJourney) || (browser && !browserJourneys) ||
			(features.length && !featureJourneys) || (featureSet.has("files") && !featureJourneys?.files) ||
			(featureSet.has("skills") && !featureJourneys?.skills))) fail("ACCEPTANCE_JOURNEY_UNAVAILABLE");
		cancellation.signal.throwIfAborted();
		const login = await loginOwner(cancellation);
		cancellation.signal.throwIfAborted();
		const owner = login?.user;
		if (owner?.name !== "owner" || !id(owner.userId)) fail("ACCEPTANCE_OWNER_REQUIRED");
		if (login.mode === "oidc") {
			try { oidcAcceptanceTransport(origin).authenticatedHeaders(login.user); }
			catch { fail("ACCEPTANCE_OWNER_OIDC_UNVERIFIED"); }
		} else if (login.mode !== "compatibility") fail("ACCEPTANCE_OWNER_REQUIRED");
		receipt.humanOwnerVerified = login.mode === "oidc";
		receipt.users = { owner: digest(owner.userId), boundInDeploymentIdentities: owner.userId === boundOwnerId };
		if (!receipt.users.boundInDeploymentIdentities) fail("deployment-identities.json does not bind the Owner");
		receipt.subjectCount = 1;
		receipt.primarySubjectVerified = true;
		const auth = authenticatedHeaders(owner);
		const owned = ownedHeaders(owner);
		if (stopAgents) {
			receipt.stoppedAgents = await stopEnvironmentAgents(owner, prefix, call, auth, owned);
		} else {
			const config = await call("GET", "/api/v2/deployment/configuration", { headers: auth });
			if (config.status !== 200) fail(`deployment configuration returned ${http(config.status) || "unknown"}`);
			receipt.readiness = readiness(config.json, selected, features);
			if (Object.values(receipt.readiness).some(state => state !== "ready"))
				fail(`templates not ready: ${JSON.stringify(receipt.readiness)}`);
			const state = await call("GET", "/api/v2/me/relay-key", { headers: auth });
			if (state.status !== 200) fail(`relay key read returned ${http(state.status) || "unknown"}`);
			const isSet = record(state.json)?.isSet;
			if (isSet !== true && isSet !== false) fail("ACCEPTANCE_RELAY_KEY_STATE_UNKNOWN");
			if (isSet === false) {
				const installed = await call("PUT", "/api/v2/me/relay-key", { headers: owned, body: { expectedVersion: null, keyValue: relayKey } });
				cancellation.signal.throwIfAborted();
				if (installed.status !== 200 || record(installed.json)?.isSet !== true)
					fail(`relay key install returned ${http(installed.status) || "unknown"}${knownCode(installed.code)}`);
			}
			receipt.personalRelayKey = isSet ? "existing" : "installed";
			const expiresAt = new Date(now() + 6 * 3_600_000).toISOString();
			if (desktop) {
				receipt.recovery = { stamp, credentialExpiresAt: expiresAt };
				await desktop.recordRecovery(stamp, expiresAt);
			}
			let browserStep: Promise<void> | undefined;
			await withAcceptanceCredential({
				cancellation,
				issue: async () => {
					const response = await call("POST", "/api/v2/me/api-credentials", {
						headers: { ...owned, "idempotency-key": randomUUID() }, body: { scopes: [...scopes], expiresAt },
					});
					if (response.status !== 201) fail(`API credential issue returned ${http(response.status) || "unknown"}`);
					return admittedCredential(response.json, expiresAt);
				},
				exercise: async ({ token }) => {
					if (!token) return fail("ACCEPTANCE_CREDENTIAL_ISSUE_INVALID");
					const input = { owner, token, relayKey, stamp, cancellation };
					for (const template of selected) {
						cancellation.signal.throwIfAborted();
						const result = await templateJourney!(template, input);
						cancellation.signal.throwIfAborted();
						if (browser) browserInputs[template] = { agentId: result.agentId, passed: result.passed };
						receipt.templates[template] = templateReceipt(result);
					}
					if (browser) {
						browserStep = browserJourneys!(browserInputs, owner, cancellation);
						await browserStep;
						cancellation.signal.throwIfAborted();
						for (const template of selected) {
							const result = browserInputs[template]?.browser;
							if (result) receipt.templates[template]!.browser = browserReceipt(result);
						}
					}
					if (!features.length) return;
					cancellation.signal.throwIfAborted();
					receipt.features = {};
					featureStarted = true;
					const agentId = await featureJourneys!.ensureAgent(input).catch(error => {
						receipt.error ??= knownFeatureFailure(error);
						throw error;
					});
					if (!id(agentId)) return fail("ACCEPTANCE_FEATURE_AGENT_INVALID");
					featureAgent = agentId;
					cancellation.signal.throwIfAborted();
					receipt.featureAgent = digest(agentId);
					for (const feature of ["files", "skills"] as const) {
						if (!featureSet.has(feature)) continue;
						cancellation.signal.throwIfAborted();
						const result = await featureJourneys![feature]!({ ...input, agentId });
						cancellation.signal.throwIfAborted();
						receipt.features[feature] = featureReceipt(result);
					}
				},
				release: async ({ credentialId, token }) => {
					// The cancellation race can end exercise while the browser is still closing.
					if (browserStep) await Promise.allSettled([browserStep]);
					const cleanup = token && !keepAgents ? async () => {
						const results = await stopAcceptanceRunAgents({ owner,
							scope: { prefix, suffix: `-${stamp}`, feature: featureAgent ? { name: `${prefix}features`, agentId: featureAgent } : undefined },
							request: async (method, path, options) => {
								const result = await releaseRequest(method, path, options);
								return { ...result, status: http(result.status) };
							},
							authenticatedHeaders: auth, ownedHeaders: owned });
						if (featureStarted && !featureAgent) receipt.error ??= "ACCEPTANCE_AGENT_CLEANUP_PENDING";
						return results;
					} : undefined;
					try {
						await releaseAcceptanceResources({
							receipt,
							revoke: async () => (await releaseRequest("DELETE", `/api/v2/me/api-credentials/${encodeURIComponent(credentialId)}`,
								{ headers: { ...owned, "idempotency-key": randomUUID() } })).status === 200,
							stop: cleanup,
						});
					} catch {
						if (receipt.apiCredentialRevoked !== true) receipt.error = "ACCEPTANCE_CREDENTIAL_REVOCATION_FAILED";
					}
				},
			});
		}
	} catch (error) {
		receipt.error ??= cancellation.signal.aborted ? "ACCEPTANCE_CANCELLED"
			: error instanceof RunFailure ? error.message : acceptanceP3FailureMessage(error) ?? "ACCEPTANCE_RUN_FAILED";
	} finally {
		await cancellation.settleWrites();
		await closeAcceptanceBrowsers(loginBrowsers, desktop, receipt);
		if (cancellation.signal.aborted) {
			if (receipt.error && cleanupErrors.has(receipt.error)) receipt.cleanupError = receipt.error;
			receipt.error = "ACCEPTANCE_CANCELLED";
		}
		receipt.finishedAt = new Date(now()).toISOString();
		receipt.passed = receipt.error === undefined && (stopAgents
			? (receipt.stoppedAgents ?? []).every(entry => "status" in entry && entry.status === 202)
			: receipt.readiness !== undefined && selected.every(template => receipt.templates[template]?.passed === true &&
				(!browser || receipt.templates[template]?.browser?.passed === true)) &&
				features.every(feature => receipt.features?.[feature]?.passed === true));
	}
	return receipt;
}
