import type {
	AgentManagementStateV1,
	ApplicationRevisionTransactionPortV1,
	ApplicationRevisionWritePlanV1,
	ReviseApplicationCommandV2,
} from "@agent-infra/platform-core";
import { createApplicationRevisionUseCaseV1 } from "@agent-infra/platform-core";
import { FakeAgentConfigurationAdmissionsV1 } from "@agent-infra/platform-core/testing";
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	agentConfigurationConformanceAdmissionsV1,
	agentConfigurationConformanceRecordV1,
} from "../../platform-core/src/agent-configuration.conformance.ts";
import {
	applicationRevisionStateV1,
	applicationRevisionTransactionConformance,
} from "../../platform-core/src/application-revision.conformance.ts";
import type { ApplicationRevisionReadStateV1 } from "../../platform-core/src/application-revision.ts";
import type {
	ApplicationRevisionFailurePoint,
	ApplicationRevisionFakeSnapshotV1,
} from "../../platform-core/src/fake-application-revision.ts";
import { agentAvailabilityTargetId } from "./agent-availability-target.ts";
import {
	decodeAgentConfigurationRecord,
	decodeVersionedAgentConfigurationRecord,
} from "./agent-configuration-record.ts";
import {
	ApplicationRevisionStoreError,
	PostgresApplicationRevisionTransactionV1,
} from "./application-revision.ts";
import { migratePlatformDatabase } from "./migrate.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";
import {
	type RelayKeyVersionBindingV1,
	replaceRelayKeyVersionInTransaction,
} from "./relay-key-versions.ts";
import { createSecretRecordFixtureResolver } from "./secret-record-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });

const occurredAt = new Date("2026-09-02T04:00:00.000Z");
const applicationId = "application_01";
const agentId = "agent_01";
const applicantId = "owner_01";

let adminClient: ReturnType<typeof postgres>;
let databaseUrl = "";
let testDatabase: PostgresTestDatabase | undefined;
const adapters: PostgresApplicationRevisionTransactionV1[] = [];

function managementState(
	status: "pending_approval" | "rejected" = "pending_approval",
	availability: AgentManagementStateV1["availability"] = [],
): AgentManagementStateV1 {
	return {
		schemaVersion: 1,
		applicationId,
		agentId,
		applicantId,
		status,
		revision: 3,
		approvalRevision: null,
		decisionReason: status === "rejected" ? "Insufficient detail" : null,
		serviceAvailability: null,
		desiredState: "stopped",
		workloadRevision: 0,
		fence: 0,
		ownerIds: [applicantId],
		availability,
		failureCode: null,
	};
}

function readState(
	status: "pending_approval" | "rejected" = "pending_approval",
	availability: AgentManagementStateV1["availability"] = [],
) {
	return {
		schemaVersion: 1 as const,
		application: {
			applicationId,
			agentId,
			applicantId,
			name: "Original Agent",
			description: "Original description",
		},
		management: managementState(status, availability),
		configuration: structuredClone(agentConfigurationConformanceRecordV1),
		authorizationRevision: "authorization_9",
	};
}

function actor(digest = "0".repeat(64)) {
	return {
		schemaVersion: 1 as const,
		applicationId,
		userId: applicantId,
		accountStatus: "active" as const,
		organizationIds: ["org_platform"],
		isAdministrator: false,
		rawRequestDigest: digest,
	};
}

function command(
	key = "application-revision-01",
	access = false,
): ReviseApplicationCommandV2 {
	return {
		schemaVersion: 2,
		idempotencyKey: key,
		requestId: "request_01",
		traceId: "trace_01",
		name: "Revised Agent",
		description: "Revised description",
		coOwnerIds: access ? ["owner_02"] : [],
		availability: access
			? [{ kind: "organization", organizationId: "org_platform" }]
			: [],
		source: { kind: "standard", templateId: "template_01" },
		modelConfiguration: {
			options: [
				{
					optionId: "model_primary",
					endpointId: "endpoint_01",
					modelId: "gpt-5",
					reasoningLevels: ["low", "medium"],
					replaceCredential: true,
				},
			],
			defaultOptionId: "model_primary",
			defaultReasoningLevel: "medium",
		},
		environment: [{ name: "LOG_LEVEL", value: "debug" }],
		secrets: [{ name: "BOT_TOKEN", replace: true }],
		channels: [
			{
				kind: "wecom_bot",
				enabled: true,
				bindingReference: "binding_01",
			},
		],
	};
}

/** 带 Agent 默认 Relay Key 的标准申请持久化为 V3：模型配置不含任何凭证（#2401）。 */
function keylessState(
	status: "pending_approval" | "rejected" = "rejected",
): ApplicationRevisionReadStateV1 {
	const base = readState(status);
	const model = base.configuration.modelConfiguration;
	if (!model) throw new Error("fixture model missing");
	return {
		...base,
		configuration: {
			...base.configuration,
			schemaVersion: 3,
			modelConfiguration: {
				...model,
				options: model.options.map(
					({ credential: _credential, ...option }) => option,
				),
			},
		},
	} as unknown as ApplicationRevisionReadStateV1;
}

/** V2 形态命令：不带 modelConfiguration，模型与默认 Key 保持不变。 */
function keylessCommand(
	key = "keyless-revision-01",
	access = false,
	environment = "debug",
): ReviseApplicationCommandV2 {
	return {
		schemaVersion: 2,
		idempotencyKey: key,
		requestId: "request_keyless",
		traceId: "trace_keyless",
		name: "Revised keyless Agent",
		description: "Revised keyless description",
		coOwnerIds: access ? ["owner_02"] : [],
		availability: access
			? [{ kind: "organization", organizationId: "org_platform" }]
			: [],
		source: { kind: "standard", templateId: "template_01" },
		environment: [{ name: "LOG_LEVEL", value: environment }],
		secrets: [],
		channels: [],
	};
}

