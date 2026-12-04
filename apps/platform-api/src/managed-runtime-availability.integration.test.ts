import { createHash } from "node:crypto";
import {
	AgentApiStateResponseV1Schema,
	TaskAcceptedV1Schema,
} from "@agent-infra/contracts/pilot";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	migratePlatformDatabase,
	PostgresConversationDispatchStoreV1,
} from "@agent-infra/platform-store";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { browserConformanceCapability } from "../../../packages/agent-runtime/src/browser-conformance.test-support.ts";
import { agentConfigurationConformanceRecordV1 } from "../../../packages/platform-core/src/agent-configuration.conformance.ts";
import {
	createWorkloadReconciliationV1,
	type WorkloadObservationV1,
} from "../../../packages/platform-core/src/workload-reconciliation.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.ts";
import { markSessionSandboxReadyFixture } from "../../../packages/platform-store/src/session-sandbox.fixture.ts";
import { openPostgresWorkloadReconciliationStoreV1 } from "../../../packages/platform-store/src/workload-reconciliation.ts";
import { workloadDesiredFixture } from "../../platform-worker/src/kubernetes.fixture.ts";
import { createPlatformApp } from "./app.ts";
import { assemblePlatformApi, type PlatformApiAssembly } from "./assembly.ts";
import { createDeploymentIdentityScope } from "./deployment-identity.ts";
import { createDeploymentPresentation } from "./deployment-presentation.ts";
import type { IdentityAdapter } from "./http/identity.ts";

const agentId = "managed-availability";
const material = `papi_${"M".repeat(43)}`;
const baseDeployment = workloadDesiredFixture(1, agentId, "internal-only");
const browser = {
	...browserConformanceCapability,
	provenance: {
		...browserConformanceCapability.provenance,
		imageDigest: baseDeployment.imageDigest,
	},
	conformance: {
		...browserConformanceCapability.conformance,
		manifestDigest: baseDeployment.imageDigest,
	},
};
const runtimeManifest = {
	...baseDeployment.runtimeManifest,
	capabilities: {
		browser: {
			schemaVersion: browser.schemaVersion,
			capabilityVersion: browser.capabilityVersion,
			operations: browser.operations,
			policy: browser.policy,
		},
	},
};
const deployment = validateAgentWorkloadDesiredV1({
	...baseDeployment,
	runtimeManifest,
	registryAdmission: { ...baseDeployment.registryAdmission, runtimeManifest },
});
const configuration = {
	...agentConfigurationConformanceRecordV1,
	agentId,
	revision: 1,
	modelConfiguration: null,
	environment: [],
	source: {
		kind: "custom" as const,
		interactionMode: "platform-adapter" as const,
		admissionRevision: "admission-1",
		connectionEnabled: false,
		imageDigest: deployment.imageDigest,
	},
};
let database: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
let assembly: PlatformApiAssembly;
let app: ReturnType<typeof createPlatformApp>;
let store: ReturnType<typeof openPostgresWorkloadReconciliationStoreV1>;
let dispatch: PostgresConversationDispatchStoreV1;
let worker: ReturnType<typeof createWorkloadReconciliationV1>;
let health: WorkloadObservationV1;
let podUid: string | undefined;

