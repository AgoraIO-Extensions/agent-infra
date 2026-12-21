import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import {
	createServer as createHttpsServer,
	request as httpsRequest,
} from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createExecutionGrantVerifier,
	createRuntimeExecutionGrantValidatorV4,
	createRuntimeExecutionGrantValidatorV6,
	createRuntimeExecutionGrantVerifierV2,
	createRuntimeExecutionKeyRecoveryValidatorV4,
	createWorkloadReadinessVerifierV1,
	FakeRuntimeDriver,
	FileRuntimeStore,
	fakeNativeCommandCapabilityId,
	fakeNativeCommandDirectoryRevision,
	RuntimeHost,
	registeredSessionPodToken,
} from "@agent-infra/agent-runtime";
import { connectionConsumerProfileFingerprintV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	RuntimeNativeCapabilityRequestV6Schema,
	type RuntimeOAuthConfigurationV1,
	RuntimeSubmitTurnRequestV4Schema,
	runtimeOperationDigestInputV6,
	runtimeOperationDigestV6,
	runtimeRequestSigningPayloadV4,
} from "@agent-infra/contracts/runtime";
import { runtimeOAuthConfigurationRevisionV1 } from "@agent-infra/contracts/runtime/oauth-installation-node";
import { paseoStdioCandidateIdentityV1 } from "@agent-infra/model-catalog";
import type {
	AgentConfigurationRecordV2,
	AgentManagementStateV1,
	ConversationDispatchClaimV1,
	ConversationDispatchStorePortV1,
	CurrentTaskApiUseGrantV1,
	CurrentTaskUserV1,
	TaskAuthorizationBoundaryV1,
	WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import {
	ConversationRuntimeHostError,
	createConversationDispatchUseCaseV1 as createProductionConversationDispatch,
	nativeCapabilityAdmissionRequestDigestV6,
	parseNativeCapabilityAdmissionRequestV6,
} from "@agent-infra/platform-core";
import { describe, expect, it, vi } from "vitest";
import { createConversationDispatchUseCaseV1 } from "../../../packages/platform-core/src/conversation-dispatch.js";
import { runtimeRequest } from "../../../packages/platform-core/src/conversation-dispatch-runtime.js";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.js";
import {
	createRuntimeHostApp,
	runtimeServiceVerifier,
} from "../../agent-runtime-host/src/app.js";
import { createRuntimeOAuthGrantVerifier } from "../../agent-runtime-host/src/runtime-oauth-grant.js";
import { createBrowserHandoffPageReader } from "./browser-handoff-page.js";
import { resolveApprovedConnectionConsumerTargetV1 } from "./conversation-deployment.js";
import {
	type ConversationDrainStageObservationV1,
	type ConversationLegacyControlRecoveryV2,
	type ConversationRuntimeOptionsV2,
	type ConversationRuntimeStateV2,
	createConversationRuntimeV2,
} from "./conversation-runtime.js";
import {
	workloadDesiredFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { previewCandidateAdoptionFixtureV1 } from "./preview-candidate-adoption.fixture.js";
import { sessionSandboxServiceTokenV1 } from "./session-workload-adapter.js";
import { sessionSandboxModelProjectionFixture } from "./test-support/session-sandbox-v4.js";
import { createWecomDeploymentCoordinatorV1 } from "./wecom-deployment.js";
import {
	createWorkloadReadinessAuthorizationV1,
	createWorkloadRuntimeProbeV1,
} from "./workload-deployment.js";

const keys = generateKeyPairSync("ed25519");
const verify = createRuntimeExecutionGrantVerifierV2(
	new Map([["signing", keys.publicKey]]),
);

const now = 1_800_000_000_000;
const stdioProviders = ["codex", "claude", "pi", "opencode"] as const;

it.each(stdioProviders)(
	"requires the originally admitted source for %s before acquiring a decision",
	async (stdioProvider) => {
		const time = Date.now();
		const fixture = await previewCandidateAdoptionFixtureV1({
			stdioProvider,
			time,
			validUntil: time + 60_000,
		});
		const admit = await fixture.apiAdmission();
		const request = {
			agentId: fixture.receipt.agentId,
			actorId: "tester",
			principalKind: "user",
			operation: "conversation.create",
		};
		const original = await admit(request);
		const candidate = original?.paseoStdioCandidate;
		try {
			expect(candidate?.sourceCommit).toBe("a".repeat(40));
		} finally {
			await original?.release();
		}
		if (!candidate) throw new Error("Missing admitted candidate");
		const message = { ...request, operation: "turn.submit" };
		for (const sourceCommit of [undefined, "0".repeat(40), "b".repeat(40)]) {
			await expect(
				admit({
					...message,
					session: {
						paseoStdioCandidate: { ...candidate, sourceCommit },
					},
				}),
			).rejects.toThrow("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
			expect(fixture.decisions).toHaveLength(0);
		}
		const resumed = await admit({
			...message,
			session: { paseoStdioCandidate: candidate },
		});
		try {
			expect(resumed?.paseoStdioCandidate).toEqual(candidate);
		} finally {
			await resumed?.release();
		}
		expect(fixture.decisions).toHaveLength(0);
	},
);

it.each(
	stdioProviders.flatMap((provider) =>
		(["dispatch", "renew"] as const).map(
			(operation) => [provider, operation] as const,
		),
	),
)(
	"settles the %s %s decision after authorization revocation without business send",
	async (stdioProvider, operation) => {
		const fixture = await previewCandidateAdoptionFixtureV1({ stdioProvider });
		const h = harness(1, undefined, {
			holdCandidateDecision: async ({ operation }) => {
				const owner = fixture.adoption.localOwner(operation);
				await fixture.adoption.acquire(owner);
				expect(() => fixture.retire()).toThrow();
				const authority = h.record();
				if (!authority) throw new Error("Missing original authority");
				authority.agent = { ...authority.agent, availability: [] };
				return Object.assign(
					(assertReleaseCurrent?: () => Promise<void>) =>
						fixture.adoption.release(owner, undefined, assertReleaseCurrent),
					{
						assertCurrent() {},
					},
				);
			},
		});
		try {
			const grant = await h.authorize();
			const result =
				operation === "dispatch"
					? h.runtime.runtimeHost.dispatch(h.request(grant))
					: h.runtime.runtimeHost.renewAuthorization!(h.events(grant));
			await expect(result).rejects.toMatchObject({
				code: "AUTHORIZATION_REVOKED",
				notSent: true,
			});
			expect(h.fetcher).toHaveBeenCalled();
			expect(
				h.fetcher.mock.calls.every(([url]) =>
					String(url).endsWith("/internal/runtime/v3/status"),
				),
			).toBe(true);
			expect(fixture.decisions).toHaveLength(0);
			expect(() => fixture.retire()).not.toThrow();
		} finally {
			await h.runtime.close();
		}
	},
);

it.each(
	stdioProviders.flatMap((provider) =>
		(["dispatch", "renew"] as const).map(
			(operation) => [provider, operation] as const,
		),
	),
)(
	"settles an unsent %s %s after its last awaited route read crosses Scope expiry",
	async (stdioProvider, operation) => {
		const fixture = await previewCandidateAdoptionFixtureV1({ stdioProvider });
		const entering = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = harness(1, undefined, {
			holdCandidateDecision: ({ operation }) =>
				holdFixtureDecision(fixture, operation),
		});
		const grant = await h.authorize();
		const resolve = h.resolver.getMockImplementation();
		if (!resolve) throw new Error("Missing Runtime resolver");
		h.resolver.mockImplementationOnce(async (input) => {
			const route = await resolve(input);
			expect(input.candidateBusinessDecision).toBe(true);
			entering.resolve();
			await proceed.promise;
			return route;
		});
		const result =
			operation === "dispatch"
				? h.runtime.runtimeHost.dispatch(h.request(grant))
				: h.runtime.runtimeHost.renewAuthorization?.(h.events(grant));
		const rejected = expect(result).rejects.toMatchObject({
			code: "RUNTIME_CANDIDATE_RENEWAL_REVOKED",
			notSent: true,
		});
		try {
			await entering.promise;
			expect(fixture.decisions).toHaveLength(1);
			expect(() => fixture.retire()).toThrow(
				"PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE",
			);
			await expect(
				fixture.adoption.acquire(fixture.adoption.localOwner(operation)),
			).rejects.toThrow();
			fixture.assumptions.time = fixture.receipt.validUntil;
			proceed.resolve();
			await rejected;
			expect(h.fetcher).not.toHaveBeenCalled();
			expect(fixture.decisions).toHaveLength(0);
			expect(() => fixture.retire()).not.toThrow();
		} finally {
			proceed.resolve();
			await h.runtime.close();
		}
	},
);

it.each(["confirmed", "lost"] as const)(
	"holds a %s signed business renewal on the real deployment gate",
	async (reply) => {
		const fixture = await previewCandidateAdoptionFixtureV1();
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = harness(1, undefined, {
			holdCandidateDecision: ({ operation }) =>
				holdFixtureDecision(fixture, operation),
		});
		const fetch = h.fetcher.getMockImplementation();
		if (!fetch) throw new Error("Missing Runtime transport");
		h.fetcher.mockImplementation(async (url, init) => {
			expect(String(url)).toMatch(/\/authorizations\/renew$/u);
			const request = JSON.parse(String(init?.body));
			expect(verify(request.grant).claims).toMatchObject({
				purpose: "business",
				operation: { id: h.claim.executionId },
			});
			entered.resolve();
			await proceed.promise;
			if (reply === "lost") throw new Error("renewal response lost");
			return fetch(url, init);
		});
		const result = h.runtime.runtimeHost.renewAuthorization?.(
			h.events(await h.authorize()),
		);
		const done =
			reply === "confirmed"
				? expect(result).resolves.toBeUndefined()
				: expect(result).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
		try {
			await entered.promise;
			expect(fixture.decisions).toHaveLength(1);
			expect(() => fixture.retire()).toThrow(
				"PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE",
			);
			await expect(
				fixture.adoption.acquire(
					fixture.adoption.localOwner("execution.renew"),
				),
			).rejects.toThrow();
			proceed.resolve();
			await done;
			expect(fixture.decisions).toHaveLength(reply === "lost" ? 1 : 0);
			if (reply === "confirmed") expect(() => fixture.retire()).not.toThrow();
		} finally {
			proceed.resolve();
			await h.runtime.close();
		}
	},
);

it.each(["confirmed", "lost"] as const)(
	"keeps the deployment gate occupied across an actual signed candidate readiness response: %s",
	async (reply) => {
		const fixture = await previewCandidateAdoptionFixtureV1();
		const h = harness(1, undefined, {
			holdCandidateDecision: ({ operation }) =>
				holdFixtureDecision(fixture, operation),
		});
		const directory = await mkdtemp(
			join(tmpdir(), "candidate-readiness-host-"),
		);
		const desired = workloadDesiredFixture(2, "agent-a", "internal-only");
		const sandbox = "01451701-1234-4321-8765-000000000001";
		const pod = "550e8400-e29b-41d4-a716-446655440000";
		const transport = "synthetic-candidate-readiness-proof";
		const hostname = `sandbox-${sandbox}.${workloadTestPolicy.namespace}.svc`;
		const workerId = "transport";
		const issuer = "platform";
		const credential = {
			agentId: desired.agentId,
			workerId,
			workloadRevision: desired.workloadRevision,
			fence: desired.fence,
			imageDigest: desired.imageDigest,
		};
		const declaration = {
			schemaVersion: 1 as const,
			capabilityVersion: 1 as const,
			operations: ["navigate" as const],
			policy: {
				allowedOrigins: ["https://example.test/"],
				maxContexts: 1,
				maxTabs: 1,
				maxPages: 1,
				maxViewportWidth: 320,
				maxViewportHeight: 240,
				maxConcurrentActions: 1,
				maxDownloads: 0,
				maxDownloadBytes: 0,
				maxUploadBytes: 0,
				maxScreenshotBytes: 0,
				maxBrowserDurationMs: 1000,
				maxRetainedProfileBytes: 0,
				navigationTimeoutMs: 100,
				actionTimeoutMs: 100,
				requireSideEffectConfirmation: true,
				allowUserHandoff: false,
			},
		};
		const binding = {
			agentId: desired.agentId,
			sessionId: "session-a",
			sessionGeneration: 1,
			resourceFence: desired.fence,
			workloadRevision: desired.workloadRevision,
			imageDigest: desired.imageDigest,
		};
		const manifest = {
			...desired.runtimeManifest,
			capabilities: {
				modelSelection: false,
				attachments: false,
				resultFiles: false,
				connection: false,
				supplementaryInstruction: false,
				browser: declaration,
			},
		};
		const driver = await FakeRuntimeDriver.open(join(directory, "driver.json"));
		Object.assign(driver, { probeReadiness: () => driver.getCapabilities() });
		const host = await RuntimeHost.open({
			driver,
			store: await FileRuntimeStore.open(join(directory, "host.json")),
			grantValidation: { expectedIssuer: issuer },
			readinessVerifier: createWorkloadReadinessVerifierV1({
				binding: credential,
				expectedIssuer: issuer,
				publicKeys: new Map([["signing", keys.publicKey]]),
			}),
			runtimeDriverBinding: {
				template: "claude",
				path: "paseo-sdk",
				adapter: "claude-query",
			},
			probeBrowserCapability: async () => ({
				capabilityVersion: 1,
				operations: ["navigate"],
				provenance: {
					browser: "chromium",
					chromiumVersion: "153.0.8010.12",
					playwrightVersion: "1.63.0",
					imageDigest: desired.imageDigest,
				},
				conformance: {
					schemaVersion: 1,
					receiptId: "browser-receipt",
					probeVersion: "browser-probe",
					verifiedAt: new Date().toISOString(),
					manifestDigest: desired.imageDigest,
					evidenceHash: "b".repeat(64),
					operations: ["navigate"],
				},
				binding,
			}),
		});
		const app = createRuntimeHostApp({
			host,
			registeredPodUid: pod,
			readinessWorkerId: workerId,
			serviceToken: sessionSandboxServiceTokenV1(
				transport,
				workloadTestPolicy.namespace,
				sandbox,
			),
			verifyGrant: createExecutionGrantVerifier(
				new Map([["signing", keys.publicKey]]),
			),
		});
		const entered = Promise.withResolvers<number>();
		const proceed = Promise.withResolvers<void>();
		const probe = createWorkloadRuntimeProbeV1({
			namespace: workloadTestPolicy.namespace,
			workerId,
			authorization: createWorkloadReadinessAuthorizationV1({
				workerId,
				issuer,
				keyId: "signing",
				privateKey: keys.privateKey,
				serviceToken: transport,
			}),
			async fetch(url, init) {
				const response = await app.fetch(new Request(url, init));
				entered.resolve(response.status);
				await proceed.promise;
				if (reply === "lost") throw new Error("signed readiness reply lost");
				return response;
			},
		});
		try {
			const resolve = h.resolver.getMockImplementation();
			if (!resolve) throw new Error("Missing Runtime resolver");
			h.resolver.mockImplementationOnce(async (input) => {
				expect(input.candidateBusinessDecision).toBe(true);
				expect(input.candidateReadinessDecision).toBeDefined();
				await probe({
					...credential,
					baseUrl: `http://${hostname}:${manifest.service.port}`,
					manifest,
					browserBinding: binding,
					browserRelease: {
						kind: "standard",
						validUntil: Date.now() + 60_000,
						candidateUserId: h.claim.actorId,
					},
					sessionSandboxId: sandbox,
					registeredSessionPodUid: pod,
					candidateReadinessDecision: input.candidateReadinessDecision,
					signal: input.signal,
				});
				return resolve(input);
			});
			const result = h.runtime.runtimeHost.renewAuthorization?.(
				h.events(await h.authorize()),
			);
			const done =
				reply === "lost"
					? expect(result).rejects.toThrow()
					: expect(result).resolves.toBeUndefined();
			expect(
				await Promise.race([entered.promise, done.then(() => undefined)]),
			).toBe(200);
			expect(fixture.decisions).toHaveLength(1);
			expect(() => fixture.retire()).toThrow(
				"PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE",
			);
			await expect(
				fixture.adoption.acquire(
					fixture.adoption.localOwner("execution.renew"),
				),
			).rejects.toThrow();
			expect(h.fetcher).not.toHaveBeenCalled();
			proceed.resolve();
			await done;
			expect(fixture.decisions).toHaveLength(reply === "lost" ? 1 : 0);
			if (reply === "confirmed") expect(() => fixture.retire()).not.toThrow();
		} finally {
			proceed.resolve();
			await h.runtime.close();
			await host.close();
			await rm(directory, { recursive: true, force: true });
		}
	},
);

async function holdFixtureDecision(
	fixture: Awaited<ReturnType<typeof previewCandidateAdoptionFixtureV1>>,
	operation: string,
) {
	const owner = fixture.adoption.localOwner(operation);
	const { receipt } = await fixture.adoption.acquire(owner);
	return Object.assign(
		(assertReleaseCurrent?: () => Promise<void>) =>
			fixture.adoption.release(owner, undefined, assertReleaseCurrent),
		{
			assertCurrent() {
				if (receipt.validUntil <= fixture.assumptions.time)
					throw new ConversationRuntimeHostError(
						"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
						true,
						{ notSent: true },
					);
			},
		},
	);
}

function harness(
	reconnectDelayMs = 1,
	channelAuthorizationCurrent:
		| ConversationRuntimeOptionsV2["channelAuthorizationCurrent"]
		| null = async (record) => record.boundary.channelId === "web",
	overrides: Partial<ConversationRuntimeOptionsV2> = {},
	agentId = "agent",
) {
	const claim: ConversationDispatchClaimV1 = {
		schemaVersion: 1,
		itemId: "item",
		leaseOwner: "instance",
		operation: "conversation.turn.submit.v1",
		requestId: "request",
		traceId: "trace",
		agentId,
		actorId: "user",
		channelId: "web",
		conversationId: "conversation",
		executionId: "execution",
		turnId: "turn",
		messageId: "message",
		stopRequestId: null,
		sessionGeneration: 1,
		deliveryFence: 2,
		executionDeliveryFence: 2,
		authorizationRevision: "agent-7",
		modelConfigurationRevision: 1,
		modelOptionId: "option",
		reasoningLevel: "high",
		hostSessionRef: "host",
		runtimeCursor: null,
		input: { text: "original accepted input", attachments: [] },
		executionStatus: "processing",
		stopPending: false,
	};
	const agent: AgentManagementStateV1 = {
		schemaVersion: 1,
		applicationId: "application",
		agentId,
		applicantId: "owner",
		status: "available",
		revision: 1,
		approvalRevision: 1,
		decisionReason: null,
		serviceAvailability: "ready",
		desiredState: "running",
		workloadRevision: 1,
		fence: 1,
		ownerIds: ["owner"],
		availability: [{ kind: "organization", organizationId: "team" }],
		failureCode: null,
	};
	const boundary: TaskAuthorizationBoundaryV1 = {
		schemaVersion: 1,
		principal: { kind: "user", id: "user" },
		agentId,
		channelId: "web",
		identityRevision: "identity-7",
		agentAuthorizationRevision: "agent-7",
		accessSources: [{ kind: "organization", organizationId: "team" }],
	};
	const state: ConversationRuntimeStateV2 = {
		hostSessionRef: "host",
		runtimeCursor: null,
		originalOperationDigest: "a".repeat(43),
		executionStatus: "processing",
		stopPending: false,
	};
	let user: CurrentTaskUserV1 | null = {
		schemaVersion: 1,
		userId: "user",
		accountStatus: "active",
		organizationIds: ["team"],
		authorizationRevision: "identity-8",
	};
	const configuration = {
		schemaVersion: 2,
		agentId,
		revision: 1,
		source: { kind: "standard" },
	} as AgentConfigurationRecordV2;
	const workload: WorkloadReconciliationStateV1 = {
		schemaVersion: 1,
		agentId,
		sourceConfigurationRevision: 1,
		sourceLifecycleRevision: 1,
		revision: 3,
		fence: 1,
		phase: "ready",
		candidate: { configuration, deployment: {} },
		verified: { configuration, deployment: {} },
		verifiedRevision: 3,
		identity: { uid: "pod", generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	let record: {
		authorizationRecordId: string;
		executionId: string;
		boundary: TaskAuthorizationBoundaryV1;
		revokedAt: Date | null;
		agent: AgentManagementStateV1;
		configurationRevision: number;
		workload: WorkloadReconciliationStateV1 | null;
	} | null = {
		authorizationRecordId: "original-authorization",
		executionId: "execution",
		boundary,
		revokedAt: null,
		agent,
		configurationRevision: 1,
		workload,
	};
	const directory = { resolveUser: vi.fn(async () => user) };
	const store = {
		readRuntimeState: vi.fn(
			async () => state as ConversationRuntimeStateV2 | null,
		),
	};
	const authorizationStore = {
		readExecution: vi.fn(async () => record),
		recordControl: vi.fn(async (input: { reason: string }) => {
			if (input.reason === "authorization_revoked" && record) {
				record.revokedAt = new Date(now);
				Object.assign(state, { stopPending: true });
			}
			return { controlRecordId: `control-${input.reason}` };
		}),
	};
	let legacyRecord: ConversationLegacyControlRecoveryV2 | null = null;
	const legacyStore = {
		readLegacyControlRecovery: vi.fn(async () => legacyRecord),
	};
	function useLegacy() {
		record = null;
		legacyRecord = {
			migrationRecordId: "verified-migration",
			originalPrincipal: { kind: "user", id: "user" },
			agentId: claim.agentId,
			channelId: claim.channelId,
			conversationId: claim.conversationId,
			executionId: claim.executionId,
			turnId: claim.turnId,
			sessionGeneration: claim.sessionGeneration,
			hostSessionRef: "host",
			originalOperationDigest: state.originalOperationDigest,
			runtimeCursor: state.runtimeCursor,
			executionStatus: state.executionStatus,
			deliveryFence: claim.executionDeliveryFence,
			configurationRevision: 1,
			workload,
		};
		return legacyRecord;
	}
	const fetcher = vi.fn<typeof fetch>(async (url) => {
		const path = String(url);
		if (path.endsWith("/status"))
			return new Response(
				JSON.stringify({
					schemaVersion: 3,
					outcome: "found",
					hostSessionRef: "host",
					executionId: "execution",
					status: "running",
				}),
			);
		if (path.endsWith("/events/ack"))
			return new Response(
				JSON.stringify({
					schemaVersion: 3,
					executionId: "execution",
					confirmedCursor: state.runtimeCursor,
				}),
			);
		if (path.endsWith("/authorizations/renew"))
			return new Response(
				JSON.stringify({
					schemaVersion: 3,
					executionId: "execution",
					expiresAt: now + 30_000,
				}),
			);
		if (
			path.endsWith("/turns") ||
			path.endsWith("/instructions") ||
			path.endsWith("/stops") ||
			path.endsWith("/native-capability") ||
			path.endsWith("/generations/cancel")
		)
			return new Response(
				JSON.stringify({
					schemaVersion: 3,
					hostSessionRef: "host",
					operationId: "execution",
					result: { outcome: "accepted", status: "running" },
				}),
			);
		if (path.endsWith("/events/stream"))
			return new Response(null, {
				headers: { "content-type": "text/event-stream" },
			});
		throw new Error(`Unexpected runtime request: ${path}`);
	});
	const resolver = vi.fn<ConversationRuntimeOptionsV2["resolveRuntimeHost"]>(
		async () => ({
			baseUrl: "http://runtime.test",
			serviceToken: "synthetic-transport-proof",
			workerId: "transport",
		}),
	);
	const runtime = createConversationRuntimeV2({
		...overrides,
		...(channelAuthorizationCurrent ? { channelAuthorizationCurrent } : {}),
		workerId: "instance",
		signing: {
			issuer: "platform",
			workerId: "transport",
			keyId: "signing",
			privateKey: keys.privateKey,
			now: () => now,
		},
		directory,
		taskAuthorizationStore: authorizationStore,
		legacyControlStore: legacyStore,
		dispatchStore: store,
		resolveRuntimeHost: resolver,
		fetch: fetcher,
		reconnectDelayMs,
	});
	async function authorize() {
		const decision = await runtime.authorization.authorize({ ...claim, claim });
		if (decision.outcome !== "allowed")
			throw new Error(`unexpected ${decision.outcome}`);
		return decision.authority.runtimeGrant;
	}
	const events = (runtimeGrant: unknown) => ({
		schemaVersion: 1 as const,
		requestId: claim.requestId,
		traceId: claim.traceId,
		agentId: claim.agentId,
		actorId: claim.actorId,
		channelId: claim.channelId,
		conversationId: claim.conversationId,
		executionId: claim.executionId,
		turnId: claim.turnId,
		sessionGeneration: claim.sessionGeneration,
		deliveryFence: claim.executionDeliveryFence,
		hostSessionRef: "host",
		runtimeGrant,
	});
	const request = (runtimeGrant: unknown) => ({
		...events(runtimeGrant),
		operation: "turn.submit" as const,
		input: { text: "caller input", attachments: [] },
		selection: {
			schemaVersion: 1 as const,
			modelOptionId: "caller-option",
			reasoningLevel: "low",
		},
	});
	function sent() {
		const call = fetcher.mock.calls[0];
		if (!call) throw new Error("no runtime call");
		const body = JSON.parse(call[1]?.body as string);
		return { url: String(call[0]), body, claims: verify(body.grant).claims };
	}
	return {
		runtime,
		claim,
		state,
		legacyStore,
		useLegacy,
		setLegacy: (value: ConversationLegacyControlRecoveryV2 | null) => {
			legacyRecord = value;
		},
		directory,
		store,
		authorizationStore,
		resolver,
		fetcher,
		authorize,
		request,
		events,
		sent,
		setUser: (value: CurrentTaskUserV1 | null) => {
			user = value;
		},
		setRecord: (value: typeof record) => {
			record = value;
		},
		record: () => record,
	};
}

it.each([
	["processing", "completed"],
	["unknown", "completed"],
	["unknown", "running"],
	["unknown", "unknown"],
	["processing", "stop"],
	["processing", "restarted-withdrawn"],
	["processing", "restarted-authorized"],
	["processing", "restarted-authorized-completed"],
	["processing", "restarted-authorized-completed-lost"],
	["processing", "restarted-authorized-failed"],
	["processing", "restarted-authorized-cancelled"],
	["processing", "restarted-authorized-expired"],
	["processing", "restarted-authorized-dispatch"],
	["processing", "restarted-authorized-dispatch-lost"],
	["processing", "restarted-authorized-dispatch-native-browser-lost"],
	["processing", "restarted-authorized-dispatch-native-replied", "pi"],
	["processing", "restarted-authorized-dispatch-native-unverified", "pi"],
	[
		"processing",
		"restarted-authorized-dispatch-native-running-mismatch-lost",
		"pi",
	],
	...stdioProviders.flatMap((provider) => [
		["unknown", "unknown", provider] as const,
		["processing", "restarted-authorized", provider] as const,
		["processing", "restarted-withdrawn", provider] as const,
		["processing", "restarted-authorized-dispatch", provider] as const,
		["processing", "restarted-authorized-dispatch-lost", provider] as const,
		[
			"processing",
			"restarted-authorized-dispatch-native-lost",
			provider,
		] as const,
		[
			"processing",
			"restarted-authorized-dispatch-native-running-lost",
			provider,
		] as const,
	]),
] as const)(
	"reconciles the original V4 %s execution with Host %s and the original Scope %s",
	async (executionStatus, hostStatus, stdioProvider?) => {
		const restart = hostStatus.startsWith("restarted-");
		const scopeCurrent = hostStatus.startsWith("restarted-authorized");
		const terminalBeforeRestore =
			hostStatus === "restarted-authorized-failed"
				? "failed"
				: hostStatus === "restarted-authorized-cancelled"
					? "cancelled"
					: hostStatus.startsWith("restarted-authorized-completed")
						? "completed"
						: undefined;
		const lostRefusal = hostStatus === "restarted-authorized-completed-lost";
		const expiresDuringRestore = hostStatus === "restarted-authorized-expired";
		const dispatchOriginal = hostStatus.startsWith(
			"restarted-authorized-dispatch",
		);
		const dispatchNative = hostStatus.startsWith(
			"restarted-authorized-dispatch-native",
		);
		const dispatchLost =
			dispatchOriginal &&
			!hostStatus.endsWith("replied") &&
			(hostStatus.endsWith("lost") || hostStatus.endsWith("unverified"));
		const verifyNative =
			dispatchNative && dispatchLost && stdioProvider !== undefined;
		const delayedNative = hostStatus.includes("-native-running-");
		const inconsistentNative = hostStatus.endsWith("mismatch-lost");
		const finalHostStatus = inconsistentNative ? "failed" : "completed";
		const verifyNativeRaces = verifyNative && hostStatus.endsWith("unverified");
		const sentDispatch = Promise.withResolvers<void>();
		const completeDispatch = Promise.withResolvers<void>();
		const dispatchReplies: number[] = [];
		const decision =
			restart || stdioProvider
				? await previewCandidateAdoptionFixtureV1({
						stdioProvider,
						agentId: "agent",
						userId: "user",
					})
				: undefined;
		let readAccepted: NonNullable<
			ConversationRuntimeOptionsV2["executionKeys"]
		>["readAcceptedExecution"] = async () => null;
		let readAcceptedV6: NonNullable<
			NonNullable<
				ConversationRuntimeOptionsV2["executionKeys"]
			>["readAcceptedExecutionV6"]
		> = async () => null;
		const readCiphertext = vi.fn(async () => ({
			opaque: "encrypted-original",
		}));
		const h = harness(1, undefined, {
			...(decision
				? {
						holdCandidateDecision: async ({
							operation,
						}: {
							operation: string;
						}) => {
							if (!scopeCurrent) throw new Error("Scope withdrawn");
							return holdFixtureDecision(decision, operation);
						},
					}
				: {}),
			executionKeys: {
				readAcceptedExecution: (request) => readAccepted(request),
				readAcceptedExecutionV6: (request) => readAcceptedV6(request),
				readCiphertext,
			},
			relayKeyDecryptor: {
				decrypt: async () => ({
					outcome: "decrypted",
					plaintext: new TextEncoder().encode(
						"synthetic-private-admission-key",
					),
				}),
			},
		});
		const directory = await mkdtemp(join(tmpdir(), "withdrawn-v4-host-"));
		const storePath = join(directory, "host.json");
		let runtimeStore = await FileRuntimeStore.open(storePath);
		const driver = await FakeRuntimeDriver.open(join(directory, "driver.json"));
		let nativeCompleted = false;
		if (delayedNative) {
			const execute = driver.execute.bind(driver);
			const lookup = driver.lookupOperation.bind(driver);
			vi.spyOn(driver, "execute").mockImplementation(async (...args) => {
				const response = await execute(...args);
				if (args[0].kind !== "native-command") return response;
				await driver.setOperationStatus(args[0].operationId, "running");
				return {
					...response,
					result: { outcome: "accepted", status: "running" },
				};
			});
			vi.spyOn(driver, "lookupOperation").mockImplementation(
				async (...args) => {
					const lookupResult = await lookup(...args);
					if (
						args[0].kind !== "native-command" ||
						lookupResult.state !== "found"
					)
						return lookupResult;
					return {
						...lookupResult,
						record: {
							...lookupResult.record,
							result: {
								outcome: "accepted",
								status: nativeCompleted ? finalHostStatus : "running",
							},
						},
					};
				},
			);
			const getStatus = driver.getStatus.bind(driver);
			vi.spyOn(driver, "getStatus").mockImplementation(async (...args) =>
				args[1] === "native-execution"
					? nativeCompleted
						? finalHostStatus
						: "running"
					: getStatus(...args),
			);
		}
		const publicKeys = new Map([["signing", keys.publicKey]]);
		let clock = now - 60_000;
		const validation = {
			expectedIssuer: "platform",
			expectedWorkerId: "transport",
			now: () => clock,
		};
		const validateGrantV4 = createRuntimeExecutionGrantValidatorV4(
			publicKeys,
			validation,
		);
		const validateGrantV6 = createRuntimeExecutionGrantValidatorV6(
			publicKeys,
			validation,
		);
		const validateRecoveryGrantV4 =
			createRuntimeExecutionKeyRecoveryValidatorV4(publicKeys, validation);
		const openHost = () =>
			RuntimeHost.open({
				store: runtimeStore,
				driver,
				grantValidation: { expectedIssuer: "platform" },
				grantValidationV2: validation,
				validateGrantV4,
				validateGrantV6,
				validateRecoveryGrantV4,
				allowLegacyBusiness: false,
			});
		let host = await openHost();
		const stop = hostStatus === "stop";
		const keyBinding = {
			purpose: "personal" as const,
			subjectId: "user",
			ciphertextRef: "fixture-key",
			version: 1,
		};
		const grantHeader = Buffer.from(
			JSON.stringify({
				alg: "EdDSA",
				kid: "signing",
				typ: "runtime-execution+jws",
			}),
		).toString("base64url");
		try {
			Object.assign(h.claim, {
				executionSource: "web",
				modelOptionId: "model-option-primary",
				relayKeyBinding: {
					purpose: keyBinding.purpose,
					subjectId: keyBinding.subjectId,
					keyId: keyBinding.ciphertextRef,
					keyVersion: keyBinding.version,
				},
			});
			const claim = { ...h.claim, executionStatus, stopPending: stop };
			const operation = {
				kind: "execution" as const,
				id: claim.executionId,
				deliveryFence: claim.deliveryFence,
				executionDeliveryFence: claim.executionDeliveryFence,
			};
			const binding = {
				requestId: claim.requestId,
				traceId: claim.traceId,
				principal: { kind: "user" as const, id: claim.actorId },
				executionSource: "web" as const,
				channelId: claim.channelId,
				agentId: claim.agentId,
				conversationId: claim.conversationId,
				executionId: claim.executionId,
				turnId: claim.turnId,
				sessionGeneration: claim.sessionGeneration,
				hostSessionRef: null,
				operation,
				keyBinding,
			};
			const original = RuntimeSubmitTurnRequestV4Schema.parse({
				schemaVersion: 4,
				...binding,
				grant: {
					schemaVersion: 4,
					format: "runtime-execution-jws",
					token: "a.b.c",
				},
				input: claim.input,
				selection: {
					schemaVersion: 1,
					modelOptionId: claim.modelOptionId,
					reasoningLevel: claim.reasoningLevel,
				},
			});
			const requestDigest = createHash("sha256")
				.update(runtimeRequestSigningPayloadV4(original))
				.digest("hex");
			const claims = {
				schemaVersion: 4,
				...binding,
				relayKeyBinding: keyBinding,
				requestDigest,
				issuer: "platform",
				audience: "runtime_host",
				workerId: "transport",
				grantId: binding.requestId,
				issuedAt: clock,
				expiresAt: clock + 30_000,
				purpose: "business",
				allowedCommands: ["turn.submit"],
				authorizationRecordId: h.record()?.authorizationRecordId,
				attachments: [],
			};
			const {
				requestId: _requestId,
				keyBinding: _keyBinding,
				...grantClaims
			} = claims;
			const unsigned =
				grantHeader +
				"." +
				Buffer.from(JSON.stringify(grantClaims)).toString("base64url");
			const token =
				unsigned +
				"." +
				sign(null, Buffer.from(unsigned), keys.privateKey).toString(
					"base64url",
				);
			const accepted = await host.submitTurnV4({
				businessRequest: { ...original, grant: { ...original.grant, token } },
				privateKeyField: {
					schemaVersion: 1,
					context: { ...binding, grantId: binding.requestId, requestDigest },
					keyDelivery: { relayKey: "synthetic-private-admission-key" },
				},
			});
			expect(accepted.result.outcome).toBe("accepted");
			const hostSessionRef = accepted.hostSessionRef;
			const originalOperationDigest = runtimeStore.getSessionForQuery(
				hostSessionRef,
				binding,
				claim.executionDeliveryFence,
			).operations[claim.executionId]?.requestDigest;
			if (!originalOperationDigest)
				throw new Error("Missing durable original operation");
			if (hostStatus === "completed" || terminalBeforeRestore) {
				const terminal = terminalBeforeRestore ?? "completed";
				const native = runtimeStore.nativeSessionRef(hostSessionRef);
				if (!native) throw new Error("Missing original native Session");
				const replay = driver.replayEvents.bind(driver);
				vi.spyOn(driver, "replayEvents").mockImplementation(
					async (...input) => {
						const page = await replay(...input);
						if (input[2] === "terminal") return page;
						return [
							...page,
							{
								schemaVersion: 1,
								cursor: "terminal",
								adapterEventKey: "terminal",
								executionId: claim.executionId,
								occurredAt: new Date(now).toISOString(),
								type: "completed",
								payload: { status: terminal },
							},
						];
					},
				);
				await driver.setOperationStatus(claim.executionId, terminal);
			}
			if (hostStatus === "unknown")
				await driver.failStatusFor(claim.executionId);
			if (restart) {
				await host.close();
				runtimeStore = await FileRuntimeStore.open(storePath);
				host = await openHost();
				readAccepted = async () => {
					// This is an awaited Store read after the final registration
					// readback, with the original operation already accepted.
					if (expiresDuringRestore && decision) {
						expect(decision.decisions).toHaveLength(1);
						expect(() => decision.retire()).toThrow();
						decision.assumptions.time = decision.receipt.validUntil;
					}
					return {
						scope: binding,
						trustedHostSessionRef: dispatchOriginal ? null : hostSessionRef,
						authorizationRecordId: h.record()!.authorizationRecordId,
						selection: original.selection,
					};
				};
			}
			clock = now;
			Object.assign(h.state, {
				executionStatus,
				hostSessionRef,
				originalOperationDigest,
				runtimeSubmitProtocol: "v4",
				stopPending: stop,
				originalSubmitHostSessionRef: null,
			});
			Object.assign(claim, { hostSessionRef });
			if (dispatchNative) {
				const native = RuntimeNativeCapabilityRequestV6Schema.parse({
					...binding,
					schemaVersion: 6,
					executionId: "native-execution",
					turnId: "native-turn",
					hostSessionRef,
					operation: { ...operation, id: "native-execution" },
					grant: {
						schemaVersion: 6,
						format: "runtime-execution-jws",
						token: "a.b.c",
					},
					capabilityId: fakeNativeCommandCapabilityId,
					capabilityKind: "command",
					directoryRevision: fakeNativeCommandDirectoryRevision,
					parameters: "compact",
					parametersDigest: createHash("sha256")
						.update("compact")
						.digest("hex"),
					capabilitySourceVersion: "1",
					selection: original.selection,
					configVersion: "config-1",
				});
				const operationDigest = await runtimeOperationDigestV6(native);
				const {
					grant: _grant,
					capabilityKind: _kind,
					selection,
					...fields
				} = native;
				const idempotencyKey = "native-request";
				const admission = parseNativeCapabilityAdmissionRequestV6(
					{ ...fields, selection, capabilityKind: "command" },
					{
						schemaVersion: 3,
						conversationId: native.conversationId,
						capabilityId: native.capabilityId,
						directoryRevision: native.directoryRevision,
						parameters: native.parameters,
						selection,
						idempotencyKey,
						requestId: native.requestId,
						traceId: native.traceId,
					},
				);
				const record = h.record();
				if (!record) throw new Error("missing task authorization");
				record.executionId = native.executionId;
				Object.assign(h.claim, {
					...claim,
					operation: "conversation.native-capability.invoke.v2",
					itemId: `conversation:native-capability:${native.executionId}`,
					messageId: null,
					input: null,
					modelOptionId: selection.modelOptionId,
					reasoningLevel: selection.reasoningLevel,
					executionId: native.executionId,
					turnId: native.turnId,
					principal: native.principal,
					nativeCapabilityV6: {
						...fields,
						schemaVersion: 2,
						kind: "native-capability",
						actorId: claim.actorId,
						authorizationRevision: claim.authorizationRevision,
						taskBoundary: record.boundary,
						modelOptionId: native.selection.modelOptionId,
						reasoningLevel: native.selection.reasoningLevel,
						modelConfigurationRevision: 1,
						executionStatus: "submitted",
						idempotencyKey,
						requestDigest: nativeCapabilityAdmissionRequestDigestV6(admission),
						operationDigest,
					},
				});
				Object.assign(h.state, {
					originalOperationDigest: Buffer.from(operationDigest, "hex").toString(
						"base64url",
					),
					originalSubmitHostSessionRef: hostSessionRef,
					...(decision?.stdio && {
						sandboxResource: {
							paseoStdioCandidate: paseoStdioCandidateIdentityV1(
								decision.stdio,
							),
							sandbox: { sandboxId: "candidate-session", generation: 1 },
							resourceFence: 3,
							observation: {
								resources: [{ kind: "Pod", uid: "original-host-pod" }],
							},
						},
					}),
				});
				readAcceptedV6 = async () => ({
					schemaVersion: 6,
					binding: runtimeOperationDigestInputV6(native),
					operationDigest,
					authorizationRecordId: record.authorizationRecordId,
					deliveryFence: native.operation.deliveryFence,
					executionDeliveryFence: native.operation.executionDeliveryFence,
					dispatchState: "ready",
					stopPending: false,
				});
			}
			const resolved = h.resolver.getMockImplementation()!;
			h.resolver.mockImplementation(async (input) => {
				if (input.command === "execution.renew" && !delayedNative)
					throw new ConversationRuntimeHostError(
						"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
						true,
					);
				return {
					...(await resolved(input)),
					...(scopeCurrent &&
					input.purpose === "business" &&
					input.candidateBusinessDecision
						? { businessRenewalValidUntil: now + 30_000 }
						: { originalStatusOnly: true }),
				};
			});
			let statusFault: "lost" | "wrong-session" | "wrong-execution" | undefined;
			const paths: string[] = [];
			const restoreStatuses: number[] = [];
			const nativeStatusReads: string[] = [];
			const app = createRuntimeHostApp({
				host,
				runtimeWorkerId: "transport",
				serviceToken: "synthetic-transport-proof",
				verifyGrant: createExecutionGrantVerifier(publicKeys),
				verifyGrantV2: verify,
				verifyGrantV4: validateGrantV4,
				verifyGrantV6: validateGrantV6,
				verifyRecoveryGrantV4: validateRecoveryGrantV4,
				logDiagnostic() {},
			});
			h.fetcher.mockImplementation(async (url, init) => {
				const request = new Request(url, init);
				const path = new URL(request.url).pathname;
				paths.push(path);
				if (
					dispatchOriginal &&
					path.endsWith(dispatchNative ? "/native-capability" : "/turns")
				) {
					const response = await app.fetch(request);
					dispatchReplies.push(response.status);
					sentDispatch.resolve();
					await completeDispatch.promise;
					if (dispatchLost) throw new Error("dispatch reply lost");
					return response;
				}
				expect(path).not.toMatch(
					delayedNative ? /\/turns$/u : /\/authorizations\/renew$|\/turns$/u,
				);
				if (
					delayedNative &&
					path.endsWith("/events/read") &&
					!nativeCompleted
				) {
					nativeCompleted = true;
					await driver.setOperationStatus(h.claim.executionId, finalHostStatus);
					expect(decision?.decisions).toHaveLength(1);
					expect(() => decision?.retire()).toThrow(
						"PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE",
					);
				}
				if (!scopeCurrent) expect(path).not.toMatch(/\/restore$/u);
				if (path.includes("/events/") && !dispatchNative)
					expect(
						verify(JSON.parse(await request.clone().text()).grant).claims
							.purpose,
					).toBe("control");
				if (path.endsWith("/restore") && decision) {
					expect(decision.decisions).toHaveLength(1);
					expect(() => decision.retire()).toThrow();
					await expect(
						decision.adoption.acquire(
							decision.adoption.localOwner("turn.submit"),
						),
					).rejects.toThrow();
				}
				const response = await app.fetch(request);
				if (dispatchNative && path.includes("/events/"))
					expect(response.status).toBe(200);
				if (delayedNative && path.endsWith("/status")) {
					const body = (await response.clone().json()) as { status?: string };
					nativeStatusReads.push(body.status ?? "unavailable");
				}
				if (path.endsWith("/status") && statusFault) {
					if (statusFault === "lost") throw new Error("status reply lost");
					const body: unknown = await response.json();
					if (!body || typeof body !== "object")
						throw new Error("expected status");
					return Response.json({
						...body,
						...(statusFault === "wrong-session"
							? { hostSessionRef: "different-session" }
							: { executionId: "different-execution" }),
					});
				}
				if (path.endsWith("/restore")) {
					restoreStatuses.push(response.status);
					if (lostRefusal)
						throw new Error("the original refusal response was lost");
				}
				return response;
			});
			if (dispatchOriginal && decision) {
				const pending = h.runtime.runtimeHost.dispatch({
					...h.request(await h.authorize()),
					hostSessionRef,
					...(dispatchNative && {
						operation: "native-capability.invoke" as const,
						nativeCapabilityV6: h.claim.nativeCapabilityV6,
					}),
				});
				const done = dispatchLost
					? expect(pending).rejects.toThrow()
					: expect(pending).resolves.toMatchObject({
							result: { outcome: "accepted" },
						});
				const concurrentOwner = decision.adoption.localOwner("turn.submit");
				try {
					await Promise.race([
						sentDispatch.promise,
						done.then(() => {
							throw new Error("No actual Runtime dispatch");
						}),
					]);
					expect(dispatchReplies).toEqual([200]);
					expect(decision.decisions).toHaveLength(1);
					if (verifyNativeRaces)
						await decision.adoption.acquire(concurrentOwner);
					if (!delayedNative) {
						expect(() => decision.retire()).toThrow();
						await expect(
							decision.adoption.acquire(
								decision.adoption.localOwner("turn.submit"),
							),
						).rejects.toThrow();
					}
					expect(await driver.sideEffectCount()).toBe(dispatchNative ? 2 : 1);
					if (verifyNativeRaces) {
						await driver.setOperationStatus(h.claim.executionId, "completed");
						await expect(
							h.runtime.runtimeHost.recoverOriginalStatus?.({
								...h.events(await h.authorize()),
								schemaVersion: 2,
								hostSessionRef,
							}),
						).resolves.toMatchObject({ outcome: "found", status: "completed" });
						expect(decision.decisions).toHaveLength(2);
					}
				} finally {
					completeDispatch.resolve();
				}
				await done;
				expect(decision.decisions).toHaveLength(
					verifyNativeRaces ? 2 : dispatchLost ? 1 : 0,
				);
				if (!dispatchLost) expect(() => decision.retire()).not.toThrow();
				if (dispatchNative && dispatchLost) {
					Object.assign(h.claim, {
						executionStatus: "unknown",
						deliveryFence: h.claim.deliveryFence + 1,
						executionDeliveryFence: h.claim.executionDeliveryFence + 1,
					});
					Object.assign(h.state, { executionStatus: "unknown" });
					if (delayedNative) {
						vi.spyOn(driver, "replayEvents").mockImplementation(
							async (_ref, executionId, cursor) =>
								cursor === "native-terminal"
									? []
									: [
											{
												schemaVersion: 1,
												cursor: "native-terminal",
												adapterEventKey: "native-terminal",
												executionId,
												occurredAt: new Date(now).toISOString(),
												type: "completed",
												payload: { status: "completed" },
											},
										],
						);
						const committed: string[] = [];
						const dispatch = createConversationDispatchUseCaseV1({
							store: {
								claim: async () => ({
									outcome: "claimed",
									claim: { ...h.claim },
								}),
								prepareRuntimeDispatch: async () => true,
								renew: async () => true,
								recordRuntimeResponse: async ({ transition }) => {
									Object.assign(h.state, {
										executionStatus: transition.executionStatus,
									});
									committed.push(String(transition.executionStatus));
									return true;
								},
								cancelUnaccepted: async () => {
									throw new Error("the original command was accepted");
								},
								retry: async () => {
									throw new Error("the original command should finish");
								},
								finish: async ({ status }) => {
									expect(nativeStatusReads).toEqual([
										"running",
										finalHostStatus,
									]);
									committed.push(status);
									return true;
								},
							},
							events: {
								persist: async ({
									adapterEventKey,
									event,
									occurredAt,
									runtimeCursor,
									transition,
								}) => {
									Object.assign(h.state, { runtimeCursor, ...transition });
									committed.push(runtimeCursor);
									return {
										outcome: "accepted",
										event: {
											schemaVersion: 1,
											eventId: adapterEventKey,
											conversationId: h.claim.conversationId,
											executionId: h.claim.executionId,
											sequence: 1,
											conversationCursor: 1,
											occurredAt,
											event,
										},
									};
								},
							},
							runtimeHost: h.runtime.runtimeHost,
							authorization: h.runtime.authorization,
						});
						expect(
							await dispatch.dispatch({
								schemaVersion: 1,
								itemId: h.claim.itemId,
								workerId: h.claim.leaseOwner,
							}),
						).toMatchObject({ outcome: "accepted" });
						expect(committed).toEqual([
							"processing",
							"native-terminal",
							"succeeded",
						]);
						const saved = runtimeStore.getSessionForQuery(
							hostSessionRef,
							binding,
							operation.executionDeliveryFence,
						).executionAuthorities?.[h.claim.executionId];
						expect(saved?.acknowledgedCursors).toContain("native-terminal");
						expect(nativeStatusReads[0]).toBe("running");
						expect(readCiphertext).toHaveBeenCalledOnce();
						expect(await driver.sideEffectCount()).toBe(2);
						expect(
							paths.filter((path) => path.endsWith("/native-capability")),
						).toHaveLength(1);
						expect(nativeStatusReads).toEqual(["running", finalHostStatus]);
						expect(decision.decisions).toHaveLength(inconsistentNative ? 1 : 0);
						if (inconsistentNative) expect(() => decision.retire()).toThrow();
						else expect(() => decision.retire()).not.toThrow();
						return;
					}
					await driver.setOperationStatus(h.claim.executionId, "completed");
					const recover = async () =>
						h.runtime.runtimeHost.recoverOriginalStatus?.({
							...h.events(await h.authorize()),
							schemaVersion: 2,
							hostSessionRef,
						});
					if (verifyNativeRaces) {
						statusFault = "lost";
						await expect(recover()).rejects.toThrow();
						expect(decision.decisions).toHaveLength(2);
						for (const fault of ["wrong-session", "wrong-execution"] as const) {
							statusFault = fault;
							await expect(recover()).resolves.toMatchObject({
								outcome: "found",
							});
							expect(decision.decisions).toHaveLength(2);
						}
						statusFault = undefined;

						const expiry = decision.assumptions.time;
						decision.assumptions.time = decision.receipt.validUntil;
						await expect(recover()).resolves.toMatchObject({
							outcome: "found",
						});
						expect(decision.decisions).toHaveLength(2);
						decision.assumptions.time = expiry;

						decision.assumptions.conflictsBeforeWrite = 4;
						await expect(recover()).resolves.toMatchObject({
							outcome: "found",
						});
						expect(decision.decisions).toHaveLength(2);
						expect(() => decision.retire()).toThrow();
						decision.assumptions.lostReplace = true;
					}
					await expect(recover()).resolves.toMatchObject({
						outcome: "found",
						status: "completed",
					});
					expect(decision.decisions).toHaveLength(
						verifyNativeRaces || !verifyNative ? 1 : 0,
					);
					await expect(recover()).resolves.toMatchObject({
						outcome: "found",
						status: "completed",
					});
					if (verifyNativeRaces) {
						expect(() => decision.retire()).toThrow();
						await decision.adoption.release(concurrentOwner);
					}
					if (verifyNative) expect(() => decision.retire()).not.toThrow();
					else expect(() => decision.retire()).toThrow();
					expect(
						paths.filter((path) => path.endsWith("/native-capability")),
					).toHaveLength(1);
					expect(
						paths.every((path) =>
							/\/(v6\/native-capability|v3\/status)$/.test(path),
						),
					).toBe(true);
					expect(readCiphertext).toHaveBeenCalledOnce();
					expect(await driver.sideEffectCount()).toBe(2);
				}
				if (verifyNative && !verifyNativeRaces) {
					Object.assign(h.claim, { executionStatus: "completed" });
					Object.assign(h.state, { executionStatus: "completed" });
					const request = { ...h.events(await h.authorize()), hostSessionRef };
					const signal = AbortSignal.timeout(5_000);
					const replay = driver.replayEvents.bind(driver);
					vi.spyOn(driver, "replayEvents").mockImplementation(
						async (...input) =>
							input[2] === "native-terminal"
								? []
								: [
										...(await replay(...input)),
										{
											schemaVersion: 1,
											cursor: "native-terminal",
											adapterEventKey: "native-terminal",
											executionId: h.claim.executionId,
											occurredAt: new Date(now).toISOString(),
											type: "completed",
											payload: { status: "completed" },
										},
									],
					);
					const stream = h.runtime.runtimeHost
						.events(request, signal)
						[Symbol.asyncIterator]();
					try {
						const page = await stream.next();
						expect(page.done).toBe(false);
						if (page.done)
							throw new Error("expected the original native event");
						Object.assign(h.state, { runtimeCursor: page.value.cursor });
						await h.runtime.runtimeHost.acknowledge?.(
							{
								...request,
								confirmedCursor: page.value.cursor,
							},
							signal,
						);
						const saved = runtimeStore.getSessionForQuery(
							hostSessionRef,
							binding,
							operation.executionDeliveryFence,
						).executionAuthorities?.[h.claim.executionId];
						expect(saved?.acknowledgedCursors).toContain(page.value.cursor);
						expect(paths).toContain("/internal/runtime/v4/events/read");
						expect(paths).toContain("/internal/runtime/v4/events/ack");
						expect(await driver.sideEffectCount()).toBe(2);
					} catch (error) {
						throw new Error(
							`Native event readback calls: ${paths.slice(0, 12).join(", ")}`,
							{ cause: error },
						);
					} finally {
						await stream.return?.(undefined);
					}
				}
				return;
			}
			if (restart) {
				await expect(
					h.runtime.runtimeHost.recoverOriginalStatus?.({
						...h.events(await h.authorize()),
						schemaVersion: 2,
						hostSessionRef,
					}),
				).resolves.toMatchObject({
					outcome: "found",
					status: terminalBeforeRestore ?? "running",
				});
				expect(restoreStatuses).toEqual(
					scopeCurrent && !expiresDuringRestore
						? [terminalBeforeRestore ? 403 : 200]
						: [],
				);
				expect(decision?.decisions).toHaveLength(lostRefusal ? 1 : 0);
				if (!lostRefusal) expect(() => decision?.retire()).not.toThrow();
				expect(readCiphertext).toHaveBeenCalledTimes(scopeCurrent ? 1 : 0);
				expect(await driver.sideEffectCount()).toBe(1);
				return;
			}
			if (stop) {
				Object.assign(h.claim, claim, {
					operation: "conversation.turn.stop.v1",
					stopRequestId: "original-stop",
				});
				Object.assign(h.state, { stopRequestId: "original-stop" });
				const authority = await h.authorize();
				await expect(
					h.runtime.runtimeHost.dispatch({
						...h.request(authority),
						hostSessionRef,
						operation: "turn.stop",
						stopRequestId: "original-stop",
					}),
				).resolves.toMatchObject({
					result: { outcome: "accepted", status: "cancelled" },
				});
				Object.assign(h.state, { latchedControlReason: "stop" });
			}
			const persisted: string[] = [];
			const dispatch = createProductionConversationDispatch({
				authorization: h.runtime.authorization,
				runtimeHost: h.runtime.runtimeHost,
				store: {
					claim: async () => ({ outcome: "claimed", claim }),
					prepareRuntimeDispatch: async () => true,
					recordRuntimeResponse: async ({ transition }) => {
						if (transition.executionStatus)
							Object.assign(h.state, {
								executionStatus: transition.executionStatus,
							});
						return true;
					},
					renew: async () => true,
					cancelUnaccepted: async () => {
						throw new Error("Original Turn was accepted");
					},
					retry: async () => true,
					finish: async () => true,
				},
				events: {
					async persist(command) {
						persisted.push(command.runtimeCursor);
						Object.assign(h.state, {
							runtimeCursor: command.runtimeCursor,
							...command.transition,
						});
						return {
							outcome: "accepted",
							event: {
								schemaVersion: 1,
								eventId: command.adapterEventKey,
								conversationId: command.conversationId,
								executionId: command.executionId,
								sequence: persisted.length,
								conversationCursor: persisted.length,
								occurredAt: command.occurredAt,
								event: command.event,
							},
						};
					},
				},
			});
			const result = await dispatch.dispatch({
				schemaVersion: 1,
				itemId: claim.itemId,
				workerId: claim.leaseOwner,
			});
			expect(paths).toContain("/internal/runtime/v3/status");
			if (hostStatus === "running" || hostStatus === "unknown") {
				expect(result.outcome).toBe("retry");
				expect(h.state.executionStatus).toBe(
					hostStatus === "running" ? "processing" : "unknown",
				);
				expect(paths.some((path) => path.includes("/events/"))).toBe(false);
				expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
			} else {
				expect(result.outcome).toBe("accepted");
				expect(persisted.length).toBeGreaterThan(0);
				expect(paths).toContain("/internal/runtime/v4/events/read");
				expect(paths).toContain("/internal/runtime/v4/events/ack");
				const saved = runtimeStore.getSessionForQuery(
					hostSessionRef,
					binding,
					claim.executionDeliveryFence,
				).executionAuthorities?.[claim.executionId];
				expect(saved?.acknowledgedCursors).toContain(persisted.at(-1));
			}
			expect(await driver.sideEffectCount()).toBe(
				stop || dispatchNative ? 2 : 1,
			);
			if (dispatchNative)
				expect(
					paths.filter((path) => path.endsWith("/native-capability")),
				).toHaveLength(1);
		} finally {
			h.runtime.close();
			await host.close();
			await rm(directory, { recursive: true, force: true });
		}
	},
	15_000,
);

describe("Trusted conversation Runtime adapter", () => {
	it("reads the original Host page after an active handoff receipt was lost", async () => {
		const h = harness();
		const dispatch = {
			requestId: "readback",
			traceId: "trace",
			agentId: "agent",
			actorId: "user",
			conversationId: "conversation",
			executionId: "execution",
			handoffId: "original-handoff",
			command: { kind: "view" as const },
		};
		const record = {
			handoffId: dispatch.handoffId,
			reason: "login",
			requestedAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60000).toISOString(),
		};
		const stored = {
			controlRecordId: "original-control",
			authorizationRecordId: "original-authorization",
			hostSessionRef: "host",
			turnId: "turn",
			authorizationRevision: "agent-7",
			deliveryFence: 5,
			event: {
				...record,
				type: "browser.handoff",
				status: "requested",
				binding: {
					subjectId: "user",
					agentId: "agent",
					conversationId: "conversation",
					executionId: "execution",
					sessionGeneration: 1,
					resourceFence: 7,
					workloadRevision: 3,
					imageDigest: "sha256:" + "a".repeat(64),
					capabilityVersion: 1,
					capabilityRevision: 1,
					pageRevision: 2,
				},
			},
		};
		const view = {
			frameId: crypto.randomUUID(),
			width: 320,
			height: 200,
			jpeg: "/9j/",
			inputKey: "a".repeat(160),
		};
		const reply = {
			schemaVersion: 3,
			hostSessionRef: "host",
			executionId: "execution",
			outcome: "accepted",
			record: { ...record, status: "active", operatorId: "user" },
			view,
		};
		const serviceToken = "synthetic-session-service";
		const registration = {
			hostPodUid: "workload-pod",
			sessionPodUid: "session-pod",
		};
		let storedRegistration: typeof registration | undefined = registration;
		let receivingPodUid = registration.sessionPodUid;
		const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
			const accepts = runtimeServiceVerifier({
				serviceToken,
				registeredPodUid: receivingPodUid,
			});
			if (accepts(new Headers(init?.headers).get("authorization") ?? undefined))
				return Response.json(reply);
			return Response.json(
				{
					schemaVersion: 1,
					code: "RUNTIME_SERVICE_UNAUTHORIZED",
					message: "Runtime service authentication failed",
					retryable: false,
					traceId: dispatch.traceId,
				},
				{ status: 401 },
			);
		});
		const binding = vi.fn().mockResolvedValue(stored);
		const reader = createBrowserHandoffPageReader({
			query: {
				readBrowserHandoffPageBinding: binding,
				readNativeMetadataRuntimeTargetScopeV1: vi
					.fn()
					.mockImplementation(async () => ({
						authorizationRevision: "agent-7",
						originalHostScopeRef: "host",
						sessionGeneration: 1,
						sandboxResource: { resourceFence: 7 },
						workloadState: h.record()?.workload,
						registeredRuntime: storedRegistration,
					})),
			},
			directory: h.directory,
			authorizations: {
				async readExecution() {
					const original = await h.authorizationStore.readExecution();
					return (
						original && { ...original, principal: original.boundary.principal }
					);
				},
			},
			async resolveRuntimeHost(input) {
				const target = await h.resolver(input);
				return {
					...target,
					serviceToken: input.registeredRuntime
						? registeredSessionPodToken(
								serviceToken,
								input.registeredRuntime.sessionPodUid,
							)
						: serviceToken,
				};
			},
			sandboxPolicy: {
				namespace: "synthetic",
				resourceConfigurationHash: "a".repeat(64),
			},
			signing: {
				issuer: "platform",
				workerId: "transport",
				keyId: "signing",
				privateKey: keys.privateKey,
			},
			fetch,
		});
		const read = () => reader(dispatch, new AbortController().signal);
		await expect(read()).resolves.toEqual({ record: reply.record, view });
		const sent = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
		expect(sent.handoff).toMatchObject({
			kind: "page",
			handoffId: "original-handoff",
			operatorId: "user",
			command: { kind: "view" },
		});
		expect(fetch).toHaveBeenCalledOnce();
		for (const registration of [
			undefined,
			{ hostPodUid: "workload-pod", sessionPodUid: "other-pod" },
		]) {
			storedRegistration = registration;
			await expect(read()).rejects.toMatchObject({
				code: "RUNTIME_SERVICE_UNAUTHORIZED",
			});
		}
		storedRegistration = registration;
		receivingPodUid = "replacement-pod";
		await expect(read()).rejects.toMatchObject({
			code: "RUNTIME_SERVICE_UNAUTHORIZED",
		});
		receivingPodUid = registration.sessionPodUid;
		for (const wrongRecord of [
			{ ...reply.record, operatorId: "other" },
			{ ...reply.record, handoffId: "another" },
		]) {
			fetch.mockResolvedValueOnce(
				Response.json({ ...reply, record: wrongRecord }),
			);
			await expect(read()).resolves.toBeUndefined();
		}
		fetch.mockImplementationOnce(async () => {
			binding.mockResolvedValue({
				...stored,
				event: { ...stored.event, status: "revoked" },
			});
			return Response.json(reply);
		});
		await expect(read()).resolves.toBeUndefined();
		binding.mockResolvedValue({ ...stored, controlRecordId: null });
		await expect(read()).resolves.toMatchObject({
			record: { status: "requested" },
		});
		expect(fetch).toHaveBeenCalledTimes(7);
	});
	it.each(["skill", "command"] as const)(
		"accepts the Core native %s operation at the Worker boundary",
		async (capabilityKind) => {
			const h = harness();
			const record = h.record();
			if (!record?.workload?.verified) throw new Error("missing workload");
			const customSource = {
				kind: "custom" as const,
				imageDigest: `sha256:${"a".repeat(64)}`,
				admissionRevision: "admission-1",
				interactionMode: "self-managed" as const,
				connectionEnabled: false as const,
			};
			Object.assign(record.workload.candidate.configuration, {
				source: customSource,
			});
			Object.assign(record.workload.verified.configuration, {
				source: customSource,
			});
			Object.assign(h.claim, {
				operation: "conversation.native-capability.invoke.v1",
				input: null,
				messageId: null,
				modelConfigurationRevision: null,
				modelOptionId: null,
				reasoningLevel: null,
				nativeCapability: {
					agentId: "agent",
					actorId: "user",
					channelId: "web",
					turnId: "turn",
					capabilityId: "a".repeat(64),
					capabilityKind,
					directoryRevision: "b".repeat(64),
					parameters: "summarize files",
					parametersDigest: "c".repeat(64),
					capabilitySourceVersion: "1.0.0",
				},
			});
			const runtimeGrant = await h.authorize();
			const request = runtimeRequest(h.claim, {
				schemaVersion: 1,
				agentId: h.claim.agentId,
				actorId: h.claim.actorId,
				channelId: h.claim.channelId,
				conversationId: h.claim.conversationId,
				executionId: h.claim.executionId,
				turnId: h.claim.turnId,
				sessionGeneration: h.claim.sessionGeneration,
				authorizationRevision: h.claim.authorizationRevision,
				runtimeGrant,
			});

			expect(request.operation).toBe("native-capability.invoke");
			await expect(
				h.runtime.runtimeHost.dispatch(request),
			).resolves.toMatchObject({
				result: { outcome: "accepted" },
			});
			const nativeCall = h.fetcher.mock.calls.find(([url]) =>
				String(url).endsWith("/native-capability"),
			);
			expect(nativeCall).toBeDefined();
			expect(JSON.parse(nativeCall?.[1]?.body as string)).toMatchObject({
				capabilityKind,
			});
			h.runtime.close();
		},
	);

	it("records bounded event-drain stage timings without payloads", async () => {
		const observations: ConversationDrainStageObservationV1[] = [];
		const h = harness(1, async () => true, {
			recordDrainStage: (observation) => observations.push(observation),
		});
		Object.assign(h.claim, {
			executionStatus: "completed",
			runtimeTerminalEventSeen: true,
			runtimeCursor: "committed",
		});
		Object.assign(h.state, {
			executionStatus: "completed",
			runtimeCursor: "committed",
		});
		const reference = await h.authorize();
		h.fetcher.mockImplementation(async (url) => {
			const path = String(url);
			if (path.endsWith("/events/stream")) {
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			if (path.endsWith("/events/ack"))
				return new Response(
					JSON.stringify({
						schemaVersion: 3,
						executionId: "execution",
						confirmedCursor: "committed",
					}),
				);
			throw new Error(`Unexpected drain timing request: ${path}`);
		});
		const stream = h.runtime.runtimeHost
			.events({ ...h.events(reference), afterCursor: "caller-cursor" })
			[Symbol.asyncIterator]();
		expect((await stream.next()).done).toBe(true);
		Object.assign(h.state, { runtimeCursor: "committed" });
		await h.runtime.runtimeHost.acknowledge?.({
			...h.events(reference),
			confirmedCursor: "committed",
		});
		expect(
			new Set(observations.map((observation) => observation.operationRef)),
		).toEqual(new Set(["drain.prepare", "drain.host_read", "drain.ack"]));
		for (const observation of observations) {
			expect(observation.outcome).toBe("completed");
			expect(observation.durationMs).toBeGreaterThanOrEqual(0);
			expect(observation.conversationId).toBe("conversation");
			expect(observation.executionId).toBe("execution");
		}
		h.runtime.close();
	});

	it("rechecks the trusted Worker identity when resolver outputs share a mutable object", async () => {
		const h = harness();
		const target = {
			baseUrl: "http://runtime.test",
			serviceToken: "synthetic-transport-proof",
			workerId: "transport",
		};
		const grant = await h.authorize();
		let resolutions = 0;
		h.resolver.mockClear();
		h.resolver.mockImplementation(async () => {
			if (++resolutions === 3) target.workerId = "other-worker";
			return target;
		});
		try {
			await expect(
				h.runtime.runtimeHost.dispatch(
					h.request(grant),
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code: "RUNTIME_ROUTE_STALE" });
			expect(h.resolver).toHaveBeenCalledTimes(3);
			expect(h.fetcher).not.toHaveBeenCalled();
		} finally {
			h.runtime.close();
		}
	});
	it("rejects a changed Connection snapshot at the final route recheck without dispatch", async () => {
		const h = harness();
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp/v1",
			consumerId: "platform-worker",
			audience: "connection-api",
			egressProfile: { ref: "egress-platform", revision: "r1" },
		};
		const approval = {
			schemaVersion: 1 as const,
			configFingerprint:
				"26062a8f8e5a003ff8047fead83d76c254d9b54834ca5348fb7e4ceee67d205b",
			egressEnforced: true as const,
			source: { ref: "platform-deployment", revision: "r1" },
		};
		const first = resolveApprovedConnectionConsumerTargetV1(profile, approval);
		const changed = resolveApprovedConnectionConsumerTargetV1(profile, {
			...approval,
			source: { ...approval.source, revision: "r2" },
		});
		if (!first || !changed) throw new Error("Expected approved snapshots");
		const stableTarget = {
			baseUrl: "http://runtime.test",
			serviceToken: "synthetic-transport-proof",
			workerId: "transport",
			connectionConsumer: first,
		};
		const changedTarget = { ...stableTarget, connectionConsumer: changed };
		const grant = await h.authorize();
		h.resolver.mockClear();
		h.resolver
			.mockResolvedValueOnce(stableTarget)
			.mockResolvedValueOnce(stableTarget)
			.mockResolvedValueOnce(changedTarget);
		try {
			await expect(
				h.runtime.runtimeHost.dispatch(
					h.request(grant),
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code: "RUNTIME_ROUTE_STALE" });
			expect(h.resolver).toHaveBeenCalledTimes(3);
			expect(h.fetcher).not.toHaveBeenCalled();
		} finally {
			h.runtime.close();
		}
	});
	it.each(["web", "partner:channel", "wecom_bot:bot", "wecom_app:app"])(
		"does not authorize %s without a current channel authority",
		async (channelId) => {
			const h = harness(1, null);
			const record = h.record();
			if (!record) throw new Error("missing authorization");
			Object.assign(h.claim, { channelId });
			Object.assign(record.boundary, { channelId });
			expect(
				await h.runtime.authorization.authorize({ ...h.claim, claim: h.claim }),
			).toEqual({ outcome: "unavailable" });
			expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
			expect(h.record()?.revokedAt).toBeNull();
			expect(h.fetcher).not.toHaveBeenCalled();
			h.runtime.close();
		},
	);
	it("rechecks configured channel authority before issuing a business Grant", async () => {
		let current = true;
		const channelAuthorizationCurrent = vi.fn(async () => current);
		const h = harness(1, channelAuthorizationCurrent);
		const record = h.record();
		if (!record) throw new Error("missing authorization");
		Object.assign(h.claim, { channelId: "partner:channel" });
		Object.assign(record.boundary, { channelId: "partner:channel" });
		const reference = await h.authorize();
		expect(channelAuthorizationCurrent).toHaveBeenCalled();
		current = false;
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(reference)),
		).rejects.toMatchObject({ code: "AUTHORIZATION_REVOKED" });
		expect(
			h.fetcher.mock.calls.some(([url]) => String(url).endsWith("/turns")),
		).toBe(false);
		expect(h.sent().claims).toMatchObject({
			purpose: "control",
			reason: "authorization_revoked",
		});
		h.runtime.close();
	});
	it("recovers principal-only history using migration control with no current identity or new boundary", async () => {
		const h = harness();
		const original = h.useLegacy();
		h.directory.resolveUser.mockRejectedValue(
			new Error("directory unavailable"),
		);
		const decision = await h.runtime.authorization.authorize({
			...h.claim,
			claim: h.claim,
		});
		expect(decision).toMatchObject({
			outcome: "allowed",
			authority: { actorId: "user", controlOnly: true },
		});
		if (decision.outcome !== "allowed")
			throw new Error("missing legacy context");
		const reference = decision.authority.runtimeGrant;
		await h.runtime.runtimeHost.recoverOriginalStatus?.({
			...h.events(reference),
			schemaVersion: 2,
			hostSessionRef: "host",
		});
		expect(h.sent().claims).toMatchObject({
			principal: { kind: "user", id: "user" },
			purpose: "control",
			controlRecordId: "verified-migration",
			reason: "recovery",
			allowedCommands: ["session.status"],
		});
		expect(h.sent().claims).not.toHaveProperty("authorizationRecordId");
		expect(h.sent().body).not.toHaveProperty("input");
		expect(h.sent().body).not.toHaveProperty("recovery");
		Object.assign(h.state, { runtimeCursor: "committed" });
		h.setLegacy({ ...original, runtimeCursor: "committed" });
		await h.runtime.runtimeHost.acknowledge?.({
			...h.events(reference),
			confirmedCursor: "committed",
		});
		expect(
			verify(JSON.parse(h.fetcher.mock.calls[1]?.[1]?.body as string).grant)
				.claims,
		).toMatchObject({
			purpose: "control",
			controlRecordId: "verified-migration",
			allowedCommands: ["events.ack"],
		});
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		expect(h.record()).toBeNull();
		h.runtime.close();
	});
	it("never upgrades a principal-only context to business after current roles or a boundary change", async () => {
		const h = harness();
		const currentRecord = h.record();
		h.useLegacy();
		const reference = await h.authorize();
		h.setRecord(currentRecord);
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(reference)),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
		await expect(
			h.runtime.runtimeHost.renewAuthorization?.(h.events(reference)),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
		expect(h.fetcher).not.toHaveBeenCalled();
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("does not dispatch principal-only submitted work or supplementary instructions", async () => {
		const h = harness();
		const original = h.useLegacy();
		Object.assign(h.state, { executionStatus: "submitted" });
		h.setLegacy({ ...original, executionStatus: "submitted" });
		expect(
			(await h.runtime.authorization.authorize({ ...h.claim, claim: h.claim }))
				.outcome,
		).toBe("unavailable");
		Object.assign(h.claim, { operation: "conversation.turn.supplement.v1" });
		expect(
			(await h.runtime.authorization.authorize({ ...h.claim, claim: h.claim }))
				.outcome,
		).toBe("denied");
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("uses only original persisted stop control for principal-only history", async () => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.turn.stop.v1",
			stopRequestId: "original-stop",
			deliveryFence: 3,
		});
		Object.assign(h.state, { stopPending: true });
		h.useLegacy();
		const reference = await h.authorize();
		await h.runtime.runtimeHost.dispatch({
			...h.events(reference),
			operation: "turn.stop",
			stopRequestId: "original-stop",
			deliveryFence: 3,
			executionDeliveryFence: 2,
		});
		expect(h.sent().claims).toMatchObject({
			purpose: "control",
			controlRecordId: "verified-migration",
			reason: "recovery",
			operation: {
				kind: "stop",
				id: "original-stop",
				deliveryFence: 3,
				executionDeliveryFence: 2,
			},
		});
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it.each([
		"principal",
		"application",
		"agentId",
		"channelId",
		"conversationId",
		"executionId",
		"turnId",
		"sessionGeneration",
		"hostSessionRef",
		"originalOperationDigest",
		"deliveryFence",
	])(
		"rejects a legacy %s mismatch without reading current roles",
		async (field) => {
			const h = harness();
			const original = h.useLegacy();
			const changed =
				field === "principal"
					? { originalPrincipal: { kind: "user", id: "other" } }
					: field === "application"
						? { originalPrincipal: { kind: "application", id: "user" } }
						: {
								[field]:
									field === "sessionGeneration" || field === "deliveryFence"
										? 99
										: field === "originalOperationDigest"
											? "b".repeat(43)
											: "other",
							};
			h.setLegacy({
				...original,
				...changed,
			} as ConversationLegacyControlRecoveryV2);
			expect(
				(
					await h.runtime.authorization.authorize({
						...h.claim,
						claim: h.claim,
					})
				).outcome,
			).toBe("denied");
			expect(h.directory.resolveUser).not.toHaveBeenCalled();
			expect(h.fetcher).not.toHaveBeenCalled();
			h.runtime.close();
		},
	);
	it("fails closed when migration evidence disappears or is replaced before a control send", async () => {
		const h = harness();
		const original = h.useLegacy();
		const reference = await h.authorize();
		h.setLegacy(null);
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(reference),
				schemaVersion: 2,
			}),
		).rejects.toMatchObject({
			code: "TASK_AUTHORIZATION_PROVENANCE_UNAVAILABLE",
		});
		h.setLegacy({ ...original, migrationRecordId: "different-migration" });
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(reference),
				schemaVersion: 2,
			}),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_BINDING_INVALID" });
		expect(h.fetcher).not.toHaveBeenCalled();
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it.each([
		"missing",
		"phase",
		"configuration",
		"lifecycle",
		"fence",
		"readiness",
	])("does not dispatch or renew a stale %s workload", async (change) => {
		const h = harness();
		const context = await h.authorize();
		const record = h.record();
		if (!record?.workload) throw new Error("missing fixture");
		h.setRecord({
			...record,
			...(change === "readiness"
				? { agent: { ...record.agent, serviceAvailability: "updating" } }
				: {}),
			workload:
				change === "missing"
					? null
					: {
							...record.workload,
							...(change === "phase" ? { phase: "observing" } : {}),
							...(change === "configuration"
								? { sourceConfigurationRevision: 2 }
								: {}),
							...(change === "lifecycle" ? { sourceLifecycleRevision: 2 } : {}),
							...(change === "fence" ? { fence: 2 } : {}),
						},
		});
		// Nothing reached the Runtime, so dispatch proves the Turn unsent (#1522).
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			notSent: true,
		});
		await expect(
			h.runtime.runtimeHost.renewAuthorization?.(h.events(context)),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			notSent: false,
		});
		expect(h.fetcher).not.toHaveBeenCalled();
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("rechecks workload authority after deployment route resolution", async () => {
		const h = harness();
		const context = await h.authorize();
		h.resolver.mockImplementation(async () => {
			const record = h.record();
			if (!record) throw new Error("missing fixture");
			h.setRecord({ ...record, configurationRevision: 2 });
			return {
				baseUrl: "http://runtime.test",
				serviceToken: "synthetic",
				workerId: "transport",
			};
		});
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toMatchObject({
			code: "RUNTIME_WORKLOAD_UNAVAILABLE",
			notSent: true,
		});
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("does not claim an operation unsent once the Runtime request was attempted (#1522)", async () => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.turn.stop.v1",
			stopRequestId: "original-stop",
			deliveryFence: 3,
		});
		Object.assign(h.state, { stopPending: true });
		h.useLegacy();
		const reference = await h.authorize();
		h.fetcher.mockImplementationOnce(async () => {
			throw new TypeError("connection reset after request write");
		});
		const failure = await h.runtime.runtimeHost
			.dispatch({
				...h.events(reference),
				operation: "turn.stop",
				stopRequestId: "original-stop",
				deliveryFence: 3,
				executionDeliveryFence: 2,
			})
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(h.fetcher).toHaveBeenCalled();
		expect(failure).toBeDefined();
		expect(failure).not.toMatchObject({ notSent: true });
		h.runtime.close();
	});
	it("uses recovery control to confirm committed events across configuration drift", async () => {
		const h = harness();
		const context = await h.authorize();
		const record = h.record();
		if (!record) throw new Error("missing fixture");
		h.setRecord({ ...record, configurationRevision: 2 });
		Object.assign(h.state, { runtimeCursor: "committed" });
		await h.runtime.runtimeHost.acknowledge?.({
			...h.events(context),
			confirmedCursor: "committed",
		});
		expect(h.sent().claims).toMatchObject({
			purpose: "control",
			reason: "recovery",
			allowedCommands: ["events.ack"],
		});
		expect(h.record()?.revokedAt).toBeNull();
		expect(h.sent().body).not.toHaveProperty("input");
		h.runtime.close();
	});
	it("recovers terminal history with original signed fences and cursor without business authority", async () => {
		const h = harness();
		Object.assign(h.claim, {
			deliveryFence: 7,
			executionStatus: "completed",
			runtimeCursor: "committed",
			runtimeTerminalEventSeen: true,
		});
		Object.assign(h.state, {
			executionStatus: "completed",
			runtimeCursor: "committed",
		});
		const record = h.record();
		if (!record) throw new Error("missing fixture");
		h.setRecord({ ...record, revokedAt: new Date(now), workload: null });
		h.directory.resolveUser.mockRejectedValue(
			new Error("directory unavailable"),
		);
		const context = await h.authorize();
		h.fetcher.mockImplementation(async (url) =>
			String(url).endsWith("/events/ack")
				? new Response(
						JSON.stringify({
							schemaVersion: 3,
							executionId: "execution",
							confirmedCursor: "committed",
						}),
					)
				: new Response("", {
						headers: { "content-type": "text/event-stream" },
					}),
		);
		const stream = h.runtime.runtimeHost
			.events({ ...h.events(context), afterCursor: "caller-cursor" })
			[Symbol.asyncIterator]();
		expect((await stream.next()).done).toBe(true);
		await h.runtime.runtimeHost.acknowledge?.({
			...h.events(context),
			confirmedCursor: "committed",
		});
		const sent = h.fetcher.mock.calls.map((call) => {
			const body = JSON.parse(call[1]?.body as string);
			return { body, claims: verify(body.grant).claims };
		});
		expect(sent).toHaveLength(2);
		for (const { body, claims } of sent) {
			expect(claims).toMatchObject({
				purpose: "control",
				reason: "recovery",
				principal: { kind: "user", id: "user" },
				agentId: "agent",
				conversationId: "conversation",
				executionId: "execution",
				turnId: "turn",
				sessionGeneration: 1,
				hostSessionRef: "host",
				operation: {
					kind: "execution",
					id: "execution",
					deliveryFence: 2,
					executionDeliveryFence: 2,
				},
			});
			expect(body).not.toHaveProperty("input");
		}
		expect(sent[0]?.claims).toMatchObject({
			allowedCommands: ["events.persist"],
			eventAccess: { command: "events.persist", afterCursor: "committed" },
		});
		expect(sent[1]?.claims).toMatchObject({
			allowedCommands: ["events.ack"],
			eventAccess: { command: "events.ack", confirmedCursor: "committed" },
		});
		expect(sent[0]?.claims.grantId).not.toBe(sent[1]?.claims.grantId);
		await expect(
			h.runtime.runtimeHost.dispatch({
				...h.request(context),
				deliveryFence: h.claim.deliveryFence,
				executionDeliveryFence: h.claim.executionDeliveryFence,
			}),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
		await expect(
			h.runtime.runtimeHost.renewAuthorization?.(h.events(context)),
		).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
		expect(h.fetcher).toHaveBeenCalledTimes(2);
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("uses the original Pod layout only for an already dispatched, unregistered Execution", async () => {
		const h = harness();
		Object.assign(h.state, {
			runtimeSubmitProtocol: "v2",
			originalSubmitHostSessionRef: "host",
		});
		const context = await h.authorize();
		const status = () =>
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(context),
				schemaVersion: 2,
				hostSessionRef: "host",
			});
		await status();
		expect(h.resolver.mock.calls.length).toBeGreaterThan(0);
		expect(
			h.resolver.mock.calls.every(([input]) => input.recoverPreRegistrationPod),
		).toBe(true);
		h.resolver.mockClear();
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toMatchObject({ code: "RELAY_KEY_UNAVAILABLE" });
		expect(h.resolver.mock.calls.length).toBeGreaterThan(0);
		expect(
			h.resolver.mock.calls.every(
				([input]) => !input.recoverPreRegistrationPod,
			),
		).toBe(true);
		h.resolver.mockClear();
		Object.assign(h.state, {
			registeredRuntime: {
				hostPodUid: "host-pod",
				sessionPodUid: "session-pod",
			},
		});
		await status();
		expect(h.resolver.mock.calls.length).toBeGreaterThan(0);
		expect(
			h.resolver.mock.calls.every(
				([input]) =>
					!input.recoverPreRegistrationPod &&
					input.registeredRuntime?.sessionPodUid === "session-pod",
			),
		).toBe(true);
		h.runtime.close();
	});
	it("does not send control after its database lease is lost during persistence", async () => {
		const h = harness();
		const context = await h.authorize();
		Object.assign(h.state, { stopPending: true });
		h.authorizationStore.recordControl.mockImplementation(async () => {
			h.store.readRuntimeState.mockResolvedValue(null);
			return { controlRecordId: "control-stop" };
		});
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(context),
				schemaVersion: 2,
				hostSessionRef: null,
			}),
		).rejects.toMatchObject({ code: "RUNTIME_FENCE_STALE" });
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("recovers a persisted stop without replaying an absent execution or requiring readiness", async () => {
		const h = harness();
		Object.assign(h.state, { hostSessionRef: null, stopPending: true });
		const record = h.record();
		if (!record) throw new Error("missing fixture");
		h.setRecord({ ...record, workload: null });
		const context = await h.authorize();
		h.fetcher.mockResolvedValue(
			new Response(
				JSON.stringify({
					schemaVersion: 1,
					code: "RUNTIME_ACCEPTANCE_UNKNOWN",
					message: "Runtime command acceptance could not be confirmed",
					retryable: true,
					traceId: "trace",
				}),
				{ status: 409 },
			),
		);
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(context),
				schemaVersion: 2,
				hostSessionRef: null,
			}),
		).rejects.toMatchObject({ code: "RUNTIME_ACCEPTANCE_UNKNOWN" });
		expect(h.sent().url).toBe(
			"http://runtime.test/internal/runtime/v3/original-binding",
		);
		expect(h.sent().claims).toMatchObject({
			purpose: "control",
			reason: "stop",
		});
		expect(h.sent().body).not.toHaveProperty("input");
		h.runtime.close();
	});
	it("recovers the durable ref under original stop authority before using normal status", async () => {
		const h = harness();
		Object.assign(h.state, {
			hostSessionRef: null,
			stopPending: true,
			executionStatus: "unknown",
		});
		const context = await h.authorize();
		h.fetcher.mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					schemaVersion: 3,
					executionId: "execution",
					outcome: "binding_found",
					hostSessionRef: "host",
				}),
			),
		);
		const request = {
			...h.events(context),
			schemaVersion: 2 as const,
			hostSessionRef: null,
		};
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.(request),
		).resolves.toEqual({
			schemaVersion: 2,
			executionId: "execution",
			outcome: "binding_found",
			hostSessionRef: "host",
		});
		expect(h.sent().claims).toMatchObject({
			purpose: "control",
			reason: "stop",
			allowedCommands: ["session.status"],
			operation: { deliveryFence: h.claim.executionDeliveryFence },
		});
		expect(h.sent().body).toMatchObject({
			hostSessionRef: null,
			originalOperationDigest: h.state.originalOperationDigest,
		});
		expect(h.sent().body).not.toHaveProperty("input");
		expect(h.sent().body).not.toHaveProperty("executionKey");
		Object.assign(h.state, { hostSessionRef: "host" });
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...request,
				hostSessionRef: "host",
			}),
		).resolves.toMatchObject({ outcome: "found", status: "running" });
		expect(String(h.fetcher.mock.calls[1]?.[0])).toBe(
			"http://runtime.test/internal/runtime/v3/status",
		);
		h.runtime.close();
	});
	it.each(["digest", "ref", "authority", "route", "lease"] as const)(
		"rejects binding recovery when %s changes during the Host read",
		async (change) => {
			const h = harness();
			Object.assign(h.state, { hostSessionRef: null, stopPending: true });
			h.store.readRuntimeState.mockImplementation(async () =>
				structuredClone(h.state),
			);
			const context = await h.authorize();
			h.fetcher.mockImplementationOnce(async () => {
				if (change === "digest")
					Object.assign(h.state, { originalOperationDigest: "b".repeat(43) });
				if (change === "ref")
					Object.assign(h.state, { hostSessionRef: "other" });
				if (change === "authority")
					h.authorizationStore.recordControl.mockResolvedValue({
						controlRecordId: "different-control",
					});
				if (change === "route") {
					const record = h.record();
					if (!record) throw new Error("missing fixture");
					h.setRecord({
						...record,
						configurationRevision: record.configurationRevision + 1,
					});
				}
				if (change === "lease")
					h.store.readRuntimeState.mockResolvedValue(null);
				return new Response(
					JSON.stringify({
						schemaVersion: 3,
						executionId: "execution",
						outcome: "binding_found",
						hostSessionRef: "host",
					}),
				);
			});
			await expect(
				h.runtime.runtimeHost.recoverOriginalStatus?.({
					...h.events(context),
					schemaVersion: 2,
					hostSessionRef: null,
				}),
			).rejects.toMatchObject({
				code:
					change === "route" ? "RUNTIME_ROUTE_STALE" : "RUNTIME_FENCE_STALE",
			});
			expect(h.fetcher).toHaveBeenCalledTimes(1);
			h.runtime.close();
		},
	);
	it.each(["error", "eof"] as const)(
		"recovers the original event cursor immediately after concurrent stop closes the business stream with %s",
		async (ending) => {
			vi.useFakeTimers();
			const timers = vi.spyOn(globalThis, "setTimeout");
			const h = harness(1_000);
			try {
				h.store.readRuntimeState.mockImplementation(async () =>
					structuredClone(h.state),
				);
				const context = await h.authorize();
				const started = {
					schemaVersion: 2,
					adapterEventKey: "model-started",
					cursor: "started",
					executionId: "execution",
					occurredAt: "2026-09-14T12:00:00Z",
					type: "operation",
					payload: {
						kind: "model",
						phase: "started",
						operationRef: "original-model",
						attemptRef: "original-attempt",
						model: {
							configVersion: "config-1",
							modelOptionId: "option",
							modelId: "model",
						},
					},
				};
				const interrupted = {
					...started,
					adapterEventKey: "model-interrupted",
					cursor: "interrupted",
					payload: { ...started.payload, phase: "unknown" },
				};
				const terminal = {
					schemaVersion: 1,
					adapterEventKey: "cancelled",
					cursor: "cancelled",
					executionId: "execution",
					occurredAt: "2026-09-14T12:00:01Z",
					type: "completed",
					payload: { status: "cancelled" },
				};
				const frame = (event: typeof started | typeof terminal) =>
					`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
				let oldPipe: ReadableStreamDefaultController<Uint8Array> | undefined;
				let eventRequests = 0;
				h.fetcher.mockImplementation(async (url, init) => {
					if (String(url).endsWith("/events/ack")) {
						const body = JSON.parse(init?.body as string);
						return new Response(
							JSON.stringify({
								schemaVersion: 3,
								executionId: "execution",
								confirmedCursor: body.confirmedCursor,
							}),
						);
					}
					if (!String(url).endsWith("/events/stream"))
						throw new Error("Recovery must not submit another Turn");
					eventRequests += 1;
					return new Response(
						eventRequests === 1
							? new ReadableStream<Uint8Array>({
									start(controller) {
										oldPipe = controller;
										controller.enqueue(
											new TextEncoder().encode(frame(started)),
										);
									},
								})
							: frame(interrupted) + frame(terminal),
						{ headers: { "content-type": "text/event-stream" } },
					);
				});
				const stream = h.runtime.runtimeHost
					.events(h.events(context))
					[Symbol.asyncIterator]();
				expect((await stream.next()).value).toEqual(started);
				Object.assign(h.state, {
					runtimeCursor: "started",
					executionStatus: "cancelled",
					stopPending: false,
				});
				if (!oldPipe) throw new Error("Expected the business event stream");
				if (ending === "error")
					oldPipe.error(new Error("old business grant stream closed"));
				else oldPipe.close();
				const next = stream.next().then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				);
				await vi.runAllTimersAsync();
				expect(await next).toEqual({
					value: { done: false, value: interrupted },
				});
				expect(timers.mock.calls.some((call) => call[1] === 1_000)).toBe(false);
				Object.assign(h.state, { runtimeCursor: "interrupted" });
				await h.runtime.runtimeHost.acknowledge?.({
					...h.events(context),
					confirmedCursor: "interrupted",
				});
				expect((await stream.next()).value).toEqual(terminal);
				Object.assign(h.state, { runtimeCursor: "cancelled" });
				await h.runtime.runtimeHost.acknowledge?.({
					...h.events(context),
					confirmedCursor: "cancelled",
				});
				expect((await stream.next()).done).toBe(true);
				const bodies = h.fetcher.mock.calls.map((call) =>
					JSON.parse(call[1]?.body as string),
				);
				expect(
					bodies.map(
						(body) => body.afterCursor ?? body.confirmedCursor ?? null,
					),
				).toEqual([null, "started", "interrupted", "cancelled"]);
				expect(verify(bodies[0].grant).claims.purpose).toBe("business");
				for (const body of bodies.slice(1)) {
					expect(verify(body.grant).claims).toMatchObject({
						purpose: "control",
						reason: "recovery",
						executionId: "execution",
						turnId: "turn",
						sessionGeneration: 1,
					});
					expect(body.operation.executionDeliveryFence).toBe(2);
				}
				expect(
					new Set(bodies.map((body) => verify(body.grant).claims.grantId)).size,
				).toBe(4);
			} finally {
				h.runtime.close();
				timers.mockRestore();
				vi.useRealTimers();
			}
		},
	);

	it.each([
		["cancelled", "stream"],
		["pending", "stream"],
		["cancelled", "ack"],
		["pending", "ack"],
		["cancelled", "lost lease"],
	] as const)(
		"releases an owned %s control drain interrupted by the heartbeat during %s",
		async (stop, pause) => {
			vi.useFakeTimers();
			vi.setSystemTime(now);
			const h = harness(1_000);
			let owned = false;
			let leaseExpiresAt: number | null = null;
			let status = "pending";
			let attempts = 0;
			const renewAuthorization = vi.spyOn(
				h.runtime.runtimeHost,
				"renewAuthorization",
			);
			const persisted: string[] = [];
			const acknowledged: string[] = [];
			const reachedControl = Promise.withResolvers<void>();
			let resumedControlReached = false;
			const releaseResumedControl = Promise.withResolvers<void>();
			const leaseDurationMs = 3_000;
			const store: ConversationDispatchStorePortV1 = {
				async claim() {
					owned = true;
					status = "processing";
					leaseExpiresAt = Date.now() + leaseDurationMs;
					attempts += 1;
					return {
						outcome: "claimed",
						claim: {
							...h.claim,
							deliveryFence: h.claim.deliveryFence + attempts - 1,
							executionStatus: h.state.executionStatus,
							stopPending: h.state.stopPending,
							runtimeCursor: h.state.runtimeCursor,
						},
					};
				},
				renew: vi.fn(async () => {
					if (!owned) return false;
					leaseExpiresAt = Date.now() + leaseDurationMs;
					return true;
				}),
				async prepareRuntimeDispatch() {
					return owned;
				},
				async cancelUnaccepted() {
					throw new Error("The original Turn was accepted");
				},
				async recordRuntimeResponse() {
					return owned;
				},
				retry: vi.fn(async () => {
					if (!owned || leaseExpiresAt === null || leaseExpiresAt <= Date.now())
						return false;
					owned = false;
					leaseExpiresAt = null;
					status = "retry_scheduled";
					return true;
				}),
				async finish() {
					if (!owned) return false;
					owned = false;
					leaseExpiresAt = null;
					status = "succeeded";
					return true;
				},
			};
			h.store.readRuntimeState.mockImplementation(async () =>
				owned ? structuredClone(h.state) : null,
			);
			const started = {
				schemaVersion: 2,
				adapterEventKey: "model-started",
				cursor: "started",
				executionId: "execution",
				occurredAt: "2026-09-14T12:00:00Z",
				type: "operation",
				payload: {
					kind: "model",
					phase: "started",
					operationRef: "original-model",
					attemptRef: "original-attempt",
					model: {
						configVersion: "config-1",
						modelOptionId: "option",
						modelId: "model",
					},
				},
			};
			// A tool fact is acknowledged as soon as it commits, because the Runtime
			// waits for that ACK; other facts share the terminal ACK (#1525).
			const tool = {
				...started,
				adapterEventKey: "tool-intent",
				cursor: "tool",
				payload: {
					kind: "tool",
					toolId: "connection.create_pr",
					operationRef: "original-tool",
					attemptRef: "original-tool-attempt",
					phase: "intent",
				},
			};
			const terminal = {
				schemaVersion: 1,
				adapterEventKey: "cancelled",
				cursor: "cancelled",
				executionId: "execution",
				occurredAt: "2026-09-14T12:00:01Z",
				type: "completed",
				payload: { status: "cancelled" },
			};
			const frame = (event: {
				readonly cursor: string;
				readonly type: string;
			}) =>
				`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
			h.fetcher.mockImplementation(async (url, init) => {
				const body = JSON.parse(init?.body as string);
				if (
					stop === "pending" &&
					attempts === 2 &&
					((pause === "stream" && String(url).endsWith("/events/stream")) ||
						(pause === "ack" && String(url).endsWith("/events/ack")))
				) {
					resumedControlReached = true;
					await new Promise<void>((resolve, reject) => {
						init?.signal?.throwIfAborted();
						void releaseResumedControl.promise.then(resolve);
						init?.signal?.addEventListener(
							"abort",
							() => reject(new Error("resumed control drain aborted")),
							{ once: true },
						);
					});
				}
				if (String(url).endsWith("/status"))
					return new Response(
						JSON.stringify({
							schemaVersion: 3,
							outcome: "found",
							hostSessionRef: "host",
							executionId: "execution",
							status: "running",
						}),
					);
				if (String(url).endsWith("/events/ack")) {
					if (
						pause === "ack" &&
						attempts === 1 &&
						body.confirmedCursor === "tool"
					) {
						reachedControl.resolve();
						await new Promise<never>((_resolve, reject) =>
							init?.signal?.addEventListener(
								"abort",
								() => reject(new Error("ACK aborted")),
								{ once: true },
							),
						);
					}
					acknowledged.push(body.confirmedCursor);
					return new Response(
						JSON.stringify({
							schemaVersion: 3,
							executionId: "execution",
							confirmedCursor: body.confirmedCursor,
						}),
					);
				}
				// A resumed drain first renews the running Turn's business
				// authority (#1888); that renewal precedes any stop below.
				if (String(url).endsWith("/authorizations/renew"))
					return new Response(
						JSON.stringify({
							schemaVersion: 3,
							executionId: "execution",
							expiresAt: Date.now() + 30_000,
						}),
					);
				if (!String(url).endsWith("/events/stream"))
					throw new Error("No new business operation may be dispatched");
				if (body.afterCursor === null) {
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(new TextEncoder().encode(frame(started)));
								Object.assign(h.state, {
									executionStatus:
										stop === "cancelled" ? "cancelled" : "processing",
									stopPending: stop === "pending",
								});
								controller.close();
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				if (attempts === 1 && pause !== "ack") {
					reachedControl.resolve();
					return new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								init?.signal?.addEventListener(
									"abort",
									() => controller.error(new Error("stream aborted")),
									{ once: true },
								);
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				return new Response(
					(body.afterCursor === "started" ? frame(tool) : "") + frame(terminal),
					{ headers: { "content-type": "text/event-stream" } },
				);
			});
			const useCase = createConversationDispatchUseCaseV1(
				{
					store,
					authorization: h.runtime.authorization,
					runtimeHost: h.runtime.runtimeHost,
					events: {
						async persist(command) {
							if (!owned) return { outcome: "stale" };
							if (!persisted.includes(command.runtimeCursor))
								persisted.push(command.runtimeCursor);
							Object.assign(h.state, {
								runtimeCursor: command.runtimeCursor,
								...(command.transition
									? { executionStatus: command.transition.executionStatus }
									: {}),
							});
							return {
								outcome: "accepted",
								event: {
									schemaVersion: 1,
									eventId: command.adapterEventKey,
									conversationId: command.conversationId,
									executionId: command.executionId,
									sequence: persisted.length,
									conversationCursor: persisted.length,
									occurredAt: command.occurredAt,
									event: command.event,
								},
							};
						},
					},
				},
				{ leaseDurationMs, retryDelayMs: 0 },
			);
			try {
				const command = {
					schemaVersion: 1 as const,
					itemId: h.claim.itemId,
					workerId: h.claim.leaseOwner,
				};
				const dispatch = useCase.dispatch(command);
				await reachedControl.promise;
				if (pause === "lost lease") owned = false;
				await vi.advanceTimersByTimeAsync(1_000);
				expect(await dispatch).toMatchObject(
					pause === "lost lease"
						? { outcome: "stale" }
						: { outcome: "retry", retryScheduled: true },
				);
				expect(store.renew).toHaveBeenCalledTimes(1);
				expect(store.retry).toHaveBeenCalledTimes(1);
				expect(store.retry).toHaveBeenCalledWith(
					expect.objectContaining({ transition: {} }),
				);
				expect(Date.now()).toBe(now + 1_000);
				// One renewal before the drain; the heartbeat then finds the stop.
				if (pause === "lost lease") {
					expect(renewAuthorization).toHaveBeenCalledTimes(1);
					expect(status).toBe("processing");
					return;
				}
				expect(renewAuthorization).toHaveBeenCalledTimes(2);
				expect(status).toBe("retry_scheduled");
				expect(leaseExpiresAt).toBeNull();
				expect(h.state.runtimeCursor).toBe(
					pause === "ack" ? "tool" : "started",
				);
				if (stop === "cancelled") {
					Object.assign(h.state, {
						executionStatus: "cancelled",
						stopPending: false,
					});
				}
				const resumed = useCase.dispatch(command);
				if (stop === "pending") {
					let settled = false;
					void resumed.then(() => {
						settled = true;
					});
					await vi.advanceTimersByTimeAsync(2_000);
					expect(resumedControlReached).toBe(true);
					expect(settled).toBe(false);
					expect(store.renew).toHaveBeenCalledTimes(3);
					expect(renewAuthorization).toHaveBeenCalledTimes(2);
					expect(leaseExpiresAt).toBe(Date.now() + leaseDurationMs);
					expect(h.state).toMatchObject({
						executionStatus: "processing",
						stopPending: true,
					});
					releaseResumedControl.resolve();
				}
				expect(await resumed).toMatchObject({
					outcome: "accepted",
				});
				expect(persisted).toEqual(["started", "tool", "cancelled"]);
				// The resumed claim re-acknowledges its committed cursor first.
				expect(acknowledged).toEqual(
					pause === "ack"
						? ["tool", "cancelled"]
						: ["started", "tool", "cancelled"],
				);
				expect(status).toBe("succeeded");
				const calls = h.fetcher.mock.calls.map((call) => ({
					url: String(call[0]),
					body: JSON.parse(call[1]?.body as string),
				}));
				// Only the first claim's pre-drain renewal, sent while the Turn was
				// still running, renews business authority; nothing is resubmitted.
				expect(
					calls
						.map((call) => call.url)
						.filter(
							(url) =>
								url.endsWith("/authorizations/renew") || url.endsWith("/turns"),
						),
				).toEqual([expect.stringMatching(/\/authorizations\/renew$/)]);
				expect(
					calls.findIndex((call) => call.url.endsWith("/authorizations/renew")),
				).toBeLessThan(
					calls.findIndex((call) => call.url.endsWith("/events/stream")),
				);
				for (const { body } of calls
					.filter(
						(call) =>
							call.url.endsWith("/events/stream") ||
							call.url.endsWith("/events/ack"),
					)
					.slice(1)) {
					expect(verify(body.grant).claims).toMatchObject({
						purpose: "control",
						executionId: h.claim.executionId,
						turnId: h.claim.turnId,
						sessionGeneration: h.claim.sessionGeneration,
					});
					expect(body.operation.executionDeliveryFence).toBe(
						h.claim.executionDeliveryFence,
					);
				}
			} finally {
				releaseResumedControl.resolve();
				h.runtime.close();
				renewAuthorization.mockRestore();
				vi.useRealTimers();
			}
		},
	);

	it.each(["business", "control", "lost lease"] as const)(
		"leaves a failed %s stream to the dispatcher when no owned business-to-control transition can recover it",
		async (state) => {
			const h = harness(1_000);
			try {
				if (state === "control")
					Object.assign(h.state, { executionStatus: "cancelled" });
				const context = await h.authorize();
				h.fetcher.mockImplementation(async () => {
					if (state === "lost lease")
						h.store.readRuntimeState.mockResolvedValue(null);
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.error(new Error("transport interrupted"));
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					);
				});
				await expect(
					h.runtime.runtimeHost
						.events(h.events(context))
						[Symbol.asyncIterator]()
						.next(),
				).rejects.toMatchObject({
					code:
						state === "lost lease"
							? "RUNTIME_FENCE_STALE"
							: "RUNTIME_UNAVAILABLE",
				});
				expect(h.fetcher).toHaveBeenCalledTimes(1);
			} finally {
				h.runtime.close();
			}
		},
	);

	it("reconnects with a fresh grant from the Platform committed cursor and preserves operation facts", async () => {
		const h = harness();
		const context = await h.authorize();
		const first = {
			schemaVersion: 2,
			adapterEventKey: "model-fact",
			cursor: "first",
			executionId: "execution",
			occurredAt: "2026-09-14T12:00:00Z",
			type: "operation",
			payload: {
				kind: "model",
				phase: "started",
				operationRef: "model-operation",
				attemptRef: "attempt",
				model: {
					configVersion: "config-1",
					modelOptionId: "option",
					modelId: "model",
				},
			},
		};
		const terminal = {
			schemaVersion: 1,
			adapterEventKey: "completed-fact",
			cursor: "last",
			executionId: "execution",
			occurredAt: "2026-09-14T12:00:01Z",
			type: "completed",
			payload: { status: "completed" },
		};
		h.fetcher.mockImplementation(async (_url, init) => {
			const body = JSON.parse(init?.body as string);
			const event = body.afterCursor === "first" ? terminal : first;
			return new Response(
				`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
				{
					headers: { "content-type": "text/event-stream" },
				},
			);
		});
		const stream = h.runtime.runtimeHost
			.events(h.events(context))
			[Symbol.asyncIterator]();
		expect((await stream.next()).value).toEqual(first);
		Object.assign(h.state, { runtimeCursor: "first" });
		expect((await stream.next()).value).toEqual(terminal);
		expect((await stream.next()).done).toBe(true);
		const bodies = h.fetcher.mock.calls.map((call) =>
			JSON.parse(call[1]?.body as string),
		);
		expect(bodies.map((body) => body.afterCursor)).toEqual([null, "first"]);
		expect(verify(bodies[0].grant).claims.grantId).not.toBe(
			verify(bodies[1].grant).claims.grantId,
		);
		h.runtime.close();
	});
	it("rejects historical standard business after a fresh directory check", async () => {
		const h = harness();
		const context = await h.authorize();
		const before = h.directory.resolveUser.mock.calls.length;
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toMatchObject({ code: "RELAY_KEY_UNAVAILABLE" });
		expect(h.directory.resolveUser.mock.calls.length).toBeGreaterThan(before);
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("rechecks authorization immediately before signing the runtime grant", async () => {
		const h = harness();
		const context = await h.authorize();
		let reads = 0;
		h.store.readRuntimeState.mockImplementation(async () => {
			reads += 1;
			if (reads === 3) h.setUser(null);
			return h.state;
		});
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toMatchObject({ code: "RUNTIME_ROUTE_STALE" });
		expect(h.fetcher).not.toHaveBeenCalled();
		expect(h.authorizationStore.recordControl).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "authorization_revoked" }),
		);
		h.runtime.close();
	});
	it("turns post-authorization revocation into body-free persisted control", async () => {
		const h = harness();
		const context = await h.authorize();
		Object.assign(h.state, { requiredCheckpointSequence: 5 });
		h.setUser(null);
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toThrow();
		expect(h.authorizationStore.recordControl).toHaveBeenCalledWith(
			expect.objectContaining({
				authorizationRecordId: "original-authorization",
				reason: "authorization_revoked",
				workerId: "instance",
			}),
		);
		expect(h.sent().url).toContain("/v3/status");
		expect(h.sent().body).toHaveProperty("requiredCheckpointSequence", 5);
		expect(h.sent().body).not.toHaveProperty("input");
		expect(h.sent().claims).toMatchObject({
			purpose: "control",
			controlRecordId: "control-authorization_revoked",
		});
		expect(h.fetcher).toHaveBeenCalledTimes(1);
		h.runtime.close();
	});
	it("denies absent provenance and an application sharing the user's ID", async () => {
		const h = harness();
		const record = h.record();
		h.setRecord(null);
		expect(
			(await h.runtime.authorization.authorize({ ...h.claim, claim: h.claim }))
				.outcome,
		).toBe("denied");
		if (!record) throw new Error("missing fixture");
		h.setRecord({
			...record,
			boundary: {
				...record.boundary,
				principal: { kind: "application", id: "user" },
			},
		});
		expect(
			(await h.runtime.authorization.authorize({ ...h.claim, claim: h.claim }))
				.outcome,
		).toBe("denied");
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("does not renew on identity unavailability or invent a revocation", async () => {
		const h = harness();
		const context = await h.authorize();
		h.directory.resolveUser.mockRejectedValue(
			new Error("synthetic-sensitive-error"),
		);
		await expect(
			h.runtime.runtimeHost.renewAuthorization?.(h.events(context)),
		).rejects.toThrow("TASK_IDENTITY_UNAVAILABLE");
		expect(h.fetcher).not.toHaveBeenCalled();
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("keeps a user stop pending when the current identity cannot be resolved", async () => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.turn.stop.v1",
			stopRequestId: "stop",
		});
		Object.assign(h.state, { stopPending: true, hostSessionRef: "host" });
		h.directory.resolveUser.mockRejectedValue(new Error("directory down"));
		expect(
			await h.runtime.authorization.authorize({ ...h.claim, claim: h.claim }),
		).toEqual({ outcome: "unavailable" });
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("marks an unaccepted business stop as control-only", async () => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.turn.stop.v1",
			executionStatus: "submitted",
			stopPending: true,
			stopRequestId: "stop",
		});
		const decision = await h.runtime.authorization.authorize({
			...h.claim,
			claim: h.claim,
		});
		expect(decision).toMatchObject({
			outcome: "allowed",
			authority: { controlOnly: true },
		});
		h.runtime.close();
	});
	it("leaves a stop on an accepted Turn on the Runtime path", async () => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.turn.stop.v1",
			executionStatus: "processing",
			stopPending: true,
			stopRequestId: "stop",
		});
		const decision = await h.runtime.authorization.authorize({
			...h.claim,
			claim: h.claim,
		});
		expect(decision).toMatchObject({ outcome: "allowed" });
		if (decision.outcome !== "allowed") throw new Error("stop was not allowed");
		expect(decision.authority).not.toHaveProperty("controlOnly");
		h.runtime.close();
	});
	it("rechecks identity before sending a previously authorized user stop", async () => {
		const h = harness();
		Object.assign(h.claim, {
			operation: "conversation.turn.stop.v1",
			stopRequestId: "stop",
		});
		Object.assign(h.state, { stopPending: true, hostSessionRef: "host" });
		const context = await h.authorize();
		h.authorizationStore.recordControl.mockClear();
		h.directory.resolveUser.mockRejectedValue(new Error("directory down"));
		await expect(
			h.runtime.runtimeHost.dispatch({
				...h.request(context),
				operation: "turn.stop",
				stopRequestId: "stop",
			}),
		).rejects.toThrow("TASK_IDENTITY_UNAVAILABLE");
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("uses persisted control after revocation without depending on the user's directory", async () => {
		const h = harness();
		const context = await h.authorize();
		const record = h.record();
		if (!record) throw new Error("missing fixture");
		h.setRecord({ ...record, revokedAt: new Date(now) });
		h.directory.resolveUser.mockRejectedValue(new Error("directory down"));
		await expect(
			h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(context),
				schemaVersion: 2,
				hostSessionRef: null,
			}),
		).resolves.toMatchObject({ outcome: "found" });
		expect(h.sent().claims.purpose).toBe("control");
		expect(h.sent().body).not.toHaveProperty("recovery");
		h.runtime.close();
	});
	it("signs ACK only for the Platform committed cursor", async () => {
		const h = harness();
		const context = await h.authorize();
		Object.assign(h.state, { runtimeCursor: "committed" });
		await h.runtime.runtimeHost.acknowledge?.({
			...h.events(context),
			confirmedCursor: "uncommitted",
		});
		expect(h.fetcher).not.toHaveBeenCalled();
		await h.runtime.runtimeHost.acknowledge?.({
			...h.events(context),
			confirmedCursor: "committed",
		});
		expect(h.sent().claims).toMatchObject({
			allowedCommands: ["events.ack"],
			eventAccess: {
				command: "events.ack",
				consumer: "platform_worker_persistence",
				confirmedCursor: "committed",
			},
		});
		h.runtime.close();
	});
	it("rejects copied authorization references and stale leases", async () => {
		const h = harness();
		const context = await h.authorize();
		await expect(
			h.runtime.runtimeHost.dispatch(h.request({ ...(context as object) })),
		).rejects.toThrow();
		h.store.readRuntimeState.mockResolvedValue(null);
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("does not persist stop control for a caller-replaced operation", async () => {
		const h = harness();
		const context = await h.authorize();
		await expect(
			h.runtime.runtimeHost.dispatch({
				...h.request(context),
				operation: "turn.stop",
				stopRequestId: "forged-stop",
			}),
		).rejects.toMatchObject({ code: "RUNTIME_FENCE_STALE" });
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("does not send if the lease expires during route resolution", async () => {
		const h = harness();
		const context = await h.authorize();
		h.resolver.mockImplementation(async () => {
			h.store.readRuntimeState.mockResolvedValue(null);
			return {
				baseUrl: "http://runtime.test",
				serviceToken: "synthetic",
				workerId: "transport",
			};
		});
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
		h.runtime.close();
	});
	it("aborts outstanding dependency waits on close", async () => {
		const h = harness();
		const context = await h.authorize();
		h.resolver.mockImplementation(() => new Promise(() => {}));
		const pending = expect(
			h.runtime.runtimeHost.dispatch(h.request(context)),
		).rejects.toThrow();
		await vi.waitFor(() => expect(h.resolver).toHaveBeenCalled());
		h.runtime.close();
		await pending;
		expect(h.fetcher).not.toHaveBeenCalled();
	});
});

describe("durable generation isolation Worker wiring", () => {
	it.each(["accepted-task", "legacy-control"] as const)(
		"signs cancellation from the original %s control proof without directory authority",
		async (source) => {
			const h = harness();
			if (source === "legacy-control") h.useLegacy();
			Object.assign(h.state, {
				generationIsolation: {
					operationId: "generation:conversation:1",
					controlRecordId: "persisted-isolation-control",
					originalPrincipal: { kind: "user", id: "user" },
				},
			});
			h.directory.resolveUser.mockRejectedValue(
				new Error("Directory is unavailable after original user revocation"),
			);
			h.fetcher.mockImplementation(async (_url, init) => {
				const request = JSON.parse(init?.body as string);
				return new Response(
					JSON.stringify({
						schemaVersion: 3,
						hostSessionRef: "host",
						operationId: request.operation.id,
						result: { outcome: "accepted", status: "cancelled" },
					}),
				);
			});
			try {
				const grant = await h.authorize();
				const response = await h.runtime.runtimeHost.cancelGeneration?.(
					h.events(grant),
				);
				expect(response).toMatchObject({
					operationId: "generation:conversation:1",
					result: { outcome: "accepted", status: "cancelled" },
				});
				expect(h.sent()).toMatchObject({
					url: "http://runtime.test/internal/runtime/v3/generations/cancel",
					claims: {
						principal: { kind: "user", id: "user" },
						purpose: "control",
						reason: "generation_isolation",
						controlRecordId: "persisted-isolation-control",
						allowedCommands: ["generation.cancel"],
						operation: { kind: "generation", id: "generation:conversation:1" },
					},
				});
				expect(h.directory.resolveUser).not.toHaveBeenCalled();
				expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
			} finally {
				h.runtime.close();
			}
		},
	);

	it("drains one persisted event snapshot during isolation without a reconnect loop", async () => {
		const h = harness();
		Object.assign(h.state, {
			generationIsolation: {
				operationId: "generation:conversation:1",
				controlRecordId: "isolation",
				originalPrincipal: { kind: "user", id: "user" },
			},
		});
		h.fetcher.mockResolvedValue(
			new Response("", { headers: { "content-type": "text/event-stream" } }),
		);
		try {
			const grant = await h.authorize();
			const stream = h.runtime.runtimeHost.drainGenerationEvents?.(
				h.events(grant),
			);
			if (!stream) throw new Error("Missing generation event drain");
			const items = [];
			for await (const event of stream) items.push(event);
			expect(items).toEqual([]);
			expect(h.fetcher).toHaveBeenCalledTimes(1);
			expect(h.sent().claims).toMatchObject({
				purpose: "control",
				reason: "generation_isolation",
				allowedCommands: ["events.persist"],
			});
		} finally {
			h.runtime.close();
		}
	});
});

describe("explicit original Turn archive proof", () => {
	it.each(["none", "digest", "pod", "pvc"] as const)(
		"rechecks the signed original operation after the Host responds (drift=%s)",
		async (drift) => {
			const h = harness();
			const originalOperationDigest = h.state.originalOperationDigest;
			Object.assign(h.claim, {
				archiveRecovery: { intentId: "archive-intent", preflightFence: 1 },
				executionStatus: "completed",
				stopPending: true,
			});
			Object.assign(h.state, {
				executionStatus: "completed",
				stopPending: true,
			});
			let podUid = "original-pod";
			let pvcUid = "original-pvc";
			h.resolver.mockImplementation(async () => ({
				baseUrl: "http://runtime.test",
				serviceToken: "synthetic-transport-proof",
				workerId: "transport",
				archiveTarget: {
					podUid,
					pvcUid,
					resourceFence: 1,
					sourceResourceFence: 1,
				},
			}));
			h.fetcher.mockImplementation(async () => {
				if (drift === "digest")
					Object.assign(h.state, { originalOperationDigest: "b".repeat(43) });
				if (drift === "pod") podUid = "replacement-pod";
				if (drift === "pvc") pvcUid = "replacement-pvc";
				return Response.json({
					schemaVersion: 3,
					executionId: "execution",
					hostSessionRef: "host",
					outcome: "found",
					status: "completed",
				});
			});
			try {
				const grant = await h.authorize();
				const proof = h.runtime.runtimeHost.recoverOriginalStatus?.({
					...h.events(grant),
					schemaVersion: 2,
				});
				if (drift !== "none") {
					await expect(proof).rejects.toMatchObject({
						code: "RUNTIME_ROUTE_STALE",
					});
				} else {
					await expect(proof).resolves.toMatchObject({
						outcome: "found",
						status: "completed",
					});
				}
				expect(
					h.resolver.mock.calls.every(
						([route]) =>
							route.purpose === "control" &&
							route.requireSandboxObservation === true,
					),
				).toBe(true);
				expect(
					h.resolver.mock.calls.some(
						([route]) =>
							route.skipControlReadiness !== true &&
							route.reuseSignedReadiness !== true,
					),
				).toBe(true);
				expect(h.fetcher).toHaveBeenCalledTimes(1);
				const body = JSON.parse(String(h.fetcher.mock.calls[0]?.[1]?.body));
				expect(body.originalOperationDigest).toBe(originalOperationDigest);
				expect(verify(body.grant).claims).toMatchObject({
					purpose: "control",
					allowedCommands: ["session.status"],
				});
				expect(body).not.toHaveProperty("input");
			} finally {
				h.runtime.close();
			}
		},
	);
});

it("checks the archive authority again after the Runtime acknowledges a committed cursor", async () => {
	const h = harness();
	Object.assign(h.claim, {
		archiveRecovery: { intentId: "archive-intent" },
		executionStatus: "completed",
	});
	Object.assign(h.state, {
		executionStatus: "completed",
		runtimeCursor: "committed",
	});
	h.resolver.mockResolvedValue({
		baseUrl: "http://runtime.test",
		serviceToken: "synthetic-transport-proof",
		workerId: "transport",
		archiveTarget: {
			podUid: "original-pod",
			pvcUid: "original-pvc",
			resourceFence: 1,
			sourceResourceFence: 1,
		},
	});
	h.fetcher.mockImplementation(async () => {
		h.store.readRuntimeState.mockResolvedValue(null);
		return Response.json({
			schemaVersion: 3,
			executionId: "execution",
			confirmedCursor: "committed",
		});
	});
	try {
		const grant = await h.authorize();
		await expect(
			h.runtime.runtimeHost.acknowledge?.({
				...h.events(grant),
				confirmedCursor: "committed",
			}),
		).rejects.toMatchObject({ code: "RUNTIME_FENCE_STALE" });
		expect(h.fetcher).toHaveBeenCalledTimes(1);
	} finally {
		h.runtime.close();
	}
});

describe("explicit historical metadata delivery", () => {
	it.each([false, true])(
		"signs one marker for query, replay and ACK with archive-only authority (isolation=%s)",
		async (isolating) => {
			const h = harness();
			const marker = {
				id: "history-pass",
				requestedAt: now,
				originalStatus: "failed" as const,
			};
			Object.assign(h.claim, {
				metadataRecovery: marker,
				executionStatus: "completed",
				runtimeCursor: "committed",
				deliveryFence: 9,
				stopPending: true,
			});
			Object.assign(h.state, {
				metadataRecovery: marker,
				executionStatus: "completed",
				runtimeCursor: "committed",
				stopPending: true,
				...(isolating
					? {
							generationIsolation: {
								operationId: "generation:conversation:1",
								controlRecordId: "other-execution-isolation",
								originalPrincipal: { kind: "user", id: "user" },
							},
						}
					: {}),
			});
			h.directory.resolveUser.mockRejectedValue(new Error("unavailable"));
			const context = await h.authorize();
			h.fetcher.mockImplementation(async (url) =>
				String(url).endsWith("/events/ack")
					? new Response(
							JSON.stringify({
								schemaVersion: 3,
								executionId: "execution",
								confirmedCursor: "committed",
							}),
						)
					: String(url).endsWith("/status")
						? new Response(
								JSON.stringify({
									schemaVersion: 3,
									executionId: "execution",
									hostSessionRef: "host",
									outcome: "found",
									status: "completed",
								}),
							)
						: new Response("", {
								headers: { "content-type": "text/event-stream" },
							}),
			);
			await h.runtime.runtimeHost.recoverOriginalStatus?.({
				...h.events(context),
				schemaVersion: 2,
			});
			for await (const _event of h.runtime.runtimeHost.events(
				h.events(context),
			)) {
				throw new Error("unexpected event");
			}
			await h.runtime.runtimeHost.acknowledge?.({
				...h.events(context),
				confirmedCursor: "committed",
			});
			for (const [, init] of h.fetcher.mock.calls) {
				const body = JSON.parse(init?.body as string);
				expect(body.requestId).toBe("history-pass");
				expect(body).not.toHaveProperty("input");
				expect(verify(body.grant).claims).toMatchObject({
					purpose: "control",
					reason: isolating ? "generation_isolation" : "recovery",
					operation: { deliveryFence: 2, executionDeliveryFence: 2 },
				});
			}
			expect(h.fetcher).toHaveBeenCalledTimes(3);
			expect(h.directory.resolveUser).not.toHaveBeenCalled();
			await expect(
				h.runtime.runtimeHost.renewAuthorization?.(h.events(context)),
			).rejects.toMatchObject({ code: "TASK_AUTHORIZATION_CONTROL_ONLY" });
			Object.assign(h.state, {
				metadataRecovery: { ...marker, id: "next-pass" },
			});
			await expect(
				h.runtime.runtimeHost.acknowledge?.({
					...h.events(context),
					confirmedCursor: "committed",
				}),
			).rejects.toMatchObject({ code: "RUNTIME_FENCE_STALE" });
			h.runtime.close();
		},
	);
});

function installationHarness(
	runtimeOrigin = "https://runtime.test:3443/",
	patBinding = false,
	select: (
		configuration: RuntimeOAuthConfigurationV1,
	) => Pick<
		NonNullable<ConversationRuntimeOptionsV2["connectionInstallation"]>,
		| "configuration"
		| "configurationsByAgent"
		| "configurationsByAgentAndPrincipal"
	> = (configuration) => ({ configuration }),
	agentId = "agent",
) {
	const profile = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.test",
		mcpPath: "/mcp",
		consumerId: agentId === "agent" ? "platform" : agentId,
		audience: "mcp",
		egressProfile: { ref: "egress", revision: "r1" },
	};
	const approved = resolveApprovedConnectionConsumerTargetV1(profile, {
		schemaVersion: 1,
		configFingerprint: connectionConsumerProfileFingerprintV1(profile),
		source: { ref: "deployment", revision: "r1" },
		egressEnforced: true,
	});
	if (!approved) throw Error("Missing approved test profile");
	const configuration = {
		schemaVersion: 1 as const,
		ref: agentId === "agent" ? "oauth" : `oauth-${agentId}`,
		revision: "r1",
		clientId: agentId === "agent" ? "client" : `client-${agentId}`,
		issuer: "https://connection.test/",
		authorizationEndpoint: "https://connection.test/oauth/authorize",
		tokenEndpoint: "https://connection.test/oauth/token",
		revocationEndpoint: "https://connection.test/oauth/revoke",
		callbackUrl: "https://platform.test/callback",
		runtimeOrigin,
		resource: approved.url,
		scope: "mcp" as const,
		configFingerprint: approved.configFingerprint,
		source: approved.source,
		...(patBinding
			? {
					patBinding: {
						consumerId: "platform",
						bindingEndpoint:
							"https://connection.test/api/v1/connection/pat-bindings",
					},
				}
			: {}),
	};
	const installationAuthorize = vi.fn<
		NonNullable<
			ConversationRuntimeOptionsV2["connectionInstallation"]
		>["authorize"]
	>(async (input, _signal, finalCheck) => {
		await finalCheck();
		return {
			...input,
			revision: "confirmation-r1",
			scope: input.scope,
			...(patBinding ? { connectionPrincipalId: "connection-user" } : {}),
		};
	});
	const h = harness(
		1,
		undefined,
		{
			connectionInstallation: {
				...select(configuration),
				authorize: installationAuthorize,
			},
		},
		agentId,
	);
	Object.assign(h.state, { runtimeSubmitProtocol: "v4" });
	Object.assign(h.state, {
		sandboxResource: {
			sandbox: {
				schemaVersion: 1,
				sandboxId: "sandbox",
				agentId,
				sessionId: "conversation",
				principal: { kind: "user", id: "user" },
				channelId: "web",
				generation: 1,
				resourceName: "runtime",
				workspaceScope: "sandbox",
			},
			resourceFence: 1,
			desiredState: "running",
			status: "ready",
			policy: null,
			observation: {
				status: "ready",
				resources: [
					{
						kind: "Pod",
						namespace: "test",
						name: "runtime",
						uid: "pod-current",
						resourceVersion: "1",
					},
				],
			},
		},
	});
	h.resolver.mockResolvedValue({
		baseUrl: `http://${new URL(runtimeOrigin).hostname}:3003`,
		serviceToken: "synthetic-transport-proof",
		workerId: "transport",
		connectionConsumer: approved,
	});
	h.fetcher.mockResolvedValue(
		Response.json({
			schemaVersion: 1,
			authorizationId: "authorization-a",
			phase: "awaiting_callback",
			expiresAt: now + 600_000,
			...(patBinding
				? {
						authorizationUrl:
							"https://connection.test/connection/pat-bindings/state-a",
						callbackStateHash: "b".repeat(64),
					}
				: {
						authorizationUrl:
							`https://connection.test/oauth/authorize?response_type=code&client_id=${configuration.clientId}&redirect_uri=https%3A%2F%2Fplatform.test%2Fcallback&scope=mcp&resource=https%3A%2F%2Fconnection.test%2Fmcp&code_challenge_method=S256&state=` +
							"a".repeat(64) +
							"&code_challenge=" +
							"a".repeat(43),
					}),
		}),
	);
	return { ...h, approved, configuration, installationAuthorize };
}

it("sends a separately authorized installation request from the original Worker execution", async () => {
	const h = installationHarness();
	const { approved } = h;
	try {
		const runtimeGrant = await h.authorize();
		const result = await h.runtime.connectionInstallation.request({
			execution: h.events(runtimeGrant),
			authorizationId: "authorization-a",
			command: "begin",
		});
		expect(result.phase).toBe("awaiting_callback");
		const call = h.fetcher.mock.calls[0];
		expect(String(call?.[0])).toBe(
			"https://runtime.test:3443/internal/runtime/oauth/v1/begin",
		);
		const body = JSON.parse(String(call?.[1]?.body));
		const verifyOAuth = createRuntimeOAuthGrantVerifier({
			key: keys.publicKey,
			keyId: "signing",
			issuer: "platform",
			workerId: "transport",
			scope: {
				agentId: "agent",
				sandboxId: "sandbox",
				podUid: "pod-current",
				sessionGeneration: 1,
				configFingerprint: approved.configFingerprint,
				source: approved.source,
				oauthConfiguration: { ref: "oauth", revision: "r1" },
			},
			principal: { kind: "user", id: "user" },
			now: () => now,
		});
		expect(verifyOAuth(body)).toMatchObject({
			purpose: "connection_installation",
			command: "begin",
			principal: { kind: "user", id: "user" },
			reference: {
				agentId: "agent",
				conversationId: "conversation",
				executionId: "execution",
				sessionGeneration: 1,
			},
		});
		expect(body).not.toHaveProperty("input");
		expect(body).not.toHaveProperty("token");
	} finally {
		await h.runtime.close();
	}
});

it("signs the approved Connection principal for a standard OAuth installation", async () => {
	const h = installationHarness();
	h.installationAuthorize.mockImplementation(
		async (input, _signal, finalCheck) => {
			await finalCheck();
			return {
				...input,
				revision: "confirmation-r1",
				connectionPrincipalId: "connection-user",
			};
		},
	);
	try {
		const runtimeGrant = await h.authorize();
		const result = await h.runtime.connectionInstallation.request({
			execution: h.events(runtimeGrant),
			authorizationId: "authorization-a",
			command: "begin",
		});
		expect(result.phase).toBe("awaiting_callback");
		const body = JSON.parse(String(h.fetcher.mock.calls[0]?.[1]?.body));
		const claims = JSON.parse(
			Buffer.from(body.grant.token.split(".")[1], "base64url").toString(),
		);
		expect(claims.connectionPrincipalId).toBe("connection-user");
		expect(claims.principal).toEqual({ kind: "user", id: "user" });
	} finally {
		await h.runtime.close();
	}
});

it.each(["", null, 42])(
	"refuses an invalid approved OAuth principal %j before sending",
	async (connectionPrincipalId) => {
		const h = installationHarness();
		h.installationAuthorize.mockImplementation(
			async (input, _signal, finalCheck) => {
				await finalCheck();
				return {
					...input,
					revision: "confirmation-r1",
					connectionPrincipalId: connectionPrincipalId as unknown as string,
				};
			},
		);
		try {
			const runtimeGrant = await h.authorize();
			await expect(
				h.runtime.connectionInstallation.request({
					execution: h.events(runtimeGrant),
					authorizationId: "authorization-a",
					command: "begin",
				}),
			).rejects.toMatchObject({ code: "CONNECTION_INSTALLATION_UNAVAILABLE" });
			expect(h.fetcher).not.toHaveBeenCalled();
		} finally {
			await h.runtime.close();
		}
	},
);

it("accepts PAT begin callback metadata once and keeps confirm/status responses clean", async () => {
	const h = installationHarness("https://runtime.test:3443/", true);
	const responses = [
		{
			schemaVersion: 1,
			authorizationId: "authorization-a",
			phase: "awaiting_callback",
			expiresAt: now + 600_000,
			authorizationUrl:
				"https://connection.test/connection/pat-bindings/state-a",
			callbackStateHash: "b".repeat(64),
		},
		{
			schemaVersion: 1,
			authorizationId: "authorization-a",
			phase: "awaiting_verification",
			expiresAt: now + 600_000,
		},
		{
			schemaVersion: 1,
			authorizationId: "authorization-a",
			phase: "awaiting_verification",
			expiresAt: now + 600_000,
		},
	];
	h.fetcher.mockImplementation(async () => {
		const response = responses.shift();
		if (!response) throw new Error("unexpected PAT request");
		return Response.json(response);
	});
	const runtimeGrant = await h.authorize();
	try {
		const begin = await h.runtime.connectionInstallation.request({
			execution: h.events(runtimeGrant),
			authorizationId: "authorization-a",
			command: "begin",
		});
		expect(begin.callbackStateHash).toMatch(/^[a-f0-9]{64}$/);
		expect(begin.authorizationUrl).toContain("/connection/pat-bindings/");

		const confirm = await h.runtime.connectionInstallation.request({
			execution: h.events(runtimeGrant),
			authorizationId: "authorization-a",
			command: "confirm",
		});
		expect(confirm.phase).toBe("awaiting_verification");
		expect(confirm).not.toHaveProperty("callbackStateHash");
		expect(confirm).not.toHaveProperty("authorizationUrl");

		const status = await h.runtime.connectionInstallation.request({
			execution: h.events(runtimeGrant),
			authorizationId: "authorization-a",
			command: "status",
		});
		expect(status.phase).toBe("awaiting_verification");
		expect(status).not.toHaveProperty("callbackStateHash");
		expect(status).not.toHaveProperty("authorizationUrl");
	} finally {
		await h.runtime.close();
	}
});

it("preserves command attempt ownership through the installation authorization", async () => {
	const h = installationHarness();
	const runtimeGrant = await h.authorize();
	try {
		await h.runtime.connectionInstallation.request({
			execution: h.events(runtimeGrant),
			authorizationId: "authorization-a",
			command: "begin",
			commandId: "command-a",
			attemptId: "attempt-a",
			attemptOwner: "worker-a",
		});
		expect(h.installationAuthorize).toHaveBeenCalledWith(
			expect.objectContaining({
				commandId: "command-a",
				attemptId: "attempt-a",
				attemptOwner: "worker-a",
			}),
			expect.anything(),
			expect.any(Function),
		);
	} finally {
		await h.runtime.close();
	}
});

it("rejects installation without an independent platform confirmation or deployment config", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	h.installationAuthorize.mockResolvedValue(null);
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(grant),
				authorizationId: "authorization-a",
				command: "confirm",
			}),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
	const unconfigured = harness();
	const context = await unconfigured.authorize();
	try {
		await expect(
			unconfigured.runtime.connectionInstallation.request({
				execution: unconfigured.events(context),
				authorizationId: "authorization-a",
				command: "begin",
			}),
		).rejects.toThrow();
		expect(unconfigured.fetcher).not.toHaveBeenCalled();
	} finally {
		await unconfigured.runtime.close();
	}
});

it("rejects Connection installation over an ordinary Session's read-only status route", async () => {
	const h = installationHarness();
	const context = await h.authorize();
	h.resolver.mockResolvedValue({
		baseUrl: "http://runtime.test:3003",
		serviceToken: "synthetic-transport-proof",
		workerId: "transport",
		connectionConsumer: h.approved,
		originalStatusOnly: true,
	});
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(context),
				authorizationId: "authorization-a",
				command: "begin",
			}),
		).rejects.toThrow();
		expect(h.installationAuthorize).not.toHaveBeenCalled();
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
});

