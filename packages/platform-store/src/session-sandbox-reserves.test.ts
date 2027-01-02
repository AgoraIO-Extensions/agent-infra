import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	type WorkspaceCheckpointPodProfileV1,
	workspaceCheckpointLimitBytesV1,
} from "@agent-infra/contracts/files";
import {
	ConversationProjectionV1Schema,
	type SessionRecoveryInstallationV1,
} from "@agent-infra/contracts/pilot";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	type CodexWorkspaceSummaryReleaseV1,
	createFakeModelCatalogAdapterV1,
	projectRuntimeModelConfigurationV4,
	type SdkSessionWriteApprovalV1,
} from "@agent-infra/model-catalog";
import {
	type ConversationExecutionAuthorityV1,
	createAgentManagementV1,
	createConversationExecutionUseCaseV1,
	createConversationTaskAdmissionUseCaseV1,
	createNativeCapabilityAdmissionUseCaseV1,
	createSessionWorkspaceReclamationV1,
	createWorkloadReconciliationV1,
	decodeAgentConfigurationRecordV3,
	type SessionSandboxReconciliationClaimV1,
	type SessionSandboxReserveConfigurationV1,
	type SessionSandboxReserveOperationInputV1,
	sessionRecoveryClaimSha256V1,
	sessionSandboxArchiveTokenV1,
	sessionSandboxReserveDigestV1,
	sessionSandboxReserveResourceKindsV1,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import { FakeNativeCapabilityMetadataRevalidationV1 } from "@agent-infra/platform-core/testing";
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createPlatformApp } from "../../../apps/platform-api/src/app.js";
import { loadPlatformApiAssembly } from "../../../apps/platform-api/src/index.js";
import { createConversationRuntimeV2 } from "../../../apps/platform-worker/src/conversation-runtime.js";
import {
	fakeKubernetesApi,
	workloadTestPolicy,
} from "../../../apps/platform-worker/src/kubernetes.fixture.js";
import { createSessionSandboxReserveAdapterV1 } from "../../../apps/platform-worker/src/session-reserve-adapter.js";
import { createPlatformSessionReserveWorkerV1 } from "../../../apps/platform-worker/src/session-reserve-worker.js";
import { createSessionWorkspaceArchiver } from "../../../apps/platform-worker/src/session-workspace-archive.js";
import { sessionWorkspacePvcPort } from "../../../apps/platform-worker/src/session-workspace-retention.js";
import {
	keySentinel,
	signing,
} from "../../../apps/platform-worker/src/test-support/runtime-v4.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxRuntimeAuthFixture,
} from "../../../apps/platform-worker/src/test-support/session-sandbox-v4.js";
import {
	createSessionSandboxWorkerPolicyV1,
	sessionRecoveryConversationAdmissionsV1,
	workloadResourceConfigurationHashV1,
} from "../../../apps/platform-worker/src/workload-runtime.js";
import { workloadSkillFixtureV1 } from "../../../tests/fixtures/workload-skill.js";
import { catalogFixture } from "../../model-catalog/src/catalog.fixture.js";
import { PostgresAgentConfigurationQueryV1 } from "./agent-configuration.query.js";
import { PostgresAgentManagementTransactionV1 } from "./agent-management.js";
import { PostgresConversationDispatchStoreV1 } from "./conversation-dispatch.js";
import { PostgresConversationEventTransactionV1 } from "./conversation-events.js";
import { PostgresConversationExecutionTransactionV1 } from "./conversation-execution.js";
import { PostgresConversationQueryV1 } from "./conversation-query.js";
import { migratePlatformDatabase } from "./migrate.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.js";
import { createPostgresSessionComputeRecoveryReaderV1 } from "./session-compute-recovery.js";
import {
	readSessionRecoveryWriterObservationsV1,
	startSessionRecoveryWriterObservationV1,
} from "./session-recovery-writer-observations.js";
import { persistSessionRestartFixture } from "./session-sandbox.fixture.js";
import { requestSessionSandboxResume } from "./session-sandbox.js";
import {
	claimSandboxReconciliation,
	prepareSandboxReconciliation,
	recordSandboxDeletionProgress,
	recordSandboxExecutorRetirement,
	recordSandboxExecutorStartup,
	recordSandboxObservation,
} from "./session-sandbox-reconciliation.js";
import {
	PostgresSessionSandboxReserveStoreV1,
	readRecoveryReserveWriterV1,
	releaseSessionSandboxComputeBudgetV1,
	reserveSessionSandboxPreparationBudgetV1,
} from "./session-sandbox-reserves.js";
import { persistSessionSandboxUpgradeIntents } from "./session-sandbox-upgrade.js";
import { PostgresSessionWorkspaceReclamationStoreV1 } from "./session-workspace-reclamation.js";
import { PostgresTaskAuthorizationStoreV1 } from "./task-authorization.js";
import { openPostgresWorkloadReconciliationStoreV1 } from "./workload-reconciliation.js";
import { PostgresWorkspaceCheckpointStoreV1 } from "./workspace-checkpoint-store.js";