beforeAll(async () => {
	database = await startPostgresTestDatabase("managed-runtime-availability");
	await migratePlatformDatabase(database);
	sql = postgres(database.databaseUrl, { onnotice: () => {} });
	store = openPostgresWorkloadReconciliationStoreV1({
		...database,
		monitorDelayMs: 0,
		retryDelayMs: 0,
	});
	dispatch = new PostgresConversationDispatchStoreV1(database);
	worker = createWorkloadReconciliationV1({
		store: {
			runNext: (workerId, step) =>
				store.runNext(workerId, async (input) => {
					const next = await step(input);
					return next.phase === "ready" && health === "healthy" && podUid
						? { ...next, registeredPodUid: podUid }
						: next;
				}),
		},
		runtime: {
			preflight: async ({ configuration }) => ({
				configuration,
				deployment,
				executionCapacity: {
					schemaVersion: 1,
					imageDigest: deployment.imageDigest,
					resourceProfileRef: deployment.resourceProfileRef,
					resourceConfigurationHash: "a".repeat(64),
					maximumConcurrentExecutions: 2,
					conformanceEvidenceHash: "b".repeat(64),
				},
			}),
			apply: async () => ({ uid: "workload-uid", generation: 1 }),
			observe: async () => health,
			closeRoute: async () => {},
			promote: async () => {},
			capabilities: async () => ({ browser }),
			activateSecrets: async () => "active",
			discardUnactivatedSecrets: async () => true,
			cleanup: async () => true,
		},
	});
	const unused = async (): Promise<never> => {
		throw new Error("Unused admission dependency");
	};
	const identity: IdentityAdapter = {
		resolve: async (request) =>
			request.headers.get("Cookie") === "session=administrator"
				? {
						schemaVersion: 1,
						userId: "admin",
						displayName: "Administrator",
						accountStatus: "active",
						organizationIds: [],
						roles: ["system_admin"],
						authorizationRevision: "admin-1",
					}
				: null,
		resolveUser: async (userId: string) => ({
			schemaVersion: 1,
			userId,
			accountStatus: "active",
			organizationIds: [],
			authorizationRevision: "user-1",
		}),
		hydrateUsers: async (ids) =>
			ids.map((userId) => ({
				userId,
				displayName: userId,
				roles: ["employee"],
			})),
	};
	const identityScope = createDeploymentIdentityScope(identity);
	assembly = assemblePlatformApi({
		...database,
		taskAdmissionPolicy: {
			maximumWaitingTasksPerAgent: 5,
			waitingTimeoutMs: 60000,
		},
		identity,
		requestScope: identityScope.requestScope,
		admissions: {
			authorizationAdmission: { authorize: unused },
			imageAdmission: { admitImage: unused },
			modelAdmission: { admitModels: unused },
			secretAdmission: { admitSecrets: unused },
			channelAdmission: { admitChannels: unused },
		},
		allocateApplicationIds: unused,
		prepareApplicationSecrets: unused,
		prepareConfigurationSecrets: unused,
		presentAgent: {
			create: ({ configurationQuery }) =>
				createDeploymentPresentation({
					identityScope,
					configurationQuery,
					resourceProfile: {
						profileId: "small",
						displayName: "Small",
						estimatedResources: {
							cpuMillicores: 100,
							memoryMiB: 128,
							storageGiB: 1,
						},
					},
					imageRepository: "registry.example.test/agents",
				}),
		},
	});
	app = createPlatformApp(assembly.dependencies);
}, 120000);

afterAll(async () => {
	await dispatch?.close();
	await store?.close();
	await assembly?.close();
	await sql?.end();
	await database?.stop();
});

beforeEach(async () => {
	health = "healthy";
	podUid = "managed-pod-uid";
	await sql`truncate platform.agents, platform.conversations, platform.platform_applications, platform.platform_api_credentials, platform.relay_key_subjects, platform.outbox_items, platform.idempotency_records, platform.audit_events, platform.persisted_events cascade`;
	await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${agentId},1,'auth-1')`;
	await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values (${agentId},1,${deployment.imageDigest},${sql.json(configuration as unknown as postgres.JSONValue)},now())`;
	await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,workload_revision,fence)
		values('application-managed',${agentId},'owner','Managed availability','Registration scenario','creating','trace','request',now(),1,1,'running',1,1)`;
	await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values(${agentId},'owner',now())`;
	await sql`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,trace_id,request_id)
		values('deploy','agent',${agentId},'agent.workload.reconcile.v1',${sql.json({ schemaVersion: 1, agentId, revision: 1, workloadRevision: 1, fence: 1, desiredState: "running" })},'trace','request')`;
	await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision) values('client','Integration client','owner','app-1')`;
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${agentId},'application','client')`;
	await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision)
		values(${agentId},'application','client','manage','manage-1'),(${agentId},'application','client','use','use-1')`;
	await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes)
		values('client-credential','application','client',${createHash("sha256").update(material).digest("hex")},'["agent:manage","agent:read","agent:use"]'::jsonb)`;
	await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('agent-default',${agentId},1,1)`;
	await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('agent-default',${agentId},1,'key',${sql.json({ schemaVersion: 1, purpose: "agent-default", subjectId: agentId, keyId: "key", keyVersion: 1 })})`;
	for (let step = 0; step < 7; step++)
		await expect(
			worker.tick("worker"),
			`deployment step ${step}`,
		).resolves.toBe("advanced");
	expect(await registration()).toHaveLength(1);
	expect(await publicState()).toMatchObject({
		agentId,
		status: "available",
		serviceAvailability: "ready",
	});
});