it("rejects revocation while independent installation confirmation is being resolved", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	h.installationAuthorize.mockImplementation(async (input) => {
		h.setUser(null);
		return { ...input, revision: "r1" };
	});
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(grant),
				authorizationId: "authorization-a",
				command: "confirm",
			}),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
});

it("rejects an independent confirmation for another user or installation scope", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	h.installationAuthorize.mockImplementation(async (input) => ({
		...input,
		principal: { kind: "user", id: "foreign" },
		revision: "r1",
	}));
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(grant),
				authorizationId: "authorization-a",
				command: "confirm",
			}),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
});

it("rejects approval revision drift before issuing an installation wire grant", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	let checks = 0;
	h.installationAuthorize.mockImplementation(async (input) => ({
		...input,
		revision: ++checks === 1 ? "r1" : "r2",
	}));
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(grant),
				authorizationId: "authorization-a",
				command: "begin",
			}),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
});

it("rejects a changed Pod receipt during independent confirmation", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	h.installationAuthorize.mockImplementation(async (input) => {
		const resource = h.state.sandboxResource?.observation?.resources[0];
		if (resource) Object.assign(resource, { uid: "pod-replacement" });
		return { ...input, revision: "r1" };
	});
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(grant),
				authorizationId: "authorization-a",
				command: "begin",
			}),
		).rejects.toThrow();
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
});