function nameOnlyCommand(): ReviseApplicationCommandV2 {
	return {
		schemaVersion: 2,
		idempotencyKey: "application-name-only",
		requestId: "request_name_only",
		traceId: "trace_name_only",
		name: "Name only",
		description: "Original description",
		coOwnerIds: [],
		availability: [],
		source: { kind: "standard", templateId: "template_01" },
		modelConfiguration: {
			options: [
				{
					optionId: "model_primary",
					endpointId: "endpoint_01",
					modelId: "gpt-5",
					reasoningLevels: ["low"],
					replaceCredential: false,
				},
			],
			defaultOptionId: "model_primary",
			defaultReasoningLevel: "low",
		},
		environment: [{ name: "LOG_LEVEL", value: "info" }],
		secrets: [],
		channels: [],
	};
}

function admissions(
	state = managementState(),
	nextAuthorizationRevision = "authorization_10",
	stableConfiguration = false,
) {
	const accessAuthority = {
		state,
		actorContext: {
			schemaVersion: 1 as const,
			userId: applicantId,
			accountStatus: "active" as const,
			organizationIds: ["org_platform"],
			isAdministrator: false,
		},
		authorityContext: {
			schemaVersion: 1 as const,
			users: [
				{ userId: applicantId, accountStatus: "active" as const },
				{ userId: "owner_02", accountStatus: "active" as const },
			],
			organizationIds: ["org_platform"],
		},
	};
	return new FakeAgentConfigurationAdmissionsV1({
		...agentConfigurationConformanceAdmissionsV1,
		authorizations: [
			{
				agentId,
				actorId: applicantId,
				authorizationRevision: nextAuthorizationRevision,
				accessAuthority,
			},
		],
		...(stableConfiguration
			? {
					models: agentConfigurationConformanceAdmissionsV1.models.map(
						(model) => ({ ...model, catalogRevision: "catalog_3" }),
					),
					channelRevision: "channels_1",
				}
			: {}),
	});
}

function useCase(
	transaction: ApplicationRevisionTransactionPortV1,
	state = managementState(),
	nextAuthorizationRevision = "authorization_10",
	stableConfiguration = false,
) {
	const admission = admissions(
		state,
		nextAuthorizationRevision,
		stableConfiguration,
	);
	return createApplicationRevisionUseCaseV1(
		{
			transaction,
			authorizationAdmission: admission,
			imageAdmission: admission,
			modelAdmission: admission,
			secretAdmission: admission,
			channelAdmission: admission,
		},
		{ now: () => new Date(occurredAt) },
	);
}

function openAdapter() {
	const adapter = new PostgresApplicationRevisionTransactionV1({ databaseUrl });
	adapters.push(adapter);
	return adapter;
}

async function resetDatabase(): Promise<void> {
	await adminClient`truncate platform.audit_events, platform.outbox_items,
		platform.idempotency_records, platform.agent_management_history,
		platform.agent_availability, platform.agent_owners,
		platform.agent_configuration_revisions, platform.agent_applications,
		platform.agents cascade`;
}

async function seed(
	status: "pending_approval" | "rejected" = "pending_approval",
	availability: AgentManagementStateV1["availability"] = [],
): Promise<void> {
	await seedRevisionState(readState(status, availability));
}

async function seedRevisionState(
	state: ApplicationRevisionReadStateV1,
): Promise<void> {
	const configuration = state.configuration;
	const sourceReference =
		configuration.source.kind === "standard"
			? configuration.source.templateId
			: configuration.source.imageDigest;
	await adminClient`
		insert into platform.agents
			(id, current_configuration_revision, created_at, authorization_revision)
		values (${state.application.agentId}, ${configuration.revision},
			${occurredAt}, ${state.authorizationRevision})
	`;
	await adminClient`
		insert into platform.agent_applications
			(id, agent_id, applicant_id, name, description, status, trace_id,
			 request_id, submitted_at, management_revision, approval_revision,
			 decision_reason, service_availability, desired_state,
			 workload_revision, fence, failure_code)
		values (${state.application.applicationId}, ${state.application.agentId},
			${state.application.applicantId}, ${state.application.name},
			${state.application.description}, ${state.management.status},
			'trace_seed', 'request_seed', ${occurredAt},
			${state.management.revision}, ${state.management.approvalRevision},
			${state.management.decisionReason},
			${state.management.serviceAvailability}, ${state.management.desiredState},
			${state.management.workloadRevision}, ${state.management.fence},
			${state.management.failureCode})
	`;
	await adminClient`
		insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
		values (${state.application.agentId}, ${configuration.revision},
			${sourceReference}, ${occurredAt},
			${adminClient.json(configuration as never)})
	`;
	for (const ownerId of state.management.ownerIds) {
		await adminClient`
			insert into platform.agent_owners (agent_id, owner_id, created_at)
			values (${state.application.agentId}, ${ownerId}, ${occurredAt})
		`;
	}
	for (const target of state.management.availability) {
		await adminClient`
			insert into platform.agent_availability
				(agent_id, target_type, target_id)
			values (${state.application.agentId}, ${target.kind},
				${agentAvailabilityTargetId(target)})
		`;
	}
}

async function snapshot() {
	const [agent] = await adminClient`
		select current_configuration_revision, authorization_revision
		from platform.agents where id = ${agentId}
	`;
	const [application] = await adminClient`
		select name, description, status, management_revision, decision_reason,
			trace_id, request_id
		from platform.agent_applications where id = ${applicationId}
	`;
	const [configuration] = await adminClient`
		select configuration from platform.agent_configuration_revisions
		where agent_id = ${agentId}
			and revision = ${agent?.current_configuration_revision ?? 0}
	`;
	const [counts, owners, availability] = await Promise.all([
		adminClient`
			select
				(select count(*) from platform.agent_configuration_revisions) as configurations,
				(select count(*) from platform.agent_management_history) as history,
				(select count(*) from platform.idempotency_records) as idempotency,
				(select count(*) from platform.outbox_items) as outbox,
				(select count(*) from platform.audit_events) as audit
		`,
		adminClient`
			select owner_id from platform.agent_owners
			where agent_id = ${agentId} order by owner_id
		`,
		adminClient`
			select target_type, target_id from platform.agent_availability
			where agent_id = ${agentId} order by target_type, target_id
		`,
	]);
	return {
		application,
		currentConfigurationRevision: Number(agent?.current_configuration_revision),
		authorizationRevision: String(agent?.authorization_revision),
		configuration: configuration?.configuration
			? decodeVersionedAgentConfigurationRecord(configuration.configuration)
			: null,
		owners: owners.map(({ owner_id }) => String(owner_id)),
		availability: availability.map(({ target_type, target_id }) => ({
			targetType: String(target_type),
			targetId: String(target_id),
		})),
		counts: {
			configurations: Number(counts[0]?.configurations),
			history: Number(counts[0]?.history),
			idempotency: Number(counts[0]?.idempotency),
			outbox: Number(counts[0]?.outbox),
			audit: Number(counts[0]?.audit),
		},
	};
}