const imageDigest = `sha256:${"a".repeat(64)}`;
const resourceHash = "b".repeat(64);
const resources = { cpuMillis: 1000, memoryBytes: 1024, storageBytes: 2048 };
const config: SessionSandboxReserveConfigurationV1 = {
	schemaVersion: 1,
	enabled: true,
	revision: 1,
	namespace: "reserve-test",
	totalBudget: { cpuMillis: 10000, memoryBytes: 10240, storageBytes: 20480 },
	resourceCosts: [{ resourceConfigurationHash: resourceHash, resources }],
	maximumReserves: 4,
	maximumConcurrentCreates: 2,
	ttlMs: 60000,
	cooldownMs: 1000,
	failureBackoffMs: 1000,
	profiles: [
		{
			agentId: "agent",
			templateId: "codex",
			imageDigest,
			resourceConfigurationHash: resourceHash,
			resources,
			storageConfigurationVersion: "storage-v1",
			networkPolicyVersion: "network-v1",
			signingConfigurationVersion: "signing-v1",
			transportConfigurationVersion: "transport-v1",
			connectionConfigurationVersion: "connection-v1",
			minimum: 1,
			maximum: 4,
		},
	],
};
const recoveryWorkload = {
	namespace: config.namespace,
	resourceConfigurationHash: resourceHash,
	cpuLimit: "1",
	memoryLimit: "1Ki",
	storageSize: "2Ki",
};
const directory: TaskUserDirectoryV1 = {
	async resolveUser(userId) {
		return {
			schemaVersion: 1,
			userId,
			accountStatus: "active",
			organizationIds: [],
			authorizationRevision: "user-1",
		};
	},
};
function authority(
	actorId = "user-a",
	channelId = "web",
): ConversationExecutionAuthorityV1 {
	return {
		schemaVersion: 1,
		actorId,
		agentId: "agent",
		channelId,
		authorizationRevision: "agent-1",
		supportsSupplementaryInstruction: false,
		taskBoundary: {
			schemaVersion: 1,
			principal: { kind: "user", id: actorId },
			agentId: "agent",
			channelId,
			identityRevision: "user-1",
			agentAuthorizationRevision: "agent-1",
			accessSources: [{ kind: "owner", userId: actorId }],
		},
	};
}
let database: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
const stores: { close(): Promise<void> }[] = [];
function reserves(configuration = config) {
	const store = new PostgresSessionSandboxReserveStoreV1({
		databaseUrl: database.databaseUrl,
		configuration,
	});
	stores.push(store);
	return store;
}
function execution(
	configuration: SessionSandboxReserveConfigurationV1 | null = config,
	workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1,
	sdkSessionWriteApprovals?: readonly SdkSessionWriteApprovalV1[],
) {
	const store = new PostgresConversationExecutionTransactionV1({
		databaseUrl: database.databaseUrl,
		userDirectory: directory,
		sessionSandboxReserves: configuration ?? undefined,
		workspaceCheckpointProfile,
		sdkSessionWriteApprovals,
	});
	stores.push(store);
	return store;
}
function create(
	store = execution(),
	actorId = "user-a",
	channelId = "web",
	key = "create",
) {
	return createConversationExecutionUseCaseV1({
		transaction: store,
		authorization: {
			authorize: async () => ({
				outcome: "allowed",
				authority: authority(actorId, channelId),
			}),
		},
	}).createConversation({
		schemaVersion: 1,
		agentId: "agent",
		idempotencyKey: key,
		requestId: "request",
		traceId: "trace",
	});
}
async function prepared(store = reserves()) {
	const sandboxId = await store.prepare("agent");
	expect(sandboxId).toBeTypeOf("string");
	const lease = await store.claimLease({
		sandboxId: sandboxId as string,
		workerId: "worker-a",
		leaseDurationMs: 30000,
	});
	if (!lease) throw new Error("Expected reserve lease");
	for (const kind of sessionSandboxReserveResourceKindsV1) {
		const intent: SessionSandboxReserveOperationInputV1 = {
			attemptId: `create-${kind}`,
			operation: "create",
			kind,
			name: `sandbox-${sandboxId}`,
			status: "pending",
			resource: null,
			absent: false,
		};
		expect(await store.recordIntent(lease, intent)).toBe(true);
		expect(
			await store.recordCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: {
					kind,
					name: intent.name,
					namespace: config.namespace,
					uid: `${kind}-uid-${sandboxId}`,
					resourceVersion: "1",
				},
			}),
		).toBe(true);
	}
	return {
		store,
		lease,
		sandboxId: sandboxId as string,
		sessionId: lease.sessionId,
	};
}
async function ready(store = reserves()) {
	const reserve = await prepared(store);
	expect(
		await store.markReady(reserve.lease, {
			bootstrapReady: true,
			businessStateAbsent: true,
		}),
	).toBe(true);
	return reserve;
}
beforeAll(async () => {
	database = await startPostgresTestDatabase("reserves-3777");
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	sql = postgres(database.databaseUrl, { max: 10, onnotice: () => {} });
}, 120000);
afterEach(async () => {
	for (const store of stores.splice(0)) await store.close();
});
afterAll(async () => {
	await sql?.end();
	await database?.stop();
});
async function seedReserveAgent(
	template: "codex" | "claude" | "pi" | "opencode" = "codex",
	paseoPod = template !== "codex",
	withBrowser = false,
	imageRepository?: string,
	resourceConfigurationHash = resourceHash,
) {
	await sql`truncate platform.agents, platform.conversations, platform.platform_applications, platform.platform_api_credentials, platform.relay_key_subjects cascade`;
	await sql`truncate platform.outbox_items, platform.idempotency_records, platform.audit_events, platform.session_sandbox_reserves, platform.session_sandbox_budgets, platform.session_sandbox_resource_charges, platform.platform_user_disables`;
	const configuration = decodeAgentConfigurationRecordV3({
		schemaVersion: 3,
		agentId: "agent",
		revision: 1,
		source: {
			kind: "standard",
			templateId: template,
			imageDigest,
			admissionRevision: "admitted",
			allowedEnvironmentKeys: [],
			allowedSecretKeys: [],
			platformManagedKeys: [],
			connectionEnabled: false,
		},
		modelConfiguration: {
			catalogRevision: "catalog-a",
			options: [
				{
					optionId: "primary",
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["high"],
				},
			],
			defaultOptionId: "primary",
			defaultReasoningLevel: "high",
		},
		environment: [],
		secrets: [],
		channels: [],
		channelRevision: "channels-a",
	});
	const projection = await projectRuntimeModelConfigurationV4({
		configuration,
		catalog: createFakeModelCatalogAdapterV1(
			template !== "codex"
				? {
						...catalogFixture(),
						endpoints: catalogFixture().endpoints.map((e) => ({
							...e,
							protocol: "anthropic-messages-v1" as const,
							authentication: "bearer" as const,
						})),
					}
				: catalogFixture(),
		),
		standardTemplateBinding: {
			templateId: template,
			imageDigest,
			...(imageRepository && { imageRepository }),
			driver: template === "opencode" ? "acp" : template,
			protocol:
				template !== "codex" ? "anthropic-messages-v1" : "openai-responses-v1",
			...(paseoPod ? { transport: "paseo-sdk-pod" as const } : {}),
		},
		signal: AbortSignal.timeout(1000),
	});
	const manifest = {
		schemaVersion: 1,
		interactionMode: "platform-adapter",
		protocol: "acp",
		service: { port: 8080 },
		health: { path: "/healthz" },
		...(withBrowser
			? {
					capabilities: {
						modelSelection: false,
						attachments: false,
						resultFiles: false,
						connection: false,
						supplementaryInstruction: false,
						browser: {
							schemaVersion: 1,
							capabilityVersion: 1,
							operations: ["navigate", "observe", "interact"],
							policy: {
								allowedOrigins: ["https://example.test/"],
								maxContexts: 1,
								maxTabs: 1,
								maxPages: 1,
								maxViewportWidth: 1280,
								maxViewportHeight: 800,
								maxConcurrentActions: 1,
								maxDownloads: 0,
								maxDownloadBytes: 0,
								maxUploadBytes: 0,
								maxScreenshotBytes: 0,
								maxBrowserDurationMs: 60_000,
								maxRetainedProfileBytes: 1048576,
								navigationTimeoutMs: 5000,
								actionTimeoutMs: 5000,
								requireSideEffectConfirmation: true,
								allowUserHandoff: false,
							},
						},
					},
				}
			: {}),
	};
	const deployment = validateAgentWorkloadDesiredV1({
		schemaVersion: 1,
		requestId: "request",
		traceId: "trace",
		agentId: "agent",
		configRevision: 1,
		workloadRevision: 1,
		fence: 1,
		expectedWorkload: { state: "absent" },
		namespaceRef: "test",
		desiredState: "running",
		replicas: 1,
		imageDigest,
		registryAdmission: {
			schemaVersion: 1,
			immutableDigest: imageDigest,
			runtimeManifest: manifest,
			policyEvidence: {
				schemaVersion: 1,
				policyRef: "policy",
				decisionRef: "decision",
				subjectRef: "subject",
				agentId: "agent",
				imageDigest,
				evaluatedAt: "2026-09-07T00:00:00Z",
			},
			runtimeManifestParsingEvidence: {
				schemaVersion: 1,
				labelName: "io.agora.agent.runtime.manifest",
				utf8ByteLength: 128,
				maxDepth: 3,
				duplicateKeysDetected: false,
				unknownFieldsDetected: false,
			},
		},
		runtimeManifest: manifest,
		resourceProfileRef: "standard",
		env: { LOG_LEVEL: "info" },
		service: { name: "agent", port: 8080 },
		health: { path: "/healthz", timeoutSeconds: 5, failureThreshold: 3 },
		persistentVolume: {
			name: "data",
			mountPath: "/workspace",
			storageProfileRef: "persistent",
			accessMode: "ReadWriteOnce",
			retention: "retain",
		},
		serviceAccount: { name: "agent", kubernetesApiAccess: false },
		networkPolicy: {
			deploymentPolicyRef: "isolated",
			ingressMode: "runtime-host-client-only",
			kubernetesApiAccess: false,
			platformDatabaseAccess: false,
			connectionDatabaseAccess: false,
			decryptionKeyringAccess: false,
		},
		route: { name: "agent", exposure: "internal-only", tlsRequired: true },
		secretRefs: [],
	});
	const version = {
		configuration,
		deployment,
		modelProjection: projection,
		executionCapacity: {
			schemaVersion: 1,
			imageDigest,
			resourceProfileRef: "standard",
			resourceConfigurationHash,
			maximumConcurrentExecutions: 8,
			conformanceEvidenceHash: "c".repeat(64),
		},
	};
	const state = {
		schemaVersion: 1,
		agentId: "agent",
		sourceConfigurationRevision: 1,
		sourceLifecycleRevision: 1,
		revision: 1,
		fence: 1,
		phase: "ready",
		candidate: version,
		verified: version,
		verifiedRevision: 1,
		identity: { uid: "workload-agent", generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values('agent',1,'agent-1')`;
	await sql`insert into platform.agent_configuration_revisions(agent_id,revision,runtime_revision,source_reference,created_at,configuration) values('agent',1,1,${template},now(),${sql.json(configuration as unknown as postgres.JSONValue)})`;
	await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,service_availability,workload_revision,fence) values('application','agent','user-a','Agent','Synthetic','available','trace','request',now(),1,1,'running','ready',1,1)`;
	for (const user of ["user-a", "user-b"])
		await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values('agent',${user},now())`;
	await sql`insert into platform.workload_reconciliations(agent_id,revision,state,next_attempt_at) values('agent',1,${sql.json(state as unknown as postgres.JSONValue)},now())`;
	return projection;
}
beforeEach(() => seedReserveAgent());

// Synthetic release, using the public workspace-summary inventory and manifest.
const approved: CodexWorkspaceSummaryReleaseV1 = {
	schemaVersion: 1,
	target: {
		sourceCommit: "a".repeat(40),
		clusterUid: "cluster",
		namespace: "agent-infra",
		namespaceUid: "ns-uid",
		installationId: "synthetic",
	},
	publication: { tag: "v1.2.3", run: 24, attempt: 1 },
	configurationRevision: "cfg1",
	validationSha256: "e".repeat(64),
	binding: {
		driver: "codex",
		templateId: "codex",
		transport: "paseo-sdk-pod",
		protocol: "openai-responses-v1",
		imageRepository: "registry.example.test/pilot/agent-runtime-codex",
		imageDigest: `sha256:${"a".repeat(64)}`,
	},
	skill: {
		name: "workspace-summary",
		purpose: "workspace.read_text_file",
		version: "0.1.0-candidate.1",
		packageDigest:
			"1ab20d81137fec09e015d9eadf953b37f4514c3b2cc02ead0dd879e7c2a86889",
		manifestDigest:
			"9bbef33672b700f43a6e700263a51fef1a0d534d44bf9d4940af84006f37c2d0",
	},
};

async function formalCodexSession(release: typeof approved | undefined) {
	const { binding, skill } = approved;
	const policy = {
		...workloadTestPolicy,
		namespace: "agent-infra",
		imageRepository: binding.imageRepository,
	};
	const hash = workloadResourceConfigurationHashV1(policy);
	await seedReserveAgent("codex", true, false, binding.imageRepository, hash);
	await sql`update platform.workload_reconciliations set registered_pod_uid='managed-host-pod' where agent_id='agent'`;
	const databaseUrl = database.databaseUrl;
	const api = new PostgresConversationExecutionTransactionV1({
		databaseUrl,
		userDirectory: directory,
		confirmSavedPersonalRelayKey: async () => true,
		codexWorkspaceSummary: release,
	});
	const dispatch = new PostgresConversationDispatchStoreV1({
		databaseUrl,
		userDirectory: directory,
		sandboxPolicy: createSessionSandboxWorkerPolicyV1({
			policy,
			templateModelBindings: [binding],
			executionCapacityProfiles: [
				{
					schemaVersion: 1,
					imageDigest,
					resourceProfileRef: "standard",
					resourceConfigurationHash: hash,
					maximumConcurrentExecutions: 8,
					conformanceEvidenceHash: "c".repeat(64),
				},
			],
		}),
	});
	stores.push(api, dispatch);
	const created = await create(api);
	if (created.outcome !== "accepted")
		throw new Error("missing new conversation");
	const { conversationId } = created.result;
	const allocation = await dispatch.claimSandboxReconciliation({
		schemaVersion: 1,
		itemId: `conversation:sandbox:${conversationId}:1`,
		workerId: "worker",
		leaseDurationMs: 30000,
	});
	if (!allocation) throw new Error("missing original allocation");
	const resources = (
		[
			"Pod",
			"Service",
			"ServiceAccount",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"Secret",
		] as const
	).map((kind) => ({
		kind,
		namespace: policy.namespace,
		name: allocation.sandbox.resourceName,
		uid: `uid-${kind}`,
		resourceVersion: "1",
	}));
	expect(
		await dispatch.recordSandboxObservation({
			claim: allocation,
			observation: { status: "ready", resources },
		}),
	).toBe("committed");
	const hostSessionRef = "host-original";
	await sql`update platform.conversations set host_session_ref=${hostSessionRef} where id=${conversationId}`;
	await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('personal','user-a',1,1)`;
	await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext)
		values ('personal','user-a',1,'synthetic-key',${sql.json({ purpose: "personal", subjectId: "user-a", keyId: "synthetic-key", keyVersion: 1 })})`;
	const capabilityId = "a".repeat(64);
	const directoryRevision = "b".repeat(64);
	const invocation = createNativeCapabilityAdmissionUseCaseV1({
		transaction: api,
		authorization: {
			authorize: async () => ({ outcome: "allowed", authority: authority() }),
		},
		metadata: new FakeNativeCapabilityMetadataRevalidationV1({
			hostScopeRef: hostSessionRef,
			projection: {
				selector: "skills",
				revision: directoryRevision,
				capabilities: [
					{
						id: capabilityId,
						kind: "skill",
						name: skill.name,
						description: "Read selected file",
						source: { name: "fixed-deployment", version: skill.version },
						availability: "discovered",
					},
				],
			},
		}),
	});
	const request = {
		schemaVersion: 1 as const,
		conversationId,
		capabilityId,
		directoryRevision,
		parameters: "chosen.txt",
		idempotencyKey: "select",
		requestId: "select",
		traceId: "select",
	};
	const admitted = await invocation.admit(request);
	expect(admitted).toMatchObject({ outcome: "accepted" });
	if (admitted.outcome !== "accepted") throw new Error("missing admission");
	const executionId = admitted.result.executionId;
	const itemId = `conversation:native-capability:${executionId}`;
	const claimed = await dispatch.claim({
		schemaVersion: 1,
		itemId,
		workerId: "worker",
		leaseDurationMs: 30000,
	});
	expect(claimed).toMatchObject({ outcome: "claimed" });
	if (claimed.outcome !== "claimed") throw new Error("missing lease");
	const { claim } = claimed;
	const read = () => dispatch.readRuntimeState({ claim });
	return {
		api,
		dispatch,
		claim,
		read,
		hostSessionRef,
		invocation,
		request,
		databaseUrl,
	};
}

async function formalSkillEvidence(
	allocated: typeof approved | null = approved,
	mounted: typeof approved | null = approved,
) {
	const session = await formalCodexSession(allocated ?? undefined);
	const { dispatch, claim, databaseUrl, hostSessionRef, read } = session;
	expect(
		await dispatch.prepareRuntimeDispatch({ claim, leaseDurationMs: 30000 }),
	).toBe(true);
	expect(await read()).toMatchObject({
		executionStatus: "unknown",
		runtimeSubmitProtocol: "v4",
		runtimeCursor: null,
	});
	const options = { databaseUrl, codexWorkspaceSummary: mounted ?? undefined };
	const events = new PostgresConversationEventTransactionV1(options);
	const query = new PostgresConversationQueryV1(options);
	stores.push(events, query);
	const {
		agentId,
		actorId,
		channelId,
		conversationId,
		executionId,
		sessionGeneration,
		authorizationRevision,
		executionDeliveryFence,
		leaseOwner,
		itemId,
		deliveryFence,
		nativeCapability,
	} = claim;
	if (!nativeCapability) throw new Error("missing selection");
	const { capabilityId, directoryRevision, parametersDigest } =
		nativeCapability;
	const { version, manifestDigest, packageDigest } = approved.skill;
	const event = (fact: "bytes_verified" | "native_accepted") => ({
		conversationId,
		hostSessionRef,
		agentId,
		actorId,
		authorizationRevision,
		sessionGeneration,
		executionDeliveryFence,
		dispatchLease: {
			schemaVersion: 1 as const,
			itemId,
			leaseOwner,
			deliveryFence,
		},
		previousCursor: fact === "bytes_verified" ? null : "bytes_verified",
		event: {
			schemaVersion: 3 as const,
			type: "skill.evidence" as const,
			executionId,
			adapterEventKey: `skill:attempt:${fact}`,
			cursor: fact,
			occurredAt: "2026-12-01T12:00:00Z",
			payload: {
				provider: "codex" as const,
				sourceCommit: approved.target.sourceCommit,
				version,
				manifestDigest,
				packageDigest,
				capabilityId,
				directoryRevision,
				parametersDigest,
				operationRef: "operation",
				attemptRef: "attempt",
				fact,
			},
		},
	});
	const detail = () =>
		query.getExecution({ actorId, channelId }, conversationId, executionId);
	return {
		...session,
		events,
		query,
		detail,
		bytes: event("bytes_verified"),
		native: event("native_accepted"),
	};
}

async function formalWorker(
	session: Awaited<ReturnType<typeof formalSkillEvidence>>,
	release: typeof approved | undefined,
	receiptOverride: Partial<typeof session.bytes.event.payload> = {},
	whileReading?: () => Promise<void>,
) {
	const {
		databaseUrl,
		claim,
		hostSessionRef,
		api,
		dispatch,
		events,
		bytes,
		native,
	} = session;
	const taskAuthorizationStore = new PostgresTaskAuthorizationStoreV1({
		databaseUrl,
	});
	stores.push(taskAuthorizationStore);
	const sent: { path: string; version?: number; cursor?: string }[] = [];
	let privatePageDelivered = false;
	const runtime = createConversationRuntimeV2({
		workerId: claim.leaseOwner,
		signing,
		directory,
		dispatchStore: dispatch,
		taskAuthorizationStore,
		codexWorkspaceSummary: release,
		supportsSkillEvidence: () => events.supportsSkillEvidence(),
		channelAuthorizationCurrent: async (record) =>
			record.boundary.channelId === "web",
		resolveRuntimeHost: async () => ({
			baseUrl: "http://runtime.test",
			workerId: signing.workerId,
			serviceToken: "synthetic-transport",
		}),
		executionKeys: {
			readAcceptedExecution: (request) => api.readAcceptedExecution(request),
			readCiphertext: async () => ({ opaque: "isolated" }),
		},
		relayKeyDecryptor: {
			decrypt: async () => ({
				outcome: "decrypted",
				plaintext: new TextEncoder().encode(keySentinel),
			}),
		},
		fetch: async (url, init) => {
			const path = new URL(String(url)).pathname.split(/\/v[34]\//u)[1];
			if (!path) throw new Error("unexpected route");
			const body = init?.body ? JSON.parse(String(init.body)) : {};
			const request = body.businessRequest ?? body;
			sent.push({
				path,
				version: request.skillEvidenceVersion,
				cursor: request.confirmedCursor ?? request.afterCursor,
			});
			if (path === "events/skill-evidence")
				return Response.json({ skillEvidenceVersion: 1 });
			if (path === "status")
				return Response.json({
					schemaVersion: 3,
					executionId: claim.executionId,
					hostSessionRef,
					outcome: "found",
					status: "completed",
				});
			if (path === "native-capability")
				return Response.json({
					schemaVersion: 4,
					hostSessionRef,
					operationId: claim.executionId,
					result: { outcome: "accepted", status: "running" },
				});
			if (path === "events/read") {
				// FileRuntimeStore latches v1 before returning a page containing private facts.
				if (privatePageDelivered && request.skillEvidenceVersion !== 1)
					return Response.json(
						{
							schemaVersion: 1,
							code: "RUNTIME_GRANT_INVALID",
							traceId: claim.traceId,
							message:
								"Runtime authorization is unavailable or does not authorize this operation",
							retryable: false,
						},
						{ status: 403 },
					);
				if (request.skillEvidenceVersion === undefined)
					return Response.json({
						schemaVersion: 4,
						hostSessionRef,
						executionId: claim.executionId,
						events: [
							{
								schemaVersion: 1,
								type: "text",
								executionId: claim.executionId,
								adapterEventKey: "reply",
								cursor: "public-reply",
								occurredAt: "2026-12-01T12:00:00Z",
								payload: { delta: "original reply" },
							},
						],
					});
				privatePageDelivered = true;
				await whileReading?.();
				const page =
					request.afterCursor === null
						? [bytes.event, native.event]
						: [native.event];
				return Response.json({
					schemaVersion: 4,
					hostSessionRef,
					executionId: claim.executionId,
					events: page.map((event) => ({
						...event,
						payload: { ...event.payload, ...receiptOverride },
					})),
				});
			}
			if (path === "events/ack")
				return Response.json({
					schemaVersion: 4,
					executionId: claim.executionId,
					confirmedCursor: request.confirmedCursor,
				});
			throw new Error("unexpected request");
		},
	});
	stores.push(runtime);
	const grant = await runtime.authorization.authorize({ ...claim, claim });
	if (grant.outcome !== "allowed" || !claim.nativeCapability)
		throw new Error("missing Worker authority");
	const {
		requestId,
		traceId,
		agentId,
		actorId,
		channelId,
		conversationId,
		executionId,
		sessionGeneration,
		turnId,
		deliveryFence,
		executionDeliveryFence,
	} = claim;
	const base = {
		schemaVersion: 1 as const,
		requestId,
		traceId,
		agentId,
		actorId,
		channelId,
		conversationId,
		executionId,
		sessionGeneration,
		turnId,
		deliveryFence,
		hostSessionRef,
		runtimeGrant: grant.authority.runtimeGrant,
	};
	const capability = claim.nativeCapability;
	const submit = () =>
		runtime.runtimeHost.dispatch({
			...base,
			operation: "native-capability.invoke",
			nativeCapability: capability,
			executionDeliveryFence,
		});
	const receive = async () => {
		for await (const event of runtime.runtimeHost.events(
			base,
			AbortSignal.timeout(2500),
		))
			return event;
		throw new Error("missing private event");
	};
	const acknowledge = (confirmedCursor: string) =>
		runtime.runtimeHost.acknowledge?.({ ...base, confirmedCursor });
	const recover = () =>
		runtime.runtimeHost.recoverOriginalStatus?.({ ...base, schemaVersion: 2 });
	return { sent, submit, receive, acknowledge, recover };
}

it("drains the original private cursor of a terminal formal Codex allocation without another invocation", async () => {
	const session = await formalSkillEvidence();
	const { dispatch, claim, hostSessionRef, events, bytes, native } = session;
	expect(
		await dispatch.recordRuntimeResponse({
			claim,
			hostSessionRef,
			originalOperationAccepted: true,
			transition: { executionStatus: "completed", conversationStatus: "ready" },
		}),
	).toBe(true);
	expect(await events.persistSkillEvidence(bytes)).toBe("persisted");
	await sql`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id=${claim.itemId}`;
	const resumed = await dispatch.claim({
		schemaVersion: 1,
		itemId: claim.itemId,
		workerId: "replacement",
		leaseDurationMs: 30000,
	});
	if (resumed.outcome !== "claimed") throw new Error("lost original drain");
	expect(resumed.claim.runtimeCursor).toBe(bytes.event.cursor);
	const worker = await formalWorker(
		{ ...session, claim: resumed.claim },
		approved,
	);
	await expect(worker.recover()).resolves.toMatchObject({
		outcome: "found",
		status: "completed",
	});
	await worker.acknowledge(bytes.event.cursor);
	expect(worker.sent.at(-1)).toMatchObject({
		path: "events/ack",
		version: 1,
		cursor: bytes.event.cursor,
	});
	expect(await worker.receive()).toEqual(native.event);
	expect(await events.persistSkillEvidence(native)).toBe("stale");
	expect(
		await events.persistSkillEvidence({
			...native,
			dispatchLease: {
				...native.dispatchLease,
				leaseOwner: resumed.claim.leaseOwner,
				deliveryFence: resumed.claim.deliveryFence,
			},
		}),
	).toBe("persisted");
	await worker.acknowledge(native.event.cursor);
	expect(worker.sent.at(-1)).toMatchObject({
		path: "events/ack",
		version: 1,
		cursor: native.event.cursor,
	});
	expect((await session.detail())?.execution.status).toBe("completed");
	expect(worker.sent.some(({ path }) => path === "native-capability")).toBe(
		false,
	);
});

it("negotiates only the formal Codex allocation supported by the original Worker deployment", async () => {
	const session = await formalSkillEvidence();
	const worker = await formalWorker(session, approved);
	await expect(worker.submit()).resolves.toMatchObject({
		result: { outcome: "accepted" },
	});
	expect(worker.sent).toMatchObject([
		{ path: "events/skill-evidence" },
		{ path: "native-capability", version: 1 },
	]);
	const { bytes, native, events, detail, read } = session;
	expect(await worker.receive()).toEqual(bytes.event);
	await worker.acknowledge(bytes.event.cursor);
	expect(worker.sent.some((entry) => entry.path === "events/ack")).toBe(false);
	expect(await events.persistSkillEvidence(bytes)).toBe("persisted");
	await worker.acknowledge(bytes.event.cursor);
	expect(worker.sent.at(-1)).toMatchObject({
		path: "events/ack",
		version: 1,
		cursor: bytes.event.cursor,
	});
	const resumed = await formalWorker(session, approved);
	expect(await resumed.receive()).toEqual(native.event);
	expect(resumed.sent.at(-1)).toMatchObject({
		path: "events/read",
		version: 1,
		cursor: bytes.event.cursor,
	});
	expect(await events.persistSkillEvidence(native)).toBe("persisted");
	await resumed.acknowledge(native.event.cursor);
	expect(resumed.sent.at(-1)).toMatchObject({
		path: "events/ack",
		version: 1,
		cursor: native.event.cursor,
	});
	expect(
		[...worker.sent, ...resumed.sent].filter(
			(entry) => entry.path === "native-capability",
		),
	).toHaveLength(1);
	expect((await read())?.executionStatus).toBe("unknown");
	expect((await detail())?.skillEvidence).toEqual({
		byteVerification: { status: "verified" },
		nativeAcceptance: { status: "verified" },
	});
});

it("rechecks the formal Codex allocation when authority is revoked during the Host read", async () => {
	const session = await formalSkillEvidence();
	const worker = await formalWorker(session, approved, {}, async () => {
		await sql`update platform.task_authorization_records set revoked_at=now() where execution_id=${session.claim.executionId}`;
	});
	await expect(worker.receive()).rejects.toMatchObject({
		code: "RUNTIME_GRANT_INVALID",
	});
	expect(worker.sent.map(({ path, version }) => [path, version])).toEqual([
		["events/skill-evidence", undefined],
		["events/read", 1],
		["events/read", undefined],
	]);
	expect((await session.read())?.runtimeCursor).toBeNull();
	expect(await session.detail()).not.toHaveProperty("skillEvidence");
});

it("rejects a same-version pair with matching wrong manifests at both formal Codex allocation consumers", async () => {
	const session = await formalSkillEvidence();
	const mismatch = { manifestDigest: "c".repeat(64) };
	const worker = await formalWorker(session, approved, mismatch);
	await expect(worker.receive()).rejects.toMatchObject({
		code: "RUNTIME_EVENT_INVALID",
	});
	for (const input of [session.bytes, session.native]) {
		await expect(
			session.events.persistSkillEvidence({
				...input,
				event: {
					...input.event,
					payload: { ...input.event.payload, ...mismatch },
				},
			}),
		).rejects.toMatchObject({ code: "unavailable" });
	}
	expect((await session.read())?.runtimeCursor).toBeNull();
	expect(worker.sent.some(({ path }) => path === "events/ack")).toBe(false);
	expect(await session.detail()).not.toHaveProperty("skillEvidence");
	await sql`update platform.conversation_executions set skill_evidence=${sql.json(
		{
			bytes: {
				...session.bytes.event,
				payload: { ...session.bytes.event.payload, ...mismatch },
			},
			native: {
				...session.native.event,
				payload: { ...session.native.event.payload, ...mismatch },
			},
		},
	)} where execution_id=${session.claim.executionId}`;
	expect(await session.detail()).not.toHaveProperty("skillEvidence");
});

it.each([
	"old session",
	"wrong generation",
	"changed preparation",
	"other installation",
	"new publication attempt",
	"missing source",
	"other source",
] as const)(
	"keeps the formal Codex allocation private stream closed for %s without losing the public result",
	async (reason) => {
		const mounted =
			reason === "missing source" ? null : structuredClone(approved);
		if (mounted) {
			if (reason === "other installation")
				mounted.target.installationId = "other";
			if (reason === "new publication attempt") mounted.publication.attempt++;
			if (reason === "other source")
				mounted.target.sourceCommit = "f".repeat(40);
		}
		const session = await formalSkillEvidence(
			reason === "old session" ? null : approved,
			mounted,
		);
		const { databaseUrl, claim, events, bytes, detail, read } = session;
		if (reason === "old session") {
			const later = new PostgresConversationExecutionTransactionV1({
				databaseUrl,
				userDirectory: directory,
				codexWorkspaceSummary: approved,
			});
			stores.push(later);
			expect((await create(later)).outcome).toBe("replayed");
		}
		if (reason === "wrong generation")
			await sql`update platform.conversation_audit_events
		set details=jsonb_set(details,'{sessionGeneration}','2') where conversation_id=${claim.conversationId} and action='conversation.sandbox.allocated'`;
		if (reason === "changed preparation")
			await sql`update platform.outbox_items
				set payload=jsonb_set(payload,'{modelProjection,standardTemplateBinding,transport}','"paseo-sdk"')
				where scope_id=${claim.conversationId} and operation='conversation.sandbox.reconcile.v1'`;
		const worker = await formalWorker(session, mounted ?? undefined);
		expect(await worker.receive()).toMatchObject({
			type: "text",
			payload: { delta: "original reply" },
		});
		expect(worker.sent).toEqual([
			{ path: "events/read", version: undefined, cursor: null },
		]);
		await expect(events.persistSkillEvidence(bytes)).rejects.toMatchObject({
			code: "unavailable",
		});
		expect((await read())?.runtimeCursor).toBeNull();
		expect(await detail()).not.toHaveProperty("skillEvidence");
	},
);

it("withdraws formal Codex allocation evidence for another user, stale lease, changed grant or replaced deployment", async () => {
	const { events, read, bytes, native, detail, query, claim, databaseUrl } =
		await formalSkillEvidence();
	for (const change of [
		{ actorId: "user-b" },
		{ agentId: "other" },
		{ sessionGeneration: 2 },
		{ dispatchLease: { ...bytes.dispatchLease, leaseOwner: "stale" } },
	]) {
		expect(await events.persistSkillEvidence({ ...bytes, ...change })).toBe(
			"stale",
		);
	}
	expect((await read())?.runtimeCursor).toBeNull();
	expect(await events.persistSkillEvidence(bytes)).toBe("persisted");
	expect(await events.persistSkillEvidence(native)).toBe("persisted");
	expect((await detail())?.skillEvidence?.nativeAcceptance.status).toBe(
		"verified",
	);
	const scope = { actorId: claim.actorId, channelId: claim.channelId };
	expect(
		await query.getExecution(
			{ ...scope, actorId: "user-b" },
			claim.conversationId,
			claim.executionId,
		),
	).toBeUndefined();
	const other = new PostgresConversationQueryV1({
		databaseUrl,
		codexWorkspaceSummary: {
			...approved,
			publication: { ...approved.publication, attempt: 2 },
		},
	});
	stores.push(other);
	expect(
		await other.getExecution(scope, claim.conversationId, claim.executionId),
	).not.toHaveProperty("skillEvidence");
	await sql`update platform.task_authorization_records set revoked_at=now() where execution_id=${claim.executionId}`;
	expect(await detail()).not.toHaveProperty("skillEvidence");
	expect(
		(await read())?.sandboxResource?.codexWorkspaceSummaryRef,
	).toBeUndefined();
	await expect(events.persistSkillEvidence(native)).rejects.toMatchObject({
		code: "unavailable",
	});
});

it("persists the formal Codex allocation byte receipt once and distinguishes acceptance on refresh", async () => {
	const { events, read, bytes, native, detail } = await formalSkillEvidence();
	await expect(events.persistSkillEvidence(native)).rejects.toMatchObject({
		code: "unavailable",
	});
	expect((await read())?.runtimeCursor).toBeNull();
	expect(await events.persistSkillEvidence(bytes)).toBe("persisted");
	expect(await read()).toMatchObject({
		runtimeCursor: bytes.event.cursor,
		executionStatus: "unknown",
	});
	expect(await events.persistSkillEvidence(bytes)).toBe("persisted");
	expect(await detail()).toMatchObject({
		execution: {
			status: "unknown",
			nativeInvocation: { kind: "skill", name: "workspace-summary" },
		},
		skillEvidence: {
			byteVerification: { status: "verified" },
			nativeAcceptance: { status: "unverified" },
		},
		events: [],
	});
	expect(await events.persistSkillEvidence(native)).toBe("persisted");
	const original = await detail();
	expect(original).toMatchObject({
		execution: { status: "unknown" },
		skillEvidence: {
			byteVerification: { status: "verified" },
			nativeAcceptance: { status: "verified" },
		},
		events: [],
	});
	expect(await events.persistSkillEvidence(native)).toBe("persisted");
	expect(await detail()).toEqual(original);
	expect((await read())?.runtimeCursor).toBe(native.event.cursor);
});

it("keeps the formal Codex allocation reference on the original Web Session and admission replay", async () => {
	const { api, claim, read, invocation, request } =
		await formalCodexSession(approved);
	const state = await read();
	expect(state?.sandboxResource?.status).toBe("ready");
	expect(state?.sandboxResource?.codexWorkspaceSummaryRef).toMatch(
		/^[a-f0-9]{64}$/,
	);
	expect(await create(api)).toMatchObject({
		outcome: "replayed",
		result: { conversationId: claim.conversationId },
	});
	expect(await invocation.admit(request)).toMatchObject({
		outcome: "replayed",
		result: { executionId: claim.executionId },
	});
	expect((await read())?.sandboxResource?.codexWorkspaceSummaryRef).toEqual(
		state?.sandboxResource?.codexWorkspaceSummaryRef,
	);
});

describe("real PostgreSQL reserve/Conversation transactions", () => {
	it.each(["compatibility", "enabled"] as const)(
		"recovers the admitted SDK allocation after %s is rolled back",
		async (phase) => {
			const compat = phase === "compatibility";
			const eci = { ...workloadTestPolicy, namespace: config.namespace };
			const acs = {
				...eci,
				sessionRuntimePlacement: {
					compute: "acs",
					architecture: "amd64",
				} as const,
			};
			const sourcePolicy = compat ? acs : eci;
			const rollbackPolicy = acs;
			const sourceHash = workloadResourceConfigurationHashV1(sourcePolicy);
			const repository = "registry.example.test/runtime/codex";
			const projection = await seedReserveAgent(
				"codex",
				true,
				false,
				repository,
				sourceHash,
			);
			const binding = projection.standardTemplateBinding;
			const original = {
				schemaVersion: 1 as const,
				imageDigest,
				resourceProfileRef: sourcePolicy.resourceProfileRef,
				resourceConfigurationHash: sourceHash,
				maximumConcurrentExecutions: 8,
				conformanceEvidenceHash: "c".repeat(64),
			};
			const compatibleApproval = {
				binding,
				profile: {
					...original,
					resourceConfigurationHash: workloadResourceConfigurationHashV1(acs),
					...(compat ? {} : { conformanceEvidenceHash: "d".repeat(64) }),
				},
			};
			const phaseApprovals = compat ? [compatibleApproval] : undefined;
			let reserveConfig: SessionSandboxReserveConfigurationV1 | null = null;
			if (!compat) {
				reserveConfig = {
					...config,
					resourceCosts: [{ resources, resourceConfigurationHash: sourceHash }],
					profiles: config.profiles.map((profile) => ({
						...profile,
						resourceConfigurationHash: sourceHash,
					})),
				};
				const reserve = await ready(reserves(reserveConfig));
				const denied = execution(reserveConfig, undefined, [
					compatibleApproval,
				]);
				await expect(
					create(denied, "user-a", "web", "wrong-stage"),
				).rejects.toThrow();
				expect(await sql`select 1 from platform.conversations`).toHaveLength(0);
				expect(
					await sql`select 1 from platform.session_sandbox_allocations`,
				).toHaveLength(0);
				expect(await sql`select 1 from platform.outbox_items`).toHaveLength(0);
				expect(
					await sql`select status from platform.session_sandbox_reserves where sandbox_id = ${reserve.sandboxId}`,
				).toEqual([{ status: "ready" }]);
				expect(await reserve.store.retire(reserve.sandboxId)).toBe(true);
			}
			const result = await create(
				execution(reserveConfig, undefined, phaseApprovals),
			);
			if (result.outcome !== "accepted")
				throw new Error("Expected committed Session");
			const conversationId = result.result.conversationId;
			const [outbox] =
				await sql`select id from platform.outbox_items where scope_id = ${conversationId} and operation = 'conversation.sandbox.reconcile.v1'`;
			expect(outbox).toBeDefined();
			const worker = (
				policy: typeof eci,
				approvals?: readonly SdkSessionWriteApprovalV1[],
				includeOriginal = true,
			) =>
				createSessionSandboxWorkerPolicyV1({
					policy,
					templateModelBindings: [binding],
					executionCapacityProfiles: !includeOriginal
						? [compatibleApproval.profile]
						: compat
							? [original]
							: [original, compatibleApproval.profile],
					sdkSessionWriteApprovals: approvals,
				});
			const dispatch = (sandboxPolicy: ReturnType<typeof worker>) => {
				const store = new PostgresConversationDispatchStoreV1({
					databaseUrl: database.databaseUrl,
					userDirectory: directory,
					sandboxPolicy,
				});
				stores.push(store);
				return store;
			};
			const request = {
				schemaVersion: 1 as const,
				itemId: outbox!.id,
				leaseDurationMs: 30_000,
			};
			const sourceWorker = dispatch(worker(sourcePolicy, phaseApprovals));
			const adopted = await sourceWorker.claimSandboxReconciliation({
				...request,
				workerId: "initial-worker",
			});
			if (!adopted) throw new Error("Expected first allocation claim");
			expect(adopted.modelProjection).toEqual(projection);
			const [before] =
				await sql`select sandbox_id, resource_policy, resource_fence from platform.session_sandbox_allocations where conversation_id = ${conversationId}`;
			expect(before?.resource_policy).toMatchObject({
				resourceConfigurationHash: sourceHash,
			});
			await sql`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${outbox!.id}`;
			const rollbackWorker = dispatch(
				worker(rollbackPolicy, compat ? undefined : [compatibleApproval]),
			);
			if (!compat) {
				const ignored = new Error("discard failed recovery check");
				const reasons: string[] = [];
				await expect(
					sql.begin(async (tx) => {
						const denied = await claimSandboxReconciliation(
							tx,
							{
								itemId: outbox!.id,
								workerId: "worker-without-original-eci",
								leaseDurationMs: 30_000,
								onWait: (reason) => reasons.push(reason),
							},
							worker(rollbackPolicy, [compatibleApproval], false),
							directory,
						);
						expect(denied).toBeNull();
						throw ignored;
					}),
				).rejects.toBe(ignored);
				expect(reasons).toEqual(["capacity_mismatch"]);
			}
			const restored = await rollbackWorker.claimSandboxReconciliation({
				...request,
				workerId: "rollback-worker",
			});
			if (!restored)
				throw new Error("Expected recovery of the committed allocation");
			expect(restored.sandbox).toEqual(adopted.sandbox);
			expect(restored.policy).toEqual(adopted.policy);
			expect(restored.modelProjection).toEqual(projection);
			expect(restored.deliveryFence).toBe(adopted.deliveryFence + 1);
			expect(restored.resourceFence).toBe(adopted.resourceFence);
			await expect(
				rollbackWorker.prepareSandboxReconciliation({
					claim: restored,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(true);
			expect(
				await sql`select sandbox_id, resource_policy, resource_fence from platform.session_sandbox_allocations where conversation_id = ${conversationId}`,
			).toEqual([before]);
			const observation = {
				status: "ready" as const,
				resources: (
					[
						"Pod",
						"Service",
						"ServiceAccount",
						"PersistentVolumeClaim",
						"NetworkPolicy",
						"Secret",
					] as const
				).map((kind) => ({
					kind,
					namespace: config.namespace,
					name: restored.sandbox.resourceName,
					uid: `uid-${kind}`,
					resourceVersion: "1",
				})),
			};
			await expect(
				sourceWorker.recordSandboxObservation({ claim: adopted, observation }),
			).resolves.toBe("stale");
			await expect(
				rollbackWorker.recordSandboxObservation({
					claim: restored,
					observation,
				}),
			).resolves.toBe("committed");
			expect(
				await sql`select status from platform.outbox_items where id = ${outbox!.id}`,
			).toEqual([{ status: "succeeded" }]);
		},
	);

	it("prepares and claims a five-resource Pi reserve from the shared deployment profile", async () => {
		const repository = "registry.example.test/runtime/pi";
		const cluster = fakeKubernetesApi();
		const policy = {
			...workloadTestPolicy,
			namespace: config.namespace,
			imageRepository: repository,
			piSessionPlacement: {
				architecture: "amd64",
				legacyUnplaced: "reject",
			} as const,
			runtimeAuth: {
				...sessionSandboxRuntimeAuthFixture,
				fileExchangeOrigin: `http://platform-api.${config.namespace}.svc:3000`,
			},
			fileExchangeEgress: [
				{
					destination: {
						namespace: config.namespace,
						podLabels: { component: "platform-api" },
					},
					port: 3000,
				},
			],
		};
		const hash = workloadResourceConfigurationHashV1(policy);
		const projection = await seedReserveAgent(
			"pi",
			true,
			false,
			repository,
			hash,
		);
		// Publish the managed target through the existing readiness-triggered registration.
		await sql`update platform.workload_reconciliations set registered_pod_uid='fixture-agent-pod' where agent_id='agent'`;
		const cost = {
			cpuMillis: 1000,
			memoryBytes: 128 * 1024 ** 2,
			storageBytes: 20 * 1024 ** 3,
		};
		const configuration = {
			...config,
			totalBudget: {
				cpuMillis: cost.cpuMillis * 2,
				memoryBytes: cost.memoryBytes * 2,
				storageBytes: cost.storageBytes * 2,
			},
			resourceCosts: [{ resourceConfigurationHash: hash, resources: cost }],
			profiles: config.profiles.map((item) => ({
				...item,
				templateId: "pi",
				resourceConfigurationHash: hash,
				resources: cost,
				maximum: 1,
			})),
		};
		const profile = {
			namespace: policy.namespace,
			templateImage: `${repository}@${imageDigest}`,
			initImage: `registry.example.test/worker@${imageDigest}`,
			volumeBytes: 16 * 1024 ** 3,
			ephemeralStorageBytes: cost.storageBytes,
		};
		const client = {
			...cluster.client,
			namespace: policy.namespace,
			async create<T extends (typeof cluster.writes)[number]>(object: T) {
				const created = await cluster.client.create(object);
				if (created.kind !== "Pod") return created;
				const { name, uid } = created.metadata ?? {};
				if (!name || !uid) throw new Error("Expected assigned Pod");
				const pod = cluster.resources.get(`Pod/${name}`);
				if (!pod) throw new Error("Expected persisted Pod");
				const podIP = "10.0.0.3";
				Object.assign(pod, {
					status: {
						phase: "Running",
						podIP,
						conditions: [{ type: "Ready", status: "True" }],
						containerStatuses: [
							{
								name: "runtime",
								ready: true,
								restartCount: 0,
								image: profile.templateImage,
								imageID: profile.templateImage,
							},
						],
						initContainerStatuses: [
							{
								name: "workspace-checkpoint-restore",
								ready: true,
								restartCount: 0,
								image: profile.initImage,
								imageID: profile.initImage,
								state: {
									terminated: {
										exitCode: 0,
										message: JSON.stringify({
											schemaVersion: 1,
											podUid: uid,
											sequence: 0,
										}),
									},
								},
							},
						],
					},
				});
				const endpoints = {
					apiVersion: "v1",
					kind: "Endpoints",
					metadata: { name, namespace: policy.namespace },
					subsets: [
						{
							addresses: [
								{
									ip: podIP,
									targetRef: {
										kind: "Pod",
										name,
										uid,
										namespace: policy.namespace,
									},
								},
							],
							ports: [{ port: 8080 }],
						},
					],
				};
				cluster.resources.set(`Endpoints/${name}`, endpoints);
				return created;
			},
		};
		const adapter = createSessionSandboxReserveAdapterV1({
			workload: {
				client,
				policy,
				templateModelBindings: [projection.standardTemplateBinding],
			},
			serviceToken: sessionSandboxDeploymentTokenFixture,
			fetch: async () => new Response(null, { status: 200 }),
		});
		const worker = createPlatformSessionReserveWorkerV1({
			databaseUrl: database.databaseUrl,
			configuration,
			workspaceCheckpointProfile: profile,
			adapter,
		});
		const createThroughApi = async (
			key: string,
			workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1,
		) => {
			const fixture = new URL(
				"../../../tests/fixtures/platform-api-deployment.mjs",
				import.meta.url,
			).href;
			const module = `
				import { createPlatformApiAssemblyInput as fixture } from ${JSON.stringify(fixture)};
				export function createPlatformApiAssemblyInput() {
					const input = fixture();
					return {
						...input,
						databaseUrl: ${JSON.stringify(database.databaseUrl)},
						identity: {
							...input.identity,
							async resolve() {
								return { ...await input.identity.resolve(), userId: 'user-a' };
							},
							async resolveUser(userId) {
								return {
									schemaVersion: 1,
									userId,
									accountStatus: 'active',
									organizationIds: [],
									authorizationRevision: 'user-1',
								};
							},
						},
						sessionSandboxReserves: ${JSON.stringify(configuration)},
						workspaceCheckpointProfile: ${JSON.stringify(workspaceCheckpointProfile)},
					};
				}
			`;
			const assembly = await loadPlatformApiAssembly(
				`data:text/javascript,${encodeURIComponent(module)}`,
			);
			try {
				const response = await createPlatformApp(assembly.dependencies).request(
					"/api/v1/agents/agent/conversations",
					{
						method: "POST",
						headers: {
							"Idempotency-Key": key,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ schemaVersion: 1 }),
					},
				);
				expect(response.status).toBe(201);
				return ConversationProjectionV1Schema.parse(await response.json())
					.conversationId;
			} finally {
				await assembly.close();
			}
		};
		try {
			const before = await createThroughApi("previous-deployment");
			await worker.reconcile();
			expect(await worker.reconcile()).toMatchObject({ unavailable: 0 });
			const [ready] =
				await sql`select sandbox_id,session_id,status from platform.session_sandbox_reserves`;
			expect(ready?.status).toBe("ready");
			expect(cluster.writes.map(({ kind }) => kind).sort()).toEqual([
				"NetworkPolicy",
				"Pod",
				"Secret",
				"Service",
				"ServiceAccount",
			]);
			const candidate = await createThroughApi("candidate-deployment", profile);
			expect(candidate).toBe(ready?.session_id);
			expect(
				await sql`select sandbox_id,workspace_storage,checkpoint_state from platform.session_sandbox_allocations where conversation_id=${candidate}`,
			).toMatchObject([
				{
					sandbox_id: ready?.sandbox_id,
					workspace_storage: "checkpoint",
					checkpoint_state: { profile },
				},
			]);
			await worker.reconcile();
			await worker.reconcile();
			const [stale] =
				await sql`select session_id from platform.session_sandbox_reserves where status='ready'`;
			if (!stale) throw new Error("Expected a second ready reserve");
			const restored = await createThroughApi("restored-deployment");
			expect(restored).not.toBe(stale.session_id);
			const after =
				await sql`select conversation_id, workspace_storage, checkpoint_state
				from platform.session_sandbox_allocations where conversation_id in (${before}, ${candidate}, ${restored})`;
			expect(after).toHaveLength(3);
			expect(after).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						conversation_id: before,
						workspace_storage: "pvc",
						checkpoint_state: null,
					}),
					expect.objectContaining({
						conversation_id: candidate,
						workspace_storage: "checkpoint",
						checkpoint_state: { profile },
					}),
					expect.objectContaining({
						conversation_id: restored,
						workspace_storage: "pvc",
						checkpoint_state: null,
					}),
				]),
			);
			expect(
				await sql`select status from platform.session_sandbox_reserves where session_id=${stale.session_id}`,
			).toEqual([{ status: "ready" }]);
		} finally {
			await worker.stop();
		}
	});

	async function verifyLegacyArchive(
		scenario:
			| "resume"
			| "expire"
			| "expire-after-resume-request"
			| "expire-after-restart"
			| "stop-after-prepare"
			| "expire-over-limit"
			| "retry-over-limit-new-stop",
	) {
		const overLimit =
			scenario === "expire-over-limit" ||
			scenario === "retry-over-limit-new-stop";
		const repository = "registry.example.test/runtime/pi";
		await seedReserveAgent("pi", true, false, repository);
		const created = await create(execution(null));
		if (created.outcome !== "accepted")
			throw new Error("Expected created Session");
		const sessionId = created.result.conversationId;
		const [a] =
			await sql`select sandbox_id, resource_name from platform.session_sandbox_allocations where conversation_id=${sessionId}`;
		const t = {
			sessionId,
			agentId: "agent",
			sandboxId: String(a?.sandbox_id),
			name: String(a?.resource_name),
			namespace: config.namespace,
			sessionGeneration: 1,
			resourceFence: 2,
			uid: "original-pvc",
			resourceVersion: "4",
		};
		async function executeManagement(
			command: "stop_agent" | "restart_agent",
			revision: number,
		) {
			const manager = new PostgresAgentManagementTransactionV1({
				databaseUrl: database.databaseUrl,
			});
			try {
				return await createAgentManagementV1(manager).executeManagementCommand(
					{
						schemaVersion: 1,
						command,
						agentId: t.agentId,
						expectedRevision: revision,
						idempotencyKey: `${command}-archived-agent-${revision}`,
						requestId: `${command}-archived-agent-${revision}`,
						traceId: "archive-stop",
					},
					{
						schemaVersion: 1,
						userId: "user-a",
						accountStatus: "active",
						organizationIds: [],
						isAdministrator: false,
					},
				);
			} finally {
				await manager.close();
			}
		}

		const pvc = {
			kind: "PersistentVolumeClaim",
			namespace: config.namespace,
			name: t.name,
			uid: t.uid,
			resourceVersion: "3",
		};
		const stopReceipt = {
			schemaVersion: 1,
			sandboxId: t.sandboxId,
			sessionId,
			sourceGeneration: 1,
			sourceResourceFence: 1,
			targetGeneration: 1,
			targetResourceFence: 2,
			removed: [],
			retainedPVC: pvc,
		};
		const stopped = {
			status: "stopped",
			resources: [pvc],
			sourceStop: stopReceipt,
		};
		const sourcePolicy = {
			namespace: config.namespace,
			resourceConfigurationHash: resourceHash,
			configurationRevision: 1,
			workloadRevision: 1,
			managementFence: 1,
			imageDigest,
		};
		const lifecycle = {
			schemaVersion: 1,
			reason: "idle_reclaim",
			authority: {
				kind: "management",
				applicationId: "application",
				managementRevision: 1,
				managementFence: 1,
				workloadRevision: 1,
				targetDesiredState: "running",
			},
			source: {
				sandbox: {
					schemaVersion: 1,
					sandboxId: t.sandboxId,
					sessionId,
					agentId: "agent",
					principal: { kind: "user", id: "user-a" },
					channelId: "web",
					generation: 1,
					resourceName: t.name,
					workspaceScope: t.sandboxId,
				},
				resourceFence: 1,
				policy: sourcePolicy,
				observation: { status: "stopped", resources: [pvc] },
				modelProjection: {
					standardTemplateBinding: {
						templateId: "pi",
						driver: "pi",
						imageDigest,
					},
				},
			},
			stopReceipt,
		};
		await sql`update platform.session_sandbox_allocations set status='stopped',desired_state='stopped',resource_fence=2,
		resource_observation=${sql.json(stopped)},resource_policy=${sql.json(sourcePolicy)} where conversation_id=${sessionId}`;
		await sql`update platform.outbox_items set status='succeeded', payload=payload || ${sql.json({ lifecycle })} where scope_id=${sessionId}`;
		await sql`insert into platform.conversation_audit_events(id,conversation_id,agent_id,actor_id,action,trace_id,request_id,occurred_at,details)
		values('stopped-proof',${sessionId},'agent','user-a','conversation.sandbox.observed','trace','request',now()-interval '8 days',
			${sql.json({ sandboxId: t.sandboxId, sessionGeneration: 1, resourceFence: 2, status: "stopped" })})`;
		const profile = {
			namespace: config.namespace,
			templateImage: `${repository}@${imageDigest}`,
			initImage: `registry.example.test/worker@${imageDigest}`,
			volumeBytes: 16 * 1024 ** 3,
			ephemeralStorageBytes: 20 * 1024 ** 3,
		};
		const retention = new PostgresSessionWorkspaceReclamationStoreV1(
			database.databaseUrl,
			{
				namespace: config.namespace,
				minimumStoppedMs: 90 * 86_400_000,
				retainedAgentIds: [],
				retainedSessionIds: [],
				retainedSandboxIds: [],
			},
			"deployment-retention-policy",
			7 * 86_400_000,
		);
		if (overLimit) {
			await sql`insert into platform.session_sandbox_resource_charges(sandbox_id,namespace,resources,compute_released)
				values(${t.sandboxId},${t.namespace},${sql.json(resources)},true)
				on conflict (sandbox_id) do update set resources=excluded.resources,compute_released=true`;
		}
		const checkpoints = new PostgresWorkspaceCheckpointStoreV1(
			database.databaseUrl,
		);
		try {
			expect((await retention.duePvcCandidates("")).candidates).toEqual([]);
			expect((await retention.duePvcArchives("")).candidates).toMatchObject([
				{ sandboxId: t.sandboxId },
			]);
			const intent = await retention.preparePvcArchive(t, profile);
			if (!intent) throw new Error("Expected archive operation");
			expect(await retention.preparePvcArchive(t, profile)).toBeUndefined();
			expect((await retention.pendingPvcArchives("")).targets).toMatchObject([
				{ operationId: intent.operationId, target: t },
			]);
			let podUid = "09876543-6e22-4d4a-8434-335643003456";
			let access = {
				sessionId,
				purpose: "archive",
				operationId: intent.operationId,
				archivePodUid: podUid,
				authorize: () => true,
			} as const;
			expect(await checkpoints.isCurrent(access)).toBe(false);
			await retention.authorizePvcArchiveCopy(intent, podUid);
			if (overLimit) {
				const policy = {
					namespace: t.namespace,
					minimumStoppedMs: 90 * 86_400_000,
					retainedAgentIds: [],
					retainedSessionIds: [],
					retainedSandboxIds: [],
				};
				await sql`revoke all on database platform_test from public`;
				const [readerRole] =
					await sql`select 1 from pg_roles where rolname='agent_infra_reclamation_ro'`;
				if (!readerRole) {
					const roleConnection = postgres(database.databaseUrl, { max: 1 });
					try {
						await roleConnection.unsafe(
							await readFile(
								new URL(
									"../../../deploy/ack/operator/session-workspace-reclamation-db-ro.sql",
									import.meta.url,
								),
								"utf8",
							),
						);
						await roleConnection`alter role agent_infra_reclamation_ro login password 'archive-preview-fixture'`;
					} finally {
						await roleConnection.end();
					}
				}
				const readerUrl = new URL(database.databaseUrl);
				readerUrl.username = "agent_infra_reclamation_ro";
				readerUrl.password = "archive-preview-fixture";
				const previewStore = new PostgresSessionWorkspaceReclamationStoreV1(
					readerUrl.toString(),
					policy,
					"archive-preview-fixture",
					7 * 86_400_000,
				);
				const preview = () => previewStore.previewRetention([t.name]);
				const age = (
					days: number,
				) => sql`update platform.conversation_audit_events set
					occurred_at=now()-${days} * interval '1 day' where id='stopped-proof' and conversation_id=${sessionId}`;
				try {
					await age(91);
					expect((await retention.duePvcCandidates("")).candidates).toEqual([]);
					expect((await preview()).pvc).toEqual([]);
					await age(8);
					const report = {
						kind: "over_limit",
						baseSequence: 0,
						workspaceBytes: workspaceCheckpointLimitBytesV1 + 1,
					} as const;
					expect(
						await checkpoints.reserve(access, report, {
							maxPartBytes: 128,
							maxDeltas: 3,
							maxDeltaBytes: 256,
						}),
					).toEqual({ outcome: "over_limit", sequence: 1 });
					const cluster = fakeKubernetesApi();
					const client = { ...cluster.client, namespace: t.namespace };
					const volume = sessionWorkspacePvcPort(client);
					const originalPvc = {
						apiVersion: "v1",
						kind: "PersistentVolumeClaim",
						metadata: {
							name: t.name,
							namespace: t.namespace,
							uid: t.uid,
							resourceVersion: t.resourceVersion,
							finalizers: ["kubernetes.io/pvc-protection"],
						},
						spec: { volumeName: "original-volume" },
						status: { phase: "Bound" },
					};
					cluster.seed(originalPvc);
					const archiver = createSessionWorkspaceArchiver({
						client,
						pvc: volume,
						store: retention,
						admission: {
							profile,
							policy: {
								...workloadTestPolicy,
								namespace: t.namespace,
								runtimeAuth: {
									...sessionSandboxRuntimeAuthFixture,
									fileExchangeOrigin: `http://platform-api.${t.namespace}.svc:3000`,
								},
								fileExchangeEgress: [
									{
										destination: {
											namespace: t.namespace,
											podLabels: { component: "platform-api" },
										},
										port: 3000,
									},
								],
							},
							serviceToken: sessionSandboxDeploymentTokenFixture,
						},
					});
					const signal = new AbortController().signal;
					const archiveWithoutAdmission = createSessionWorkspaceArchiver({
						client,
						pvc: volume,
						store: retention,
					});
					for (const identity of [
						{ uid: "replacement-uid" },
						{ resourceVersion: "99" },
					]) {
						cluster.seed({
							...originalPvc,
							metadata: { ...originalPvc.metadata, ...identity },
						});
						await archiveWithoutAdmission.runOnce(signal);
						expect(
							(await retention.readPvcArchive(t.sandboxId))?.result?.outcome,
						).toBe("over_limit");
						expect(await volume.read(t.name)).toMatchObject(identity);
					}
					cluster.seed(originalPvc);
					const otherReader = {
						apiVersion: "v1",
						kind: "Pod",
						metadata: {
							name: "fixture-reader",
							namespace: t.namespace,
							uid: "fixture-reader-uid",
							resourceVersion: "7",
						},
						spec: {
							volumes: [
								{
									name: "source",
									persistentVolumeClaim: { claimName: t.name },
								},
							],
						},
					};
					cluster.seed(otherReader);
					await archiveWithoutAdmission.runOnce(signal);
					expect(
						(await retention.readPvcArchive(t.sandboxId))?.result?.outcome,
					).toBe("over_limit");
					await client.delete(otherReader);
					await archiveWithoutAdmission.runOnce(signal);
					expect(await retention.readPvcArchive(t.sandboxId)).toBeUndefined();
					expect(await checkpoints.isCurrent(access)).toBe(false);
					await archiver.runOnce(signal);
					await archiver.runOnce(signal);
					expect(cluster.writes).toEqual([]);
					expect((await retention.duePvcArchives("")).candidates).toEqual([]);
					expect((await retention.duePvcCandidates("")).candidates).toEqual([]);
					expect(await preview()).toEqual({
						archive: [],
						pvc: [],
						checkpoint: [],
					});
					expect(await volume.read(t.name)).toEqual({
						uid: t.uid,
						resourceVersion: t.resourceVersion,
					});
					const charges =
						() => sql`select released, resources->>'storageBytes' as storage
					from platform.session_sandbox_resource_charges where sandbox_id=${t.sandboxId}`;
					expect(await charges()).toEqual([
						{ released: false, storage: String(resources.storageBytes) },
					]);
					expect(await previewStore.inspectRetention(t)).toMatchObject({
						state: {
							workspace_storage: "pvc",
							archive_phase: "failed",
							archive_copy_outcome: "over_limit",
							released: false,
						},
						journal: [
							{ action: "conversation.workspace.archive.started" },
							{ action: "conversation.workspace.archive.over_limit" },
						],
					});
					if (scenario === "retry-over-limit-new-stop") {
						const nextFence = t.resourceFence + 1;
						const receipt = {
							...stopReceipt,
							sourceResourceFence: t.resourceFence,
							targetResourceFence: nextFence,
						};
						await sql`update platform.session_sandbox_allocations set resource_fence=${nextFence},
							resource_observation=${sql.json({ ...stopped, sourceStop: receipt })}
							where sandbox_id=${t.sandboxId}`;
						await sql`update platform.outbox_items set payload=jsonb_set(payload,'{lifecycle}',
							${sql.json({ ...lifecycle, source: { ...lifecycle.source, resourceFence: t.resourceFence }, stopReceipt: receipt })})
							where scope_id=${sessionId}`;
						await sql`insert into platform.conversation_audit_events(id,conversation_id,agent_id,actor_id,action,trace_id,request_id,occurred_at,details)
							values('next-stopped-proof',${sessionId},'agent','user-a','conversation.sandbox.observed','trace','request',now()-interval '8 days',
								${sql.json({ sandboxId: t.sandboxId, sessionGeneration: 1, resourceFence: nextFence, status: "stopped" })})`;
						const { resourceVersion: _version, ...fresh } = {
							...t,
							resourceFence: nextFence,
						};
						expect((await preview()).archive).toEqual([fresh]);
						expect((await retention.duePvcArchives("")).candidates).toEqual([
							fresh,
						]);
						expect(
							await retention.preparePvcArchive(
								{ ...fresh, resourceVersion: t.resourceVersion },
								profile,
							),
						).toMatchObject({
							operationId: expect.not.stringMatching(intent.operationId),
							target: { resourceFence: nextFence, uid: t.uid },
						});
						return;
					}
					await age(91);
					const { resourceVersion: _version, ...candidate } = t;
					expect({
						worker: (await retention.duePvcCandidates("")).candidates,
						preview: (await preview()).pvc,
					}).toEqual({ worker: [candidate], preview: [candidate] });
					const protecting = new PostgresSessionWorkspaceReclamationStoreV1(
						database.databaseUrl,
						{ ...policy, retainedSessionIds: [sessionId] },
						"archive-protected-fixture",
					);
					try {
						expect((await protecting.duePvcCandidates("")).candidates).toEqual(
							[],
						);
					} finally {
						await protecting.close();
					}
					const reclamation = createSessionWorkspaceReclamationV1(
						retention,
						volume,
					);
					cluster.seed({
						...originalPvc,
						metadata: { ...originalPvc.metadata, uid: "m-replacement" },
					});
					await expect(reclamation.execute(t)).rejects.toThrow(
						"WORKSPACE_PVC_IDENTITY_CONFLICT",
					);
					expect(await volume.read(t.name)).toMatchObject({
						uid: "m-replacement",
					});
					cluster.seed(originalPvc);
					cluster.loseNextDelete("PersistentVolumeClaim", t.name);
					await expect(reclamation.execute(t)).rejects.toThrow();
					expect(await charges()).toEqual([
						{ released: false, storage: String(resources.storageBytes) },
					]);
					expect(await previewStore.inspectRetention(t)).toMatchObject({
						state: { conversation_status: "unavailable" },
					});
					await cluster.completeDeferredDelete();
					expect(await reclamation.execute(t)).toBe("completed");
					expect(await reclamation.execute(t)).toBe("completed");
					expect(await volume.read(t.name)).toBeNull();
					expect(await charges()).toEqual([
						{ released: true, storage: String(resources.storageBytes) },
					]);
					expect(
						(await previewStore.inspectRetention(t)).journal.map(
							({ action }) => action,
						),
					).toEqual([
						"conversation.workspace.archive.started",
						"conversation.workspace.archive.over_limit",
						"conversation.workspace.reclamation.started",
						"conversation.workspace.reclamation.completed",
					]);
				} finally {
					await previewStore.close();
				}
				return;
			}
			const serviceToken = "test-archive-credential";
			const sourceBinding = {
				namespace: t.namespace,
				sandboxId: t.sandboxId,
				generation: 1,
				resourceFence: 2,
			};
			const sourceToken = sessionSandboxArchiveTokenV1(
				serviceToken,
				sourceBinding,
				intent.operationId,
				podUid,
			);
			await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values('second-agent',1,'user-1')`;
			for (const [agentId, actorId] of [
				["agent", "other-user"],
				["second-agent", "user-a"],
			] as const) {
				const otherSession = randomUUID();
				const otherSandbox = randomUUID();
				const otherName = `sandbox-${otherSandbox}`;
				const otherUid = randomUUID();
				const otherTarget = {
					...t,
					sessionId: otherSession,
					sandboxId: otherSandbox,
					name: otherName,
					uid: otherUid,
					agentId,
				};
				await sql`insert into platform.conversations (id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision)
				values (${otherSession},${agentId},${actorId},'web','ready',1,'user-1')`;
				const state = {
					profile,
					archive: {
						...intent,
						target: otherTarget,
						sessionId: otherSession,
						sandboxId: otherSandbox,
						uid: otherUid,
						namespace: t.namespace,
						generation: 1,
						resourceFence: 2,
						podUid,
					},
				};
				const otherObservation = {
					...stopped,
					sourceStop: {
						...stopReceipt,
						retainedPVC: { ...pvc, uid: otherUid, name: otherName },
					},
				};
				await sql`insert into platform.session_sandbox_allocations (sandbox_id,conversation_id,agent_id,actor_id,principal_type,channel_id,session_generation,resource_name,workspace_scope,status,desired_state,resource_fence,resource_observation,checkpoint_state,created_at,updated_at)
				values (${otherSandbox},${otherSession},${agentId},${actorId},'user','web',1,${otherName},${otherSandbox},'stopped','stopped',2,${sql.json(otherObservation)},${sql.json(state)},now(),now())`;
				const authorize =
					(
						token: string,
					): Parameters<typeof checkpoints.isCurrent>[0]["authorize"] =>
					(binding) =>
						!!binding.archivePodUid &&
						sessionSandboxArchiveTokenV1(
							serviceToken,
							binding,
							intent.operationId,
							binding.archivePodUid,
						) === token;
				const unauthenticated = {
					...access,
					sessionId: otherSession,
					authorize: authorize(sourceToken),
				};
				const ownToken = sessionSandboxArchiveTokenV1(
					serviceToken,
					{ ...sourceBinding, sandboxId: otherSandbox },
					intent.operationId,
					podUid,
				);
				expect(
					await checkpoints.isCurrent({
						...unauthenticated,
						authorize: authorize(ownToken),
					}),
				).toBe(true);
				expect(
					await checkpoints.reserve(
						unauthenticated,
						{
							kind: "full",
							baseSequence: 0,
							workspaceBytes: 1,
							parts: [{ sizeBytes: 1, sha256: "f".repeat(64) }],
						},
						{ maxPartBytes: 10, maxDeltas: 3, maxDeltaBytes: 30 },
					),
				).toBeUndefined();
				expect(
					await checkpoints.confirm(unauthenticated, async () => true),
				).toBeUndefined();
			}
			const retiredPod = "09876543-6e22-4d4a-8434-335643003458";
			await retention.releasePvcArchivePod(intent, podUid);
			expect(await checkpoints.isCurrent(access)).toBe(false);
			await retention.authorizePvcArchiveCopy(intent, retiredPod);
			expect(await checkpoints.isCurrent(access)).toBe(false);
			expect(
				await checkpoints.isCurrent({ ...access, archivePodUid: retiredPod }),
			).toBe(true);
			await retention.releasePvcArchivePod(intent, retiredPod);
			await retention.authorizePvcArchiveCopy(intent, podUid);
			const wrongPod = "09876543-6e22-4d4a-8434-335643003457";
			expect(
				await checkpoints.isCurrent({ ...access, archivePodUid: wrongPod }),
			).toBe(false);
			await expect(
				retention.authorizePvcArchiveCopy(intent, wrongPod),
			).rejects.toThrow("POD_CONFLICT");
			const sha256 = "d".repeat(64);
			const reserved = await checkpoints.reserve(
				access,
				{
					kind: "full",
					baseSequence: 0,
					workspaceBytes: 5,
					parts: [{ sizeBytes: 5, sha256 }],
				},
				{ maxPartBytes: 128, maxDeltas: 3, maxDeltaBytes: 256 },
			);
			if (reserved?.outcome !== "upload")
				throw new Error("Expected archive upload binding");
			const [part] = reserved.intent.parts;
			if (!part) throw new Error("Expected archive part");
			expect(
				await checkpoints.recordPart(access, 0, part.objectRef, {
					version: "1",
					etag: "archive",
					sha256,
					sizeBytes: 5,
					mediaType: "application/octet-stream",
				}),
			).toBe(true);
			await retention.releasePvcArchivePod(intent, podUid);
			expect(
				await checkpoints.confirm(access, async () => true),
			).toBeUndefined();
			podUid = randomUUID();
			await retention.authorizePvcArchiveCopy(intent, podUid);
			access = { ...access, archivePodUid: podUid };
			expect(
				await checkpoints.reserve(
					access,
					{
						kind: "full",
						baseSequence: 0,
						workspaceBytes: 5,
						parts: [{ sizeBytes: 5, sha256 }],
					},
					{ maxPartBytes: 128, maxDeltas: 3, maxDeltaBytes: 256 },
				),
			).toMatchObject({
				outcome: "upload",
				intent: {
					parts: [{ objectRef: part.objectRef, stored: { version: "1" } }],
				},
			});
			expect(
				await checkpoints.confirm(access, async () => false),
			).toMatchObject({ outcome: "incomplete" });
			await expect(
				retention.prepareArchivedPvcDeletion(intent, podUid),
			).rejects.toThrow("UNCONFIRMED");
			await sql`update platform.session_sandbox_allocations set resource_observation=jsonb_set(resource_observation,
			'{sourceStop,retainedPVC,uid}', '"replacement-pvc"') where sandbox_id=${t.sandboxId}`;
			expect(
				await checkpoints.confirm(access, async () => true),
			).toBeUndefined();
			expect(
				await sql`select checkpoint_state ? 'current' as adopted from platform.session_sandbox_allocations where sandbox_id=${t.sandboxId}`,
			).toEqual([{ adopted: false }]);
			await expect(
				retention.prepareArchivedPvcDeletion(intent, podUid),
			).rejects.toThrow("INTENT_CONFLICT");
			await sql`update platform.session_sandbox_allocations set resource_observation=${sql.json(stopped)} where sandbox_id=${t.sandboxId}`;
			expect(await checkpoints.confirm(access, async () => true)).toMatchObject(
				{ outcome: "saved", sequence: 1 },
			);
			expect(
				await sql`select checkpoint_state ? 'current' as adopted from platform.session_sandbox_allocations where sandbox_id=${t.sandboxId}`,
			).toEqual([{ adopted: false }]);
			await expect(
				retention.prepareArchivedPvcDeletion(intent, wrongPod),
			).rejects.toThrow("POD_CONFLICT");

			const confirmedByOriginal = access;
			await retention.releasePvcArchivePod(intent, podUid);
			podUid = randomUUID();
			await retention.authorizePvcArchiveCopy(intent, podUid);
			access = { ...access, archivePodUid: podUid };
			const readVersions = vi.fn(async () => true);
			expect(
				await checkpoints.confirm(confirmedByOriginal, readVersions),
			).toBeUndefined();
			expect(await checkpoints.confirm(access, readVersions)).toEqual({
				outcome: "incomplete",
			});
			expect(readVersions).not.toHaveBeenCalled();
			await expect(
				retention.prepareArchivedPvcDeletion(intent, podUid),
			).rejects.toThrow("UNCONFIRMED");
			const copiedSource = {
				kind: "full",
				baseSequence: 0,
				workspaceBytes: 5,
				parts: [{ sizeBytes: 5, sha256 }],
			} as const;
			const limits = { maxPartBytes: 128, maxDeltas: 3, maxDeltaBytes: 256 };
			expect(
				await checkpoints.reserve(
					access,
					{ ...copiedSource, workspaceBytes: 6 },
					limits,
				),
			).toEqual({ outcome: "conflict" });
			expect(
				await checkpoints.reserve(access, copiedSource, limits),
			).toMatchObject({
				outcome: "upload",
				intent: {
					parts: [{ objectRef: part.objectRef, stored: { version: "1" } }],
				},
			});
			expect(await checkpoints.confirm(access, async () => false)).toEqual({
				outcome: "incomplete",
			});
			await expect(
				retention.prepareArchivedPvcDeletion(intent, podUid),
			).rejects.toThrow("UNCONFIRMED");
			expect(await checkpoints.confirm(access, readVersions)).toEqual({
				outcome: "saved",
				sequence: 1,
			});
			expect(readVersions).toHaveBeenCalledExactlyOnceWith([
				expect.objectContaining({
					objectRef: part.objectRef,
					stored: expect.objectContaining({ version: "1" }),
				}),
			]);

			await expect(retention.completePvcArchive(intent)).rejects.toThrow(
				"UNCONFIRMED",
			);
			await retention.prepareArchivedPvcDeletion(intent, podUid);
			await persistSessionRestartFixture(database.databaseUrl, t.agentId);
			expect(
				await sql`select resource_fence, status from platform.session_sandbox_allocations where sandbox_id=${t.sandboxId}`,
			).toEqual([{ resource_fence: "2", status: "stopped" }]);
			await retention.completePvcArchive(intent);
			await retention.completePvcArchive(intent);
			expect(
				await sql`select sandbox_id, workspace_storage, desired_state from platform.session_sandbox_allocations where sandbox_id=${t.sandboxId}`,
			).toEqual([
				{
					sandbox_id: t.sandboxId,
					workspace_storage: "checkpoint",
					desired_state: "stopped",
				},
			]);
			expect(
				(await retention.pendingPvcArchives("")).targets.some(
					(entry) =>
						entry.operationId === intent.operationId &&
						entry.target.sandboxId === t.sandboxId,
				),
			).toBe(false);
			expect(await checkpoints.isCurrent(access)).toBe(false);
			if (scenario.startsWith("expire")) {
				const executionId = "archive-history-execution";
				await sql`insert into platform.conversation_executions (execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id, status, session_generation, delivery_fence, authorization_revision, created_at, updated_at)
				values (${executionId},${sessionId},'agent','user-a','web','archived-turn','completed',1,1,'agent-1',now(),now())`;
				await sql`insert into platform.conversation_messages (message_id,conversation_id,actor_id,role,text,execution_id,status,created_at)
				values ('archive-history-message',${sessionId},'user-a','user','retained history',${executionId},'submitted',now())`;
				if (scenario === "expire-after-resume-request")
					expect(
						await sql.begin((tx) =>
							requestSessionSandboxResume(tx, sessionId, new Date()),
						),
					).toBe(true);
				let expiryFence = t.resourceFence;
				if (scenario === "expire-after-restart") {
					expect(await executeManagement("restart_agent", 1)).toMatchObject({
						outcome: "accepted",
					});
					const [queued] =
						await sql`select a.status, a.resource_fence::int as fence,
							o.status as delivery, o.payload #> '{lifecycle,preparation}' as preparation
							from platform.session_sandbox_allocations a
							join platform.outbox_items o on o.scope_id = a.conversation_id
							where a.sandbox_id=${t.sandboxId} and o.operation='conversation.sandbox.reconcile.v1'`;
					expect(queued).toMatchObject({
						status: "unavailable",
						delivery: "pending",
						preparation: null,
					});
					expiryFence = queued?.fence;
					expect(expiryFence).toBeGreaterThan(t.resourceFence);
				}
				expect(
					await executeManagement(
						"stop_agent",
						scenario === "expire-after-restart" ? 2 : 1,
					),
				).toMatchObject({ outcome: "accepted" });
				await sql`update platform.conversation_audit_events set occurred_at=now()-interval '91 days'
				where id='stopped-proof' and conversation_id=${sessionId}`;
				await sql`update platform.session_sandbox_allocations
				set checkpoint_state=jsonb_set(checkpoint_state,'{cleanup}',${sql.json([
					{
						objectRef: "old-part",
						sizeBytes: 1,
						sha256,
						stored: { version: "old-version" },
					},
				])})
				where sandbox_id=${t.sandboxId}`;
				const { candidates } = await retention.dueCheckpointCandidates("");
				expect(candidates).toMatchObject([
					{ sessionId, resourceFence: expiryFence },
				]);
				expect((await retention.previewRetention([t.name])).checkpoint).toEqual(
					candidates,
				);
				const [candidate] = candidates;
				if (!candidate) throw new Error("Expected converted Session to expire");
				await retention.prepareCheckpointExpiration(candidate);
				const removed: string[] = [];
				expect(
					await checkpoints.cleanupPending({
						async fenceUpload() {
							return { version: "fence" };
						},
						async scan() {
							return { objects: [], cursor: null };
						},
						async remove(objectRef, version) {
							removed.push(`${objectRef}:${version}`);
						},
					}),
				).toBe(true);
				expect(removed.sort()).toEqual(
					[`${part.objectRef}:1`, "old-part:old-version"].sort(),
				);
				expect(
					await sql`select status from platform.conversations where id=${sessionId}`,
				).toEqual([{ status: "unavailable" }]);
				expect(
					await sql`select text from platform.conversation_messages where conversation_id=${sessionId}`,
				).toEqual([{ text: "retained history" }]);
				expect(
					await sql`select action from platform.audit_events where target_id=${sessionId}
				and action='conversation.workspace.checkpoint.expiration.completed'`,
				).toHaveLength(1);
				return;
			}
			expect(
				await sql.begin((tx) =>
					requestSessionSandboxResume(tx, sessionId, new Date()),
				),
			).toBe(true);
			const [item] =
				await sql`select id from platform.outbox_items where scope_id=${sessionId} and operation='conversation.sandbox.reconcile.v1'`;
			const waits: string[] = [];
			const workerPolicy = {
				namespace: config.namespace,
				resourceConfigurationHash: resourceHash,
			};
			const claim = await sql.begin((tx) =>
				claimSandboxReconciliation(
					tx,
					{
						itemId: item?.id,
						workerId: "archive-restore-worker",
						leaseDurationMs: 30000,
						onWait: (reason) => waits.push(reason),
					},
					workerPolicy,
					directory,
				),
			);
			expect(waits).toEqual([]);
			expect(claim).toMatchObject({
				sandbox: { sandboxId: t.sandboxId, sessionId },
				purpose: "prepare",
				policy: { workspaceCheckpoint: profile },
			});
			if (!claim) throw new Error("Expected archived Session preparation");
			expect(
				await sql.begin((tx) =>
					prepareSandboxReconciliation(
						tx,
						claim,
						30000,
						workerPolicy,
						directory,
					),
				),
			).toBe(true);
			const restore = await checkpoints.authorizeRestore(claim);
			expect(restore).toMatchObject({
				sequence: 1,
				chainSha256: expect.any(String),
			});
			if (!restore) throw new Error("Expected archived Session restore");
			expect(
				await checkpoints.restore({
					sessionId,
					purpose: "restore",
					operationId: restore.operationId,
					authorize: () => true,
				}),
			).toMatchObject({
				sequence: 1,
				chain: [
					{
						parts: [
							{ sha256, stored: expect.objectContaining({ version: "1" }) },
						],
					},
				],
			});
			if (scenario === "stop-after-prepare") {
				const [prepared] =
					await sql`select status, payload #> '{lifecycle,preparation}' as preparation
					from platform.outbox_items where id=${item?.id}`;
				expect(prepared).toMatchObject({
					status: "processing",
					preparation: expect.any(Object),
				});
				expect(await executeManagement("stop_agent", 1)).toMatchObject({
					outcome: "accepted",
				});
				const [stopping] =
					await sql`select a.status, a.resource_fence::int as fence, o.status as delivery, o.payload #> '{lifecycle,stopReceipt}' as stop_receipt
					from platform.session_sandbox_allocations a
					join platform.outbox_items o on o.scope_id = a.conversation_id
					where a.sandbox_id=${t.sandboxId} and o.id=${item?.id}`;
				expect(stopping).toMatchObject({
					status: "unavailable",
					delivery: "pending",
					stop_receipt: null,
				});
				expect(stopping?.fence).toBe(claim.resourceFence);
				await sql`update platform.conversation_audit_events set occurred_at=now()-interval '91 days'
					where id='stopped-proof' and conversation_id=${sessionId}`;
				expect(
					(await retention.dueCheckpointCandidates("")).candidates,
				).toEqual([]);
				expect((await retention.previewRetention([t.name])).checkpoint).toEqual(
					[],
				);
			}
		} finally {
			await Promise.all([checkpoints.close(), retention.close()]);
		}
	}

	it.each([
		"resume",
		"expire",
		"expire-after-resume-request",
		"expire-after-restart",
		"stop-after-prepare",
		"expire-over-limit",
		"retry-over-limit-new-stop",
	] as const)(
		"keeps the PVC bound until the same confirmed legacy Pi archive can replace it (%s)",
		verifyLegacyArchive,
	);
	it.each([false, true])(
		"admits a nonempty Pi restore and commits its observation (ready: %s)",
		async (ready) => {
			const repository = "registry.example.test/runtime/pi";
			await seedReserveAgent("pi", true, false, repository);
			const profile = {
				namespace: config.namespace,
				templateImage: `${repository}@${imageDigest}`,
				initImage: `registry.example.test/worker@${imageDigest}`,
				volumeBytes: 16 * 1024 ** 3,
				ephemeralStorageBytes: 20 * 1024 ** 3,
			};
			const checkpoints = new PostgresWorkspaceCheckpointStoreV1(
				database.databaseUrl,
			);
			try {
				const created = await create(execution(null, profile));
				if (created.outcome !== "accepted")
					throw new Error("Expected created Session");
				const id = created.result.conversationId;
				const [allocation] =
					await sql`select workspace_storage,checkpoint_state from platform.session_sandbox_allocations where conversation_id=${id}`;
				expect(allocation).toMatchObject({
					workspace_storage: "checkpoint",
					checkpoint_state: { profile },
				});
				await sql`update platform.session_sandbox_allocations set checkpoint_state=checkpoint_state || '{"current":{"sequence":1,"chain":[{"sequence":1,"kind":"full","workspaceBytes":1,"parts":[{"sizeBytes":1,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}]}}'::jsonb where conversation_id=${id}`;
				const [item] =
					await sql`select id from platform.outbox_items where scope_id=${id} and operation='conversation.sandbox.reconcile.v1'`;
				if (!item) throw new Error("Expected reconcile item");
				const policy = {
					namespace: config.namespace,
					resourceConfigurationHash: resourceHash,
				};
				const claimAs = (workerId: string) =>
					sql.begin((tx) =>
						claimSandboxReconciliation(
							tx,
							{
								itemId: item.id,
								workerId,
								leaseDurationMs: 30000,
							},
							policy,
							directory,
						),
					);
				const claim = await claimAs("pi-worker");
				if (!claim) throw new Error("Expected prepare claim");
				const restore = await checkpoints.authorizeRestore(claim);
				if (!restore || !("chainSha256" in restore))
					throw new Error("Expected nonempty restore");
				expect(
					await sql.begin((tx) =>
						prepareSandboxReconciliation(tx, claim, 30000, policy, directory),
					),
				).toBe(true);
				const resources = sessionSandboxReserveResourceKindsV1
					.filter((kind) => kind !== "PersistentVolumeClaim")
					.map((kind) => ({
						kind,
						name: claim.sandbox.resourceName,
						namespace: config.namespace,
						uid: `uid-${kind}`,
						resourceVersion: "1",
					}));
				expect(
					await sql.begin((tx) =>
						recordSandboxObservation(
							tx,
							claim,
							{
								status: "observed",
								resources,
								waitingReason: "PodInitializing",
							},
							policy,
							directory,
						),
					),
				).toBe("committed");
				await expect(
					checkpoints.authorizeRestore(claim),
				).resolves.toBeUndefined();
				const next = await vi.waitFor(
					async () => {
						const successor = await claimAs("pi-worker-successor");
						if (!successor) throw new Error("Waiting for the prepare retry");
						return successor;
					},
					{ timeout: 5000, interval: 100 },
				);
				expect(next).toMatchObject({
					itemId: claim.itemId,
					resourceFence: claim.resourceFence,
					deliveryFence: claim.deliveryFence + 1,
					leaseOwner: "pi-worker-successor",
				});
				await expect(checkpoints.authorizeRestore(next)).resolves.toEqual(
					restore,
				);
				expect(
					await sql.begin((tx) =>
						prepareSandboxReconciliation(tx, next, 30000, policy, directory),
					),
				).toBe(true);
				expect(
					await sql.begin((tx) =>
						recordSandboxObservation(
							tx,
							next,
							ready
								? {
										status: "ready",
										resources,
										workspaceCheckpointRestore: {
											schemaVersion: 1,
											podUid: "uid-Pod",
											sequence: restore.sequence,
											chainSha256: restore.chainSha256,
										},
									}
								: {
										status: "observed",
										resources,
										failureCode: "workspace.checkpoint_restore",
									},
							policy,
							directory,
						),
					),
				).toBe("committed");
				const [observed] =
					await sql`select status,resource_observation from platform.session_sandbox_allocations where conversation_id=${id}`;
				expect(observed?.status).toBe(ready ? "ready" : "observed");
				if (!ready)
					expect(observed?.resource_observation).toMatchObject({
						failureCode: "workspace.checkpoint_restore",
					});
				else {
					await sql`update platform.conversations set updated_at=now()-interval '31 minutes' where id=${id}`;
					await sql`update platform.session_sandbox_allocations
							set checkpoint_state=checkpoint_state || jsonb_build_object('overLimitSince',now()-interval '2 days')
							where conversation_id=${id}`;
					const reclaim = await sql.begin(async (tx) => {
						await tx`select id from platform.agents where id='agent' for update`;
						return persistSessionSandboxUpgradeIntents(tx, {
							agentId: "agent",
							workerId: "reclaimer",
							traceId: "trace",
							requestId: "request",
							idleSandboxReclaimAfterMs: 30 * 60 * 1000,
						});
					});
					expect(reclaim).toBe(1);
					const drain = await claimAs("loss-drain");
					if (!drain) throw new Error("Expected original drain");
					expect(drain).toMatchObject({
						purpose: "drain",
						resourceFence: next.resourceFence,
					});
					await checkpoints.planLifecycleCheckpoint(drain, {
						podUid: "uid-Pod",
						absent: true,
					});
					expect(
						await sql.begin((tx) =>
							requestSessionSandboxResume(tx, id, new Date()),
						),
					).toBe(true);
					let cleanup: SessionSandboxReconciliationClaimV1 = await vi.waitFor(
						async () => {
							const fresh = await claimAs("loss-delete");
							if (!fresh?.lifecycle?.checkpointDeletion)
								throw new Error("Waiting for deletion authority");
							return fresh;
						},
						{ timeout: 5000, interval: 100 },
					);
					const deletion = cleanup.lifecycle?.checkpointDeletion;
					const managementFence = cleanup.lifecycle?.authority.managementFence;
					if (!deletion || managementFence === undefined)
						throw new Error("Expected bound checkpoint evidence");
					expect(deletion).toEqual({
						podUid: "uid-Pod",
						outcome: "pod_lost",
						sequence: restore.sequence,
					});
					const removed = resources.map((resource) => ({
						resource,
						preconditions: {
							uid: resource.uid,
							resourceVersion: resource.resourceVersion,
						},
						absence: {
							kind: resource.kind,
							name: resource.name,
							namespace: resource.namespace,
						},
					}));
					for (const proof of removed) {
						const { absence, ...evidence } = proof;
						const attempt = {
							...evidence,
							schemaVersion: 1 as const,
							deleteAttemptId: `delete-${proof.resource.kind}`,
							sourceGeneration: next.sandbox.generation,
							resourceFence: next.resourceFence,
							managementFence,
						};
						const before = await sql.begin((tx) =>
							recordSandboxDeletionProgress(
								tx,
								cleanup,
								{
									...attempt,
									state: "delete-requested",
									deleteAttempted: false,
									deleteCallResult: "not-attempted",
								},
								30000,
								policy,
								directory,
							),
						);
						if (before.status !== "committed")
							throw new Error("Expected durable delete intent");
						const after = await sql.begin((tx) =>
							recordSandboxDeletionProgress(
								tx,
								before.claim,
								{
									...attempt,
									absence,
									state: "absent",
									deleteAttempted: true,
									deleteCallResult: "unknown",
								},
								30000,
								policy,
								directory,
							),
						);
						if (after.status !== "committed")
							throw new Error("Expected durable resource absence");
						cleanup = after.claim;
					}
					expect(
						await sql.begin((tx) =>
							recordSandboxObservation(
								tx,
								cleanup,
								{
									status: "stopped",
									resources: [],
									sourceStop: {
										schemaVersion: 1,
										sandboxId: cleanup.sandbox.sandboxId,
										sessionId: id,
										sourceGeneration: next.sandbox.generation,
										sourceResourceFence: next.resourceFence,
										targetGeneration: cleanup.sandbox.generation,
										targetResourceFence: cleanup.resourceFence,
										removed,
										retainedPVC: null,
										checkpoint: deletion,
									},
								},
								policy,
								directory,
							),
						),
					).toBe("committed");
					const replacement = await vi.waitFor(
						async () => {
							const fresh = await claimAs("loss-replacement");
							if (!fresh) throw new Error("Waiting for replacement");
							return fresh;
						},
						{ timeout: 5000, interval: 100 },
					);
					expect(replacement).toMatchObject({
						purpose: "prepare",
						resourceFence: next.resourceFence + 1,
					});
					await expect(
						checkpoints.authorizeRestore(replacement),
					).resolves.toMatchObject({ sequence: restore.sequence });
					const [state] =
						await sql`select checkpoint_state->>'overLimitSince' as since,
							checkpoint_state ? 'overLimitDiscardedAt' as discarded
							from platform.session_sandbox_allocations where conversation_id=${id}`;
					expect(state).toEqual({ since: null, discarded: true });
				}
			} finally {
				await checkpoints.close();
			}
		},
		15_000,
	);

	it("creates a cold Pi browser Session even when its Agent has an approved reserve profile", async () => {
		await seedReserveAgent("pi", true, true);
		const configuration = {
			...config,
			profiles: config.profiles.map((profile) => ({
				...profile,
				templateId: "pi",
			})),
		};
		expect(await reserves(configuration).prepare("agent")).toBeNull();
		const cold = await create(
			execution(configuration),
			"user-a",
			"web",
			"browser-session",
		);
		expect(cold.outcome).toBe("accepted");
		expect(
			await sql`select sandbox_id from platform.session_sandbox_reserves`,
		).toHaveLength(0);
	});

	it.each([
		["pi", true],
		["pi", false],
		["opencode", true],
		["claude", true],
		["codex", true],
		["claude", false],
		["opencode", false],
	] as const)(
		"binds the verified %s deployment (Paseo Pod %s) to cold and prewarmed sessions after a creator edit",
		async (template, paseoPod) => {
			await seedReserveAgent(template, paseoPod);
			const previous = process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE;
			const images = [
				`registry.example.test/runtime/${template}@${imageDigest}`,
				`sha256:${"0".repeat(64)}`,
			].join(",");
			process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE = images;
			try {
				const configuration = {
					...config,
					profiles: config.profiles.map((p) => ({
						...p,
						templateId: template,
					})),
				};
				const query = new PostgresAgentConfigurationQueryV1({
					databaseUrl: database.databaseUrl,
				});
				stores.push(query);
				expect(await query.supportsMaintenanceConsumer("agent", images)).toBe(
					true,
				);
				expect(
					await query.supportsMaintenanceConsumer(
						"agent",
						`unversioned,registry.example.test/runtime@${imageDigest}`,
					),
				).toBe(false);
				expect(
					await query.supportsMaintenanceConsumer("agent", imageDigest),
				).toBe(true);
				expect(
					await query.supportsMaintenanceConsumer("foreign-agent", images),
				).toBe(false);
				expect(
					await query.supportsMaintenanceConsumer(
						"agent",
						`sha256:${"0".repeat(64)}`,
					),
				).toBe(false);
				const prewarmed = await ready(reserves(configuration));
				const [row] = await sql<
					{ maintenance_directory_id: string }[]
				>`update platform.agents set maintenance_activated_at=clock_timestamp() where id='agent' returning maintenance_directory_id`;
				const admitted = await create(
					execution(configuration),
					"user-b",
					"web",
					"after-first-edit",
				);
				expect(admitted).toMatchObject({
					outcome: "accepted",
					result: { conversationId: prewarmed.sessionId },
				});
				const [binding] =
					await sql`select maintenance_directory_id from platform.session_sandbox_allocations where sandbox_id=${prewarmed.sandboxId}`;
				expect(binding?.maintenance_directory_id).toBe(
					row?.maintenance_directory_id,
				);
				const cold = await create(
					execution(configuration),
					"user-b",
					"web",
					"cold-after-edit",
				);
				if (cold.outcome !== "accepted")
					throw new Error("Expected cold Conversation");
				expect(cold.result.conversationId).not.toBe(prewarmed.sessionId);
				const [allocation] =
					await sql`select maintenance_directory_id, maintenance_view_enabled from platform.session_sandbox_allocations where conversation_id=${cold.result.conversationId}`;
				expect(allocation).toMatchObject({
					maintenance_directory_id: row?.maintenance_directory_id,
					maintenance_view_enabled: true,
				});
			} finally {
				if (previous === undefined)
					delete process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE;
				else process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE = previous;
			}
		},
	);

	it("keeps reserves separate and atomically adopts final IDs/UIDs/fences once under same-key concurrency", async () => {
		const reserve = await ready();
		expect(await sql`select 1 from platform.conversations`).toHaveLength(0);
		expect(
			await sql`select 1 from platform.session_sandbox_allocations`,
		).toHaveLength(0);
		const store = execution();
		const results = await Promise.all(
			Array.from({ length: 8 }, () => create(store)),
		);
		expect(results.filter((r) => r.outcome === "accepted")).toHaveLength(1);
		expect(results.filter((r) => r.outcome === "replayed")).toHaveLength(7);
		for (const result of results)
			expect(result).toMatchObject({
				result: { conversationId: reserve.sessionId },
			});
		const [allocation] =
			await sql`select * from platform.session_sandbox_allocations`;
		expect(allocation).toMatchObject({
			sandbox_id: reserve.sandboxId,
			conversation_id: reserve.sessionId,
			session_generation: "1",
			resource_fence: "1",
			status: "allocated",
		});
		expect(allocation?.resource_observation.resources).toHaveLength(6);
		expect(
			await reserve.store.recordIntent(reserve.lease, {
				attemptId: "stale",
				operation: "delete",
				kind: "Pod",
				name: `sandbox-${reserve.sandboxId}`,
				status: "pending",
				resource: allocation?.resource_observation.resources[0],
				absent: false,
			}),
		).toBe(false);
		expect(await reserve.store.retire(reserve.sandboxId)).toBe(false);
	});
	it("keeps legacy Skill PVC reserves out of new Session admission and allows retirement", async () => {
		const historical = await ready();
		const [workload] =
			await sql`select state from platform.workload_reconciliations where agent_id='agent'`;
		const state = workload?.state;
		const skill = workloadSkillFixtureV1("agent", 1);
		for (const version of [state.candidate, state.verified])
			Object.assign(version.deployment, skill);
		await sql`update platform.workload_reconciliations set state=${sql.json(state)} where agent_id='agent'`;
		const profile = historical.lease.profile;
		const deployment = validateAgentWorkloadDesiredV1(
			state.verified.deployment,
		);
		const deploymentDigest = sessionSandboxReserveDigestV1(deployment);
		const skillsDigest = sessionSandboxReserveDigestV1(skill.skills);
		const legacyProfile = {
			...profile,
			deploymentDigest,
			skillsDigest,
			digest: sessionSandboxReserveDigestV1({
				policy: profile.policy,
				approved: config.profiles[0],
				deploymentDigest,
				modelProjectionDigest: profile.modelProjectionDigest,
				environmentDigest: profile.environmentDigest,
				skillsDigest,
				configurationRevision: config.revision,
			}),
		};
		await sql`update platform.session_sandbox_reserves set profile=${sql.json(legacyProfile as unknown as Parameters<typeof sql.json>[0])},profile_digest=${legacyProfile.digest} where sandbox_id=${historical.sandboxId}`;
		const result = await create(execution(), "user-a", "web", "legacy-refused");
		expect(result).toMatchObject({ outcome: "accepted" });
		expect(result).not.toMatchObject({
			result: { conversationId: historical.sessionId },
		});
		expect(
			await sql`select admission_profile_digest from platform.session_sandbox_allocations`,
		).toEqual([{ admission_profile_digest: null }]);
		expect(await historical.store.prepare("agent")).toBeNull();
		expect(await historical.store.retire(historical.sandboxId)).toBe(true);
	});

	it("gives different authorized users only one reserve and isolates the other cold allocation", async () => {
		const reserve = await ready();
		const results = await Promise.all([
			create(execution(), "user-a"),
			create(execution(), "user-b"),
		]);
		expect(results.every((r) => r.outcome === "accepted")).toBe(true);
		const rows =
			await sql`select * from platform.session_sandbox_allocations order by actor_id`;
		expect(rows).toHaveLength(2);
		expect(rows.filter((r) => r.sandbox_id === reserve.sandboxId)).toHaveLength(
			1,
		);
		expect(new Set(rows.map((r) => r.conversation_id)).size).toBe(2);
	});
	it.each(["web", "wecom_bot:synthetic"])(
		"rolls claim back with failed original %s outbox transaction",
		async (channel) => {
			const reserve = await ready();
			await sql`create function platform.reserve_test_failure() returns trigger language plpgsql as $$ begin raise exception 'synthetic rollback'; end $$`;
			await sql`create trigger reserve_test_failure before insert on platform.outbox_items for each row execute function platform.reserve_test_failure()`;
			try {
				await expect(create(execution(), "user-a", channel)).rejects.toThrow();
			} finally {
				await sql`drop trigger reserve_test_failure on platform.outbox_items`;
				await sql`drop function platform.reserve_test_failure()`;
			}
			expect(
				await sql`select status from platform.session_sandbox_reserves`,
			).toEqual([{ status: "ready" }]);
			expect(await sql`select 1 from platform.conversations`).toHaveLength(0);
			expect(
				await sql`select 1 from platform.idempotency_records`,
			).toHaveLength(0);
			expect(await create(execution(), "user-a", channel)).toMatchObject({
				outcome: "accepted",
				result: { conversationId: reserve.sessionId },
			});
		},
	);
	it("keeps an Agent with a current Owner manual association off reserves (#4199 C2)", async () => {
		const associate = (ownerId: string) =>
			sql`insert into platform.connection_manual_associations(agent_id,connection_agent_id,credential_fingerprint,association_revision,owner_id,credential_ciphertext,verified_at) values ('agent','connection-agent',${"c".repeat(64)},1,${ownerId},${sql.json({ schemaVersion: 1, agentId: "agent", ownerId, secretVersion: 1, crypto: { dekFingerprint: "d".repeat(64) } })},now())`;
		await sql`insert into platform.connection_association_generations(agent_id,last_revision) values ('agent',1)`;
		// A ready reserve made before the association. Whether the Worker had a publication
		// contract then is not part of any profile, so the reserve cannot prove the Host
		// declaration a new Session of an associated Agent needs.
		const before = await ready();
		await associate("user-a");
		// The Agent is not reserve-eligible: no new reserve, and a new Session takes the
		// cold path (the Worker decides the declaration at claim time).
		expect(await reserves().prepare("agent")).toBeNull();
		const cold = await create(execution(), "user-a", "web", "create-1");
		expect(cold.outcome).toBe("accepted");
		expect(cold).not.toMatchObject({
			result: { conversationId: before.sessionId },
		});
		expect(
			await sql`select status from platform.session_sandbox_reserves where sandbox_id = ${before.sandboxId}`,
		).toEqual([{ status: "ready" }]);
		// When the association no longer counts (Owner replaced; replaceAgentAccess leaves the
		// row) the Agent is reserve-eligible again and the same reserve is claimed.
		await sql.begin(async (tx) => {
			await tx`delete from platform.agent_owners where agent_id = 'agent'`;
			await tx`insert into platform.agent_owners(agent_id,owner_id,created_at) values ('agent','user-b',now())`;
		});
		expect(
			await create(execution(), "user-b", "web", "create-2"),
		).toMatchObject({
			outcome: "accepted",
			result: { conversationId: before.sessionId },
		});
	});
	it("refuses a disabled user or changed full env profile before claim", async () => {
		const reserve = await ready();
		await sql`insert into platform.platform_user_disables(user_id) values('user-a')`;
		expect(await create()).toEqual({ outcome: "denied" });
		await sql`delete from platform.platform_user_disables`;
		await sql`update platform.workload_reconciliations set state = jsonb_set(state, '{verified,deployment,env,LOG_LEVEL}', '"debug"')`;
		const result = await create();
		expect(result.outcome).toBe("accepted");
		expect(result).not.toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "ready" }]);
	});
	it("unknown create cannot become ready or release budget on absence, and retirement defeats stale create leases", async () => {
		const store = reserves();
		const sandboxId = await store.prepare("agent");
		if (!sandboxId) throw new Error();
		const lease = await store.claimLease({
			sandboxId,
			workerId: "old",
			leaseDurationMs: 30000,
		});
		if (!lease) throw new Error();
		const op: SessionSandboxReserveOperationInputV1 = {
			attemptId: "pod-create",
			operation: "create",
			kind: "Pod",
			name: `sandbox-${sandboxId}`,
			status: "pending",
			resource: null,
			absent: false,
		};
		expect(await store.recordIntent(lease, op)).toBe(true);
		expect(await store.recordResult(lease, { ...op, status: "unknown" })).toBe(
			true,
		);
		expect(
			await store.markReady(lease, {
				bootstrapReady: true,
				businessStateAbsent: true,
			}),
		).toBe(false);
		expect(await store.retire(sandboxId)).toBe(true);
		expect(
			await store.recordResult(lease, {
				...op,
				status: "confirmed",
				absent: true,
			}),
		).toBe(false);
		const cleanup = await store.claimLease({
			sandboxId,
			workerId: "cleanup",
			leaseDurationMs: 30000,
		});
		if (!cleanup) throw new Error();
		expect(
			await store.recordResult(cleanup, {
				...op,
				status: "confirmed",
				absent: true,
			}),
		).toBe(false);
		expect(await store.finishRetirement(cleanup)).toBe(false);
		expect(
			await sql`select released from platform.session_sandbox_resource_charges`,
		).toEqual([{ released: false }]);
	});
	it("restores an unknown reserve to preparing only after every original create response settles", async () => {
		const store = reserves();
		const sandboxId = await store.prepare("agent");
		if (!sandboxId) throw new Error();
		const lease = await store.claimLease({
			sandboxId,
			workerId: "late-response",
			leaseDurationMs: 30000,
		});
		if (!lease) throw new Error();
		const operation: SessionSandboxReserveOperationInputV1 = {
			attemptId: "late-pod",
			operation: "create",
			kind: "Pod",
			name: `sandbox-${sandboxId}`,
			status: "pending",
			resource: null,
			absent: false,
		};
		expect(await store.recordIntent(lease, operation)).toBe(true);
		expect(
			await store.recordResult(lease, { ...operation, status: "unknown" }),
		).toBe(true);
		expect(
			await store.recordCreateResponse(lease, {
				attemptId: operation.attemptId,
				response: "created",
				resource: {
					kind: "Pod",
					name: operation.name,
					namespace: config.namespace,
					uid: "late-pod-uid",
					resourceVersion: "7",
				},
			}),
		).toBe(true);
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "preparing" }]);
	});
	it("accepts late original responses after lease takeover without restoring the original writer's authority", async () => {
		const store = reserves();
		const sandboxId = await store.prepare("agent");
		if (!sandboxId) throw new Error("Expected reserve");
		const original = await store.claimLease({
			sandboxId,
			workerId: "original-writer",
			leaseDurationMs: 30000,
		});
		if (!original) throw new Error("Expected original lease");
		const intents: SessionSandboxReserveOperationInputV1[] =
			sessionSandboxReserveResourceKindsV1.map((kind) => ({
				attemptId: `late-${kind}`,
				operation: "create",
				kind,
				name: `sandbox-${sandboxId}`,
				status: "pending",
				resource: null,
				absent: false,
			}));
		for (const intent of intents) {
			expect(await store.recordIntent(original, intent)).toBe(true);
			expect(
				await store.recordResult(original, { ...intent, status: "unknown" }),
			).toBe(true);
		}
		await sql`update platform.session_sandbox_reserves set lease_expires_at = clock_timestamp() - interval '1 second' where sandbox_id = ${sandboxId}`;
		const current = await store.claimLease({
			sandboxId,
			workerId: "recovery-writer",
			leaseDurationMs: 30000,
		});
		if (!current) throw new Error("Expected recovery lease");
		expect(current.deliveryFence).toBeGreaterThan(original.deliveryFence);
		expect(await store.renewLease(original, 30000)).toBe(false);
		for (const [index, intent] of intents.entries()) {
			const resource = {
				kind: intent.kind,
				name: intent.name,
				namespace: config.namespace,
				uid: `${intent.kind}-late-uid`,
				resourceVersion: "2",
			};
			expect(await store.recordObservation(original, resource)).toBe(false);
			expect(await store.recordObservation(current, resource)).toBe(true);
			expect(
				await store.markReady(current, {
					bootstrapReady: true,
					businessStateAbsent: true,
				}),
			).toBe(false);
			expect(
				await store.recordCreateResponse(current, {
					attemptId: intent.attemptId,
					response: "created",
					resource,
				}),
			).toBe(false);
			expect(
				await store.recordCreateResponse(original, {
					attemptId: intent.attemptId,
					response: "created",
					resource,
				}),
			).toBe(true);
			expect((await store.inspect(sandboxId))?.status).toBe(
				index === intents.length - 1 ? "preparing" : "unknown",
			);
		}
		expect(
			await store.markReady(original, {
				bootstrapReady: true,
				businessStateAbsent: true,
			}),
		).toBe(false);
		expect(
			await store.markReady(current, {
				bootstrapReady: true,
				businessStateAbsent: true,
			}),
		).toBe(true);
		expect(await create()).toMatchObject({
			outcome: "accepted",
			result: { conversationId: original.sessionId },
		});
	});
	it.each(["disabled", "profile-drift"])(
		"does not mark completed creates ready after %s",
		async (change) => {
			const reserve = await prepared();
			let store = reserve.store;
			if (change === "disabled") {
				store = reserves({ ...config, enabled: false, revision: 2 });
				await store.applyConfiguration();
				await expect(reserve.store.prepare("agent")).rejects.toThrow();
			} else {
				await sql`update platform.workload_reconciliations set state = jsonb_set(state, '{verified,deployment,env,LOG_LEVEL}', '"debug"')`;
			}
			expect(
				await store.markReady(reserve.lease, {
					bootstrapReady: true,
					businessStateAbsent: true,
				}),
			).toBe(false);
			expect((await store.inspect(reserve.sandboxId))?.status).toBe(
				"preparing",
			);
			expect(
				await sql`select released from platform.session_sandbox_resource_charges where sandbox_id = ${reserve.sandboxId}`,
			).toEqual([{ released: false }]);
		},
	);
	it("keeps read-only inspection lease-free and paginates old reserves while disabled", async () => {
		const store = reserves();
		const first = await store.prepare("agent");
		const second = await store.prepare("agent");
		if (!first || !second) throw new Error();
		const inspection = await store.inspect(first);
		expect(inspection).toMatchObject({
			sandboxId: first,
			status: "preparing",
			currentProfileDigest: inspection?.profile.digest,
		});
		expect(inspection).not.toHaveProperty("leaseOwner");
		expect(inspection).not.toHaveProperty("deliveryFence");
		const disabled = reserves({ ...config, enabled: false, revision: 2 });
		const page = await disabled.listPage({ limit: 1 });
		expect(page.items).toHaveLength(1);
		expect(page.nextCursor).toBeTypeOf("string");
		const next = await disabled.listPage({
			cursor: page.nextCursor ?? undefined,
		});
		expect(next.items).toHaveLength(1);
		expect(
			new Set([...page.items, ...next.items].map((item) => item.sandboxId)),
		).toEqual(new Set([first, second]));
		await create(execution(), "user-a", "web", "reserve-demand");
		expect(await store.statistics({ windowMs: 60_000 })).toMatchObject({
			profiles: [
				expect.objectContaining({
					agentId: "agent",
					newSessionCount: 1,
					claimedCount: 0,
					replenishmentCount: 0,
					replenishmentUpperBoundMs: null,
				}),
			],
		});
	});
	it("refreshes only a live ready reserve and never revives a claimed or expired row", async () => {
		const reserve = await ready();
		const before = await sql<{ expires_at: Date }[]>`
			select expires_at from platform.session_sandbox_reserves
			where sandbox_id = ${reserve.sandboxId}`;
		expect(await reserve.store.refreshReady(reserve.sandboxId, 120000)).toBe(
			true,
		);
		const after = await sql<{ expires_at: Date }[]>`
			select expires_at from platform.session_sandbox_reserves
			where sandbox_id = ${reserve.sandboxId}`;
		expect(after[0]?.expires_at.getTime()).toBeGreaterThan(
			before[0]?.expires_at.getTime() ?? 0,
		);

		await sql`
			update platform.session_sandbox_reserves
			set expires_at = clock_timestamp() - interval '1 second'
			where sandbox_id = ${reserve.sandboxId}`;
		expect(await reserve.store.refreshReady(reserve.sandboxId, 120000)).toBe(
			false,
		);

		const live = await ready();
		expect(
			await create(execution(), "user-a", "web", "claim-before-refresh"),
		).toMatchObject({
			outcome: "accepted",
			result: { conversationId: live.sessionId },
		});
		expect(await live.store.refreshReady(live.sandboxId, 120000)).toBe(false);
	});
	it("records DELETE acknowledgement versus absence and permits a fresh same-UID retry after rejection", async () => {
		const reserve = await ready();
		expect(await reserve.store.retire(reserve.sandboxId)).toBe(true);
		const cleanup = await reserve.store.claimLease({
			sandboxId: reserve.sandboxId,
			workerId: "cleanup-response",
			leaseDurationMs: 30000,
		});
		if (!cleanup) throw new Error();
		const pod = cleanup.operations.find(
			(operation) =>
				operation.operation === "create" && operation.kind === "Pod",
		);
		if (!pod?.resource) throw new Error();
		const acknowledged: SessionSandboxReserveOperationInputV1 = {
			attemptId: "delete-ack",
			operation: "delete",
			kind: "Pod",
			name: pod.resource.name,
			status: "pending",
			resource: pod.resource,
			absent: false,
		};
		expect(await reserve.store.recordIntent(cleanup, acknowledged)).toBe(true);
		expect(
			await reserve.store.recordDeleteObservation(cleanup, {
				attemptId: acknowledged.attemptId,
			}),
		).toBe(false);
		expect(
			await reserve.store.recordDeleteResponse(cleanup, {
				attemptId: acknowledged.attemptId,
				response: "acknowledged",
				resource: pod.resource,
			}),
		).toBe(true);
		let [row] =
			await sql`select operations from platform.session_sandbox_reserves`;
		let deleteFact = row?.operations.find(
			(
				operation: SessionSandboxReserveOperationInputV1 & {
					writeCompletion?: string;
				},
			) => operation.attemptId === acknowledged.attemptId,
		);
		expect(deleteFact).toMatchObject({
			status: "confirmed",
			absent: false,
			writeCompletion: "response",
		});
		expect(
			await reserve.store.recordDeleteObservation(cleanup, {
				attemptId: acknowledged.attemptId,
			}),
		).toBe(true);
		[row] = await sql`select operations from platform.session_sandbox_reserves`;
		deleteFact = row?.operations.find(
			(
				operation: SessionSandboxReserveOperationInputV1 & {
					writeCompletion?: string;
				},
			) => operation.attemptId === acknowledged.attemptId,
		);
		expect(deleteFact).toMatchObject({
			status: "confirmed",
			absent: true,
			writeCompletion: "response",
		});

		const retryReserve = await ready(reserves());
		expect(await retryReserve.store.retire(retryReserve.sandboxId)).toBe(true);
		const retryLease = await retryReserve.store.claimLease({
			sandboxId: retryReserve.sandboxId,
			workerId: "cleanup-retry",
			leaseDurationMs: 30000,
		});
		if (!retryLease) throw new Error();
		const retryPod = retryLease.operations.find(
			(operation) =>
				operation.operation === "create" && operation.kind === "Pod",
		);
		if (!retryPod?.resource) throw new Error();
		const rejected: SessionSandboxReserveOperationInputV1 = {
			attemptId: "delete-rejected",
			operation: "delete",
			kind: "Pod",
			name: retryPod.resource.name,
			status: "pending",
			resource: retryPod.resource,
			absent: false,
		};
		expect(await retryReserve.store.recordIntent(retryLease, rejected)).toBe(
			true,
		);
		expect(
			await retryReserve.store.recordDeleteResponse(retryLease, {
				attemptId: rejected.attemptId,
				response: "rejected",
				resource: retryPod.resource,
			}),
		).toBe(true);
		const refreshed = { ...retryPod.resource, resourceVersion: "9" };
		expect(
			await retryReserve.store.recordIntent(retryLease, {
				...rejected,
				attemptId: "delete-unobserved-version",
				resource: refreshed,
			}),
		).toBe(false);
		expect(
			await retryReserve.store.recordIntent(retryLease, {
				...rejected,
				attemptId: "delete-repeated-version",
			}),
		).toBe(false);
		expect(
			await retryReserve.store.recordObservation(retryLease, {
				...refreshed,
				uid: "replacement-pod",
			}),
		).toBe(false);
		expect(
			await retryReserve.store.recordObservation(retryLease, refreshed),
		).toBe(true);
		expect(
			await retryReserve.store.recordIntent(retryLease, {
				...rejected,
				attemptId: "delete-retry",
				resource: refreshed,
			}),
		).toBe(true);
		expect(
			await retryReserve.store.recordDeleteResponse(retryLease, {
				attemptId: "delete-retry",
				response: "rejected",
				resource: refreshed,
			}),
		).toBe(true);
		const latest = { ...refreshed, resourceVersion: "10" };
		expect(await retryReserve.store.recordObservation(retryLease, latest)).toBe(
			true,
		);
		expect(
			await retryReserve.store.recordIntent(retryLease, {
				...rejected,
				attemptId: "delete-third",
				resource: latest,
			}),
		).toBe(true);
		expect(
			await retryReserve.store.recordDeleteResponse(retryLease, {
				attemptId: "delete-third",
				response: "rejected",
				resource: latest,
			}),
		).toBe(true);
		const beyondLimit = { ...latest, resourceVersion: "11" };
		expect(
			await retryReserve.store.recordObservation(retryLease, beyondLimit),
		).toBe(true);
		expect(
			await retryReserve.store.recordIntent(retryLease, {
				...rejected,
				attemptId: "delete-fourth",
				resource: beyondLimit,
			}),
		).toBe(false);
		expect(await retryReserve.store.finishRetirement(retryLease)).toBe(false);
	});
	it.each(["acknowledged", "rejected"] as const)(
		"releases only after original DELETE responses (%s) settle and every UID is observed absent",
		async (response) => {
			const reserve = await ready();
			expect(await reserve.store.retire(reserve.sandboxId)).toBe(true);
			const original = await reserve.store.claimLease({
				sandboxId: reserve.sandboxId,
				workerId: "delete-writer",
				leaseDurationMs: 30000,
			});
			if (!original) throw new Error("Expected cleanup lease");
			const deletes: SessionSandboxReserveOperationInputV1[] =
				original.operations.map((operation) => ({
					...operation,
					attemptId: `delete-${operation.kind}`,
					operation: "delete",
					status: "pending",
					absent: false,
				}));
			for (const operation of deletes) {
				expect(await reserve.store.recordIntent(original, operation)).toBe(
					true,
				);
				expect(
					await reserve.store.recordDeleteObservation(original, {
						attemptId: operation.attemptId,
					}),
				).toBe(false);
				expect(
					await reserve.store.recordResult(original, {
						...operation,
						status: "unknown",
					}),
				).toBe(true);
				expect(
					await reserve.store.recordIntent(original, {
						...operation,
						attemptId: `${operation.attemptId}-duplicate`,
					}),
				).toBe(false);
			}
			await sql`update platform.session_sandbox_reserves set lease_expires_at = clock_timestamp() - interval '1 second' where sandbox_id = ${reserve.sandboxId}`;
			const current = await reserve.store.claimLease({
				sandboxId: reserve.sandboxId,
				workerId: "delete-recovery",
				leaseDurationMs: 30000,
			});
			if (!current) throw new Error("Expected new cleanup lease");
			for (const operation of deletes) {
				if (!operation.resource) throw new Error("Expected DELETE identity");
				expect(await reserve.store.finishRetirement(current)).toBe(false);
				expect(
					await reserve.store.recordDeleteObservation(current, {
						attemptId: operation.attemptId,
					}),
				).toBe(false);
				expect(
					await reserve.store.recordResult(current, {
						...operation,
						status: "confirmed",
						absent: true,
					}),
				).toBe(false);
				expect(
					await reserve.store.recordDeleteResponse(current, {
						attemptId: operation.attemptId,
						response,
						resource: operation.resource,
					}),
				).toBe(false);
				expect(
					await reserve.store.recordDeleteResponse(original, {
						attemptId: operation.attemptId,
						response,
						resource: operation.resource,
					}),
				).toBe(true);
				expect(await reserve.store.finishRetirement(current)).toBe(false);
				expect(
					await reserve.store.recordDeleteObservation(original, {
						attemptId: operation.attemptId,
					}),
				).toBe(false);
				expect(
					await reserve.store.recordDeleteObservation(current, {
						attemptId: operation.attemptId,
					}),
				).toBe(true);
			}
			expect(await reserve.store.finishRetirement(original)).toBe(false);
			expect(await reserve.store.finishRetirement(current)).toBe(true);
			expect(await reserve.store.finishRetirement(current)).toBe(false);
			expect(await reserve.store.inspect(reserve.sandboxId)).toBeNull();
			expect(
				await sql`select released from platform.session_sandbox_resource_charges where sandbox_id = ${reserve.sandboxId}`,
			).toEqual([{ released: true }]);
		},
	);
	it("serializes claim versus retirement; the loser cannot clean an adopted resource", async () => {
		const reserve = await ready();
		const [created, retired] = await Promise.all([
			create(),
			reserve.store.retire(reserve.sandboxId),
		]);
		expect(created.outcome).toBe("accepted");
		const [row] =
			await sql`select status from platform.session_sandbox_reserves`;
		expect(row?.status).toBe(retired ? "retiring" : "claimed");
		if (retired)
			expect(created).not.toMatchObject({
				result: { conversationId: reserve.sessionId },
			});
		else
			expect(created).toMatchObject({
				result: { conversationId: reserve.sessionId },
			});
	});
	it("transfers claimed charges without freeing any CPU/memory/PVC while reserve preparation stays capped", async () => {
		const bounded = { ...config, totalBudget: resources };
		const reserve = await ready(reserves(bounded));
		expect(await create(execution(bounded))).toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		await expect(
			create(execution(bounded), "user-a", "web", "second"),
		).resolves.toMatchObject({ outcome: "accepted" });
		await expect(reserves(bounded).prepare("agent")).resolves.toBeTypeOf(
			"string",
		);
		expect(
			await sql`select released,compute_released from platform.session_sandbox_resource_charges`,
		).toHaveLength(2);
	});
	it("uses the sole approved cost for a legacy allocation without resource policy", async () => {
		const legacy = execution(null);
		await create(legacy);
		await expect(reserves().prepare("agent")).resolves.toBeTypeOf("string");
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "preparing" }]);
	});
	it.each([false, true])(
		"rejects missing API configuration under an enabled DB budget (full: %s)",
		async (full) => {
			const bounded = { ...config, totalBudget: resources };
			await reserves(bounded).applyConfiguration();
			const existing = full
				? await create(execution(bounded), "user-a", "web", "existing")
				: null;
			await expect(
				create(execution(null), "user-a", "web", "missing-reserve-config"),
			).rejects.toThrow();
			const count = full ? 1 : 0;
			expect(await sql`select 1 from platform.conversations`).toHaveLength(
				count,
			);
			expect(
				await sql`select 1 from platform.session_sandbox_allocations`,
			).toHaveLength(count);
			expect(await sql`select 1 from platform.outbox_items`).toHaveLength(
				count,
			);
			expect(
				await sql`select 1 from platform.session_sandbox_resource_charges`,
			).toHaveLength(0);
			expect(
				await sql`select 1 from platform.idempotency_records`,
			).toHaveLength(count);
			if (existing && "result" in existing)
				expect(
					await create(execution(null), "user-a", "web", "existing"),
				).toEqual({ outcome: "replayed", result: existing.result });
		},
	);
	it.each(["budget_exhausted", "budget_configuration_unavailable"] as const)(
		"defers preparation for %s and recovers the original Sandbox after correction",
		async (reason) => {
			const created = await create(
				execution(),
				"user-a",
				"web",
				"prepare-first",
			);
			await create(execution(), "user-b", "web", "prepare-second");
			if (created.outcome !== "accepted")
				throw new Error("Expected cold Session");
			const conversationId = created.result.conversationId;
			const [allocation] =
				await sql`select sandbox_id from platform.session_sandbox_allocations where conversation_id = ${conversationId}`;
			const [outbox] =
				await sql`select id from platform.outbox_items where scope_id = ${conversationId} and operation = 'conversation.sandbox.reconcile.v1'`;
			if (!allocation || !outbox)
				throw new Error("Expected preparation intent");
			await reserves({
				...config,
				revision: 2,
				failureBackoffMs: 60000,
				...(reason === "budget_exhausted"
					? { totalBudget: resources }
					: {
							profiles: [],
							resourceCosts: [
								{ resourceConfigurationHash: "c".repeat(64), resources },
							],
						}),
			}).applyConfiguration();
			const charges =
				await sql`select * from platform.session_sandbox_resource_charges order by sandbox_id`;
			const reasons: string[] = [];
			const claim = () =>
				sql.begin((tx) =>
					claimSandboxReconciliation(
						tx,
						{
							itemId: outbox.id,
							workerId: "budget-worker",
							leaseDurationMs: 30000,
							onWait: (value) => reasons.push(value),
						},
						{
							namespace: config.namespace,
							resourceConfigurationHash: resourceHash,
						},
						directory,
					),
				);
			if (
				reason === "budget_exhausted" ||
				reason === "budget_configuration_unavailable"
			) {
				expect(await claim()).toMatchObject({ purpose: "prepare" });
				return;
			}
			expect(await claim()).toBeNull();
			expect(reasons).toEqual([reason]);
			expect(
				await sql`select status, attempt_count, delivery_fence, lease_owner, available_at > clock_timestamp() as deferred from platform.outbox_items where id = ${outbox.id}`,
			).toEqual([
				{
					status: "retry_scheduled",
					attempt_count: 0,
					delivery_fence: "0",
					lease_owner: null,
					deferred: true,
				},
			]);
			expect(
				await sql`select status, resource_fence, resource_policy from platform.session_sandbox_allocations where sandbox_id = ${allocation.sandbox_id}`,
			).toEqual([
				{ status: "allocated", resource_fence: "0", resource_policy: null },
			]);
			expect(
				await sql`select * from platform.session_sandbox_resource_charges order by sandbox_id`,
			).toEqual(charges);
			expect(await claim()).toBeNull();
			expect(reasons).toEqual([reason, "lease_ineligible"]);
			await reserves({ ...config, revision: 3 }).applyConfiguration();
			await sql`update platform.outbox_items set available_at = clock_timestamp() - interval '1 second' where id = ${outbox.id}`;
			expect(await claim()).toMatchObject({
				sandbox: {
					sandboxId: allocation.sandbox_id,
					sessionId: conversationId,
					generation: 1,
				},
				resourceFence: 1,
				deliveryFence: 1,
				purpose: "prepare",
			});
		},
	);
	it("retains PVC after a stop receipt and gates original-Sandbox preparation on the compute budget", async () => {
		const bounded = {
			...config,
			totalBudget: { ...resources, storageBytes: resources.storageBytes * 2 },
		};
		const original = await ready(reserves(bounded));
		expect(await create(execution(bounded))).toMatchObject({
			outcome: "accepted",
			result: { conversationId: original.sessionId },
		});
		const receipt = {
			schemaVersion: 1,
			sandboxId: original.sandboxId,
			sessionId: original.sessionId,
			sourceGeneration: 1,
			sourceResourceFence: 1,
			targetGeneration: 1,
			targetResourceFence: 1,
		};
		await sql`update platform.session_sandbox_allocations set status = 'stopped', desired_state = 'stopped' where sandbox_id = ${original.sandboxId}`;
		await sql`update platform.outbox_items set payload = payload || ${sql.json({ lifecycle: { stopReceipt: receipt } })} where scope_type = 'conversation' and scope_id = ${original.sessionId} and operation = 'conversation.sandbox.reconcile.v1'`;
		await sql.begin((tx) =>
			releaseSessionSandboxComputeBudgetV1(tx, original.sandboxId),
		);
		expect(
			await sql`select compute_released, released, resources from platform.session_sandbox_resource_charges where sandbox_id = ${original.sandboxId}`,
		).toEqual([{ compute_released: true, released: false, resources }]);
		const replacement = await create(
			execution(bounded),
			"user-b",
			"web",
			"replacement",
		);
		expect(replacement).toMatchObject({ outcome: "accepted" });
		const replacementId =
			"result" in replacement ? replacement.result.conversationId : undefined;
		if (!replacementId) throw new Error("Expected replacement conversation");
		const [replacementAllocation] =
			await sql`select sandbox_id, resource_fence from platform.session_sandbox_allocations where conversation_id = ${replacementId}`;
		if (!replacementAllocation)
			throw new Error("Expected replacement allocation");
		await expect(
			sql.begin((tx) =>
				reserveSessionSandboxPreparationBudgetV1(
					tx,
					original.sandboxId,
					original.lease.profile.policy,
				),
			),
		).resolves.toBeUndefined();
		await sql`update platform.session_sandbox_allocations set status = 'stopped', desired_state = 'stopped' where sandbox_id = ${replacementAllocation.sandbox_id}`;
		await sql`update platform.outbox_items set payload = payload || ${sql.json({ lifecycle: { stopReceipt: { sandboxId: replacementAllocation.sandbox_id, sessionId: replacementId, targetGeneration: 1, targetResourceFence: Number(replacementAllocation.resource_fence) } } })} where scope_type = 'conversation' and scope_id = ${replacementId} and operation = 'conversation.sandbox.reconcile.v1'`;
		await sql.begin((tx) =>
			releaseSessionSandboxComputeBudgetV1(
				tx,
				replacementAllocation.sandbox_id,
			),
		);
		await sql.begin((tx) =>
			reserveSessionSandboxPreparationBudgetV1(
				tx,
				original.sandboxId,
				original.lease.profile.policy,
			),
		);
		expect(
			await sql`select compute_released, released, resources from platform.session_sandbox_resource_charges where sandbox_id = ${original.sandboxId}`,
		).toEqual([{ compute_released: false, released: false, resources }]);
		expect(
			await sql`select sandbox_id, conversation_id from platform.session_sandbox_allocations order by conversation_id`,
		).toHaveLength(2);
		expect(
			await sql`select compute_released from platform.session_sandbox_resource_charges where sandbox_id = ${replacementAllocation.sandbox_id}`,
		).toEqual([]);
	});
	it("rejects absence and stale generation/fence as compute-release authority", async () => {
		const original = await ready();
		await create();
		await sql`update platform.session_sandbox_allocations set status = 'stopped', desired_state = 'stopped', resource_observation = '{"status":"stopped","resources":[]}'::jsonb where sandbox_id = ${original.sandboxId}`;
		for (const stopReceipt of [
			null,
			{
				sandboxId: original.sandboxId,
				sessionId: original.sessionId,
				targetGeneration: 2,
				targetResourceFence: 1,
			},
			{
				sandboxId: original.sandboxId,
				sessionId: original.sessionId,
				targetGeneration: 1,
				targetResourceFence: 2,
			},
		]) {
			await sql`update platform.outbox_items set payload = payload || ${sql.json({ lifecycle: { stopReceipt } })} where scope_type = 'conversation' and scope_id = ${original.sessionId} and operation = 'conversation.sandbox.reconcile.v1'`;
			await sql.begin((tx) =>
				releaseSessionSandboxComputeBudgetV1(tx, original.sandboxId),
			);
			expect(
				await sql`select compute_released, released from platform.session_sandbox_resource_charges where sandbox_id = ${original.sandboxId}`,
			).toEqual([{ compute_released: false, released: false }]);
		}
	});
	it("releases compute for an unavailable allocation after confirmed source cleanup", async () => {
		await ready();
		const created = await create();
		const allocation =
			"result" in created ? created.result.conversationId : undefined;
		if (!allocation) throw new Error("Expected allocation");
		const [row] = await sql<
			{ sandbox_id: string }[]
		>`select sandbox_id from platform.session_sandbox_allocations where conversation_id = ${allocation}`;
		if (!row) throw new Error("Expected allocation row");
		await sql`update platform.session_sandbox_allocations set status = 'unavailable', desired_state = 'stopped', resource_observation = ${sql.json({ status: "stopped", resources: [], sourceStop: { removed: [{ kind: "Pod", name: "sandbox", namespace: "reserve-test" }] } })} where sandbox_id = ${row.sandbox_id}`;
		await reserves().reconcileCapacity("agent");
		expect(
			await sql`select compute_released, released from platform.session_sandbox_resource_charges where sandbox_id = ${row.sandbox_id}`,
		).toEqual([{ compute_released: true, released: false }]);
	});
	it("never-enabled default-off preserves the cold path without charging resources", async () => {
		const off = { ...config, enabled: false };
		const result = await create(
			execution(off),
			"user-a",
			"web",
			"default-off-cold",
		);
		expect(result.outcome).toBe("accepted");
		expect(
			await sql`select 1 from platform.session_sandbox_budgets`,
		).toHaveLength(1);
		expect(
			await sql`select 1 from platform.session_sandbox_resource_charges`,
		).toHaveLength(0);
	});
	it("persists a first disabled revision and fences an older enabled process", async () => {
		const off = { ...config, enabled: false, revision: 7 };
		const disabled = reserves(off);
		await disabled.applyConfiguration();
		expect(
			await sql`select revision, configuration->>'enabled' as enabled from platform.session_sandbox_budgets`,
		).toEqual([{ revision: "7", enabled: "false" }]);
		await expect(reserves(config).prepare("agent")).rejects.toThrow();
	});
	it("preserves cooldown timing when a control revision changes without reserve sizing input", async () => {
		const first = reserves();
		await first.applyConfiguration();
		await sql`update platform.session_sandbox_budgets set reserve_sizing = ${sql.json(
			{
				agent: {
					profileDigest: "profile-v1",
					target: 1,
					lowTarget: 1,
					lowSince: 1234,
				},
			},
		)}`;
		await reserves({ ...config, revision: 2 }).applyConfiguration();
		const [budget] = await sql<
			{ reserve_sizing: { agent: { lowSince: number } } }[]
		>`
			select reserve_sizing from platform.session_sandbox_budgets`;
		expect(budget?.reserve_sizing.agent.lowSince).toBe(1234);
	});
	it("disabling after an existing cold allocation preserves its ledger and permits original preparation", async () => {
		const first = await create(
			execution(config),
			"user-a",
			"web",
			"disable-sequence",
		);
		const firstId = "result" in first ? first.result.conversationId : undefined;
		if (!firstId) throw new Error("Expected first conversation");
		const off = { ...config, enabled: false, revision: 2 };
		await create(execution(off), "user-a", "web", "disable-existing");
		const [allocation] =
			await sql`select sandbox_id from platform.session_sandbox_allocations where conversation_id = ${firstId}`;
		if (!allocation) throw new Error("Expected first allocation");
		await sql.begin((tx) =>
			reserveSessionSandboxPreparationBudgetV1(tx, allocation.sandbox_id, {
				namespace: config.namespace,
				resourceConfigurationHash: resourceHash,
				configurationRevision: 1,
				workloadRevision: 1,
				managementFence: 1,
				imageDigest,
			}),
		);
		expect(
			await sql`select released from platform.session_sandbox_resource_charges where sandbox_id = ${allocation.sandbox_id}`,
		).toEqual([]);
	});
	it.each([false, true])(
		"prepares new cold Sessions after disabling reserves (zeroed input: %s)",
		async (zeroed) => {
			await create(execution(), "user-a", "web", "charged-before-disable");
			const off = {
				...config,
				enabled: false,
				revision: 2,
				...(zeroed
					? {
							totalBudget: { cpuMillis: 0, memoryBytes: 0, storageBytes: 0 },
							resourceCosts: [],
							profiles: [],
							maximumReserves: 0,
							maximumConcurrentCreates: 0,
						}
					: {}),
			};
			const created = await create(
				execution(off),
				"user-b",
				"web",
				"cold-after-disable",
			);
			if (created.outcome !== "accepted")
				throw new Error("Expected cold Session");
			const conversationId = created.result.conversationId;
			const [allocation] =
				await sql`select sandbox_id from platform.session_sandbox_allocations where conversation_id = ${conversationId}`;
			const [outbox] =
				await sql`select id from platform.outbox_items where scope_id = ${conversationId} and operation = 'conversation.sandbox.reconcile.v1'`;
			if (!allocation || !outbox)
				throw new Error("Expected original Sandbox intent");
			const charges =
				await sql`select * from platform.session_sandbox_resource_charges`;
			expect(charges).toHaveLength(0);
			const claim = await sql.begin((tx) =>
				claimSandboxReconciliation(
					tx,
					{
						itemId: outbox.id,
						workerId: "cold-worker",
						leaseDurationMs: 30000,
					},
					{
						namespace: config.namespace,
						resourceConfigurationHash: resourceHash,
					},
					directory,
				),
			);
			expect(claim).toMatchObject({
				sandbox: {
					sandboxId: allocation.sandbox_id,
					sessionId: conversationId,
					generation: 1,
				},
				resourceFence: 1,
				deliveryFence: 1,
				execution: null,
				purpose: "prepare",
			});
			expect(
				await sql`select * from platform.session_sandbox_resource_charges`,
			).toEqual(charges);
			expect(
				await sql`select status, attempt_count from platform.outbox_items where id = ${outbox.id}`,
			).toEqual([{ status: "processing", attempt_count: 1 }]);
			await expect(
				create(execution(off), "user-b", "web", "cold-after-disable"),
			).resolves.toMatchObject({
				outcome: "replayed",
				result: { conversationId },
			});
		},
	);
	it("still rejects unapproved resources for charged Sessions after disabling", async () => {
		const reserve = await ready();
		await create();
		await reserves({
			...config,
			enabled: false,
			revision: 2,
		}).applyConfiguration();
		const charges =
			await sql`select * from platform.session_sandbox_resource_charges`;
		await expect(
			sql.begin((tx) =>
				reserveSessionSandboxPreparationBudgetV1(tx, reserve.sandboxId, {
					...reserve.lease.profile.policy,
					resourceConfigurationHash: "c".repeat(64),
				}),
			),
		).rejects.toThrow();
		expect(
			await sql`select * from platform.session_sandbox_resource_charges`,
		).toEqual(charges);
	});
	it("allows preparation when an ordinary allocation has no charge", async () => {
		const reserve = await ready();
		await expect(
			sql.begin((tx) =>
				reserveSessionSandboxPreparationBudgetV1(
					tx,
					"00000000-0000-4000-8000-000000000000",
					reserve.lease.profile.policy,
				),
			),
		).resolves.toBeUndefined();
	});
	it("default-off keeps ready reserves unclaimed", async () => {
		const reserve = await ready();
		const off = { ...config, enabled: false, revision: 2 };
		const result = await create(execution(off));
		expect(result.outcome).toBe("accepted");
		expect(result).not.toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "ready" }]);
	});
	it("lists with a bounded cursor and exposes lease-free inspection/statistics", async () => {
		const reserve = await ready();
		const page = await reserve.store.listPage({ limit: 1 });
		expect(page.items).toHaveLength(1);
		expect(page.items[0]?.sandboxId).toBe(reserve.sandboxId);
		expect(page.nextCursor).toBeNull();
		const inspected = await reserve.store.inspect(reserve.sandboxId);
		expect(inspected).toMatchObject({
			sandboxId: reserve.sandboxId,
			sessionId: reserve.sessionId,
			status: "ready",
		});
		expect(inspected).not.toHaveProperty("leaseOwner");
		const statistics = await reserve.store.statistics({ windowMs: 300000 });
		expect(statistics).toMatchObject({
			windowMs: 300000,
			profiles: [
				expect.objectContaining({
					profileDigest: reserve.lease.profile.digest,
					currentProfileDigest: reserve.lease.profile.digest,
					newSessionCount: 0,
					claimedCount: 0,
				}),
			],
		});
	});
	it("real Worker shrinks three healthy ready reserves after cooldown and drains disabled immediately", async () => {
		const store = reserves();
		await ready(store);
		await ready(store);
		await ready(store);
		const adapter = {
			render: async () => [],
			read: async () => ({ kind: "Pod" }),
			create: async () => {
				throw new Error("Unexpected create");
			},
			remove: async () => "absent" as const,
			bootstrap: async () => ({
				bootstrapReady: true,
				businessStateAbsent: true,
			}),
		};
		const worker = createPlatformSessionReserveWorkerV1({
			databaseUrl: database.databaseUrl,
			configuration: config,
			store,
			adapter,
		});
		try {
			expect(await worker.reconcile()).toMatchObject({ retired: 0 });
			expect(
				(await store.list()).filter((row) => row.status === "ready"),
			).toHaveLength(3);
			await sql`update platform.session_sandbox_budgets set reserve_sizing = jsonb_set(reserve_sizing, '{agent,lowSince}', to_jsonb((extract(epoch from clock_timestamp()) * 1000 - 2000)::bigint))`;
			expect(await worker.reconcile()).toMatchObject({ retired: 2 });
			expect(
				(await store.list()).filter((row) => row.status === "ready"),
			).toHaveLength(1);
		} finally {
			await worker.stop();
		}
		const disabled = {
			...config,
			enabled: false,
			revision: 2,
			cooldownMs: 60_000,
		};
		const drain = createPlatformSessionReserveWorkerV1({
			databaseUrl: database.databaseUrl,
			configuration: disabled,
			adapter,
		});
		try {
			await drain.reconcile();
			expect(
				(await reserves(disabled).list()).every(
					(row) => row.status === "retiring",
				),
			).toBe(true);
		} finally {
			await drain.stop();
		}
	});
	it("shrinks three healthy ready reserves to one only after a persisted cooldown", async () => {
		const store = reserves();
		await ready(store);
		await ready(store);
		await ready(store);
		expect(await store.reconcileCapacity("agent")).toMatchObject({
			target: 1,
			retired: 0,
			prepared: 0,
		});
		expect(
			(await store.list()).filter((row) => row.status === "ready"),
		).toHaveLength(3);
		await sql`update platform.session_sandbox_budgets set reserve_sizing = jsonb_set(reserve_sizing, '{agent,lowSince}', to_jsonb((extract(epoch from clock_timestamp()) * 1000 - 2000)::bigint))`;
		expect(await reserves().reconcileCapacity("agent")).toMatchObject({
			target: 1,
			retired: 2,
			prepared: 0,
		});
		expect(
			(await store.list()).filter((row) => row.status === "ready"),
		).toHaveLength(1);
	});
	it("lists every page while target is zero and rejects out-of-bound page sizes", async () => {
		const reserve = await prepared();
		await sql`insert into platform.session_sandbox_reserves (sandbox_id, session_id, agent_id, namespace, profile_digest, profile, status, operations, expires_at, created_at, updated_at)
			select gen_random_uuid()::text, 'pagination-' || sequence.value, agent_id, namespace, profile_digest, profile, 'preparing', '[]'::jsonb, expires_at, created_at, updated_at
			from platform.session_sandbox_reserves cross join generate_series(1, 104) sequence(value) where sandbox_id = ${reserve.sandboxId}`;
		const disabled = reserves({
			...config,
			enabled: false,
			revision: 2,
			totalBudget: { cpuMillis: 0, memoryBytes: 0, storageBytes: 0 },
			resourceCosts: [],
			profiles: [],
			maximumReserves: 0,
			maximumConcurrentCreates: 0,
		});
		await disabled.applyConfiguration();
		const all = await disabled.list();
		expect(all).toHaveLength(105);
		expect(new Set(all.map((item) => item.sandboxId)).size).toBe(105);
		const first = await disabled.listPage({ limit: 100 });
		expect(first.items).toHaveLength(100);
		expect(first.nextCursor).toBe(first.items.at(-1)?.sandboxId);
		const last = await disabled.listPage({
			cursor: first.nextCursor ?? undefined,
			limit: 100,
		});
		expect(last.items).toHaveLength(5);
		expect(last.nextCursor).toBeNull();
		expect([...first.items, ...last.items]).toEqual(all);
		for (const limit of [0, -1, 101, 1.5]) {
			await expect(disabled.listPage({ limit })).rejects.toThrow();
		}
		expect(await disabled.retire(reserve.sandboxId)).toBe(true);
		expect(
			await disabled.claimLease({
				sandboxId: reserve.sandboxId,
				workerId: "disabled-drain",
				leaseDurationMs: 30000,
			}),
		).toMatchObject({ status: "retiring" });
	});
	it("keeps first ready timing through claim and restart, excluding unknown historical ready times", async () => {
		const first = await ready();
		const second = await ready(first.store);
		const [before] =
			await sql`select created_at, ready_at from platform.session_sandbox_reserves where sandbox_id = ${first.sandboxId}`;
		expect(before?.ready_at).toBeInstanceOf(Date);
		expect(
			await first.store.markReady(first.lease, {
				bootstrapReady: true,
				businessStateAbsent: true,
			}),
		).toBe(false);
		expect(await create()).toMatchObject({
			outcome: "accepted",
			result: { conversationId: first.sessionId },
		});
		await sql`update platform.session_sandbox_reserves set ready_at = null where sandbox_id = ${second.sandboxId}`;
		expect(
			(
				await sql`select created_at, ready_at from platform.session_sandbox_reserves where sandbox_id = ${first.sandboxId}`
			)[0],
		).toEqual(before);
		const statistics = await reserves().statistics({ windowMs: 60_000 });
		expect(statistics.profiles).toEqual([
			expect.objectContaining({
				newSessionCount: 1,
				claimedCount: 1,
				replenishmentCount: 1,
				replenishmentUpperBoundMs: expect.any(Number),
			}),
		]);
	});
	it("proves a reserve writer only when the current Agent and refill budget allow real work", async () => {
		const { standardTemplateBinding } = await seedReserveAgent();
		const profile = config.profiles[0]!;
		const enabled = { ...config, profiles: [{ ...profile, minimum: 1 }] };
		const exhausted = {
			...enabled,
			revision: enabled.revision + 1,
			totalBudget: { cpuMillis: 1, memoryBytes: 1, storageBytes: 1 },
		};
		const owner = randomUUID();
		const read = (value: typeof enabled, workload = recoveryWorkload) =>
			sql.begin("isolation level repeatable read read only", (tx) =>
				readRecoveryReserveWriterV1(tx, {
					namespace: value.namespace,
					configurationSha256: sessionSandboxReserveDigestV1(value),
					resourceHash: profile.resourceConfigurationHash,
					imageDigest: profile.imageDigest,
					accepting: true,
					workload,
					templateBindingSha256s: [
						sessionSandboxReserveDigestV1(["agent", standardTemplateBinding]),
					],
					independentCodexExecutor: false,
					leaseOwner: owner,
				}),
			);
		await reserves(enabled).applyConfiguration();
		expect(await read(enabled)).toMatchObject({ kind: "refill", target: 1 });
		for (const mismatch of [
			{ resourceConfigurationHash: "f".repeat(64) },
			{ cpuLimit: "1001m" },
			{ memoryLimit: "1025" },
			{ storageSize: "2049" },
		])
			expect(
				await read(enabled, { ...recoveryWorkload, ...mismatch }),
			).toBeUndefined();
		await reserves(exhausted).applyConfiguration();
		expect(await read(exhausted)).toBeUndefined();
		expect(await reserves(exhausted).reconcileCapacity("agent")).toMatchObject({
			target: 0,
			prepared: 0,
		});
		expect(await reserves(exhausted).list()).toHaveLength(0);
	});

	it("matches the actual reserve adapter's full Agent template binding before proving a refill writer", async () => {
		const repository = "registry.example.test/runtime/pi";
		const policy = {
			...workloadTestPolicy,
			namespace: config.namespace,
			imageRepository: repository,
			runtimeAuth: sessionSandboxRuntimeAuthFixture,
		};
		const hash = workloadResourceConfigurationHashV1(policy);
		const projection = await seedReserveAgent(
			"claude",
			false,
			false,
			repository,
			hash,
		);
		const [base] = config.profiles;
		if (!base) throw new Error("Missing reserve configuration");
		const cost = {
			cpuMillis: 100,
			memoryBytes: 128 * 1024 ** 2,
			storageBytes: 64 * 1024 ** 2,
		};
		const configuration = {
			...config,
			totalBudget: cost,
			resourceCosts: [{ resourceConfigurationHash: hash, resources: cost }],
			profiles: [
				{
					...base,
					templateId: "claude",
					resourceConfigurationHash: hash,
					resources: cost,
					minimum: 1,
				},
			],
		};
		const store = reserves(configuration);
		await store.applyConfiguration();
		const cluster = fakeKubernetesApi();
		const matches = projection.standardTemplateBinding;
		const adapter = (binding: typeof matches) =>
			createSessionSandboxReserveAdapterV1({
				workload: {
					policy,
					client: { ...cluster.client, namespace: policy.namespace },
					templateModelBindings: [binding],
				},
				serviceToken: sessionSandboxDeploymentTokenFixture,
			});
		const matching = adapter(matches);
		const drifted = adapter({
			...matches,
			imageRepository: repository + "-other",
		});
		const read = (candidate: typeof matching) =>
			sql.begin("isolation level repeatable read read only", (tx) =>
				readRecoveryReserveWriterV1(tx, {
					namespace: configuration.namespace,
					configurationSha256: sessionSandboxReserveDigestV1(configuration),
					resourceHash: hash,
					imageDigest,
					accepting: true,
					leaseOwner: randomUUID(),
					...candidate.recoveryPolicy,
					templateBindingSha256s: candidate.recoveryTemplateBindings?.([
						"agent",
					]),
				}),
			);
		expect(await read(matching)).toMatchObject({ kind: "refill" });
		expect(await read(drifted)).toBeUndefined();

		await sql`
			update platform.workload_reconciliations
			set state = state || '{"phase":"rejected","rollback":true,"failureCode":"reconciliation_failed"}'::jsonb,
				next_attempt_at = clock_timestamp()
			where agent_id = 'agent'
		`;
		expect(await read(matching)).toBeUndefined();
		expect(await store.prepare("agent")).toBeNull();
		const work = openPostgresWorkloadReconciliationStoreV1({
			databaseUrl: database.databaseUrl,
			monitorDelayMs: 0,
			retryDelayMs: 0,
		});
		stores.push(work);
		const worker = createWorkloadReconciliationV1({
			store: work,
			runtime: {
				deploymentBindingFingerprint: () =>
					sessionSandboxReserveDigestV1(matches),
				deploymentBindingChanged: () => false,
				async preflight(_input, state) {
					if (!state.verified)
						throw new Error("Expected verified Native binding");
					return state.verified;
				},
				closeRoute: async () => {},
				apply: async () => ({ uid: "workload-agent", generation: 1 }),
				observe: async () => "healthy",
				capabilities: async () => ({}),
				activateSecrets: async () => "active",
				promote: async () => {},
				discardUnactivatedSecrets: async () => true,
				cleanup: async () => true,
			},
		});
		for (let step = 0; step < 7; step++) await worker.tick("workload-recovery");
		expect(await read(matching)).toMatchObject({ kind: "refill" });
		const id = await store.prepare("agent");
		if (!id) throw new Error("Expected reserve");
		const claim = await store.claimLease({
			sandboxId: id,
			workerId: randomUUID(),
			leaseDurationMs: 30_000,
		});
		if (!claim) throw new Error("Expected reserve claim");
		await expect(matching.render(claim)).resolves.not.toHaveLength(0);
		await expect(drifted.render(claim)).rejects.toThrow();
	});

	it("only promotes a cold admission when the real due work passes capacity and principal gates", async () => {
		const policy = { ...workloadTestPolicy, namespace: "agent-infra" };
		const resourceConfigurationHash =
			workloadResourceConfigurationHashV1(policy);
		const projection = await seedReserveAgent(
			"codex",
			false,
			false,
			undefined,
			resourceConfigurationHash,
		);
		const capacity = {
			schemaVersion: 1 as const,
			imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash,
			maximumConcurrentExecutions: 8,
			conformanceEvidenceHash: "c".repeat(64),
		};
		const workload = {
			policy,
			executionCapacityProfiles: [capacity],
			templateModelBindings: [projection.standardTemplateBinding],
		};
		const binding = {
			compute: "eci" as const,
			sourceSha: "d".repeat(40),
			imageDigest,
			resourceConfigurationHash,
		};
		const podUid = randomUUID();
		const configurationSha256 = "e".repeat(64);
		const receipt = {
			revision: 1,
			sourceSha: binding.sourceSha,
			receiptSha256: "f".repeat(64),
		};
		const installation: SessionRecoveryInstallationV1 = {
			configurationSha256: "d".repeat(64),
			observedAt: new Date().toISOString(),
			deploymentIdentity:
				"system:serviceaccount:agent-infra-deployer:production-deployer",
			clusterUid: randomUUID(),
			namespaceUid: randomUUID(),
			deployed: receipt,
			historyComplete: true,
			history: [
				{
					...binding,
					releaseReceiptSha256: receipt.receiptSha256,
					capacityEvidenceSha256: capacity.conformanceEvidenceHash,
					templateAdoptionSha256: "1".repeat(64),
				},
			],
			scopes: [],
		};
		let conversationAdmissions =
			sessionRecoveryConversationAdmissionsV1(workload);
		const close = startSessionRecoveryWriterObservationV1(
			sql,
			{
				component: "platform-worker",
				podUid,
				configurationSha256,
				leaseOwner: randomUUID(),
			},
			() => ({ accepting: true, continuing: false, conversationAdmissions }),
		);
		const reader = createPostgresSessionComputeRecoveryReaderV1(sql, directory);
		const read = async () =>
			(
				await reader.read([binding], installation, {
					pods: [
						{
							podUid,
							configurationSha256,
							sha256: configurationSha256,
							component: "platform-worker",
							admissions: [binding],
						},
					],
					future: [],
					fenced: [],
				})
			).bindings[0];
		try {
			expect(await read()).toMatchObject({
				allocation: "absent",
				writer: "unknown",
			});
			expect(await create(execution(null))).toMatchObject({
				outcome: "accepted",
			});
			expect(await read()).toMatchObject({
				allocation: "absent",
				writer: "present",
			});
			conversationAdmissions = sessionRecoveryConversationAdmissionsV1({
				...workload,
				executionCapacityProfiles: [
					{ ...capacity, conformanceEvidenceHash: "0".repeat(64) },
				],
			});
			expect(await read()).toMatchObject({
				allocation: "absent",
				writer: "unknown",
			});
			conversationAdmissions =
				sessionRecoveryConversationAdmissionsV1(workload);
			await sql`delete from platform.agent_owners where owner_id = 'user-a'`;
			expect(await read()).toMatchObject({
				allocation: "absent",
				writer: "unknown",
			});
		} finally {
			await close();
		}
	}, 15_000);

	it("withdraws a ready reserve's API writer when the Agent selects a personal Runtime", async () => {
		const [profile] = config.profiles;
		if (!profile) throw new Error("Missing configured reserve profile");
		await ready();
		const read = () =>
			sql.begin("isolation level repeatable read read only", (tx) =>
				readRecoveryReserveWriterV1(tx, {
					namespace: config.namespace,
					configurationSha256: sessionSandboxReserveDigestV1(config),
					resourceHash: profile.resourceConfigurationHash,
					imageDigest: profile.imageDigest,
					accepting: true,
					leaseOwner: null,
					directory,
				}),
			);
		expect(await read()).toMatchObject({ kind: "api-ready" });
		await sql.begin(async (tx) => {
			await tx`delete from platform.agent_owners where agent_id = 'agent' and owner_id <> 'user-a'`;
			await tx`insert into platform.external_services(id) values ('recovery-personal-fixture')`;
			await tx`insert into platform.agent_personal_runtime_bindings (agent_id, revision, owner_id, service_id, target)
			values ('agent', 1, 'user-a', 'recovery-personal-fixture', '{}'::jsonb)`;
		});
		expect(await read()).toBeUndefined();
	});

	it("keeps a settled unknown reserve lease as a cleanup intent without positive writer evidence", async () => {
		const { standardTemplateBinding } = await seedReserveAgent();
		const [profile] = config.profiles;
		if (!profile) throw new Error("Missing configured reserve profile");
		const { sandboxId, lease } = await prepared();
		const read = (heldClaimSha256?: string, independentCodexExecutor = false) =>
			sql.begin("isolation level repeatable read read only", (tx) =>
				readRecoveryReserveWriterV1(tx, {
					namespace: config.namespace,
					configurationSha256: sessionSandboxReserveDigestV1(config),
					resourceHash: profile.resourceConfigurationHash,
					imageDigest: profile.imageDigest,
					accepting: false,
					heldClaimSha256,
					independentCodexExecutor,
					workload: recoveryWorkload,
					templateBindingSha256s: [
						sessionSandboxReserveDigestV1(["agent", standardTemplateBinding]),
					],
					leaseOwner: lease.leaseOwner,
				}),
			);
		const current = sessionRecoveryClaimSha256V1(
			sandboxId,
			lease.deliveryFence,
		);
		expect(await read()).toBeUndefined();
		expect(
			await read(
				sessionRecoveryClaimSha256V1(sandboxId, lease.deliveryFence + 1),
			),
		).toBeUndefined();
		expect(await read(current)).toMatchObject({ kind: "reserve-lease" });
		expect(await read(current, true)).toBeUndefined();
		for (const startup of [
			{ deadlineMs: 1, consumption: null, projection: null },
			{
				deadlineMs: Date.now() + 30_000,
				consumption: null,
				projection: { create: { status: "rejected" } },
			},
		]) {
			await sql`update platform.session_sandbox_reserves set executor_startup = ${sql.json(startup)} where sandbox_id = ${sandboxId}`;
			expect(await read(current)).toBeUndefined();
		}
		await sql`update platform.session_sandbox_reserves set executor_startup = null where sandbox_id = ${sandboxId}`;
		await sql`update platform.session_sandbox_reserves set status = 'unknown' where sandbox_id = ${sandboxId}`;
		expect(await read(current)).toBeUndefined();
		// A closeout can return the durable row to preparing while the Worker
		// has only the rejected attempt left to retire.
		await sql`update platform.session_sandbox_reserves set status = 'preparing',
		operations = jsonb_set(operations, '{0,status}', '"rejected"')
		where sandbox_id = ${sandboxId}`;
		expect(await read(current)).toBeUndefined();
	});

	it("starts a first sample from zero minimum and clamps demand to the remaining deployment budget", async () => {
		const bounded = {
			...config,
			totalBudget: { cpuMillis: 2000, memoryBytes: 2048, storageBytes: 4096 },
			profiles: config.profiles.map((p) => ({ ...p, minimum: 0 })),
		};
		expect(await create(execution(bounded))).toMatchObject({
			outcome: "accepted",
		});
		const store = reserves(bounded);
		expect(await store.reconcileCapacity("agent")).toMatchObject({
			target: 1,
			prepared: 1,
		});
		expect(await store.reconcileCapacity("agent")).toMatchObject({
			target: 1,
			prepared: 0,
		});
		expect(await store.list()).toHaveLength(1);
		expect(
			await sql`select count(*)::int as count from platform.session_sandbox_resource_charges where not released`,
		).toEqual([{ count: 1 }]);
	});
	it("includes high-hit demand and the measured upper bound, then avoids concurrent overfill", async () => {
		const store = reserves();
		for (let i = 0; i < 3; i++) {
			await ready(store);
			expect(
				await create(execution(), "user-a", "web", `hit-${i}`),
			).toMatchObject({ outcome: "accepted" });
		}
		await sql`update platform.session_sandbox_reserves set created_at = ready_at - interval '30 seconds'`;
		expect((await store.statistics({ windowMs: 60_000 })).profiles).toEqual([
			expect.objectContaining({
				newSessionCount: 3,
				claimedCount: 3,
				replenishmentCount: 3,
				replenishmentUpperBoundMs: 30_000,
			}),
		]);
		const decisions = await Promise.all(
			Array.from({ length: 8 }, () => reserves().reconcileCapacity("agent")),
		);
		expect(decisions.every((decision) => decision.target === 3)).toBe(true);
		expect(decisions.reduce((n, decision) => n + decision.prepared, 0)).toBe(2);
		expect(await store.list()).toHaveLength(2);
	});
	it("does not over-shrink with concurrent Workers and a competing real claim", async () => {
		const store = reserves();
		await ready(store);
		await ready(store);
		await ready(store);
		await store.reconcileCapacity("agent");
		await sql`update platform.session_sandbox_budgets set reserve_sizing = jsonb_set(reserve_sizing, '{agent,lowSince}', to_jsonb((extract(epoch from clock_timestamp()) * 1000 - 2000)::bigint))`;
		const decisions = await Promise.all(
			Array.from({ length: 8 }, () => reserves().reconcileCapacity("agent")),
		);
		expect(decisions.reduce((n, decision) => n + decision.retired, 0)).toBe(2);
		expect(
			(await store.list()).filter((row) => row.status === "ready"),
		).toHaveLength(1);
		const [claim] = await Promise.all([
			create(),
			reserves().reconcileCapacity("agent"),
		]);
		expect(claim).toMatchObject({ outcome: "accepted" });
		expect(
			await sql`select count(*)::int as count from platform.session_sandbox_reserves r join platform.session_sandbox_allocations a on a.sandbox_id = r.sandbox_id where r.status <> 'claimed'`,
		).toEqual([{ count: 0 }]);
	});
	it("restarts cooldown after demand rises and falls again", async () => {
		const store = reserves();
		await ready(store);
		await ready(store);
		await ready(store);
		await store.reconcileCapacity("agent");
		await sql`update platform.session_sandbox_budgets set reserve_sizing = jsonb_set(reserve_sizing, '{agent,lowSince}', to_jsonb((extract(epoch from clock_timestamp()) * 1000 - 2000)::bigint))`;
		await create();
		expect(await store.reconcileCapacity("agent")).toMatchObject({
			target: 2,
			retired: 0,
		});
		await sql`update platform.session_sandbox_allocations set created_at = clock_timestamp() - interval '2 minutes'`;
		expect(await reserves().reconcileCapacity("agent")).toMatchObject({
			target: 1,
			retired: 0,
		});
		expect(
			(await store.list()).filter((row) => row.status === "ready"),
		).toHaveLength(2);
	});
	it("retains unresolved retiring creates in concurrency and resource budgets", async () => {
		const bounded = {
			...config,
			maximumConcurrentCreates: 1,
			profiles: config.profiles.map((p) => ({ ...p, minimum: 0 })),
		};
		const store = reserves(bounded);
		const sandboxId = await store.prepare("agent");
		if (!sandboxId) throw new Error("Expected reserve");
		const lease = await store.claimLease({
			sandboxId,
			workerId: "worker",
			leaseDurationMs: 30_000,
		});
		if (!lease) throw new Error("Expected lease");
		expect(
			await store.recordIntent(lease, {
				attemptId: "pending-pvc",
				operation: "create",
				kind: "PersistentVolumeClaim",
				name: `sandbox-${sandboxId}`,
				status: "pending",
				resource: null,
				absent: false,
			}),
		).toBe(true);
		await store.reconcileCapacity("agent");
		await sql`update platform.session_sandbox_budgets set reserve_sizing = jsonb_set(reserve_sizing, '{agent,lowSince}', to_jsonb((extract(epoch from clock_timestamp()) * 1000 - 2000)::bigint))`;
		expect(await store.reconcileCapacity("agent")).toMatchObject({
			target: 0,
			retired: 1,
		});
		expect(await store.prepare("agent")).toBeNull();
		expect(
			await sql`select released from platform.session_sandbox_resource_charges where sandbox_id = ${sandboxId}`,
		).toEqual([{ released: false }]);
		const retiring = await store.claimLease({
			sandboxId,
			workerId: "next-worker",
			leaseDurationMs: 30_000,
		});
		if (!retiring) throw new Error("Expected retiring lease");
		expect(await store.finishRetirement(retiring)).toBe(false);
		expect(
			await store.recordCreateResponse(lease, {
				attemptId: "pending-pvc",
				response: "rejected",
				resource: null,
			}),
		).toBe(true);
		expect(await store.finishRetirement(retiring)).toBe(true);
		expect(await store.prepare("agent")).toBeTypeOf("string");
	});
	it("isolates sizing and timing across profile changes and fences a restarted old configuration", async () => {
		const old = await ready();
		await ready(old.store);
		await ready(old.store);
		await old.store.reconcileCapacity("agent");
		const next = reserves({ ...config, revision: 2 });
		await next.applyConfiguration();
		expect(await next.reconcileCapacity("agent")).toMatchObject({
			target: 1,
			prepared: 1,
			retired: 0,
		});
		await expect(old.store.reconcileCapacity("agent")).rejects.toThrow();
		const rows = (await next.statistics({ windowMs: 60_000 })).profiles;
		expect(rows).toContainEqual(
			expect.objectContaining({
				profileDigest: old.lease.profile.digest,
				replenishmentCount: 3,
			}),
		);
		expect(rows).toContainEqual(
			expect.objectContaining({
				replenishmentCount: 0,
				replenishmentUpperBoundMs: null,
			}),
		);
		const [budget] =
			await sql`select reserve_sizing from platform.session_sandbox_budgets`;
		expect(budget?.reserve_sizing.agent.lowSince).toBeNull();
		expect(budget?.reserve_sizing.agent.profileDigest).not.toBe(
			old.lease.profile.digest,
		);
	});
	it("attributes cold and claimed demand to their immutable admission profile across revisions", async () => {
		expect(
			await create(execution(null), "user-a", "web", "legacy-demand"),
		).toMatchObject({ outcome: "accepted" });
		const first = await ready();
		expect(
			await create(execution(), "user-a", "web", "claim-v1"),
		).toMatchObject({
			outcome: "accepted",
			result: { conversationId: first.sessionId },
		});
		expect(await create(execution(), "user-a", "web", "cold-v1")).toMatchObject(
			{ outcome: "accepted" },
		);
		const configuration = { ...config, revision: 2 };
		const second = await ready(reserves(configuration));
		expect(second.lease.profile.digest).not.toBe(first.lease.profile.digest);
		expect(
			await create(execution(configuration), "user-a", "web", "claim-v2"),
		).toMatchObject({
			outcome: "accepted",
			result: { conversationId: second.sessionId },
		});
		expect(
			await create(execution(configuration), "user-a", "web", "cold-v2"),
		).toMatchObject({ outcome: "accepted" });
		expect(
			await create(execution(configuration), "user-a", "web", "cold-v2"),
		).toMatchObject({ outcome: "replayed" });
		const statistics = await second.store.statistics({ windowMs: 60000 });
		expect(statistics.observedAt).toBeInstanceOf(Date);
		expect(statistics.profiles).toHaveLength(3);
		expect(statistics.profiles).toEqual(
			expect.arrayContaining([
				{
					agentId: "agent",
					profileDigest: first.lease.profile.digest,
					currentProfileDigest: second.lease.profile.digest,
					newSessionCount: 2,
					claimedCount: 1,
					replenishmentCount: 1,
					replenishmentUpperBoundMs: expect.any(Number),
				},
				{
					agentId: "agent",
					profileDigest: second.lease.profile.digest,
					currentProfileDigest: second.lease.profile.digest,
					newSessionCount: 2,
					claimedCount: 1,
					replenishmentCount: 1,
					replenishmentUpperBoundMs: expect.any(Number),
				},
				{
					agentId: "agent",
					profileDigest: null,
					currentProfileDigest: second.lease.profile.digest,
					newSessionCount: 1,
					claimedCount: 0,
					replenishmentCount: 0,
					replenishmentUpperBoundMs: null,
				},
			]),
		);
		expect(
			statistics.profiles.reduce(
				(count, profile) => count + profile.newSessionCount,
				0,
			),
		).toBe(5);
		expect(
			await sql`select admission_profile_digest, count(*)::int as count from platform.session_sandbox_allocations group by admission_profile_digest`,
		).toEqual(
			expect.arrayContaining([
				{ admission_profile_digest: first.lease.profile.digest, count: 2 },
				{ admission_profile_digest: second.lease.profile.digest, count: 2 },
				{ admission_profile_digest: null, count: 1 },
			]),
		);
	});
	it("uses the real API task admission branch, replay and continuation without re-claim", async () => {
		const reserve = await ready();
		const material = `papi_${"A".repeat(43)}`;
		await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision) values('api-app','Synthetic','user-a','app-1')`;
		await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values('agent','application','api-app')`;
		await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values('agent','application','api-app','use','use-1')`;
		await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes) values('api-credential','application','api-app',${createHash("sha256").update(material).digest("hex")},${sql.json(["agent:use"])})`;
		await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('agent-default','agent',1,1)`;
		await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('agent-default','agent',1,'synthetic-key',${sql.json({ schemaVersion: 1, purpose: "agent-default", subjectId: "agent", keyId: "synthetic-key", keyVersion: 1 })})`;
		const store = execution();
		const useCase = createConversationTaskAdmissionUseCaseV1(
			{
				transaction: store,
				authorization: {
					async authorize() {
						const a = await store.authorizeTaskApi({
							material,
							operation: "agent:use",
							agentId: "agent",
						});
						return a
							? { outcome: "allowed", authority: a }
							: { outcome: "denied" };
					},
				},
			},
			{ maximumWaitingTasksPerAgent: 8, waitingTimeoutMs: 30000 },
		);
		const command = {
			schemaVersion: 1 as const,
			agentId: "agent",
			text: "synthetic",
			idempotencyKey: "task",
			requestId: "request",
			traceId: "trace",
		};
		const first = await useCase.submitTask(command);
		expect(first).toMatchObject({
			outcome: "accepted",
			result: { conversationId: reserve.sessionId },
		});
		expect(await useCase.submitTask(command)).toMatchObject({
			outcome: "replayed",
			result: { conversationId: reserve.sessionId },
		});
		const nextReserve = await ready();
		expect(
			await useCase.submitTask({
				...command,
				conversationId: reserve.sessionId,
				idempotencyKey: "continue",
			}),
		).toMatchObject({
			outcome: "accepted",
			result: { conversationId: reserve.sessionId },
		});
		expect(
			await sql`select status from platform.session_sandbox_reserves where sandbox_id = ${nextReserve.sandboxId}`,
		).toEqual([{ status: "ready" }]);
		const rows =
			await sql`select e.sandbox_id,e.conversation_id,o.payload->>'conversationId' as outbox_id from platform.conversation_executions e join platform.outbox_items o on o.id = 'conversation:turn:' || e.execution_id`;
		expect(rows).toHaveLength(2);
		for (const row of rows)
			expect(row).toEqual({
				sandbox_id: reserve.sandboxId,
				conversation_id: reserve.sessionId,
				outbox_id: reserve.sessionId,
			});
	});
});

it("keeps an unresolved CREATE bound to its original reserve lease after another worker takes over", async () => {
	const profile = config.profiles[0];
	if (!profile) throw new Error("Missing reserve profile");
	const store = reserves();
	const sandboxId = await store.prepare("agent");
	if (!sandboxId) throw new Error("Missing reserve");
	const original = await store.claimLease({
		sandboxId,
		workerId: "worker-a",
		leaseDurationMs: 30_000,
	});
	if (!original) throw new Error("Missing original lease");
	const attemptId = randomUUID();
	expect(
		await store.recordIntent(original, {
			attemptId,
			operation: "create",
			kind: "PersistentVolumeClaim",
			name: `sandbox-${sandboxId}`,
			status: "pending",
			resource: null,
			absent: false,
		}),
	).toBe(true);
	const read = (claim: typeof original) =>
		sql.begin("isolation level repeatable read read only", (tx) =>
			readRecoveryReserveWriterV1(tx, {
				namespace: config.namespace,
				configurationSha256: sessionSandboxReserveDigestV1(config),
				resourceHash: profile.resourceConfigurationHash,
				imageDigest: profile.imageDigest,
				accepting: false,
				createAttemptSha256: sessionRecoveryClaimSha256V1(
					attemptId,
					claim.deliveryFence,
				),
				heldClaimSha256: sessionRecoveryClaimSha256V1(
					sandboxId,
					claim.deliveryFence,
				),
				independentCodexExecutor: false,
				workload: recoveryWorkload,
				leaseOwner: claim.leaseOwner,
			}),
		);
	expect(await read(original)).toMatchObject({ kind: "reserve-create" });
	await sql`update platform.session_sandbox_reserves set lease_expires_at = clock_timestamp() - interval '1 second' where sandbox_id = ${sandboxId}`;
	const replacement = await store.claimLease({
		sandboxId,
		workerId: "worker-b",
		leaseDurationMs: 30_000,
	});
	if (!replacement) throw new Error("Missing replacement lease");
	expect(replacement.deliveryFence).toBeGreaterThan(original.deliveryFence);
	expect(await read(replacement)).toBeUndefined();
	await store.retire(sandboxId);
	expect(await read(original)).toMatchObject({ kind: "reserve-create" });
	expect(
		await store.recordCreateResponse(original, {
			attemptId,
			response: "created",
			resource: {
				kind: "PersistentVolumeClaim",
				namespace: config.namespace,
				name: `sandbox-${sandboxId}`,
				uid: randomUUID(),
				resourceVersion: "1",
			},
		}),
	).toBe(true);
	expect(await read(original)).toBeUndefined();
});

it("keeps a Session write in its witness while the actual COMMIT is waiting", async () => {
	const store = execution();
	const recovery = store.sessionComputeRecovery;
	if (!recovery) throw new Error("Missing Session Store");
	const podUid = randomUUID();
	const [clock] = await sql<
		{ cutoff: string }[]
	>`select clock_timestamp()::text as cutoff`;
	if (!clock) throw new Error("Missing database clock");
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	await sql`create function platform.test_hold_recovery_commit() returns trigger language plpgsql as
		'begin perform pg_advisory_xact_lock(10470497); return new; end'`;
	await sql`create constraint trigger test_hold_recovery_commit after insert on platform.session_sandbox_allocations
		deferrable initially deferred for each row execute function platform.test_hold_recovery_commit()`;
	const locker = sql.begin(async (tx) => {
		await tx`select pg_advisory_xact_lock(10470497)`;
		locked.resolve();
		await unlock.promise;
	});
	await locked.promise;
	const writing = create(store);
	const stop = recovery.observe(podUid, () => false);
	try {
		const query = () =>
			readSessionRecoveryWriterObservationsV1(sql, [podUid], clock.cutoff);
		await vi.waitFor(
			async () => {
				expect((await query())[0]).toMatchObject({
					accepting: false,
					continuing: true,
				});
			},
			{ timeout: 3_500, interval: 100 },
		);
		unlock.resolve();
		expect(await writing).toMatchObject({ outcome: "accepted" });
		await vi.waitFor(
			async () => {
				expect((await query())[0]).toMatchObject({
					accepting: false,
					continuing: false,
				});
			},
			{ timeout: 3_500, interval: 100 },
		);
	} finally {
		unlock.resolve();
		await Promise.allSettled([locker, writing, stop()]);
		await sql`drop trigger test_hold_recovery_commit on platform.session_sandbox_allocations`;
		await sql`drop function platform.test_hold_recovery_commit()`;
	}
});

describe("reserve eligibility stays standard-only (ADR-0038, #3937)", () => {
	/**
	 * Keep the approved deployment, digest, resource hash and verified V4
	 * template projection; only the configuration source becomes custom
	 * platform-adapter. #3929 accepted the variants without Owner Secret.
	 */
	async function useCustomSource(input: {
		readonly ownerSecret: boolean;
		readonly snapshot: boolean;
	}) {
		const configuration = {
			schemaVersion: 2,
			agentId: "agent",
			revision: 1,
			source: {
				kind: "custom",
				imageDigest,
				admissionRevision: "admitted",
				interactionMode: "platform-adapter",
				connectionEnabled: false,
				...(input.snapshot
					? { workspaceSnapshots: [{ snapshotId: "snapshot-a", name: "repo" }] }
					: {}),
			},
			modelConfiguration: null,
			environment: [],
			secrets: input.ownerSecret
				? [
						{
							name: "MODEL_API_KEY",
							secretId: "owner-secret",
							version: 1,
							isSet: true,
						},
					]
				: [],
			channels: [],
			channelRevision: "channels-a",
		};
		const [row] = await sql<
			{
				state: { verified: Record<string, unknown> } & Record<string, unknown>;
			}[]
		>`select state from platform.workload_reconciliations where agent_id = 'agent'`;
		if (!row) throw new Error("Expected the verified Workload");
		const version = { ...row.state.verified, configuration };
		await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(configuration as unknown as postgres.JSONValue)} where agent_id = 'agent' and revision = 1`;
		await sql`update platform.workload_reconciliations set state = ${sql.json({ ...row.state, candidate: version, verified: version } as unknown as postgres.JSONValue)} where agent_id = 'agent'`;
	}

	it.each([
		{ ownerSecret: false, snapshot: false },
		{ ownerSecret: false, snapshot: true },
		{ ownerSecret: true, snapshot: false },
		{ ownerSecret: true, snapshot: true },
	])(
		"prepares and claims no reserve for a custom platform-adapter Agent (Owner Secret: $ownerSecret, snapshot: $snapshot)",
		async (input) => {
			const standard = await ready();
			await useCustomSource(input);
			expect(await reserves().prepare("agent")).toBeNull();
			const created = await create(execution());
			expect(created.outcome).toBe("accepted");
			const allocations = await sql<
				{ sandbox_id: string; admission_profile_digest: string | null }[]
			>`select sandbox_id, admission_profile_digest from platform.session_sandbox_allocations`;
			expect(allocations).toHaveLength(1);
			expect(allocations[0]?.sandbox_id).not.toBe(standard.sandboxId);
			expect(allocations[0]?.admission_profile_digest).toBeNull();
			expect(
				await sql`select sandbox_id, status from platform.session_sandbox_reserves`,
			).toEqual([{ sandbox_id: standard.sandboxId, status: "ready" }]);
		},
	);
});

