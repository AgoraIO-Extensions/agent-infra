import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	connectionSystemAccessFingerprintV1,
	resolveApprovedConnectionSystemAccessV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import {
	type ConnectionInstallReadbackRequestV1,
	type ConnectionManualConfirmCandidateV1,
	type ConnectionRegistrationReceiptV1,
	type ConnectionRegistrationTemplateV1,
	connectionHostDeploymentIdentityV1,
} from "@agent-infra/contracts/runtime";
import {
	buildConnectionRegistrationTemplateV1,
	connectionInstallCommandDigestV1,
	connectionInstallConfigurationDigestV1,
	connectionManualInstallDescriptorDigestV1,
	connectionRegistrationReceiptDigestV1,
	connectionRegistrationTemplateDigestV1,
} from "@agent-infra/contracts/runtime/connection-install-node";
import {
	createAgentManagementV1,
	createConnectionInstallationAuthorizationV1,
	createNativeCapabilityAdmissionUseCaseV1,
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
import {
	workloadDesiredFixture,
	workloadTestPolicy,
} from "../../../apps/platform-worker/src/kubernetes.fixture.js";
import { sessionSandboxModelProjectionFixture } from "../../../apps/platform-worker/src/test-support/session-sandbox-v4.js";
import { workloadResourceConfigurationHashV1 } from "../../../apps/platform-worker/src/workload-runtime.js";
import { PostgresAgentConnectionAssociationStoreV1 } from "./agent-connection-association.js";
import { PostgresAgentManagementTransactionV1 } from "./agent-management.js";
import { PostgresConnectionInstallationAuthorizationTransactionV1 } from "./connection-installation.js";
import { PostgresConnectionManualInstallationStoreV1 } from "./connection-manual-installation-store.js";
import { PostgresConnectionPrincipalPinAdministrationV1 } from "./connection-principal-pin-administration.js";
import { PostgresConversationDispatchStoreV1 } from "./conversation-dispatch.js";
import { PostgresConversationExecutionTransactionV1 } from "./conversation-execution.js";
import { migratePlatformDatabase } from "./migrate.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.js";
import type { CandidateAdmission } from "./preview-candidate-admission.js";
import {
	markSessionSandboxReadyFixture,
	seedClaudeSessionDeploymentFixture,
	seedSessionSandboxFixture,
} from "./session-sandbox.fixture.js";

const system = {
	schemaVersion: 1 as const,
	publicOrigin: "https://connection.test",
	mcpPath: "/mcp",
	audience: "mcp",
	egressProfile: { ref: "egress", revision: "r1" },
	issuer: "https://connection.test/",
	oauthCallbackUrl: "https://platform.test/connection/callback",
};
const systemApproval = {
	schemaVersion: 1 as const,
	configFingerprint: connectionSystemAccessFingerprintV1(system),
	egressEnforced: true as const,
	source: { ref: "platform-deployment", revision: "r1" },
};
/** §13.5.1 exception approval bound to the same system access and approval source. */
const dynamic = {
	schemaVersion: 1 as const,
	principalMapping: {
		schemaVersion: 1 as const,
		kind: "consistency-exception-v1" as const,
		policy: { ref: "consistency-exception-v1", revision: "r1" },
		notAfter: "2099-01-01T00:00:00Z",
		maximumPinnedPrincipals: 2,
		verificationWindowHours: 24,
		connectionRelease: "agora-connector-2019ca07",
		systemAccessFingerprint: connectionSystemAccessFingerprintV1(system),
		approvalSource: systemApproval.source,
	},
	readbackContract: { ref: "connection-ep-1060-read", revision: "1" },
	publicationContract: { ref: "connection-mcp-publication", revision: "1" },
};
const policy = {
	systemAccess: system,
	approval: systemApproval,
	clientName: "Agent Infra",
	dynamic,
	// The server-resolved set: no Principal confirmed outside the exception.
	confirmedPrincipals: [],
};
function resolvedAccess(
	systemAccess: typeof system,
	approval: typeof systemApproval,
) {
	const value = resolveApprovedConnectionSystemAccessV1(systemAccess, approval);
	if (value.status !== "available") throw new Error("fixture");
	return value;
}
/** Swapped only while a test drives a second issuer's installation. */
let access = resolvedAccess(system, systemApproval);
let beforeResolveUser: (() => Promise<void>) | undefined;
let decideCandidate: CandidateAdmission | undefined;
const directory = {
	resolveUser: async (userId: string) => {
		await beforeResolveUser?.();
		return {
			schemaVersion: 1 as const,
			userId,
			accountStatus: "active" as const,
			organizationIds: ["eng"],
			authorizationRevision: "identity-r1",
		};
	},
};
const deploymentIdentity = connectionHostDeploymentIdentityV1({
	namespace: "fixture-sandboxes",
	workerId: "worker-a",
});

let database: PostgresTestDatabase;
let client: ReturnType<typeof postgres>;
let installations: PostgresConnectionInstallationAuthorizationTransactionV1;
let manual: PostgresConnectionManualInstallationStoreV1;
let associations: PostgresAgentConnectionAssociationStoreV1;
let use: ReturnType<typeof createConnectionInstallationAuthorizationV1>;

async function seedExecution(input: {
	agentId: string;
	user: string;
	suffix: string;
	worker: string;
}) {
	const { agentId, user, suffix, worker } = input;
	await client`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values ('personal',${user},1,1) on conflict do nothing`;
	await client`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values ('personal',${user},1,${`fixture-key-${user}`},${client.json({ purpose: "personal", subjectId: user, keyId: `fixture-key-${user}`, keyVersion: 1 })}) on conflict do nothing`;
	await client`insert into platform.agent_availability(agent_id,target_type,target_id) values (${agentId},'user',${user}) on conflict do nothing`;
	await client`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision,host_session_ref) values (${`conversation-${suffix}`},${agentId},${user},'web','active',1,'agent-r1',${`host-${suffix}`})`;
	await client`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at,runtime_submit_protocol,original_operation_digest,original_submit_host_session_ref,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version,delivery_fence) values (${`execution-${suffix}`},${`conversation-${suffix}`},${agentId},${user},'web',${`turn-${suffix}`},'processing',1,'agent-r1',now(),'v4',${"a".repeat(43)},${`host-${suffix}`},'web','personal',${user},${`fixture-key-${user}`},1,3)`;
	await client`insert into platform.task_authorization_records(id,execution_id,boundary) values (${`task-${suffix}`},${`execution-${suffix}`},${client.json({ schemaVersion: 1, principal: { kind: "user", id: user }, agentId, channelId: "web", identityRevision: "identity-r1", agentAuthorizationRevision: "agent-r1", accessSources: [{ kind: "user", userId: user }] })})`;
	await seedSessionSandboxFixture(client, `conversation-${suffix}`);
	// A live claim carries the same delivery fence on the outbox item and the Execution.
	await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,lease_expires_at,delivery_fence,trace_id) values (${`item-${suffix}`},'conversation',${`conversation-${suffix}`},'conversation.turn.submit.v1',${client.json({ executionId: `execution-${suffix}` })},'processing',${worker},now()+interval '1 hour',3,'trace')`;
}

async function seedAgent(agentId: string) {
	await client`insert into platform.agents(id,authorization_revision) values (${agentId},'agent-r1')`;
	await client`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values (${`application-${agentId}`},${agentId},'owner','Agent','test','available','trace','request',now(),1,1,'ready','running',1,1)`;
	await client`insert into platform.agent_owners(agent_id,owner_id,created_at) values (${agentId},'owner',now())`;
}

async function associate(
	agentId: string,
	connectionAgentId: string,
	revision: number,
) {
	await client`insert into platform.connection_association_generations(agent_id,last_revision) values (${agentId},${revision}) on conflict (agent_id) do update set last_revision=excluded.last_revision`;
	await client`delete from platform.connection_manual_associations where agent_id=${agentId}`;
	await client`insert into platform.connection_manual_associations(agent_id,connection_agent_id,credential_fingerprint,association_revision,owner_id,credential_ciphertext,verified_at) values (${agentId},${connectionAgentId},${randomBytes(32).toString("hex")},${revision},'owner',${client.json({ schemaVersion: 1, agentId, ownerId: "owner", secretVersion: revision, crypto: { dekFingerprint: randomBytes(32).toString("hex") }, sealed: "fixture-ciphertext-only" })},now())`;
}

beforeAll(async () => {
	database = await startPostgresTestDatabase("4206-manual-install");
	client = postgres(database.databaseUrl, { onnotice: () => {} });
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	installations = new PostgresConnectionInstallationAuthorizationTransactionV1({
		databaseUrl: database.databaseUrl,
		directory,
		manualInstallation: policy,
		candidateAdmission: (input: Parameters<CandidateAdmission>[0]) =>
			decideCandidate?.(input) ?? Promise.resolve(undefined),
	});
	manual = new PostgresConnectionManualInstallationStoreV1({
		databaseUrl: database.databaseUrl,
		directory,
		policy,
	});
	associations = new PostgresAgentConnectionAssociationStoreV1({
		databaseUrl: database.databaseUrl,
	});
	use = createConnectionInstallationAuthorizationV1({ store: installations });
	await seedAgent("agent-a");
	await seedAgent("agent-b");
	await seedExecution({
		agentId: "agent-a",
		user: "alice",
		suffix: "a",
		worker: "worker-a",
	});
	await seedExecution({
		agentId: "agent-b",
		user: "alice",
		suffix: "b",
		worker: "worker-a",
	});
	await seedExecution({
		agentId: "agent-a",
		user: "bob",
		suffix: "bob",
		worker: "worker-b",
	});
}, 180_000);

afterAll(async () => {
	await manual?.close();
	await installations?.close();
	await associations?.close();
	await client?.end();
	await database?.stop();
});

beforeEach(async () => {
	await client`delete from platform.connection_historical_revocation_receipts`;
	await client`delete from platform.connection_historical_revocation_trust`;
	await client`delete from platform.connection_manual_install_permits`;
	await client`delete from platform.connection_principal_pin_receipts`;
	await client`delete from platform.connection_principal_pins`;
	await client`delete from platform.connection_manual_installations`;
	await client`delete from platform.connection_installation_commands`;
	await client`delete from platform.connection_installation_authorizations`;
	await client`delete from platform.idempotency_records where scope_type='connection_installation'`;
	// Restore the seeded original claims that claim and fence regressions move.
	await client`delete from platform.outbox_items where id not in ('item-a','item-b','item-bob')`;
	await client`update platform.outbox_items set status='processing', lease_owner=case when id='item-bob' then 'worker-b' else 'worker-a' end, lease_expires_at=now()+interval '1 hour', delivery_fence=3`;
	await client`update platform.conversation_executions set delivery_fence=3, status='processing'`;
	await client`update platform.session_sandbox_allocations set resource_fence=1,desired_state='running'`;
	await associate("agent-a", "connection-agent-a", 1);
	await associate("agent-b", "connection-agent-b", 1);
});

async function begin(user = "alice", suffix = "a", key: string = randomUUID()) {
	return use.executeInstallation({
		userId: user,
		identityRevision: "identity-r1",
		command: "begin",
		executionId: `execution-${suffix}`,
		idempotencyKey: key,
		requestId: "request",
		traceId: "trace",
	});
}

async function completeOriginalTurn(suffix: string) {
	await client`update platform.conversation_executions set status='completed' where execution_id=${`execution-${suffix}`}`;
	await client`update platform.outbox_items set status='succeeded',lease_owner=null,lease_expires_at=null where id=${`item-${suffix}`}`;
}

it("refuses new installations only for the authorized original Claude SDK Session", async () => {
	await seedClaudeSessionDeploymentFixture(
		client,
		"conversation-a",
		"paseo-sdk-pod",
	);
	await seedClaudeSessionDeploymentFixture(client, "conversation-b");
	await expect(begin("bob", "a")).rejects.toMatchObject({ code: "denied" });
	await expect(begin()).rejects.toMatchObject({ code: "unsupported_session" });
	expect(await manual.listPending(32, [])).toHaveLength(0);
	expect(
		await client`select id from platform.connection_installation_authorizations`,
	).toHaveLength(0);
	await expect(begin("alice", "b")).resolves.toMatchObject({
		status: "awaiting_confirmation",
	});
});

it("preserves the original begin receipt and ignores a different generation's binding", async () => {
	const key = randomUUID();
	const original = await begin("alice", "a", key);
	await seedClaudeSessionDeploymentFixture(
		client,
		"conversation-a",
		"paseo-sdk-pod",
	);
	expect(await begin("alice", "a", key)).toEqual(original);
	await client`update platform.outbox_items set payload=jsonb_set(payload,'{sessionGeneration}','2'::jsonb)
		where operation='conversation.sandbox.reconcile.v1' and scope_id='conversation-a'`;
	await expect(begin()).resolves.toMatchObject({
		status: "awaiting_confirmation",
	});
});

describe("original p3 stdio Session installation", () => {
	let originalPolicy: postgres.JSONValue;
	let originalObservation: postgres.JSONValue;
	let originalConfigurationRevision: string | null;
	beforeEach(async () => {
		const [row] =
			await client`select resource_policy, resource_observation from platform.session_sandbox_allocations where conversation_id='conversation-a'`;
		originalPolicy = row?.resource_policy ?? null;
		originalObservation = row?.resource_observation ?? null;
		const [agent] =
			await client`select current_configuration_revision::text from platform.agents where id='agent-a'`;
		originalConfigurationRevision =
			agent?.current_configuration_revision ?? null;
	});
	afterEach(async () => {
		decideCandidate = undefined;
		await client`update platform.agents set current_configuration_revision=${originalConfigurationRevision}::bigint where id='agent-a'`;
		await client`delete from platform.agent_configuration_revisions where agent_id='agent-a' and source_reference='stdio-install-fixture'`;
		await client`delete from platform.conversation_audit_events where conversation_id='conversation-a' and trace_id='stdio-install-fixture'`;
		await client`update platform.session_sandbox_allocations set resource_policy=${originalPolicy === null ? null : client.json(originalPolicy)}::jsonb, resource_observation=${originalObservation === null ? null : client.json(originalObservation)}::jsonb where conversation_id='conversation-a'`;
	});

	async function seedStdio(
		provider: "codex" | "claude" | "pi" | "opencode",
		options: {
			expired?: boolean;
			noSource?: boolean;
			lifetimeMs?: number;
		} = {},
	) {
		const deployment = workloadDesiredFixture(1, "agent-a", "internal-only");
		const candidate = {
			sha256: "d".repeat(64),
			provider,
			validUntil:
				Date.now() +
				(options.lifetimeMs ?? (options.expired ? -60_000 : 60_000)),
			...(!options.noSource && { sourceCommit: "a".repeat(40) }),
		};
		const projection = sessionSandboxModelProjectionFixture({
			agentId: "agent-a",
			configurationRevision: deployment.configRevision,
			imageDigest: deployment.imageDigest,
			templateId: provider,
			driver: provider === "opencode" ? "acp" : provider,
			transport: "paseo-sdk-pod",
			paseoStdioCandidate: candidate,
			...(provider === "claude" && {
				claudePaseoScope: {
					sha256: "b".repeat(64),
					validUntil: candidate.validUntil,
				},
			}),
		});
		await client`update platform.session_sandbox_allocations set resource_policy=${client.json({ namespace: "agent-infra-preview-p3", configurationRevision: deployment.configRevision, workloadRevision: deployment.workloadRevision, imageDigest: deployment.imageDigest, managementFence: 1, resourceConfigurationHash: workloadResourceConfigurationHashV1(workloadTestPolicy) })} where conversation_id='conversation-a'`;
		await client`update platform.session_sandbox_allocations set resource_observation=jsonb_set(resource_observation,'{resources}',(select jsonb_agg(jsonb_set(resource,'{namespace}','"agent-infra-preview-p3"')) from jsonb_array_elements(resource_observation->'resources') resource)) where conversation_id='conversation-a'`;
		await client`insert into platform.conversation_audit_events (id,conversation_id,agent_id,actor_id,action,trace_id,request_id,occurred_at,details)
			select ${randomUUID()},conversation_id,agent_id,actor_id,'conversation.sandbox.allocated','stdio-install-fixture','stdio-install-fixture',now(),
			jsonb_build_object('sandboxId',sandbox_id,'sessionGeneration',session_generation,'paseoStdioCandidate',${client.json(candidate)}::jsonb)
			from platform.session_sandbox_allocations where conversation_id='conversation-a'`;
		await client`insert into platform.outbox_items (id,scope_type,scope_id,operation,payload,status,trace_id)
			values ('stdio-prepare','conversation','conversation-a','conversation.sandbox.reconcile.v1',${client.json({ schemaVersion: 1, conversationId: "conversation-a", sessionGeneration: 1, deployment, modelProjection: projection })},'succeeded','stdio-install-fixture')`;
		await client`insert into platform.agent_configuration_revisions (agent_id,revision,runtime_revision,source_reference,configuration,created_at)
			values ('agent-a',1,1,'stdio-install-fixture',${client.json({ schemaVersion: 2, agentId: "agent-a", revision: 1, source: { kind: "standard", templateId: provider, imageDigest: deployment.imageDigest } })},now())`;
		await client`update platform.agents set current_configuration_revision=1 where id='agent-a'`;
		await completeOriginalTurn("a");
		decideCandidate = async () => ({
			configurationRevision: 1,
			runtimeRevision: 1,
			imageDigest: deployment.imageDigest,
			validUntil: candidate.validUntil,
			paseoStdioCandidate: candidate,
			release: async () => {},
		});
		return projection;
	}

	it.each(["codex", "claude", "pi", "opencode"] as const)(
		"accepts %s after its original prepared Turn ends, exactly once",
		async (provider) => {
			await seedStdio(provider);
			await expect(begin("bob", "a")).rejects.toMatchObject({ code: "denied" });
			const key = randomUUID();
			const original = await begin("alice", "a", key);
			expect(original.status).toBe("awaiting_confirmation");
			expect(await begin("alice", "a", key)).toEqual(original);
			const pending = await manual.listPending(32, []);
			expect(pending).toHaveLength(1);
			if (!pending[0]) throw new Error("missing prepare");
			const attempt = {
				commandId: pending[0].commandId,
				attemptId: randomUUID(),
				attemptOwner: "replacement-worker",
			};
			expect(await manual.claim(attempt)).not.toBeNull();
			expect(await begin("alice", "a", key)).toEqual(original);
			const { template } = await templateFor(original.authorizationId);
			expect(
				await manual.readback({
					schemaVersion: 1,
					purpose: "permit",
					target: template.target,
					principal: template.principal,
					reference: template.reference,
					authorizationId: original.authorizationId,
					confirmationRevision: template.confirmationRevision,
					templateDigest: connectionRegistrationTemplateDigestV1(template),
					supply: { ...template.supply, attemptId: randomUUID() },
					permit: { id: randomUUID(), commitDigest: "e".repeat(64) },
					nonce: randomBytes(32).toString("base64url"),
					issuedAt: Date.now(),
					expiresAt: Date.now() + 30_000,
				}),
			).toBe("denied");
			expect(await manual.listPending(32, [])).toHaveLength(0);
			expect(
				await client`select id from platform.connection_installation_authorizations`,
			).toHaveLength(1);
			expect(
				await client`select id from platform.connection_installation_commands`,
			).toHaveLength(1);
			expect(
				await client`select id from platform.connection_manual_install_permits`,
			).toHaveLength(0);
			expect(
				await client`select status from platform.conversation_executions where execution_id='execution-a'`,
			).toEqual([{ status: "completed" }]);
			expect(
				await client`select id from platform.outbox_items where payload->>'executionId'='execution-a'`,
			).toHaveLength(1);
		},
	);

	async function expectNoNewInstallation() {
		await expect(begin()).rejects.toMatchObject({
			code: "unsupported_session",
		});
		expect(await manual.listPending(32, [])).toHaveLength(0);
		expect(
			await client`select id from platform.connection_installation_authorizations`,
		).toHaveLength(0);
		expect(
			await client`select id from platform.connection_installation_commands`,
		).toHaveLength(0);
	}

	it.each(["codex", "claude", "pi", "opencode"] as const)(
		"refuses %s with a missing original allocation identity",
		async (provider) => {
			await seedStdio(provider);
			await client`delete from platform.conversation_audit_events where trace_id='stdio-install-fixture'`;
			await expectNoNewInstallation();
		},
	);

	it.each([
		["actor", "{actorId}"],
		["sandbox", "{sandboxId}"],
		["generation", "{sessionGeneration}"],
		["provider", "{paseoStdioCandidate,provider}"],
		["digest", "{paseoStdioCandidate,sha256}"],
		["source", "{paseoStdioCandidate,sourceCommit}"],
	] as const)(
		"refuses mismatched original %s without an ordinary fallback",
		async (kind, path) => {
			await seedStdio("codex");
			if (kind === "actor") {
				await client`update platform.conversation_audit_events set actor_id='bob' where trace_id='stdio-install-fixture'`;
			} else {
				const value = {
					sandbox: "another-sandbox",
					generation: 2,
					provider: "pi",
					digest: "f".repeat(64),
					source: "b".repeat(40),
				}[kind];
				await client`update platform.conversation_audit_events set details=jsonb_set(details,${path}::text[],${client.json(value)}::jsonb) where trace_id='stdio-install-fixture'`;
			}
			await expectNoNewInstallation();
		},
	);

	it("refuses another Agent's allocation identity", async () => {
		await seedStdio("claude");
		await client`update platform.conversation_audit_events set agent_id='agent-b' where trace_id='stdio-install-fixture'`;
		await expectNoNewInstallation();
	});

	it.each([
		["generation", ["sessionGeneration"], 2],
		["conversation", ["conversationId"], "conversation-b"],
		["deployment Agent", ["deployment", "agentId"], "agent-b"],
		["deployment revision", ["deployment", "workloadRevision"], 2],
		["configuration revision", ["deployment", "configRevision"], 2],
		[
			"deployment image",
			["deployment", "imageDigest"],
			`sha256:${"e".repeat(64)}`,
		],
		[
			"projection integrity",
			["modelProjection", "fingerprint"],
			"e".repeat(64),
		],
	] as const)(
		"refuses %s mismatch in prepared evidence",
		async (_name, path, value) => {
			await seedStdio("codex");
			await client`update platform.outbox_items set payload=jsonb_set(payload,${[...path]}::text[],${client.json(value)}::jsonb) where id='stdio-prepare'`;
			await expectNoNewInstallation();
		},
	);

	it("refuses absent or unfinished successful preparation evidence", async () => {
		await seedStdio("claude");
		await client`update platform.outbox_items set status='pending' where id='stdio-prepare'`;
		await expectNoNewInstallation();
		await client`delete from platform.outbox_items where id='stdio-prepare'`;
		await expectNoNewInstallation();
	});

	it("refuses a duplicate conflicting allocation or prepare record", async () => {
		await seedStdio("codex");
		await client`insert into platform.conversation_audit_events (id,conversation_id,agent_id,actor_id,action,trace_id,request_id,occurred_at,details)
			select ${randomUUID()},conversation_id,agent_id,actor_id,action,trace_id,request_id,occurred_at,details - 'paseoStdioCandidate'
			from platform.conversation_audit_events where trace_id='stdio-install-fixture'`;
		await expectNoNewInstallation();
		await client`delete from platform.conversation_audit_events where trace_id='stdio-install-fixture' and not (details ? 'paseoStdioCandidate')`;
		await client`insert into platform.outbox_items (id,scope_type,scope_id,operation,payload,status,trace_id)
			select 'stdio-prepare-other',scope_type,scope_id,operation,payload - 'modelProjection',status,trace_id from platform.outbox_items where id='stdio-prepare'`;
		await expectNoNewInstallation();
	});

	it.each([{ expired: true }, { noSource: true }])(
		"rejects matching but invalid candidate evidence %j",
		async (options) => {
			await seedStdio("claude", options);
			await expectNoNewInstallation();
		},
	);

	it("rejects Claude stdio without its original browser admission, even with a recomputed projection fingerprint", async () => {
		const { fingerprint: _fingerprint, ...content } = await seedStdio("claude");
		const { claudePaseoScope: _scope, ...binding } =
			content.standardTemplateBinding;
		const changed = { ...content, standardTemplateBinding: binding };
		await client`update platform.outbox_items set payload=jsonb_set(payload,'{modelProjection}',${client.json({ ...changed, fingerprint: createHash("sha256").update(JSON.stringify(changed)).digest("hex") })}::jsonb) where id='stdio-prepare'`;
		await expectNoNewInstallation();
	});

	it("rejects a browser-only Claude candidate", async () => {
		const { fingerprint: _fingerprint, ...content } = await seedStdio("claude");
		const { paseoStdioCandidate: _candidate, ...binding } =
			content.standardTemplateBinding;
		const changed = { ...content, standardTemplateBinding: binding };
		await client`update platform.conversation_audit_events set details=details-'paseoStdioCandidate' where trace_id='stdio-install-fixture'`;
		await client`update platform.outbox_items set payload=jsonb_set(payload,'{modelProjection}',${client.json({ ...changed, fingerprint: createHash("sha256").update(JSON.stringify(changed)).digest("hex") })}::jsonb) where id='stdio-prepare'`;
		await expectNoNewInstallation();
	});

	it("rejects a mismatched observed Pod namespace", async () => {
		await seedStdio("claude");
		await client`update platform.session_sandbox_allocations set resource_observation=jsonb_set(resource_observation,'{resources}',(select jsonb_agg(jsonb_set(resource,'{namespace}','"agent-infra-preview-p2"')) from jsonb_array_elements(resource_observation->'resources') resource)) where conversation_id='conversation-a'`;
		await expectNoNewInstallation();
	});

	it("rejects a non-p3 allocation even when both candidate identities match", async () => {
		await seedStdio("claude");
		await client`update platform.session_sandbox_allocations set resource_policy=jsonb_set(resource_policy,'{namespace}','"agent-infra-preview-p2"') where conversation_id='conversation-a'`;
		await expectNoNewInstallation();
	});

	it.each(["closed", "mismatched", "unconfigured"] as const)(
		"refuses new install when current candidate admission is %s",
		async (state) => {
			await seedStdio("claude");
			const approved = decideCandidate;
			decideCandidate =
				state === "unconfigured"
					? undefined
					: vi.fn(async (input) => {
							if (state === "closed")
								throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
							const admission = await approved?.(input);
							return (
								admission && {
									...admission,
									imageDigest: `sha256:${"e".repeat(64)}`,
								}
							);
						});
			await expectNoNewInstallation();
		},
	);

	it("holds the decision through commit, and an original receipt skips a closed coordinator", async () => {
		const projection = await seedStdio("claude");
		const approved = decideCandidate;
		let commandsOnRelease: number | undefined;
		const release = vi.fn(async () => {
			commandsOnRelease = (
				await client`select id from platform.connection_installation_commands`
			).length;
		});
		const acquire = vi.fn(async (input: Parameters<CandidateAdmission>[0]) => {
			expect(input).toEqual({
				agentId: "agent-a",
				actorId: "alice",
				principalKind: "user",
				operation: "connection.installation.begin",
				session: {
					paseoStdioCandidate:
						projection.standardTemplateBinding.paseoStdioCandidate,
				},
			});
			expect(
				await client`select id from platform.connection_installation_commands`,
			).toHaveLength(0);
			const admission = await approved?.(input);
			return admission && { ...admission, release };
		});
		decideCandidate = acquire;
		const key = randomUUID();
		const receipt = await begin("alice", "a", key);
		expect(acquire).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledOnce();
		expect(commandsOnRelease).toBe(1);
		const closed = vi.fn(async () => {
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		});
		decideCandidate = closed;
		expect(await begin("alice", "a", key)).toEqual(receipt);
		expect(closed).not.toHaveBeenCalled();
	});

	it("rolls back when the candidate expires while begin waits for an employee pin", {
		timeout: 12_000,
	}, async () => {
		const projection = await seedStdio("claude", { lifetimeMs: 3_000 });
		const approved = decideCandidate;
		let commandsOnRelease: number | undefined;
		const release = vi.fn(async () => {
			commandsOnRelease = (
				await client`select id from platform.connection_installation_commands`
			).length;
		});
		decideCandidate = async (input) => {
			const admission = await approved?.(input);
			return admission && { ...admission, release };
		};
		const cutoff =
			projection.standardTemplateBinding.paseoStdioCandidate?.validUntil;
		if (!cutoff) throw new Error("missing candidate cutoff");
		await client`insert into platform.connection_principal_pins(id,issuer,principal_id,user_id,policy_ref,policy_revision,verification_deadline)
			values ('stdio-pin',${system.issuer},'stdio-principal','alice','consistency-exception-v1','r1',clock_timestamp()+interval '1 day')`;
		let result: ReturnType<typeof begin> | undefined;
		await client.begin(async (tx) => {
			const [session] = await tx`select pg_backend_pid() as pid`;
			await tx`select id from platform.connection_principal_pins where id='stdio-pin' for update`;
			result = begin();
			void result.catch(() => {});
			await vi.waitFor(
				async () => {
					const [state] =
						await tx`select exists(select 1 from pg_stat_activity where ${session?.pid} = any(pg_blocking_pids(pid))) as blocked,
					clock_timestamp() < to_timestamp(${cutoff}::double precision/1000) as live`;
					expect(state).toEqual({ blocked: true, live: true });
				},
				{ timeout: 2500 },
			);
			expect(release).not.toHaveBeenCalled();
			await tx`select pg_sleep_until(to_timestamp(${cutoff}::double precision/1000)+interval '100 milliseconds')`;
		});
		await expect(result).rejects.toMatchObject({ code: "unsupported_session" });
		expect(release).toHaveBeenCalledOnce();
		expect(commandsOnRelease).toBe(0);
		expect(
			await client`select id from platform.connection_installation_authorizations`,
		).toHaveLength(0);
		expect(
			await client`select id from platform.connection_installation_commands`,
		).toHaveLength(0);
		expect(
			await client`select id from platform.idempotency_records where scope_type='connection_installation'`,
		).toHaveLength(0);
	});

	it("denies a current decision whose configuration became stale before the transaction", async () => {
		await seedStdio("claude");
		const approved = decideCandidate;
		const release = vi.fn(async () => {});
		decideCandidate = async (input) => {
			const admission = await approved?.(input);
			await client`update platform.agent_configuration_revisions
				set configuration=jsonb_set(configuration,'{source,imageDigest}',to_jsonb(${`sha256:${"e".repeat(64)}`}::text))
				where agent_id='agent-a' and revision=1`;
			return admission && { ...admission, release };
		};
		await expectNoNewInstallation();
		expect(release).toHaveBeenCalledOnce();
	});

	it("keeps the decision occupied when the database connection is lost at commit", async () => {
		await seedStdio("claude");
		const approved = decideCandidate;
		const release = vi.fn(async () => {});
		const acquire = vi.fn(async (input: Parameters<CandidateAdmission>[0]) => {
			const admission = await approved?.(input);
			return admission && { ...admission, release };
		});
		decideCandidate = acquire;
		await client`create function platform.test_stdio_commit_disconnect() returns trigger language plpgsql as $$ begin
			perform pg_terminate_backend(pg_backend_pid()); return new; end $$`;
		await client`create constraint trigger stdio_commit_disconnect after insert on platform.idempotency_records
			deferrable initially deferred for each row when (new.scope_type='connection_installation')
			execute function platform.test_stdio_commit_disconnect()`;
		try {
			await expect(begin()).rejects.toMatchObject({ code: "unavailable" });
			expect(acquire).toHaveBeenCalledOnce();
			expect(release).not.toHaveBeenCalled();
			expect(
				await client`select id from platform.connection_installation_authorizations`,
			).toHaveLength(0);
			expect(
				await client`select id from platform.connection_installation_commands`,
			).toHaveLength(0);
		} finally {
			await client`drop trigger stdio_commit_disconnect on platform.idempotency_records`;
			await client`drop function platform.test_stdio_commit_disconnect()`;
		}
	});

	it("keeps an unknown supply on the original prepare instead of sending it again", async () => {
		await seedStdio("claude");
		const key = randomUUID();
		const receipt = await begin("alice", "a", key);
		const run = await fixSupply("alice", "a", "worker-a", key);
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				supplyAttemptId: run.supplyAttemptId,
				outcome: "unknown",
			}),
		).toBe(true);
		expect(await begin("alice", "a", key)).toEqual({
			...receipt,
			status: "unknown",
		});
		expect(await manual.listPending(32, [])).toHaveLength(0);
		expect(
			await client`select id,status from platform.connection_installation_commands`,
		).toEqual([{ id: run.prepare.item.commandId, status: "unknown" }]);
	});

	it("rejects an employee who has lost Agent use authority despite matching candidate evidence", async () => {
		await seedStdio("claude");
		await client`delete from platform.agent_availability where agent_id='agent-a' and target_type='user' and target_id='alice'`;
		try {
			await expect(begin()).rejects.toMatchObject({ code: "denied" });
			expect(
				await client`select id from platform.connection_installation_authorizations`,
			).toHaveLength(0);
			expect(
				await client`select id from platform.connection_installation_commands`,
			).toHaveLength(0);
		} finally {
			await client`insert into platform.agent_availability(agent_id,target_type,target_id) values ('agent-a','user','alice')`;
		}
	});

	it("replays an existing receipt even when candidate evidence expires, with no new command", async () => {
		await seedStdio("claude");
		const key = randomUUID();
		const receipt = await begin("alice", "a", key);
		const pending = await claimFirst("prepare");
		expect(pending.claimed).not.toBeNull();
		await client`update platform.conversation_audit_events set details=jsonb_set(details,'{paseoStdioCandidate,validUntil}','1'::jsonb) where trace_id='stdio-install-fixture'`;
		expect(await begin("alice", "a", key)).toEqual(receipt);
		await expect(begin()).rejects.toMatchObject({
			code: "unsupported_session",
		});
		expect(await manual.listPending(32, [])).toHaveLength(0);
		expect(
			await client`select id from platform.connection_installation_commands`,
		).toHaveLength(1);
	});
});

it("authorizes the live Session after its original Execution and Turn lease ended", async () => {
	await completeOriginalTurn("a");
	const projection = await begin();
	expect(projection.status).toBe("awaiting_confirmation");
	const pending = await manual.listPending(32, []);
	expect(pending).toHaveLength(1);
	if (!pending[0]) throw new Error("missing command");
	expect(
		await manual.claim({
			commandId: pending[0].commandId,
			attemptId: randomUUID(),
			attemptOwner: "replacement-worker",
		}),
	).not.toBeNull();
	const [execution] =
		await client`select status from platform.conversation_executions where execution_id='execution-a'`;
	expect(execution?.status).toBe("completed");
	const [turns] =
		await client`select count(*)::int as n from platform.outbox_items where payload->>'executionId'='execution-a'`;
	expect(turns?.n).toBe(1);
});

it.each([
	["stop_agent", "owner", "stopped"],
	["disable_agent", "administrator", "disabled"],
] as const)(
	"rejects new and queued Session installations after %s",
	async (command, actor, status) => {
		const agentId = `agent-${status}`;
		const user = `employee-${status}`;
		const executionId = `execution-${status}`;
		await seedAgent(agentId);
		await associate(agentId, `connection-${agentId}`, 1);
		await seedExecution({ agentId, user, suffix: status, worker: "worker-a" });
		await completeOriginalTurn(status);
		const original = await begin(user, status);
		const [prepare] = await manual.listPending(1, [executionId]);
		if (prepare?.command !== "prepare")
			throw new Error("missing queued prepare");

		const management = new PostgresAgentManagementTransactionV1({
			databaseUrl: database.databaseUrl,
		});
		try {
			await expect(
				createAgentManagementV1(management).executeManagementCommand(
					{
						schemaVersion: 1,
						command,
						agentId,
						expectedRevision: 1,
						idempotencyKey: randomUUID(),
						requestId: "request",
						traceId: "trace",
					},
					{
						schemaVersion: 1,
						userId: actor,
						isAdministrator: actor === "administrator",
						accountStatus: "active",
						organizationIds: [],
					},
				),
			).resolves.toMatchObject({ outcome: "accepted", result: { status } });
		} finally {
			await management.close();
		}

		await expect(begin(user, status)).rejects.toMatchObject({
			code: "denied",
		});
		expect(
			await manual.claim({
				commandId: prepare.commandId,
				attemptId: randomUUID(),
				attemptOwner: "worker-a",
			}),
		).toBeNull();
		const rows = await client`
		select a.id as authorization_id, c.id as command_id, c.status, c.attempt_id, c.delivery_digest
		from platform.connection_installation_authorizations a
		left join platform.connection_installation_commands c on c.authorization_id=a.id and c.command='prepare'
		where a.execution_id=${executionId}`;
		expect(rows).toEqual([
			{
				authorization_id: original.authorizationId,
				command_id: prepare.commandId,
				status: "rejected",
				attempt_id: null,
				delivery_digest: null,
			},
		]);
	},
);

it.each(["pod", "fence"] as const)(
	"rejects a %s replacement between authorization and its first command claim",
	async (drift) => {
		const projection = await begin();
		const [original] =
			await client`select resource_observation from platform.session_sandbox_allocations where conversation_id='conversation-a'`;
		const [pending] = await manual.listPending(32, []);
		if (!pending) throw new Error("no prepare");
		if (drift === "fence")
			await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`;
		else
			await client`update platform.session_sandbox_allocations set resource_observation=jsonb_set(resource_observation,'{resources,0,uid}','"replacement-pod"'::jsonb) where conversation_id='conversation-a'`;
		try {
			expect(
				await manual.claim({
					commandId: pending.commandId,
					attemptId: randomUUID(),
					attemptOwner: "worker-a",
				}),
			).toBeNull();
			const [row] =
				await client`select template from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
			expect(row?.template).toBeNull();
		} finally {
			await client`update platform.session_sandbox_allocations set resource_observation=${client.json(original?.resource_observation)} where conversation_id='conversation-a'`;
		}
	},
);

async function facts(suffix = "a") {
	const [row] = await client`
		select s.sandbox_id, s.resource_name, s.resource_fence, s.resource_observation, c.host_session_ref
		from platform.session_sandbox_allocations s join platform.conversations c on c.id = s.conversation_id
		where s.conversation_id = ${`conversation-${suffix}`}`;
	const pod = (
		(row as { resource_observation: unknown }).resource_observation as {
			resources: { kind: string; uid: string }[];
		}
	).resources.find((resource) => resource.kind === "Pod");
	return {
		sandboxId: row?.sandbox_id as string,
		resourceName: row?.resource_name as string,
		resourceFence: Number(row?.resource_fence),
		hostRef: row?.host_session_ref as string,
		podUid: pod?.uid as string,
	};
}

async function claimFirst(
	command: string,
	executionId = "execution-a",
	worker = "worker-a",
) {
	const pending = await manual.listPending(32, [executionId]);
	const item = pending.find((entry) => entry.command === command);
	if (!item) throw new Error(`no pending ${command}`);
	const attemptId = randomUUID();
	const claimed = await manual.claim({
		commandId: item.commandId,
		attemptId,
		attemptOwner: worker,
	});

	return { item, attemptId, claimed };
}

it("expires an unknown supply without leaving the installation preparing", async () => {
	const run = await fixSupply();
	expect(
		await manual.settleSupply({
			commandId: run.prepare.item.commandId,
			attemptId: run.prepare.attemptId,
			attemptOwner: "worker-a",
			command: "prepare",
			authorizationId: run.authorizationId,
			supplyAttemptId: run.supplyAttemptId,
			outcome: "unknown",
		}),
	).toBe(true);
	await client`update platform.connection_installation_authorizations
		set expires_at=clock_timestamp()-interval '1 second'
		where id=${run.authorizationId}`;

	expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
	const [row] = await client`
		select a.status, m.supply_state, m.registration_state,
			c.status as prepare_status
		from platform.connection_installation_authorizations a
		join platform.connection_manual_installations m on m.authorization_id=a.id
		join platform.connection_installation_commands c on c.authorization_id=a.id
			and c.command='prepare'
		where a.id=${run.authorizationId}`;
	expect(row).toEqual({
		status: "expired",
		supply_state: "unknown",
		registration_state: "unknown",
		prepare_status: "unknown",
	});
	expect(
		await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		}),
	).toMatchObject({ status: "expired" });
	expect(await expiryAudit(run.authorizationId)).toEqual([
		{ reason: "authorization-expired" },
	]);
	await manual.listPending(32, ["execution-a"]);
	expect(await expiryAudit(run.authorizationId)).toHaveLength(1);
});

it("expires a registered awaiting-confirmation installation and queues its revoke", async () => {
	const { run } = await mapFirstBegin();
	await client`update platform.connection_installation_authorizations
		set expires_at=clock_timestamp()-interval '1 second'
		where id=${run.authorizationId}`;

	expect(await manual.listPending(32, ["execution-a"])).toMatchObject([
		{ command: "revoke", authorizationId: run.authorizationId },
	]);
	const [row] = await client`
		select a.status, m.registration_state, m.revoke_state,
			(select status from platform.connection_installation_commands
				where authorization_id=a.id and command='revoke') as revoke_status
		from platform.connection_installation_authorizations a
		join platform.connection_manual_installations m on m.authorization_id=a.id
		where a.id=${run.authorizationId}`;
	expect(row).toEqual({
		status: "expired",
		registration_state: "registered",
		revoke_state: "pending",
		revoke_status: "pending",
	});
	expect(
		await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		}),
	).toMatchObject({ status: "expired" });
	expect(await expiryAudit(run.authorizationId)).toEqual([
		{ reason: "authorization-expired" },
	]);
	await manual.listPending(32, ["execution-a"]);
	expect(await expiryAudit(run.authorizationId)).toHaveLength(1);
	await expect(
		use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		}),
	).resolves.not.toHaveProperty("authorizationUrl");
});

async function expiryAudit(authorizationId: string) {
	return client`select details->>'reason' as reason from platform.audit_events
		where action='connection.installation.expired' and details->>'authorizationId'=${authorizationId}`;
}

async function templateFor(
	authorizationId: string,
	options: {
		suffix?: string;
		user?: string;
		agentId?: string;
		connectionAgentId?: string;
		podUid?: string;
		claimFence?: number;
		worker?: string;
		registrationKey?: string;
	} = {},
) {
	const suffix = options.suffix ?? "a";
	const f = await facts(suffix);
	const [authorization] =
		await client`select confirmation_revision, binding, expires_at from platform.connection_installation_authorizations where id=${authorizationId}`;
	const binding = authorization?.binding as {
		reference: ConnectionRegistrationTemplateV1["reference"];
	};
	const registrationKey =
		options.registrationKey ?? `mi-${randomBytes(32).toString("base64url")}`;
	const template = buildConnectionRegistrationTemplateV1({
		access,
		clientName: "Agent Infra",
		principal: { kind: "user", id: options.user ?? "alice" },
		reference: binding.reference,
		authorizationId,
		confirmationRevision: authorization?.confirmation_revision as string,
		expiresAt: new Date(authorization?.expires_at as string).getTime(),
		association: {
			connectionAgentId: options.connectionAgentId ?? "connection-agent-a",
			revision: 1,
		},
		claim: {
			owner: options.worker ?? f.hostRef,
			fence: options.claimFence ?? f.resourceFence,
		},
		target: {
			deploymentIdentity,
			hostRef: f.hostRef,
			sandboxId: f.sandboxId,
			podUid: options.podUid ?? f.podUid,
			sessionGeneration: 1,
			resourceFence: f.resourceFence,
			runtimeOrigin: `https://${f.resourceName}.fixture-sandboxes.svc:3443/`,
		},
		registrationKey,
	});
	return { template, registrationKey };
}