it.each(["unknown", "completed", "failed", "cancelled"] as const)(
	"does not start installation in a %s execution",
	async (executionStatus) => {
		const h = installationHarness();
		const grant = await h.authorize();
		Object.assign(h.state, { executionStatus });
		try {
			await expect(
				h.runtime.connectionInstallation.request({
					execution: h.events(grant),
					authorizationId: "authorization-a",
					command: "begin",
				}),
			).rejects.toThrow();
			expect(h.fetcher).not.toHaveBeenCalled();
		} finally {
			await h.runtime.close();
		}
	},
);

it.each(["redirect", "lost", "foreign", "oversize", "url", "secret"])(
	"rejects %s responses and never retries the install request",
	async (behavior) => {
		const h = installationHarness();
		const grant = await h.authorize();
		h.fetcher.mockImplementation(async () => {
			if (behavior === "lost") throw Error("synthetic private transport data");
			if (behavior === "redirect")
				return new Response(null, {
					status: 302,
					headers: { location: "https://foreign.test" },
				});
			if (behavior === "oversize") return new Response("x".repeat(16_385));
			return Response.json({
				schemaVersion: 1,
				authorizationId:
					behavior === "foreign" ? "another-transaction" : "authorization-a",
				phase: "awaiting_callback",
				expiresAt: now + 600_000,
				...(behavior === "secret"
					? { token: "synthetic-token" }
					: { authorizationUrl: "https://foreign.test/authorize" }),
			});
		});
		try {
			await expect(
				h.runtime.connectionInstallation.request({
					execution: h.events(grant),
					authorizationId: "authorization-a",
					command: "begin",
				}),
			).rejects.toMatchObject({
				code: "CONNECTION_INSTALLATION_UNAVAILABLE",
				retryable: false,
			});
			expect(h.fetcher).toHaveBeenCalledTimes(1);
		} finally {
			await h.runtime.close();
		}
	},
);