async function capturePlan(
	status: "pending_approval" | "rejected" = "pending_approval",
	access = false,
	availability: AgentManagementStateV1["availability"] = [],
): Promise<{
	readonly plan: ApplicationRevisionWritePlanV1;
	readonly attachments: Parameters<
		ApplicationRevisionTransactionPortV1["commit"]
	>[1];
}> {
	const state = readState(status, availability);
	let captured: ApplicationRevisionWritePlanV1 | undefined;
	let attachments: Parameters<
		ApplicationRevisionTransactionPortV1["commit"]
	>[1];
	const transaction: ApplicationRevisionTransactionPortV1 = {
		async read() {
			return { outcome: "ready", state: structuredClone(state) };
		},
		async commit(plan, nextAttachments) {
			captured = structuredClone(plan);
			attachments = structuredClone(nextAttachments);
			return { outcome: "conflict", reason: "stale_management" };
		},
	};
	await expect(
		useCase(transaction, state.management)
			.revise(
				command("capture-plan", access),
				actor(),
				createSecretRecordFixtureResolver(),
			)
			.catch((error: unknown) => {
				throw error;
			}),
	).rejects.toMatchObject({ code: "stale_revision" });
	if (!captured) throw new Error("Expected application revision plan");
	return { plan: captured, attachments };
}

async function createConformanceHarness(
	state: ApplicationRevisionReadStateV1 = applicationRevisionStateV1,
) {
	await resetDatabase();
	await seedRevisionState(state);
	const adapter = new PostgresApplicationRevisionTransactionV1({ databaseUrl });
	let lastPlan: ApplicationRevisionWritePlanV1 | null = null;
	let armed: { readonly point: string; readonly table: string } | undefined;
	let snapshotSequence = 0;
	const transaction: ApplicationRevisionTransactionPortV1 = {
		read: adapter.read.bind(adapter),
		async commit(plan) {
			try {
				const decision = await adapter.commit(plan);
				if (decision.outcome === "committed") {
					lastPlan = structuredClone(plan);
				}
				return decision;
			} finally {
				if (armed) {
					await disarmFailure(armed.point, armed.table);
					armed = undefined;
				}
			}
		},
	};
	return {
		transaction,
		async snapshot(): Promise<ApplicationRevisionFakeSnapshotV1> {
			snapshotSequence += 1;
			const decision = await adapter.read({
				schemaVersion: 1,
				applicationId: state.application.applicationId,
				actorId: state.application.applicantId,
				idempotencyKey: `conformance-snapshot-${snapshotSequence}`,
				requestDigest: "f".repeat(64),
			});
			if (decision.outcome !== "ready") {
				throw new Error("Expected readable application revision state");
			}
			const [counts, history] = await Promise.all([
				adminClient`
					select
						(select count(*) from platform.agent_management_history) as commit_count,
						(select count(*) from platform.idempotency_records) as idempotency_count,
						(select count(*) from platform.outbox_items) as outbox_count,
						(select count(*) from platform.audit_events) as audit_count
				`,
				adminClient`
					select from_status, to_status, revision
					from platform.agent_management_history
					where agent_id = ${state.application.agentId}
					order by revision
				`,
			]);
			return {
				state: decision.state,
				commitCount: Number(counts[0]?.commit_count),
				lastPlan,
				idempotencyCount: Number(counts[0]?.idempotency_count),
				history: history.map(({ from_status, to_status, revision }) => ({
					from: String(from_status) as "pending_approval" | "rejected",
					to: String(to_status) as "pending_approval",
					revision: Number(revision),
				})),
				outboxCount: Number(counts[0]?.outbox_count),
				auditCount: Number(counts[0]?.audit_count),
			};
		},
		async failNextBefore(point: ApplicationRevisionFailurePoint) {
			const targets: Record<
				ApplicationRevisionFailurePoint,
				readonly [string, "insert" | "update", string]
			> = {
				application: ["platform.agent_applications", "update", ""],
				configuration: ["platform.agent_configuration_revisions", "insert", ""],
				access: ["platform.agent_applications", "update", ""],
				authorization: ["platform.agents", "update", ""],
				management: ["platform.agent_applications", "update", ""],
				history: ["platform.agent_management_history", "insert", ""],
				idempotency: ["platform.idempotency_records", "insert", ""],
				outbox: ["platform.outbox_items", "insert", ""],
				audit: ["platform.audit_events", "insert", ""],
				commit: ["platform.audit_events", "insert", "deferred"],
			};
			const [table, operation, condition] = targets[point];
			const triggerPoint = `conformance_${point}`;
			await armFailure(triggerPoint, table, operation, condition);
			armed = { point: triggerPoint, table };
		},
		async advanceManagementRevision() {
			await adminClient`
				update platform.agent_applications
				set management_revision = management_revision + 1
				where id = ${state.application.applicationId}
			`;
		},
		async advanceConfigurationRevision() {
			const [current] = await adminClient`
				select a.current_configuration_revision, c.configuration,
					c.source_reference
				from platform.agents a
				join platform.agent_configuration_revisions c
					on c.agent_id = a.id
					and c.revision = a.current_configuration_revision
				where a.id = ${state.application.agentId}
			`;
			const configuration = decodeAgentConfigurationRecord(
				current?.configuration,
			);
			const revision = Number(current?.current_configuration_revision) + 1;
			await adminClient.begin(async (sql) => {
				await sql`
					insert into platform.agent_configuration_revisions
						(agent_id, revision, source_reference, created_at, configuration)
					values (${state.application.agentId}, ${revision},
						${String(current?.source_reference)}, ${occurredAt},
						${sql.json({ ...configuration, revision } as never)})
				`;
				await sql`
					update platform.agents
					set current_configuration_revision = ${revision}
					where id = ${state.application.agentId}
				`;
			});
		},
		async setAuthorizationRevision(revision: string) {
			await adminClient`
				update platform.agents set authorization_revision = ${revision}
				where id = ${state.application.agentId}
			`;
		},
		async close() {
			if (armed) await disarmFailure(armed.point, armed.table);
			await adapter.close();
		},
	};
}

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("application-revision");
	databaseUrl = testDatabase.databaseUrl;
	await migratePlatformDatabase({ databaseUrl });
	adminClient = postgres(databaseUrl, { max: 4 });
}, 120_000);