function receiptFor(
	template: ConnectionRegistrationTemplateV1,
	registrationKey: string,
	override: Partial<ConnectionRegistrationReceiptV1> = {},
): ConnectionRegistrationReceiptV1 {
	return {
		registrationKey,
		clientId: `client-${randomBytes(6).toString("hex")}`,
		clientName: template.registration.clientName,
		clientStatus: "ACTIVE",
		configFingerprint: template.registration.configFingerprint,
		consumerId: "consumer-internal-a",
		createdAt: new Date().toISOString(),
		instanceId: `instance-${randomBytes(6).toString("hex")}`,
		instanceStatus: "ACTIVE",
		principalId: null,
		redirectUri: template.registration.redirectUri,
		resource: template.registration.resource,
		scope: "mcp",
		source: template.registration.source,
		status: "ACTIVE",
		...override,
	};
}

async function fixSupply(
	user = "alice",
	suffix = "a",
	worker = "worker-a",
	key = randomUUID(),
) {
	const projection = await begin(user, suffix, key);
	const authorizationId = projection.authorizationId;
	const prepare = await claimFirst("prepare", `execution-${suffix}`, worker);
	expect(prepare.claimed?.command.command).toBe("prepare");
	// Execution "b" runs on agent-b; every other fixture Execution on agent-a.
	const agentId = suffix === "b" ? "agent-b" : "agent-a";
	const { template, registrationKey } = await templateFor(authorizationId, {
		user,
		suffix,
		connectionAgentId: `connection-${agentId}`,
	});
	const supplyAttemptId = randomUUID();
	const supply = await manual.fixSupply({
		commandId: prepare.item.commandId,
		attemptId: prepare.attemptId,
		attemptOwner: worker,
		command: "prepare",
		template,
		registrationKey,
		supplyAttemptId,
	});
	expect(supply?.binding).toEqual({
		agentId,
		ownerId: "owner",
		associationRevision: 1,
	});
	const readbackBase = {
		schemaVersion: 1 as const,
		target: template.target,
		principal: template.principal,
		reference: template.reference,
		authorizationId,
		confirmationRevision: template.confirmationRevision,
		templateDigest: connectionRegistrationTemplateDigestV1(template),
		supply: { ...template.supply, attemptId: supplyAttemptId },
		nonce: randomBytes(32).toString("base64url"),
		issuedAt: Date.now(),
		expiresAt: Date.now() + 30_000,
	};
	expect(await manual.readback({ ...readbackBase, purpose: "supply" })).toBe(
		"allowed",
	);
	return {
		authorizationId,
		prepare,
		template,
		registrationKey,
		supplyAttemptId,
		readbackBase,
	};
}

/** Drives prepare to a delivered request; returns the facts the Host would read back. */
async function prepareDelivered(
	user = "alice",
	suffix = "a",
	worker = "worker-a",
	key = randomUUID(),
) {
	const fixed = await fixSupply(user, suffix, worker, key);
	const {
		authorizationId,
		prepare,
		template,
		registrationKey,
		supplyAttemptId,
		readbackBase,
	} = fixed;
	expect(
		await manual.settleSupply({
			commandId: prepare.item.commandId,
			attemptId: prepare.attemptId,
			attemptOwner: worker,
			command: "prepare",
			authorizationId,
			supplyAttemptId,
			outcome: "confirmed",
		}),
	).toBe(true);
	const deliveryDigest = connectionInstallCommandDigestV1({
		schemaVersion: 1,
		command: "prepare",
		commandId: prepare.item.commandId,
		attemptId: prepare.attemptId,
		attemptOwner: worker,
		template,
		supplyAttemptId,
		registrationKey,
	});
	expect(
		await manual.commitDelivery({
			commandId: prepare.item.commandId,
			attemptId: prepare.attemptId,
			attemptOwner: worker,
			command: "prepare",
			authorizationId,
			deliveryDigest,
		}),
	).toBe(true);
	const commandReadback = {
		...readbackBase,
		purpose: "command" as const,
		command: {
			commandId: prepare.item.commandId,
			attemptId: prepare.attemptId,
			attemptOwner: worker,
			command: "prepare" as const,
			requestDigest: deliveryDigest,
			registrationKeyHash: template.registration.registrationKeyHash,
		},
	};
	return {
		...fixed,
		commandReadback,
	};
}

function settlePrepared(
	run: Awaited<ReturnType<typeof prepareDelivered>>,
	override?: Partial<ConnectionRegistrationReceiptV1>,
) {
	return manual.settleRegistration({
		commandId: run.prepare.item.commandId,
		attemptId: run.prepare.attemptId,
		attemptOwner: run.commandReadback.command.attemptOwner,
		command: "prepare",
		authorizationId: run.authorizationId,
		response: {
			schemaVersion: 1,
			outcome: "registered",
			commandId: run.prepare.item.commandId,
			receipt: receiptFor(run.template, run.registrationKey, override),
		},
	});
}