it("sends the actual dedicated JWS over verified HTTPS to the Host verifier", async () => {
	const tls = await runtimeTlsFixture();
	let server: ReturnType<typeof createHttpsServer> | undefined;
	let h: ReturnType<typeof installationHarness> | undefined;
	let received = 0;
	try {
		server = createHttpsServer(
			{ cert: tls.cert, key: tls.key },
			async (req, res) => {
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(Buffer.from(chunk));
				const request = JSON.parse(Buffer.concat(chunks).toString());
				if (!h) throw Error("Missing controlled Worker");
				const verify = createRuntimeOAuthGrantVerifier({
					key: keys.publicKey,
					keyId: "signing",
					issuer: "platform",
					workerId: "transport",
					principal: { kind: "user", id: "user" },
					now: () => now,
					scope: {
						agentId: "agent",
						sandboxId: "sandbox",
						podUid: "pod-current",
						sessionGeneration: 1,
						configFingerprint: h.approved.configFingerprint,
						source: h.approved.source,
						oauthConfiguration: { ref: "oauth", revision: "r1" },
					},
				});
				const claims = verify(request);
				received++;
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						schemaVersion: 1,
						authorizationId: claims.authorizationId,
						phase: "awaiting_confirmation",
						expiresAt: now + 600_000,
					}),
				);
			},
		);
		await new Promise<void>((resolve) =>
			server?.listen(0, "127.0.0.1", resolve),
		);
		h = installationHarness(
			`https://localhost:${(server.address() as AddressInfo).port}/`,
		);
		h.fetcher.mockImplementation(
			async (url, init) =>
				new Promise<Response>((resolve, reject) => {
					const req = httpsRequest(
						new URL(String(url)),
						{
							ca: tls.ca,
							family: 4,
							method: init?.method,
							headers: Object.fromEntries(new Headers(init?.headers)),
							signal: init?.signal ?? undefined,
						},
						(res) => {
							const parts: Buffer[] = [];
							res.on("data", (part) => parts.push(Buffer.from(part)));
							res.on("end", () =>
								resolve(
									new Response(Buffer.concat(parts).toString(), {
										status: res.statusCode,
									}),
								),
							);
						},
					);
					req.on("error", reject);
					req.end(String(init?.body));
				}),
		);
		const grant = await h.authorize();
		const result = await h.runtime.connectionInstallation.request({
			execution: h.events(grant),
			authorizationId: "authorization-a",
			command: "confirm",
		});
		expect(result.phase).toBe("awaiting_confirmation");
		expect(received).toBe(1);
	} finally {
		await h?.runtime.close();
		if (server) {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server?.close(() => resolve()));
		}
		await tls.cleanup();
	}
});