function registration() {
	return sql`select registration from platform.runtime_target_registrations where agent_id=${agentId} and source='managed'`;
}
function request(path: string, body?: object, administrator = false) {
	return app.request(path, {
		method: body ? "POST" : "GET",
		headers: {
			...(administrator
				? { Cookie: "session=administrator" }
				: { Authorization: `Bearer ${material}` }),
			"Content-Type": "application/json",
			"Idempotency-Key": crypto.randomUUID(),
		},
		...(body && { body: JSON.stringify(body) }),
	});
}
async function publicState(targetAgentId = agentId) {
	const response = await request(`/api/v2/agents/${targetAgentId}/state`);
	expect(response.status).toBe(200);
	return AgentApiStateResponseV1Schema.parse(await response.json());
}
function submit() {
	return request(`/api/v1/agents/${agentId}/tasks`, {
		schemaVersion: 1,
		text: "integration task",
	});
}
async function accepted() {
	const response = await submit();
	const body = await response.json();
	expect(response.status, JSON.stringify(body)).toBe(202);
	return TaskAcceptedV1Schema.parse(body);
}
function claim(executionId: string) {
	return dispatch.claim({
		schemaVersion: 1,
		itemId: `conversation:turn:${executionId}`,
		workerId: "dispatch-worker",
		leaseDurationMs: 30000,
	});
}
function deliveries() {
	return sql`select e.execution_id, e.status, e.managed_runtime_target, o.status as outbox, o.lease_owner
		from platform.conversation_executions e join platform.outbox_items o on o.id='conversation:turn:' || e.execution_id
		where e.agent_id=${agentId} order by e.execution_id`;
}

async function expectDispatchHeld() {
	const task = await accepted();
	await markSessionSandboxReadyFixture(sql, task.conversationId);
	const decision = await claim(task.executionId);
	if (decision.outcome === "claimed") {
		expect(
			await dispatch.prepareRuntimeDispatch({
				claim: decision.claim,
				leaseDurationMs: 30_000,
			}),
		).toBe("capacity_unavailable");
	} else {
		expect(decision.outcome).toBe("busy");
	}
	expect(await deliveries()).toMatchObject([
		{
			execution_id: task.executionId,
			status: "waiting",
			managed_runtime_target: null,
		},
	]);
}