/** Replacing the original Session resource fence invalidates installation delivery. */
async function reclaim(suffix = "a") {
	await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id=${`conversation-${suffix}`}`;
}

/** The installation's own absolute deadline expires while Directory is read. */
async function expireClaimDuringRead(suffix = "a", _worker = "worker-a") {
	await client`update platform.connection_installation_authorizations set expires_at=clock_timestamp()+interval '150 milliseconds' where execution_id=${`execution-${suffix}`}`;
	beforeResolveUser = async () => {
		beforeResolveUser = undefined;
		await client`select pg_sleep(0.2)`;
	};
}

/** The next directory read lasts until the row's database deadline has passed. */
function waitDuringRead(expired: () => Promise<unknown>) {
	beforeResolveUser = async () => {
		beforeResolveUser = undefined;
		await vi.waitFor(
			async () => {
				const [row] = (await expired()) as { expired?: boolean }[];
				expect(row?.expired).toBe(true);
			},
			{ timeout: 3000, interval: 20 },
		);
	};
}

function authorizationUrlFor(
	configuration: {
		authorizationEndpoint: string;
		clientId: string;
		callbackUrl: string;
		resource: string;
	},
	state = "b".repeat(64),
) {
	const url = new URL(configuration.authorizationEndpoint);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: configuration.clientId,
		redirect_uri: configuration.callbackUrl,
		state,
		scope: "mcp",
		resource: configuration.resource,
		code_challenge_method: "S256",
		code_challenge: "c".repeat(43),
	}).toString();
	return url.toString();
}

/** A registered installation whose first begin was delivered and its response lost. */
async function beginStatusDelivered() {
	const run = await prepareDelivered();
	expect(await settlePrepared(run)).toBe("registered");
	const first = await claimFirst("begin");
	const begin = {
		commandId: first.item.commandId,
		attemptId: first.attemptId,
		attemptOwner: "worker-a",
		authorizationId: run.authorizationId,
		command: "begin" as const,
	};
	const context = await manual.firstBeginContext(begin);
	if (!context) throw new Error("missing first begin context");
	expect(
		await manual.commitDelivery({ ...begin, deliveryDigest: "4".repeat(64) }),
	).toBe(true);
	expect(await manual.settleBegin(begin)).toBe("unknown");
	await use.executeInstallation({
		userId: "alice",
		identityRevision: "identity-r1",
		command: "status",
		authorizationId: run.authorizationId,
		requestId: "request",
		traceId: "trace",
	});
	const recovery = await claimFirst("begin_status");
	const attempt = {
		commandId: recovery.item.commandId,
		attemptId: recovery.attemptId,
		attemptOwner: "worker-a",
		authorizationId: run.authorizationId,
		command: "begin_status" as const,
	};
	expect(await manual.firstBeginContext(attempt)).toMatchObject({
		beginCommandId: begin.commandId,
	});
	expect(
		await manual.commitDelivery({ ...attempt, deliveryDigest: "6".repeat(64) }),
	).toBe(true);
	return {
		run,
		attempt,
		beginCommandId: begin.commandId,
		result: {
			schemaVersion: 1 as const,
			authorizationId: run.authorizationId,
			phase: "awaiting_callback" as const,
			expiresAt: Date.now() + 60_000,
			authorizationUrl: authorizationUrlFor(context.configuration),
		},
	};
}

/** A first begin whose callback mapping is committed; returns the stored state hash. */
async function mapFirstBegin(
	user = "alice",
	suffix = "a",
	worker = "worker-a",
) {
	const run = await prepareDelivered(user, suffix, worker);
	expect(await settlePrepared(run)).toBe("registered");
	const first = await claimFirst("begin", `execution-${suffix}`, worker);
	const attempt = {
		commandId: first.item.commandId,
		attemptId: first.attemptId,
		attemptOwner: worker,
		authorizationId: run.authorizationId,
		command: "begin" as const,
	};
	const context = await manual.firstBeginContext(attempt);
	if (!context) throw new Error("missing first begin context");
	expect(
		await manual.commitDelivery({ ...attempt, deliveryDigest: "4".repeat(64) }),
	).toBe(true);
	expect(
		await manual.settleBegin({
			...attempt,
			result: {
				schemaVersion: 1,
				authorizationId: run.authorizationId,
				phase: "awaiting_callback",
				expiresAt: Date.now() + 60_000,
				// Each installation gets its own state, as a real first begin does.
				authorizationUrl: authorizationUrlFor(
					context.configuration,
					randomBytes(32).toString("hex"),
				),
			},
		}),
	).toBe("mapped");
	const [row] =
		await client`select binding->'callback'->>'stateHash' as hash from platform.connection_installation_authorizations where id=${run.authorizationId}`;
	return { run, stateHash: row?.hash as string };
}

async function callbackStatus(authorizationId: string) {
	const [row] =
		await client`select binding->'callback'->>'status' as status from platform.connection_installation_authorizations where id=${authorizationId}`;
	return row?.status;
}

it("reads a mapped authorization link after the same begin was replayed", async () => {
	const { run } = await mapFirstBegin();
	const [receipt] =
		await client`select idempotency_key from platform.idempotency_records
		where scope_type='connection_installation' and command_type='begin' and result->>'authorizationId'=${run.authorizationId}`;
	const replay = await begin("alice", "a", receipt?.idempotency_key as string);
	expect(replay).not.toHaveProperty("authorizationUrl");
	const ready = await use.executeInstallation({
		userId: "alice",
		identityRevision: "identity-r1",
		command: "status",
		authorizationId: run.authorizationId,
		requestId: "request",
		traceId: "trace",
	});
	expect(ready).toMatchObject({
		status: "awaiting_confirmation",
		authorizationUrl: expect.any(String),
	});
});

/** Consumed first-begin callback and the original user's explicit confirm. */
it("persists the earlier OAuth deadline so a restarted Worker cannot refresh installation authority", async () => {
	const { run } = await mapFirstBegin();
	const [row] =
		await client`select expires_at,binding->'callback'->>'expiresAt' as oauth_expires_at from platform.connection_installation_authorizations where id=${run.authorizationId}`;
	expect(new Date(row?.expires_at as string).getTime()).toBe(
		Number(row?.oauth_expires_at),
	);
});

async function confirmed(user = "alice", suffix = "a", worker = "worker-a") {
	const { run, stateHash } = await mapFirstBegin(user, suffix, worker);
	const claimed = await use.callback.claim({ stateHash, now: Date.now() });
	expect(
		await use.callback.settle({
			stateHash,
			attemptId: claimed?.attemptId as string,
			now: Date.now(),
			status: "delivered",
		}),
	).toBe(true);
	const key = randomUUID();
	const projection = await use.executeInstallation({
		userId: user,
		identityRevision: "identity-r1",
		command: "confirm",
		authorizationId: run.authorizationId,
		idempotencyKey: key,
		requestId: "request",
		traceId: "trace",
	});
	expect(projection).toMatchObject({ manual: true, status: "confirmed" });
	return { run, key, user, suffix, worker };
}

it("preserves a confirmed installation after its delivery authorization expires without returning its link", async () => {
	const { run } = await confirmed();
	await client`update platform.connection_installation_authorizations
		set expires_at=clock_timestamp()-interval '1 second' where id=${run.authorizationId}`;
	await manual.listPending(32, ["execution-a"]);
	const status = await use.executeInstallation({
		userId: "alice",
		identityRevision: "identity-r1",
		command: "status",
		authorizationId: run.authorizationId,
		requestId: "request",
		traceId: "trace",
	});
	expect(status).toMatchObject({ status: "confirmed" });
	expect(status).not.toHaveProperty("authorizationUrl");
	expect(await expiryAudit(run.authorizationId)).toEqual([]);
});

/** Claims the logical confirm and opens phase 1 with a committed delivery. */
async function bindingReadback(flow: Awaited<ReturnType<typeof confirmed>>) {
	const confirm = await claimFirst(
		"confirm",
		`execution-${flow.suffix}`,
		flow.worker,
	);
	const attempt = {
		confirmCommandId: confirm.item.commandId,
		attemptId: confirm.attemptId,
		attemptOwner: flow.worker,
		authorizationId: flow.run.authorizationId,
	};
	const phase = await manual.openConfirmPhase({
		...attempt,
		phase: "confirm_binding_readback",
	});
	if (!phase) throw new Error("phase 1 not opened");
	const deliveryDigest = randomBytes(32).toString("hex");
	expect(
		await manual.commitDelivery({
			commandId: phase.phaseCommandId,
			attemptId: confirm.attemptId,
			attemptOwner: flow.worker,
			command: "confirm_binding_readback",
			authorizationId: flow.run.authorizationId,
			deliveryDigest,
		}),
	).toBe(true);
	return { ...attempt, phaseCommandId: phase.phaseCommandId, deliveryDigest };
}

/** The Host's phase-1 candidate for this installation (EP-1060 readback facts). */
async function candidateFor(
	flow: Awaited<ReturnType<typeof confirmed>>,
	phase: Awaited<ReturnType<typeof bindingReadback>>,
	principalId = "principal-a",
): Promise<ConnectionManualConfirmCandidateV1> {
	const [row] = await client`
		select client_id, consumer_id, instance_id, registration_key, descriptor_digest
		from platform.connection_manual_installations where authorization_id=${flow.run.authorizationId}`;
	const template = flow.run.template;
	return {
		schemaVersion: 1,
		principal: template.principal,
		reference: template.reference,
		authorizationId: template.authorizationId,
		confirmationRevision: template.confirmationRevision,
		association: template.association,
		confirm: {
			commandId: phase.confirmCommandId,
			phase: "binding_readback",
			phaseCommandId: phase.phaseCommandId,
			requestDigest: phase.deliveryDigest,
		},
		target: template.target,
		descriptorDigest: row?.descriptor_digest as string,
		supply: template.supply,
		exceptionPolicy: dynamic.principalMapping.policy,
		verified: {
			issuer: access.system.issuer,
			registrationKey: row?.registration_key as string,
			principalId,
			clientId: row?.client_id as string,
			consumerId: row?.consumer_id as string,
			instanceId: row?.instance_id as string,
			redirectUri: template.registration.redirectUri,
			resource: template.registration.resource,
			scope: "mcp",
			instanceStatus: "ACTIVE",
		},
	};
}

async function pinFacts(authorizationId: string) {
	const [row] = await client`select
		(select count(*)::int from platform.connection_principal_pins where released_at is null) as pins,
		(select count(*)::int from platform.connection_principal_pin_receipts where authorization_id=${authorizationId}) as receipts,
		(select a.status from platform.connection_installation_authorizations a where a.id=${authorizationId}) as status,
		(select m.revoke_state from platform.connection_manual_installations m where m.authorization_id=${authorizationId}) as revoke_state,
		(select string_agg(command || ':' || status, ',' order by command)
			from platform.connection_installation_commands
			where authorization_id=${authorizationId} and command like 'confirm%') as confirm`;
	return row;
}

describe("manual Owner EP-1060 install Store (§13.5.5–§13.5.7)", () => {
	it("creates a pre-registration authorization with one prepare and no link", async () => {
		const key = randomUUID();
		const projection = await begin("alice", "a", key);
		expect(projection).toMatchObject({
			manual: true,
			status: "awaiting_confirmation",
		});
		expect(projection).not.toHaveProperty("authorizationUrl");
		// Same key and request replays the same installation; it never duplicates.
		expect((await begin("alice", "a", key)).authorizationId).toBe(
			projection.authorizationId,
		);
		const commands =
			await client`select command, status from platform.connection_installation_commands where authorization_id=${projection.authorizationId}`;
		expect(commands).toEqual([{ command: "prepare", status: "pending" }]);
		// Confirm and the callback stay closed before the configuration is fixed.
		await expect(
			use.executeInstallation({
				userId: "alice",
				identityRevision: "identity-r1",
				command: "confirm",
				authorizationId: projection.authorizationId,
				idempotencyKey: randomUUID(),
				requestId: "request",
				traceId: "trace",
			}),
		).rejects.toMatchObject({ code: "denied" });
		// Another user cannot read or touch the installation.
		await expect(
			use.executeInstallation({
				userId: "bob",
				identityRevision: "identity-r1",
				command: "status",
				authorizationId: projection.authorizationId,
				requestId: "request",
				traceId: "trace",
			}),
		).rejects.toMatchObject({ code: "denied" });
		// The static path never returns a manual projection.
		await expect(
			use.execute({
				userId: "alice",
				identityRevision: "identity-r1",
				command: "begin",
				executionId: "execution-a",
				idempotencyKey: randomUUID(),
				requestId: "request",
				traceId: "trace",
			}),
		).rejects.toMatchObject({ code: "denied" });
	});

	it("is unavailable without an Owner manual association", async () => {
		await client`delete from platform.connection_manual_associations where agent_id='agent-a'`;
		await expect(begin()).rejects.toMatchObject({ code: "denied" });
	});

	// §13.5.1: a missing or invalid dynamic approval keeps the whole route closed.
	it.each([
		["no dynamic approval", undefined],
		[
			"an exception for another system access",
			{
				...dynamic,
				principalMapping: {
					...dynamic.principalMapping,
					systemAccessFingerprint: "a".repeat(64),
				},
			},
		],
		[
			"an exception without a Connection release",
			{
				...dynamic,
				principalMapping: {
					...dynamic.principalMapping,
					connectionRelease: undefined,
				},
			},
		],
		[
			"a mapping rule without a server resolver",
			{
				...dynamic,
				principalMapping: {
					schemaVersion: 1,
					kind: "principal_mapping",
					authority: { ref: "corp-identity", revision: "r1" },
					rule: { ref: "ldap-uid-to-connection-subject", revision: "r1" },
					issuer: system.issuer,
					resolution: { ref: "identity-adapter-ldap", revision: "r1" },
					systemAccessFingerprint: connectionSystemAccessFingerprintV1(system),
					approvalSource: systemApproval.source,
				},
			},
		],
	])("keeps the manual route closed with %s", (_name, value) => {
		const refused = (create: () => unknown) => {
			try {
				create();
			} catch (error) {
				return (error as { code?: string }).code;
			}
			return "constructed";
		};
		const input = { ...policy, dynamic: value } as never;
		expect(
			refused(
				() =>
					new PostgresConnectionManualInstallationStoreV1({
						databaseUrl: database.databaseUrl,
						directory,
						policy: input,
					}),
			),
		).toBe("unavailable");
		expect(
			refused(
				() =>
					new PostgresConnectionInstallationAuthorizationTransactionV1({
						databaseUrl: database.databaseUrl,
						directory,
						manualInstallation: input,
					}),
			),
		).toBe("unavailable");
	});

	// §13.5.1 exception item 3: uniqueness also counts Principals confirmed
	// outside the exception. Without the caller's server-resolved complete set
	// the route stays closed instead of treating it as an empty, verified set.
	it.each([
		["omitted", undefined],
		["null", null],
		["not a list", { issuer: system.issuer }],
	])(
		"keeps the manual route closed when the confirmed Principals are %s",
		(_name, value) => {
			const { confirmedPrincipals: _confirmed, ...rest } = policy;
			const input = (
				value === undefined ? rest : { ...rest, confirmedPrincipals: value }
			) as never;
			const refused = (create: () => { close(): Promise<void> }) => {
				try {
					void create().close();
				} catch (error) {
					return (error as { code?: string }).code;
				}
				return "constructed";
			};
			expect(
				refused(
					() =>
						new PostgresConnectionManualInstallationStoreV1({
							databaseUrl: database.databaseUrl,
							directory,
							policy: input,
						}),
				),
			).toBe("unavailable");
			expect(
				refused(
					() =>
						new PostgresConnectionInstallationAuthorizationTransactionV1({
							databaseUrl: database.databaseUrl,
							directory,
							manualInstallation: input,
						}),
				),
			).toBe("unavailable");
		},
	);

	// §13.5.1 item 8: after `notAfter` (database clock) the exception accepts no new
	// installation, and an installation begun before it binds no receipt.
	it("accepts no new installation and binds no receipt after the exception's notAfter", async () => {
		const expired = {
			...policy,
			dynamic: {
				...dynamic,
				principalMapping: {
					...dynamic.principalMapping,
					notAfter: "2026-01-01T00:00:00Z",
				},
			},
		};
		const lateInstallations =
			new PostgresConnectionInstallationAuthorizationTransactionV1({
				databaseUrl: database.databaseUrl,
				directory,
				manualInstallation: expired,
			});
		const lateManual = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: expired,
		});
		try {
			await expect(
				createConnectionInstallationAuthorizationV1({
					store: lateInstallations,
				}).executeInstallation({
					userId: "alice",
					identityRevision: "identity-r1",
					command: "begin",
					executionId: "execution-a",
					idempotencyKey: randomUUID(),
					requestId: "request",
					traceId: "trace",
				}),
			).rejects.toMatchObject({ code: "denied" });
			const [empty] = await client`select
				(select count(*)::int from platform.connection_installation_authorizations) as authorizations,
				(select count(*)::int from platform.connection_manual_installations) as installations,
				(select count(*)::int from platform.connection_installation_commands) as commands`;
			expect(empty).toEqual({
				authorizations: 0,
				installations: 0,
				commands: 0,
			});

			const run = await prepareDelivered();
			expect(
				await lateManual.settleRegistration({
					commandId: run.prepare.item.commandId,
					attemptId: run.prepare.attemptId,
					attemptOwner: "worker-a",
					command: "prepare",
					authorizationId: run.authorizationId,
					response: {
						schemaVersion: 1,
						outcome: "registered",
						commandId: run.prepare.item.commandId,
						receipt: receiptFor(run.template, run.registrationKey),
					},
				}),
			).toBe("unknown");
			const [row] = await client`
				select a.status, m.registration_state, m.configuration, m.descriptor, m.revoke_state
				from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				where a.id=${run.authorizationId}`;
			expect(row).toEqual({
				status: "revoked",
				registration_state: "closed",
				configuration: null,
				descriptor: null,
				revoke_state: "pending",
			});
			// The registered client is compensated with its original key; no begin exists.
			expect(
				(
					await client`select command, status from platform.connection_installation_commands
						where authorization_id=${run.authorizationId} order by created_at`
				).map(({ command, status }) => `${command}:${status}`),
			).toEqual(["prepare:completed", "revoke:pending"]);
		} finally {
			await lateManual.close();
			await lateInstallations.close();
		}
	});

	// PR-Agent on #4206: the static-only `execute` entry used to commit the manual
	// begin before refusing its projection. It now refuses before any write.
	it("refuses the manual route through the static-only entry before any write", async () => {
		const facts = async () => {
			const [row] = await client`select
				(select count(*)::int from platform.connection_installation_authorizations) as authorizations,
				(select count(*)::int from platform.connection_manual_installations) as installations,
				(select count(*)::int from platform.connection_installation_commands) as commands,
				(select count(*)::int from platform.idempotency_records where scope_type='connection_installation') as receipts,
				(select count(*)::int from platform.audit_events where action like 'connection.installation.%') as audits`;
			return row;
		};
		const before = await facts();
		const staticRequest = (
			command: "begin" | "confirm" | "status",
			authorizationId?: string,
		) =>
			use.execute({
				userId: "alice",
				identityRevision: "identity-r1",
				command,
				...(command === "begin"
					? { executionId: "execution-a" }
					: { authorizationId }),
				...(command === "status" ? {} : { idempotencyKey: randomUUID() }),
				requestId: "request",
				traceId: "trace",
			});
		await expect(staticRequest("begin")).rejects.toMatchObject({
			code: "denied",
		});
		expect(await facts()).toEqual(before);

		// Before and after the receipt CAS, the static entry neither reads back nor
		// enqueues a manual status, begin_status or confirm.
		const run = await prepareDelivered();
		const commands = () =>
			client`select command, status from platform.connection_installation_commands
				where authorization_id=${run.authorizationId} order by created_at, command`;
		const pending = await commands();
		for (const command of ["status", "confirm"] as const)
			await expect(
				staticRequest(command, run.authorizationId),
			).rejects.toMatchObject({ code: "denied" });
		expect(await commands()).toEqual(pending);
		expect(await settlePrepared(run)).toBe("registered");
		const bound = await commands();
		for (const command of ["status", "confirm"] as const)
			await expect(
				staticRequest(command, run.authorizationId),
			).rejects.toMatchObject({ code: "denied" });
		expect(await commands()).toEqual(bound);
		const [audits] =
			await client`select count(*)::int as n from platform.audit_events where details->>'authorizationId'=${run.authorizationId} and action='connection.installation.begin'`;
		expect(audits?.n).toBe(1);
	});

	it("claims Session installation commands under a separate Worker attempt", async () => {
		await begin();
		const pending = await manual.listPending(32, []);
		const id = pending[0]?.commandId as string;
		expect(
			await manual.claim({
				commandId: id,
				attemptId: randomUUID(),
				attemptOwner: "worker-b",
			}),
		).not.toBeNull();
		expect(
			await manual.claim({
				commandId: id,
				attemptId: randomUUID(),
				attemptOwner: "worker-a",
			}),
		).toBeNull();
	});

	it("rejects cross-user, cross-Agent, wrong-Pod and stale-claim templates before supply", async () => {
		const projection = await begin();
		const prepare = await claimFirst("prepare");
		for (const options of [
			{ user: "bob" },
			{ connectionAgentId: "connection-agent-b" },
			{ podUid: "other-pod" },
			{ claimFence: 2 },
		]) {
			const { template, registrationKey } = await templateFor(
				projection.authorizationId,
				options,
			);
			expect(
				await manual.fixSupply({
					commandId: prepare.item.commandId,
					attemptId: prepare.attemptId,
					attemptOwner: "worker-a",
					command: "prepare",
					template,
					registrationKey,
					supplyAttemptId: randomUUID(),
				}),
			).toBeNull();
		}
		const [row] =
			await client`select template, supply_state from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		expect(row).toEqual({ template: null, supply_state: "pending" });
	});

	it("reads back only the original supply attempt and the command's own sending digest", async () => {
		const run = await prepareDelivered();
		expect(await manual.readback(run.commandReadback)).toBe("allowed");
		for (const request of [
			{
				...run.readbackBase,
				purpose: "supply" as const,
				supply: { ...run.readbackBase.supply, attemptId: randomUUID() },
			},
			{
				...run.readbackBase,
				purpose: "supply" as const,
				templateDigest: "0".repeat(64),
			},
			{
				...run.readbackBase,
				purpose: "supply" as const,
				target: { ...run.template.target, podUid: "rebuilt-pod" },
			},
			{
				...run.readbackBase,
				purpose: "supply" as const,
				target: { ...run.template.target, resourceFence: 9 },
			},
			{
				...run.readbackBase,
				purpose: "supply" as const,
				principal: { kind: "user" as const, id: "bob" },
			},
			{
				...run.commandReadback,
				command: {
					...run.commandReadback.command,
					requestDigest: "1".repeat(64),
				},
			},
			{
				...run.commandReadback,
				command: { ...run.commandReadback.command, attemptId: randomUUID() },
			},
			{
				...run.commandReadback,
				command: { ...run.commandReadback.command, command: "status" as const },
			},
			{
				...run.commandReadback,
				command: {
					...run.commandReadback.command,
					registrationKeyHash: "2".repeat(64),
				},
			},
		])
			expect(await manual.readback(request)).toBe("denied");
		// A second delivery digest is never accepted for the same attempt.
		expect(
			await manual.commitDelivery({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				deliveryDigest: "3".repeat(64),
			}),
		).toBe(false);
	});

	it("keeps the original supply unknown when the Host reply outlasts authorization", async () => {
		const run = await fixSupply();
		await client`update platform.connection_installation_authorizations
			set expires_at=clock_timestamp()-interval '1 second' where id=${run.authorizationId}`;
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				supplyAttemptId: run.supplyAttemptId,
				outcome: "confirmed",
			}),
		).toBe(false);
		const [row] =
			await client`select m.supply_state, m.registration_key, c.status
			from platform.connection_manual_installations m join platform.connection_installation_commands c
			on c.authorization_id=m.authorization_id where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			supply_state: "unknown",
			registration_key: run.registrationKey,
			status: "unknown",
		});
	});

	it("keeps supply unknown when authorization readback outlasts the recovery attempt", async () => {
		const run = await fixSupply();
		const { authorizationId, supplyAttemptId } = run;
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId,
				supplyAttemptId,
				outcome: "unknown",
			}),
		).toBe(true);
		const requestStatus = () =>
			use.executeInstallation({
				userId: "alice",
				identityRevision: "identity-r1",
				command: "status",
				authorizationId,
				requestId: "request",
				traceId: "trace",
			});
		await requestStatus();
		const recovery = await claimFirst("status");
		const attempt = {
			commandId: recovery.item.commandId,
			attemptId: recovery.attemptId,
			attemptOwner: "worker-a",
			authorizationId,
		};
		expect(
			await manual.commitDelivery({
				...attempt,
				command: "status",
				deliveryDigest: "5".repeat(64),
			}),
		).toBe(true);
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()+interval '1 second' where id=${attempt.commandId}`;
		let observedLive = false;
		beforeResolveUser = async () => {
			const [row] =
				await client`select attempt_expires_at > clock_timestamp() as live
				from platform.connection_installation_commands where id=${attempt.commandId}`;
			observedLive = row?.live === true;
			await vi.waitFor(
				async () => {
					const [current] =
						await client`select attempt_expires_at <= clock_timestamp() as expired
					from platform.connection_installation_commands where id=${attempt.commandId}`;
					expect(current?.expired).toBe(true);
				},
				{ timeout: 3000, interval: 20 },
			);
		};
		try {
			await manual.recoverSupply({
				...attempt,
				supplyAttemptId,
				confirmed: true,
			});
		} finally {
			beforeResolveUser = undefined;
		}
		expect(observedLive).toBe(true);
		const [row] =
			await client`select m.supply_state, m.registration_state, p.status as prepare, s.status as status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands p on p.authorization_id=m.authorization_id
			join platform.connection_installation_commands s on s.authorization_id=m.authorization_id
			where p.id=${run.prepare.item.commandId} and s.id=${attempt.commandId}`;
		expect(row).toEqual({
			supply_state: "unknown",
			registration_state: "pending",
			prepare: "unknown",
			status: "unknown",
		});
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		await expect(requestStatus()).resolves.not.toHaveProperty(
			"authorizationUrl",
		);
		const retry = await claimFirst("status");
		expect(retry.claimed?.installation).toMatchObject({
			registrationKey: run.registrationKey,
			supplyAttemptId,
			supplyState: "unknown",
		});
	});

	it("binds the configuration only after a deep-matching receipt CAS and enqueues one first begin", async () => {
		const run = await prepareDelivered();
		const receipt = receiptFor(run.template, run.registrationKey);
		expect(
			await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt,
				},
			}),
		).toBe("registered");
		// A replayed or late receipt for the same attempt is stale.
		expect(
			await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt: receiptFor(run.template, run.registrationKey),
				},
			}),
		).toBe("stale");
		const [row] =
			await client`select a.status, a.binding, m.registration_state, m.client_id, m.configuration from platform.connection_installation_authorizations a join platform.connection_manual_installations m on m.authorization_id=a.id where a.id=${run.authorizationId}`;
		expect(row?.status).toBe("awaiting_confirmation");
		expect(row?.registration_state).toBe("registered");
		expect(row?.client_id).toBe(receipt.clientId);
		const configuration = row?.configuration as {
			clientId: string;
			runtimeOrigin: string;
			ref: string;
			revision: string;
		};
		expect(configuration).toMatchObject({
			clientId: receipt.clientId,
			runtimeOrigin: run.template.target.runtimeOrigin,
		});
		expect(
			((row as { binding: unknown }).binding as { scope: unknown }).scope,
		).toMatchObject({
			oauthConfiguration: {
				ref: configuration.ref,
				revision: configuration.revision,
			},
		});
		// Core status now reselects the bound per-install configuration.
		const status = await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		expect(status).toMatchObject({ status: "awaiting_confirmation" });
		expect(status).not.toHaveProperty("authorizationUrl");
		const pending = await manual.listPending(32, ["execution-a"]);
		expect(pending.map((entry) => entry.command)).toEqual(["begin"]);
		// The static drain never sees manual installations.
		expect(await installations.listPending(32, ["execution-a"])).toEqual([]);
	});

	it.each(["unlink", "replace"] as const)(
		"settles an in-flight receipt without a deadlock during Owner %s",
		async (operation) => {
			const run = await prepareDelivered();
			const ownerLocked = Promise.withResolvers<void>();
			const releaseOwner = Promise.withResolvers<void>();
			const owner = associations.execute(async (tx) => {
				await tx.current("agent-a");
				ownerLocked.resolve();
				await releaseOwner.promise;
				return operation === "unlink"
					? tx.deleteManual("agent-a", 1)
					: tx.saveManual({
							agentId: "agent-a",
							ownerId: "owner",
							connectionAgentId: "connection-agent-new",
							credentialFingerprint: randomBytes(32).toString("hex"),
							expectedRevision: 1,
							encrypt: ({ agentId, ownerId, associationRevision }) => ({
								schemaVersion: 1,
								agentId,
								ownerId,
								secretVersion: associationRevision,
								crypto: { dekFingerprint: randomBytes(32).toString("hex") },
							}),
						});
			});
			await ownerLocked.promise;
			const settlement = settlePrepared(run);
			const done = Promise.allSettled([owner, settlement]);
			try {
				await vi.waitFor(
					async () => {
						const waiting = await client`select pid from pg_stat_activity
						where datname=current_database() and cardinality(pg_blocking_pids(pid))>0`;
						expect(waiting).toHaveLength(1);
					},
					{ timeout: 3000, interval: 20 },
				);
			} finally {
				releaseOwner.resolve();
				await done;
			}
			expect(await done).toEqual([
				{ status: "fulfilled", value: operation === "unlink" ? true : 2 },
				{ status: "fulfilled", value: "unknown" },
			]);
			const [row] =
				await client`select a.status, m.supply_state, m.configuration, m.registration_key
				from platform.connection_manual_installations m join platform.connection_installation_authorizations a on a.id=m.authorization_id
				where m.authorization_id=${run.authorizationId}`;
			expect(row).toMatchObject({
				status: "revoked",
				supply_state: "closed",
				configuration: null,
				registration_key: run.registrationKey,
			});
			expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		},
	);

	it("keeps a receipt out of begin if the settlement lock wait outlasts the attempt", async () => {
		const run = await prepareDelivered();
		const blocker = await client.reserve();
		let completed: ReturnType<typeof settlePrepared> | undefined;
		try {
			const lockScope = JSON.stringify([
				"connection-manual-consumer",
				"agent-a",
				1,
			]);
			const [lock] =
				await blocker`select pg_backend_pid() as pid, pg_advisory_lock(hashtextextended(${lockScope},0))`;
			await client`update platform.connection_installation_commands
				set attempt_expires_at=clock_timestamp()+interval '1 second' where id=${run.prepare.item.commandId}`;
			completed = settlePrepared(run);
			void completed.catch(() => undefined);
			await vi.waitFor(
				async () => {
					const waiting =
						await client`select pid from pg_stat_activity where ${lock?.pid}=any(pg_blocking_pids(pid))`;
					expect(waiting).toHaveLength(1);
				},
				{ timeout: 3000, interval: 20 },
			);
			await vi.waitFor(
				async () => {
					const [row] =
						await client`select attempt_expires_at <= clock_timestamp() as expired
					from platform.connection_installation_commands where id=${run.prepare.item.commandId}`;
					expect(row?.expired).toBe(true);
				},
				{ timeout: 3000, interval: 20 },
			);
			await blocker`select pg_advisory_unlock(hashtextextended(${lockScope},0))`;
		} finally {
			await blocker`select pg_advisory_unlock_all()`;
			blocker.release();
			await completed?.catch(() => undefined);
		}
		await expect(completed).resolves.toBe("unknown");
		const [row] =
			await client`select m.registration_state, m.consumer_id, m.configuration,
			m.registration_key, c.status from platform.connection_manual_installations m
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			registration_state: "unknown",
			consumer_id: null,
			configuration: null,
			registration_key: run.registrationKey,
			status: "unknown",
		});
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		const status = await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		expect(status).toMatchObject({ manual: true, status: "unknown" });
		const recovery = await claimFirst("status");
		expect(recovery.claimed?.installation.registrationKey).toBe(
			run.registrationKey,
		);
	});

	it("pins one Consumer when two installations settle concurrently", async () => {
		const first = await prepareDelivered();
		const second = await prepareDelivered("bob", "bob", "worker-b");
		const settle = (run: typeof first, consumerId: string) =>
			manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: run.commandReadback.command.attemptOwner,
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt: receiptFor(run.template, run.registrationKey, {
						consumerId,
					}),
				},
			});

		// Pause each successful update after its Consumer check. Observe both
		// transactions waiting before allowing the first one to commit.
		await client`create function platform.pause_consumer_settlement() returns trigger
			language plpgsql as $$
			begin
				perform pg_advisory_xact_lock(4206, 4199);
				return new;
			end
			$$`;
		await client`create trigger pause_consumer_settlement before update on platform.connection_manual_installations
			for each row when (new.registration_state = 'registered')
			execute function platform.pause_consumer_settlement()`;
		const pending: ReturnType<typeof settle>[] = [];
		const blocker = await client.reserve();
		try {
			const [lock] =
				await blocker`select pg_backend_pid() as pid, pg_advisory_lock(4206, 4199)`;
			pending.push(settle(first, "consumer-first"));
			await vi.waitFor(
				async () => {
					const blocked = await client`select pid from pg_stat_activity
					where ${lock?.pid} = any(pg_blocking_pids(pid))`;
					expect(blocked).toHaveLength(1);
				},
				{ timeout: 3000, interval: 20 },
			);
			pending.push(settle(second, "consumer-second"));
			await vi.waitFor(
				async () => {
					const [blocked] =
						await client`select count(*)::int as count from pg_locks
					where database = (select oid from pg_database where datname = current_database())
						and locktype = 'advisory' and not granted`;
					expect(blocked?.count).toBe(2);
				},
				{ timeout: 3000, interval: 20 },
			);
		} finally {
			await blocker`select pg_advisory_unlock(4206, 4199)`;
			blocker.release();
			await Promise.allSettled(pending);
			await client`drop trigger pause_consumer_settlement on platform.connection_manual_installations`;
			await client`drop function platform.pause_consumer_settlement()`;
		}
		expect(await Promise.all(pending)).toEqual(["registered", "unknown"]);

		const [accepted] =
			await client`select registration_state, consumer_id from platform.connection_manual_installations where authorization_id=${first.authorizationId}`;
		expect(accepted).toMatchObject({
			registration_state: "registered",
			consumer_id: "consumer-first",
		});
		const [rejected] = await client`
			select a.status, m.registration_state, m.consumer_id, m.configuration, m.revoke_state,
				m.receipt->>'consumerId' as rejected_consumer
			from platform.connection_manual_installations m
			join platform.connection_installation_authorizations a on a.id=m.authorization_id
			where m.authorization_id=${second.authorizationId}`;
		expect(rejected).toMatchObject({
			status: "revoked",
			registration_state: "closed",
			consumer_id: null,
			configuration: null,
			revoke_state: "pending",
			rejected_consumer: "consumer-second",
		});
		expect(
			(await manual.listPending(32, ["execution-a", "execution-bob"])).map(
				({ command, authorizationId }) => [command, authorizationId],
			),
		).toEqual(
			expect.arrayContaining([
				["begin", first.authorizationId],
				["revoke", second.authorizationId],
			]),
		);
		const next = await prepareDelivered();
		expect(await settle(next, "consumer-first")).toBe("registered");
	});

	it("never binds a mismatching, replaced or late receipt", async () => {
		for (const override of [
			{ redirectUri: "https://other.test/callback" },
			{ principalId: "connection-principal" },
			{ clientStatus: "REVOKED" },
			{ registrationKey: "mi-other-key-000000" },
		]) {
			const run = await prepareDelivered();
			const result = await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt: receiptFor(run.template, run.registrationKey, override),
				},
			});
			expect(result).toBe("unknown");
			const [row] =
				await client`select a.status, m.registration_state, m.configuration from platform.connection_installation_authorizations a join platform.connection_manual_installations m on m.authorization_id=a.id where a.id=${run.authorizationId}`;
			expect(row?.configuration).toBeNull();
			expect(row?.status).not.toBe("awaiting_confirmation");
			expect(
				(await manual.listPending(32, ["execution-a"])).map(
					(entry) => entry.command,
				),
			).not.toContain("begin");
			await client`delete from platform.connection_manual_installations`;
			await client`delete from platform.connection_installation_commands`;
			await client`delete from platform.connection_installation_authorizations`;
		}
		// Unbind before the receipt arrives: the late receipt cannot reopen anything.
		const run = await prepareDelivered();
		expect(
			await associations.execute((transaction) =>
				transaction.deleteManual("agent-a", 1),
			),
		).toBe(true);
		expect(
			await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt: receiptFor(run.template, run.registrationKey),
				},
			}),
		).toBe("unknown");
		const [row] =
			await client`select a.status, m.supply_state, m.revoke_state, m.configuration, m.registration_key from platform.connection_installation_authorizations a join platform.connection_manual_installations m on m.authorization_id=a.id where a.id=${run.authorizationId}`;
		expect(row).toMatchObject({
			status: "revoked",
			supply_state: "closed",
			revoke_state: "unknown",
			configuration: null,
			registration_key: run.registrationKey,
		});
		expect(await manual.readback(run.commandReadback)).toBe("denied");
	});

	it("keeps a lost prepare unknown and verifies only through a user-requested status", async () => {
		const run = await prepareDelivered();
		expect(
			await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
			}),
		).toBe("unknown");
		// No automatic retry: nothing is pending until the original user asks.
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		const projection = await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		expect(projection).toMatchObject({ manual: true, status: "unknown" });
		const status = await claimFirst("status");
		expect(status.claimed?.installation.registrationKey).toBe(
			run.registrationKey,
		);
		// Status never receives ciphertext, even for the original supply attempt.
		expect(
			await manual.fixSupply({
				commandId: status.item.commandId,
				attemptId: status.attemptId,
				attemptOwner: "worker-a",
				command: "status",
				template: run.template,
				registrationKey: run.registrationKey,
				supplyAttemptId: run.supplyAttemptId,
			}),
		).toBeNull();
		expect(
			await manual.fixSupply({
				commandId: status.item.commandId,
				attemptId: status.attemptId,
				attemptOwner: "worker-a",
				command: "status",
				template: run.template,
				registrationKey: run.registrationKey,
				supplyAttemptId: randomUUID(),
			}),
		).toBeNull();
		const digest = connectionInstallCommandDigestV1({
			schemaVersion: 1,
			command: "status",
			commandId: status.item.commandId,
			attemptId: status.attemptId,
			attemptOwner: "worker-a",
			template: run.template,
			supplyAttemptId: run.supplyAttemptId,
			registrationKey: run.registrationKey,
		});
		expect(
			await manual.commitDelivery({
				commandId: status.item.commandId,
				attemptId: status.attemptId,
				attemptOwner: "worker-a",
				command: "status",
				authorizationId: run.authorizationId,
				deliveryDigest: digest,
			}),
		).toBe(true);
		expect(
			await manual.readback({
				...run.commandReadback,
				command: {
					...run.commandReadback.command,
					commandId: status.item.commandId,
					attemptId: status.attemptId,
					command: "status",
					requestDigest: digest,
				},
			}),
		).toBe("allowed");
		expect(
			await manual.settleRegistration({
				commandId: status.item.commandId,
				attemptId: status.attemptId,
				attemptOwner: "worker-a",
				command: "status",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: status.item.commandId,
					receipt: receiptFor(run.template, run.registrationKey),
				},
			}),
		).toBe("registered");
	});

	it("keeps begin unknown when authorization readback outlasts the attempt", async () => {
		const run = await prepareDelivered();
		expect(await settlePrepared(run)).toBe("registered");
		const first = await claimFirst("begin");
		const attempt = {
			commandId: first.item.commandId,
			attemptId: first.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "begin" as const,
		};
		const context = await manual.firstBeginContext(attempt);
		if (!context) throw new Error("missing first begin context");
		const { configuration } = context;
		expect(
			await manual.commitDelivery({
				...attempt,
				deliveryDigest: "4".repeat(64),
			}),
		).toBe(true);
		const url = new URL(configuration.authorizationEndpoint);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: configuration.clientId,
			redirect_uri: configuration.callbackUrl,
			state: "b".repeat(64),
			scope: "mcp",
			resource: configuration.resource,
			code_challenge_method: "S256",
			code_challenge: "c".repeat(43),
		}).toString();
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()+interval '1 second' where id=${attempt.commandId}`;
		let observedLive = false;
		beforeResolveUser = async () => {
			const [row] =
				await client`select attempt_expires_at > clock_timestamp() as live
				from platform.connection_installation_commands where id=${attempt.commandId}`;
			observedLive = row?.live === true;
			await vi.waitFor(
				async () => {
					const [current] =
						await client`select attempt_expires_at <= clock_timestamp() as expired
					from platform.connection_installation_commands where id=${attempt.commandId}`;
					expect(current?.expired).toBe(true);
				},
				{ timeout: 3000, interval: 20 },
			);
		};
		let outcome: Awaited<ReturnType<typeof manual.settleBegin>>;
		try {
			outcome = await manual.settleBegin({
				...attempt,
				result: {
					schemaVersion: 1,
					authorizationId: run.authorizationId,
					phase: "awaiting_callback",
					expiresAt: Date.now() + 60_000,
					authorizationUrl: url.toString(),
				},
			});
		} finally {
			beforeResolveUser = undefined;
		}
		expect(observedLive).toBe(true);
		expect(outcome).toBe("unknown");
		const [row] =
			await client`select m.registration_key, c.status, a.binding->'callback' as callback,
			a.binding->>'authorizationUrl' as url
			from platform.connection_manual_installations m
			join platform.connection_installation_authorizations a on a.id=m.authorization_id
			join platform.connection_installation_commands c on c.authorization_id=a.id
			where c.id=${attempt.commandId}`;
		expect(row).toEqual({
			registration_key: run.registrationKey,
			status: "unknown",
			callback: null,
			url: null,
		});
		const status = await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		expect(status).not.toHaveProperty("authorizationUrl");
		const recovery = await claimFirst("begin_status");
		const recoveryContext = await manual.firstBeginContext({
			commandId: recovery.item.commandId,
			attemptId: recovery.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "begin_status",
		});
		expect(recoveryContext).toMatchObject({
			beginCommandId: attempt.commandId,
			registrationKey: run.registrationKey,
		});
	});

	it.each(["unlink pending", "replace in-flight"] as const)(
		"archives compensation under its original key on Owner %s",
		async (scenario) => {
			const first = await prepareDelivered();
			expect(await settlePrepared(first)).toBe("registered");
			const run = await prepareDelivered("bob", "bob", "worker-b");
			expect(
				await settlePrepared(run, { consumerId: "consumer-conflict" }),
			).toBe("unknown");
			const pending = (await manual.listPending(32, ["execution-bob"])).find(
				(entry) => entry.command === "revoke",
			);
			if (!pending) throw new Error("missing pending compensation");
			const claimed =
				scenario === "replace in-flight"
					? await claimFirst("revoke", "execution-bob", "worker-b")
					: undefined;
			if (claimed) {
				expect(
					await manual.commitDelivery({
						commandId: pending.commandId,
						attemptId: claimed.attemptId,
						attemptOwner: "worker-b",
						command: "revoke",
						authorizationId: run.authorizationId,
						deliveryDigest: "7".repeat(64),
					}),
				).toBe(true);
				expect(
					await associations.execute((tx) =>
						tx.saveManual({
							agentId: "agent-a",
							ownerId: "owner",
							connectionAgentId: "connection-agent-new",
							credentialFingerprint: randomBytes(32).toString("hex"),
							expectedRevision: 1,
							encrypt: ({ agentId, ownerId, associationRevision }) => ({
								schemaVersion: 1,
								agentId,
								ownerId,
								secretVersion: associationRevision,
								crypto: { dekFingerprint: randomBytes(32).toString("hex") },
							}),
						}),
					),
				).toBe(2);
				expect(
					await manual.settleRevoke({
						commandId: pending.commandId,
						attemptId: claimed.attemptId,
						attemptOwner: "worker-b",
						authorizationId: run.authorizationId,
						response: {
							schemaVersion: 1,
							commandId: pending.commandId,
							outcome: "revoked",
						},
					}),
				).toBe("stale");
			} else {
				expect(
					await associations.execute((tx) => tx.deleteManual("agent-a", 1)),
				).toBe(true);
			}
			const [row] =
				await client`select m.registration_key, m.revoke_state, m.supply_state,
			m.receipt->>'consumerId' as consumer, c.status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${pending.commandId}`;
			expect(row).toEqual({
				registration_key: run.registrationKey,
				revoke_state: "unknown",
				supply_state: "closed",
				consumer: "consumer-conflict",
				status: "unknown",
			});
			expect(await manual.listPending(32, ["execution-bob"])).toEqual([]);
		},
	);

	it("keeps revoke unknown when the command row lock outlasts the attempt", async () => {
		expect(await settlePrepared(await prepareDelivered())).toBe("registered");
		const run = await prepareDelivered("bob", "bob", "worker-b");
		expect(await settlePrepared(run, { consumerId: "consumer-conflict" })).toBe(
			"unknown",
		);
		const { item, attemptId, claimed } = await claimFirst(
			"revoke",
			"execution-bob",
			"worker-b",
		);
		const receipt = claimed?.installation.receipt;
		expect(receipt).toMatchObject({ consumerId: "consumer-conflict" });
		const attempt = {
			commandId: item.commandId,
			attemptId,
			attemptOwner: "worker-b",
			authorizationId: run.authorizationId,
		};
		expect(
			await manual.commitDelivery({
				...attempt,
				command: "revoke",
				deliveryDigest: "8".repeat(64),
			}),
		).toBe(true);
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()+interval '1 second' where id=${attempt.commandId}`;
		let settlement: ReturnType<typeof manual.settleRevoke> | undefined;
		await client.begin(async (tx) => {
			const [lock] =
				await tx`select pg_backend_pid() as pid from platform.connection_installation_commands
				where id=${attempt.commandId} for update`;
			settlement = manual.settleRevoke({
				...attempt,
				response: {
					schemaVersion: 1,
					commandId: attempt.commandId,
					outcome: "revoked",
				},
			});
			void settlement.catch(() => undefined);
			await vi.waitFor(
				async () => {
					const waiting =
						await client`select pid from pg_stat_activity where ${lock?.pid}=any(pg_blocking_pids(pid))`;
					expect(waiting).toHaveLength(1);
				},
				{ timeout: 3000, interval: 20 },
			);
			const [live] =
				await client`select attempt_expires_at > clock_timestamp() as live
				from platform.connection_installation_commands where id=${attempt.commandId}`;
			expect(live?.live).toBe(true);
			await vi.waitFor(
				async () => {
					const [row] =
						await client`select attempt_expires_at + interval '150 milliseconds' <= clock_timestamp() as expired
					from platform.connection_installation_commands where id=${attempt.commandId}`;
					expect(row?.expired).toBe(true);
				},
				{ timeout: 3000, interval: 20 },
			);
		});
		await expect(settlement).resolves.toBe("unknown");
		const [row] =
			await client`select m.registration_key, m.revoke_state, m.supply_state, m.receipt, c.status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${attempt.commandId}`;
		expect(row).toEqual({
			registration_key: run.registrationKey,
			revoke_state: "unknown",
			supply_state: "closed",
			receipt,
			status: "unknown",
		});
		expect(await manual.listPending(32, ["execution-bob"])).toEqual([]);
	});

	it("persists the first begin mapping once and recovers a lost begin read-only", async () => {
		const run = await prepareDelivered();
		const receipt = receiptFor(run.template, run.registrationKey);
		await manual.settleRegistration({
			commandId: run.prepare.item.commandId,
			attemptId: run.prepare.attemptId,
			attemptOwner: "worker-a",
			command: "prepare",
			authorizationId: run.authorizationId,
			response: {
				schemaVersion: 1,
				outcome: "registered",
				commandId: run.prepare.item.commandId,
				receipt,
			},
		});
		const first = await claimFirst("begin");
		const context = await manual.firstBeginContext({
			commandId: first.item.commandId,
			attemptId: first.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "begin",
		});
		expect(context?.receipt).toEqual(receipt);
		const configuration = context?.configuration as NonNullable<
			typeof context
		>["configuration"];
		// §13.5.6: the descriptor fixed with the configuration names this install's
		// receipt, configuration and supply, and the exception policy (first pin: none).
		const descriptor = context?.descriptor as NonNullable<
			typeof context
		>["descriptor"];
		expect(descriptor).toEqual({
			schemaVersion: 1,
			readbackContract: dynamic.readbackContract,
			registrationKey: run.registrationKey,
			consumerId: receipt.consumerId,
			clientId: receipt.clientId,
			instanceId: receipt.instanceId,
			configuration: {
				ref: configuration.ref,
				revision: configuration.revision,
				digest: connectionInstallConfigurationDigestV1(configuration),
			},
			principalMapping: {
				kind: "consistency-exception-v1",
				policy: dynamic.principalMapping.policy,
				pinnedPrincipalId: null,
			},
			publicationContract: dynamic.publicationContract,
			supply: run.template.supply,
		});
		expect(
			await manual.commitDelivery({
				commandId: first.item.commandId,
				attemptId: first.attemptId,
				attemptOwner: "worker-a",
				command: "begin",
				authorizationId: run.authorizationId,
				deliveryDigest: "4".repeat(64),
			}),
		).toBe(true);
		const beginReadback = {
			...run.commandReadback,
			command: {
				...run.commandReadback.command,
				commandId: first.item.commandId,
				attemptId: first.attemptId,
				command: "begin" as const,
				requestDigest: "4".repeat(64),
				configurationDigest:
					connectionInstallConfigurationDigestV1(configuration),
				receiptDigest: connectionRegistrationReceiptDigestV1(receipt),
				descriptorDigest: connectionManualInstallDescriptorDigestV1(descriptor),
			},
		};
		expect(await manual.readback(beginReadback)).toBe("allowed");
		for (const replaced of [
			{ configurationDigest: "5".repeat(64) },
			{ descriptorDigest: "5".repeat(64) },
			{ descriptorDigest: undefined },
		])
			expect(
				await manual.readback({
					...beginReadback,
					command: { ...beginReadback.command, ...replaced },
				}),
			).toBe("denied");
		// The begin response is lost: unknown, no link, no automatic resend.
		expect(
			await manual.settleBegin({
				commandId: first.item.commandId,
				attemptId: first.attemptId,
				attemptOwner: "worker-a",
				command: "begin",
				authorizationId: run.authorizationId,
			}),
		).toBe("unknown");
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		const recovery = await claimFirst("begin_status");
		const recoveryContext = await manual.firstBeginContext({
			commandId: recovery.item.commandId,
			attemptId: recovery.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "begin_status",
		});
		expect(recoveryContext?.beginCommandId).toBe(first.item.commandId);
		await manual.commitDelivery({
			commandId: recovery.item.commandId,
			attemptId: recovery.attemptId,
			attemptOwner: "worker-a",
			command: "begin_status",
			authorizationId: run.authorizationId,
			deliveryDigest: "6".repeat(64),
		});
		const state = "b".repeat(64);
		const url = new URL(configuration.authorizationEndpoint);
		url.search = new URLSearchParams({
			response_type: "code",
			client_id: configuration.clientId,
			redirect_uri: configuration.callbackUrl,
			state,
			scope: "mcp",
			resource: configuration.resource,
			code_challenge_method: "S256",
			code_challenge: "c".repeat(43),
		}).toString();
		expect(
			await manual.settleBegin({
				commandId: recovery.item.commandId,
				attemptId: recovery.attemptId,
				attemptOwner: "worker-a",
				command: "begin_status",
				authorizationId: run.authorizationId,
				result: {
					schemaVersion: 1,
					authorizationId: run.authorizationId,
					phase: "awaiting_callback",
					expiresAt: Date.now() + 60_000,
					authorizationUrl: url.toString(),
				},
			}),
		).toBe("mapped");
		const status = await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId: run.authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		expect(status).toMatchObject({ authorizationUrl: url.toString() });
		const [row] =
			await client`select binding->'callback'->>'stateHash' as hash, binding->'callback'->>'runtimeOrigin' as origin from platform.connection_installation_authorizations where id=${run.authorizationId}`;
		expect(row?.origin).toBe(run.template.target.runtimeOrigin);
		expect(row?.hash).toMatch(/^[a-f0-9]{64}$/);
		const callbackRequest = { stateHash: row?.hash as string, now: Date.now() };
		expect(await use.callback.claim(callbackRequest)).toMatchObject({
			authorizationId: run.authorizationId,
			runtimeOrigin: run.template.target.runtimeOrigin,
			issuer: "https://connection.test/",
		});
		expect(await use.callback.claim(callbackRequest)).toBeNull();
	});

	it("fixes no supply when the directory read outlasts authorization", async () => {
		const projection = await begin();
		const prepare = await claimFirst("prepare");
		const { template, registrationKey } = await templateFor(
			projection.authorizationId,
		);
		await client`update platform.connection_installation_authorizations
			set expires_at=clock_timestamp()+interval '1 second' where id=${projection.authorizationId}`;
		waitDuringRead(
			() => client`select expires_at <= clock_timestamp() as expired
				from platform.connection_installation_authorizations where id=${projection.authorizationId}`,
		);
		try {
			expect(
				await manual.fixSupply({
					commandId: prepare.item.commandId,
					attemptId: prepare.attemptId,
					attemptOwner: "worker-a",
					command: "prepare",
					template,
					registrationKey,
					supplyAttemptId: randomUUID(),
				}),
			).toBeNull();
		} finally {
			beforeResolveUser = undefined;
		}
		const [row] =
			await client`select template, supply_state from platform.connection_manual_installations where authorization_id=${projection.authorizationId}`;
		expect(row).toEqual({ template: null, supply_state: "pending" });
	});

	// PR-Agent "Partial state commit": an Owner unlink or replace after the claim
	// never leaves a fixed template sending without the ciphertext it fixed.
	it.each([
		["unlink", "before"],
		["unlink", "during"],
		["replace", "before"],
		["replace", "during"],
	] as const)(
		"leaves no half-fixed supply when the Owner %s lands %s fixSupply",
		async (operation, order) => {
			const projection = await begin();
			const prepare = await claimFirst("prepare");
			const { template, registrationKey } = await templateFor(
				projection.authorizationId,
			);
			const supplyAttemptId = randomUUID();
			const supply = () =>
				manual.fixSupply({
					commandId: prepare.item.commandId,
					attemptId: prepare.attemptId,
					attemptOwner: "worker-a",
					command: "prepare",
					template,
					registrationKey,
					supplyAttemptId,
				});
			const ownerWrite = () =>
				associations.execute<boolean | number | null>((tx) =>
					operation === "unlink"
						? tx.deleteManual("agent-a", 1)
						: tx.saveManual({
								agentId: "agent-a",
								ownerId: "owner",
								connectionAgentId: "connection-agent-new",
								credentialFingerprint: randomBytes(32).toString("hex"),
								expectedRevision: 1,
								encrypt: ({ agentId, ownerId, associationRevision }) => ({
									schemaVersion: 1,
									agentId,
									ownerId,
									secretVersion: associationRevision,
									crypto: { dekFingerprint: randomBytes(32).toString("hex") },
								}),
							}),
				);
			let fixed: Awaited<ReturnType<typeof supply>>;
			let owner: Awaited<ReturnType<typeof ownerWrite>>;
			if (order === "before") {
				owner = await ownerWrite();
				fixed = await supply();
			} else {
				// fixSupply holds the association share lock through its directory read.
				const reading = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				beforeResolveUser = async () => {
					beforeResolveUser = undefined;
					reading.resolve();
					await release.promise;
				};
				const supplying = supply();
				await reading.promise;
				const writing = ownerWrite();
				try {
					await vi.waitFor(
						async () => {
							const waiting = await client`select pid from pg_stat_activity
							where datname=current_database() and cardinality(pg_blocking_pids(pid))>0`;
							expect(waiting).toHaveLength(1);
						},
						{ timeout: 3000, interval: 20 },
					);
				} finally {
					beforeResolveUser = undefined;
					release.resolve();
				}
				[fixed, owner] = await Promise.all([supplying, writing]);
			}
			expect(owner).toBe(operation === "unlink" ? true : 2);
			const state = () => client`
				select a.status, m.template is not null as fixed, m.supply_attempt_id,
					m.supply_state, m.registration_state, c.status as command
				from platform.connection_manual_installations m
				join platform.connection_installation_authorizations a on a.id=m.authorization_id
				join platform.connection_installation_commands c on c.id=${prepare.item.commandId}
				where m.authorization_id=${projection.authorizationId}`;
			if (order === "before") {
				// Nothing was fixed: the Owner closed the unsupplied installation first.
				expect(fixed).toBeNull();
				expect(await state()).toEqual([
					{
						status: "revoked",
						fixed: false,
						supply_attempt_id: null,
						supply_state: "pending",
						registration_state: "closed",
						command: "pending",
					},
				]);
			} else {
				// The Owner waited for the fixed row and its ciphertext, then closed the supply.
				expect(fixed?.binding).toEqual({
					agentId: "agent-a",
					ownerId: "owner",
					associationRevision: 1,
				});
				expect(await state()).toEqual([
					{
						status: "revoked",
						fixed: true,
						supply_attempt_id: supplyAttemptId,
						supply_state: "closed",
						registration_state: "closed",
						command: "pending",
					},
				]);
			}
			// The expired attempt closes as unknown; nothing is left sending or pending.
			await client`update platform.connection_installation_commands
				set attempt_expires_at=clock_timestamp()-interval '1 second' where id=${prepare.item.commandId}`;
			expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
			const [closed] = await state();
			expect(closed).toMatchObject({
				status: "revoked",
				supply_state: order === "before" ? "pending" : "closed",
				registration_state: "closed",
				command: "unknown",
			});
		},
	);

	it("keeps the original supply unknown when the original claim is re-claimed during Host supply", async () => {
		const run = await fixSupply();
		await reclaim();
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				supplyAttemptId: run.supplyAttemptId,
				outcome: "confirmed",
			}),
		).toBe(false);
		const [row] =
			await client`select m.supply_state, m.registration_key, c.status
			from platform.connection_manual_installations m join platform.connection_installation_commands c
			on c.authorization_id=m.authorization_id where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			supply_state: "unknown",
			registration_key: run.registrationKey,
			status: "unknown",
		});
	});

	it("commits no delivery once the installation command lease expires", async () => {
		const run = await fixSupply();
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				supplyAttemptId: run.supplyAttemptId,
				outcome: "confirmed",
			}),
		).toBe(true);
		await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second' where status='pending' and attempt_id is not null`;
		expect(
			await manual.commitDelivery({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				deliveryDigest: "9".repeat(64),
			}),
		).toBe(false);
		const [row] = await client`select m.registration_state, c.delivery_digest
			from platform.connection_manual_installations m join platform.connection_installation_commands c
			on c.authorization_id=m.authorization_id where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			registration_state: "pending",
			delivery_digest: null,
		});
	});

	it("keeps a receipt unknown when the original claim expires during settlement beside another live outbox", async () => {
		const run = await prepareDelivered();
		const receipt = receiptFor(run.template, run.registrationKey);
		await expireClaimDuringRead();
		let outcome: Awaited<ReturnType<typeof manual.settleRegistration>>;
		try {
			outcome = await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt,
				},
			});
		} finally {
			beforeResolveUser = undefined;
		}
		expect(outcome).toBe("unknown");
		const [row] =
			await client`select m.registration_state, m.consumer_id, m.configuration, m.registration_key,
			m.receipt->>'clientId' as client, c.status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			registration_state: "unknown",
			consumer_id: null,
			configuration: null,
			registration_key: run.registrationKey,
			client: receipt.clientId,
			status: "unknown",
		});
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
	});

	it("opens no compensation when the original claim expires during a conflicting settlement", async () => {
		expect(await settlePrepared(await prepareDelivered())).toBe("registered");
		const run = await prepareDelivered("bob", "bob", "worker-b");
		await expireClaimDuringRead("bob", "worker-b");
		let outcome: Awaited<ReturnType<typeof manual.settleRegistration>>;
		try {
			outcome = await settlePrepared(run, { consumerId: "consumer-conflict" });
		} finally {
			beforeResolveUser = undefined;
		}
		expect(outcome).toBe("unknown");
		const [row] =
			await client`select a.status, m.registration_state, m.revoke_state, m.registration_key,
			m.receipt->>'consumerId' as consumer, c.status as command
			from platform.connection_manual_installations m
			join platform.connection_installation_authorizations a on a.id=m.authorization_id
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			status: "preparing",
			registration_state: "unknown",
			revoke_state: "not_required",
			registration_key: run.registrationKey,
			consumer: "consumer-conflict",
			command: "unknown",
		});
		expect(await manual.listPending(32, ["execution-bob"])).toEqual([]);
	});

	it("reopens no prepare when the original claim expires during supply recovery", async () => {
		const run = await fixSupply();
		const { authorizationId, supplyAttemptId } = run;
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId,
				supplyAttemptId,
				outcome: "unknown",
			}),
		).toBe(true);
		await use.executeInstallation({
			userId: "alice",
			identityRevision: "identity-r1",
			command: "status",
			authorizationId,
			requestId: "request",
			traceId: "trace",
		});
		const recovery = await claimFirst("status");
		const attempt = {
			commandId: recovery.item.commandId,
			attemptId: recovery.attemptId,
			attemptOwner: "worker-a",
			authorizationId,
		};
		expect(
			await manual.commitDelivery({
				...attempt,
				command: "status",
				deliveryDigest: "5".repeat(64),
			}),
		).toBe(true);
		await expireClaimDuringRead();
		try {
			await manual.recoverSupply({
				...attempt,
				supplyAttemptId,
				confirmed: true,
			});
		} finally {
			beforeResolveUser = undefined;
		}
		const [row] =
			await client`select m.supply_state, m.registration_key, p.status as prepare, s.status as status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands p on p.authorization_id=m.authorization_id
			join platform.connection_installation_commands s on s.authorization_id=m.authorization_id
			where p.id=${run.prepare.item.commandId} and s.id=${attempt.commandId}`;
		expect(row).toEqual({
			supply_state: "unknown",
			registration_key: run.registrationKey,
			prepare: "unknown",
			status: "unknown",
		});
	});

	it("keeps begin_status unmapped when the authorization readback outlasts the attempt", async () => {
		const { run, attempt, beginCommandId, result } =
			await beginStatusDelivered();
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()+interval '1 second' where id=${attempt.commandId}`;
		waitDuringRead(
			() => client`select attempt_expires_at <= clock_timestamp() as expired
				from platform.connection_installation_commands where id=${attempt.commandId}`,
		);
		let outcome: Awaited<ReturnType<typeof manual.settleBegin>>;
		try {
			outcome = await manual.settleBegin({ ...attempt, result });
		} finally {
			beforeResolveUser = undefined;
		}
		expect(outcome).toBe("unknown");
		const [row] =
			await client`select m.registration_key, a.binding->'callback' as callback, a.binding->>'authorizationUrl' as url,
			(select status from platform.connection_installation_commands where id=${attempt.commandId}) as recovery,
			(select status from platform.connection_installation_commands where id=${beginCommandId}) as original
			from platform.connection_manual_installations m
			join platform.connection_installation_authorizations a on a.id=m.authorization_id
			where a.id=${run.authorizationId}`;
		expect(row).toEqual({
			registration_key: run.registrationKey,
			callback: null,
			url: null,
			recovery: "unknown",
			original: "unknown",
		});
	});

	it("keeps begin_status unmapped when the original claim expires beside another live outbox", async () => {
		const { run, attempt, beginCommandId, result } =
			await beginStatusDelivered();
		await expireClaimDuringRead();
		let outcome: Awaited<ReturnType<typeof manual.settleBegin>>;
		try {
			outcome = await manual.settleBegin({ ...attempt, result });
		} finally {
			beforeResolveUser = undefined;
		}
		expect(outcome).toBe("unknown");
		const [row] =
			await client`select a.binding->'callback' as callback, a.binding->>'authorizationUrl' as url,
			(select status from platform.connection_installation_commands where id=${beginCommandId}) as original
			from platform.connection_installation_authorizations a where a.id=${run.authorizationId}`;
		expect(row).toEqual({ callback: null, url: null, original: "unknown" });
	});

	it("keeps revoke unknown with its original key when the original claim is re-claimed", async () => {
		expect(await settlePrepared(await prepareDelivered())).toBe("registered");
		const run = await prepareDelivered("bob", "bob", "worker-b");
		expect(await settlePrepared(run, { consumerId: "consumer-conflict" })).toBe(
			"unknown",
		);
		const { item, attemptId, claimed } = await claimFirst(
			"revoke",
			"execution-bob",
			"worker-b",
		);
		const receipt = claimed?.installation.receipt;
		expect(receipt).toMatchObject({ consumerId: "consumer-conflict" });
		const attempt = {
			commandId: item.commandId,
			attemptId,
			attemptOwner: "worker-b",
			authorizationId: run.authorizationId,
		};
		expect(
			await manual.commitDelivery({
				...attempt,
				command: "revoke",
				deliveryDigest: "8".repeat(64),
			}),
		).toBe(true);
		await reclaim("bob");
		expect(
			await manual.settleRevoke({
				...attempt,
				response: {
					schemaVersion: 1,
					commandId: attempt.commandId,
					outcome: "revoked",
				},
			}),
		).toBe("unknown");
		const [row] =
			await client`select m.registration_key, m.revoke_state, m.supply_state, m.receipt, c.status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${attempt.commandId}`;
		expect(row).toEqual({
			registration_key: run.registrationKey,
			revoke_state: "unknown",
			supply_state: "closed",
			receipt,
			status: "unknown",
		});
	});

	it("keeps a compensation revoke unknown when its Session fence changes before the claim", async () => {
		expect(await settlePrepared(await prepareDelivered())).toBe("registered");
		const run = await prepareDelivered("bob", "bob", "worker-b");
		expect(await settlePrepared(run, { consumerId: "consumer-conflict" })).toBe(
			"unknown",
		);
		await reclaim("bob");
		const pending = (await manual.listPending(32, ["execution-bob"])).find(
			(entry) => entry.command === "revoke",
		);
		if (!pending) throw new Error("missing pending compensation");
		expect(
			await manual.claim({
				commandId: pending.commandId,
				attemptId: randomUUID(),
				attemptOwner: "worker-b",
			}),
		).toBeNull();
		const [row] =
			await client`select m.registration_key, m.revoke_state, m.receipt->>'consumerId' as consumer, c.status
			from platform.connection_manual_installations m
			join platform.connection_installation_commands c on c.authorization_id=m.authorization_id
			where c.id=${pending.commandId}`;
		expect(row).toEqual({
			registration_key: run.registrationKey,
			revoke_state: "unknown",
			consumer: "consumer-conflict",
			status: "unknown",
		});
		expect(await manual.listPending(32, ["execution-bob"])).toEqual([]);
	});

	it("claims and settles a manual callback on the database clock", async () => {
		const { run, stateHash } = await mapFirstBegin();
		const claimed = await use.callback.claim({ stateHash, now: Date.now() });
		expect(claimed).toMatchObject({
			authorizationId: run.authorizationId,
			runtimeOrigin: run.template.target.runtimeOrigin,
		});
		expect(await callbackStatus(run.authorizationId)).toBe("sending");
		expect(
			await use.callback.settle({
				stateHash,
				attemptId: claimed?.attemptId as string,
				now: Date.now(),
				status: "delivered",
			}),
		).toBe(true);
		expect(await callbackStatus(run.authorizationId)).toBe("delivered");
	});

	it("keeps a manual callback closed when the directory read outlasts authorization", async () => {
		const { run, stateHash } = await mapFirstBegin();
		await client`update platform.connection_installation_authorizations
			set expires_at=clock_timestamp()+interval '1 second' where id=${run.authorizationId}`;
		waitDuringRead(
			() => client`select expires_at <= clock_timestamp() as expired
				from platform.connection_installation_authorizations where id=${run.authorizationId}`,
		);
		try {
			expect(
				await use.callback.claim({ stateHash, now: Date.now() }),
			).toBeNull();
		} finally {
			beforeResolveUser = undefined;
		}
		expect(await callbackStatus(run.authorizationId)).toBe("pending");
	});

	it("settles a manual callback unknown when the row lock outlasts the attempt", async () => {
		const { run, stateHash } = await mapFirstBegin();
		const claimed = await use.callback.claim({ stateHash, now: Date.now() });
		if (!claimed) throw new Error("missing callback claim");
		await client`update platform.connection_installation_authorizations
			set binding=jsonb_set(binding, '{callback,attemptExpiresAt}',
				to_jsonb((extract(epoch from clock_timestamp()) * 1000)::bigint + 1000))
			where id=${run.authorizationId}`;
		let settlement: Promise<boolean> | undefined;
		await client.begin(async (tx) => {
			const [lock] =
				await tx`select pg_backend_pid() as pid from platform.connection_installation_authorizations
				where id=${run.authorizationId} for update`;
			settlement = use.callback.settle({
				stateHash,
				attemptId: claimed.attemptId,
				now: Date.now(),
				status: "delivered",
			});
			void settlement.catch(() => undefined);
			await vi.waitFor(
				async () => {
					const waiting =
						await client`select pid from pg_stat_activity where ${lock?.pid}=any(pg_blocking_pids(pid))`;
					expect(waiting).toHaveLength(1);
				},
				{ timeout: 3000, interval: 20 },
			);
			await vi.waitFor(
				async () => {
					const [row] =
						await client`select (binding->'callback'->>'attemptExpiresAt')::bigint
							<= (extract(epoch from clock_timestamp()) * 1000)::bigint as expired
						from platform.connection_installation_authorizations where id=${run.authorizationId}`;
					expect(row?.expired).toBe(true);
				},
				{ timeout: 3000, interval: 20 },
			);
		});
		await expect(settlement).resolves.toBe(false);
		expect(await callbackStatus(run.authorizationId)).toBe("unknown");
	});

	// PR-Agent 93a436f78b2e: the readback permit is decided after the directory
	// read, at the database clock, against the original claim only.
	it.each([
		["supply_delivery", "authorization"],
		["supply", "authorization"],
		["command", "authorization"],
		["supply_delivery", "claim"],
		["supply", "claim"],
		["command", "claim"],
	] as const)(
		"permits no %s readback when the directory read outlasts the %s",
		async (purpose, expiry) => {
			const run =
				purpose === "command" ? await prepareDelivered() : await fixSupply();
			const request =
				purpose === "command"
					? (run as Awaited<ReturnType<typeof prepareDelivered>>)
							.commandReadback
					: { ...run.readbackBase, purpose };
			expect(await manual.readback(request)).toBe("allowed");
			if (expiry === "authorization") {
				await client`update platform.connection_installation_authorizations
				set expires_at=clock_timestamp()+interval '1 second' where id=${run.authorizationId}`;
				waitDuringRead(
					() => client`select expires_at <= clock_timestamp() as expired
					from platform.connection_installation_authorizations where id=${run.authorizationId}`,
				);
			} else {
				// Another live outbox of the same Worker and Execution never stands in.
				await expireClaimDuringRead();
			}
			try {
				expect(await manual.readback(request)).toBe("denied");
			} finally {
				beforeResolveUser = undefined;
			}
		},
	);

	// PR-Agent 435324e3306b: the original begin stays idempotent after its receipt CAS.
	it("replays the same begin after the receipt CAS as the original installation", async () => {
		const key = randomUUID();
		const run = await prepareDelivered("alice", "a", "worker-a", key);
		expect(await settlePrepared(run)).toBe("registered");
		const replay = await begin("alice", "a", key);
		expect(replay).toEqual({
			schemaVersion: 1,
			manual: true,
			authorizationId: run.authorizationId,
			status: "awaiting_confirmation",
			expiresAt: expect.any(Number),
		});
		// The replay is a readback: no second prepare, registration or installation.
		const installations =
			await client`select authorization_id from platform.connection_manual_installations`;
		expect(installations).toEqual([{ authorization_id: run.authorizationId }]);
		const commands =
			await client`select command, status from platform.connection_installation_commands
			where authorization_id=${run.authorizationId} order by created_at, command`;
		expect(commands).toEqual([
			{ command: "prepare", status: "completed" },
			{ command: "begin", status: "pending" },
		]);
		// A different request under the same key still conflicts.
		await expect(begin("alice", "b", key)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	// #4199 AC-4: the current per-install binding (one `connection_manual_installations`
	// row and its authorization) moves only on accepted transitions; replays,
	// different input and writes for the retired association revision are refused
	// by their CAS and leave every non-secret fact and revision as it was.
	async function bindingFacts(authorizationId: string) {
		const [row] = await client`
			select a.status, a.revision::int as authorization_revision,
				m.agent_id, m.user_id, m.association_revision::int, m.connection_agent_id,
				m.registration_state, m.supply_state, m.revoke_state, m.revision::int,
				m.registration_key_hash, m.template_digest, m.client_id, m.consumer_id, m.instance_id,
				m.descriptor_digest, m.descriptor->>'schemaVersion' as descriptor_schema,
				m.configuration->>'clientId' as configuration_client,
				m.configuration->>'configFingerprint' as configuration_fingerprint,
				m.configuration->'source' as configuration_source
			from platform.connection_manual_installations m
			join platform.connection_installation_authorizations a on a.id=m.authorization_id
			where m.authorization_id=${authorizationId}`;
		return row;
	}
	const installationCount = async () =>
		(
			await client`select count(*)::int as n from platform.connection_manual_installations`
		)[0]?.n;

	it("CAS-advances the per-install binding revision and refuses replays, different input and the retired revision (AC-4)", async () => {
		const key = randomUUID();
		const run = await prepareDelivered("alice", "a", "worker-a", key);
		const delivered = await bindingFacts(run.authorizationId);
		expect(delivered).toMatchObject({
			status: "preparing",
			authorization_revision: 1,
			agent_id: "agent-a",
			user_id: "alice",
			association_revision: 1,
			connection_agent_id: "connection-agent-a",
			registration_state: "sending",
			supply_state: "confirmed",
			revoke_state: "not_required",
			revision: 4,
			registration_key_hash: run.template.registration.registrationKeyHash,
			template_digest: connectionRegistrationTemplateDigestV1(run.template),
			client_id: null,
			descriptor_digest: null,
		});

		// Initial binding: the receipt CAS fixes client, instance and configuration.
		const receipt = receiptFor(run.template, run.registrationKey);
		const settle = (
			value: ConnectionRegistrationReceiptV1,
			attemptId = run.prepare.attemptId,
		) =>
			manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: run.prepare.item.commandId,
					receipt: value,
				},
			});
		expect(await settle(receipt)).toBe("registered");
		const bound = await bindingFacts(run.authorizationId);
		expect(bound).toEqual({
			...delivered,
			status: "awaiting_confirmation",
			authorization_revision: 2,
			registration_state: "registered",
			revision: 5,
			client_id: receipt.clientId,
			consumer_id: receipt.consumerId,
			instance_id: receipt.instanceId,
			descriptor_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
			descriptor_schema: "1",
			configuration_client: receipt.clientId,
			configuration_fingerprint: run.template.registration.configFingerprint,
			configuration_source: run.template.registration.source,
		});

		// Same input replayed: the receipt CAS and the begin are idempotent.
		expect(await settle(receipt)).toBe("stale");
		expect(await begin("alice", "a", key)).toMatchObject({
			authorizationId: run.authorizationId,
			status: "awaiting_confirmation",
		});
		expect(await bindingFacts(run.authorizationId)).toEqual(bound);
		expect(await installationCount()).toBe(1);

		// Different input: another receipt, another attempt or another request
		// under the same key overwrites nothing.
		expect(
			await settle(
				receiptFor(run.template, run.registrationKey, {
					clientId: "client-different",
					instanceId: "instance-different",
				}),
			),
		).toBe("stale");
		expect(await settle(receipt, randomUUID())).toBe("stale");
		await expect(begin("alice", "b", key)).rejects.toMatchObject({
			code: "conflict",
		});
		expect(await bindingFacts(run.authorizationId)).toEqual(bound);
		expect(await installationCount()).toBe(1);

		// Replacement: the Owner association moves to revision 2 and fences the
		// binding of revision 1 once; its original client facts stay for revoke.
		const replace = (expectedRevision: number) =>
			associations.execute((tx) =>
				tx.saveManual({
					agentId: "agent-a",
					ownerId: "owner",
					connectionAgentId: "connection-agent-new",
					credentialFingerprint: randomBytes(32).toString("hex"),
					expectedRevision,
					encrypt: ({ agentId, ownerId, associationRevision }) => ({
						schemaVersion: 1,
						agentId,
						ownerId,
						secretVersion: associationRevision,
						crypto: { dekFingerprint: randomBytes(32).toString("hex") },
					}),
				}),
			);
		expect(await replace(1)).toBe(2);
		const replaced = await bindingFacts(run.authorizationId);
		expect(replaced).toEqual({
			...bound,
			status: "revoked",
			authorization_revision: 3,
			supply_state: "closed",
			revoke_state: "unknown",
			revision: 6,
		});
		expect(await manual.readback(run.commandReadback)).toBe("denied");

		// Writes for the retired revision are refused by the association CAS.
		expect(await replace(1)).toBeNull();
		expect(
			await associations.execute((tx) => tx.deleteManual("agent-a", 1)),
		).toBe(false);
		expect(await settle(receipt)).toBe("stale");
		expect(await bindingFacts(run.authorizationId)).toEqual(replaced);

		// The replacement revision starts its own binding from revision 1.
		const next = await begin("alice", "a");
		expect(next.authorizationId).not.toBe(run.authorizationId);
		const fresh = await bindingFacts(next.authorizationId);
		expect(fresh).toMatchObject({
			status: "preparing",
			authorization_revision: 1,
			association_revision: 2,
			connection_agent_id: "connection-agent-new",
			registration_state: "pending",
			supply_state: "pending",
			revoke_state: "not_required",
			revision: 1,
			registration_key_hash: null,
			client_id: null,
		});

		// Unbind: the current revision's binding is fenced once and cannot revive.
		const [current] =
			await client`select association_revision::int from platform.connection_manual_associations where agent_id='agent-a'`;
		const currentRevision = current?.association_revision as number;
		expect(
			await associations.execute((tx) =>
				tx.deleteManual("agent-a", currentRevision),
			),
		).toBe(true);
		const unbound = await bindingFacts(next.authorizationId);
		expect(unbound).toEqual({
			...fresh,
			status: "revoked",
			authorization_revision: 2,
			registration_state: "closed",
			revision: 2,
		});
		// The retired revision-1 binding is not touched again.
		expect(await bindingFacts(run.authorizationId)).toEqual(replaced);
		expect(
			await associations.execute((tx) =>
				tx.deleteManual("agent-a", currentRevision),
			),
		).toBe(false);
		await expect(begin("alice", "a")).rejects.toMatchObject({ code: "denied" });
		expect(await bindingFacts(next.authorizationId)).toEqual(unbound);
		expect(await installationCount()).toBe(2);
	});

	// PR-Agent 46d2b1c86bf3: a prepare claimed but never fixed sent nothing and
	// reopens for the same installation instead of staying unknown forever.
	it("reopens a prepare whose attempt expired before fixSupply and finishes the same installation", async () => {
		const projection = await begin();
		const first = await claimFirst("prepare");
		expect(first.claimed?.command.command).toBe("prepare");
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()-interval '1 second' where id=${first.item.commandId}`;
		expect(await manual.listPending(32, ["execution-a"])).toEqual([
			{
				commandId: first.item.commandId,
				command: "prepare",
				authorizationId: projection.authorizationId,
				executionId: "execution-a",
			},
		]);
		// The expired attempt can no longer fix a template or obtain ciphertext.
		const stale = await templateFor(projection.authorizationId);
		expect(
			await manual.fixSupply({
				commandId: first.item.commandId,
				attemptId: first.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				template: stale.template,
				registrationKey: stale.registrationKey,
				supplyAttemptId: randomUUID(),
			}),
		).toBeNull();
		const attemptId = randomUUID();
		const claimed = await manual.claim({
			commandId: first.item.commandId,
			attemptId,
			attemptOwner: "worker-a",
		});
		expect(claimed?.authorization.authorizationId).toBe(
			projection.authorizationId,
		);
		const { template, registrationKey } = await templateFor(
			projection.authorizationId,
		);
		const supplyAttemptId = randomUUID();
		const attempt = {
			commandId: first.item.commandId,
			attemptId,
			attemptOwner: "worker-a",
		};
		expect(
			await manual.fixSupply({
				...attempt,
				command: "prepare",
				template,
				registrationKey,
				supplyAttemptId,
			}),
		).not.toBeNull();
		expect(
			await manual.settleSupply({
				...attempt,
				command: "prepare",
				authorizationId: projection.authorizationId,
				supplyAttemptId,
				outcome: "confirmed",
			}),
		).toBe(true);
		expect(
			await manual.commitDelivery({
				...attempt,
				command: "prepare",
				authorizationId: projection.authorizationId,
				deliveryDigest: connectionInstallCommandDigestV1({
					schemaVersion: 1,
					command: "prepare",
					...attempt,
					template,
					supplyAttemptId,
					registrationKey,
				}),
			}),
		).toBe(true);
		expect(
			await manual.settleRegistration({
				...attempt,
				command: "prepare",
				authorizationId: projection.authorizationId,
				response: {
					schemaVersion: 1,
					outcome: "registered",
					commandId: first.item.commandId,
					receipt: receiptFor(template, registrationKey),
				},
			}),
		).toBe("registered");
		const prepares =
			await client`select id from platform.connection_installation_commands
			where authorization_id=${projection.authorizationId} and command='prepare'`;
		expect(prepares).toEqual([{ id: first.item.commandId }]);
	});

	it("keeps a prepare unknown when its attempt expired after fixSupply", async () => {
		const run = await fixSupply();
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()-interval '1 second' where id=${run.prepare.item.commandId}`;
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		const [row] =
			await client`select m.supply_state, m.registration_key, c.status, c.attempt_id
			from platform.connection_manual_installations m join platform.connection_installation_commands c
			on c.authorization_id=m.authorization_id where c.id=${run.prepare.item.commandId}`;
		expect(row).toEqual({
			supply_state: "unknown",
			registration_key: run.registrationKey,
			status: "unknown",
			attempt_id: run.prepare.attemptId,
		});
	});

	// Files K8413-4206-0500: recovery is not truncated by one sweep page, and it
	// spans Executions. Every unsupplied prepare keeps its original command.
	it("recovers every unsupplied prepare across Executions after more than one page expires", async () => {
		const originals: { commandId: string; executionId: string }[] = [];
		for (const [user, suffix, worker, count] of [
			["alice", "a", "worker-a", 33],
			["bob", "bob", "worker-b", 2],
		] as const)
			for (let index = 0; index < count; index += 1) {
				const projection = await begin(user, suffix);
				const [command] =
					await client`select id from platform.connection_installation_commands
					where authorization_id=${projection.authorizationId} and command='prepare'`;
				const commandId = command?.id as string;
				expect(
					await manual.claim({
						commandId,
						attemptId: randomUUID(),
						attemptOwner: worker,
					}),
				).not.toBeNull();
				originals.push({ commandId, executionId: `execution-${suffix}` });
			}
		// Every Worker exits before fixSupply.
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()-interval '1 second' where command='prepare'`;
		// Bounded recovery passes continue until every expired candidate is handled.
		for (
			let pass = 0;
			pass < 40 && (await unsuppliedStates()).waiting > 0;
			pass += 1
		)
			await manual.listPending(1, ["execution-a"]);
		const first = await manual.listPending(32, ["execution-a"]);
		expect(first).toHaveLength(32);
		for (const item of first)
			expect(
				await manual.claim({
					commandId: item.commandId,
					attemptId: randomUUID(),
					attemptOwner: "worker-a",
				}),
			).not.toBeNull();
		const next = await manual.listPending(32, ["execution-a"]);
		expect(next).toHaveLength(1);
		const bob = await manual.listPending(32, ["execution-bob"]);
		expect(bob).toHaveLength(2);
		expect(
			[...first, ...next, ...bob].map((item) => item.commandId).sort(),
		).toEqual(originals.map((item) => item.commandId).sort());
		expect(
			await client`select count(*)::int as n from platform.connection_installation_commands
				where command='prepare' and status='unknown'`,
		).toEqual([{ n: 0 }]);
	}, 60_000);

	it("closes an unsupplied expired prepare whose authorization expired as unknown", async () => {
		const projection = await begin();
		const first = await claimFirst("prepare");
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()-interval '1 second' where id=${first.item.commandId}`;
		await client`update platform.connection_installation_authorizations
			set expires_at=clock_timestamp()-interval '1 second' where id=${projection.authorizationId}`;
		expect(await manual.listPending(32, ["execution-a"])).toEqual([]);
		const [row] =
			await client`select status, attempt_id from platform.connection_installation_commands
			where id=${first.item.commandId}`;
		expect(row).toEqual({ status: "unknown", attempt_id: first.attemptId });
	});

	/** Claims `count` prepares on execution-a and lets every attempt expire before fixSupply. */
	async function expiredUnsuppliedBacklog(count: number) {
		const commandIds: string[] = [];
		for (let index = 0; index < count; index += 1) {
			const projection = await begin();
			const [command] =
				await client`select id from platform.connection_installation_commands
				where authorization_id=${projection.authorizationId} and command='prepare'`;
			const commandId = command?.id as string;
			expect(
				await manual.claim({
					commandId,
					attemptId: randomUUID(),
					attemptOwner: "worker-a",
				}),
			).not.toBeNull();
			commandIds.push(commandId);
		}
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()-interval '1 second' where command='prepare'`;
		return commandIds;
	}

	async function unsuppliedStates() {
		const [row] = await client`select
			count(*) filter (where status='pending' and attempt_id is not null)::int as waiting,
			count(*) filter (where status='pending' and attempt_id is null)::int as reopened,
			count(*) filter (where status='unknown')::int as unknown
			from platform.connection_installation_commands where command='prepare'`;
		return row as { waiting: number; reopened: number; unknown: number };
	}

	// Files K8413-4206-0620 (r4639978171): one recovery pass has a bounded amount
	// of work and yields; the backlog keeps its eligibility for later passes.
	it("bounds one unsupplied recovery pass and finishes the backlog in later passes", async () => {
		const commandIds = await expiredUnsuppliedBacklog(70);
		// The pass returns with the backlog only partly handled; listing still answers.
		expect(await manual.listPending(1, ["execution-a"])).toHaveLength(1);
		const first = await unsuppliedStates();
		expect(first.waiting).toBeGreaterThan(0);
		expect(first.reopened).toBeGreaterThan(0);
		expect(first.unknown).toBe(0);
		let passes = 1;
		while ((await unsuppliedStates()).waiting > 0 && passes < 40) {
			await manual.listPending(1, ["execution-a"]);
			passes += 1;
		}
		expect(passes).toBeGreaterThan(1);
		expect(await unsuppliedStates()).toEqual({
			waiting: 0,
			reopened: 70,
			unknown: 0,
		});
		const reopened =
			await client`select id from platform.connection_installation_commands
			where command='prepare' and status='pending' and attempt_id is null`;
		expect(reopened.map((row) => row.id as string).sort()).toEqual(
			commandIds.sort(),
		);
	}, 120_000);

	it("yields a recovery pass on an aborted signal and keeps every candidate eligible", async () => {
		const commandIds = await expiredUnsuppliedBacklog(3);
		expect(
			await manual.listPending(32, ["execution-a"], AbortSignal.abort()),
		).toEqual([]);
		expect(await unsuppliedStates()).toEqual({
			waiting: 3,
			reopened: 0,
			unknown: 0,
		});
		const pending = await manual.listPending(32, ["execution-a"]);
		expect(pending.map((item) => item.commandId).sort()).toEqual(
			commandIds.sort(),
		);
	});

	// §13.5.6 dynamic manual confirm and the exception's pre-exchange first pin.
	it("confirms once after the consumed callback and pins before any exchange", async () => {
		const { run, stateHash } = await mapFirstBegin();
		const confirm = (key = randomUUID()) =>
			use.executeInstallation({
				userId: "alice",
				identityRevision: "identity-r1",
				command: "confirm",
				authorizationId: run.authorizationId,
				idempotencyKey: key,
				requestId: "request",
				traceId: "trace",
			});
		// The callback of the first begin is not consumed yet.
		await expect(confirm()).rejects.toMatchObject({ code: "conflict" });
		const claimed = await use.callback.claim({ stateHash, now: Date.now() });
		expect(
			await use.callback.settle({
				stateHash,
				attemptId: claimed?.attemptId as string,
				now: Date.now(),
				status: "delivered",
			}),
		).toBe(true);
		// Another user never confirms it.
		await expect(
			use.executeInstallation({
				userId: "bob",
				identityRevision: "identity-r1",
				command: "confirm",
				authorizationId: run.authorizationId,
				idempotencyKey: randomUUID(),
				requestId: "request",
				traceId: "trace",
			}),
		).rejects.toMatchObject({ code: "denied" });
		const key = randomUUID();
		expect(await confirm(key)).toMatchObject({ status: "confirmed" });
		// The same request replays; another explicit confirm saves nothing new.
		expect(await confirm(key)).toMatchObject({ status: "confirmed" });
		await expect(confirm()).rejects.toMatchObject({ code: "conflict" });
		const flow = { run, key, user: "alice", suffix: "a", worker: "worker-a" };
		expect((await pinFacts(run.authorizationId))?.confirm).toBe(
			"confirm:pending",
		);
		const phase = await bindingReadback(flow);
		const attempt = {
			confirmCommandId: phase.confirmCommandId,
			attemptId: phase.attemptId,
			attemptOwner: phase.attemptOwner,
			authorizationId: run.authorizationId,
		};
		// No exchange before this confirm's first-pin receipt committed; no second phase 1.
		for (const next of [
			"confirm_exchange",
			"confirm_binding_readback",
		] as const)
			expect(
				await manual.openConfirmPhase({ ...attempt, phase: next }),
			).toBeNull();
		const pinned = await manual.commitConfirmPin({
			...attempt,
			phaseCommandId: phase.phaseCommandId,
			candidate: await candidateFor(flow, phase),
		});
		expect(pinned).toMatchObject({
			outcome: "pinned",
			receipt: { revision: 1 },
		});
		expect(await pinFacts(run.authorizationId)).toEqual({
			pins: 1,
			receipts: 1,
			status: "confirmed",
			revoke_state: "not_required",
			confirm: "confirm:sending,confirm_binding_readback:completed",
		});
		const [pin] =
			await client`select issuer, principal_id, user_id, policy_ref, policy_revision from platform.connection_principal_pins`;
		expect(pin).toEqual({
			issuer: system.issuer,
			principal_id: "principal-a",
			user_id: "alice",
			policy_ref: dynamic.principalMapping.policy.ref,
			policy_revision: dynamic.principalMapping.policy.revision,
		});
		// A replayed candidate commits nothing more.
		expect(
			await manual.commitConfirmPin({
				...attempt,
				phaseCommandId: phase.phaseCommandId,
				candidate: await candidateFor(flow, phase),
			}),
		).toEqual({ outcome: "stale" });
		const exchange = await manual.openConfirmPhase({
			...attempt,
			phase: "confirm_exchange",
		});
		expect(exchange?.receipt).toEqual(
			pinned.outcome === "pinned" ? pinned.receipt : undefined,
		);
		expect(
			await manual.openConfirmPhase({ ...attempt, phase: "confirm_exchange" }),
		).toBeNull();
	});

	it.each([
		["another client", { clientId: "client-other" }],
		["another DEVICE instance", { instanceId: "instance-other" }],
		[
			"another registration key",
			{ registrationKey: "mi-other-registration-key" },
		],
		["another issuer", { issuer: "https://other.test/" }],
	] as const)(
		"refuses a candidate naming %s, revokes the original key and pins nothing",
		async (_name, verified) => {
			const flow = await confirmed();
			const phase = await bindingReadback(flow);
			const candidate = await candidateFor(flow, phase);
			expect(
				await manual.commitConfirmPin({
					...phase,
					candidate: {
						...candidate,
						verified: { ...candidate.verified, ...verified },
					},
				}),
			).toEqual({ outcome: "rejected" });
			expect(await pinFacts(flow.run.authorizationId)).toEqual({
				pins: 0,
				receipts: 0,
				status: "revoked",
				revoke_state: "pending",
				confirm: "confirm:rejected,confirm_binding_readback:rejected",
			});
			expect(
				await manual.openConfirmPhase({ ...phase, phase: "confirm_exchange" }),
			).toBeNull();
		},
	);

	it.each([
		[
			"another user's Execution",
			{ reference: { executionId: "execution-bob" } },
		],
		[
			"another installation revision",
			{ confirmationRevision: "confirmation-other" },
		],
		["another association revision", { association: { revision: 2 } }],
		["another Pod", { target: { podUid: "pod-other" } }],
		["an older fence", { target: { resourceFence: 99 } }],
		["another phase request", { confirm: { requestDigest: "7".repeat(64) } }],
	] as const)("refuses a candidate bound to %s", async (_name, change) => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		const candidate = await candidateFor(flow, phase);
		const replaced = Object.fromEntries(
			Object.entries(change).map(([key, value]) => [
				key,
				{
					...(candidate as unknown as Record<string, object>)[key],
					...value,
				},
			]),
		);
		expect(
			await manual.commitConfirmPin({
				...phase,
				candidate: { ...candidate, ...replaced } as never,
			}),
		).toEqual({ outcome: "rejected" });
		expect((await pinFacts(flow.run.authorizationId))?.pins).toBe(0);
	});

	it.each([
		[
			"another Principal for a user pinned through another Agent",
			"principal-a",
		],
		["a Principal pinned by another user", "principal-b"],
	])("refuses %s and keeps the existing pins", async (_name, principalId) => {
		// Both pins are live: inside their verification window (§13.5.1 item 4).
		await client`insert into platform.connection_principal_pins(id, issuer, principal_id, user_id, policy_ref, policy_revision, verification_deadline)
			values ('pin-alice-agent-b', ${system.issuer}, 'principal-x', 'alice', 'consistency-exception-v1', 'r1', clock_timestamp() + interval '1 day'),
				('pin-bob', ${system.issuer}, 'principal-b', 'bob', 'consistency-exception-v1', 'r1', clock_timestamp() + interval '1 day')`;
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		expect(
			await manual.commitConfirmPin({
				...phase,
				candidate: await candidateFor(flow, phase, principalId),
			}),
		).toEqual({ outcome: "rejected" });
		const pins =
			await client`select principal_id, user_id from platform.connection_principal_pins where released_at is null order by id`;
		expect(pins).toEqual([
			{ principal_id: "principal-x", user_id: "alice" },
			{ principal_id: "principal-b", user_id: "bob" },
		]);
		expect((await pinFacts(flow.run.authorizationId))?.receipts).toBe(0);
	});

	it("reuses the user's pin, keeps its first pin time and commits a receipt per confirm", async () => {
		const first = await confirmed();
		const firstPhase = await bindingReadback(first);
		expect(
			(
				await manual.commitConfirmPin({
					...firstPhase,
					candidate: await candidateFor(first, firstPhase),
				})
			).outcome,
		).toBe("pinned");
		const [before] =
			await client`select id, pinned_at from platform.connection_principal_pins`;
		// The first installation ends; alice installs again with the same Principal.
		await client`update platform.connection_installation_commands set status='completed' where authorization_id=${first.run.authorizationId}`;
		await client`update platform.connection_installation_authorizations set status='revoked' where id=${first.run.authorizationId}`;
		const second = await confirmed();
		const secondPhase = await bindingReadback(second);
		expect(
			(
				await manual.commitConfirmPin({
					...secondPhase,
					candidate: await candidateFor(second, secondPhase),
				})
			).outcome,
		).toBe("pinned");
		const pins =
			await client`select id, pinned_at from platform.connection_principal_pins`;
		expect(pins).toEqual([before]);
		const receipts =
			await client`select authorization_id, pin_id from platform.connection_principal_pin_receipts order by created_at`;
		expect(receipts).toEqual([
			{ authorization_id: first.run.authorizationId, pin_id: before?.id },
			{ authorization_id: second.run.authorizationId, pin_id: before?.id },
		]);
	});

	it("refuses a new first pin at the exception's capacity", async () => {
		await client`insert into platform.connection_principal_pins(id, issuer, principal_id, user_id, policy_ref, policy_revision)
			values ('pin-1', ${system.issuer}, 'principal-1', 'carol', 'consistency-exception-v1', 'r1'),
				('pin-2', ${system.issuer}, 'principal-2', 'dave', 'consistency-exception-v1', 'r1')`;
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		expect(
			await manual.commitConfirmPin({
				...phase,
				candidate: await candidateFor(flow, phase),
			}),
		).toEqual({ outcome: "rejected" });
		expect((await pinFacts(flow.run.authorizationId))?.pins).toBe(2);
	});

	// #4300 review M1: two users' concurrent first pins are serialized on the
	// issuer's capacity, so the exception never exceeds maximumPinnedPrincipals.
	it("admits only one of two users' concurrent first pins at the last free slot", async () => {
		await client`insert into platform.connection_principal_pins(id, issuer, principal_id, user_id, policy_ref, policy_revision)
			values ('pin-1', ${system.issuer}, 'principal-1', 'carol', 'consistency-exception-v1', 'r1')`;
		const alice = await confirmed();
		const alicePhase = await bindingReadback(alice);
		const bob = await confirmed("bob", "bob", "worker-b");
		const bobPhase = await bindingReadback(bob);
		const [aliceCandidate, bobCandidate] = [
			await candidateFor(alice, alicePhase, "principal-a"),
			await candidateFor(bob, bobPhase, "principal-b"),
		];
		// Both CAS transactions reach the authorization recheck before either decides.
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let waiting = 0;
		beforeResolveUser = async () => {
			waiting++;
			if (waiting === 2) arrived.resolve();
			await release.promise;
		};
		try {
			const outcomes = Promise.all([
				manual.commitConfirmPin({ ...alicePhase, candidate: aliceCandidate }),
				manual.commitConfirmPin({ ...bobPhase, candidate: bobCandidate }),
			]);
			await arrived.promise;
			release.resolve();
			const results = (await outcomes).map(({ outcome }) => outcome).sort();
			expect(results).toEqual(["pinned", "rejected"]);
		} finally {
			beforeResolveUser = undefined;
			release.resolve();
		}
		const [count] =
			await client`select count(*)::int as n from platform.connection_principal_pins where released_at is null`;
		expect(count?.n).toBe(dynamic.principalMapping.maximumPinnedPrincipals);
	});

	it("admits only one of two issuers' concurrent first pins at the last free slot", async () => {
		// `maximumPinnedPrincipals` bounds the total across issuers (§13.5.1), so a
		// Worker still configured for another issuer shares the same capacity.
		const systemB = {
			...system,
			publicOrigin: "https://connection-b.test",
			issuer: "https://connection-b.test/",
		};
		const approvalB = {
			...systemApproval,
			configFingerprint: connectionSystemAccessFingerprintV1(systemB),
		};
		const policyB = {
			...policy,
			systemAccess: systemB,
			approval: approvalB,
			dynamic: {
				...dynamic,
				principalMapping: {
					...dynamic.principalMapping,
					systemAccessFingerprint: connectionSystemAccessFingerprintV1(systemB),
				},
			},
		};
		const installationsB =
			new PostgresConnectionInstallationAuthorizationTransactionV1({
				databaseUrl: database.databaseUrl,
				directory,
				manualInstallation: policyB,
			});
		const manualB = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: policyB,
		});
		const saved = { access, installations, manual, use };
		try {
			await client`insert into platform.connection_principal_pins(id, issuer, principal_id, user_id, policy_ref, policy_revision)
				values ('pin-1', ${system.issuer}, 'principal-1', 'carol', 'consistency-exception-v1', 'r1')`;
			const alice = await confirmed();
			const alicePhase = await bindingReadback(alice);
			const aliceCandidate = await candidateFor(
				alice,
				alicePhase,
				"principal-a",
			);
			// Bob's installation is fixed, confirmed and read back under issuer B.
			access = resolvedAccess(systemB, approvalB);
			installations = installationsB;
			manual = manualB;
			use = createConnectionInstallationAuthorizationV1({
				store: installationsB,
			});
			const bob = await confirmed("bob", "bob", "worker-b");
			const bobPhase = await bindingReadback(bob);
			const bobCandidate = await candidateFor(bob, bobPhase, "principal-b");
			expect(bobCandidate.verified.issuer).toBe(systemB.issuer);
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let waiting = 0;
			beforeResolveUser = async () => {
				waiting++;
				if (waiting === 2) arrived.resolve();
				await release.promise;
			};
			try {
				const outcomes = Promise.all([
					saved.manual.commitConfirmPin({
						...alicePhase,
						candidate: aliceCandidate,
					}),
					manualB.commitConfirmPin({ ...bobPhase, candidate: bobCandidate }),
				]);
				await arrived.promise;
				release.resolve();
				const results = (await outcomes).map(({ outcome }) => outcome).sort();
				expect(results).toEqual(["pinned", "rejected"]);
			} finally {
				beforeResolveUser = undefined;
				release.resolve();
			}
			const [count] =
				await client`select count(*)::int as n from platform.connection_principal_pins where released_at is null`;
			expect(count?.n).toBe(dynamic.principalMapping.maximumPinnedPrincipals);
		} finally {
			({ access, installations, manual, use } = saved);
			await manualB.close();
			await installationsB.close();
		}
	});

	// §13.5.6 step 3: the exchange readback is read-only and admits only the
	// receipt this confirm's phase 2 was opened with, its active pin and phase 1.
	it("allows the exchange readback only with this installation's own receipt and active pin", async () => {
		const alice = await confirmed();
		const alicePhase = await bindingReadback(alice);
		expect(
			(
				await manual.commitConfirmPin({
					...alicePhase,
					candidate: await candidateFor(alice, alicePhase),
				})
			).outcome,
		).toBe("pinned");
		const bob = await confirmed("bob", "bob", "worker-b");
		const bobPhase = await bindingReadback(bob);
		const bobPinned = await manual.commitConfirmPin({
			...bobPhase,
			candidate: await candidateFor(bob, bobPhase, "principal-b"),
		});
		expect(bobPinned.outcome).toBe("pinned");
		const exchange = await manual.openConfirmPhase({
			confirmCommandId: alicePhase.confirmCommandId,
			attemptId: alicePhase.attemptId,
			attemptOwner: alicePhase.attemptOwner,
			authorizationId: alicePhase.authorizationId,
			phase: "confirm_exchange",
		});
		if (!exchange?.receipt) throw new Error("phase 2 not opened");
		expect(
			await manual.commitDelivery({
				commandId: exchange.phaseCommandId,
				attemptId: alicePhase.attemptId,
				attemptOwner: alicePhase.attemptOwner,
				command: "confirm_exchange",
				authorizationId: alicePhase.authorizationId,
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(true);
		const [row] =
			await client`select descriptor_digest from platform.connection_manual_installations where authorization_id=${alice.run.authorizationId}`;
		const readback = (pinReceipt?: { id: string; candidateDigest: string }) =>
			manual.readback({
				...alice.run.commandReadback,
				command: {
					...alice.run.commandReadback.command,
					commandId: exchange.phaseCommandId,
					attemptId: alicePhase.attemptId,
					attemptOwner: alicePhase.attemptOwner,
					command: "confirm_exchange",
					requestDigest: "7".repeat(64),
					descriptorDigest: row?.descriptor_digest as string,
					...(pinReceipt ? { pinReceipt } : {}),
				},
			});
		const own = {
			id: exchange.receipt.id,
			candidateDigest: exchange.receipt.candidateDigest,
		};
		expect(await readback(own)).toBe("allowed");
		expect(await readback()).toBe("denied");
		expect(await readback({ ...own, candidateDigest: "8".repeat(64) })).toBe(
			"denied",
		);
		if (bobPinned.outcome !== "pinned") throw new Error("bob not pinned");
		expect(
			await readback({
				id: bobPinned.receipt.id,
				candidateDigest: bobPinned.receipt.candidateDigest,
			}),
		).toBe("denied");
		// A pin re-issued at another revision never admits the old receipt.
		await client`update platform.connection_principal_pins set revision=revision+1 where user_id='alice'`;
		expect(await readback(own)).toBe("denied");
	});

	/** Phases 1 and 2 under one attempt: pinned, exchange sent and settled `exchanged`. */
	async function exchanged(
		flow: Awaited<ReturnType<typeof confirmed>>,
		principalId = "principal-a",
	) {
		const phase = await bindingReadback(flow);
		const pinned = await manual.commitConfirmPin({
			...phase,
			candidate: await candidateFor(flow, phase, principalId),
		});
		if (pinned.outcome !== "pinned") throw new Error("not pinned");
		const attempt = {
			confirmCommandId: phase.confirmCommandId,
			attemptId: phase.attemptId,
			attemptOwner: phase.attemptOwner,
			authorizationId: phase.authorizationId,
		};
		const exchange = await manual.openConfirmPhase({
			...attempt,
			phase: "confirm_exchange",
		});
		if (!exchange?.receipt) throw new Error("phase 2 not opened");
		expect(
			await manual.commitDelivery({
				commandId: exchange.phaseCommandId,
				attemptId: phase.attemptId,
				attemptOwner: phase.attemptOwner,
				command: "confirm_exchange",
				authorizationId: phase.authorizationId,
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(true);
		expect(
			await manual.settleConfirmPhase({
				...attempt,
				phaseCommandId: exchange.phaseCommandId,
				phase: "confirm_exchange",
				outcome: "exchanged",
			}),
		).toBe("exchanged");
		return { ...attempt, exchangeCommandId: exchange.phaseCommandId, exchange };
	}
	const evidence = (expiresIn = 3_600_000) => ({
		commitDigest: randomBytes(32).toString("hex"),
		expiresAt: Date.now() + expiresIn,
	});
	const permitCount = async (authorizationId: string) => {
		const [row] =
			await client`select count(*)::int as n from platform.connection_manual_install_permits where authorization_id=${authorizationId}`;
		return row?.n;
	};

	// §13.5.6 动态安装的启用许可.
	it("writes the permit once from the exchange's own evidence and completes the confirm", async () => {
		const flow = await confirmed();
		const done = await exchanged(flow);
		const publication = evidence();
		expect(await manual.commitPermit({ ...done, publication })).toBe(
			"permitted",
		);
		const [permit] = await client`
			select id, confirm_command_id, exchange_command_id, pin_receipt_id, binding, commit_digest, claim_owner, claim_fence::int as claim_fence,
				expires_at <= ${dynamic.principalMapping.notAfter}::timestamptz as bounded
			from platform.connection_manual_install_permits where authorization_id=${flow.run.authorizationId}`;
		const template = flow.run.template;
		// #4333 §13.5.6: the permit's reference is the exchange command reference,
		// the only one the Host already holds.
		expect(permit?.id).toBe(done.exchangeCommandId);
		expect(permit).toMatchObject({
			confirm_command_id: done.confirmCommandId,
			exchange_command_id: done.exchangeCommandId,
			pin_receipt_id: done.exchange.receipt?.id,
			commit_digest: publication.commitDigest,
			claim_owner: "worker-a",
			claim_fence: 1,
			bounded: true,
			binding: {
				schemaVersion: 1,
				principal: template.principal,
				agentId: "agent-a",
				conversationId: template.reference.conversationId,
				association: template.association,
				target: {
					hostRef: template.target.hostRef,
					sandboxId: template.target.sandboxId,
					podUid: template.target.podUid,
					sessionGeneration: template.target.sessionGeneration,
					resourceFence: template.target.resourceFence,
				},
			},
		});
		expect((await pinFacts(flow.run.authorizationId))?.confirm).toBe(
			"confirm:completed,confirm_binding_readback:completed,confirm_exchange:completed",
		);
		// Written once; a replay or another evidence never re-records it.
		expect(
			await manual.commitPermit({ ...done, publication: evidence() }),
		).toBe("stale");
		expect(await permitCount(flow.run.authorizationId)).toBe(1);
	});

	it.each([
		[
			"the original fence moved",
			() =>
				client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`,
		],
		[
			"the pin was released",
			() =>
				client`update platform.connection_principal_pins set released_at=now(),
					release_requested_at=now(), release_reason='administrator',
					release_actor_id='admin-1', release_reference='https://example.test/unpin'`,
		],
		[
			"the authorization was revoked",
			() =>
				client`update platform.connection_installation_authorizations set status='revoked'`,
		],
		[
			"the confirm attempt lapsed while still sending",
			() =>
				client`update platform.connection_installation_commands
					set attempt_expires_at=clock_timestamp()-interval '1 second' where status='sending'`,
		],
		[
			"the Session stopped",
			() =>
				client`update platform.session_sandbox_allocations set desired_state='stopped' where conversation_id='conversation-a'`,
		],
	])("writes no permit once %s", async (_name, change) => {
		const flow = await confirmed();
		const done = await exchanged(flow);
		await change();
		expect(
			await manual.commitPermit({ ...done, publication: evidence() }),
		).toBe("stale");
		expect(await permitCount(flow.run.authorizationId)).toBe(0);
	});

	it("writes no permit for another attempt, an unsettled exchange or expired evidence", async () => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		expect(
			(
				await manual.commitConfirmPin({
					...phase,
					candidate: await candidateFor(flow, phase),
				})
			).outcome,
		).toBe("pinned");
		const attempt = {
			confirmCommandId: phase.confirmCommandId,
			attemptId: phase.attemptId,
			attemptOwner: phase.attemptOwner,
			authorizationId: phase.authorizationId,
		};
		const exchange = await manual.openConfirmPhase({
			...attempt,
			phase: "confirm_exchange",
		});
		if (!exchange) throw new Error("phase 2 not opened");
		const input = { ...attempt, exchangeCommandId: exchange.phaseCommandId };
		// The exchange was opened but never settled `exchanged`.
		expect(
			await manual.commitPermit({ ...input, publication: evidence() }),
		).toBe("stale");
		await client`update platform.connection_installation_commands set status='completed' where id=${exchange.phaseCommandId}`;
		expect(
			await manual.commitPermit({
				...input,
				attemptOwner: "worker-b",
				publication: evidence(),
			}),
		).toBe("stale");
		expect(
			await manual.commitPermit({ ...input, publication: evidence(-1000) }),
		).toBe("stale");
		expect(await permitCount(flow.run.authorizationId)).toBe(0);
		expect(
			await manual.commitPermit({ ...input, publication: evidence() }),
		).toBe("permitted");
	});

	/** The permit read of a currently approved Execution of the same installation. */
	async function permitted() {
		const flow = await confirmed();
		const done = await exchanged(flow);
		const publication = evidence();
		expect(await manual.commitPermit({ ...done, publication })).toBe(
			"permitted",
		);
		const [row] =
			await client`select id from platform.connection_manual_install_permits where authorization_id=${flow.run.authorizationId}`;
		const { command: _command, ...base } = flow.run.commandReadback;
		const request = {
			...base,
			purpose: "permit" as const,
			permit: { id: row?.id as string, commitDigest: publication.commitDigest },
		};
		return { flow, request };
	}

	describe("fixed native Skill permit readback", { timeout: 15_000 }, () => {
		let nativeExecutionId: string | undefined;
		let originalResourcePolicy: postgres.JSONValue | undefined;
		afterEach(async () => {
			beforeResolveUser = undefined;
			if (nativeExecutionId) {
				await client`delete from platform.outbox_items where scope_type='conversation' and scope_id='conversation-a'
					and payload->>'executionId'=${nativeExecutionId}`;
				await client`delete from platform.conversation_stops where execution_id=${nativeExecutionId}`;
				await client`delete from platform.task_authorization_records where execution_id=${nativeExecutionId}`;
				await client`delete from platform.conversation_audit_events where execution_id=${nativeExecutionId}`;
				await client`delete from platform.conversation_executions where execution_id=${nativeExecutionId}`;
				nativeExecutionId = undefined;
			}
			await client`delete from platform.idempotency_records where scope_type='conversation' and scope_id='conversation-a'
				and command_type='native-capability.invoke' and idempotency_key='native-permit'`;
			await client`delete from platform.conversation_audit_events where conversation_id='conversation-a' and trace_id='native-fixture'`;
			if (originalResourcePolicy !== undefined) {
				await client`delete from platform.workload_reconciliations where agent_id='agent-a'`;
				await client`delete from platform.agent_configuration_revisions where agent_id='agent-a' and source_reference='native-permit-fixture'`;
				await client`update platform.session_sandbox_allocations
					set resource_policy=${originalResourcePolicy === null ? null : client.json(originalResourcePolicy)}::jsonb
					where conversation_id='conversation-a'`;
				originalResourcePolicy = undefined;
			}
			await client`update platform.conversations set status='active' where id='conversation-a'`;
		});
		async function seedNativeDeployment() {
			const agentId = "agent-a";
			const [sandbox] = await client<{ resource_policy: postgres.JSONValue }[]>`
				select resource_policy from platform.session_sandbox_allocations where conversation_id='conversation-a'`;
			if (!sandbox) throw new Error("Expected original Session Sandbox");
			originalResourcePolicy = sandbox.resource_policy;
			const deployment = workloadDesiredFixture(1, agentId, "internal-only");
			const configuration = {
				schemaVersion: 2,
				agentId,
				revision: 1,
				channels: [],
				channelRevision: "channels-a",
				modelConfiguration: {
					catalogRevision: "catalog-fixture",
					options: [
						{
							optionId: "model-option-fixture",
							endpointId: "endpoint-fixture",
							modelId: "model-fixture",
							reasoningLevels: ["medium"],
							credential: {
								secretId: "model-secret-fixture",
								version: 1,
								isSet: true,
							},
						},
					],
					defaultOptionId: "model-option-fixture",
					defaultReasoningLevel: "medium",
				},
				secrets: [],
				environment: [],
				source: {
					kind: "standard",
					templateId: "codex",
					imageDigest: deployment.imageDigest,
					admissionRevision: "admission-a",
					allowedEnvironmentKeys: [],
					allowedSecretKeys: [],
					platformManagedKeys: [],
					connectionEnabled: true,
				},
			};
			const version = {
				configuration,
				deployment,
				executionCapacity: {
					schemaVersion: 1,
					imageDigest: deployment.imageDigest,
					resourceProfileRef: deployment.resourceProfileRef,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(workloadTestPolicy),
					maximumConcurrentExecutions: 8,
					conformanceEvidenceHash: "c".repeat(64),
				},
			};
			await client`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, configuration, created_at)
				values (${agentId},1,'native-permit-fixture',${client.json(configuration)},now()) on conflict do nothing`;
			await client`insert into platform.workload_reconciliations (agent_id, revision, state, registered_pod_uid, next_attempt_at)
				values (${agentId},1,${client.json({
					schemaVersion: 1,
					agentId,
					sourceConfigurationRevision: 1,
					sourceLifecycleRevision: 1,
					revision: 1,
					fence: 1,
					phase: "ready",
					candidate: version,
					verified: version,
					verifiedRevision: 1,
					identity: { uid: "native-fixture-workload", generation: 1 },
					rollback: false,
					failureCode: null,
					attempts: 0,
				})},'native-fixture-host-pod',now()) on conflict do nothing`;
			// Earlier cases prepare this Session with another deployment's policy.
			// Install the fixture policy from the same Workload the Worker will check.
			await client`update platform.session_sandbox_allocations set resource_policy=null where conversation_id='conversation-a'`;
			await markSessionSandboxReadyFixture(client, "conversation-a");
			const candidate = {
				sha256: "d".repeat(64),
				provider: "codex" as const,
				validUntil: Date.now() + 60_000,
				sourceCommit: "a".repeat(40),
			};
			await client`insert into platform.conversation_audit_events
				(id, conversation_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
				select ${randomUUID()}, conversation_id, agent_id, actor_id, 'conversation.sandbox.allocated',
					'native-fixture', 'native-fixture', now(),
					jsonb_build_object('sandboxId',sandbox_id,'sessionGeneration',session_generation,'paseoStdioCandidate',${client.json(candidate)}::jsonb)
				from platform.session_sandbox_allocations where conversation_id='conversation-a'`;
			return { candidate, imageDigest: deployment.imageDigest };
		}

		async function dispatchNative(kind: "skill" | "command" = "skill") {
			const { request } = await permitted();
			const deployment = await seedNativeDeployment();
			await client`update platform.conversation_executions set status='completed' where execution_id='execution-a'`;
			await client`update platform.outbox_items set status='succeeded', lease_owner=null, lease_expires_at=null where id='item-a'`;
			await client`update platform.conversations set status='ready' where id='conversation-a'`;
			const transaction = new PostgresConversationExecutionTransactionV1({
				databaseUrl: database.databaseUrl,
				confirmSavedPersonalRelayKey: async () => true,
				userDirectory: directory,
				candidateAdmission: async () => ({
					configurationRevision: 1,
					runtimeRevision: 1,
					validUntil: deployment.candidate.validUntil,
					paseoStdioCandidate: deployment.candidate,
					imageDigest: deployment.imageDigest,
					async release() {},
				}),
			});
			const store = new PostgresConversationDispatchStoreV1({
				databaseUrl: database.databaseUrl,
			});
			try {
				const capabilityId = "a".repeat(64);
				const directoryRevision = "b".repeat(64);
				const admission = createNativeCapabilityAdmissionUseCaseV1({
					authorization: {
						async authorize() {
							return {
								outcome: "allowed",
								authority: {
									schemaVersion: 1,
									agentId: "agent-a",
									actorId: "alice",
									channelId: "web",
									authorizationRevision: "agent-r1",
									supportsSupplementaryInstruction: false,
									taskBoundary: {
										schemaVersion: 1,
										principal: { kind: "user", id: "alice" },
										agentId: "agent-a",
										channelId: "web",
										identityRevision: "identity-r1",
										agentAuthorizationRevision: "agent-r1",
										accessSources: [{ kind: "user", userId: "alice" }],
									},
								},
							};
						},
					},
					transaction,
					metadata: new FakeNativeCapabilityMetadataRevalidationV1({
						hostScopeRef: "host-a",
						projection: {
							selector: kind === "skill" ? "skills" : "commands",
							revision: directoryRevision,
							capabilities: [
								{
									id: capabilityId,
									kind,
									name: kind === "skill" ? "connection-result" : "compact",
									description: "Runtime metadata fixture",
									source: {
										name: kind === "skill" ? "fixed-deployment" : "runtime",
										version: "1.0.0",
									},
									availability: kind === "skill" ? "discovered" : "available",
								},
							],
						},
					}),
				});
				const result = await admission.admit({
					schemaVersion: 1,
					conversationId: "conversation-a",
					capabilityId,
					directoryRevision,
					parameters: kind === "skill" ? "format=brief" : "",
					idempotencyKey: "native-permit",
					requestId: "native-permit",
					traceId: "native-permit",
				});
				expect(result.outcome).toBe("accepted");
				if (result.outcome !== "accepted")
					throw new Error("Expected native admission");
				const { plan } = result;
				nativeExecutionId = plan.executionId;
				await expect
					.poll(async () => {
						const [item] =
							await client`select available_at <= clock_timestamp() as due from platform.outbox_items where id=${plan.outbox.id}`;
						return item?.due;
					})
					.toBe(true);
				const leased = await store.claim({
					schemaVersion: 1,
					itemId: plan.outbox.id,
					workerId: "worker-a",
					leaseDurationMs: 30_000,
				});
				expect(leased.outcome).toBe("claimed");
				if (leased.outcome !== "claimed")
					throw new Error("Expected native claim");
				const state = await store.readRuntimeState({ claim: leased.claim });
				if (!state?.originalOperationDigest)
					throw new Error("Expected native dispatch binding");
				await expect(
					store.prepareRuntimeDispatch({
						claim: leased.claim,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(true);
				await expect(
					store.recordRuntimeResponse({
						claim: leased.claim,
						hostSessionRef: "host-a",
						originalOperationAccepted: true,
						transition: {
							executionStatus: "processing",
							conversationStatus: "active",
						},
					}),
				).resolves.toBe(true);
				return {
					plan,
					request: {
						...request,
						reference: { ...request.reference, executionId: plan.executionId },
					},
				};
			} finally {
				await store.close();
				await transaction.close();
			}
		}

		async function readPermitAndDelivery(executionId: string) {
			return {
				permits:
					await client`select * from platform.connection_manual_install_permits`,
				deliveries:
					await client`select * from platform.outbox_items where payload->>'executionId'=${executionId}`,
			};
		}

		it("reads the same committed permit twice from a newly dispatched fixed Skill", async () => {
			const { plan, request } = await dispatchNative();
			const before = await readPermitAndDelivery(plan.executionId);
			expect(await manual.readback(request)).toBe("allowed");
			expect(
				await manual.readback({
					...request,
					nonce: randomBytes(32).toString("base64url"),
				}),
			).toBe("allowed");
			expect(await readPermitAndDelivery(plan.executionId)).toEqual(before);
		});

		it.each(["before readback", "during directory lookup"] as const)(
			"denies a fixed Skill when its deployment candidate expires %s",
			async (when) => {
				const { plan, request } = await dispatchNative();
				expect(await manual.readback(request)).toBe("allowed");
				const before = await readPermitAndDelivery(plan.executionId);
				const offsetMs = when === "before readback" ? -1_000 : 3_000;
				const [candidate] = await client<{ valid_until: string }[]>`
					update platform.conversation_audit_events
					set details=jsonb_set(details,'{paseoStdioCandidate,validUntil}',
						to_jsonb(floor(extract(epoch from clock_timestamp())*1000)::bigint + ${offsetMs}::bigint))
					where conversation_id=${plan.conversationId} and trace_id='native-fixture'
					returning details #>> '{paseoStdioCandidate,validUntil}' as valid_until
				`;
				if (!candidate) throw new Error("Expected deployment candidate");
				if (when === "during directory lookup") {
					const cutoff = candidate.valid_until;
					const resolveUser = async () => {
						beforeResolveUser = undefined;
						const [state] = await client`
							select clock_timestamp() < to_timestamp(${cutoff}::double precision / 1000) as current
						`;
						expect(state?.current).toBe(true);
						await client`select pg_sleep_until(to_timestamp(${cutoff}::double precision / 1000))`;
					};
					const lookup = vi.fn(resolveUser);
					beforeResolveUser = lookup;
					expect(await manual.readback(request)).toBe("denied");
					expect(lookup).toHaveBeenCalledOnce();
				} else {
					expect(await manual.readback(request)).toBe("denied");
				}
				expect(await readPermitAndDelivery(plan.executionId)).toEqual(before);
			},
		);

		it("denies a delivery carrying only the native operation name", async () => {
			const { request } = await permitted();
			await client`update platform.outbox_items set operation='conversation.native-capability.invoke.v1' where id='item-a'`;
			try {
				expect(await manual.readback(request)).toBe("denied");
			} finally {
				await client`update platform.outbox_items set operation='conversation.turn.submit.v1' where id='item-a'`;
			}
		});

		it("denies readback when the native delivery is missing and only an ordinary delivery remains", async () => {
			const { plan, request } = await dispatchNative();
			expect(await manual.readback(request)).toBe("allowed");
			await client`update platform.outbox_items
				set id=${`conversation:turn:${plan.executionId}`}, operation='conversation.turn.submit.v1'
				where id=${plan.outbox.id}`;
			expect(await manual.readback(request)).toBe("denied");
		});

		it("denies an admitted native command and a forged Skill operation", async () => {
			const { plan, request } = await dispatchNative("command");
			expect(await manual.readback(request)).toBe("denied");
			await client`update platform.outbox_items
				set payload=payload || '{"capabilityKind":"skill"}'::jsonb
				where id=${plan.outbox.id}`;
			expect(await manual.readback(request)).toBe("denied");
		});

		it.each([
			"missing admission",
			"missing original allocation",
			"different payload",
			"missing owner",
			"expired lease",
			"changed fence",
			"unknown original send",
			"revoked execution authorization",
			"revoked installation",
			"stopped Session",
		] as const)("denies a fixed Skill with %s", async (reason) => {
			const { plan, request } = await dispatchNative();
			expect(await manual.readback(request)).toBe("allowed");
			switch (reason) {
				case "missing admission":
					await client`delete from platform.idempotency_records where scope_id=${plan.conversationId}
						and idempotency_key=${plan.idempotency.key}`;
					break;
				case "missing original allocation":
					await client`delete from platform.conversation_audit_events
						where conversation_id=${plan.conversationId} and trace_id='native-fixture'`;
					break;
				case "different payload":
					await client`update platform.outbox_items set payload=jsonb_set(payload,'{capabilityId}',to_jsonb(${"c".repeat(64)}::text))
						where id=${plan.outbox.id}`;
					break;
				case "missing owner":
					await client`update platform.outbox_items set status='retry_scheduled',lease_owner=null,lease_expires_at=null
						where id=${plan.outbox.id}`;
					break;
				case "expired lease":
					await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second'
						where id=${plan.outbox.id}`;
					break;
				case "changed fence":
					await client`update platform.outbox_items set delivery_fence=delivery_fence+1 where id=${plan.outbox.id}`;
					break;
				case "unknown original send":
					await client`update platform.conversation_executions set status='unknown' where execution_id=${plan.executionId}`;
					break;
				case "revoked execution authorization":
					await client`update platform.task_authorization_records set revoked_at=now() where execution_id=${plan.executionId}`;
					break;
				case "revoked installation":
					await client`update platform.connection_installation_authorizations set status='revoked' where id=${request.authorizationId}`;
					break;
				case "stopped Session":
					await client`update platform.session_sandbox_allocations set desired_state='stopped'
						where conversation_id=${plan.conversationId}`;
					break;
			}
			const before = await readPermitAndDelivery(plan.executionId);
			expect(await manual.readback(request)).toBe("denied");
			expect(before.permits).toHaveLength(1);
			expect(await readPermitAndDelivery(plan.executionId)).toEqual(before);
		});

		it("denies the old claim if its owner changes during directory lookup", async () => {
			const { plan, request } = await dispatchNative();
			beforeResolveUser = async () => {
				beforeResolveUser = undefined;
				await client`update platform.outbox_items set lease_owner='worker-b' where id=${plan.outbox.id}`;
			};
			expect(await manual.readback(request)).toBe("denied");
		});

		it("denies a native lease that expires during directory lookup", async () => {
			const { plan, request } = await dispatchNative();
			beforeResolveUser = async () => {
				beforeResolveUser = undefined;
				await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second'
					where id=${plan.outbox.id}`;
			};
			expect(await manual.readback(request)).toBe("denied");
		});

		it("denies a fixed Skill read for another principal or Execution", async () => {
			const { request } = await dispatchNative();
			expect(
				await manual.readback({
					...request,
					principal: { kind: "user", id: "bob" },
				}),
			).toBe("denied");
			expect(
				await manual.readback({
					...request,
					reference: { ...request.reference, executionId: "execution-b" },
				}),
			).toBe("denied");
		});
	});

	it("lets the same installation's current Execution read its permit after the original claim ended", async () => {
		const { request } = await permitted();
		expect(await manual.readback(request)).toBe("allowed");
		// The original claim ends; the same Execution is claimed again at fence 4.
		await client`update platform.outbox_items set delivery_fence=4 where id='item-a'`;
		await client`update platform.conversation_executions set delivery_fence=4 where execution_id='execution-a'`;
		expect(await manual.readback(request)).toBe("allowed");
		// Without a live claim of its own the current Execution reads nothing.
		await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id='item-a'`;
		expect(await manual.readback(request)).toBe("denied");
	});

	it.each([
		"conversation.turn.regenerate.v1",
		"conversation.turn.supplement.v1",
	])(
		"preserves the existing permit read for %s",
		async (operation) => {
			const { request } = await permitted();
			await client`update platform.outbox_items set operation=${operation} where id='item-a'`;
			try {
				expect(await manual.readback(request)).toBe("allowed");
				await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id='item-a'`;
				expect(await manual.readback(request)).toBe("denied");
			} finally {
				await client`update platform.outbox_items set operation='conversation.turn.submit.v1' where id='item-a'`;
			}
		},
		15_000,
	);

	it("reads no permit when the current claim lapses during the directory read", async () => {
		const { request } = await permitted();
		beforeResolveUser = async () => {
			beforeResolveUser = undefined;
			await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id='item-a'`;
		};
		expect(await manual.readback(request)).toBe("denied");
	});

	it.each([
		[
			"another commit digest",
			(r: Record<string, unknown>) => ({
				...r,
				permit: { ...(r.permit as object), commitDigest: "9".repeat(64) },
			}),
		],
		[
			"another user",
			(r: Record<string, unknown>) => ({
				...r,
				principal: { kind: "user", id: "bob" },
			}),
		],
		[
			"another Agent",
			(r: Record<string, unknown>) => ({
				...r,
				reference: { ...(r.reference as object), agentId: "agent-b" },
			}),
		],
		[
			"another Execution",
			(r: Record<string, unknown>) => ({
				...r,
				reference: { ...(r.reference as object), executionId: "execution-bob" },
			}),
		],
		[
			"another Sandbox target",
			(r: Record<string, unknown>) => ({
				...r,
				target: { ...(r.target as object), resourceFence: 9 },
			}),
		],
		[
			"an install command",
			(r: Record<string, unknown>) => ({
				...r,
				command: {
					commandId: "command-x",
					attemptId: "attempt-x",
					attemptOwner: "worker-a",
					command: "status",
					requestDigest: "1".repeat(64),
					registrationKeyHash: "2".repeat(64),
				},
			}),
		],
	])("refuses a permit read naming %s", async (_name, alter) => {
		const { request } = await permitted();
		expect(await manual.readback(alter(request) as never)).toBe("denied");
		expect(await manual.readback(request)).toBe("allowed");
	});

	it.each([
		[
			"the pin was released (item 6)",
			() =>
				client`update platform.connection_principal_pins set released_at=now(),
					release_requested_at=now(), release_reason='administrator',
					release_actor_id='admin-1', release_reference='https://example.test/unpin'`,
		],
		[
			"the installation is being revoked",
			() =>
				client`update platform.connection_manual_installations set revoke_state='pending'`,
		],
		[
			"the permit expired",
			() =>
				client`update platform.connection_manual_install_permits set expires_at=clock_timestamp()-interval '1 second'`,
		],
		[
			"the Owner association moved to a new revision",
			() => associate("agent-a", "connection-agent-a", 2),
		],
	])("stops the permit once %s", async (_name, change) => {
		const { request } = await permitted();
		await change();
		expect(await manual.readback(request)).toBe("denied");
	});

	it("stops the permit at the exception's notAfter (item 8)", async () => {
		const { request } = await permitted();
		const late = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: {
				...policy,
				dynamic: {
					...dynamic,
					principalMapping: {
						...dynamic.principalMapping,
						notAfter: "2026-01-01T00:00:00Z",
					},
				},
			},
		});
		try {
			expect(await late.readback(request)).toBe("denied");
		} finally {
			await late.close();
		}
		expect(await manual.readback(request)).toBe("allowed");
	});

	// #4314 MUST 1: like every other readback purpose, the permit read checks
	// the template against the deployment's current system access approval.
	it("stops the permit once the deployment's system access approval changed", async () => {
		const { request } = await permitted();
		const source = { ref: "platform-deployment", revision: "r2" };
		const reapproved = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: {
				...policy,
				approval: { ...systemApproval, source },
				dynamic: {
					...dynamic,
					principalMapping: {
						...dynamic.principalMapping,
						approvalSource: source,
					},
				},
			},
		});
		try {
			expect(await reapproved.readback(request)).toBe("denied");
		} finally {
			await reapproved.close();
		}
		expect(await manual.readback(request)).toBe("allowed");
	});

	// #4314 S2: the current Execution's actual Pod and resource fence come from
	// the Store, not from the request; a drift there stops the permit too.
	it.each([
		[
			"the current Pod UID",
			() =>
				client`update platform.session_sandbox_allocations set resource_observation=jsonb_set(resource_observation,
					'{resources}', (select jsonb_agg(case when r->>'kind'='Pod' then jsonb_set(r, '{uid}', '"pod-replaced"') else r end)
						from jsonb_array_elements(resource_observation->'resources') r))
					where conversation_id='conversation-a'`,
		],
		[
			"the Sandbox resource fence",
			() =>
				client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1
					where conversation_id='conversation-a'`,
		],
	])("stops the permit once %s moved in the Store", async (_name, change) => {
		const { request } = await permitted();
		const [saved] =
			await client`select resource_observation, resource_fence from platform.session_sandbox_allocations
				where conversation_id='conversation-a'`;
		try {
			await change();
			expect(await manual.readback(request)).toBe("denied");
		} finally {
			await client`update platform.session_sandbox_allocations
				set resource_observation=${client.json(saved?.resource_observation as never)}, resource_fence=${saved?.resource_fence as string}
				where conversation_id='conversation-a'`;
		}
		expect(await manual.readback(request)).toBe("allowed");
	});

	// #4312 S1: a confirm that ends without a permit is closed at once and its
	// original key revoked while the original claim can still carry the revoke.
	it("closes an exchanged confirm without a permit as soon as its attempt lapses", async () => {
		const flow = await confirmed();
		await exchanged(flow);
		await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second'
			where authorization_id=${flow.run.authorizationId} and status='sending'`;
		const pending = await manual.listPending(32, ["execution-a"]);
		expect(await pinFacts(flow.run.authorizationId)).toEqual({
			pins: 1,
			receipts: 1,
			status: "revoked",
			revoke_state: "pending",
			confirm:
				"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:completed",
		});
		// The revoke is listed for the original Execution, whose claim still holds.
		expect(
			pending.filter(
				(item) =>
					item.authorizationId === flow.run.authorizationId &&
					item.command === "revoke",
			),
		).toHaveLength(1);
		expect(await permitCount(flow.run.authorizationId)).toBe(0);
	});

	// C1c-2b-2b (§13.5.6 exception recovery): an exchange that completed without
	// a permit can never be enabled later, so its own attempt ends the logical
	// confirm unknown at once instead of waiting for the attempt to lapse. The
	// next sweep closes the installation and queues the original key's revoke
	// while the original claim still holds; nothing is re-exchanged or re-granted.
	it("ends an exchanged confirm without a permit at once and queues the original key's revoke", async () => {
		const flow = await confirmed();
		const done = await exchanged(flow);
		expect(await manual.endConfirmWithoutPermit(done)).toBe("unknown");
		expect((await pinFacts(flow.run.authorizationId))?.confirm).toBe(
			"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:completed",
		);
		const pending = await manual.listPending(32, ["execution-a"]);
		expect(await pinFacts(flow.run.authorizationId)).toEqual({
			pins: 1,
			receipts: 1,
			status: "revoked",
			revoke_state: "pending",
			confirm:
				"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:completed",
		});
		expect(
			pending
				.filter((item) => item.authorizationId === flow.run.authorizationId)
				.map((item) => item.command),
		).toEqual(["revoke"]);
		// A replay changes nothing; no permit can follow and no phase reopens.
		expect(await manual.endConfirmWithoutPermit(done)).toBe("stale");
		expect(
			await manual.commitPermit({ ...done, publication: evidence() }),
		).toBe("stale");
		expect(
			await manual.openConfirmPhase({ ...done, phase: "confirm_exchange" }),
		).toBeNull();
		expect(await permitCount(flow.run.authorizationId)).toBe(0);
	});

	it("ends no confirm for another attempt or installation, nor a permitted one", async () => {
		const alice = await confirmed();
		const done = await exchanged(alice);
		const bob = await confirmed("bob", "bob", "worker-b");
		const bobDone = await exchanged(bob, "principal-b");
		for (const input of [
			{ ...done, attemptOwner: "worker-b" },
			{ ...done, attemptId: randomUUID() },
			// Another user's installation of the same Agent: its phase, its
			// authorization or its logical confirm never ends alice's confirm.
			{ ...done, exchangeCommandId: bobDone.exchangeCommandId },
			{ ...done, authorizationId: bobDone.authorizationId },
			{ ...done, confirmCommandId: bobDone.confirmCommandId },
			{ ...bobDone, authorizationId: done.authorizationId },
		])
			expect(await manual.endConfirmWithoutPermit(input)).toBe("stale");
		expect(
			await manual.commitPermit({ ...bobDone, publication: evidence() }),
		).toBe("permitted");
		expect(await manual.endConfirmWithoutPermit(bobDone)).toBe("stale");
		expect((await pinFacts(alice.run.authorizationId))?.confirm).toBe(
			"confirm:sending,confirm_binding_readback:completed,confirm_exchange:completed",
		);
		expect(await pinFacts(bob.run.authorizationId)).toMatchObject({
			status: "confirmed",
			revoke_state: "not_required",
			confirm:
				"confirm:completed,confirm_binding_readback:completed,confirm_exchange:completed",
		});
		expect(await permitCount(bob.run.authorizationId)).toBe(1);
	});

	it("ends no confirm whose exchange is still sending or ended unknown", async () => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		expect(
			(
				await manual.commitConfirmPin({
					...phase,
					candidate: await candidateFor(flow, phase),
				})
			).outcome,
		).toBe("pinned");
		const attempt = {
			confirmCommandId: phase.confirmCommandId,
			attemptId: phase.attemptId,
			attemptOwner: phase.attemptOwner,
			authorizationId: phase.authorizationId,
		};
		const exchange = await manual.openConfirmPhase({
			...attempt,
			phase: "confirm_exchange",
		});
		if (!exchange) throw new Error("phase 2 not opened");
		const input = { ...attempt, exchangeCommandId: exchange.phaseCommandId };
		expect(await manual.endConfirmWithoutPermit(input)).toBe("stale");
		expect(
			await manual.commitDelivery({
				commandId: exchange.phaseCommandId,
				attemptId: phase.attemptId,
				attemptOwner: phase.attemptOwner,
				command: "confirm_exchange",
				authorizationId: phase.authorizationId,
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(true);
		// Sent but not settled: only the settlement decides it.
		expect(await manual.endConfirmWithoutPermit(input)).toBe("stale");
		expect((await pinFacts(flow.run.authorizationId))?.confirm).toBe(
			"confirm:sending,confirm_binding_readback:completed,confirm_exchange:sending",
		);
		expect(
			await manual.settleConfirmPhase({
				...attempt,
				phaseCommandId: exchange.phaseCommandId,
				phase: "confirm_exchange",
				outcome: "unknown",
			}),
		).toBe("unknown");
		expect(await manual.endConfirmWithoutPermit(input)).toBe("stale");
	});

	// Ending a confirm only closes, so it never waits for the original claim. The
	// revoke it leads to still runs only under that claim: once the fence moved,
	// the original key is kept unknown for the Connection owner, never sent under
	// the new claim.
	it("ends the confirm after the original fence moved but never revokes under the new claim", async () => {
		const flow = await confirmed();
		const done = await exchanged(flow);
		await client`update platform.outbox_items set delivery_fence=4 where id='item-a'`;
		await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1 where conversation_id='conversation-a'`;
		expect(await manual.endConfirmWithoutPermit(done)).toBe("unknown");
		await manual.listPending(32, ["execution-a"]);
		const [revoke] =
			await client`select id from platform.connection_installation_commands where authorization_id=${flow.run.authorizationId} and command='revoke'`;
		expect(
			await manual.claim({
				commandId: revoke?.id as string,
				attemptId: randomUUID(),
				attemptOwner: "worker-a",
			}),
		).toBeNull();
		expect(await pinFacts(flow.run.authorizationId)).toMatchObject({
			status: "revoked",
			revoke_state: "unknown",
		});
		const [command] =
			await client`select status from platform.connection_installation_commands where id=${revoke?.id as string}`;
		expect(command?.status).toBe("unknown");
	});

	it("keeps a permitted install open after its confirm attempt and claim end", async () => {
		const { flow, request } = await permitted();
		await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second'
			where authorization_id=${flow.run.authorizationId}`;
		await client`update platform.outbox_items set delivery_fence=4 where id='item-a'`;
		await client`update platform.conversation_executions set delivery_fence=4 where execution_id='execution-a'`;
		await manual.listPending(32, ["execution-a"]);
		expect(await pinFacts(flow.run.authorizationId)).toMatchObject({
			status: "confirmed",
			revoke_state: "not_required",
		});
		expect(await manual.readback(request)).toBe("allowed");
	});

	// #4312 S2: the exchange readback refuses another installation's receipt,
	// another Agent and a moved Owner association.
	it("refuses an exchange readback with another installation's receipt, another Agent or a moved association", async () => {
		const alice = await confirmed();
		const alicePhase = await bindingReadback(alice);
		expect(
			(
				await manual.commitConfirmPin({
					...alicePhase,
					candidate: await candidateFor(alice, alicePhase),
				})
			).outcome,
		).toBe("pinned");
		// Another user's installation of the same Agent, with its own receipt.
		const other = await confirmed("bob", "bob", "worker-b");
		const otherPhase = await bindingReadback(other);
		const otherPinned = await manual.commitConfirmPin({
			...otherPhase,
			candidate: await candidateFor(other, otherPhase, "principal-b"),
		});
		if (otherPinned.outcome !== "pinned") throw new Error("other not pinned");
		const exchange = await manual.openConfirmPhase({
			confirmCommandId: alicePhase.confirmCommandId,
			attemptId: alicePhase.attemptId,
			attemptOwner: alicePhase.attemptOwner,
			authorizationId: alicePhase.authorizationId,
			phase: "confirm_exchange",
		});
		if (!exchange?.receipt) throw new Error("phase 2 not opened");
		expect(
			await manual.commitDelivery({
				commandId: exchange.phaseCommandId,
				attemptId: alicePhase.attemptId,
				attemptOwner: alicePhase.attemptOwner,
				command: "confirm_exchange",
				authorizationId: alicePhase.authorizationId,
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(true);
		const [row] =
			await client`select descriptor_digest from platform.connection_manual_installations where authorization_id=${alice.run.authorizationId}`;
		const readback = (
			pinReceipt: { id: string; candidateDigest: string },
			agentId = "agent-a",
		) =>
			manual.readback({
				...alice.run.commandReadback,
				reference: { ...alice.run.commandReadback.reference, agentId },
				command: {
					...alice.run.commandReadback.command,
					commandId: exchange.phaseCommandId,
					attemptId: alicePhase.attemptId,
					attemptOwner: alicePhase.attemptOwner,
					command: "confirm_exchange",
					requestDigest: "7".repeat(64),
					descriptorDigest: row?.descriptor_digest as string,
					pinReceipt,
				},
			});
		const own = {
			id: exchange.receipt.id,
			candidateDigest: exchange.receipt.candidateDigest,
		};
		expect(await readback(own)).toBe("allowed");
		expect(
			await readback({
				id: otherPinned.receipt.id,
				candidateDigest: otherPinned.receipt.candidateDigest,
			}),
		).toBe("denied");
		expect(await readback(own, "agent-b")).toBe("denied");
		await associate("agent-a", "connection-agent-a", 2);
		expect(await readback(own)).toBe("denied");
	});

	// #4309 S2 (§13.5.6): only the original attempt drives the phases and an
	// unknown confirm is never resent, so a confirm that lapsed after its pin but
	// before its exchange opened is closed and its original key revoked.
	it("closes a confirm stranded between its pin and its exchange and revokes the original key", async () => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		const candidate = await candidateFor(flow, phase);
		expect(
			(await manual.commitConfirmPin({ ...phase, candidate })).outcome,
		).toBe("pinned");
		await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second'
			where authorization_id=${flow.run.authorizationId} and status='sending'`;
		await manual.listPending(32, ["execution-a"]);
		expect(await pinFacts(flow.run.authorizationId)).toEqual({
			pins: 1,
			receipts: 1,
			status: "revoked",
			revoke_state: "pending",
			confirm: "confirm:unknown,confirm_binding_readback:completed",
		});
		const [revoke] =
			await client`select status from platform.connection_installation_commands where authorization_id=${flow.run.authorizationId} and command='revoke'`;
		expect(revoke?.status).toBe("pending");
		expect(
			await manual.openConfirmPhase({
				confirmCommandId: phase.confirmCommandId,
				attemptId: phase.attemptId,
				attemptOwner: phase.attemptOwner,
				authorizationId: phase.authorizationId,
				phase: "confirm_exchange",
			}),
		).toBeNull();
	});

	it("also closes an unknown confirm whose exchange was sent but never settled", async () => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		const candidate = await candidateFor(flow, phase);
		expect(
			(await manual.commitConfirmPin({ ...phase, candidate })).outcome,
		).toBe("pinned");
		const exchange = await manual.openConfirmPhase({
			confirmCommandId: phase.confirmCommandId,
			attemptId: phase.attemptId,
			attemptOwner: phase.attemptOwner,
			authorizationId: phase.authorizationId,
			phase: "confirm_exchange",
		});
		expect(exchange?.receipt).toBeDefined();
		await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second'
			where authorization_id=${flow.run.authorizationId} and status='sending'`;
		await manual.listPending(32, ["execution-a"]);
		expect(await pinFacts(flow.run.authorizationId)).toEqual({
			pins: 1,
			receipts: 1,
			status: "revoked",
			revoke_state: "pending",
			confirm:
				"confirm:unknown,confirm_binding_readback:completed,confirm_exchange:unknown",
		});
	});

	it("refuses a Principal another user confirmed outside the exception", async () => {
		const confirmedElsewhere = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: {
				...policy,
				confirmedPrincipals: [
					{ issuer: system.issuer, principalId: "principal-a", userId: "bob" },
				],
			},
		});
		try {
			const flow = await confirmed();
			const phase = await bindingReadback(flow);
			expect(
				await confirmedElsewhere.commitConfirmPin({
					...phase,
					candidate: await candidateFor(flow, phase),
				}),
			).toEqual({ outcome: "rejected" });
			expect((await pinFacts(flow.run.authorizationId))?.pins).toBe(0);
		} finally {
			await confirmedElsewhere.close();
		}
	});

	it("commits no pin when the original claim expires during the authorization recheck", async () => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		const candidate = await candidateFor(flow, phase);
		// The recheck's directory read outlasts the original lease; another outbox
		// of the same Worker and Execution holds a live lease meanwhile.
		await expireClaimDuringRead();
		try {
			expect(await manual.commitConfirmPin({ ...phase, candidate })).toEqual({
				outcome: "unknown",
			});
		} finally {
			beforeResolveUser = undefined;
		}
		expect(await pinFacts(flow.run.authorizationId)).toEqual({
			pins: 0,
			receipts: 0,
			status: "confirmed",
			revoke_state: "not_required",
			confirm: "confirm:sending,confirm_binding_readback:sending",
		});
		expect(
			await manual.openConfirmPhase({ ...phase, phase: "confirm_exchange" }),
		).toBeNull();
	});

	it("commits no pin once the original fence, the attempt owner or notAfter no longer holds", async () => {
		const flow = await confirmed();
		const phase = await bindingReadback(flow);
		const candidate = await candidateFor(flow, phase);
		// Another Worker never commits this confirm's pin.
		expect(
			await manual.commitConfirmPin({
				...phase,
				attemptOwner: "worker-b",
				candidate,
			}),
		).toEqual({ outcome: "stale" });
		const expired = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: {
				...policy,
				dynamic: {
					...dynamic,
					principalMapping: {
						...dynamic.principalMapping,
						notAfter: "2026-01-01T00:00:00Z",
					},
				},
			},
		});
		try {
			expect(await expired.commitConfirmPin({ ...phase, candidate })).toEqual({
				outcome: "unknown",
			});
		} finally {
			await expired.close();
		}
		// The original claim is re-claimed at the next fence while the pin is decided.
		await reclaim();
		expect(await manual.commitConfirmPin({ ...phase, candidate })).toEqual({
			outcome: "unknown",
		});
		expect(await pinFacts(flow.run.authorizationId)).toEqual({
			pins: 0,
			receipts: 0,
			status: "confirmed",
			revoke_state: "not_required",
			confirm: "confirm:sending,confirm_binding_readback:sending",
		});
	});
});

describe("exception pin rules: verification, unpin and notAfter (§13.5.1 items 4, 6, 8)", () => {
	let admin: PostgresConnectionPrincipalPinAdministrationV1;
	const expiredPolicy = {
		...policy,
		dynamic: {
			...dynamic,
			principalMapping: {
				...dynamic.principalMapping,
				notAfter: "2026-01-01T00:00:00Z",
			},
		},
	};

	beforeAll(() => {
		admin = new PostgresConnectionPrincipalPinAdministrationV1({
			databaseUrl: database.databaseUrl,
			policy,
		});
	});

	afterAll(async () => {
		await admin?.close();
	});

	/** One exception installation through phase 1 and its committed pin. */
	async function pinned(
		user = "alice",
		suffix = "a",
		worker = "worker-a",
		principalId = "principal-a",
	) {
		const flow = await confirmed(user, suffix, worker);
		const phase = await bindingReadback(flow);
		expect(
			(
				await manual.commitConfirmPin({
					...phase,
					candidate: await candidateFor(flow, phase, principalId),
				})
			).outcome,
		).toBe("pinned");
		return { flow, phase };
	}

	/** The logical confirm finished: the installation holds a Connection client. */
	async function finish({ flow }: Awaited<ReturnType<typeof pinned>>) {
		await client`update platform.connection_installation_commands set status='completed'
			where authorization_id=${flow.run.authorizationId} and command like 'confirm%' and status='sending'`;
	}

	/** The Worker's DELETE of the original key; without a response it stays unknown. */
	/** Any installation of a fixture Execution, pinned or not yet confirmed. */
	type Installed = {
		readonly flow: {
			readonly run: { readonly authorizationId: string };
			readonly suffix: string;
			readonly worker: string;
		};
	};

	async function revoke({ flow }: Installed, revoked = true) {
		const { item, attemptId } = await claimFirst(
			"revoke",
			`execution-${flow.suffix}`,
			flow.worker,
		);
		expect(item.authorizationId).toBe(flow.run.authorizationId);
		const attempt = {
			commandId: item.commandId,
			attemptId,
			attemptOwner: flow.worker,
			authorizationId: flow.run.authorizationId,
		};
		expect(
			await manual.commitDelivery({
				...attempt,
				command: "revoke",
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(true);
		return manual.settleRevoke({
			...attempt,
			...(revoked
				? {
						response: {
							schemaVersion: 1 as const,
							commandId: item.commandId,
							outcome: "revoked" as const,
						},
					}
				: {}),
		});
	}

	async function pinOf(userId: string) {
		const [row] =
			await client`select id, revision::int, rule_revision::int, verification_state,
			extract(epoch from verification_deadline - pinned_at)::int as window_seconds,
			verified_at is not null as verified, suspended_at is not null as suspended,
			overdue_at is not null as overdue, release_requested_at is not null as releasing,
			release_reason, released_at is not null as released
			from platform.connection_principal_pins where user_id=${userId}`;
		return row;
	}

	async function installation({ flow }: Installed) {
		const [row] = await client`select a.status, m.revoke_state,
			(select string_agg(c.idempotency_key || ':' || c.status, ',') from platform.connection_installation_commands c
				where c.authorization_id=a.id and c.command='revoke') as revoke
			from platform.connection_installation_authorizations a
			join platform.connection_manual_installations m on m.authorization_id=a.id
			where a.id=${flow.run.authorizationId}`;
		return row;
	}

	async function audit(pinId: string) {
		const rows =
			await client`select action, actor_type, actor_id, outcome from platform.audit_events
			where target_type='connection_principal_pin' and target_id=${pinId} order by occurred_at, action`;
		return rows.map((row) => ({ ...row }));
	}

	function record(pinId: string, expectedRuleRevision: number) {
		return {
			pinId,
			expectedRuleRevision,
			administratorId: "admin-1",
			reference:
				"https://github.com/AgoraIO-Extensions/agent-infra/issues/4199",
			requestId: "request-admin",
			traceId: "trace-admin",
		};
	}

	async function expireAlicePin() {
		await client`insert into platform.connection_principal_pins
			(id, issuer, principal_id, user_id, policy_ref, policy_revision, verification_deadline)
			values ('overdue-fixture', ${system.issuer}, 'principal-overdue', 'alice', 'consistency-exception-v1', 'r1',
				clock_timestamp() - interval '1 second')`;
	}

	it("blocks new registration for an overdue employee across Agents, preserving the original receipt", async () => {
		const key = randomUUID();
		const original = await begin("alice", "a", key);
		await expireAlicePin();
		expect((await begin("alice", "a", key)).authorizationId).toBe(
			original.authorizationId,
		);
		await expect(begin("alice", "b")).rejects.toMatchObject({
			code: "pin_blocked",
		});
		expect(
			await client`select user_id from platform.connection_manual_installations`,
		).toEqual([{ user_id: "alice" }]);
		expect(
			await client`select command from platform.connection_installation_commands`,
		).toEqual([{ command: "prepare" }]);
		expect((await begin("bob", "bob")).status).toBe("awaiting_confirmation");
	});

	it.each([
		["prepare", false],
		["prepare", true],
		["status", false],
		["status", true],
	] as const)(
		"separates the original registration result from %s admission after expiry (swept=%s)",
		async (command, swept) => {
			const run = await prepareDelivered();
			let readback: ConnectionInstallReadbackRequestV1 = run.commandReadback;
			if (command === "status") {
				expect(
					await manual.settleRegistration({
						commandId: run.prepare.item.commandId,
						attemptId: run.prepare.attemptId,
						attemptOwner: "worker-a",
						command: "prepare",
						authorizationId: run.authorizationId,
					}),
				).toBe("unknown");
				await use.executeInstallation({
					userId: "alice",
					identityRevision: "identity-r1",
					command: "status",
					authorizationId: run.authorizationId,
					requestId: "request",
					traceId: "trace",
				});
				const status = await claimFirst("status");
				const attempt = {
					commandId: status.item.commandId,
					attemptId: status.attemptId,
					attemptOwner: "worker-a",
					command,
				};
				const digest = connectionInstallCommandDigestV1({
					schemaVersion: 1,
					...attempt,
					template: run.template,
					registrationKey: run.registrationKey,
					supplyAttemptId: run.supplyAttemptId,
				});
				expect(
					await manual.commitDelivery({
						...attempt,
						authorizationId: run.authorizationId,
						deliveryDigest: digest,
					}),
				).toBe(true);
				readback = {
					...readback,
					command: {
						...attempt,
						requestDigest: digest,
						registrationKeyHash: run.template.registration.registrationKeyHash,
					},
				};
			}
			expect(await manual.readback(readback)).toBe("allowed");
			await expireAlicePin();
			if (swept) await admin.sweep();
			expect(await manual.readback(readback)).toBe("denied");
			const result = {
				...readback,
				purpose: "registration_result" as const,
			};
			const originalAttempt = readback.command;
			if (!originalAttempt) throw new Error("missing original command");
			expect(
				await manual.readback({
					...result,
					command: { ...originalAttempt, requestDigest: "0".repeat(64) },
				}),
			).toBe("denied");
			expect(await manual.readback(result)).toBe("allowed");
			const receipt = receiptFor(run.template, run.registrationKey);
			expect(
				await manual.settleRegistration({
					...originalAttempt,
					command,
					authorizationId: run.authorizationId,
					response: {
						schemaVersion: 1,
						outcome: "registered",
						commandId: originalAttempt.commandId,
						receipt,
					},
				}),
			).toBe("unknown");
			const [installation] =
				await client`select client_id, instance_id, registration_state, revoke_state from platform.connection_manual_installations where authorization_id=${run.authorizationId}`;
			expect(installation).toMatchObject({
				client_id: receipt.clientId,
				instance_id: receipt.instanceId,
				registration_state: "closed",
				revoke_state: "pending",
			});
			expect(
				await client`select command from platform.connection_installation_commands where authorization_id=${run.authorizationId} and command in ('begin','revoke')`,
			).toEqual([{ command: "revoke" }]);
		},
		15_000,
	);

	it("compensates the original client when the pin expires during the settlement write", async () => {
		const run = await prepareDelivered();
		// Hold the final command update until its employee's database deadline passes.
		await client`create function platform.test_wait_pin_deadline() returns trigger language plpgsql as $$
			begin
				perform pg_sleep_until(verification_deadline + interval '10 milliseconds')
					from platform.connection_principal_pins where user_id='alice';
				return new;
			end $$`;
		try {
			await client`create trigger test_wait_pin_deadline before update on platform.connection_installation_commands
				for each row when (new.command='prepare' and new.status='completed')
				execute function platform.test_wait_pin_deadline()`;
			await client`insert into platform.connection_principal_pins
				(id,issuer,principal_id,user_id,policy_ref,policy_revision,verification_deadline)
				values ('settlement-pin', ${system.issuer}, 'principal-alice', 'alice', 'consistency-exception-v1','r1',
					clock_timestamp() + interval '1 second')`;
			expect(await settlePrepared(run)).toBe("unknown");
			expect(
				await client`select command from platform.connection_installation_commands where authorization_id=${run.authorizationId}
				and command in ('begin','revoke')`,
			).toEqual([{ command: "revoke" }]);
		} finally {
			await client`drop function platform.test_wait_pin_deadline() cascade`;
		}
	});

	it("retains the original receipt if a pin lock outlasts the settlement attempt", async () => {
		const run = await prepareDelivered();
		await client`insert into platform.connection_principal_pins
			(id,issuer,principal_id,user_id,policy_ref,policy_revision,verification_deadline)
			values ('locked-pin', ${system.issuer}, 'principal-alice','alice','consistency-exception-v1','r1',clock_timestamp()+interval '1 hour')`;
		let outcome: ReturnType<typeof settlePrepared> | undefined;
		await client.begin(async (tx) => {
			const [blocker] =
				await tx`select pg_backend_pid() as pid from platform.connection_principal_pins where id='locked-pin' for update`;
			await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()+interval '2 seconds' where id=${run.prepare.item.commandId}`;
			outcome = settlePrepared(run);
			void outcome.catch(() => undefined);
			await vi.waitFor(async () => {
				expect(
					await client`select pid from pg_stat_activity where ${blocker?.pid}=any(pg_blocking_pids(pid))`,
				).toHaveLength(1);
			});
			await tx`select pg_sleep_until(attempt_expires_at + interval '10 milliseconds') from platform.connection_installation_commands where id=${run.prepare.item.commandId}`;
		});
		expect(await outcome).toBe("unknown");
		expect(
			await client`select command,status from platform.connection_installation_commands where authorization_id=${run.authorizationId}`,
		).toEqual([{ command: "prepare", status: "unknown" }]);
		expect(
			await client`select registration_state,receipt is not null as retained from platform.connection_manual_installations where authorization_id=${run.authorizationId}`,
		).toEqual([{ registration_state: "unknown", retained: true }]);
	});
	it("commits no prepare delivery when the employee became overdue after creation", async () => {
		const run = await fixSupply();
		const attempt = {
			commandId: run.prepare.item.commandId,
			attemptId: run.prepare.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "prepare" as const,
		};
		expect(
			await manual.settleSupply({
				...attempt,
				supplyAttemptId: run.supplyAttemptId,
				outcome: "confirmed",
			}),
		).toBe(true);
		await expireAlicePin();
		expect(
			await manual.commitDelivery({
				...attempt,
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(false);
		expect(
			await client`select delivery_digest from platform.connection_installation_commands where id=${attempt.commandId}`,
		).toEqual([{ delivery_digest: null }]);
	});

	it("unpins only after closing and revoking every exception installation of the user (item 6)", async () => {
		const aliceA = await pinned();
		const aliceB = await pinned("alice", "b");
		const bob = await pinned("bob", "bob", "worker-b", "principal-b");
		for (const flow of [aliceA, aliceB, bob]) await finish(flow);
		const pin = await pinOf("alice");
		expect(pin).toMatchObject({
			revision: 1,
			rule_revision: 1,
			verification_state: "pending",
			window_seconds: 24 * 3600,
			releasing: false,
			released: false,
		});
		await expect(
			admin.requestRelease({ ...record(pin?.id, 1), reference: "" }),
		).rejects.toMatchObject({ code: "invalid_input" });
		expect(await admin.requestRelease(record(pin?.id, 1))).toEqual({
			outcome: "recorded",
			ruleRevision: 2,
			closed: 2,
		});
		// The same administrator record against the old rule revision writes nothing.
		expect(await admin.requestRelease(record(pin?.id, 1))).toEqual({
			outcome: "stale",
		});
		for (const flow of [aliceA, aliceB])
			expect(await installation(flow)).toEqual({
				status: "revoked",
				revoke_state: "pending",
				revoke: `manual-revoke:${flow.flow.run.authorizationId}:pending`,
			});
		// Another user's installation on the same Agent is untouched.
		expect(await installation(bob)).toEqual({
			status: "confirmed",
			revoke_state: "not_required",
			revoke: null,
		});
		// Permits stop at once; the pin stays until every revoke settled.
		expect(await pinOf("alice")).toMatchObject({
			revision: 1,
			rule_revision: 2,
			releasing: true,
			release_reason: "administrator",
			released: false,
		});
		expect(await revoke(aliceA)).toBe("revoked");
		await admin.sweep();
		expect((await pinOf("alice"))?.released).toBe(false);
		expect(await revoke(aliceB)).toBe("revoked");
		await admin.sweep();
		// Releasing moves the pin revision, so no earlier receipt binds it again.
		expect(await pinOf("alice")).toMatchObject({
			revision: 2,
			released: true,
		});
		expect(await audit(pin?.id)).toEqual([
			{
				action: "connection.principal_pin.release_requested",
				actor_type: "user",
				actor_id: "admin-1",
				outcome: "succeeded",
			},
			{
				action: "connection.principal_pin.released",
				actor_type: "system",
				actor_id: "platform-worker",
				outcome: "succeeded",
			},
		]);
		expect(await admin.requestRelease(record(pin?.id, 2))).toEqual({
			outcome: "not_found",
		});
		expect(await pinOf("bob")).toMatchObject({
			rule_revision: 1,
			releasing: false,
			released: false,
		});
	});

	// #4315 PR-Agent: a registered installation still awaiting the user's
	// confirmation holds a Connection client too, so the unpin closes and
	// revokes it with the original key before it writes `released_at`.
	it("closes a registered installation still awaiting confirmation before it unpins (item 6)", async () => {
		const aliceA = await pinned();
		await finish(aliceA);
		const { run } = await mapFirstBegin("alice", "b");
		const aliceB = { flow: { run, suffix: "b", worker: "worker-a" } };
		expect(await installation(aliceB)).toMatchObject({
			status: "awaiting_confirmation",
			revoke_state: "not_required",
		});
		const pin = await pinOf("alice");
		expect(await admin.requestRelease(record(pin?.id, 1))).toEqual({
			outcome: "recorded",
			ruleRevision: 2,
			closed: 2,
		});
		expect(await installation(aliceB)).toEqual({
			status: "revoked",
			revoke_state: "pending",
			revoke: `manual-revoke:${run.authorizationId}:pending`,
		});
		expect(await revoke(aliceA)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({
			releasing: true,
			released: false,
		});
		expect(await revoke(aliceB)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({ released: true });
	});

	// A confirmed installation whose logical confirm was never claimed must not
	// keep its own revoke behind that unsent command.
	it("revokes a closed installation whose confirm was never sent (item 6)", async () => {
		const aliceA = await pinned();
		await finish(aliceA);
		const flow = await confirmed("alice", "b");
		const aliceB = { flow };
		const pin = await pinOf("alice");
		expect(await admin.requestRelease(record(pin?.id, 1))).toMatchObject({
			outcome: "recorded",
			closed: 2,
		});
		const [confirm] =
			await client`select status from platform.connection_installation_commands
				where authorization_id=${flow.run.authorizationId} and command='confirm'`;
		expect(confirm?.status).toBe("rejected");
		expect(await revoke(aliceA)).toBe("revoked");
		expect(await revoke(aliceB)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({ released: true });
	});

	// An installation that may already hold a client but has not settled its
	// registration keeps the unpin waiting; it is never released past it.
	it("keeps the unpin waiting while an installation's registration is unsettled (item 6)", async () => {
		const aliceA = await pinned();
		await finish(aliceA);
		const run = await prepareDelivered("alice", "b");
		const prepare = {
			commandId: run.prepare.item.commandId,
			attemptId: run.prepare.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "prepare" as const,
		};
		expect(await manual.settleRegistration(prepare)).toBe("unknown");
		const pin = await pinOf("alice");
		expect(await admin.requestRelease(record(pin?.id, 1))).toMatchObject({
			outcome: "recorded",
			closed: 2,
		});
		expect(await revoke(aliceA)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({
			releasing: true,
			released: false,
		});
		expect(
			await installation({ flow: { run, suffix: "b", worker: "worker-a" } }),
		).toMatchObject({ status: "revoked", revoke_state: "not_required" });
		expect(await manual.readback(run.commandReadback)).toBe("denied");
		expect(await manual.settleRegistration(prepare)).toBe("stale");
		expect(
			(
				await client`select status from platform.connection_installation_commands
			where id=${prepare.commandId}`
			)[0]?.status,
		).toBe("unknown");
		// Verified with the original key as never registered: nothing holds a client.
		await client`update platform.connection_manual_installations set registration_state='failed'
			where authorization_id=${run.authorizationId}`;
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({ released: true });
	});

	it.each([
		["principal-a", "pinned"],
		["other-principal", "rejected"],
	])(
		"reauthorizes only the same Principal when an overdue registration is unknown (%s)",
		async (principal, outcome) => {
			const old = await pinned();
			await finish(old);
			const lost = await prepareDelivered("alice", "b");
			expect(
				await manual.settleRegistration({
					commandId: lost.prepare.item.commandId,
					attemptId: lost.prepare.attemptId,
					attemptOwner: "worker-a",
					authorizationId: lost.authorizationId,
					command: "prepare",
				}),
			).toBe("unknown");
			await client`update platform.connection_principal_pins
			set verification_deadline=clock_timestamp()-interval '1 millisecond' where user_id='alice'`;
			await admin.sweep();
			const fresh = await confirmed("alice", "b");
			const [descriptor] =
				await client`select descriptor from platform.connection_manual_installations
				where authorization_id=${fresh.run.authorizationId}`;
			expect(descriptor?.descriptor).toMatchObject({
				principalMapping: { pinnedPrincipalId: "principal-a" },
			});
			const phase = await bindingReadback(fresh);
			expect(
				await manual.commitConfirmPin({
					...phase,
					candidate: await candidateFor(fresh, phase, principal),
				}),
			).toMatchObject({ outcome });
			expect(await pinOf("alice")).toMatchObject({
				overdue: true,
				releasing: false,
				released: false,
			});
			expect(
				(
					await client`select registration_state from platform.connection_manual_installations
			where authorization_id=${lost.authorizationId}`
				)[0]?.registration_state,
			).toBe("unknown");
		},
		15_000,
	);

	it("does not complete an old release across a fresh authorization with no registration", async () => {
		const old = await pinned();
		await finish(old);
		const pin = await pinOf("alice");
		expect(await admin.requestRelease(record(pin?.id, 1))).toMatchObject({
			outcome: "recorded",
		});
		const [fresh] = await Promise.all([begin("alice", "b"), admin.sweep()]);
		expect(fresh.authorizationId).not.toBe(old.flow.run.authorizationId);

		expect(await revoke(old)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({
			releasing: true,
			released: false,
		});
		const freshInstall = {
			flow: { run: fresh, suffix: "b", worker: "worker-a" },
		};
		expect(await installation(freshInstall)).toMatchObject({
			status: "preparing",
		});

		await client`update platform.connection_installation_authorizations
			set expires_at=clock_timestamp()-interval '1 millisecond' where id=${fresh.authorizationId}`;
		await manual.listPending(1, []);
		expect(await installation(freshInstall)).toMatchObject({
			status: "expired",
		});
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({ released: true });
	});

	it.each(["rejected", "unknown"] as const)(
		"settles release after reauthorization expiry according to the prepare outcome (%s)",
		async (outcome) => {
			const old = await pinned();
			await finish(old);
			const pin = await pinOf("alice");
			expect(await admin.requestRelease(record(pin?.id, 1))).toMatchObject({
				outcome: "recorded",
			});
			const fresh = await prepareDelivered("alice", "b");
			const commandId = fresh.prepare.item.commandId;
			expect(
				await manual.settleRegistration({
					commandId,
					attemptId: fresh.prepare.attemptId,
					attemptOwner: "worker-a",
					command: "prepare",
					authorizationId: fresh.authorizationId,
					...(outcome === "rejected"
						? { response: { schemaVersion: 1, outcome, commandId } }
						: {}),
				}),
			).toBe(outcome === "rejected" ? "failed" : "unknown");
			expect(await revoke(old)).toBe("revoked");
			await client`update platform.connection_installation_authorizations
				set expires_at=clock_timestamp()-interval '1 millisecond' where id=${fresh.authorizationId}`;
			await manual.listPending(1, []);
			await admin.sweep();
			const [row] =
				await client`select a.status, m.registration_state, m.revoke_state
				from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				where a.id=${fresh.authorizationId}`;
			expect(row).toEqual({
				status: outcome === "rejected" ? "expired" : "preparing",
				registration_state: outcome === "rejected" ? "failed" : "unknown",
				revoke_state: "not_required",
			});
			expect(await pinOf("alice")).toMatchObject({
				released: outcome === "rejected",
			});
		},
		15_000,
	);

	it.each([
		"result after sweep",
		"result before sweep",
		"lost attempt",
	] as const)(
		"settles in-flight supply at reauthorization expiry without rewriting the terminal record (%s)",
		async (scenario) => {
			await expireAlicePin();
			const fresh = await fixSupply();
			const attempt = {
				commandId: fresh.prepare.item.commandId,
				attemptId: fresh.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare" as const,
				authorizationId: fresh.authorizationId,
				supplyAttemptId: fresh.supplyAttemptId,
			};
			await client`update platform.connection_installation_authorizations
				set expires_at=clock_timestamp()-interval '1 millisecond' where id=${fresh.authorizationId}`;
			const expireAttempt =
				() => client`update platform.connection_installation_commands
				set attempt_expires_at=clock_timestamp()-interval '1 millisecond' where id=${attempt.commandId}`;
			if (scenario === "lost attempt") await expireAttempt();
			if (scenario === "result before sweep") {
				expect(
					await manual.settleSupply({ ...attempt, outcome: "confirmed" }),
				).toBe(false);
			}
			await manual.listPending(1, []);
			const installation = async () =>
				(
					await client`select a.status, m.supply_state,
				m.registration_state, m.revoke_state, m.revision from platform.connection_manual_installations m
				join platform.connection_installation_authorizations a on a.id=m.authorization_id
				where a.id=${fresh.authorizationId}`
				)[0];
			const terminal = await installation();
			expect(terminal).toMatchObject({
				status: "expired",
				supply_state: "unknown",
				registration_state: "closed",
				revoke_state: "not_required",
			});
			if (scenario === "result after sweep") {
				expect(
					await manual.settleSupply({ ...attempt, outcome: "confirmed" }),
				).toBe(false);
				await expireAttempt();
			}
			await manual.listPending(1, []);
			await manual.listPending(1, []);
			expect(await installation()).toEqual(terminal);
		},
		15_000,
	);

	it("keeps the pin while a revoke result is unknown and never re-sends it", async () => {
		const flow = await pinned();
		await finish(flow);
		const pin = await pinOf("alice");
		expect(await admin.requestRelease(record(pin?.id, 1))).toMatchObject({
			outcome: "recorded",
			closed: 1,
		});
		expect(await revoke(flow, false)).toBe("unknown");
		await admin.sweep();
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({
			releasing: true,
			released: false,
		});
		// Only the original key exists; it is verified, never resent under a new one.
		expect(await installation(flow)).toEqual({
			status: "revoked",
			revoke_state: "unknown",
			revoke: `manual-revoke:${flow.flow.run.authorizationId}:unknown`,
		});
		expect(
			(await manual.listPending(32, ["execution-a"])).filter(
				(entry) => entry.command === "revoke",
			),
		).toEqual([]);
	});

	async function archiveRequest(
		target: NonNullable<Awaited<ReturnType<typeof admin.readRevocationTarget>>>,
	) {
		const [clock] =
			await client`select ceil(extract(epoch from clock_timestamp()) * 1000)::bigint as milliseconds`;
		await vi.waitFor(() =>
			expect(Date.now()).toBeGreaterThanOrEqual(Number(clock?.milliseconds)),
		);
		return {
			target,
			administratorId: "admin-1",
			requestId: "request-archive",
			traceId: "trace-archive",
			beforeCommit: async () => {},
			receipt: {
				schemaVersion: 1 as const,
				sourceReference: `chr-${randomUUID()}`,
				sourceContract: "connection-historical-revocation-v1" as const,
				publisherId: "test-publisher",
				sourceEnvironment: "connection-test",
				audience: "platform-test",
				kid: "key-a",
				approvalRevision: "approval-1",
				keyThumbprint: "ab".repeat(32),
				jwsDigest: "ba".repeat(32),
				observedAt: new Date().toISOString(),
				connectionAgentId: target.connectionAgentId,
				registrationKeyHash: target.registrationKeyHash,
				consumerId: target.consumerId ?? "consumer-proven",
				clientId: target.clientId ?? "client-proven",
				instanceId: target.instanceId ?? "instance-proven",
				registrationState: "revoked" as const,
				clientState: "revoked" as const,
				instanceState: "revoked" as const,
				uniqueRegistrationBinding: true as const,
			},
		};
	}

	it.each(["delivered", "unknown"] as const)(
		"archives only observations after the last possible settled or reclaimed callback (%s)",
		async (status) => {
			const { run, stateHash } = await mapFirstBegin();
			const callback = await use.callback.claim({ stateHash, now: Date.now() });
			if (!callback) throw new Error("missing original callback");
			if (status === "delivered") {
				expect(
					await use.callback.settle({
						stateHash,
						attemptId: callback.attemptId,
						now: Date.now(),
						status,
					}),
				).toBe(true);
			} else {
				await client`update platform.connection_installation_authorizations
					set binding=jsonb_set(binding,'{callback,attemptExpiresAt}',to_jsonb(1::bigint))
					where id=${run.authorizationId}`;
				expect(
					await use.callback.claim({ stateHash, now: Date.now() }),
				).toBeNull();
			}
			const [settled] =
				await client`select binding #>> '{callback,status}' as status,
				binding #>> '{callback,attemptExpiresAt}' as deadline, binding #>> '{callback,attemptId}' as attempt
				from platform.connection_installation_authorizations where id=${run.authorizationId}`;
			expect(settled).toEqual({ status, deadline: null, attempt: null });
			await expireAlicePin();
			await admin.requestRelease(record("overdue-fixture", 1));
			await revoke({ flow: { run, suffix: "a", worker: "worker-a" } }, false);
			// Older command history cannot establish the callback's last delivery.
			await client`update platform.connection_installation_commands set
				created_at=clock_timestamp()-interval '3 minutes', updated_at=clock_timestamp()-interval '2 minutes',
				attempt_expires_at=case when attempt_expires_at is not null then clock_timestamp()-interval '1 minute' end
				where authorization_id=${run.authorizationId}`;
			const target = await admin.readRevocationTarget(run.authorizationId);
			if (!target) throw new Error("missing original installation");
			const request = await archiveRequest(target);
			const [row] =
				await client`select ceil(extract(epoch from updated_at)*1000)::bigint as updated
				from platform.connection_installation_authorizations where id=${run.authorizationId}`;
			const updated = Number(row?.updated);
			const archiveAt = (millis: number) =>
				admin.archiveRevocation({
					...request,
					receipt: {
						...request.receipt,
						observedAt: new Date(millis).toISOString(),
					},
				});
			expect(await archiveAt(updated - 1)).toEqual({ outcome: "stale" });
			const cutoff = status === "unknown" ? updated + 15_000 : updated;
			if (status === "unknown")
				expect(await archiveAt(updated)).toEqual({ outcome: "stale" });
			await vi.waitFor(
				() => expect(Date.now()).toBeGreaterThanOrEqual(cutoff),
				{ timeout: 20_000, interval: 100 },
			);
			expect(await archiveAt(cutoff)).toMatchObject({ outcome: "recorded" });
		},
		30_000,
	);

	it.each(["superseded", "expired", "already closed"])(
		"archives the lost registration only after its authority is gone (%s)",
		async (mode) => {
			const run = await prepareDelivered();
			const id = run.authorizationId;
			await manual.settleRegistration({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				authorizationId: id,
				command: "prepare",
			});
			expect(await admin.readRevocationTarget(id)).toBeNull();
			await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second' where authorization_id=${id}`;
			expect(await admin.readRevocationTarget(id)).toBeNull();
			if (mode === "superseded") await reclaim();
			if (mode === "expired")
				await client`update platform.connection_installation_authorizations set expires_at=clock_timestamp() where id=${id}`;
			if (mode === "already closed")
				await client`update platform.connection_installation_authorizations set status='revoked' where id=${id}`;
			const original = await admin.readRevocationTarget(id);
			if (!original) throw new Error("missing original registration");
			expect(original).toMatchObject({
				command: "prepare",
				commandId: run.prepare.item.commandId,
				clientId: null,
				instanceId: null,
			});
			await expireAlicePin();
			await admin.requestRelease(record("overdue-fixture", 1));
			await admin.sweep();
			expect((await pinOf("alice"))?.released).toBe(false);
			const target = await admin.readRevocationTarget(id);
			if (!target)
				throw new Error("missing original registration after closure");
			expect(target).toEqual({
				...original,
				authorizationRevision:
					original.authorizationRevision + (mode === "already closed" ? 0 : 1),
			});
			const request = await archiveRequest(target);
			if (mode !== "already closed")
				expect(
					await admin.archiveRevocation({ ...request, target: original }),
				).toEqual({ outcome: "stale" });
			expect(
				await admin.archiveRevocation({
					...request,
					target: {
						...target,
						installationRevision: target.installationRevision + 1,
					},
				}),
			).toEqual({ outcome: "stale" });
			expect(
				await admin.archiveRevocation({
					...request,
					receipt: { ...request.receipt, registrationKeyHash: "0".repeat(64) },
				}),
			).toEqual({ outcome: "stale" });
			expect(
				await admin.archiveRevocation({
					...request,
					receipt: {
						...request.receipt,
						observedAt: "2001-01-01T00:00:00.000Z",
					},
				}),
			).toEqual({ outcome: "stale" });
			await expect(
				admin.archiveRevocation({
					...request,
					beforeCommit: async () => {
						throw new Error("role revoked");
					},
				}),
			).rejects.toThrow("role revoked");
			expect(
				await client`select id from platform.connection_historical_revocation_receipts where authorization_id=${id}`,
			).toHaveLength(0);
			expect(await admin.readRevocationTarget(id)).toEqual(target);
			const results = await Promise.all([
				admin.archiveRevocation(request),
				admin.archiveRevocation(request),
			]);
			expect(results[0]?.outcome).toBe("recorded");
			expect(results[1]).toEqual(results[0]);
			expect(
				await admin.archiveRevocation({
					...request,
					receipt: { ...request.receipt, instanceId: "different-instance" },
				}),
			).toEqual({ outcome: "stale" });
			expect(
				await client`select status from platform.connection_installation_commands where id=${target.commandId}`,
			).toEqual([{ status: "unknown" }]);
			expect(
				await client`select actor_id from platform.audit_events where action='connection.installation.historical_revocation_archived' and target_id=${id}`,
			).toEqual([{ actor_id: "admin-1" }]);
			expect(await manual.listPending(16, ["execution-a"])).toHaveLength(0);
			await admin.sweep();
			expect((await pinOf("alice"))?.released).toBe(true);
		},
		60_000,
	);

	it("keeps a closed unknown registration pending during another claimable or in-flight delivery", async () => {
		const run = await prepareDelivered();
		await manual.settleRegistration({
			commandId: run.prepare.item.commandId,
			attemptId: run.prepare.attemptId,
			attemptOwner: "worker-a",
			authorizationId: run.authorizationId,
			command: "prepare",
		});
		await client`update platform.connection_installation_commands set attempt_expires_at=now()-interval '1 second' where id=${run.prepare.item.commandId}`;
		await client`update platform.connection_installation_authorizations set status='revoked' where id=${run.authorizationId}`;
		const target = await admin.readRevocationTarget(run.authorizationId);
		if (!target) throw new Error("missing historical registration");
		const request = await archiveRequest(target);
		await client`insert into platform.connection_installation_commands (id, authorization_id, command, idempotency_key, request_digest, status)
			values ('pending-revoke', ${target.authorizationId}, 'revoke', ${`manual-revoke:${target.authorizationId}`}, ${"a".repeat(64)}, 'pending')`;
		await client`update platform.connection_manual_installations set revoke_state='pending' where authorization_id=${target.authorizationId}`;
		expect(await manual.listPending(1, ["execution-a"])).toMatchObject([
			{ commandId: "pending-revoke" },
		]);
		expect(await admin.archiveRevocation(request)).toEqual({
			outcome: "not_found",
		});
		const claimed = await manual.claim({
			commandId: "pending-revoke",
			attemptId: "other-attempt",
			attemptOwner: "worker-a",
		});
		expect(claimed).not.toBeNull();
		expect(await admin.archiveRevocation(request)).toEqual({
			outcome: "not_found",
		});
		expect(
			await client`select id from platform.connection_historical_revocation_receipts`,
		).toHaveLength(0);
	});

	it("preserves an unknown supply when the Owner association is removed", async () => {
		const run = await fixSupply();
		expect(
			await manual.settleSupply({
				commandId: run.prepare.item.commandId,
				attemptId: run.prepare.attemptId,
				attemptOwner: "worker-a",
				command: "prepare",
				authorizationId: run.authorizationId,
				supplyAttemptId: run.supplyAttemptId,
				outcome: "unknown",
			}),
		).toBe(true);
		expect(
			await associations.execute((transaction) =>
				transaction.deleteManual("agent-a", 1),
			),
		).toBe(true);
		const [row] = await client`
			select a.status, m.supply_state, m.registration_state
			from platform.connection_installation_authorizations a
			join platform.connection_manual_installations m on m.authorization_id=a.id
			where a.id=${run.authorizationId}`;
		expect(row).toEqual({
			status: "revoked",
			supply_state: "unknown",
			registration_state: "closed",
		});
		expect(await admin.readInstallation(run.authorizationId)).toEqual({
			authorizationId: run.authorizationId,
			status: "revoked",
			supplyState: "unknown",
			registrationState: "closed",
			revokeState: "not_required",
			reason: null,
		});
	});

	it("binds a lost registration to the Consumer already settled for that association", async () => {
		const lost = await prepareDelivered();
		await manual.settleRegistration({
			commandId: lost.prepare.item.commandId,
			attemptId: lost.prepare.attemptId,
			attemptOwner: "worker-a",
			authorizationId: lost.authorizationId,
			command: "prepare",
		});
		await reclaim();
		await client`update platform.connection_installation_commands set attempt_expires_at=now()-interval '1 second' where id=${lost.prepare.item.commandId}`;
		const previous = await admin.readRevocationTarget(lost.authorizationId);
		if (!previous) throw new Error("missing lost registration");
		expect(previous.consumerId).toBeNull();
		const other = await prepareDelivered("bob", "bob", "worker-b");
		expect(
			await settlePrepared(other, { consumerId: "settled-consumer" }),
		).toBe("registered");
		const stale = await archiveRequest(previous);
		expect(await admin.archiveRevocation(stale)).toEqual({ outcome: "stale" });
		const target = await admin.readRevocationTarget(lost.authorizationId);
		if (!target) throw new Error("missing Consumer binding");
		expect(target.consumerId).toBe("settled-consumer");
		const request = await archiveRequest(target);
		expect(
			await admin.archiveRevocation({
				...request,
				receipt: { ...request.receipt, consumerId: "different-consumer" },
			}),
		).toEqual({ outcome: "stale" });
		expect(await admin.archiveRevocation(request)).toMatchObject({
			outcome: "recorded",
		});
	});

	it("keeps Worker registration unknown when its association's only Consumer evidence is distrusted", async () => {
		const lost = await prepareDelivered();
		await manual.settleRegistration({
			commandId: lost.prepare.item.commandId,
			attemptId: lost.prepare.attemptId,
			attemptOwner: "worker-a",
			authorizationId: lost.authorizationId,
			command: "prepare",
		});
		await client`update platform.connection_installation_commands set attempt_expires_at=now()-interval '1 second'
			where id=${lost.prepare.item.commandId}`;
		await client`update platform.connection_installation_authorizations set status='revoked' where id=${lost.authorizationId}`;
		const target = await admin.readRevocationTarget(lost.authorizationId);
		if (!target) throw new Error("missing lost registration");
		expect(target.consumerId).toBeNull();
		const first = await archiveRequest(target);
		expect(await admin.archiveRevocation(first)).toMatchObject({
			outcome: "recorded",
		});
		const {
			publisherId,
			sourceEnvironment,
			audience,
			sourceReference,
			consumerId,
		} = first.receipt;
		await admin.recordHistoricalRevocationDistrust({
			...first,
			scope: { publisherId, sourceEnvironment, audience },
			distrust: { schemaVersion: 1, kind: "reference", sourceReference },
		});
		const other = await prepareDelivered("bob", "bob", "worker-b");
		expect(
			await settlePrepared(other, { consumerId: "different-consumer" }),
		).toBe("unknown");
		expect(
			await client`select registration_state, consumer_id from platform.connection_manual_installations
			where authorization_id=${other.authorizationId}`,
		).toEqual([{ registration_state: "unknown", consumer_id: null }]);
		expect(
			await client`select status from platform.connection_installation_commands
			where id=${other.prepare.item.commandId}`,
		).toEqual([{ status: "unknown" }]);

		const replacement = await archiveRequest(target);
		expect(replacement.receipt.consumerId).toBe(consumerId);
		expect(await admin.archiveRevocation(replacement)).toMatchObject({
			outcome: "recorded",
		});
		// The original signed relation can now govern other installations again.
		const next = await prepareDelivered();
		expect(await settlePrepared(next, { consumerId })).toBe("registered");
	});

	it("uses the current registration during reauthorization even if the old signed evidence is distrusted", async () => {
		const old = await pinned("alice", "b");
		await finish(old);
		const lost = await prepareDelivered();
		await manual.settleRegistration({
			commandId: lost.prepare.item.commandId,
			attemptId: lost.prepare.attemptId,
			attemptOwner: "worker-a",
			authorizationId: lost.authorizationId,
			command: "prepare",
		});
		await client`update platform.connection_installation_commands
			set attempt_expires_at=clock_timestamp()-interval '1 second' where id=${lost.prepare.item.commandId}`;
		await client`update platform.connection_installation_authorizations set status='revoked' where id=${lost.authorizationId}`;
		const target = await admin.readRevocationTarget(lost.authorizationId);
		if (!target) throw new Error("missing lost registration");
		const archive = await archiveRequest(target);
		expect(await admin.archiveRevocation(archive)).toMatchObject({
			outcome: "recorded",
		});
		const { publisherId, sourceEnvironment, audience, sourceReference } =
			archive.receipt;
		await admin.recordHistoricalRevocationDistrust({
			...archive,
			scope: { publisherId, sourceEnvironment, audience },
			distrust: { schemaVersion: 1, kind: "reference", sourceReference },
		});
		const pin = await pinOf("alice");
		expect(await admin.requestRelease(record(pin?.id, 1))).toMatchObject({
			outcome: "recorded",
		});
		expect(await revoke(old)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({
			releasing: true,
			released: false,
		});
		const fresh = await prepareDelivered();
		expect(await settlePrepared(fresh)).toBe("registered");
		expect(await admin.archiveRevocation(archive)).toEqual({
			outcome: "stale",
		});
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({
			releasing: true,
			released: false,
		});
		expect(
			(
				await client`select registration_state from platform.connection_manual_installations where authorization_id=${lost.authorizationId}`
			)[0]?.registration_state,
		).toBe("unknown");
	});

	it("archives an Owner-disconnected registered installation against its completed prepare without sending a revoke", async () => {
		const first = await pinned();
		const second = await pinned("alice", "b");
		await finish(first);
		await finish(second);
		const original = first.flow.run;
		expect(
			await associations.execute((tx) => tx.deleteManual("agent-a", 1)),
		).toBe(true);
		expect(await installation(first)).toMatchObject({
			status: "revoked",
			revoke_state: "unknown",
			revoke: null,
		});
		const target = await admin.readRevocationTarget(original.authorizationId);
		if (!target) throw new Error("missing original registration");
		expect(target).toMatchObject({
			command: "prepare",
			commandStatus: "completed",
			commandId: original.prepare.item.commandId,
		});
		const request = await archiveRequest(target);
		const pin = await pinOf("alice");
		await admin.requestRelease(record(pin?.id, 1));
		expect(await admin.archiveRevocation(request)).toMatchObject({
			outcome: "recorded",
		});
		expect(await installation(first)).toMatchObject({
			status: "revoked",
			revoke_state: "unknown",
			revoke: null,
		});
		expect(
			await client`select status from platform.connection_installation_commands where id=${target.commandId}`,
		).toEqual([{ status: "completed" }]);
		await admin.sweep();
		expect((await pinOf("alice"))?.released).toBe(false);
		expect(await revoke(second)).toBe("revoked");
		await admin.sweep();
		expect((await pinOf("alice"))?.released).toBe(true);
	}, 60_000);

	it("archives the retired installation once and releases only after every original revoke is settled", async () => {
		const aliceA = await pinned();
		const aliceB = await pinned("alice", "b");
		await finish(aliceA);
		await finish(aliceB);
		const pin = await pinOf("alice");
		await admin.requestRelease(record(pin?.id, 1));
		await revoke(aliceA, false);
		await revoke(aliceB, false);
		await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second' where command='revoke'`;
		const firstSource = `chr-${randomUUID()}`;
		for (const installed of [aliceA, aliceB]) {
			const target = await admin.readRevocationTarget(
				installed.flow.run.authorizationId,
			);
			if (!target?.consumerId || !target.clientId || !target.instanceId)
				throw new Error("missing retirement target");
			const request = await archiveRequest(target);
			if (installed === aliceA) request.receipt.sourceReference = firstSource;
			else
				expect(
					await admin.archiveRevocation({
						...request,
						receipt: { ...request.receipt, sourceReference: firstSource },
					}),
				).toEqual({ outcome: "stale" });
			expect(
				await admin.archiveRevocation({
					...request,
					receipt: {
						...request.receipt,
						consumerId: "different-user-consumer",
					},
				}),
			).toEqual({ outcome: "stale" });
			const first = await admin.archiveRevocation(request);
			expect(first.outcome).toBe("recorded");
			expect(await admin.archiveRevocation(request)).toEqual(first);
			expect(await installation(installed)).toMatchObject({
				revoke_state: "unknown",
			});
			await admin.sweep();
			expect((await pinOf("alice"))?.released).toBe(installed === aliceB);
		}
	}, 60_000);

	it.each(["kid", "reference"] as const)(
		"serializes unlock with distrust by %s and preserves the original records",
		async (kind) => {
			const aliceA = await pinned();
			const aliceB = await pinned("alice", "b");
			await finish(aliceA);
			await finish(aliceB);
			const pin = await pinOf("alice");
			await client`update platform.connection_principal_pins set verification_deadline=clock_timestamp()-interval '1 second' where id=${pin?.id as string}`;
			await admin.sweep();
			expect(await revoke(aliceA, false)).toBe("unknown");
			await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second' where command='revoke' and authorization_id=${aliceA.flow.run.authorizationId}`;
			const original = await admin.readRevocationTarget(
				aliceA.flow.run.authorizationId,
			);
			if (!original) throw new Error("missing original target");
			const request = await archiveRequest(original);
			const a = await admin.archiveRevocation(request);
			if (a.outcome !== "recorded")
				throw new Error(`initial archive: ${a.outcome}`);
			const currentPin = await pinOf("alice");
			const release = record(currentPin?.id, currentPin?.rule_revision);
			expect(await admin.requestRelease(release)).toMatchObject({
				outcome: "recorded",
			});
			await admin.sweep();
			expect((await pinOf("alice"))?.released).toBe(false);
			expect(await revoke(aliceB)).toBe("revoked");

			// The sweep sees A as trusted in its initial snapshot, then waits for the
			// writer and re-reads the denial before it can complete the release.
			const sweeps: Promise<unknown>[] = [];
			await admin.recordHistoricalRevocationDistrust({
				...request,
				scope: {
					publisherId: "test-publisher",
					sourceEnvironment: "connection-test",
					audience: "platform-test",
				},
				distrust:
					kind === "kid"
						? { schemaVersion: 1, kind, kid: request.receipt.kid }
						: {
								schemaVersion: 1,
								kind,
								sourceReference: request.receipt.sourceReference,
							},
				beforeCommit: async () => {
					sweeps.push(admin.sweep(), manual.listPending(1, []));
					await vi.waitFor(async () => {
						const [row] =
							await client`select count(*)::int as waiting from pg_locks
							where locktype='advisory' and not granted and mode='ShareLock'`;
						expect(row?.waiting).toBeGreaterThan(0);
					});
				},
			});
			await Promise.all(sweeps);
			expect(await admin.archiveRevocation(request)).toEqual({
				outcome: "stale",
			});
			expect(await admin.requestRelease(release)).toEqual({ outcome: "stale" });
			expect(await pinOf("alice")).toMatchObject({
				releasing: true,
				released: false,
			});

			const current = await admin.readRevocationTarget(
				original.authorizationId,
			);
			if (!current) throw new Error("missing recovery target");
			const replacement = await archiveRequest(current);
			replacement.receipt = {
				...replacement.receipt,
				kid: "key-b",
				keyThumbprint: "cd".repeat(32),
				jwsDigest: "dc".repeat(32),
			};
			const b = await admin.archiveRevocation(replacement);
			if (b.outcome !== "recorded")
				throw new Error(`recovery archive: ${b.outcome}`);
			await Promise.all([admin.sweep(), manual.listPending(1, [])]);
			expect((await pinOf("alice"))?.released).toBe(true);
			expect(
				await client`select id, supersedes_id from platform.connection_historical_revocation_receipts
				where authorization_id=${original.authorizationId} order by created_at`,
			).toEqual([
				{ id: a.receiptId, supersedes_id: null },
				{ id: b.receiptId, supersedes_id: a.receiptId },
			]);
			expect(
				await client`select kind, value from platform.connection_historical_revocation_trust where kind=${kind}`,
			).toEqual([
				{
					kind,
					value:
						kind === "kid"
							? request.receipt.kid
							: request.receipt.sourceReference,
				},
			]);
			expect(
				await client`select status from platform.connection_installation_commands where id=${original.commandId}`,
			).toEqual([{ status: "unknown" }]);
		},
		60_000,
	);

	it.each(["missing source", "unknown trust"])(
		"preserves a requested pin with %s",
		async (mode) => {
			const flow = await pinned();
			await finish(flow);
			const pin = await pinOf("alice");
			await admin.requestRelease(record(pin?.id, 1));
			await revoke(flow, false);
			await client`update platform.connection_installation_commands set attempt_expires_at=clock_timestamp()-interval '1 second' where command='revoke'`;
			const target = await admin.readRevocationTarget(
				flow.flow.run.authorizationId,
			);
			if (!target) throw new Error("missing target");
			const request = await archiveRequest(target);
			const archived = await admin.archiveRevocation(request);
			if (archived.outcome !== "recorded")
				throw new Error(`archive: ${archived.outcome}`);
			if (mode === "missing source")
				await client`update platform.connection_historical_revocation_receipts
				set evidence=evidence-'publisherId' where id=${archived.receiptId}`;
			else
				await client`delete from platform.connection_historical_revocation_trust where kind='approved_key'`;
			await admin.sweep();
			expect(await pinOf("alice")).toMatchObject({
				releasing: true,
				released: false,
			});
			expect(await admin.archiveRevocation(request)).toEqual({
				outcome: "stale",
			});
		},
	);

	it.each([false, true])(
		"records consistent during a pending release only before the renewed conflict deadline (%s)",
		async (overdue) => {
			const alice = await pinned();
			await finish(alice);
			const pin = await pinOf("alice");
			expect(
				await admin.recordVerification({
					...record(pin?.id, 1),
					result: "consistent",
				}),
			).toMatchObject({ outcome: "recorded" });
			expect(await admin.requestRelease(record(pin?.id, 2))).toMatchObject({
				outcome: "recorded",
			});
			expect(await revoke(alice, false)).toBe("unknown");
			const bob = await confirmed("bob", "bob", "worker-b");
			const phase = await bindingReadback(bob);
			expect(
				await manual.commitConfirmPin({
					...phase,
					candidate: await candidateFor(bob, phase, "principal-a"),
				}),
			).toEqual({ outcome: "rejected" });
			expect(await pinOf("alice")).toMatchObject({
				suspended: true,
				releasing: true,
				rule_revision: 4,
			});
			if (overdue)
				await client`update platform.connection_principal_pins set verification_deadline=clock_timestamp()-interval '1 millisecond' where id=${pin?.id}`;
			expect(
				await admin.recordVerification({
					...record(pin?.id, 4),
					result: "consistent",
				}),
			).toMatchObject({
				outcome: overdue ? "stale" : "recorded",
			});
			expect(await pinOf("alice")).toMatchObject({
				suspended: overdue,
				releasing: true,
				released: false,
				release_reason: "administrator",
			});
			if (overdue)
				await expect(begin("alice", "b")).rejects.toMatchObject({
					code: "pin_blocked",
				});
			else
				expect((await begin("alice", "b")).authorizationId).not.toBe(
					alice.flow.run.authorizationId,
				);
		},
	);

	it("suspends the holder on a uniqueness conflict and resumes it on a consistent record (item 4)", async () => {
		const alice = await pinned();
		const pin = await pinOf("alice");
		const bobFlow = await confirmed("bob", "bob", "worker-b");
		const bobPhase = await bindingReadback(bobFlow);
		expect(
			await manual.commitConfirmPin({
				...bobPhase,
				candidate: await candidateFor(bobFlow, bobPhase, "principal-a"),
			}),
		).toEqual({ outcome: "rejected" });
		expect(await pinOf("alice")).toMatchObject({
			revision: 1,
			rule_revision: 2,
			verification_state: "pending",
			suspended: true,
		});
		expect((await audit(pin?.id)).map(({ action }) => action)).toEqual([
			"connection.principal_pin.suspended",
		]);
		// The holder's in-flight confirm opens no exchange while suspended.
		const exchange = { ...alice.phase, phase: "confirm_exchange" as const };
		expect(await manual.openConfirmPhase(exchange)).toBeNull();
		// A record against the rule revision before the suspension writes nothing.
		expect(
			await admin.recordVerification({
				...record(pin?.id, 1),
				result: "consistent",
			}),
		).toEqual({ outcome: "stale" });
		expect(
			await admin.recordVerification({
				...record(pin?.id, 2),
				result: "consistent",
			}),
		).toEqual({ outcome: "recorded", ruleRevision: 3, closed: 0 });
		expect(await pinOf("alice")).toMatchObject({
			revision: 1,
			verification_state: "verified",
			verified: true,
			suspended: false,
		});
		expect(await manual.openConfirmPhase(exchange)).not.toBeNull();
	});

	it("suspends no holder when the latecomer's original claim no longer holds", async () => {
		await pinned();
		const pin = await pinOf("alice");
		const bobFlow = await confirmed("bob", "bob", "worker-b");
		const bobPhase = await bindingReadback(bobFlow);
		const candidate = await candidateFor(bobFlow, bobPhase, "principal-a");
		await reclaim("bob");
		expect(await manual.commitConfirmPin({ ...bobPhase, candidate })).toEqual({
			outcome: "unknown",
		});
		expect(await pinOf("alice")).toMatchObject({
			rule_revision: 1,
			suspended: false,
		});
		expect(await audit(pin?.id)).toEqual([]);
	});

	it("re-reads the pin after waiting on an unpin and accepts no new installation", async () => {
		const aliceA = await pinned();
		await finish(aliceA);
		const aliceB = await confirmed("alice", "b");
		const phase = await bindingReadback(aliceB);
		const candidate = await candidateFor(aliceB, phase, "principal-a");
		const pin = await pinOf("alice");
		let commit: ReturnType<typeof manual.commitConfirmPin> | undefined;
		// An unpin holds the pin row while the second installation's CAS waits on it.
		await client.begin(async (tx) => {
			await tx`update platform.connection_principal_pins
				set release_requested_at=clock_timestamp(), release_reason='administrator',
					release_actor_id='admin-1', release_reference='reference', rule_revision=rule_revision+1
				where id=${pin?.id}`;
			commit = manual.commitConfirmPin({ ...phase, candidate });
			await vi.waitFor(
				async () => {
					const [row] =
						await client`select count(*)::int as n from pg_stat_activity
						where datname=current_database() and wait_event_type='Lock'`;
					expect(row?.n).toBe(1);
				},
				{ timeout: 5000, interval: 20 },
			);
		});
		expect(await commit).toEqual({ outcome: "rejected" });
		expect(await pinFacts(aliceB.run.authorizationId)).toMatchObject({
			receipts: 0,
			status: "revoked",
			revoke_state: "pending",
		});
	});

	it("allows no exchange readback while the pin backs no permits (items 4 and 8)", async () => {
		const alice = await confirmed();
		const phase = await bindingReadback(alice);
		expect(
			(
				await manual.commitConfirmPin({
					...phase,
					candidate: await candidateFor(alice, phase),
				})
			).outcome,
		).toBe("pinned");
		const exchange = await manual.openConfirmPhase({
			...phase,
			phase: "confirm_exchange",
		});
		if (!exchange?.receipt) throw new Error("phase 2 not opened");
		expect(
			await manual.commitDelivery({
				commandId: exchange.phaseCommandId,
				attemptId: phase.attemptId,
				attemptOwner: phase.attemptOwner,
				command: "confirm_exchange",
				authorizationId: phase.authorizationId,
				deliveryDigest: "7".repeat(64),
			}),
		).toBe(true);
		const [row] =
			await client`select descriptor_digest from platform.connection_manual_installations where authorization_id=${alice.run.authorizationId}`;
		const readback = (store = manual) =>
			store.readback({
				...alice.run.commandReadback,
				command: {
					...alice.run.commandReadback.command,
					commandId: exchange.phaseCommandId,
					attemptId: phase.attemptId,
					attemptOwner: phase.attemptOwner,
					command: "confirm_exchange",
					requestDigest: "7".repeat(64),
					descriptorDigest: row?.descriptor_digest as string,
					pinReceipt: {
						id: exchange.receipt?.id as string,
						candidateDigest: exchange.receipt?.candidateDigest as string,
					},
				},
			});
		expect(await readback()).toBe("allowed");
		// Overdue on the database clock, before any sweep closed the installation.
		const pin = await pinOf("alice");
		await client`update platform.connection_principal_pins
			set verification_deadline=clock_timestamp()-interval '1 second' where id=${pin?.id}`;
		expect(await readback()).toBe("denied");
		// #4315 r3 MUST 1: a consistent record after the deadline is refused, so
		// the overdue pin never backs the exchange again (item 4).
		expect(
			await admin.recordVerification({
				...record(pin?.id, 1),
				result: "consistent",
			}),
		).toEqual({ outcome: "stale" });
		expect(await readback()).toBe("denied");
		const expired = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: expiredPolicy,
		});
		try {
			expect(await readback(expired)).toBe("denied");
		} finally {
			await expired.close();
		}
	});

	it("stops, closes and unpins the user after an inconsistent record (item 4)", async () => {
		const alice = await pinned();
		const bob = await pinned("bob", "bob", "worker-b", "principal-b");
		for (const flow of [alice, bob]) await finish(flow);
		const pin = await pinOf("alice");
		expect(
			await admin.recordVerification({
				...record(pin?.id, 1),
				result: "inconsistent",
			}),
		).toEqual({ outcome: "recorded", ruleRevision: 2, closed: 1 });
		expect(await pinOf("alice")).toMatchObject({
			verification_state: "mismatch",
			releasing: true,
			release_reason: "mismatch",
			released: false,
		});
		// A later record cannot turn a mismatch back into a verified pin.
		expect(
			await admin.recordVerification({
				...record(pin?.id, 2),
				result: "consistent",
			}),
		).toEqual({ outcome: "stale" });
		expect(await installation(alice)).toMatchObject({
			status: "revoked",
			revoke_state: "pending",
		});
		expect(await installation(bob)).toMatchObject({
			status: "confirmed",
			revoke_state: "not_required",
		});
		expect(await revoke(alice)).toBe("revoked");
		await admin.sweep();
		expect(await pinOf("alice")).toMatchObject({ released: true });
		expect((await audit(pin?.id)).map(({ action }) => action)).toEqual([
			"connection.principal_pin.verification_mismatch",
			"connection.principal_pin.released",
		]);
		expect(await pinOf("bob")).toMatchObject({
			rule_revision: 1,
			released: false,
		});
	});

	it("closes the user's installations once the verification window passes and keeps the pin (item 4)", async () => {
		const aliceA = await pinned();
		await finish(aliceA);
		const bob = await pinned("bob", "bob", "worker-b", "principal-b");
		await finish(bob);
		// A second installation of the same user is read back before the deadline.
		const aliceB = await confirmed("alice", "b");
		const aliceBPhase = await bindingReadback(aliceB);
		const pin = await pinOf("alice");
		await client`update platform.connection_principal_pins
			set verification_deadline=clock_timestamp()-interval '1 second' where id=${pin?.id}`;
		// The overdue pin backs no new installation, though the Principal is its own.
		expect(
			await manual.commitConfirmPin({
				...aliceBPhase,
				candidate: await candidateFor(aliceB, aliceBPhase, "principal-a"),
			}),
		).toEqual({ outcome: "rejected" });
		expect((await pinFacts(aliceB.run.authorizationId))?.receipts).toBe(0);
		await admin.sweep();
		await admin.sweep();
		expect(await installation(aliceA)).toMatchObject({
			status: "revoked",
			revoke_state: "pending",
		});
		expect(await installation(bob)).toMatchObject({
			status: "confirmed",
			revoke_state: "not_required",
		});
		expect(await pinOf("alice")).toMatchObject({
			verification_state: "pending",
			overdue: true,
			releasing: false,
			released: false,
		});
		expect(await audit(pin?.id)).toEqual([
			{
				action: "connection.principal_pin.verification_overdue",
				actor_type: "system",
				actor_id: "platform-worker",
				outcome: "succeeded",
			},
		]);
		expect(await pinOf("bob")).toMatchObject({ overdue: false });
	});

	// #4315 r3 MUST 1: the verification window is final. A consistent record
	// that arrives after the deadline, before any sweep, is refused on the
	// database clock, so the installations pinned before the deadline are still
	// closed and revoked; only the item 6 release and a new installation remain.
	it("refuses a consistent record after the deadline, so the sweep still closes the installations (item 4)", async () => {
		const alice = await pinned();
		await finish(alice);
		const pin = await pinOf("alice");
		await client`update platform.connection_principal_pins
			set verification_deadline=clock_timestamp()-interval '1 second' where id=${pin?.id}`;
		expect(
			await admin.recordVerification({
				...record(pin?.id, 1),
				result: "consistent",
			}),
		).toEqual({ outcome: "stale" });
		expect(await pinOf("alice")).toMatchObject({
			rule_revision: 1,
			verification_state: "pending",
			verified: false,
			overdue: false,
		});
		expect(await audit(pin?.id)).toEqual([]);
		await admin.sweep();
		await admin.sweep();
		expect(await installation(alice)).toMatchObject({
			status: "revoked",
			revoke_state: "pending",
		});
		const overdue = await pinOf("alice");
		expect(overdue).toMatchObject({
			verification_state: "pending",
			overdue: true,
			released: false,
		});
		// Still refused at the pin's current rule revision after the sweep.
		expect(
			await admin.recordVerification({
				...record(pin?.id, Number(overdue?.rule_revision)),
				result: "consistent",
			}),
		).toEqual({ outcome: "stale" });
		expect(await pinOf("alice")).toMatchObject({
			verification_state: "pending",
			verified: false,
		});
	});

	// #4315 MUST 1: a conflict suspends a "主体待核对" holder without moving its
	// deadline; the window is always counted from the first pin.
	it("keeps a pending holder's first-pin deadline when a conflict suspends it (item 4)", async () => {
		const alice = await pinned();
		await finish(alice);
		const pin = await pinOf("alice");
		// First pinned 23 hours ago, so 1 hour of its window is left.
		await client`update platform.connection_principal_pins
			set pinned_at=pinned_at-interval '23 hours', verification_deadline=verification_deadline-interval '23 hours'
			where id=${pin?.id}`;
		const [before] =
			await client`select verification_deadline from platform.connection_principal_pins where id=${pin?.id}`;
		const bobFlow = await confirmed("bob", "bob", "worker-b");
		const bobPhase = await bindingReadback(bobFlow);
		expect(
			await manual.commitConfirmPin({
				...bobPhase,
				candidate: await candidateFor(bobFlow, bobPhase, "principal-a"),
			}),
		).toEqual({ outcome: "rejected" });
		const [after] =
			await client`select verification_deadline from platform.connection_principal_pins where id=${pin?.id}`;
		expect(after?.verification_deadline).toEqual(before?.verification_deadline);
		expect(await pinOf("alice")).toMatchObject({
			verification_state: "pending",
			suspended: true,
			window_seconds: dynamic.principalMapping.verificationWindowHours * 3600,
		});
		// 25 hours after the first pin the window has passed: closed and revoked.
		await client`update platform.connection_principal_pins
			set pinned_at=pinned_at-interval '2 hours', verification_deadline=verification_deadline-interval '2 hours'
			where id=${pin?.id}`;
		await admin.sweep();
		expect(await installation(alice)).toMatchObject({
			status: "revoked",
			revoke_state: "pending",
		});
		expect(await pinOf("alice")).toMatchObject({ overdue: true });
	});

	// #4315 MUST 2: overdue pins already handled leave the candidates, so more
	// than one batch of overdue pins never starves a later user.
	it("closes an overdue user's installations behind more than 32 earlier overdue pins (item 4)", async () => {
		const alice = await pinned();
		await finish(alice);
		const pin = await pinOf("alice");
		await client`update platform.connection_principal_pins
			set verification_deadline=clock_timestamp()-interval '1 second' where id=${pin?.id}`;
		// 32 overdue pins of other users whose ids sort before alice's.
		for (let index = 0; index < 32; index++) {
			const n = String(index).padStart(2, "0");
			await client`insert into platform.connection_principal_pins
				(id, issuer, principal_id, user_id, policy_ref, policy_revision, verification_deadline)
				values (${`00000000-0000-0000-0000-0000000000${n}`}, ${system.issuer}, ${`principal-overdue-${n}`},
					${`user-overdue-${n}`}, 'consistency-exception-v1', 'r1', clock_timestamp()-interval '1 second')`;
		}
		for (let pass = 0; pass < 3; pass++) await admin.sweep();
		expect(await installation(alice)).toMatchObject({
			status: "revoked",
			revoke_state: "pending",
		});
		expect(await pinOf("alice")).toMatchObject({ overdue: true });
		const [marked] =
			await client`select count(*)::int as n from platform.connection_principal_pins where overdue_at is not null`;
		expect(marked?.n).toBe(33);
	});

	it("closes and revokes every exception installation at notAfter in the drain sweep (item 8)", async () => {
		const alice = await pinned();
		const bob = await pinned("bob", "bob", "worker-b", "principal-b");
		for (const flow of [alice, bob]) await finish(flow);
		const expired = new PostgresConnectionManualInstallationStoreV1({
			databaseUrl: database.databaseUrl,
			directory,
			policy: expiredPolicy,
		});
		try {
			await expired.listPending(32, ["execution-a"]);
		} finally {
			await expired.close();
		}
		for (const flow of [alice, bob])
			expect(await installation(flow)).toEqual({
				status: "revoked",
				revoke_state: "pending",
				revoke: `manual-revoke:${flow.flow.run.authorizationId}:pending`,
			});
		expect(await revoke(alice)).toBe("revoked");
		expect(await installation(alice)).toMatchObject({
			revoke_state: "revoked",
		});
	});
});