it("cancels a pending independent confirmation without sending or keeping the Worker open", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	let started!: () => void;
	const reached = new Promise<void>((resolve) => {
		started = resolve;
	});
	let finish!: (value: null) => void;
	h.installationAuthorize.mockImplementation(async () => {
		started();
		return new Promise((resolve) => {
			finish = resolve;
		});
	});
	const request = h.runtime.connectionInstallation.request({
		execution: h.events(grant),
		authorizationId: "authorization-a",
		command: "begin",
	});
	const rejected = expect(request).rejects.toMatchObject({
		code: "RUNTIME_INTERRUPTED",
		retryable: true,
	});
	await reached;
	await h.runtime.close();
	await rejected;
	finish(null);
	expect(h.fetcher).not.toHaveBeenCalled();
});

it("rejects unapproved URL parameters in an otherwise approved authorization redirect", async () => {
	const h = installationHarness();
	const grant = await h.authorize();
	h.fetcher.mockResolvedValue(
		Response.json({
			schemaVersion: 1,
			authorizationId: "authorization-a",
			phase: "awaiting_callback",
			expiresAt: now + 600_000,
			authorizationUrl:
				"https://connection.test/oauth/authorize?access_token=synthetic-private-value",
		}),
	);
	try {
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(grant),
				authorizationId: "authorization-a",
				command: "begin",
			}),
		).rejects.toMatchObject({
			code: "CONNECTION_INSTALLATION_UNAVAILABLE",
			retryable: false,
		});
	} finally {
		await h.runtime.close();
	}
});