it("keeps the registered Agent ready while another Agent awaits registration", async () => {
	const pendingAgentId = "managed-pending";
	await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${pendingAgentId},1,'auth-1')`;
	await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,workload_revision,fence,service_availability)
		select 'application-pending',${pendingAgentId},applicant_id,'Pending availability',description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,workload_revision,fence,service_availability
		from platform.agent_applications where agent_id=${agentId}`;
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${pendingAgentId},'application','client')`;
	await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision)
		values(${pendingAgentId},'application','client','use','use-1')`;
	await sql`insert into platform.workload_reconciliations(agent_id,revision,state)
		select ${pendingAgentId},revision,state || jsonb_build_object('agentId',${pendingAgentId}::text)
		from platform.workload_reconciliations where agent_id=${agentId}`;

	expect(await publicState(pendingAgentId)).toMatchObject({
		agentId: pendingAgentId,
		status: "available",
		serviceAvailability: "updating",
	});
	expect(await publicState()).toMatchObject({
		agentId,
		status: "available",
		serviceAvailability: "ready",
	});

	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${agentId},'user','admin')`;
	const expected = {
		agentId,
		serviceAvailability: "ready",
		capabilities: { browser },
	};
	const list = await request("/api/v2/agents", undefined, true);
	const detail = await request(`/api/v2/agents/${agentId}`, undefined, true);
	expect({ status: list.status, body: await list.json() }).toMatchObject({
		status: 200,
		body: { items: [expected] },
	});
	expect({ status: detail.status, body: await detail.json() }).toMatchObject({
		status: 200,
		body: expected,
	});

	const task = await accepted();
	await markSessionSandboxReadyFixture(sql, task.conversationId);
	expect(await claim(task.executionId)).toMatchObject({ outcome: "claimed" });
});

it.each(["stop", "disable"] as const)(
	"projects %s and rejects new Tasks without enqueueing a delivery",
	async (command) => {
		const prior = await accepted();
		const response =
			command === "stop"
				? await request(`/api/v2/agents/${agentId}/commands`, {
						schemaVersion: 1,
						command,
					})
				: await request(
						`/api/v2/agents/${agentId}/lifecycle`,
						{ schemaVersion: 1, command },
						true,
					);
		expect(response.status, await response.text()).toBe(202);
		expect(await publicState()).toMatchObject({
			agentId,
			status: command === "stop" ? "stopped" : "disabled",
			serviceAvailability: null,
		});
		const rejected = await submit();
		expect(rejected.status).toBe(503);
		expect(await claim(prior.executionId)).toMatchObject({ outcome: "failed" });
		expect(await deliveries()).toEqual([
			{
				execution_id: prior.executionId,
				status: "failed",
				managed_runtime_target: null,
				outbox: "failed",
				lease_owner: null,
			},
		]);
		expect(await worker.tick("worker")).toBe("advanced");
		expect(await registration()).toHaveLength(0);
	},
);

it("withdraws a drifted registration, shows updating and holds new Tasks for dispatch", async () => {
	health = "drifted";
	expect(await worker.tick("worker")).toBe("advanced");
	expect(await registration()).toHaveLength(0);
	expect(await publicState()).toMatchObject({
		agentId,
		status: "available",
		serviceAvailability: "updating",
	});
	const task = await accepted();
	await markSessionSandboxReadyFixture(sql, task.conversationId);
	expect(await claim(task.executionId)).toMatchObject({ outcome: "busy" });
	expect(await deliveries()).toEqual([
		{
			execution_id: task.executionId,
			status: "waiting",
			managed_runtime_target: null,
			outbox: "pending",
			lease_owner: null,
		},
	]);
});

it("holds dispatch and reports updating when a ready monitor loses the verified Pod identity", async () => {
	podUid = undefined;
	expect(await worker.tick("worker")).toBe("advanced");
	expect(await registration()).toHaveLength(0);
	await expectDispatchHeld();
	expect(await publicState()).toMatchObject({
		agentId,
		status: "available",
		serviceAvailability: "updating",
	});
	podUid = "replacement-pod-uid";
	expect(await worker.tick("worker")).toBe("advanced");
	expect(await registration()).toMatchObject([{ registration: { podUid } }]);
	expect(await publicState()).toMatchObject({
		agentId,
		status: "available",
		serviceAvailability: "ready",
	});
});

it("shows Browser availability in the Agent list and detail when registration changes", async () => {
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${agentId},'user','admin')`;
	async function expectAvailability(value: "ready" | "updating") {
		const list = await request("/api/v2/agents", undefined, true);
		const detail = await request(`/api/v2/agents/${agentId}`, undefined, true);
		const expected = {
			agentId,
			serviceAvailability: value,
			capabilities: {
				browser:
					value === "ready"
						? browser
						: {
								status: "unavailable",
								errorCode: "BROWSER_CAPABILITY_UNAVAILABLE",
								retryable: true,
							},
			},
		};
		expect({ status: list.status, body: await list.json() }).toMatchObject({
			status: 200,
			body: { items: [expected] },
		});
		expect({ status: detail.status, body: await detail.json() }).toMatchObject({
			status: 200,
			body: expected,
		});
	}
	await expectAvailability("ready");
	await sql`update platform.workload_reconciliations set registered_pod_uid = null where agent_id = ${agentId}`;
	await expectAvailability("updating");
	await expectDispatchHeld();
	await sql`update platform.workload_reconciliations set registered_pod_uid = 'replacement-pod' where agent_id = ${agentId}`;
	await expectAvailability("ready");
});

it("keeps an invalid Browser receipt unavailable after registration is withdrawn", async () => {
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${agentId},'user','admin')`;
	await sql`update platform.workload_reconciliations set registered_pod_uid = null,
		state = state #- '{capabilities,browser,conformance}' where agent_id = ${agentId}`;
	for (const path of ["/api/v2/agents", `/api/v2/agents/${agentId}`]) {
		const response = await request(path, undefined, true);
		expect(response.ok).toBe(false);
	}
});