describe("independent executor reserve startup and projection (#4248 B 3a)", () => {
	const bindingDigest = "c".repeat(64);
	const policy = {
		namespace: config.namespace,
		resourceConfigurationHash: resourceHash,
	};
	type Store = PostgresSessionSandboxReserveStoreV1;
	type Lease = NonNullable<Awaited<ReturnType<Store["claimLease"]>>>;
	async function executorPrepared(store = reserves()) {
		const sandboxId = await store.prepare("agent");
		if (typeof sandboxId !== "string") throw new Error("Expected reserve");
		const lease = await store.claimLease({
			sandboxId,
			workerId: "worker-a",
			leaseDurationMs: 30000,
		});
		if (!lease) throw new Error("Expected reserve lease");
		const deadline = await store.recordExecutorStartup(lease, {
			timeoutMs: 60000,
		});
		expect(deadline).toBeTypeOf("number");
		for (const kind of sessionSandboxReserveResourceKindsV1) {
			const name = `sandbox-${sandboxId}`;
			expect(
				await store.recordIntent(lease, {
					attemptId: `create-${kind}`,
					operation: "create",
					kind,
					name,
					status: "pending",
					resource: null,
					absent: false,
				}),
			).toBe(true);
			expect(
				await store.recordCreateResponse(lease, {
					attemptId: `create-${kind}`,
					response: "created",
					resource: {
						kind,
						name,
						namespace: config.namespace,
						uid: `${kind}-uid-${sandboxId}`,
						resourceVersion: "1",
					},
				}),
			).toBe(true);
		}
		const startupRef = `sandbox-${sandboxId}-executor-1`;
		const podUid = `Pod-uid-${sandboxId}`;
		const intent = {
			attemptId: "projection-1",
			podUid,
			hostKeyId: "host-key-1",
			hostPublicKey: "host-public-key-1",
			bindingDigest,
		};
		const projection = {
			kind: "Secret" as const,
			name: startupRef,
			namespace: config.namespace,
			uid: `projection-uid-${sandboxId}`,
			resourceVersion: "7",
		};
		return {
			store,
			lease,
			sandboxId,
			sessionId: lease.sessionId,
			deadline: deadline as number,
			startupRef,
			podUid,
			intent,
			projection,
		};
	}
	type Prepared = Awaited<ReturnType<typeof executorPrepared>>;
	async function dbNow(): Promise<number> {
		const [row] = await sql<{ now: number }[]>`
			select floor(extract(epoch from clock_timestamp()) * 1000)::float8 as now`;
		if (typeof row?.now !== "number") throw new Error("Expected clock");
		return row.now;
	}
	async function reserveEvidence(
		reserve: Prepared,
		lease: Lease = reserve.lease,
		overrides: Record<string, unknown> = {},
	) {
		const now = await dbNow();
		return {
			scope: {
				phase: "reserve" as const,
				reserveRef: `reserve:${reserve.sandboxId}`,
				reserveDeliveryFence: lease.deliveryFence,
			},
			podUid: reserve.podUid,
			hostKeyId: "host-key-1",
			runnerEpoch: "runner-epoch-1",
			generation: 1,
			resourceFence: 1,
			issuedAtMs: now,
			observedAtMs: now,
			expiresAtMs: now + 20000,
			...overrides,
		};
	}
	const notReady = async (reserve: Prepared, lease: Lease = reserve.lease) =>
		reserve.store.markReady(lease, {
			bootstrapReady: true,
			businessStateAbsent: true,
			instanceEvidence: await reserveEvidence(reserve, lease),
		});
	async function consumeAndRemove(reserve: Prepared) {
		const { store, lease, intent, projection, podUid } = reserve;
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: projection,
			}),
		).toBe(true);
		expect(
			await store.recordExecutorConsumption(lease, {
				attemptId: intent.attemptId,
				podUid,
				projectionUid: projection.uid,
				hostKeyId: intent.hostKeyId,
				runnerEpoch: "runner-epoch-1",
				evidence: await reserveEvidence(reserve),
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteIntent(lease, {
				attemptId: "projection-delete-1",
				resource: projection,
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteResponse(lease, {
				attemptId: "projection-delete-1",
				response: "acknowledged",
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteObservation(lease, {
				attemptId: "projection-delete-1",
			}),
		).toBe(true);
	}
	async function cleanSix(store: Store, lease: Lease, sandboxId: string) {
		for (const kind of sessionSandboxReserveResourceKindsV1) {
			const resource = {
				kind,
				name: `sandbox-${sandboxId}`,
				namespace: config.namespace,
				uid: `${kind}-uid-${sandboxId}`,
				resourceVersion: "1",
			};
			expect(
				await store.recordIntent(lease, {
					attemptId: `delete-${kind}`,
					operation: "delete",
					kind,
					name: resource.name,
					status: "pending",
					resource,
					absent: false,
				}),
			).toBe(true);
			expect(
				await store.recordDeleteResponse(lease, {
					attemptId: `delete-${kind}`,
					response: "absent",
					resource,
				}),
			).toBe(true);
		}
	}
	async function retiringLease(store: Store, sandboxId: string) {
		expect(await store.retire(sandboxId)).toBe(true);
		const lease = await store.claimLease({
			sandboxId,
			workerId: "worker-retire",
			leaseDurationMs: 30000,
		});
		if (!lease) throw new Error("Expected retiring lease");
		return lease;
	}

	it("keeps all six resources intact while the original identity projection create is unresolved (#4248 B3b)", async () => {
		const reserve = await executorPrepared();
		const { store, lease, intent, projection, sandboxId } = reserve;
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(
			await store.recordExecutorProjectionResult(lease, {
				attemptId: intent.attemptId,
			}),
		).toBe(true);
		expect(await store.retire(sandboxId)).toBe(true);
		const removed: string[] = [];
		const objects = new Map(
			lease.operations.map((o) => [
				o.kind,
				{ apiVersion: "v1", kind: o.kind, metadata: o.resource! },
			]),
		);
		const inspection = await store.inspect(sandboxId);
		for (const operation of inspection!.operations)
			objects.set(operation.kind, {
				apiVersion: "v1",
				kind: operation.kind,
				metadata: operation.resource!,
			});
		const unused = async (): Promise<never> => {
			throw new Error("unused preparation during cleanup");
		};
		const adapter = {
			render: unused,
			create: unused,
			read: async (_claim: unknown, kind: string) =>
				objects.get(
					kind as (typeof sessionSandboxReserveResourceKindsV1)[number],
				) ?? null,
			remove: async (_claim: unknown, identity: { kind: string }) => {
				removed.push(identity.kind);
				return "acknowledged" as const;
			},
			bootstrap: async () => ({
				bootstrapReady: false,
				businessStateAbsent: false,
			}),
			executor: {
				startup: unused,
				projection: unused,
				createProjection: unused,
				readInstance: unused,
				readProjection: async () => ({
					apiVersion: "v1",
					kind: "Secret",
					metadata: projection,
				}),
				removeProjection: unused,
			},
		};
		const worker = createPlatformSessionReserveWorkerV1({
			databaseUrl: database.databaseUrl,
			configuration: config,
			store,
			adapter,
			workerId: "cleanup-v2",
			pollIntervalMs: 100,
			leaseDurationMs: 30000,
		});
		try {
			await worker.reconcile();
			expect(removed).toEqual([]);
			expect((await store.inspect(sandboxId))?.status).toBe("retiring");
			expect(
				await sql`select released from platform.session_sandbox_resource_charges where sandbox_id=${sandboxId}`,
			).toEqual([{ released: false }]);
		} finally {
			await worker.stop();
		}
	});

	it.each(["lost", "consumed", "unconsumed"] as const)(
		"persists executor preparation and settles only confirmed projection/consumption/absence (%s, #4248 B3b)",
		async (outcome) => {
			const configuration = {
				...config,
				maximumReserves: 1,
				maximumConcurrentCreates: 1,
				profiles: config.profiles.map((p) => ({ ...p, maximum: 1 })),
			};
			const store = reserves(configuration);
			const sandboxId = await store.prepare("agent");
			if (!sandboxId) throw new Error("Missing reserve");
			const objects = new Map<
				string,
				{
					apiVersion: string;
					kind: string;
					metadata: {
						name: string;
						namespace: string;
						uid?: string;
						resourceVersion?: string;
					};
				}
			>();
			let issued = 0;
			let published = 0;
			const image = `registry.test/codex@${imageDigest}`;
			const startup = async () => ({
				kind: "prepare" as const,
				bindingDigest,
				configurationVersion: "fixture-v4",
				timeoutMs: outcome === "unconsumed" ? 1000 : 60000,
				approval: {
					schemaVersion: 2 as const,
					imageDigest: image,
					verificationRef: "approved-consumers",
				},
			});
			const read = async (claim: { sandboxId: string }, kind: string) =>
				objects.get(`${kind}/sandbox-${claim.sandboxId}`) ?? null;
			const proof = (claim: {
				sandboxId: string;
				deliveryFence?: number;
				readFence?: number;
				executorStartup?: {
					projection: { podUid: string; hostKeyId: string } | null;
				} | null;
			}) => ({
				scope: {
					phase: "reserve" as const,
					reserveRef: `reserve:${claim.sandboxId}`,
					reserveDeliveryFence: claim.deliveryFence ?? claim.readFence!,
				},
				podUid: claim.executorStartup!.projection!.podUid,
				hostKeyId: claim.executorStartup!.projection!.hostKeyId,
				runnerEpoch: "original-runner-epoch",
				generation: 1,
				resourceFence: 1,
				issuedAtMs: Date.now(),
				observedAtMs: Date.now(),
				expiresAtMs: Date.now() + 20000,
			});
			const adapter = {
				deliverable: async (claim: { sandboxId: string }) =>
					claim.sandboxId === sandboxId,
				render: async (claim: Awaited<ReturnType<typeof store.claimLease>>) => {
					expect(["prepared", "published"]).toContain(
						claim?.executorStartup?.instance?.phase,
					);
					return sessionSandboxReserveResourceKindsV1.map((kind) => ({
						apiVersion: "v1",
						kind,
						metadata: {
							name: `sandbox-${sandboxId}`,
							namespace: config.namespace,
						},
					}));
				},
				read,
				create: async (
					_claim: unknown,
					object: {
						kind?: string;
						metadata?: { name?: string; namespace?: string };
					},
				) => {
					const created = {
						...object,
						apiVersion: "v1",
						kind: object.kind!,
						metadata: {
							name: object.metadata!.name!,
							namespace: config.namespace,
							uid: `uid-${object.kind}`,
							resourceVersion: "1",
						},
					};
					objects.set(`${created.kind}/${created.metadata.name}`, created);
					return created;
				},
				remove: async (
					claim: { executorStartup?: { startupRef: string } | null },
					resource: { kind: string; name: string },
				) => {
					expect(
						objects.has(`Secret/${claim.executorStartup!.startupRef}`),
					).toBe(false);
					objects.delete(`${resource.kind}/${resource.name}`);
					return "acknowledged" as const;
				},
				bootstrap: async (claim: Parameters<typeof proof>[0]) => ({
					bootstrapReady: true,
					businessStateAbsent: true,
					instanceEvidence: proof(claim),
				}),
				executor: {
					startup,
					readInstance: async (claim: Parameters<typeof proof>[0]) =>
						outcome === "unconsumed" ? null : proof(claim),
					removeProjection: async (
						_claim: unknown,
						resource: { name: string },
					) => {
						objects.delete(`Secret/${resource.name}`);
						return "acknowledged" as const;
					},
					readProjection: async (claim: {
						executorStartup?: { startupRef: string } | null;
					}) =>
						objects.get(`Secret/${claim.executorStartup?.startupRef}`) ?? null,
					projection: async (
						claim: NonNullable<Awaited<ReturnType<typeof store.claimLease>>>,
					) => {
						issued++;
						const publicKey = Buffer.from("synthetic-public-key").toString(
							"base64url",
						);
						return {
							intent: {
								attemptId: claim.executorStartup!.instance!.attemptId,
								podUid: "uid-Pod",
								hostKeyId: createHash("sha256").update(publicKey).digest("hex"),
								hostPublicKey: publicKey,
								bindingDigest,
								instanceDelivery: {
									runnerPublicKey: Buffer.from("synthetic-runner-key").toString(
										"base64url",
									),
									identityDigest: "d".repeat(64),
								},
							},
							resource: {
								apiVersion: "v1",
								kind: "Secret",
								metadata: {
									name: claim.executorStartup!.startupRef,
									namespace: config.namespace,
								},
								data: { host: "PRIVATE_TEST_MATERIAL" },
							},
						};
					},
					createProjection: async (
						claim: NonNullable<Awaited<ReturnType<typeof store.claimLease>>>,
						object: { metadata?: { name?: string } },
					) => {
						published++;
						expect(
							(await store.inspect(sandboxId))?.executorStartup?.projection
								?.create.writeCompletion,
						).toBe("pending");
						expect(
							(await store.inspect(sandboxId))?.executorStartup?.instance
								?.delivery?.identityDigest,
						).toBe("d".repeat(64));
						objects.set(`Secret/${object.metadata?.name}`, {
							apiVersion: "v1",
							kind: "Secret",
							metadata: {
								name: claim.executorStartup!.startupRef,
								namespace: config.namespace,
								uid: "projection-uid",
								resourceVersion: "1",
							},
						});
						if (outcome === "lost") throw new Error("lost create response");
						return objects.get(`Secret/${object.metadata?.name}`)!;
					},
				},
			};
			let timeOffset = 0;
			const make = (workerStore: typeof store) =>
				createPlatformSessionReserveWorkerV1({
					databaseUrl: database.databaseUrl,
					configuration,
					now: () => Date.now() + timeOffset,
					adapter,
					store: workerStore,
					workerId: "executor-prepare",
					pollIntervalMs: 100,
					leaseDurationMs: 30000,
				});
			const first = make(store);
			await first.reconcile();
			const before = await store.inspect(sandboxId);
			if (outcome !== "lost") {
				expect(before?.status).toBe(
					outcome === "consumed" ? "ready" : "preparing",
				);
				expect(
					before?.executorStartup?.projection?.create.writeCompletion,
				).toBe("response");
				expect(
					objects.has(`Secret/${before!.executorStartup!.startupRef}`),
				).toBe(outcome !== "consumed");
				expect(
					await sql`select released from platform.session_sandbox_resource_charges where sandbox_id=${sandboxId}`,
				).toEqual([{ released: false }]);
				if (outcome === "unconsumed")
					timeOffset = before!.executorStartup!.deadlineMs - Date.now() + 1;
				else expect(await store.retire(sandboxId)).toBe(true);
				await sql`update platform.session_sandbox_reserves set lease_expires_at=clock_timestamp()-interval '1 second' where sandbox_id=${sandboxId}`;
				expect(await first.reconcile()).toMatchObject({ unavailable: 0 });
				expect(["retiring", "retired"]).toContain(
					(await store.inspect(sandboxId))?.status ?? "retired",
				);
				// A timeout can only enter retiring on this pass; the following pass performs original cleanup.
				await sql`update platform.session_sandbox_reserves set lease_expires_at=clock_timestamp()-interval '1 second' where sandbox_id=${sandboxId}`;
				expect(await first.reconcile()).toMatchObject({ unavailable: 0 });
				expect(objects.size).toBe(0);
				expect(
					await sql`select released from platform.session_sandbox_resource_charges where sandbox_id=${sandboxId}`,
				).toEqual([{ released: true }]);
				expect(issued).toBe(1);
				expect(published).toBe(1);
				await first.stop();
				return;
			}
			expect(before?.status).toBe("unknown");
			expect(before?.executorStartup?.projection?.create).toMatchObject({
				status: "unknown",
				writeCompletion: "pending",
			});
			expect(issued).toBe(1);
			expect(published).toBe(1);
			expect(JSON.stringify(before?.executorStartup)).not.toContain(
				"PRIVATE_TEST_MATERIAL",
			);
			await first.stop();
			await sql`update platform.session_sandbox_reserves set lease_expires_at=clock_timestamp()-interval '1 second' where sandbox_id=${sandboxId}`;
			const restartedStore = reserves(configuration);
			const second = make(restartedStore);
			try {
				await second.reconcile();
				expect(issued).toBe(1);
				expect(published).toBe(1);
				expect(
					(await restartedStore.inspect(sandboxId))?.executorStartup,
				).toEqual(before?.executorStartup);
				expect(
					await sql`select released from platform.session_sandbox_resource_charges where sandbox_id=${sandboxId}`,
				).toEqual([{ released: false }]);
			} finally {
				await second.stop();
			}
		},
	);

	it("renews executor readiness only with fresh original-instance proof at the observed reserve fence (#4248 B3b)", async () => {
		const reserve = await executorPrepared();
		await consumeAndRemove(reserve);
		expect(await notReady(reserve)).toBe(true);
		const snapshot = await reserve.store.inspect(reserve.sandboxId);
		expect(snapshot?.readFence).toBeTypeOf("number");
		const evidence = {
			...(await reserveEvidence(reserve)),
			scope: {
				phase: "reserve" as const,
				reserveRef: `reserve:${reserve.sandboxId}`,
				reserveDeliveryFence: snapshot!.readFence!,
			},
		};
		expect(await reserve.store.refreshReady(reserve.sandboxId, 60000)).toBe(
			false,
		);
		expect(
			await reserve.store.refreshReady(reserve.sandboxId, 60000, {
				readFence: snapshot!.readFence!,
				instanceEvidence: evidence,
			}),
		).toBe(true);
		for (const patch of [
			{ runnerEpoch: "another-epoch" },
			{ expiresAtMs: (await dbNow()) - 1 },
			{
				scope: {
					...evidence.scope,
					reserveDeliveryFence: evidence.scope.reserveDeliveryFence - 1,
				},
			},
		])
			expect(
				await reserve.store.refreshReady(reserve.sandboxId, 60000, {
					readFence: snapshot!.readFence!,
					instanceEvidence: { ...evidence, ...patch },
				}),
			).toBe(false);
	});

	it("stays unready until both-role consumption and confirmed projection removal", async () => {
		const reserve = await executorPrepared();
		const { store, lease, intent, projection, podUid } = reserve;
		expect(await notReady(reserve)).toBe(false);
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(await notReady(reserve)).toBe(false);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: projection,
			}),
		).toBe(true);
		expect(await notReady(reserve)).toBe(false);
		expect(
			await store.recordExecutorConsumption(lease, {
				attemptId: intent.attemptId,
				podUid,
				projectionUid: projection.uid,
				hostKeyId: intent.hostKeyId,
				runnerEpoch: "runner-epoch-1",
				evidence: await reserveEvidence(reserve),
			}),
		).toBe(true);
		expect(await notReady(reserve)).toBe(false);
		expect(
			await store.recordExecutorProjectionDeleteIntent(lease, {
				attemptId: "projection-delete-1",
				resource: projection,
			}),
		).toBe(true);
		expect(await notReady(reserve)).toBe(false);
		expect(
			await store.recordExecutorProjectionDeleteResponse(lease, {
				attemptId: "projection-delete-1",
				response: "acknowledged",
			}),
		).toBe(true);
		// A DELETE acknowledgement is not absence evidence.
		expect(await notReady(reserve)).toBe(false);
		expect(
			await store.recordExecutorProjectionDeleteObservation(lease, {
				attemptId: "projection-delete-1",
			}),
		).toBe(true);
		expect(await notReady(reserve)).toBe(true);
		const [row] =
			await sql`select status, executor_startup from platform.session_sandbox_reserves`;
		expect(row?.status).toBe("ready");
		expect(row?.executor_startup).toMatchObject({
			schemaVersion: 1,
			startupRef: reserve.startupRef,
			deadlineMs: reserve.deadline,
			projection: {
				podUid,
				hostKeyId: "host-key-1",
				create: { status: "confirmed", writeCompletion: "response" },
				deletes: [{ status: "confirmed", absent: true }],
			},
			consumption: { projectionUid: projection.uid },
		});
	});

	it("binds the projection to a confirmed Pod UID, the current lease, one key and an open deadline", async () => {
		// The deadline is frozen before the Pod create intent and never reset.
		const legacy = await prepared();
		expect(
			await legacy.store.recordExecutorStartup(legacy.lease, {
				timeoutMs: 60000,
			}),
		).toBeNull();
		const reserve = await executorPrepared();
		const { store, lease, intent } = reserve;
		expect(await store.recordExecutorStartup(lease, { timeoutMs: 5000 })).toBe(
			reserve.deadline,
		);
		expect(
			await store.recordExecutorProjectionIntent(lease, {
				...intent,
				podUid: "other-pod",
			}),
		).toBe(false);
		expect(
			await store.recordExecutorProjectionIntent(
				{ ...lease, deliveryFence: lease.deliveryFence - 1 },
				intent,
			),
		).toBe(false);
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		// The same attempt never re-keys or changes its binding.
		for (const change of [
			{ hostPublicKey: "other-key" },
			{ hostKeyId: "host-key-2" },
			{ bindingDigest: "d".repeat(64) },
			{ attemptId: "projection-2" },
		])
			expect(
				await store.recordExecutorProjectionIntent(lease, {
					...intent,
					...change,
				}),
			).toBe(false);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: { ...reserve.projection, name: "other-secret" },
			}),
		).toBe(false);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: reserve.projection,
			}),
		).toBe(true);
		await sql`update platform.session_sandbox_reserves set executor_startup = jsonb_set(executor_startup, '{deadlineMs}', to_jsonb(floor(extract(epoch from clock_timestamp()) * 1000) - 1))`;
		expect(
			await store.recordExecutorConsumption(lease, {
				attemptId: intent.attemptId,
				podUid: reserve.podUid,
				projectionUid: reserve.projection.uid,
				hostKeyId: intent.hostKeyId,
				runnerEpoch: "runner-epoch-1",
				evidence: await reserveEvidence(reserve),
			}),
		).toBe(false);
		expect(await notReady(reserve)).toBe(false);
	});

	it("refuses a projection intent once the original deadline has passed", async () => {
		const late = await executorPrepared();
		await sql`update platform.session_sandbox_reserves set executor_startup = jsonb_set(executor_startup, '{deadlineMs}', to_jsonb(floor(extract(epoch from clock_timestamp()) * 1000) - 1)) where sandbox_id = ${late.sandboxId}`;
		expect(
			await late.store.recordExecutorProjectionIntent(late.lease, late.intent),
		).toBe(false);
		expect(
			await sql`select executor_startup->'projection' as projection from platform.session_sandbox_reserves`,
		).toEqual([{ projection: null }]);
	});

	it("keeps an unknown projection create unclaimable, retirement wins, and budget stays held until absence", async () => {
		const reserve = await executorPrepared();
		const { store, lease, intent, sandboxId } = reserve;
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(
			await store.recordExecutorProjectionResult(lease, {
				attemptId: intent.attemptId,
			}),
		).toBe(true);
		const [unknown] =
			await sql`select status from platform.session_sandbox_reserves`;
		expect(unknown?.status).toBe("unknown");
		expect(await notReady(reserve)).toBe(false);
		// A competing new Session cannot claim it and takes the cold path.
		const created = await create();
		expect(created).toMatchObject({ outcome: "accepted" });
		expect(created).not.toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		const retiring = await retiringLease(store, sandboxId);
		await cleanSix(store, retiring, sandboxId);
		expect(await store.finishRetirement(retiring)).toBe(false);
		// The original writer's late response is still accepted after takeover.
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: reserve.projection,
			}),
		).toBe(true);
		expect(await store.finishRetirement(retiring)).toBe(false);
		expect(
			await store.recordExecutorProjectionDeleteIntent(retiring, {
				attemptId: "projection-delete-r",
				resource: reserve.projection,
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteResponse(retiring, {
				attemptId: "projection-delete-r",
				response: "acknowledged",
			}),
		).toBe(true);
		expect(await store.finishRetirement(retiring)).toBe(false);
		expect(
			await sql`select released from platform.session_sandbox_resource_charges where sandbox_id = ${sandboxId}`,
		).toEqual([{ released: false }]);
		expect(
			await store.recordExecutorProjectionDeleteObservation(retiring, {
				attemptId: "projection-delete-r",
			}),
		).toBe(true);
		expect(await store.finishRetirement(retiring)).toBe(true);
		expect(
			await sql`select released from platform.session_sandbox_resource_charges where sandbox_id = ${sandboxId}`,
		).toEqual([{ released: true }]);
	});

	it("restores an unknown reserve to preparing only after the projection response settles too", async () => {
		const reserve = await executorPrepared();
		const { store, lease, intent } = reserve;
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(
			await store.recordExecutorProjectionResult(lease, {
				attemptId: intent.attemptId,
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "rejected",
				resource: null,
			}),
		).toBe(true);
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "preparing" }]);
		// A definite rejection is never consumption evidence.
		expect(
			await store.recordExecutorConsumption(lease, {
				attemptId: intent.attemptId,
				podUid: reserve.podUid,
				projectionUid: reserve.projection.uid,
				hostKeyId: intent.hostKeyId,
				runnerEpoch: "runner-epoch-1",
				evidence: await reserveEvidence(reserve),
			}),
		).toBe(false);
		expect(await notReady(reserve)).toBe(false);
	});

	it("hands the original startup facts to the claimed allocation and never retires it as a startup timeout", async () => {
		const reserve = await executorPrepared();
		await consumeAndRemove(reserve);
		expect(await notReady(reserve)).toBe(true);
		const created = await create();
		expect(created).toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		const events = await sql<{ details: Record<string, unknown> }[]>`
			select details from platform.conversation_audit_events
			where conversation_id = ${reserve.sessionId} and details->>'checkpoint' = 'executor-startup'`;
		expect(events).toHaveLength(1);
		expect(events[0]?.details).toMatchObject({
			startupRef: reserve.startupRef,
			deadlineMs: reserve.deadline,
			sandboxId: reserve.sandboxId,
			sessionGeneration: 1,
			resourceFence: 1,
			source: "reserve",
			podUid: reserve.podUid,
			hostKeyId: "host-key-1",
			projectionUid: reserve.projection.uid,
		});
		const [outbox] =
			await sql`select id from platform.outbox_items where scope_id = ${reserve.sessionId} and operation = 'conversation.sandbox.reconcile.v1'`;
		if (!outbox) throw new Error("Expected original Sandbox intent");
		const claim = await sql.begin((tx) =>
			claimSandboxReconciliation(
				tx,
				{
					itemId: outbox.id,
					workerId: "business-worker",
					leaseDurationMs: 30000,
				},
				policy,
				directory,
			),
		);
		if (!claim) throw new Error("Expected business claim");
		expect(claim).toMatchObject({ purpose: "prepare", resourceFence: 1 });
		// The business path reads the original deadline instead of signing a new one.
		expect(
			await sql.begin((tx) =>
				recordSandboxExecutorStartup(
					tx,
					claim,
					reserve.startupRef,
					5000,
					policy,
					directory,
				),
			),
		).toBe(reserve.deadline);
		await sql`update platform.conversation_audit_events set details = jsonb_set(details, '{deadlineMs}', to_jsonb(floor(extract(epoch from clock_timestamp()) * 1000) - 1)) where conversation_id = ${reserve.sessionId} and details->>'checkpoint' = 'executor-startup'`;
		const pod = {
			kind: "Pod" as const,
			name: `sandbox-${reserve.sandboxId}`,
			namespace: config.namespace,
			uid: reserve.podUid,
			resourceVersion: "2",
		};
		expect(
			await sql.begin((tx) =>
				recordSandboxExecutorRetirement(tx, claim, [pod], policy, directory),
			),
		).toBeNull();
		expect(
			await sql`select count(*)::int as count from platform.conversation_audit_events where details->>'checkpoint' = 'executor-startup-retirement'`,
		).toEqual([{ count: 0 }]);
	});

	it("does not claim a ready row whose persisted executor evidence no longer satisfies readiness", async () => {
		const reserve = await executorPrepared();
		await consumeAndRemove(reserve);
		expect(await notReady(reserve)).toBe(true);
		await sql`update platform.session_sandbox_reserves set executor_startup = jsonb_set(executor_startup, '{consumption}', 'null'::jsonb)`;
		const created = await create();
		expect(created).toMatchObject({ outcome: "accepted" });
		expect(created).not.toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "ready" }]);
	});

	it("leaves single-container reserves unaffected by the new column", async () => {
		const reserve = await ready();
		const [row] =
			await sql`select executor_startup from platform.session_sandbox_reserves`;
		expect(row?.executor_startup).toBeNull();
		expect(await create()).toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		expect(
			await sql`select count(*)::int as count from platform.conversation_audit_events where details->>'checkpoint' = 'executor-startup'`,
		).toEqual([{ count: 0 }]);
	});

	async function claimedExecutorReserve() {
		const reserve = await executorPrepared();
		await consumeAndRemove(reserve);
		expect(await notReady(reserve)).toBe(true);
		expect(await create()).toMatchObject({
			result: { conversationId: reserve.sessionId },
		});
		const [row] =
			await sql`select profile_digest from platform.session_sandbox_reserves`;
		if (!row) throw new Error("Expected claimed reserve");
		const promotion = {
			sandboxId: reserve.sandboxId,
			sessionId: reserve.sessionId,
			agentId: "agent",
			principal: { kind: "user" as const, id: "user-a" },
			channelId: "web",
			generation: 1,
			resourceFence: 1,
			profileDigest: row.profile_digest as string,
			bindingDigest,
			layoutDigest: "e".repeat(64),
			podUid: reserve.podUid,
			podResourceVersion: "9",
			pvcUid: `PersistentVolumeClaim-uid-${reserve.sandboxId}`,
			hostKeyId: "host-key-1",
			runnerEpoch: "runner-epoch-1",
			evidence: await claimedEvidence(reserve),
		};
		return { reserve, promotion };
	}
	async function claimedEvidence(
		reserve: Prepared,
		overrides: Record<string, unknown> = {},
	) {
		const now = await dbNow();
		return {
			scope: {
				phase: "claimed" as const,
				claimRef: `claim:${reserve.sandboxId}:${reserve.sessionId}`,
				allocationRef: `allocation:${reserve.sandboxId}:${reserve.sessionId}:1:1`,
			},
			podUid: reserve.podUid,
			hostKeyId: "host-key-1",
			runnerEpoch: "runner-epoch-1",
			generation: 1,
			resourceFence: 1,
			issuedAtMs: now,
			observedAtMs: now,
			expiresAtMs: now + 20000,
			...overrides,
		};
	}

	it("rejects a promotion without valid, current claimed instance evidence", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		const { evidence: _evidence, ...withoutEvidence } = promotion;
		expect(
			await reserve.store.recordExecutorPromotion(
				withoutEvidence as unknown as typeof promotion,
			),
		).toBeNull();
		const [claimed] = await sql<{ claimed_ms: number }[]>`
			select floor(extract(epoch from claimed_at) * 1000)::float8 as claimed_ms
			from platform.session_sandbox_reserves`;
		const now = await dbNow();
		for (const evidence of [
			await claimedEvidence(reserve, { expiresAtMs: now - 1 }),
			await claimedEvidence(reserve, {
				issuedAtMs: (claimed?.claimed_ms ?? now) - 1000,
				observedAtMs: (claimed?.claimed_ms ?? now) - 1000,
			}),
			await claimedEvidence(reserve, { expiresAtMs: now + 31000 }),
			await claimedEvidence(reserve, { observedAtMs: now + 60000 }),
			await claimedEvidence(reserve, {
				scope: { ...promotion.evidence.scope, claimRef: "claim:other" },
			}),
			await claimedEvidence(reserve, {
				scope: {
					...promotion.evidence.scope,
					allocationRef: `allocation:${reserve.sandboxId}:${reserve.sessionId}:1:2`,
				},
			}),
			await reserveEvidence(reserve),
			await claimedEvidence(reserve, { podUid: "other-pod" }),
			await claimedEvidence(reserve, { runnerEpoch: "runner-epoch-2" }),
			await claimedEvidence(reserve, { resourceFence: 2 }),
		])
			expect(
				await reserve.store.recordExecutorPromotion({
					...promotion,
					evidence: evidence as typeof promotion.evidence,
				}),
			).toBeNull();
		expect(
			await sql`select count(*)::int as count from platform.session_sandbox_executor_promotions`,
		).toEqual([{ count: 0 }]);
		expect(
			await reserve.store.recordExecutorPromotion(promotion),
		).not.toBeNull();
	});

	it("checks the evidence lifetime with the database clock after the allocation lock", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		const now = await dbNow();
		const evidence = await claimedEvidence(reserve, {
			expiresAtMs: now + 1500,
		});
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let locked: () => void = () => {};
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const holder = sql.begin(async (tx) => {
			await tx`select sandbox_id from platform.session_sandbox_allocations where sandbox_id = ${reserve.sandboxId} for update`;
			locked();
			await held;
		});
		await lockTaken;
		const pending = reserve.store.recordExecutorPromotion({
			...promotion,
			evidence,
		});
		await new Promise((resolve) => setTimeout(resolve, 2500));
		release();
		await holder;
		expect(await pending).toBeNull();
	});

	it("never promotes the original reserve instance under an advanced fence", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		await sql`update platform.session_sandbox_allocations set resource_fence = 2 where sandbox_id = ${reserve.sandboxId}`;
		expect(
			await reserve.store.recordExecutorPromotion({
				...promotion,
				resourceFence: 2,
				evidence: await claimedEvidence(reserve, {
					resourceFence: 2,
					scope: {
						...promotion.evidence.scope,
						allocationRef: `allocation:${reserve.sandboxId}:${reserve.sessionId}:1:2`,
					},
				}),
			}),
		).toBeNull();
		expect(
			await sql`select count(*)::int as count from platform.session_sandbox_executor_promotions`,
		).toEqual([{ count: 0 }]);
	});

	it("refuses same-fence replacement Pod or runner epoch evidence for promotion", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		for (const change of [
			{ podUid: "replacement-pod" },
			{ runnerEpoch: "runner-epoch-2" },
			{ hostKeyId: "host-key-2" },
		])
			expect(
				await reserve.store.recordExecutorPromotion({
					...promotion,
					...change,
					evidence: await claimedEvidence(reserve, change),
				}),
			).toBeNull();
	});

	it("checks reserve-scope evidence for consumption and ready", async () => {
		const reserve = await executorPrepared();
		const { store, lease, intent, projection, podUid } = reserve;
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: projection,
			}),
		).toBe(true);
		const consumption = {
			attemptId: intent.attemptId,
			podUid,
			projectionUid: projection.uid,
			hostKeyId: intent.hostKeyId,
			runnerEpoch: "runner-epoch-1",
		};
		const now = await dbNow();
		for (const evidence of [
			await reserveEvidence(reserve, lease, { expiresAtMs: now - 1 }),
			await reserveEvidence(reserve, lease, {
				scope: {
					phase: "reserve",
					reserveRef: `reserve:${reserve.sandboxId}`,
					reserveDeliveryFence: lease.deliveryFence - 1,
				},
			}),
			await reserveEvidence(reserve, lease, {
				scope: {
					phase: "reserve",
					reserveRef: "reserve:other",
					reserveDeliveryFence: lease.deliveryFence,
				},
			}),
			await reserveEvidence(reserve, lease, { runnerEpoch: "runner-epoch-2" }),
			await reserveEvidence(reserve, lease, { podUid: "other-pod" }),
		])
			expect(
				await store.recordExecutorConsumption(lease, {
					...consumption,
					evidence: evidence as Awaited<ReturnType<typeof reserveEvidence>>,
				}),
			).toBe(false);
		expect(
			await store.recordExecutorConsumption(lease, {
				...consumption,
				evidence: await reserveEvidence(reserve),
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteIntent(lease, {
				attemptId: "projection-delete-1",
				resource: projection,
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteResponse(lease, {
				attemptId: "projection-delete-1",
				response: "absent",
			}),
		).toBe(true);
		const ready = (instanceEvidence?: unknown) =>
			store.markReady(lease, {
				bootstrapReady: true,
				businessStateAbsent: true,
				...(instanceEvidence
					? {
							instanceEvidence: instanceEvidence as Awaited<
								ReturnType<typeof reserveEvidence>
							>,
						}
					: {}),
			});
		expect(await ready()).toBe(false);
		expect(
			await ready(
				await reserveEvidence(reserve, lease, {
					expiresAtMs: (await dbNow()) - 1,
				}),
			),
		).toBe(false);
		expect(
			await ready(
				await reserveEvidence(reserve, lease, { hostKeyId: "host-key-2" }),
			),
		).toBe(false);
		expect(await ready(await reserveEvidence(reserve))).toBe(true);
	});

	/** Holds a SHARE lock on `table` until `statement` is observed waiting on it, then past `untilMs`. */
	async function blockFinalWrite<T>(
		table: string,
		statement: string,
		untilMs: number,
		write: () => Promise<T>,
	): Promise<T> {
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let locked: () => void = () => {};
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const holder = sql.begin(async (tx) => {
			await tx.unsafe(`lock table ${table} in share mode`);
			locked();
			await held;
		});
		await lockTaken;
		const pending = write();
		try {
			let waiting = false;
			for (let attempt = 0; attempt < 200 && !waiting; attempt++) {
				const rows = await sql`
					select pid from pg_stat_activity
					where datname = current_database()
						and cardinality(pg_blocking_pids(pid)) > 0
						and query ilike ${`%${statement}%`}`;
				waiting = rows.length === 1;
				if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
			}
			expect(waiting).toBe(true);
			while ((await dbNow()) <= untilMs)
				await new Promise((resolve) => setTimeout(resolve, 100));
		} finally {
			release();
		}
		await holder;
		return pending;
	}

	it("commits neither a Pod intent nor a V2 permit when the final grant waits past its database deadline (#4248 B3b)", async () => {
		const store = reserves();
		const sandboxId = await store.prepare("agent");
		const lease = await store.claimLease({
			sandboxId: sandboxId!,
			workerId: "expired-pod-grant",
			leaseDurationMs: 30000,
		});
		if (!lease) throw new Error("Missing lease");
		const started = await store.transitionExecutorReserveInstanceV2(lease, {
			kind: "prepare",
			bindingDigest,
			configurationVersion: "v4",
			timeoutMs: 1500,
			approval: {
				schemaVersion: 2,
				imageDigest: `registry.test/codex@${imageDigest}`,
				verificationRef: "approved-v2",
			},
		});
		if (!started) throw new Error("Missing startup");
		const pending = await blockFinalWrite(
			"platform.session_sandbox_reserves",
			"set executor_startup=",
			started.state.expiresAt,
			() =>
				store.transitionExecutorReserveInstanceV2(
					lease,
					{
						kind: "pod-create",
						attemptId: started.state.attemptId,
						revision: started.state.revision,
					},
					{
						attemptId: "pod-intent",
						operation: "create",
						kind: "Pod",
						name: `sandbox-${sandboxId}`,
						status: "pending",
						resource: null,
						absent: false,
					},
				),
		);
		expect(pending).toBeNull();
		expect((await store.inspect(sandboxId!))?.operations).toEqual([]);
		expect(
			(await store.inspect(sandboxId!))?.executorStartup?.instance,
		).toEqual(started.state);
	});

	it("refuses a promotion whose evidence expires while the final INSERT waits", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		const evidence = await claimedEvidence(reserve, {
			expiresAtMs: (await dbNow()) + 1500,
		});
		expect(
			await blockFinalWrite(
				"platform.session_sandbox_executor_promotions",
				"insert into platform.session_sandbox_executor_promotions",
				evidence.expiresAtMs,
				() => reserve.store.recordExecutorPromotion({ ...promotion, evidence }),
			),
		).toBeNull();
		expect(
			await sql`select count(*)::int as count from platform.session_sandbox_executor_promotions`,
		).toEqual([{ count: 0 }]);
	});

	it("refuses consumption and ready whose evidence expires while the final UPDATE waits", async () => {
		const reserve = await executorPrepared();
		const { store, lease, intent, projection, podUid } = reserve;
		expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(
			true,
		);
		expect(
			await store.recordExecutorProjectionCreateResponse(lease, {
				attemptId: intent.attemptId,
				response: "created",
				resource: projection,
			}),
		).toBe(true);
		const consumption = {
			attemptId: intent.attemptId,
			podUid,
			projectionUid: projection.uid,
			hostKeyId: intent.hostKeyId,
			runnerEpoch: "runner-epoch-1",
		};
		const late = await reserveEvidence(reserve, lease, {
			expiresAtMs: (await dbNow()) + 1500,
		});
		expect(
			await blockFinalWrite(
				"platform.session_sandbox_reserves",
				"update platform.session_sandbox_reserves set executor_startup",
				late.expiresAtMs,
				() =>
					store.recordExecutorConsumption(lease, {
						...consumption,
						evidence: late,
					}),
			),
		).toBe(false);
		expect(
			await sql`select executor_startup->'consumption' as consumption from platform.session_sandbox_reserves`,
		).toEqual([{ consumption: null }]);
		expect(
			await store.recordExecutorConsumption(lease, {
				...consumption,
				evidence: await reserveEvidence(reserve),
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteIntent(lease, {
				attemptId: "projection-delete-1",
				resource: projection,
			}),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionDeleteResponse(lease, {
				attemptId: "projection-delete-1",
				response: "absent",
			}),
		).toBe(true);
		const readyEvidence = await reserveEvidence(reserve, lease, {
			expiresAtMs: (await dbNow()) + 1500,
		});
		expect(
			await blockFinalWrite(
				"platform.session_sandbox_reserves",
				"set status = 'ready'",
				readyEvidence.expiresAtMs,
				() =>
					store.markReady(lease, {
						bootstrapReady: true,
						businessStateAbsent: true,
						instanceEvidence: readyEvidence,
					}),
			),
		).toBe(false);
		expect(
			await sql`select status from platform.session_sandbox_reserves`,
		).toEqual([{ status: "preparing" }]);
		expect(await notReady(reserve)).toBe(true);
	});

	it("keeps an unresolved projection create counted against concurrent creates after retirement", async () => {
		const store = reserves({ ...config, maximumConcurrentCreates: 1 });
		const reserve = await executorPrepared(store);
		expect(
			await store.recordExecutorProjectionIntent(reserve.lease, reserve.intent),
		).toBe(true);
		expect(
			await store.recordExecutorProjectionResult(reserve.lease, {
				attemptId: reserve.intent.attemptId,
			}),
		).toBe(true);
		expect(await store.retire(reserve.sandboxId)).toBe(true);
		expect(await store.prepare("agent")).toBeNull();
		const retiring = await store.claimLease({
			sandboxId: reserve.sandboxId,
			workerId: "worker-retire",
			leaseDurationMs: 30000,
		});
		if (!retiring) throw new Error("Expected retiring lease");
		// The original writer's late response settles the projection write and frees the slot.
		expect(
			await store.recordExecutorProjectionCreateResponse(reserve.lease, {
				attemptId: reserve.intent.attemptId,
				response: "rejected",
				resource: null,
			}),
		).toBe(true);
		expect(await store.prepare("agent")).toBeTypeOf("string");
	});

	it("binds one promotion receipt to the claimed allocation and its original instance", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		for (const change of [
			{ sessionId: "other-conversation" },
			{ principal: { kind: "user" as const, id: "user-b" } },
			{ principal: { kind: "application" as const, id: "user-a" } },
			{ agentId: "other-agent" },
			{ channelId: "api" },
			{ generation: 2 },
			{ resourceFence: 2 },
			{ podUid: "replacement-pod" },
			{ hostKeyId: "host-key-2" },
			{ runnerEpoch: "runner-epoch-2" },
			{ pvcUid: "other-pvc" },
			{ profileDigest: "f".repeat(64) },
			{ bindingDigest: "d".repeat(64) },
		])
			expect(
				await reserve.store.recordExecutorPromotion({
					...promotion,
					...change,
				}),
			).toBeNull();
		const receipt = await reserve.store.recordExecutorPromotion(promotion);
		expect(receipt).toMatchObject({
			receiptId: expect.any(String),
			receiptDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(await reserve.store.recordExecutorPromotion(promotion)).toEqual(
			receipt,
		);
		// The same generation/fence never accepts a second, different receipt.
		expect(
			await reserve.store.recordExecutorPromotion({
				...promotion,
				podResourceVersion: "10",
			}),
		).toBeNull();
		await sql`update platform.session_sandbox_allocations set resource_fence = 2 where sandbox_id = ${reserve.sandboxId}`;
		expect(await reserve.store.recordExecutorPromotion(promotion)).toBeNull();
		expect(
			await sql`select count(*)::int as count from platform.session_sandbox_executor_promotions`,
		).toEqual([{ count: 1 }]);
	});

	it("refuses a promotion receipt for a cold allocation of another user", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		const other = await create(execution(), "user-b", "web", "other-user");
		if (other.outcome !== "accepted") throw new Error("Expected cold Session");
		const [allocation] =
			await sql`select sandbox_id from platform.session_sandbox_allocations where conversation_id = ${other.result.conversationId}`;
		expect(
			await reserve.store.recordExecutorPromotion({
				...promotion,
				sandboxId: allocation?.sandbox_id,
				sessionId: other.result.conversationId,
				principal: { kind: "user", id: "user-b" },
			}),
		).toBeNull();
	});

	it("keeps a claimed executor reserve out of business ready until its promotion receipt commits", async () => {
		const { reserve, promotion } = await claimedExecutorReserve();
		const [outbox] =
			await sql`select id from platform.outbox_items where scope_id = ${reserve.sessionId} and operation = 'conversation.sandbox.reconcile.v1'`;
		if (!outbox) throw new Error("Expected original Sandbox intent");
		const claim = await sql.begin((tx) =>
			claimSandboxReconciliation(
				tx,
				{
					itemId: outbox.id,
					workerId: "business-worker",
					leaseDurationMs: 30000,
				},
				policy,
				directory,
			),
		);
		if (!claim?.previousObservation)
			throw new Error("Expected adopted resources");
		const resources = claim.previousObservation.resources;
		const record = (
			observation: Parameters<typeof recordSandboxObservation>[2],
		) =>
			sql.begin((tx) =>
				recordSandboxObservation(tx, claim, observation, policy, directory),
			);
		expect(
			await record({ status: "ready", executorDrainRequired: true, resources }),
		).toBe("stale");
		expect(await record({ status: "ready", resources })).toBe("stale");
		expect(
			await reserve.store.recordExecutorPromotion(promotion),
		).not.toBeNull();
		expect(
			await record({ status: "ready", executorDrainRequired: true, resources }),
		).toBe("committed");
	});
});

it("persists reserve V2 startup before Pod writes and reads the same immutable facts after Worker restart (#4248 B3b)", async () => {
	const store = reserves();
	const sandboxId = await store.prepare("agent");
	if (!sandboxId) throw new Error("Missing reserve");
	const lease = await store.claimLease({
		sandboxId,
		workerId: "worker-v2",
		leaseDurationMs: 30000,
	});
	if (!lease) throw new Error("Missing lease");
	const mutation = {
		kind: "prepare" as const,
		bindingDigest: "c".repeat(64),
		configurationVersion: "config-v4",
		timeoutMs: 60000,
		approval: {
			schemaVersion: 2 as const,
			imageDigest: `registry.test/codex@${imageDigest}`,
			verificationRef: "verified-consumer-v2",
		},
	};
	const first = await store.transitionExecutorReserveInstanceV2(
		lease,
		mutation,
	);
	expect(first?.state.phase).toBe("prepared");
	expect(first?.state.startupRef).toMatch(/^executor-v2-/);
	const replay = await store.transitionExecutorReserveInstanceV2(lease, {
		...mutation,
		timeoutMs: 1000,
	});
	expect(replay?.state).toEqual(first?.state);
	expect(replay?.permit).toBe(false);
	const restarted = await store.inspect(sandboxId);
	expect(restarted?.executorStartup).toMatchObject({
		startupRef: first!.state.startupRef,
		deadlineMs: first!.state.expiresAt,
		instance: first!.state,
	});
	expect(
		await store.transitionExecutorReserveInstanceV2(
			{ ...lease, deliveryFence: lease.deliveryFence + 1 },
			mutation,
		),
	).toBeNull();
	expect(
		await store.transitionExecutorReserveInstanceV2(lease, {
			...mutation,
			bindingDigest: "d".repeat(64),
		}),
	).toBeNull();
	expect((await store.inspect(sandboxId))?.operations).toEqual([]);
});

it("binds the V2 projection response to the original Pod attempt, and includes it in rollback inventory (#4248 B3b)", async () => {
	const store = reserves();
	const sandboxId = await store.prepare("agent");
	const lease = await store.claimLease({
		sandboxId: sandboxId!,
		workerId: "v2-publication",
		leaseDurationMs: 30000,
	});
	if (!lease) throw new Error("Missing lease");
	const first = await store.transitionExecutorReserveInstanceV2(lease, {
		kind: "prepare",
		bindingDigest: "c".repeat(64),
		configurationVersion: "v4",
		timeoutMs: 60000,
		approval: {
			schemaVersion: 2,
			imageDigest: `registry.test/codex@${imageDigest}`,
			verificationRef: "approved-v2",
		},
	});
	if (!first) throw new Error("Missing startup");
	expect(
		await store.transitionExecutorReserveInstanceV2(lease, {
			kind: "pod-create",
			attemptId: first.state.attemptId,
			revision: first.state.revision,
		}),
	).toBeNull();
	const identities = [];
	let state = first.state;
	for (const kind of ["Service", "Pod"] as const) {
		const resource = {
			kind,
			name: `sandbox-${sandboxId}`,
			namespace: config.namespace,
			uid: `${kind}-original`,
			resourceVersion: "1",
		};
		const operation = {
			attemptId: `create-${kind}`,
			operation: "create" as const,
			kind,
			name: resource.name,
			status: "pending" as const,
			resource: null,
			absent: false,
		};
		if (kind === "Pod") {
			const pending = await store.transitionExecutorReserveInstanceV2(
				lease,
				{
					kind: "pod-create",
					attemptId: state.attemptId,
					revision: state.revision,
				},
				operation,
			);
			expect(pending?.permit).toBe(true);
			state = pending!.state;
		} else expect(await store.recordIntent(lease, operation)).toBe(true);
		expect(
			await store.recordCreateResponse(lease, {
				attemptId: `create-${kind}`,
				response: "created",
				resource,
			}),
		).toBe(true);
		identities.push(resource);
	}
	const bound = await store.transitionExecutorReserveInstanceV2(lease, {
		kind: "bind",
		attemptId: state.attemptId,
		revision: state.revision,
		podUid: "Pod-original",
		resources: identities,
	});
	if (!bound) throw new Error("Missing bind");
	state = bound.state;
	const hostPublicKey = Buffer.from("public-host").toString("base64url");
	const intent = {
		attemptId: state.attemptId,
		podUid: "Pod-original",
		hostKeyId: createHash("sha256").update(hostPublicKey).digest("hex"),
		hostPublicKey,
		bindingDigest: state.bindingDigest,
		instanceDelivery: {
			runnerPublicKey: Buffer.from("public-runner").toString("base64url"),
			identityDigest: "d".repeat(64),
		},
	};
	expect(
		await store.recordExecutorProjectionIntent(lease, {
			...intent,
			attemptId: "different-attempt",
		}),
	).toBe(false);
	expect(await store.recordExecutorProjectionIntent(lease, intent)).toBe(true);
	const projection = {
		kind: "Secret" as const,
		name: state.startupRef,
		namespace: config.namespace,
		uid: "original-projection",
		resourceVersion: "1",
	};
	expect(
		await store.recordExecutorProjectionCreateResponse(lease, {
			attemptId: intent.attemptId,
			response: "created",
			resource: projection,
		}),
	).toBe(true);
	expect(
		(await store.inspect(sandboxId!))?.executorStartup?.instance,
	).toMatchObject({ phase: "published", projection });
	const rollbackModule: string = "./executor-instance-rollback-preflight.mjs";
	const { readExecutorInstanceRollbackV2 } = await import(rollbackModule);
	expect(
		await readExecutorInstanceRollbackV2(sql, config.namespace, 1),
	).toMatchObject({ compatible: false, instances: 1, active: 1 });
});