describe("Platform API task authorization with the deployed channel authority (#2469)", () => {
	// 真实装配里的渠道授权钩子来自 WeCom 协调器；没有启动 WeCom Worker，等同于未配置 WeCom。
	const coordinator = createWecomDeploymentCoordinatorV1({
		databaseUrl: "postgres://fixture",
		configuration: {},
	});
	const useGrant = (
		overrides: Partial<CurrentTaskApiUseGrantV1> = {},
	): CurrentTaskApiUseGrantV1 => ({
		principal: { kind: "user", id: "user" },
		grantType: "use",
		agentId: "agent",
		authorizationRevision: "grant-1",
		revoked: false,
		...overrides,
	});
	function apiHarness(grant: CurrentTaskApiUseGrantV1 | null) {
		const h = harness(
			1,
			(record, signal) =>
				coordinator.channelAuthorizationCurrent(record, signal),
			{ resolveCurrentApiUseGrant: async () => grant },
		);
		const record = h.record();
		if (!record) throw new Error("fixture record is missing");
		Object.assign(h.claim, { channelId: "api" });
		h.setRecord({
			...record,
			boundary: {
				...record.boundary,
				channelId: "api",
				accessSources: [{ kind: "api-use", useGrantRevision: "grant-1" }],
			},
		});
		return h;
	}
	const authorizeDecision = (h: ReturnType<typeof apiHarness>) =>
		h.runtime.authorization.authorize({ ...h.claim, claim: h.claim });

	it("keeps an API task authorized while its use grant is current", async () => {
		const h = apiHarness(useGrant());
		expect((await authorizeDecision(h)).outcome).toBe("allowed");
		expect(h.authorizationStore.recordControl).not.toHaveBeenCalled();
		h.runtime.close();
	});

	it.each([
		["revoked", { revoked: true }],
		["replaced by a newer grant", { authorizationRevision: "grant-2" }],
		["granted for another Agent", { agentId: "another-agent" }],
		["granted to another user", { principal: { kind: "user", id: "other" } }],
	] as const)(
		"still revokes an API task whose use grant is %s",
		async (_name, overrides) => {
			const h = apiHarness(
				useGrant(overrides as Partial<CurrentTaskApiUseGrantV1>),
			);
			await authorizeDecision(h);
			// 执行已在处理中：授权失效表现为写入 authorization_revoked 控制记录，随后只剩控制用途。
			expect(h.authorizationStore.recordControl).toHaveBeenCalledWith(
				expect.objectContaining({ reason: "authorization_revoked" }),
			);
			h.runtime.close();
		},
	);

	it("still revokes an API task without any use grant or for a disabled user", async () => {
		const missing = apiHarness(null);
		await authorizeDecision(missing);
		expect(missing.authorizationStore.recordControl).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "authorization_revoked" }),
		);
		missing.runtime.close();
		const disabled = apiHarness(useGrant());
		disabled.setUser({
			schemaVersion: 1,
			userId: "user",
			accountStatus: "disabled",
			organizationIds: [],
			authorizationRevision: "identity-9",
		});
		await authorizeDecision(disabled);
		expect(disabled.authorizationStore.recordControl).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "authorization_revoked" }),
		);
		disabled.runtime.close();
	});
});