afterEach(async () => {
	await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

afterAll(async () => {
	await adminClient?.end();
	await testDatabase?.stop();
});

describe("PostgreSQL application revision transaction", () => {
	applicationRevisionTransactionConformance(createConformanceHarness);

	it("reads an application revision without UPDATE permission on immutable configuration revisions", async () => {
		await resetDatabase();
		await seed();
		await adminClient`create role application_revision_api login password 'controlled_revision_test'`;
		let adapter: PostgresApplicationRevisionTransactionV1 | undefined;
		try {
			await adminClient`grant usage on schema platform to application_revision_api`;
			await adminClient`grant select, update on platform.agents,
				platform.agent_applications to application_revision_api`;
			await adminClient`grant select, insert on platform.agent_configuration_revisions
				to application_revision_api`;
			await adminClient`grant select on platform.agent_owners,
				platform.agent_availability, platform.idempotency_records to application_revision_api`;
			const [permissions] = await adminClient`
				select has_table_privilege('application_revision_api',
					'platform.agent_configuration_revisions', 'SELECT') as can_read,
					has_table_privilege('application_revision_api',
						'platform.agent_configuration_revisions', 'INSERT') as can_append,
					has_table_privilege('application_revision_api',
						'platform.agent_configuration_revisions', 'UPDATE') as can_update
			`;
			expect(permissions).toEqual({
				can_read: true,
				can_append: true,
				can_update: false,
			});
			const restrictedUrl = new URL(databaseUrl);
			restrictedUrl.username = "application_revision_api";
			restrictedUrl.password = "controlled_revision_test";
			adapter = new PostgresApplicationRevisionTransactionV1({
				databaseUrl: restrictedUrl.toString(),
			});
			await expect(
				adapter.read({
					schemaVersion: 1,
					applicationId,
					actorId: applicantId,
					idempotencyKey: "restricted-revision-read",
					requestDigest: "0".repeat(64),
				}),
			).resolves.toMatchObject({
				outcome: "ready",
				state: { configuration: { agentId, revision: 7 } },
			});
		} finally {
			try {
				await adapter?.close();
			} finally {
				await adminClient`drop owned by application_revision_api`;
				await adminClient`drop role application_revision_api`;
			}
		}
	});

	it("atomically persists revision Secret ciphertext records", async () => {
		await resetDatabase();
		await seed("rejected");
		const adapter = openAdapter();
		const revision = useCase(adapter, managementState("rejected"));
		await revision.revise(
			command("revision-secret-sidecar"),
			actor(),
			createSecretRecordFixtureResolver(),
		);
		const records = await adminClient`
			select agent_id, secret_id, secret_version, configuration_revision,
				owner_id, lifecycle_state, record
			from platform.secret_records
			order by secret_id
		`;
		expect(records).toHaveLength(2);
		expect(records).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					agent_id: agentId,
					configuration_revision: "8",
					owner_id: applicantId,
					lifecycle_state: "pending",
				}),
			]),
		);
		expect(JSON.stringify(records)).not.toContain("fixture:");
	});

	it("returns only the applicant-scoped complete revision state", async () => {
		await resetDatabase();
		await seed();
		const adapter = openAdapter();
		await expect(
			adapter.read({
				schemaVersion: 1,
				applicationId,
				actorId: applicantId,
				idempotencyKey: "read-revision",
				requestDigest: "0".repeat(64),
			}),
		).resolves.toMatchObject({
			outcome: "ready",
			state: {
				application: { applicationId, agentId, applicantId },
				management: { status: "pending_approval", revision: 3 },
				configuration: { agentId, revision: 7 },
				authorizationRevision: "authorization_9",
			},
		});
		await expect(
			adapter.read({
				schemaVersion: 1,
				applicationId,
				actorId: "user_other",
				idempotencyKey: "read-cross-user",
				requestDigest: "0".repeat(64),
			}),
		).resolves.toEqual({ outcome: "unavailable" });
		await expect(
			adapter.read({
				schemaVersion: 1,
				applicationId: "application_missing",
				actorId: applicantId,
				idempotencyKey: "read-missing",
				requestDigest: "0".repeat(64),
			}),
		).resolves.toEqual({ outcome: "unavailable" });
	});

	it("atomically revises content, configuration, access, management, and bounded effects", async () => {
		await resetDatabase();
		await seed("rejected");
		const state = managementState("rejected");
		const adapter = openAdapter();
		const revision = useCase(adapter, state);
		const input = command("revise-rejected", true);
		const first = await revision.revise(
			input,
			actor(),
			createSecretRecordFixtureResolver(),
		);
		expect(first).toEqual({
			schemaVersion: 1,
			applicationId,
			agentId,
			status: "pending_approval",
			managementRevision: 4,
			configurationRevision: 8,
		});
		await expect(revision.revise(input, actor())).resolves.toEqual(first);
		const stored = await snapshot();
		expect(stored).toMatchObject({
			application: {
				name: "Revised Agent",
				description: "Revised description",
				status: "pending_approval",
				management_revision: "4",
				decision_reason: null,
				trace_id: "trace_01",
				request_id: "request_01",
			},
			currentConfigurationRevision: 8,
			authorizationRevision: "authorization_10",
			owners: [applicantId, "owner_02"],
			availability: [{ targetType: "organization", targetId: "org_platform" }],
			counts: {
				configurations: 2,
				history: 1,
				idempotency: 1,
				outbox: 2,
				audit: 2,
			},
		});
		expect(stored.configuration).toMatchObject({
			revision: 8,
			environment: [{ name: "LOG_LEVEL", value: "debug" }],
			secrets: [{ name: "BOT_TOKEN", isSet: true, version: 3 }],
		});
		const effects = await adminClient`
			select 'outbox' as kind, operation as value from platform.outbox_items
			union all
			select 'audit', action from platform.audit_events
			order by kind, value
		`;
		expect(effects).toEqual([
			expect.objectContaining({
				kind: "audit",
				value: "agent.application.resubmitted",
			}),
			expect.objectContaining({
				kind: "audit",
				value: "agent.configuration.revised",
			}),
			expect.objectContaining({
				kind: "outbox",
				value: "agent.application.revised.v1",
			}),
			expect.objectContaining({
				kind: "outbox",
				value: "agent.configuration.revised.v1",
			}),
		]);
	});

	it("commits a name-only revision without inventing a configuration revision", async () => {
		await resetDatabase();
		await seed();
		const state = managementState();
		const adapter = openAdapter();
		await expect(
			useCase(adapter, state, "authorization_9", true).revise(
				nameOnlyCommand(),
				actor(),
			),
		).resolves.toMatchObject({
			managementRevision: 4,
			configurationRevision: 7,
		});
		expect(await snapshot()).toMatchObject({
			application: { name: "Name only", management_revision: "4" },
			currentConfigurationRevision: 7,
			authorizationRevision: "authorization_9",
			counts: {
				configurations: 1,
				history: 1,
				idempotency: 1,
				outbox: 1,
				audit: 1,
			},
		});
	});

	describe("keyless (V3) applications (#2401)", () => {
		it("reads the complete state of a keyless application", async () => {
			await resetDatabase();
			await seedRevisionState(keylessState());
			await expect(
				openAdapter().read({
					schemaVersion: 1,
					applicationId,
					actorId: applicantId,
					idempotencyKey: "read-keyless",
					requestDigest: "0".repeat(64),
				}),
			).resolves.toMatchObject({
				outcome: "ready",
				state: { configuration: { schemaVersion: 3, agentId, revision: 7 } },
			});
			await expect(
				openAdapter().read({
					schemaVersion: 1,
					applicationId,
					actorId: "user_other",
					idempotencyKey: "read-keyless-cross-user",
					requestDigest: "0".repeat(64),
				}),
			).resolves.toEqual({ outcome: "unavailable" });
		});

		it("resubmits a rejected keyless application with a configuration revision and keeps it keyless", async () => {
			await resetDatabase();
			await seedRevisionState(keylessState());
			const before = await snapshot();
			const revision = useCase(openAdapter(), managementState("rejected"));
			const first = await revision.revise(
				keylessCommand("keyless-01", true),
				actor(),
			);
			expect(first).toEqual({
				schemaVersion: 1,
				applicationId,
				agentId,
				status: "pending_approval",
				managementRevision: 4,
				configurationRevision: 8,
			});
			await expect(
				revision.revise(keylessCommand("keyless-01", true), actor()),
			).resolves.toEqual(first);
			const stored = await snapshot();
			expect(stored).toMatchObject({
				application: {
					name: "Revised keyless Agent",
					status: "pending_approval",
					management_revision: "4",
					decision_reason: null,
				},
				currentConfigurationRevision: 8,
				owners: [applicantId, "owner_02"],
				availability: [
					{ targetType: "organization", targetId: "org_platform" },
				],
				counts: {
					configurations: 2,
					history: 1,
					idempotency: 1,
					outbox: 2,
					audit: 2,
				},
			});
			// 仍是无凭证的 V3，模型配置原样保留，没有降级成 V2。
			expect(stored.configuration).toMatchObject({
				schemaVersion: 3,
				revision: 8,
				environment: [{ name: "LOG_LEVEL", value: "debug" }],
				modelConfiguration: before.configuration?.modelConfiguration,
			});
			const [row] = await adminClient`
				select configuration from platform.agent_configuration_revisions
				where agent_id = ${agentId} and revision = 8
			`;
			expect(JSON.stringify(row?.configuration)).not.toContain("credential");
		});

		it("commits a name-only keyless revision without a configuration revision", async () => {
			await resetDatabase();
			await seedRevisionState(keylessState("pending_approval"));
			await expect(
				useCase(
					openAdapter(),
					managementState(),
					"authorization_9",
					true,
				).revise(
					{
						...keylessCommand("keyless-name-only", false, "info"),
						description: "Original description",
					},
					actor(),
				),
			).resolves.toMatchObject({
				managementRevision: 4,
				configurationRevision: 7,
			});
			expect(await snapshot()).toMatchObject({
				application: {
					name: "Revised keyless Agent",
					management_revision: "4",
				},
				currentConfigurationRevision: 7,
				configuration: { schemaVersion: 3, revision: 7 },
				counts: {
					configurations: 1,
					history: 1,
					idempotency: 1,
					outbox: 1,
					audit: 1,
				},
			});
		});

		it("refuses to rewrite the configuration version at the commit boundary", async () => {
			// 降级：V3 基线上提交由 V2 状态捕获的计划。
			const v2Plan = await capturePlan("rejected");
			await resetDatabase();
			await seedRevisionState(keylessState());
			await expect(
				openAdapter().commit(structuredClone(v2Plan.plan), v2Plan.attachments),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await snapshot()).toMatchObject({
				currentConfigurationRevision: 7,
				configuration: { schemaVersion: 3 },
				counts: { configurations: 1, history: 0, idempotency: 0 },
			});
			// 悄悄升级：V2 基线上提交由 V3 状态捕获的、不替换 Key 的计划。
			let v3Plan: ApplicationRevisionWritePlanV1 | undefined;
			await useCase(
				{
					async read() {
						return { outcome: "ready", state: keylessState() };
					},
					async commit(plan) {
						v3Plan = structuredClone(plan);
						return { outcome: "conflict", reason: "stale_management" };
					},
				},
				managementState("rejected"),
			)
				.revise(keylessCommand("keyless-capture"), actor())
				.catch(() => undefined);
			if (!v3Plan) throw new Error("Expected a keyless revision plan");
			await resetDatabase();
			await seed("rejected");
			await expect(openAdapter().commit(v3Plan)).rejects.toMatchObject({
				code: "unavailable",
			});
			expect(await snapshot()).toMatchObject({
				currentConfigurationRevision: 7,
				configuration: { schemaVersion: 2 },
				counts: { configurations: 1, history: 0, idempotency: 0 },
			});
		});

		it("refuses to change the model set of a keyless application and persists nothing", async () => {
			await resetDatabase();
			await seedRevisionState(keylessState());
			const before = await snapshot();
			await expect(
				useCase(openAdapter(), managementState("rejected")).revise(
					command("keyless-model-change"),
					actor(),
					createSecretRecordFixtureResolver(),
				),
			).rejects.toMatchObject({ code: "not_admitted" });
			expect(await snapshot()).toEqual(before);
		});
	});

	describe("keyless (V3) applications resubmit with a new Key and model set (#2421)", () => {
		const plaintextKey = "SYNTHETIC_REVISION_KEY_00001";
		const requested = {
			options: [
				{
					optionId: "model_primary",
					endpointId: "endpoint_01",
					modelId: "gpt-5",
					reasoningLevels: ["low"],
				},
				{
					optionId: "model_second",
					endpointId: "endpoint_01",
					modelId: "gpt-5-mini",
					reasoningLevels: ["low"],
				},
			],
			defaultOptionId: "model_second",
			defaultReasoningLevel: "low",
		};
		/** 形状有效的 Key 密文替身：Store 只校验结构与绑定，不涉及真实加解密。 */
		function ciphertext(binding: RelayKeyVersionBindingV1) {
			return {
				schemaVersion: 1,
				...binding,
				crypto: {
					schemaVersion: 1,
					algorithmVersion: "aes-256-gcm:v1",
					wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
					wrappingKeyVersion: "wrapping-key-1",
					aadVersion: "relay-key-aad:v1",
					dekFingerprint: "a".repeat(64),
					nonce: Buffer.alloc(12).toString("base64"),
					ciphertext: Buffer.alloc(16).toString("base64"),
					authenticationTag: Buffer.alloc(16).toString("base64"),
					wrappedDek: Buffer.alloc(384).toString("base64"),
				},
			};
		}
		const encrypted: string[] = [];
		function keyedUseCase(transaction: ApplicationRevisionTransactionPortV1) {
			const admission = admissions(managementState("rejected"));
			return createApplicationRevisionUseCaseV1(
				{
					transaction,
					authorizationAdmission: admission,
					imageAdmission: admission,
					modelAdmission: admission,
					secretAdmission: admission,
					channelAdmission: admission,
					keylessModelAdmission: {
						admitModels: async ({ requested: selection }) =>
							({ catalogRevision: "catalog_3", ...selection }) as never,
					},
					defaultRelayKey: {
						confirmUsage: async () => "authorized",
						currentIdentity: async () => ({
							userId: applicantId,
							accountStatus: "active",
							authorizationRevision: "authorization_10",
						}),
						candidates: async () =>
							["gpt-5", "gpt-5-mini"].map((modelId) => ({
								endpointId: "endpoint_01",
								modelId,
								reasoningLevels: ["low"],
							})),
						verify: async () => {},
						encrypt: (binding, keyValue) => {
							encrypted.push(keyValue);
							return ciphertext(binding as RelayKeyVersionBindingV1);
						},
					},
				},
				{ now: () => new Date(occurredAt) },
			);
		}
		const keyedCommand = (
			key = "keyed-revision-01",
			overrides: Record<string, unknown> = {},
		) =>
			({
				schemaVersion: 3,
				idempotencyKey: key,
				requestId: "request_keyed",
				traceId: "trace_keyed",
				name: "Re-keyed Agent",
				description: "Resubmitted with a new Key",
				coOwnerIds: [],
				availability: [],
				source: { kind: "standard", templateId: "template_01" },
				environment: [{ name: "LOG_LEVEL", value: "info" }],
				secrets: [],
				channels: [],
				defaultRelayKey: plaintextKey,
				expectedConfigurationRevision: 7,
				expectedKeyVersion: 1,
				modelConfiguration: requested,
				...overrides,
			}) as never;
		async function seedKeyed() {
			await resetDatabase();
			await adminClient`delete from platform.relay_key_versions`;
			await adminClient`delete from platform.relay_key_subjects`;
			encrypted.length = 0;
			await seedRevisionState(keylessState());
			await adminClient.begin((sql) =>
				replaceRelayKeyVersionInTransaction(sql, {
					purpose: "agent-default",
					subjectId: agentId,
					expectedCurrentVersion: null,
					encrypt: ciphertext,
				}),
			);
		}
		async function keyVersions() {
			const rows = await adminClient<{ key_version: string }[]>`
				select key_version from platform.relay_key_versions
				where purpose = 'agent-default' and subject_id = ${agentId}
				order by key_version
			`;
			return rows.map((row) => Number(row.key_version));
		}

		it("resubmits a rejected application with the new Key, model set and revision in one transaction", async () => {
			await seedKeyed();
			const revision = keyedUseCase(openAdapter());
			const first = await revision.revise(keyedCommand(), actor());
			expect(first).toEqual({
				schemaVersion: 1,
				applicationId,
				agentId,
				status: "pending_approval",
				managementRevision: 4,
				configurationRevision: 8,
			});
			const stored = await snapshot();
			expect(stored).toMatchObject({
				application: {
					name: "Re-keyed Agent",
					status: "pending_approval",
					decision_reason: null,
				},
				currentConfigurationRevision: 8,
				configuration: {
					schemaVersion: 3,
					revision: 8,
					modelConfiguration: { defaultOptionId: "model_second" },
				},
			});
			expect(JSON.stringify(stored.configuration)).not.toContain("credential");
			expect(await keyVersions()).toEqual([1, 2]);
			const [audit] = await adminClient<{ details: unknown }[]>`
				select details from platform.audit_events
				where action = 'relay_key.agent_default.replace'
			`;
			expect(audit?.details).toEqual({
				schemaVersion: 1,
				previousVersion: 1,
				keyVersion: 2,
				configurationRevision: 8,
			});
			// Key 明文只交给加密端口，不出现在任何业务表。
			expect(encrypted).toEqual([plaintextKey]);
			for (const table of [
				"audit_events",
				"idempotency_records",
				"outbox_items",
				"agent_configuration_revisions",
				"agent_applications",
			]) {
				const rows = await adminClient.unsafe(
					`select * from platform.${table}`,
				);
				expect(JSON.stringify(rows)).not.toContain(plaintextKey);
			}
			// 同一幂等键重放不再写 Key。
			await expect(
				keyedUseCase(openAdapter()).revise(keyedCommand(), actor()),
			).resolves.toEqual(first);
			expect(await keyVersions()).toEqual([1, 2]);
			expect(encrypted).toHaveLength(1);
		});

		it("returns a Key version conflict distinct from a stale configuration and leaves the application rejected", async () => {
			await seedKeyed();
			await adminClient.begin((sql) =>
				replaceRelayKeyVersionInTransaction(sql, {
					purpose: "agent-default",
					subjectId: agentId,
					expectedCurrentVersion: 1,
					encrypt: ciphertext,
				}),
			);
			const before = await snapshot();
			await expect(
				keyedUseCase(openAdapter()).revise(keyedCommand(), actor()),
			).rejects.toMatchObject({ code: "key_version_conflict" });
			expect(await snapshot()).toEqual(before);
			expect(await keyVersions()).toEqual([1, 2]);
			expect(encrypted).toHaveLength(0);
			// 调用方看到的配置修订已过期：另一类冲突，同样不写入。
			await expect(
				keyedUseCase(openAdapter()).revise(
					keyedCommand("keyed-stale", { expectedConfigurationRevision: 6 }),
					actor(),
				),
			).rejects.toMatchObject({ code: "stale_revision" });
			expect(await snapshot()).toEqual(before);
		});

		it("refuses a revision from someone who is not the applicant and never encrypts the Key", async () => {
			await seedKeyed();
			const before = await snapshot();
			await expect(
				keyedUseCase(openAdapter()).revise(keyedCommand("keyed-intruder"), {
					...actor(),
					userId: "intruder_01",
				}),
			).rejects.toMatchObject({ code: "not_authorized" });
			expect(await snapshot()).toEqual(before);
			expect(await keyVersions()).toEqual([1]);
			expect(encrypted).toHaveLength(0);
		});

		it("rolls the Key version back with every other write when the transaction fails late", async () => {
			await seedKeyed();
			const before = await snapshot();
			await armFailure("key_outbox", "platform.outbox_items", "insert", "");
			try {
				await expect(
					keyedUseCase(openAdapter()).revise(keyedCommand(), actor()),
				).rejects.toMatchObject({ code: "persistence_failed" });
			} finally {
				await disarmFailure("key_outbox", "platform.outbox_items");
			}
			expect(await snapshot()).toEqual(before);
			expect(await keyVersions()).toEqual([1]);
			await keyedUseCase(openAdapter()).revise(keyedCommand(), actor());
			expect(await keyVersions()).toEqual([1, 2]);
		});

		it("rejects a Key attachment on plans that do not replace the Key", async () => {
			// 带配置变更但不替换 Key 的计划，以及完全没有配置变更的计划。
			const nameOnly = async () => {
				let captured: ApplicationRevisionWritePlanV1 | undefined;
				const state = readState("rejected");
				await expect(
					useCase(
						{
							async read() {
								return { outcome: "ready", state: structuredClone(state) };
							},
							async commit(plan) {
								captured = structuredClone(plan);
								return { outcome: "conflict", reason: "stale_management" };
							},
						},
						state.management,
					).revise(nameOnlyCommand(), actor()),
				).rejects.toMatchObject({ code: "stale_revision" });
				if (!captured) throw new Error("Expected application revision plan");
				return captured;
			};
			await resetDatabase();
			await adminClient`delete from platform.relay_key_versions`;
			await adminClient`delete from platform.relay_key_subjects`;
			await seed("rejected");
			const before = await snapshot();
			const attachment = { expectedVersion: null, encrypt: ciphertext };
			for (const plan of [
				(await capturePlan("rejected")).plan,
				await nameOnly(),
			])
				await expect(
					openAdapter().commit(plan, undefined, attachment),
				).rejects.toBeInstanceOf(ApplicationRevisionStoreError);
			expect(await snapshot()).toEqual(before);
			expect(await keyVersions()).toEqual([]);
		});
	});

	it("serializes exact and competing concurrent revisions", async () => {
		await resetDatabase();
		await seed();
		const { plan, attachments } = await capturePlan();
		const first = openAdapter();
		const second = openAdapter();
		const exact = await Promise.all([
			first.commit(structuredClone(plan), structuredClone(attachments)),
			second.commit(structuredClone(plan), structuredClone(attachments)),
		]);
		expect(exact.map(({ outcome }) => outcome).sort()).toEqual([
			"committed",
			"replayed",
		]);
		expect((await snapshot()).counts).toEqual({
			configurations: 2,
			history: 1,
			idempotency: 1,
			outbox: 2,
			audit: 2,
		});

		await resetDatabase();
		await seed();
		const competing: ApplicationRevisionWritePlanV1 = {
			...structuredClone(plan),
			idempotency: {
				key: "competing-revision",
				requestDigest: "1".repeat(64),
			},
			management: {
				...structuredClone(plan.management),
				idempotency: {
					...structuredClone(plan.management.idempotency),
					key: "competing-revision",
				},
			},
			configuration: plan.configuration
				? {
						...structuredClone(plan.configuration),
						idempotency: {
							...structuredClone(plan.configuration.idempotency),
							key: "competing-revision",
						},
					}
				: null,
		};
		const outcomes = await Promise.all([
			first.commit(structuredClone(plan), structuredClone(attachments)),
			second.commit(competing, structuredClone(attachments)),
		]);
		expect(outcomes.map(({ outcome }) => outcome).sort()).toEqual([
			"committed",
			"conflict",
		]);
		expect((await snapshot()).counts.idempotency).toBe(1);
	});

	it("snapshots hostile plans without invoking accessors and persists nothing", async () => {
		await resetDatabase();
		await seed();
		const { plan, attachments } = await capturePlan();
		const hostile = structuredClone(plan);
		let reads = 0;
		Object.defineProperty(hostile.application, "name", {
			enumerable: true,
			get() {
				reads += 1;
				return "Hostile";
			},
		});
		const adapter = openAdapter();
		await expect(
			adapter.commit(hostile, structuredClone(attachments)),
		).rejects.toMatchObject({
			name: "ApplicationRevisionStoreError",
			code: "unavailable",
		});
		expect(reads).toBe(0);
		const malformed = {
			...structuredClone(plan),
			configuration: plan.configuration
				? {
						...structuredClone(plan.configuration),
						outboxIntent: {
							...structuredClone(plan.configuration.outboxIntent),
							payload: {
								...structuredClone(plan.configuration.outboxIntent?.payload),
								plaintext: "database-secret",
							},
						},
					}
				: null,
		} as ApplicationRevisionWritePlanV1;
		await expect(
			adapter.commit(malformed, structuredClone(attachments)),
		).rejects.toMatchObject({
			name: "ApplicationRevisionStoreError",
			code: "unavailable",
		});
		expect((await snapshot()).counts).toEqual({
			configurations: 1,
			history: 0,
			idempotency: 0,
			outbox: 0,
			audit: 0,
		});
	});

	it("rolls back every combined write and the deferred commit boundary", async () => {
		const oldAvailability = [
			{ kind: "user" as const, userId: "user_previous" },
		];
		const { plan, attachments } = await capturePlan(
			"pending_approval",
			true,
			oldAvailability,
		);
		const points = [
			["configuration", "platform.agent_configuration_revisions", "insert", ""],
			["authorization", "platform.agents", "update", ""],
			["application", "platform.agent_applications", "update", ""],
			["owners_delete", "platform.agent_owners", "delete", ""],
			["owners", "platform.agent_owners", "insert", ""],
			["availability_delete", "platform.agent_availability", "delete", ""],
			["availability", "platform.agent_availability", "insert", ""],
			["history", "platform.agent_management_history", "insert", ""],
			["idempotency", "platform.idempotency_records", "insert", ""],
			[
				"configuration_outbox",
				"platform.outbox_items",
				"insert",
				"new.operation = 'agent.configuration.revised.v1'",
			],
			[
				"configuration_audit",
				"platform.audit_events",
				"insert",
				"new.action = 'agent.configuration.revised'",
			],
			[
				"application_outbox",
				"platform.outbox_items",
				"insert",
				"new.operation = 'agent.application.revised.v1'",
			],
			[
				"application_audit",
				"platform.audit_events",
				"insert",
				"new.action = 'agent.application.updated'",
			],
			["commit", "platform.audit_events", "insert", "deferred"],
		] as const;
		for (const [point, table, operation, condition] of points) {
			await resetDatabase();
			await seed("pending_approval", oldAvailability);
			await armFailure(point, table, operation, condition);
			try {
				await expect(
					openAdapter().commit(plan, structuredClone(attachments)),
				).rejects.toEqual(
					expect.objectContaining({
						name: "ApplicationRevisionStoreError",
						code: "unavailable",
					}),
				);
			} finally {
				await disarmFailure(point, table);
			}
			expect(await snapshot()).toMatchObject({
				application: {
					name: "Original Agent",
					status: "pending_approval",
					management_revision: "3",
				},
				currentConfigurationRevision: 7,
				authorizationRevision: "authorization_9",
				owners: [applicantId],
				availability: [{ targetType: "user", targetId: "user_previous" }],
				counts: {
					configurations: 1,
					history: 0,
					idempotency: 0,
					outbox: 0,
					audit: 0,
				},
			});
		}
	});

	it("contains PostgreSQL and credential details in one stable Store error", async () => {
		const adapter = new PostgresApplicationRevisionTransactionV1({
			databaseUrl:
				"postgres://platform_user:database-secret@127.0.0.1:1/platform",
		});
		let failure: unknown;
		try {
			await adapter.read({
				schemaVersion: 1,
				applicationId,
				actorId: applicantId,
				idempotencyKey: "unavailable-read",
				requestDigest: "0".repeat(64),
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toEqual(new ApplicationRevisionStoreError());
		expect(String(failure)).not.toMatch(
			/database-secret|127\.0\.0\.1|select|sql/i,
		);
		await adapter.close().catch(() => {});
	});
});

async function armFailure(
	point: string,
	table: string,
	operation: "delete" | "insert" | "update",
	condition: string,
): Promise<void> {
	const functionName = `platform.application_revision_fail_${point}`;
	const triggerName = `application_revision_fail_${point}`;
	await adminClient.unsafe(`
		create function ${functionName}() returns trigger language plpgsql as $$
		begin
			raise exception 'injected application revision failure';
		end
		$$
	`);
	if (condition === "deferred") {
		await adminClient.unsafe(`
			create constraint trigger ${triggerName} after ${operation} on ${table}
			deferrable initially deferred for each row
			execute function ${functionName}()
		`);
		return;
	}
	await adminClient.unsafe(`
		create trigger ${triggerName} before ${operation} on ${table}
		for each row ${condition ? `when (${condition})` : ""}
		execute function ${functionName}()
	`);
}

async function disarmFailure(point: string, table: string): Promise<void> {
	await adminClient.unsafe(
		`drop trigger if exists application_revision_fail_${point} on ${table}`,
	);
	await adminClient.unsafe(
		`drop function if exists platform.application_revision_fail_${point}()`,
	);
}
