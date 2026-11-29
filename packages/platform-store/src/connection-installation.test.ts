import { createHash } from "node:crypto";
import {
	connectionConsumerProfileFingerprintV1,
	connectionSystemAccessFingerprintV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import { runtimeOAuthConfigurationRevisionV1 } from "@agent-infra/contracts/runtime/oauth-installation-node";
import {
	type ConnectionConsumerRegistrationPolicyV1,
	captureConnectionConsumerRegisteredBindingV1,
	createConnectionInstallationAuthorizationV1,
	planConnectionConsumerRegistrationV1,
} from "@agent-infra/platform-core";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { decodePlatformAuditRowV1 } from "./audit.js";
import {
	type ConnectionInstallationBindingInputV1,
	PostgresConnectionInstallationAuthorizationTransactionV1,
} from "./connection-installation.js";
import { migratePlatformDatabase } from "./migrate.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.js";
import {
	seedClaudeSessionDeploymentFixture,
	seedSessionSandboxFixture,
} from "./session-sandbox.fixture.js";

let database: PostgresTestDatabase;
let client: ReturnType<typeof postgres>;
let store: PostgresConnectionInstallationAuthorizationTransactionV1;
let userActive = true;
const profile = {
	schemaVersion: 1 as const,
	publicOrigin: "https://connection.test",
	mcpPath: "/mcp",
	consumerId: "platform",
	audience: "mcp",
	egressProfile: { ref: "egress", revision: "r1" },
};
const approval = {
	schemaVersion: 1 as const,
	configFingerprint: connectionConsumerProfileFingerprintV1(profile),
	source: { ref: "profile", revision: "r1" },
	egressEnforced: true as const,
};
const configuration = {
	schemaVersion: 1 as const,
	ref: "oauth",
	revision: "r1",
	clientId: "platform-client",
	issuer: "https://connection.test/",
	authorizationEndpoint: "https://connection.test/oauth/authorize",
	tokenEndpoint: "https://connection.test/oauth/token",
	revocationEndpoint: "https://connection.test/oauth/revoke",
	callbackUrl: "https://platform.test/connection/callback",
	runtimeOrigin: "https://runtime.test:3443/",
	resource: "https://connection.test/mcp",
	scope: "mcp" as const,
	configFingerprint: approval.configFingerprint,
	source: approval.source,
};
const request = {
	userId: "alice",
	identityRevision: "identity-r1",
	requestId: "request-a",
	traceId: "trace-a",
	idempotencyKey: "key-a",
};
const authorizationUrl =
	"https://connection.test/oauth/authorize?response_type=code&client_id=platform-client&redirect_uri=https%3A%2F%2Fplatform.test%2Fconnection%2Fcallback&scope=mcp&resource=https%3A%2F%2Fconnection.test%2Fmcp&code_challenge_method=S256&state=" +
	"a".repeat(64) +
	"&code_challenge=" +
	"a".repeat(43);
beforeAll(async () => {
	database = await startPostgresTestDatabase("1608-installation");
	client = postgres(database.databaseUrl);
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	store = new PostgresConnectionInstallationAuthorizationTransactionV1({
		databaseUrl: database.databaseUrl,
		profile,
		approval,
		configuration,
		directory: {
			resolveUser: async (userId) => ({
				schemaVersion: 1,
				userId,
				accountStatus: userActive ? "active" : "disabled",
				organizationIds: ["eng"],
				authorizationRevision: "identity-r1",
			}),
		},
	});
	await client`insert into platform.agents(id,authorization_revision) values ('agent-a','agent-r1')`;
	await client`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values ('application-a','agent-a','owner','Agent','test','available','trace','request',now(),1,1,'ready','running',1,1)`;
	await client`insert into platform.agent_availability(agent_id,target_type,target_id) values ('agent-a','user','alice')`;
	await client`insert into platform.agent_owners(agent_id,owner_id,created_at) values ('agent-a','owner',now())`;
	await client`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values ('personal','alice',1,1)`;
	await client`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values ('personal','alice',1,'fixture-key',${client.json({ purpose: "personal", subjectId: "alice", keyId: "fixture-key", keyVersion: 1 })})`;
	await client`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision,host_session_ref) values ('conversation-a','agent-a','alice','web','active',1,'agent-r1','host-a')`;
	await client`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at,runtime_submit_protocol,original_operation_digest,original_submit_host_session_ref,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version) values ('execution-a','conversation-a','agent-a','alice','web','turn-a','processing',1,'agent-r1',now(),'v4',${"a".repeat(43)},'host-a','web','personal','alice','fixture-key',1)`;
	await client`insert into platform.task_authorization_records(id,execution_id,boundary) values ('task-a','execution-a',${client.json({ schemaVersion: 1, principal: { kind: "user", id: "alice" }, agentId: "agent-a", channelId: "web", identityRevision: "identity-r1", agentAuthorizationRevision: "agent-r1", accessSources: [{ kind: "user", userId: "alice" }] })})`;
	await seedSessionSandboxFixture(client, "conversation-a");
	await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,lease_expires_at,trace_id) values ('item-a','conversation','conversation-a','conversation.turn.submit.v1',${client.json({ executionId: "execution-a" })},'processing','worker-a',now()+interval '1 hour','trace-a')`;
	await client`insert into platform.agents(id,authorization_revision) values ('agent-b','agent-r1')`;
	await client`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values ('application-b','agent-b','owner','Agent','test','available','trace','request',now(),1,1,'ready','running',1,1)`;
	await client`insert into platform.agent_availability(agent_id,target_type,target_id) values ('agent-b','user','alice')`;
	await client`insert into platform.agent_owners(agent_id,owner_id,created_at) values ('agent-b','owner',now())`;
	await client`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision,host_session_ref) values ('conversation-b','agent-b','alice','web','active',1,'agent-r1','host-b')`;
	await client`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at,runtime_submit_protocol,original_operation_digest,original_submit_host_session_ref,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version) values ('execution-b','conversation-b','agent-b','alice','web','turn-b','processing',1,'agent-r1',now(),'v4',${"a".repeat(43)},'host-b','web','personal','alice','fixture-key',1)`;
	await client`insert into platform.task_authorization_records(id,execution_id,boundary) values ('task-b','execution-b',${client.json({ schemaVersion: 1, principal: { kind: "user", id: "alice" }, agentId: "agent-b", channelId: "web", identityRevision: "identity-r1", agentAuthorizationRevision: "agent-r1", accessSources: [{ kind: "user", userId: "alice" }] })})`;
	await seedSessionSandboxFixture(client, "conversation-b");
	await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,lease_expires_at,trace_id) values ('item-b','conversation','conversation-b','conversation.turn.submit.v1',${client.json({ executionId: "execution-b" })},'processing','worker-a',now()+interval '1 hour','trace-a')`;
	await client`insert into platform.agent_availability(agent_id,target_type,target_id) values ('agent-a','user','bob')`;
	await client`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values ('personal','bob',1,1)`;
	await client`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values ('personal','bob',1,'fixture-key-bob',${client.json({ purpose: "personal", subjectId: "bob", keyId: "fixture-key-bob", keyVersion: 1 })})`;
	await client`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision,host_session_ref) values ('conversation-bob','agent-a','bob','web','active',1,'agent-r1','host-bob')`;
	await client`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at,runtime_submit_protocol,original_operation_digest,original_submit_host_session_ref,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,relay_key_version) values ('execution-bob','conversation-bob','agent-a','bob','web','turn-bob','processing',1,'agent-r1',now(),'v4',${"a".repeat(43)},'host-bob','web','personal','bob','fixture-key-bob',1)`;
	await client`insert into platform.task_authorization_records(id,execution_id,boundary) values ('task-bob','execution-bob',${client.json({ schemaVersion: 1, principal: { kind: "user", id: "bob" }, agentId: "agent-a", channelId: "web", identityRevision: "identity-r1", agentAuthorizationRevision: "agent-r1", accessSources: [{ kind: "user", userId: "bob" }] })})`;
	await seedSessionSandboxFixture(client, "conversation-bob");
	await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,lease_expires_at,trace_id) values ('item-bob','conversation','conversation-bob','conversation.turn.submit.v1',${client.json({ executionId: "execution-bob" })},'processing','worker-bob',now()+interval '1 hour','trace-bob')`;
}, 30000);
beforeEach(async () => {
	userActive = true;
	await client`delete from platform.connection_consumer_registrations`;
	await client`delete from platform.connection_installation_commands`;
	await client`delete from platform.connection_installation_authorizations`;
	await client`delete from platform.idempotency_records where scope_type='connection_installation'`;
	await client`update platform.conversation_executions set status='processing' where execution_id='execution-a'`;
	await client`update platform.task_authorization_records set revoked_at=null where id='task-a'`;
	await client`update platform.outbox_items set lease_expires_at=now()+interval '1 hour' where id='item-a'`;
});
afterAll(async () => {
	await store?.close();
	await client?.end();
	await database?.stop();
});
it("requires a submitted Host for a statically configured installation", async () => {
	await client`update platform.conversation_executions set original_submit_host_session_ref=null,accepted_original_host_session_ref='host-a' where execution_id='execution-a'`;
	try {
		const producer = createConnectionInstallationAuthorizationV1({ store });
		await expect(
			producer.execute({
				...request,
				command: "begin",
				executionId: "execution-a",
			}),
		).rejects.toMatchObject({ code: "denied" });
	} finally {
		await client`update platform.conversation_executions set original_submit_host_session_ref='host-a',accepted_original_host_session_ref=null where execution_id='execution-a'`;
	}
});
it("refuses a new statically configured installation for the original Claude SDK Session", async () => {
	await seedClaudeSessionDeploymentFixture(
		client,
		"conversation-a",
		"paseo-sdk-pod",
	);
	try {
		const producer = createConnectionInstallationAuthorizationV1({ store });
		await expect(
			producer.execute({
				...request,
				command: "begin",
				executionId: "execution-a",
			}),
		).rejects.toMatchObject({ code: "unsupported_session" });
		expect(
			await client`select id from platform.connection_installation_commands`,
		).toHaveLength(0);
	} finally {
		await client`delete from platform.outbox_items where operation='conversation.sandbox.reconcile.v1' and scope_id='conversation-a'`;
	}
});

it("serializes concurrent begin and confirms the same persisted revision", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const [a, b] = await Promise.all([
		producer.execute({
			...request,
			command: "begin",
			executionId: "execution-a",
		}),
		producer.execute({
			...request,
			command: "begin",
			executionId: "execution-a",
		}),
	]);
	expect(a.authorizationId).toBe(b.authorizationId);
	const confirmed = await producer.execute({
		...request,
		command: "confirm",
		authorizationId: a.authorizationId,
	});
	expect(confirmed.confirmationRevision).toBe(a.confirmationRevision);
	expect(
		await producer.execute({
			...request,
			command: "status",
			authorizationId: a.authorizationId,
		}),
	).toMatchObject({ status: "confirmed" });
	expect(
		await producer.authorize(
			{
				principal: a.principal,
				scope: a.scope,
				reference: a.reference,
				authorizationId: a.authorizationId,
				command: "confirm",
			},
			new AbortController().signal,
			async () => {},
		),
	).toMatchObject({ revision: a.confirmationRevision });
	const [audit] =
		await client`select id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,occurred_at,details from platform.audit_events where action='connection.installation.confirm' order by occurred_at desc limit 1`;
	if (!audit) throw Error("Missing installation audit");
	expect(
		decodePlatformAuditRowV1({
			auditId: audit.id,
			traceId: audit.trace_id,
			actorType: audit.actor_type,
			actorId: audit.actor_id,
			action: audit.action,
			targetType: audit.target_type,
			targetId: audit.target_id,
			outcome: audit.outcome,
			occurredAt: audit.occurred_at,
			details: audit.details,
		}),
	).toMatchObject({
		action: "connection.installation.confirm",
		subject: { kind: "agent", subjectId: "agent-a" },
	});
});
it("rejects cross-user reads, stopped execution, and current identity revocation", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const a = await producer.execute({
		...request,
		command: "begin",
		executionId: "execution-a",
	});
	await expect(
		producer.execute({
			...request,
			userId: "bob",
			command: "status",
			authorizationId: a.authorizationId,
		}),
	).rejects.toMatchObject({ code: "denied" });
	await client`update platform.conversation_executions set status='completed' where execution_id='execution-a'`;
	await expect(
		producer.execute({
			...request,
			command: "confirm",
			authorizationId: a.authorizationId,
		}),
	).rejects.toMatchObject({ code: "denied" });
	await client`update platform.conversation_executions set status='processing' where execution_id='execution-a'`;
	userActive = false;
	await expect(
		producer.execute({
			...request,
			command: "confirm",
			authorizationId: a.authorizationId,
		}),
	).rejects.toMatchObject({ code: "denied" });
});
it("rechecks after finalCheck without sending under a revoked task boundary", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const a = await producer.execute({
		...request,
		command: "begin",
		executionId: "execution-a",
	});
	expect(
		await producer.authorize(
			{
				principal: a.principal,
				scope: a.scope,
				reference: a.reference,
				authorizationId: a.authorizationId,
				command: "begin",
			},
			new AbortController().signal,
			async () => {
				await client`update platform.task_authorization_records set revoked_at=now() where id='task-a'`;
			},
		),
	).toBeNull();
});

it("does not authorize sending, unknown or completed commands for replay", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const a = await producer.execute({
		...request,
		command: "begin",
		executionId: "execution-a",
	});
	const input = {
		principal: a.principal,
		reference: a.reference,
		scope: a.scope,
		authorizationId: a.authorizationId,
		command: "begin" as const,
	};
	for (const status of ["sending", "unknown", "completed"]) {
		await client`update platform.connection_installation_commands set status=${status} where authorization_id=${a.authorizationId}`;
		expect(
			await producer.authorize(
				input,
				new AbortController().signal,
				async () => {},
			),
		).toBeNull();
	}
});

it.each(["sending", "unknown", "completed"])(
	"does not bypass an earlier %s confirm with another key",
	async (status) => {
		const producer = createConnectionInstallationAuthorizationV1({ store });
		const a = await producer.execute({
			...request,
			command: "begin",
			executionId: "execution-a",
		});
		const confirm = {
			...request,
			command: "confirm" as const,
			authorizationId: a.authorizationId,
		};
		await producer.execute(confirm);
		await client`update platform.connection_installation_commands set status=${status} where authorization_id=${a.authorizationId} and command='confirm'`;
		const retry = producer.execute({ ...confirm, idempotencyKey: "fresh-key" });
		if (status === "completed")
			await expect(retry).resolves.toMatchObject({ status: "confirmed" });
		else await expect(retry).rejects.toMatchObject({ code: "conflict" });
		const [count] =
			await client`select count(*)::int as count from platform.connection_installation_commands where authorization_id=${a.authorizationId} and command='confirm'`;
		expect(count?.count).toBe(1);
		expect(
			await producer.authorize(
				{
					principal: a.principal,
					reference: a.reference,
					scope: a.scope,
					authorizationId: a.authorizationId,
					command: "confirm",
				},
				new AbortController().signal,
				async () => {},
			),
		).toBeNull();
	},
);

it("rejects a lost claim and an idempotency key with different installation intent", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const a = await producer.execute({
		...request,
		command: "begin",
		executionId: "execution-a",
	});
	const b = await producer.execute({
		...request,
		idempotencyKey: "key-b",
		command: "begin",
		executionId: "execution-a",
	});
	await producer.execute({
		...request,
		idempotencyKey: "confirm-key",
		command: "confirm",
		authorizationId: a.authorizationId,
	});
	await expect(
		producer.execute({
			...request,
			idempotencyKey: "confirm-key",
			command: "confirm",
			authorizationId: b.authorizationId,
		}),
	).rejects.toMatchObject({ code: "conflict" });
	await client`update platform.outbox_items set lease_expires_at=now()-interval '1 second' where id='item-a'`;
	await expect(
		producer.execute({
			...request,
			command: "confirm",
			authorizationId: a.authorizationId,
		}),
	).rejects.toMatchObject({ code: "denied" });
});

it("claims one pending command with an owned attempt and permanently fences unknown", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const authorization = await producer.execute({
		...request,
		command: "begin",
		executionId: "execution-a",
	});
	await producer.execute({
		...request,
		command: "confirm",
		authorizationId: authorization.authorizationId,
	});
	const pending = await store.listPending(10, ["execution-a"]);
	const begin = pending.find((item) => item.command.command === "begin");
	if (!begin) throw new Error("missing begin command");
	const beginClaim = await store.claimPending({
		commandId: begin.command.commandId,
		attemptId: "begin-attempt",
		attemptOwner: "worker-a",
	});
	expect(beginClaim).toBeDefined();
	expect(
		await store.settle({
			commandId: begin.command.commandId,
			attemptId: "begin-attempt",
			attemptOwner: "worker-a",
			status: "completed",
			authorizationUrl,
			authorizationExpiresAt: Date.now() + 300_000,
		}),
	).toBe(true);
	expect(
		await producer.execute({
			...request,
			command: "status",
			authorizationId: authorization.authorizationId,
		}),
	).toMatchObject({
		authorizationUrl,
	});
	const callbackStateHash = createHash("sha256")
		.update("a".repeat(64))
		.digest("hex");
	const callbackClaim = await producer.callback.claim({
		stateHash: callbackStateHash,
		now: Date.now(),
	});
	expect(callbackClaim).toMatchObject({
		authorizationId: authorization.authorizationId,
		runtimeOrigin: configuration.runtimeOrigin,
		issuer: configuration.issuer,
	});
	expect(
		await producer.callback.settle({
			stateHash: callbackStateHash,
			attemptId: callbackClaim?.attemptId ?? "missing",
			now: Date.now(),
			status: "unknown",
		}),
	).toBe(true);
	const pendingAfterBegin = await store.listPending(10, ["execution-a"]);
	const confirm = pendingAfterBegin.find(
		(item) => item.command.command === "confirm",
	);
	expect(confirm).toBeDefined();
	const commandId = confirm?.command.commandId;
	if (!commandId) throw new Error("missing pending command");
	const claimed = await store.claimPending({
		commandId,
		attemptId: "attempt-a",
		attemptOwner: "worker-a",
	});
	expect(claimed?.command).toMatchObject({
		commandId,
		status: "sending",
		attemptId: "attempt-a",
		attemptOwner: "worker-a",
	});
	expect(
		await store.claimPending({
			commandId,
			attemptId: "attempt-b",
			attemptOwner: "worker-b",
		}),
	).toBeNull();
	expect(
		await store.settle({
			commandId,
			attemptId: "attempt-a",
			attemptOwner: "worker-a",
			status: "unknown",
		}),
	).toBe(true);
	expect(
		await store.settle({
			commandId,
			attemptId: "attempt-b",
			attemptOwner: "worker-b",
			status: "completed",
		}),
	).toBe(false);
	expect(await store.listPending(10, ["execution-a"])).toHaveLength(0);
});
it("rolls back every fact when audit persistence fails", async () => {
	await client.unsafe(
		"create function platform.fail_installation_audit() returns trigger as $$ begin if NEW.action like 'connection.installation.%' then raise exception 'private-sentinel'; end if; return NEW; end; $$ language plpgsql",
	);
	await client.unsafe(
		"create trigger fail_installation_audit before insert on platform.audit_events for each row execute function platform.fail_installation_audit()",
	);
	try {
		await expect(
			createConnectionInstallationAuthorizationV1({ store }).execute({
				...request,
				command: "begin",
				executionId: "execution-a",
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		const rows =
			await client`select count(*)::int as count from platform.connection_installation_authorizations`;
		expect(rows[0]?.count).toBe(0);
	} finally {
		await client.unsafe(
			"drop trigger fail_installation_audit on platform.audit_events",
		);
		await client.unsafe("drop function platform.fail_installation_audit()");
	}
});

it("selects independent immutable installation bindings through original Execution Agent rows", async () => {
	const profileB = { ...profile, consumerId: "consumer-b" };
	const approvalB = {
		...approval,
		configFingerprint: connectionConsumerProfileFingerprintV1(profileB),
	};
	const configurationB = {
		...configuration,
		ref: "oauth-b",
		clientId: "client-b",
		configFingerprint: approvalB.configFingerprint,
	};
	const bindingsByAgent = {
		"agent-a": {
			profile: { ...profile },
			approval: structuredClone(approval),
			configuration: structuredClone(configuration),
		},
		"agent-b": {
			profile: profileB,
			approval: approvalB,
			configuration: configurationB,
		},
	};
	const selectedStore =
		new PostgresConnectionInstallationAuthorizationTransactionV1({
			databaseUrl: database.databaseUrl,
			directory: {
				resolveUser: async (userId) => ({
					schemaVersion: 1,
					userId,
					accountStatus: "active",
					organizationIds: ["eng"],
					authorizationRevision: "identity-r1",
				}),
			},
			bindingsByAgent,
		});
	try {
		bindingsByAgent["agent-a"].configuration.ref = "changed-after-capture";
		const a = await selectedStore.transaction((tx) =>
			tx.current("alice", "execution-a"),
		);
		const b = await selectedStore.transaction((tx) =>
			tx.current("alice", "execution-b"),
		);
		expect(a?.scope).toMatchObject({
			agentId: "agent-a",
			configFingerprint: approval.configFingerprint,
			oauthConfiguration: { ref: "oauth", revision: "r1" },
		});
		expect(b?.scope).toMatchObject({
			agentId: "agent-b",
			configFingerprint: approvalB.configFingerprint,
			oauthConfiguration: { ref: "oauth-b", revision: "r1" },
		});
		expect(
			await selectedStore.transaction((tx) => tx.current("bob", "execution-a")),
		).toBeNull();
	} finally {
		await selectedStore.close();
	}
});

it("does not use another Agent binding when the original Agent is absent or invalid", async () => {
	const cases: Record<string, ConnectionInstallationBindingInputV1>[] = [
		{ "agent-b": { profile, approval, configuration } },
		{
			"agent-a": {
				profile: { ...profile, consumerId: "changed" },
				approval,
				configuration,
			},
			"agent-b": { profile, approval, configuration },
		},
	];
	for (const bindingsByAgent of cases) {
		const selectedStore =
			new PostgresConnectionInstallationAuthorizationTransactionV1({
				databaseUrl: database.databaseUrl,
				directory: {
					resolveUser: async (userId) => ({
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: ["eng"],
						authorizationRevision: "identity-r1",
					}),
				},
				bindingsByAgent,
			});
		try {
			expect(
				await selectedStore.transaction((tx) =>
					tx.current("alice", "execution-a"),
				),
			).toBeNull();
			expect(
				await selectedStore.transaction((tx) =>
					tx.current("alice", "execution-b"),
				),
			).not.toBeNull();
		} finally {
			await selectedStore.close();
		}
	}
});

it("keeps two Agent begin results and callbacks on their original bindings", async () => {
	const profileB = { ...profile, consumerId: "consumer-b" };
	const approvalB = {
		...approval,
		configFingerprint: connectionConsumerProfileFingerprintV1(profileB),
	};
	const configurationB = {
		...configuration,
		clientId: "client-b",
		ref: "oauth-b",
		runtimeOrigin: "https://runtime-b.test:3443/",
		configFingerprint: approvalB.configFingerprint,
	};
	const selectedStore =
		new PostgresConnectionInstallationAuthorizationTransactionV1({
			databaseUrl: database.databaseUrl,
			directory: {
				resolveUser: async (userId) => ({
					schemaVersion: 1,
					userId,
					accountStatus: "active",
					organizationIds: ["eng"],
					authorizationRevision: "identity-r1",
				}),
			},
			bindingsByAgent: {
				"agent-a": { profile, approval, configuration },
				"agent-b": {
					profile: profileB,
					approval: approvalB,
					configuration: configurationB,
				},
			},
		});
	try {
		const producer = createConnectionInstallationAuthorizationV1({
			store: selectedStore,
		});
		const results = [];
		for (const [suffix, config] of [
			["a", configuration],
			["b", configurationB],
		] as const) {
			const started = await producer.execute({
				...request,
				idempotencyKey: `begin-${suffix}`,
				command: "begin",
				executionId: `execution-${suffix}`,
			});
			const [pending] = await selectedStore.listPending(10, [
				`execution-${suffix}`,
			]);
			if (!pending) throw Error("missing pending begin");
			await selectedStore.claimPending({
				commandId: pending.command.commandId,
				attemptId: `attempt-${suffix}`,
				attemptOwner: "worker",
			});
			const url = new URL(authorizationUrl);
			url.searchParams.set("client_id", config.clientId);
			url.searchParams.set("state", suffix.repeat(64));
			if (suffix === "b") {
				const otherUrl = new URL(url);
				otherUrl.searchParams.set("client_id", configuration.clientId);
				await expect(
					selectedStore.settle({
						commandId: pending.command.commandId,
						attemptId: `attempt-${suffix}`,
						attemptOwner: "worker",
						status: "completed",
						authorizationUrl: otherUrl.toString(),
						authorizationExpiresAt: Date.now() + 300000,
					}),
				).rejects.toMatchObject({ code: "unavailable" });
			}
			expect(
				await selectedStore.settle({
					commandId: pending.command.commandId,
					attemptId: `attempt-${suffix}`,
					attemptOwner: "worker",
					status: "completed",
					authorizationUrl: url.toString(),
					authorizationExpiresAt: Date.now() + 300000,
				}),
			).toBe(true);
			const stateHash = createHash("sha256")
				.update(suffix.repeat(64))
				.digest("hex");
			results.push({ suffix, config, started, stateHash });
		}
		const a = results[0];
		const b = results[1];
		if (!a || !b) throw Error("missing installations");
		await client`update platform.connection_installation_authorizations set binding=jsonb_set(binding,'{scope,agentId}','"agent-a"'::jsonb) where id=${b.started.authorizationId}`;
		expect(
			await producer.callback.claim({
				stateHash: b.stateHash,
				now: Date.now(),
			}),
		).toBeNull();
		await client`update platform.connection_installation_authorizations set binding=jsonb_set(binding,'{scope,agentId}','"agent-b"'::jsonb) where id=${b.started.authorizationId}`;
		for (const value of results) {
			const callback = await producer.callback.claim({
				stateHash: value.stateHash,
				now: Date.now(),
			});
			expect(callback).toMatchObject({
				authorizationId: value.started.authorizationId,
				runtimeOrigin: value.config.runtimeOrigin,
				issuer: value.config.issuer,
			});
			expect(
				await producer.callback.claim({
					stateHash: value.stateHash,
					now: Date.now(),
				}),
			).toBeNull();
		}
	} finally {
		await selectedStore.close();
	}
});

it.each(["revision", "source"] as const)(
	"rejects an unfinished installation after restarting with changed %s",
	async (change) => {
		const open = (config: typeof configuration, approvalInput = approval) =>
			new PostgresConnectionInstallationAuthorizationTransactionV1({
				databaseUrl: database.databaseUrl,
				directory: {
					resolveUser: async (userId) => ({
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: ["eng"],
						authorizationRevision: "identity-r1",
					}),
				},
				bindingsByAgent: {
					"agent-a": {
						configuration: config,
						profile,
						approval: approvalInput,
					},
				},
			});
		const originalStore = open(configuration);
		let restarted:
			| PostgresConnectionInstallationAuthorizationTransactionV1
			| undefined;
		try {
			const producer = createConnectionInstallationAuthorizationV1({
				store: originalStore,
			});
			const started = await producer.execute({
				...request,
				command: "begin",
				executionId: "execution-a",
			});
			await producer.execute({
				...request,
				command: "confirm",
				authorizationId: started.authorizationId,
			});
			const [begin] = await originalStore.listPending(10, ["execution-a"]);
			if (!begin) throw Error("missing begin");
			await originalStore.claimPending({
				commandId: begin.command.commandId,
				attemptId: "begin-attempt",
				attemptOwner: "worker",
			});
			expect(
				await originalStore.settle({
					commandId: begin.command.commandId,
					attemptId: "begin-attempt",
					attemptOwner: "worker",
					status: "completed",
					authorizationUrl,
					authorizationExpiresAt: Date.now() + 300000,
				}),
			).toBe(true);
			const [confirm] = await originalStore.listPending(10, ["execution-a"]);
			if (!confirm) throw Error("missing confirm");
			const claimed = await originalStore.claimPending({
				commandId: confirm.command.commandId,
				attemptId: "confirm-attempt",
				attemptOwner: "worker",
			});
			if (!claimed) throw Error("missing claim");
			const source =
				change === "source"
					? { ...approval.source, revision: "r2" }
					: approval.source;
			restarted = open(
				{
					...configuration,
					revision: change === "revision" ? "r2" : configuration.revision,
					source,
				},
				{ ...approval, source },
			);
			const current = createConnectionInstallationAuthorizationV1({
				store: restarted,
			});
			for (const command of ["confirm", "status"] as const)
				await expect(
					current.execute({
						...request,
						idempotencyKey: `new-${command}`,
						command,
						authorizationId: started.authorizationId,
					}),
				).rejects.toMatchObject({ code: "denied" });
			expect(
				await current.authorize(
					{
						authorizationId: started.authorizationId,
						command: "confirm",
						principal: claimed.authorization.principal,
						reference: claimed.authorization.reference,
						scope: claimed.authorization.scope,
						commandId: confirm.command.commandId,
						attemptId: "confirm-attempt",
						attemptOwner: "worker",
					},
					new AbortController().signal,
					async () => {},
				),
			).toBeNull();
			const hash = createHash("sha256").update("a".repeat(64)).digest("hex");
			expect(
				await current.callback.claim({ stateHash: hash, now: Date.now() }),
			).toBeNull();
			expect(
				(
					await client`select status from platform.connection_installation_commands where id=${confirm.command.commandId}`
				)[0]?.status,
			).toBe("sending");
			await client`update platform.connection_installation_commands set attempt_expires_at=now()-interval '1 second' where id=${confirm.command.commandId}`;
			expect(await restarted.listPending(10, ["execution-a"])).toEqual([]);
			expect(
				(
					await client`select status from platform.connection_installation_commands where id=${confirm.command.commandId}`
				)[0]?.status,
			).toBe("unknown");
			expect(
				await restarted.claimPending({
					commandId: confirm.command.commandId,
					attemptId: "replay-attempt",
					attemptOwner: "other-worker",
				}),
			).toBeNull();
		} finally {
			await originalStore.close();
			await restarted?.close();
		}
	},
);

const userConfiguration = (userId: string) => {
	const c = {
		...configuration,
		ref: `oauth-${userId}`,
		clientId: `client-${userId}`,
	};
	return { ...c, revision: runtimeOAuthConfigurationRevisionV1(c) };
};
const principalStore = (
	bindingsByAgentAndPrincipal: Record<
		string,
		Record<string, ConnectionInstallationBindingInputV1>
	>,
	connectionConsumerRegistration?: ConnectionConsumerRegistrationPolicyV1,
) =>
	new PostgresConnectionInstallationAuthorizationTransactionV1({
		databaseUrl: database.databaseUrl,
		directory: {
			resolveUser: async (userId) => ({
				schemaVersion: 1,
				userId,
				accountStatus: "active",
				organizationIds: ["eng"],
				authorizationRevision: "identity-r1",
			}),
		},
		bindingsByAgentAndPrincipal,
		connectionConsumerRegistration,
	});
it("keeps two users of the same Agent on independent client/configuration and callback bindings", async () => {
	const alice = userConfiguration("alice");
	const bob = userConfiguration("bob");
	const index = {
		"agent-a": {
			alice: { profile, approval, configuration: alice },
			bob: { profile, approval, configuration: bob },
		},
	};
	const selected = principalStore(index);
	const producer = createConnectionInstallationAuthorizationV1({
		store: selected,
	});
	try {
		index["agent-a"].alice.configuration.clientId = "mutated-after-capture";
		for (const [id, config, executionId, state] of [
			["alice", { ...alice, clientId: "client-alice" }, "execution-a", "c"],
			["bob", bob, "execution-bob", "d"],
		] as const) {
			const current = await selected.transaction((tx) =>
				tx.current(id, executionId),
			);
			expect(current?.scope.oauthConfiguration).toEqual({
				ref: config.ref,
				revision: config.revision,
			});
			expect(
				await selected.transaction((tx) =>
					tx.current(id === "alice" ? "bob" : "alice", executionId),
				),
			).toBeNull();
			const started = await producer.execute({
				...request,
				userId: id,
				idempotencyKey: `principal-${id}`,
				command: "begin",
				executionId,
			});
			const [pending] = await selected.listPending(10, [executionId]);
			if (!pending) throw Error("missing begin");
			await selected.claimPending({
				commandId: pending.command.commandId,
				attemptId: `attempt-${id}`,
				attemptOwner: "worker",
			});
			const url = new URL(authorizationUrl);
			url.searchParams.set("client_id", config.clientId);
			url.searchParams.set("state", state.repeat(64));
			const replaced = new URL(url);
			replaced.searchParams.set(
				"client_id",
				id === "alice" ? bob.clientId : "client-alice",
			);
			await expect(
				selected.settle({
					commandId: pending.command.commandId,
					attemptId: `attempt-${id}`,
					attemptOwner: "worker",
					status: "completed",
					authorizationUrl: replaced.toString(),
					authorizationExpiresAt: Date.now() + 60000,
				}),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(
				await selected.settle({
					commandId: pending.command.commandId,
					attemptId: `attempt-${id}`,
					attemptOwner: "worker",
					status: "completed",
					authorizationUrl: url.toString(),
					authorizationExpiresAt: Date.now() + 60000,
				}),
			).toBe(true);
			const callback = await producer.callback.claim({
				stateHash: createHash("sha256").update(state.repeat(64)).digest("hex"),
				now: Date.now(),
			});
			expect(callback).toMatchObject({
				authorizationId: started.authorizationId,
				runtimeOrigin: config.runtimeOrigin,
			});
		}
	} finally {
		await selected.close();
	}
});

it("does not fall back when a principal entry is absent, and rejects drift from an original authorization", async () => {
	const alice = userConfiguration("alice");
	const selected = principalStore({
		"agent-a": { alice: { profile, approval, configuration: alice } },
	});
	const changed = userConfiguration("changed-alice");
	const drifted = principalStore({
		"agent-a": { alice: { profile, approval, configuration: changed } },
	});
	try {
		expect(
			await selected.transaction((tx) => tx.current("bob", "execution-bob")),
		).toBeNull();
		const producer = createConnectionInstallationAuthorizationV1({
			store: selected,
		});
		const started = await producer.execute({
			...request,
			command: "begin",
			executionId: "execution-a",
		});
		const [pending] = await selected.listPending(10, ["execution-a"]);
		if (!pending) throw Error("missing begin");
		await selected.claimPending({
			commandId: pending.command.commandId,
			attemptId: "attempt-drift",
			attemptOwner: "worker",
		});
		const url = new URL(authorizationUrl);
		url.searchParams.set("client_id", alice.clientId);
		await expect(
			drifted.settle({
				commandId: pending.command.commandId,
				attemptId: "attempt-drift",
				attemptOwner: "worker",
				status: "completed",
				authorizationUrl: url.toString(),
				authorizationExpiresAt: Date.now() + 60000,
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(
			await selected.settle({
				commandId: pending.command.commandId,
				attemptId: "attempt-drift",
				attemptOwner: "worker",
				status: "completed",
				authorizationUrl: url.toString(),
				authorizationExpiresAt: Date.now() + 60000,
			}),
		).toBe(true);
		const driftProducer = createConnectionInstallationAuthorizationV1({
			store: drifted,
		});
		const current = await selected.transaction((tx) =>
			tx.current("alice", "execution-a"),
		);
		if (!current) throw Error("missing original execution");
		expect(
			await driftProducer.callback.claim({
				stateHash: createHash("sha256").update("a".repeat(64)).digest("hex"),
				now: Date.now(),
			}),
		).toBeNull();
		expect(
			await driftProducer.authorize(
				{
					authorizationId: started.authorizationId,
					command: "status",
					principal: { kind: "user", id: "alice" },
					reference: {
						agentId: "agent-a",
						conversationId: "conversation-a",
						executionId: "execution-a",
						sessionGeneration: 1,
					},
					scope: current.scope,
				},
				new AbortController().signal,
				async () => {},
			),
		).toBeNull();
	} finally {
		await selected.close();
		await drifted.close();
	}
});

it.each(["shared", "per-Agent"])(
	"rejects mixed %s and per-user configuration sources",
	(mode) => {
		const alice = userConfiguration("alice");
		expect(
			() =>
				new PostgresConnectionInstallationAuthorizationTransactionV1({
					databaseUrl: database.databaseUrl,
					directory: { resolveUser: async () => null },
					bindingsByAgentAndPrincipal: {
						"agent-a": { alice: { profile, approval, configuration: alice } },
					},
					...(mode === "shared"
						? { configuration, profile, approval }
						: {
								bindingsByAgent: {
									"agent-a": { configuration, profile, approval },
								},
							}),
				}),
		).toThrow();
	},
);

const registrationPolicy = {
	schemaVersion: 1 as const,
	sourceNamespace: "controlled-installation-registration",
	revision: "registration-policy-1",
	callbackUrl: configuration.callbackUrl,
	resource: configuration.resource,
	scope: "mcp",
};

async function automaticBinding(agentId: string) {
	const intent = planConnectionConsumerRegistrationV1({
		policy: registrationPolicy,
		platformAgentId: agentId,
		platformOwnerId: "owner",
		consumerName: agentId,
	});
	const receipt = {
		schemaVersion: 1 as const,
		operationId: intent.operationId,
		sourceNamespace: intent.sourceNamespace,
		sourceKey: intent.sourceKey,
		requestDigest: intent.requestDigest,
		consumerId: `random-consumer-${agentId}`,
		consumerRevision: "3",
		registrationId: `registration-${agentId}`,
	};
	const binding = captureConnectionConsumerRegisteredBindingV1({
		intent,
		receipt,
		associationRevision: 1,
	});
	await client`insert into platform.connection_consumer_registrations(operation_id,agent_id,source_namespace,source_key,request_digest,idempotency_key,request,status,consumer_id,receipt,consumer_revision,association_revision,registered_at) values (${intent.operationId},${agentId},${intent.sourceNamespace},${intent.sourceKey},${intent.requestDigest},${intent.idempotencyKey},${client.json({ ...intent })},'registered',${receipt.consumerId},${client.json(receipt)},${receipt.consumerRevision},1,now())`;
	return (userId: string, consumerId = receipt.consumerId) => {
		const selectedProfile = { ...profile, consumerId };
		const selectedApproval = {
			...approval,
			configFingerprint:
				connectionConsumerProfileFingerprintV1(selectedProfile),
			source: binding.source,
		};
		const selectedConfiguration = {
			...configuration,
			ref: `oauth-${agentId}-${userId}`,
			clientId: `client-${agentId}-${userId}`,
			configFingerprint: selectedApproval.configFingerprint,
			source: selectedApproval.source,
		};
		return {
			profile: selectedProfile,
			approval: selectedApproval,
			configuration: {
				...selectedConfiguration,
				revision: runtimeOAuthConfigurationRevisionV1(selectedConfiguration),
			},
		};
	};
}

it("uses durable independent Consumers for two Agents and separate original-user installations", async () => {
	const a = await automaticBinding("agent-a");
	const b = await automaticBinding("agent-b");
	const aliceA = a("alice");
	const bobA = a("bob");
	const aliceB = b("alice");
	const selected = principalStore(
		{
			"agent-a": { alice: aliceA, bob: bobA },
			"agent-b": { alice: aliceB },
		},
		registrationPolicy,
	);
	try {
		for (const [userId, executionId, expected] of [
			["alice", "execution-a", aliceA],
			["bob", "execution-bob", bobA],
			["alice", "execution-b", aliceB],
		] as const) {
			const current = await selected.transaction((tx) =>
				tx.current(userId, executionId),
			);
			expect(current?.scope.source).toEqual(expected.approval.source);
			expect(current?.scope.oauthConfiguration).toEqual({
				ref: expected.configuration.ref,
				revision: expected.configuration.revision,
			});
		}
		expect(
			await selected.transaction((tx) => tx.current("bob", "execution-a")),
		).toBeNull();
		expect(
			await selected.transaction((tx) => tx.current("bob", "execution-b")),
		).toBeNull();
		const producer = createConnectionInstallationAuthorizationV1({
			store: selected,
		});
		const started = await producer.execute({
			...request,
			command: "begin",
			executionId: "execution-a",
		});
		await expect(
			producer.execute({
				...request,
				userId: "bob",
				idempotencyKey: "cross-user",
				command: "confirm",
				authorizationId: started.authorizationId,
			}),
		).rejects.toThrow();
	} finally {
		await selected.close();
	}
});

it.each([
	"missing",
	"unknown",
	"changed Owner",
	"disabled Owner",
	"old association",
	"wrong Consumer",
	"changed policy",
])(
	"rejects installation from an unverified or obsolete registration: %s",
	async (reason) => {
		const binding = (await automaticBinding("agent-a"))(
			"alice",
			reason === "wrong Consumer" ? "other-agent-consumer" : undefined,
		);
		const selected = principalStore(
			{ "agent-a": { alice: binding } },
			reason === "changed policy"
				? { ...registrationPolicy, revision: "policy-2" }
				: registrationPolicy,
		);
		try {
			if (reason === "missing")
				await client`delete from platform.connection_consumer_registrations`;
			if (reason === "unknown")
				await client`update platform.connection_consumer_registrations set status='unknown', consumer_id=null, receipt=null, consumer_revision=null, association_revision=0, registered_at=null`;
			if (reason === "changed Owner")
				await client`delete from platform.agent_owners where agent_id='agent-a'`;
			if (reason === "disabled Owner")
				await client`insert into platform.platform_user_disables(user_id) values ('owner')`;
			if (reason === "old association")
				await client`update platform.connection_consumer_registrations set association_revision=2`;
			expect(
				await selected.transaction((tx) => tx.current("alice", "execution-a")),
			).toBeNull();
		} finally {
			await selected.close();
			await client`delete from platform.platform_user_disables where user_id='owner'`;
			await client`insert into platform.agent_owners(agent_id,owner_id,created_at) values ('agent-a','owner',now()) on conflict do nothing`;
		}
	},
);

it("does not finish an old installation after its durable Consumer association changed", async () => {
	const binding = (await automaticBinding("agent-a"))("alice");
	const selected = principalStore(
		{ "agent-a": { alice: binding } },
		registrationPolicy,
	);
	try {
		const producer = createConnectionInstallationAuthorizationV1({
			store: selected,
		});
		const started = await producer.execute({
			...request,
			command: "begin",
			executionId: "execution-a",
		});
		await client`update platform.connection_consumer_registrations set association_revision=2`;
		await expect(
			producer.execute({
				...request,
				idempotencyKey: "old-binding-confirm",
				command: "confirm",
				authorizationId: started.authorizationId,
			}),
		).rejects.toThrow();
	} finally {
		await selected.close();
	}
});

it("does not finish a static installation begun before an Owner manual association or after its disconnect", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const started = await producer.execute({
		...request,
		idempotencyKey: "static-begin-before-manual",
		command: "begin",
		executionId: "execution-a",
	});
	// Association (and any later disconnect) leaves the durable generation row.
	await client`insert into platform.connection_association_generations(agent_id,last_revision) values ('agent-a',1)`;
	try {
		await expect(
			producer.execute({
				...request,
				idempotencyKey: "static-confirm-after-manual",
				command: "confirm",
				authorizationId: started.authorizationId,
			}),
		).rejects.toThrow();
		await expect(
			producer.execute({
				...request,
				idempotencyKey: "static-begin-after-manual",
				command: "begin",
				executionId: "execution-a",
			}),
		).rejects.toThrow();
	} finally {
		await client`delete from platform.connection_association_generations`;
	}
});

it("does not fall back to a shared Consumer when an associated Agent's registration policy is removed", async () => {
	await automaticBinding("agent-a");
	expect(
		await store.transaction((tx) => tx.current("alice", "execution-a")),
	).toBeNull();
});

it("never serves a static or shared Consumer to a current or disconnected Owner manual association", async () => {
	expect(
		await store.transaction((tx) => tx.current("alice", "execution-a")),
	).not.toBeNull();
	// Disconnected: only the durable generation remains, and the static profile stays closed.
	await client`insert into platform.connection_association_generations(agent_id,last_revision) values ('agent-a',2)`;
	try {
		expect(
			await store.transaction((tx) => tx.current("alice", "execution-a")),
		).toBeNull();
	} finally {
		await client`delete from platform.connection_association_generations`;
	}
});

it.each(["shared", "per-Agent"])(
	"does not enable %s OAuth clients under the selected automatic registration source",
	(mode) => {
		expect(
			() =>
				new PostgresConnectionInstallationAuthorizationTransactionV1({
					databaseUrl: database.databaseUrl,
					directory: { resolveUser: async () => null },
					connectionConsumerRegistration: registrationPolicy,
					...(mode === "shared"
						? { configuration, profile, approval }
						: {
								bindingsByAgent: {
									"agent-a": { configuration, profile, approval },
								},
							}),
				}),
		).toThrow();
	},
);

it("never treats a static authorization as a Session installation just because the manual route is enabled", async () => {
	const producer = createConnectionInstallationAuthorizationV1({ store });
	const authorization = await producer.execute({
		...request,
		command: "begin",
		executionId: "execution-a",
	});
	await client`update platform.conversation_executions set status='completed' where execution_id='execution-a'`;
	const { consumerId: _consumer, ...access } = profile;
	const systemAccess = {
		...access,
		issuer: configuration.issuer,
		oauthCallbackUrl: configuration.callbackUrl,
	};
	const systemApproval = {
		...approval,
		configFingerprint: connectionSystemAccessFingerprintV1(systemAccess),
	};
	const mixed = new PostgresConnectionInstallationAuthorizationTransactionV1({
		databaseUrl: database.databaseUrl,
		profile,
		approval,
		configuration,
		directory: {
			resolveUser: async (userId) => ({
				schemaVersion: 1,
				userId,
				accountStatus: "active",
				organizationIds: ["eng"],
				authorizationRevision: "identity-r1",
			}),
		},
		manualInstallation: {
			systemAccess,
			approval: systemApproval,
			clientName: "Agent Infra",
			confirmedPrincipals: [],
			dynamic: {
				schemaVersion: 1,
				principalMapping: {
					schemaVersion: 1,
					kind: "consistency-exception-v1",
					policy: { ref: "consistency-exception-v1", revision: "r1" },
					notAfter: "2099-01-01T00:00:00Z",
					maximumPinnedPrincipals: 2,
					verificationWindowHours: 24,
					connectionRelease: "fixture-approved-release",
					systemAccessFingerprint: systemApproval.configFingerprint,
					approvalSource: systemApproval.source,
				},
				readbackContract: { ref: "connection-ep-1060-read", revision: "1" },
				publicationContract: {
					ref: "connection-mcp-publication",
					revision: "1",
				},
			},
		},
	});
	try {
		expect(
			await mixed.transaction((tx) =>
				tx.current("alice", "execution-a", authorization.authorizationId),
			),
		).toBeNull();
	} finally {
		await mixed.close();
	}
});