it.each(["agent-a", "agent-b"])(
	"signs installation commands with the verified %s configuration",
	async (agentId) => {
		const h = installationHarness(
			"https://runtime.test:3443/",
			false,
			(c) => ({
				configurationsByAgent: {
					[agentId]: c,
					other: { ...c, ref: "other-oauth", clientId: "other-client" },
				},
			}),
			agentId,
		);
		try {
			const runtimeGrant = await h.authorize();
			await h.runtime.connectionInstallation.request({
				execution: h.events(runtimeGrant),
				authorizationId: "authorization-a",
				command: "begin",
			});
			expect(h.fetcher).toHaveBeenCalledTimes(1);
			const body = JSON.parse(String(h.fetcher.mock.calls[0]?.[1]?.body));
			const verifyOAuth = createRuntimeOAuthGrantVerifier({
				key: keys.publicKey,
				keyId: "signing",
				issuer: "platform",
				workerId: "transport",
				scope: {
					agentId,
					sandboxId: "sandbox",
					podUid: "pod-current",
					sessionGeneration: 1,
					configFingerprint: h.approved.configFingerprint,
					source: h.approved.source,
					oauthConfiguration: { ref: `oauth-${agentId}`, revision: "r1" },
				},
				principal: { kind: "user", id: "user" },
				now: () => now,
			});
			expect(verifyOAuth(body)).toMatchObject({
				reference: { agentId },
				oauthConfiguration: { ref: `oauth-${agentId}` },
			});
		} finally {
			await h.runtime.close();
		}
	},
);

it.each(["alice", "bob"])(
	"selects only the verified %s client for the same Agent",
	async (userId) => {
		let selected: RuntimeOAuthConfigurationV1 | undefined;
		const h = installationHarness(
			"https://runtime.test:3443/",
			false,
			(base) => {
				const configFor = (id: string) => {
					const c = { ...base, ref: `oauth-${id}`, clientId: `client-${id}` };
					return { ...c, revision: runtimeOAuthConfigurationRevisionV1(c) };
				};
				const configurations = {
					alice: configFor("alice"),
					bob: configFor("bob"),
				};
				selected = configurations[userId as "alice" | "bob"];
				return { configurationsByAgentAndPrincipal: { agent: configurations } };
			},
		);
		try {
			if (!selected) throw Error("missing configuration");
			Object.assign(h.claim, { actorId: userId });
			const record = h.record();
			if (!record) throw Error("missing authorization");
			Object.assign(record.boundary, {
				principal: { kind: "user", id: userId },
			});
			h.setUser({
				schemaVersion: 1,
				userId,
				accountStatus: "active",
				organizationIds: ["team"],
				authorizationRevision: "identity-8",
			});
			if (!h.state.sandboxResource) throw Error("missing Sandbox");
			Object.assign(h.state.sandboxResource.sandbox, {
				principal: { kind: "user", id: userId },
			});
			const url = new URL("https://connection.test/oauth/authorize");
			url.search = new URLSearchParams({
				response_type: "code",
				client_id: selected.clientId,
				redirect_uri: selected.callbackUrl,
				resource: selected.resource,
				scope: "mcp",
				code_challenge_method: "S256",
				state: "a".repeat(64),
				code_challenge: "a".repeat(43),
			}).toString();
			h.fetcher.mockResolvedValue(
				Response.json({
					schemaVersion: 1,
					authorizationId: "authorization-a",
					phase: "awaiting_callback",
					expiresAt: now + 600000,
					authorizationUrl: url.toString(),
				}),
			);
			const runtimeGrant = await h.authorize();
			await h.runtime.connectionInstallation.request({
				execution: h.events(runtimeGrant),
				authorizationId: "authorization-a",
				command: "begin",
			});
			const scope = { ref: selected.ref, revision: selected.revision };
			expect(h.installationAuthorize).toHaveBeenCalledWith(
				expect.objectContaining({
					principal: { kind: "user", id: userId },
					scope: expect.objectContaining({ oauthConfiguration: scope }),
				}),
				expect.any(AbortSignal),
				expect.any(Function),
			);
			const body = JSON.parse(String(h.fetcher.mock.calls[0]?.[1]?.body));
			expect(body.oauthConfiguration).toEqual(scope);
			const claims = JSON.parse(
				Buffer.from(body.grant.token.split(".")[1], "base64url").toString(),
			);
			expect(claims.principal).toEqual({ kind: "user", id: userId });
			expect(claims.oauthConfiguration).toEqual(scope);
		} finally {
			await h.runtime.close();
		}
	},
);

it.each([
	"missing user",
	"missing Agent",
	"shared fallback",
	"per-Agent fallback",
	"stale client",
])("refuses a per-user installation for %s", async (mode) => {
	const h = installationHarness("https://runtime.test:3443/", false, (base) => {
		const c = { ...base, revision: runtimeOAuthConfigurationRevisionV1(base) };
		return {
			...(mode === "shared fallback" ? { configuration: base } : {}),
			...(mode === "per-Agent fallback"
				? { configurationsByAgent: { agent: base } }
				: {}),
			configurationsByAgentAndPrincipal: {
				[mode === "missing Agent" ? "other" : "agent"]: {
					[mode === "missing user" ? "other" : "user"]:
						mode === "stale client" ? { ...c, clientId: "replaced" } : c,
				},
			},
		};
	});
	try {
		const runtimeGrant = await h.authorize();
		await expect(
			h.runtime.connectionInstallation.request({
				execution: h.events(runtimeGrant),
				authorizationId: "authorization-a",
				command: "begin",
			}),
		).rejects.toMatchObject({ code: "CONNECTION_INSTALLATION_UNAVAILABLE" });
		expect(h.fetcher).not.toHaveBeenCalled();
	} finally {
		await h.runtime.close();
	}
});

it("rejects missing per-Agent configuration instead of using another Agent or a shared configuration", async () => {
	for (const mixed of [false, true]) {
		const h = installationHarness("https://runtime.test:3443/", false, (c) => ({
			...(mixed ? { configuration: c } : {}),
			configurationsByAgent: { other: c },
		}));
		try {
			const runtimeGrant = await h.authorize();
			await expect(
				h.runtime.connectionInstallation.request({
					execution: h.events(runtimeGrant),
					authorizationId: "authorization-a",
					command: "begin",
				}),
			).rejects.toMatchObject({ code: "CONNECTION_INSTALLATION_UNAVAILABLE" });
			expect(h.fetcher).not.toHaveBeenCalled();
		} finally {
			await h.runtime.close();
		}
	}
});

it.each([
	...[
		"claude",
		"pi",
		"pi-pod",
		"pi-sdk",
		"pi-foreign",
		"pi-unverified",
		"opencode",
		"opencode-native",
		"opencode-paseo",
		"opencode-foreign",
		"custom",
	].flatMap((template) =>
		["Bash", "Skill", "Read", "Edit", "List", "Find", "Grep", "TodoWrite"].map(
			(toolId) => [template, toolId],
		),
	),
	["original-codex", "shell"],
	["foreign-codex", "shell"],
	["original-codex", "Skill"],
	["original-opencode", "TodoWrite"],
	["original-opencode", "Read"],
	["original-opencode-paseo", "Read"],
	["original-opencode-paseo", "TodoWrite"],
	["opencode-paseo", "Read", "started"],
	["opencode-paseo", "Read", "completed"],
	["original-opencode-paseo", "Read", "started"],
	["opencode-wrong-driver", "Grep"],
	["original-opencode-wrong-driver", "Grep"],
	["foreign-opencode", "TodoWrite"],
	["claude", "shell"],
])(
	"derives native observation authority from the stored Workload: %s %s",
	async (template, toolId, phaseOverride) => {
		const phase = phaseOverride ?? (toolId === "Read" ? "failed" : "started");
		const h = harness();
		try {
			const record = h.record();
			if (!record?.workload) throw Error();
			const original =
				template.startsWith("original-") ||
				["foreign-codex", "foreign-opencode"].includes(template);
			const openCode = template.includes("opencode");
			const wrongDriver = template.endsWith("wrong-driver");
			const imageDigest = `sha256:${"a".repeat(64)}`;
			const source =
				template === "custom"
					? { kind: "custom", interactionMode: "platform-adapter" }
					: {
							kind: "standard",
							templateId:
								original || template.startsWith("pi")
									? "pi"
									: openCode
										? "opencode"
										: template,
							imageDigest,
						};
			Object.assign(record.workload.candidate.configuration, { source });
			Object.assign(record.workload.verified?.configuration ?? {}, { source });
			if (original) {
				const sandbox = {
					agentId: h.claim.agentId,
					sessionId: h.claim.conversationId,
					generation: h.claim.sessionGeneration,
					sandboxId: "sandbox",
					workspaceScope: "sandbox",
				};
				const policy = { configurationRevision: 1, imageDigest };
				const projection = sessionSandboxModelProjectionFixture({
					agentId: template.startsWith("foreign-")
						? "unrelated-agent"
						: h.claim.agentId,
					configurationRevision: 1,
					imageDigest,
					...(openCode
						? {
								driver: wrongDriver ? ("pi" as const) : ("acp" as const),
								templateId: "opencode",
								...((wrongDriver || template.endsWith("-paseo")) && {
									transport: "paseo-sdk-pod" as const,
								}),
							}
						: { templateId: "codex", transport: "paseo-sdk-pod" as const }),
				});
				h.setRecord({ ...record, revokedAt: new Date(now) });
				Object.assign(h.claim, {
					executionStatus: "completed",
					runtimeCursor: "committed",
				});
				Object.assign(h.state, {
					executionStatus: "completed",
					runtimeCursor: "committed",
					sandboxResource: {
						sandbox,
						policy,
						status: "observed",
						desiredState: "stopped",
						resourceFence: 2,
						controlSource: {
							sandbox,
							policy,
							resourceFence: 1,
							modelProjection: projection,
						},
					},
				});
			} else if (
				[
					"pi-pod",
					"pi-sdk",
					"pi-foreign",
					"pi-unverified",
					"opencode-native",
					"opencode-paseo",
					"opencode-foreign",
					"opencode-wrong-driver",
				].includes(template)
			) {
				const modelProjection = sessionSandboxModelProjectionFixture({
					agentId: template.endsWith("-foreign")
						? "other-agent"
						: record.workload.agentId,
					configurationRevision:
						record.workload.candidate.configuration.revision,
					imageDigest,
					driver: openCode && !wrongDriver ? "acp" : "pi",
					templateId: openCode ? "opencode" : "pi",
					...(openCode && !wrongDriver && template !== "opencode-paseo"
						? {}
						: {
								transport:
									template === "pi-sdk"
										? ("paseo-sdk" as const)
										: ("paseo-sdk-pod" as const),
							}),
				});
				const modelConfiguration = {
					schemaVersion: 2,
					catalogRevision: modelProjection.catalogRevision,
					defaultOptionId: modelProjection.defaultOptionId,
					defaultReasoningLevel: modelProjection.defaultReasoningLevel,
					options: modelProjection.options.map(
						({ optionId, endpoint, modelId, reasoningLevels }) => ({
							optionId,
							endpointId: endpoint.endpointId,
							modelId,
							reasoningLevels,
						}),
					),
				};
				Object.assign(record.workload.candidate.configuration, {
					modelConfiguration,
				});
				Object.assign(record.workload.verified?.configuration ?? {}, {
					modelConfiguration,
				});
				Object.assign(record.workload.candidate, { modelProjection });
				Object.assign(record.workload.verified ?? {}, {
					modelProjection:
						template === "pi-unverified" ? undefined : modelProjection,
				});
			}
			const reference = await h.authorize();
			const event = {
				schemaVersion: 2,
				adapterEventKey: "native-local",
				executionId: "execution",
				cursor: "native-local",
				occurredAt: "2026-09-14T12:00:02.000Z",
				type: "operation",
				payload: {
					kind: "tool",
					toolId,
					operationRef: "local",
					attemptRef: "attempt",
					phase,
					...(phase === "failed" && { failureCode: "operation_failed" }),
					executionBoundary: "sandbox-local",
				},
			};
			h.fetcher.mockImplementation(async (url) => {
				if (!String(url).endsWith("/events/stream"))
					throw Error("Unexpected request");
				return new Response(
					`id: native-local\nevent: operation\ndata: ${JSON.stringify(event)}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			});
			const stream = h.runtime.runtimeHost
				.events(h.events(reference))
				[Symbol.asyncIterator]();
			if (
				(template === "claude" &&
					!["shell", "List", "Find"].includes(toolId)) ||
				(template === "original-codex" && toolId === "shell") ||
				(template === "pi-pod" &&
					["Read", "Edit", "List", "Find", "Grep"].includes(toolId)) ||
				(["opencode-native", "original-opencode"].includes(template) &&
					toolId === "TodoWrite") ||
				(["opencode-paseo", "original-opencode-paseo"].includes(template) &&
					toolId === "Read" &&
					phase === "failed")
			)
				await expect(stream.next()).resolves.toMatchObject({
					value: { payload: { executionBoundary: "sandbox-local" } },
				});
			else await expect(stream.next()).rejects.toThrow();
			await stream.return?.();
		} finally {
			h.runtime.close();
		}
	},
);

it("Files4266 keeps the same control drain alive across an empty page before a terminal event", async () => {
	const h = harness();
	Object.assign(h.claim, {
		deliveryFence: 7,
		executionStatus: "completed",
		runtimeCursor: "committed",
	});
	Object.assign(h.state, {
		executionStatus: "completed",
		runtimeCursor: "committed",
	});
	const record = h.record();
	if (!record) throw new Error("missing fixture");
	h.setRecord({ ...record, revokedAt: new Date(now), workload: null });
	h.directory.resolveUser.mockRejectedValue(new Error("directory unavailable"));
	const context = await h.authorize();
	const terminal = {
		schemaVersion: 1,
		adapterEventKey: "completed-late",
		cursor: "terminal",
		executionId: "execution",
		occurredAt: "2026-09-14T12:00:01Z",
		type: "completed",
		payload: { status: "completed" },
	};
	let reads = 0;
	h.fetcher.mockImplementation(
		async () =>
			new Response(
				++reads === 1
					? ""
					: `id: ${terminal.cursor}\nevent: ${terminal.type}\ndata: ${JSON.stringify(terminal)}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	const stream = h.runtime.runtimeHost
		.events(h.events(context))
		[Symbol.asyncIterator]();
	try {
		const next = await stream.next();
		expect(next.done).toBe(false);
		expect(next.value).toEqual(terminal);
		expect(reads).toBe(2);
	} finally {
		await stream.return?.();
		h.runtime.close();
	}
});

it.each([false, true])(
	"bounds empty terminal control pages without inventing completion (cancel=%s, #4266)",
	async (cancel) => {
		const h = harness();
		Object.assign(h.claim, {
			executionStatus: "completed",
			runtimeCursor: "committed",
		});
		Object.assign(h.state, {
			executionStatus: "completed",
			runtimeCursor: "committed",
		});
		const context = await h.authorize();
		const abort = new AbortController();
		h.fetcher.mockImplementation(async () => {
			if (cancel) abort.abort();
			return new Response("", {
				headers: { "content-type": "text/event-stream" },
			});
		});
		try {
			const stream = h.runtime.runtimeHost
				.events(h.events(context), abort.signal)
				[Symbol.asyncIterator]();
			await expect(stream.next()).rejects.toBeDefined();
			expect(h.fetcher).toHaveBeenCalledTimes(cancel ? 1 : 3);
			for (const [, init] of h.fetcher.mock.calls) {
				const wire = JSON.parse(String(init?.body));
				expect(wire.afterCursor).toBe("committed");
				expect(verify(wire.grant).claims).toMatchObject({ purpose: "control" });
			}
		} finally {
			h.runtime.close();
		}
	},
);

it("continues terminal control pages only from committed cursors across an empty page (#4266)", async () => {
	const h = harness();
	Object.assign(h.claim, {
		executionStatus: "completed",
		runtimeCursor: "committed",
	});
	Object.assign(h.state, {
		executionStatus: "completed",
		runtimeCursor: "committed",
	});
	const context = await h.authorize();
	const delta = {
		schemaVersion: 1,
		executionId: "execution",
		adapterEventKey: "delta-late",
		cursor: "delta-late",
		occurredAt: "2026-09-14T12:00:01Z",
		type: "text",
		payload: { delta: "synthetic control event" },
	};
	const terminal = {
		...delta,
		adapterEventKey: "terminal-late",
		cursor: "terminal-late",
		type: "completed",
		payload: { status: "completed" },
	};
	const frame = (x: unknown) => {
		const e = x as typeof delta;
		return `id: ${e.cursor}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
	};
	let reads = 0;
	h.fetcher.mockImplementation(
		async () =>
			new Response(
				++reads === 1 ? frame(delta) : reads === 2 ? "" : frame(terminal),
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	const stream = h.runtime.runtimeHost
		.events(h.events(context))
		[Symbol.asyncIterator]();
	try {
		expect((await stream.next()).value).toEqual(delta);
		Object.assign(h.state, { runtimeCursor: delta.cursor });
		expect((await stream.next()).value).toEqual(terminal);
		Object.assign(h.state, { runtimeCursor: terminal.cursor });
		expect((await stream.next()).done).toBe(true);
		expect(
			h.fetcher.mock.calls.map(
				([, i]) => JSON.parse(String(i?.body)).afterCursor,
			),
		).toEqual(["committed", "delta-late", "delta-late"]);
	} finally {
		await stream.return?.();
		h.runtime.close();
	}
});

describe("#4273 personal API business-to-control boundary", () => {
	it("never sends a Turn or renewal after confirmed availability removal", async () => {
		const h = harness(1, async () => true, {
			resolveCurrentApiUseGrant: async () => ({
				principal: { kind: "user", id: "user" },
				agentId: "agent",
				grantType: "use",
				authorizationRevision: "use-1",
				revoked: false,
			}),
		});
		const record = h.record();
		if (!record) throw new Error("Missing original record");
		Object.assign(h.claim, { channelId: "api" });
		Object.assign(record.boundary, {
			channelId: "api",
			accessSources: [{ kind: "api-use", useGrantRevision: "use-1" }],
		});
		try {
			const grant = await h.authorize();
			record.agent = { ...record.agent, availability: [] };
			await expect(
				h.runtime.runtimeHost.dispatch(h.request(grant)),
			).rejects.toMatchObject({ code: "AUTHORIZATION_REVOKED" });
			expect(h.authorizationStore.recordControl).toHaveBeenCalledWith(
				expect.objectContaining({
					executionId: "execution",
					authorizationRecordId: "original-authorization",
					reason: "authorization_revoked",
				}),
			);
			expect(h.record()?.revokedAt).toBeInstanceOf(Date);
			expect(
				h.fetcher.mock.calls.some(([url]) => String(url).endsWith("/turns")),
			).toBe(false);
			const calls = h.fetcher.mock.calls.length;
			await expect(
				h.runtime.runtimeHost.renewAuthorization?.(h.events(grant)),
			).rejects.toMatchObject({ code: "AUTHORIZATION_REVOKED" });
			expect(h.fetcher.mock.calls.length).toBeGreaterThanOrEqual(calls);
			expect(
				h.fetcher.mock.calls.some(([url]) =>
					String(url).endsWith("/authorizations/renew"),
				),
			).toBe(false);
			expect(h.sent().claims).toMatchObject({
				purpose: "control",
				reason: "authorization_revoked",
			});
			expect(h.sent().body).not.toHaveProperty("input");
		} finally {
			h.runtime.close();
		}
	});
});

it("#4283 stops application business dispatch and renewal after its own scope is removed", async () => {
	const h = harness(1, async () => true, {
		resolveCurrentApplication: async () => ({
			schemaVersion: 1,
			applicationId: "user",
			status: "active",
			authorizationRevision: "app-1",
			useGrant: {
				principal: { kind: "application", id: "user" },
				agentId: "agent",
				grantType: "use",
				authorizationRevision: "app-use-1",
				revoked: false,
			},
		}),
	});
	const record = h.record();
	if (!record) throw new Error("Missing original authority");
	Object.assign(h.claim, { channelId: "api" });
	Object.assign(record.boundary, {
		principal: { kind: "application", id: "user" },
		channelId: "api",
		identityRevision: "app-1",
		accessSources: [{ kind: "api-use", useGrantRevision: "app-use-1" }],
	});
	record.agent = {
		...record.agent,
		availability: [{ kind: "application", applicationId: "user" }],
	};
	try {
		const grant = await h.authorize();
		record.agent = {
			...record.agent,
			availability: [{ kind: "user", userId: "user" }],
		};
		await expect(
			h.runtime.runtimeHost.dispatch(h.request(grant)),
		).rejects.toMatchObject({ code: "AUTHORIZATION_REVOKED" });
		await expect(
			h.runtime.runtimeHost.renewAuthorization?.(h.events(grant)),
		).rejects.toMatchObject({ code: "AUTHORIZATION_REVOKED" });
		expect(
			h.fetcher.mock.calls.some(
				([url]) =>
					String(url).endsWith("/turns") ||
					String(url).endsWith("/authorizations/renew"),
			),
		).toBe(false);
		expect(h.sent().claims).toMatchObject({
			principal: { kind: "application", id: "user" },
			purpose: "control",
			reason: "authorization_revoked",
		});
		expect(h.sent().body).not.toHaveProperty("input");
		expect(h.directory.resolveUser).not.toHaveBeenCalled();
	} finally {
		h.runtime.close();
	}
});
