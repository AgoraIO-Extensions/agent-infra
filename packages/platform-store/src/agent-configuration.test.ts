import { createHash } from "node:crypto";
import { validatePlatformSecretRecordV1 } from "@agent-infra/contracts/workload";
import type {
	AgentConfigurationAccessAuthorityV1,
	AgentConfigurationRecordV2,
	AgentConfigurationTransactionPortV1,
	AgentConfigurationUseCaseDependenciesV1,
	AgentConfigurationWritePlanV1,
	AgentManagementStateV1,
	WorkloadReconciliationStateV1,
	WorkloadRuntimePortV1,
} from "@agent-infra/platform-core";
import {
	createAgentConfigurationUseCaseV1,
	createAgentManagementV1,
	createWorkloadReconciliationV1,
	immutableSecretNameV1,
} from "@agent-infra/platform-core";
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

import { workloadDesiredFixture } from "../../../apps/platform-worker/src/kubernetes.fixture.js";
import {
	agentConfigurationConformanceAdmissionsV1,
	agentConfigurationConformanceRecordV1,
	agentConfigurationCustomImageUpgradeConformance,
	agentConfigurationUseCaseConformance,
} from "../../platform-core/src/agent-configuration.conformance.ts";
import {
	AgentConfigurationStoreError,
	PostgresAgentConfigurationQueryV1,
	PostgresAgentConfigurationTransactionV1,
} from "./agent-configuration.ts";
import {
	decodeAgentConfigurationRecord,
	decodeVersionedAgentConfigurationRecord,
} from "./agent-configuration-record.ts";
import { PostgresAgentManagementTransactionV1 } from "./agent-management.ts";
import { migratePlatformDatabase } from "./migrate.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";
import {
	type RelayKeyVersionBindingV1,
	replaceRelayKeyVersionInTransaction,
} from "./relay-key-versions.ts";
import {
	createSecretRecordFixtureResolver,
	materializeSecretRecordFixtureAttachments,
} from "./secret-record-fixture.ts";

import { openPostgresWorkloadReconciliationStoreV1 } from "./workload-reconciliation.ts";

vi.setConfig({ testTimeout: 30_000 });

const occurredAt = new Date("2026-08-31T04:00:00.000Z");
const actor = {
	schemaVersion: 1 as const,
	actorId: "owner_01",
	rawRequestDigest: "0".repeat(64),
};
const accessState: AgentManagementStateV1 = {
	schemaVersion: 1,
	applicationId: "application_01",
	agentId: "agent_01",
	applicantId: "owner_01",
	status: "available",
	revision: 11,
	approvalRevision: 1,
	decisionReason: null,
	serviceAvailability: "ready",
	desiredState: "running",
	workloadRevision: 1,
	fence: 1,
	ownerIds: ["owner_01"],
	availability: [],
	failureCode: null,
};
const accessAuthority: AgentConfigurationAccessAuthorityV1 = {
	state: accessState,
	actorContext: {
		schemaVersion: 1,
		userId: "owner_01",
		accountStatus: "active",
		organizationIds: ["org_platform"],
		isAdministrator: false,
	},
	authorityContext: {
		schemaVersion: 1,
		users: [
			{ userId: "owner_01", accountStatus: "active" },
			{ userId: "owner_02", accountStatus: "active" },
		],
		organizationIds: ["org_platform"],
	},
};

let adminClient: ReturnType<typeof postgres>;
let databaseUrl = "";
let testDatabase: PostgresTestDatabase | undefined;
const adapters: { close(): Promise<void> }[] = [];

function admissions(
	withAccess = false,
	authorizationRevision = "authorization_9",
) {
	return new FakeAgentConfigurationAdmissionsV1({
		...agentConfigurationConformanceAdmissionsV1,
		authorizations: [
			{
				agentId: "agent_01",
				actorId: "owner_01",
				authorizationRevision,
				...(withAccess ? { accessAuthority } : {}),
			},
		],
	});
}

function dependencies(
	transaction: AgentConfigurationTransactionPortV1,
	withAccess = false,
	authorizationRevision = "authorization_9",
): AgentConfigurationUseCaseDependenciesV1 {
	const admission = admissions(withAccess, authorizationRevision);
	return {
		transaction,
		authorizationAdmission: admission,
		imageAdmission: admission,
		modelAdmission: admission,
		secretAdmission: admission,
		channelAdmission: admission,
	};
}

function useCase(
	transaction: AgentConfigurationTransactionPortV1,
	withAccess = false,
	authorizationRevision = "authorization_9",
) {
	return createAgentConfigurationUseCaseV1(
		dependencies(transaction, withAccess, authorizationRevision),
		{ now: () => new Date(occurredAt) },
	);
}

async function clearDatabase() {
	await adminClient`truncate platform.audit_events, platform.outbox_items,
		platform.idempotency_records, platform.agent_management_history,
		platform.agent_availability, platform.agent_owners,
		platform.agent_configuration_revisions, platform.agent_applications,
		platform.agents cascade`;
}

async function seed(
	agentId = "agent_01",
	record = agentConfigurationConformanceRecordV1,
) {
	const configuration = { ...structuredClone(record), agentId };
	const sourceReference =
		configuration.source.kind === "standard"
			? configuration.source.templateId
			: configuration.source.imageDigest;
	await adminClient`
		insert into platform.agents
			(id, current_configuration_revision, created_at, authorization_revision)
		values (${agentId}, 7, ${occurredAt}, 'authorization_9')
	`;
	await adminClient`
		insert into platform.agent_applications
			(id, agent_id, applicant_id, name, description, status, trace_id,
			 request_id, submitted_at, management_revision, approval_revision,
			 service_availability, desired_state, workload_revision, fence)
		values (${`application_${agentId}`}, ${agentId}, 'owner_01', 'Agent',
			'Agent description', 'available', 'trace_seed', 'request_seed',
			${occurredAt}, 11, 1, 'ready', 'running', 1, 1)
	`;
	await adminClient`
		insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
		values (${agentId}, 7, ${sourceReference}, ${occurredAt},
			${adminClient.json(configuration as never)})
	`;
	await adminClient`
		insert into platform.agent_owners (agent_id, owner_id, created_at)
		values (${agentId}, 'owner_01', ${occurredAt})
	`;
}

async function waitForBlockedQuery(includes: readonly string[]): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const rows = await adminClient<{ query: string }[]>`
			select query from pg_stat_activity
			where datname = current_database() and wait_event_type = 'Lock'
		`;
		if (
			rows.some(({ query }) =>
				includes.every((fragment) => query.toLowerCase().includes(fragment)),
			)
		) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(
		`Timed out waiting for blocked query: ${includes.join(", ")}`,
	);
}

async function rawSnapshot() {
	const [agent] = await adminClient`
		select current_configuration_revision, authorization_revision
		from platform.agents where id = 'agent_01'
	`;
	const [application] = await adminClient`
		select management_revision from platform.agent_applications
		where agent_id = 'agent_01'
	`;
	const [current] = await adminClient`
		select configuration from platform.agent_configuration_revisions
		where agent_id = 'agent_01'
			and revision = ${agent?.current_configuration_revision ?? 0}
	`;
	const [counts] = await adminClient`
		select
			(select count(*) from platform.agent_configuration_revisions
				where agent_id = 'agent_01') as configuration_count,
			(select count(*) from platform.idempotency_records) as idempotency_count,
			(select count(*) from platform.outbox_items) as outbox_count,
			(select count(*) from platform.audit_events) as audit_count
	`;
	return {
		rawConfiguration: current?.configuration,
		currentRevision: Number(agent?.current_configuration_revision),
		authorizationRevision: String(agent?.authorization_revision),
		managementRevision: Number(application?.management_revision),
		configurationCount: Number(counts?.configuration_count),
		idempotencyCount: Number(counts?.idempotency_count),
		outboxCount: Number(counts?.outbox_count),
		auditCount: Number(counts?.audit_count),
	};
}

async function snapshot() {
	const { rawConfiguration, ...rest } = await rawSnapshot();
	return {
		...rest,
		configuration: decodeAgentConfigurationRecord(rawConfiguration),
	};
}

/** 与 snapshot 相同，但接受 V3（无凭证）配置记录。 */
async function versionedSnapshot() {
	const { rawConfiguration, ...rest } = await rawSnapshot();
	return {
		...rest,
		configuration: decodeVersionedAgentConfigurationRecord(rawConfiguration),
	};
}

function openTransaction() {
	const adapter = new PostgresAgentConfigurationTransactionV1({ databaseUrl });
	adapters.push(adapter);
	return adapter;
}

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("agent-configuration");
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

describe("PostgreSQL Agent configuration transaction", () => {
	describe("keyless (V3) Agents (#2401)", () => {
		it("reads a keyless record", async () => {
			await clearDatabase();
			await seed("agent_01", keylessRecord());
			await expect(
				openTransaction().read({
					schemaVersion: 1,
					agentId: "agent_01",
					actorId: "owner_01",
					idempotencyKey: "read-keyless",
					requestDigest: "0".repeat(64),
				}),
			).resolves.toMatchObject({
				outcome: "ready",
				record: { configuration: { schemaVersion: 3, agentId: "agent_01" } },
			});
		});

		it("persists a non-model update as a keyless revision", async () => {
			await clearDatabase();
			await seed("agent_01", keylessRecord());
			const adapter = openTransaction();
			const first = await useCase(adapter).update(keylessInput, actor);
			expect(first).toMatchObject({ agentId: "agent_01", revision: 8 });
			expect(first.changedFields).not.toContain("defaultRelayKey");
			await expect(
				useCase(adapter).update(keylessInput, actor),
			).resolves.toEqual(first);
			const stored = await versionedSnapshot();
			expect(stored).toMatchObject({
				currentRevision: 8,
				configurationCount: 2,
				idempotencyCount: 1,
				outboxCount: 1,
				auditCount: 1,
				configuration: {
					schemaVersion: 3,
					revision: 8,
					environment: [{ name: "LOG_LEVEL", value: "debug" }],
					modelConfiguration: keylessRecord().modelConfiguration,
				},
			});
			const [row] = await adminClient`
				select configuration from platform.agent_configuration_revisions
				where agent_id = 'agent_01' and revision = 8
			`;
			expect(JSON.stringify(row?.configuration)).not.toContain("credential");
		});

		it("refuses a V2-shaped model change on a keyless Agent and persists nothing", async () => {
			await clearDatabase();
			await seed("agent_01", keylessRecord());
			const before = await versionedSnapshot();
			await expect(
				useCase(openTransaction()).update(
					{
						...keylessInput,
						idempotencyKey: "keyless-model-change",
						changes: {
							modelConfiguration: {
								options: [
									{
										optionId: "model_primary",
										endpointId: "endpoint_01",
										modelId: "gpt-5",
										reasoningLevels: ["low"],
										replaceCredential: true,
									},
								],
								defaultOptionId: "model_primary",
								defaultReasoningLevel: "low",
							},
						},
					},
					actor,
				),
			).rejects.toMatchObject({ code: "not_admitted" });
			expect(await versionedSnapshot()).toEqual(before);
		});

		it("rejects plans that rewrite the configuration version", async () => {
			// 降级：V3 基线上提交 V2 计划。
			await clearDatabase();
			await seed("agent_01", keylessRecord());
			const downgrade = await captureUpdatePlan(
				agentConfigurationConformanceRecordV1,
			);
			await expect(openTransaction().commit(downgrade)).rejects.toMatchObject({
				name: "AgentConfigurationStoreError",
			});
			expect(await versionedSnapshot()).toMatchObject({
				currentRevision: 7,
				configurationCount: 1,
				configuration: { schemaVersion: 3 },
			});
			// 悄悄升级：V2 基线上提交不替换 Key 的 V3 计划。
			await clearDatabase();
			await seed();
			const upgrade = await captureUpdatePlan(keylessRecord());
			await expect(openTransaction().commit(upgrade)).rejects.toMatchObject({
				name: "AgentConfigurationStoreError",
			});
			expect(await versionedSnapshot()).toMatchObject({
				currentRevision: 7,
				configurationCount: 1,
				configuration: { schemaVersion: 2 },
			});
		});
	});

	describe("keyless (V3) default Key replacement with the model set (#2421)", () => {
		const plaintextKey = "SYNTHETIC_STORE_KEY_000000001";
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
		function keyedUseCase(transaction: AgentConfigurationTransactionPortV1) {
			return createAgentConfigurationUseCaseV1(
				{
					...dependencies(transaction, true),
					keylessModelAdmission: {
						admitModels: async ({ requested: selection }) =>
							({ catalogRevision: "catalog_3", ...selection }) as never,
					},
					defaultRelayKey: {
						confirmUsage: async () => "authorized",
						current: async () => (await keyState()).current,
						currentIdentity: async () => ({
							userId: "owner_01",
							accountStatus: "active",
							authorizationRevision: "authorization_9",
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
		const keyedCommand = (overrides: Record<string, unknown> = {}) =>
			({
				schemaVersion: 3,
				agentId: "agent_01",
				idempotencyKey: "keyed-update",
				requestId: "request_keyed",
				traceId: "trace_keyed",
				defaultRelayKey: plaintextKey,
				expectedConfigurationRevision: 7,
				expectedKeyVersion: 1,
				changes: { modelConfiguration: requested },
				...overrides,
			}) as never;
		async function seedKeyed(record = keylessRecord()) {
			await clearDatabase();
			await adminClient`delete from platform.relay_key_versions`;
			await adminClient`delete from platform.relay_key_subjects`;
			encrypted.length = 0;
			await seed("agent_01", record);
			// 第一版 Key 走真实写入器，之后的版本由被测提交边界产生。
			await adminClient.begin((sql) =>
				replaceRelayKeyVersionInTransaction(sql, {
					purpose: "agent-default",
					subjectId: "agent_01",
					expectedCurrentVersion: null,
					encrypt: ciphertext,
				}),
			);
		}
		async function keyState() {
			const versions = await adminClient<{ key_version: string }[]>`
				select key_version from platform.relay_key_versions
				where purpose = 'agent-default' and subject_id = 'agent_01'
				order by key_version
			`;
			const [subject] = await adminClient<{ current_version: string | null }[]>`
				select current_version from platform.relay_key_subjects
				where purpose = 'agent-default' and subject_id = 'agent_01'
			`;
			return {
				versions: versions.map((row) => Number(row.key_version)),
				current:
					subject?.current_version == null
						? null
						: Number(subject.current_version),
			};
		}

		const savedActor = { ...actor, identityRevision: "authorization_9" };
		const savedModelCommand = (idempotencyKey = "saved-model-update") => ({
			schemaVersion: 4 as const,
			agentId: "agent_01",
			idempotencyKey,
			requestId: "request_saved_model",
			traceId: "trace_saved_model",
			expectedConfigurationRevision: 7,
			expectedKeyVersion: 1,
			changes: { modelConfiguration: requested },
		});

		it("saves changed models with the existing Key only once (#2941)", async () => {
			await seedKeyed();
			const readKeyMaterial = () => adminClient`
				select key_id, ciphertext from platform.relay_key_versions
				where purpose = 'agent-default' and subject_id = 'agent_01' and key_version = 1
			`;
			const keyMaterial = await readKeyMaterial();
			expect(keyMaterial).toHaveLength(1);
			const input = savedModelCommand();
			const configuration = keyedUseCase(openTransaction());
			const result = await configuration.update(input, savedActor);
			expect(result).toEqual({
				schemaVersion: 1,
				agentId: "agent_01",
				revision: 8,
				changedFields: ["modelConfiguration"],
			});
			expect(await versionedSnapshot()).toMatchObject({
				currentRevision: 8,
				configurationCount: 2,
				idempotencyCount: 1,
				outboxCount: 1,
				configuration: {
					schemaVersion: 3,
					modelConfiguration: { defaultOptionId: "model_second" },
				},
			});
			expect(await keyState()).toEqual({ versions: [1], current: 1 });
			expect(await readKeyMaterial()).toEqual(keyMaterial);
			expect(encrypted).toHaveLength(0);
			await expect(configuration.update(input, savedActor)).resolves.toEqual(
				result,
			);
			expect(await versionedSnapshot()).toMatchObject({
				configurationCount: 2,
				idempotencyCount: 1,
				outboxCount: 1,
			});
		});

		it.each([
			["Key version", "key_version_conflict"],
			["configuration revision", "stale_revision"],
			["Agent authorization revision", "stale_revision"],
		] as const)(
			"rejects a saved-model commit when %s changes after admission",
			async (change, code) => {
				await seedKeyed();
				const transaction = openTransaction();
				let competitorSnapshot:
					| Awaited<ReturnType<typeof versionedSnapshot>>
					| undefined;
				const configuration = keyedUseCase({
					read: transaction.read.bind(transaction),
					async commit(...args) {
						if (change === "Key version") {
							await adminClient.begin(async (sql) => {
								await sql`select id from platform.agents where id = 'agent_01' for update`;
								const replacement = await replaceRelayKeyVersionInTransaction(
									sql,
									{
										purpose: "agent-default",
										subjectId: "agent_01",
										expectedCurrentVersion: 1,
										encrypt: ciphertext,
									},
								);
								expect(replacement.outcome).toBe("replaced");
							});
						} else if (change === "configuration revision") {
							await keyedUseCase(transaction).update(
								savedModelCommand("competing-saved-model-update"),
								savedActor,
							);
						} else {
							await adminClient`update platform.agents set authorization_revision = 'authorization_10' where id = 'agent_01'`;
						}
						competitorSnapshot = await versionedSnapshot();
						return transaction.commit(...args);
					},
				});
				await expect(
					configuration.update(savedModelCommand(), savedActor),
				).rejects.toMatchObject({ code });
				expect(competitorSnapshot).toBeDefined();
				expect(await versionedSnapshot()).toEqual(competitorSnapshot);
				expect(await keyState()).toEqual(
					change === "Key version"
						? { versions: [1, 2], current: 2 }
						: { versions: [1], current: 1 },
				);
				expect(encrypted).toHaveLength(0);
			},
		);

		it("advances the revision, the model set and the Key version in one transaction", async () => {
			await seedKeyed();
			const result = await keyedUseCase(openTransaction()).update(
				keyedCommand(),
				actor,
			);
			expect(result).toMatchObject({ agentId: "agent_01", revision: 8 });
			expect(result.changedFields).toEqual(
				expect.arrayContaining(["modelConfiguration", "defaultRelayKey"]),
			);
			expect(await versionedSnapshot()).toMatchObject({
				currentRevision: 8,
				configurationCount: 2,
				idempotencyCount: 1,
				outboxCount: 1,
				configuration: {
					schemaVersion: 3,
					revision: 8,
					modelConfiguration: { defaultOptionId: "model_second" },
				},
			});
			expect(await keyState()).toEqual({ versions: [1, 2], current: 2 });
			const audits = await adminClient<
				{ action: string; details: Record<string, unknown> }[]
			>`select action, details from platform.audit_events order by action`;
			expect(audits.map((row) => row.action)).toEqual([
				"agent.configuration.revised",
				"relay_key.agent_default.replace",
			]);
			expect(
				audits.find((row) => row.action === "relay_key.agent_default.replace")
					?.details,
			).toEqual({
				schemaVersion: 1,
				previousVersion: 1,
				keyVersion: 2,
				configurationRevision: 8,
			});
			// Key 明文只进入加密端口，不会出现在任何业务表。
			expect(encrypted).toEqual([plaintextKey]);
			for (const table of [
				"audit_events",
				"idempotency_records",
				"outbox_items",
				"agent_configuration_revisions",
			]) {
				const rows = await adminClient.unsafe(
					`select * from platform.${table}`,
				);
				expect(JSON.stringify(rows)).not.toContain(plaintextKey);
			}
			// 同一幂等键重放：不再加密、不再写 Key。
			await expect(
				keyedUseCase(openTransaction()).update(keyedCommand(), actor),
			).resolves.toEqual(result);
			expect(encrypted).toHaveLength(1);
			expect(await keyState()).toEqual({ versions: [1, 2], current: 2 });
		});

		it("returns a Key version conflict distinct from a configuration revision conflict and writes nothing", async () => {
			await seedKeyed();
			// 另一位 Owner 已经把 Key 换到版本 2，调用方看到的还是版本 1。
			await adminClient.begin((sql) =>
				replaceRelayKeyVersionInTransaction(sql, {
					purpose: "agent-default",
					subjectId: "agent_01",
					expectedCurrentVersion: 1,
					encrypt: ciphertext,
				}),
			);
			const before = await versionedSnapshot();
			await expect(
				keyedUseCase(openTransaction()).update(keyedCommand(), actor),
			).rejects.toMatchObject({ code: "key_version_conflict" });
			expect(await versionedSnapshot()).toEqual(before);
			expect(await keyState()).toEqual({ versions: [1, 2], current: 2 });
			expect(encrypted).toHaveLength(0);

			// 配置修订已前进而 Key 版本不变：属于另一类冲突。
			await adminClient`update platform.agents set current_configuration_revision = 8 where id = 'agent_01'`;
			await adminClient`insert into platform.agent_configuration_revisions
				(agent_id, revision, source_reference, created_at, configuration)
				select agent_id, 8, source_reference, created_at, jsonb_set(configuration, '{revision}', '8')
				from platform.agent_configuration_revisions where agent_id = 'agent_01' and revision = 7`;
			await expect(
				keyedUseCase(openTransaction()).update(
					keyedCommand({ expectedKeyVersion: 2 }),
					actor,
				),
			).rejects.toMatchObject({ code: "stale_revision" });
			expect(await keyState()).toEqual({ versions: [1, 2], current: 2 });
		});

		it("rolls the Key version back together with the configuration when a later write fails", async () => {
			await seedKeyed();
			const before = await versionedSnapshot();
			await armFailure("key_outbox", "platform.outbox_items", "insert", false);
			try {
				await expect(
					keyedUseCase(openTransaction()).update(keyedCommand(), actor),
				).rejects.toMatchObject({ code: "persistence_failed" });
			} finally {
				await disarmFailure("key_outbox", "platform.outbox_items");
			}
			expect(await versionedSnapshot()).toEqual(before);
			expect(await keyState()).toEqual({ versions: [1], current: 1 });
			// 失败后原样重试成功，只产生一个新版本。
			await keyedUseCase(openTransaction()).update(keyedCommand(), actor);
			expect(await keyState()).toEqual({ versions: [1, 2], current: 2 });
		});

		it("lets only one of two concurrent replacements win and never creates a third Key version", async () => {
			await seedKeyed();
			const outcomes = await Promise.allSettled(
				["first", "second"].map((name) =>
					keyedUseCase(openTransaction()).update(
						keyedCommand({ idempotencyKey: `concurrent-${name}` }),
						actor,
					),
				),
			);
			expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
			const rejected = outcomes.find((o) => o.status === "rejected");
			expect(["stale_revision", "key_version_conflict"]).toContain(
				(rejected as PromiseRejectedResult).reason.code,
			);
			expect(await keyState()).toEqual({ versions: [1, 2], current: 2 });
			expect(await versionedSnapshot()).toMatchObject({ currentRevision: 8 });
		});

		it("refuses to turn a V2 record into a keyless one through a Key replacement", async () => {
			await seedKeyed(agentConfigurationConformanceRecordV1);
			const before = await rawSnapshot();
			await expect(
				keyedUseCase(openTransaction()).update(keyedCommand(), actor),
			).rejects.toMatchObject({ code: "persistence_failed" });
			expect(await rawSnapshot()).toEqual(before);
			expect(await keyState()).toEqual({ versions: [1], current: 1 });
		});

		it("rejects a Key attachment on a plan that does not replace the Key", async () => {
			await seedKeyed();
			const plan = await captureUpdatePlan(keylessRecord());
			await expect(
				openTransaction().commit(plan, undefined, {
					expectedVersion: 1,
					encrypt: ciphertext,
				}),
			).rejects.toMatchObject({ name: "AgentConfigurationStoreError" });
			expect(await keyState()).toEqual({ versions: [1], current: 1 });
			expect(await versionedSnapshot()).toMatchObject({ currentRevision: 7 });
		});
	});

	it("removes a bot binding and its encrypted setup credential in one revision", async () => {
		await clearDatabase();
		await seed("agent_01", {
			...agentConfigurationConformanceRecordV1,
			channels: [
				{ kind: "wecom_app", bindingReference: "application-binding" },
				{ kind: "wecom_bot", bindingReference: "bot-session" },
			],
			channelRevision: "channels_before_unbind",
		});
		await adminClient`insert into platform.wecom_setup_sessions
			(session_id,agent_id,actor_id,configuration_revision,authorization_revision,state_digest,expires_at,status,bot_id,encrypted_credential)
			values ('bot-session','agent_01','owner_01',7,'authorization_9','digest',now()+interval '1 hour','active','bot-id',${adminClient.json({ crypto: { wrappingKeyVersion: "fixture-key" } })})`;
		const result = await useCase(openTransaction()).update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "unbind-bot",
				requestId: "request_unbind_bot",
				traceId: "trace_unbind_bot",
				changes: { channels: [{ kind: "wecom_bot", enabled: false }] },
			},
			actor,
		);
		expect(result.changedFields).toContain("channels");
		expect((await snapshot()).configuration.channels).toEqual([
			{ kind: "wecom_app", bindingReference: "application-binding" },
		]);
		const [session] = await adminClient`
			select status, encrypted_credential from platform.wecom_setup_sessions
			where session_id = 'bot-session'
		`;
		expect(session).toEqual({
			status: "cancelled",
			encrypted_credential: null,
		});
	});

	it("replays original V1 Action results without rewriting configuration, digest, history or effects", async () => {
		await clearDatabase();
		await seed();
		const actions = [
			{ providerId: "github", actionId: "issues.read", actionVersion: "v3" },
		];
		const legacy = {
			...agentConfigurationConformanceRecordV1,
			schemaVersion: 1,
			actions,
			actionSetRevision: "original-action-policy",
		};
		await adminClient`update platform.agent_configuration_revisions set configuration = ${adminClient.json(legacy as unknown as postgres.JSONValue)} where agent_id = 'agent_01' and revision = 7`;
		const result = {
			schemaVersion: 1,
			agentId: "agent_01",
			revision: 7,
			changedFields: ["actions"],
		};
		// Captured using the pre-retirement V1 digest formula, including the Actions.
		const digest =
			"d526cd4b79ed7c1eba491bef15abc9c50f0c61d218b1cf040a430e976dc39f45";
		await adminClient`insert into platform.idempotency_records (id, scope_type, scope_id, actor_id, command_type, idempotency_key, request_digest, status, result, created_at, updated_at) values ('legacy-action-result', 'agent', 'agent_01', 'owner_01', 'agent.configuration.update.v1', 'legacy-action-key', ${digest}, 'completed', ${adminClient.json(result)}, ${occurredAt}, ${occurredAt})`;
		const before =
			await adminClient`select configuration, (select row_to_json(i) from platform.idempotency_records i where id = 'legacy-action-result') idempotency from platform.agent_configuration_revisions where agent_id = 'agent_01' and revision = 7`;
		const command = {
			schemaVersion: 1,
			agentId: "agent_01",
			idempotencyKey: "legacy-action-key",
			requestId: "legacy-request",
			traceId: "legacy-trace",
			changes: { actions },
		};
		const configuration = useCase(openTransaction());
		await expect(configuration.replayLegacyV1(command, actor)).resolves.toEqual(
			result,
		);
		await expect(
			configuration.update(command as never, actor),
		).rejects.toMatchObject({ code: "invalid_command" });
		await expect(
			configuration.replayLegacyV1(
				{ ...command, idempotencyKey: "new-legacy-key" },
				actor,
			),
		).rejects.toMatchObject({ code: "invalid_command" });
		await expect(
			configuration.replayLegacyV1(
				{ ...command, changes: { actions: [] } },
				actor,
			),
		).rejects.toMatchObject({ code: "idempotency_conflict" });
		await expect(
			configuration.replayLegacyV1(command, { ...actor, actorId: "owner_02" }),
		).rejects.toMatchObject({ code: "not_authorized" });
		expect(
			await adminClient`select configuration, (select row_to_json(i) from platform.idempotency_records i where id = 'legacy-action-result') idempotency from platform.agent_configuration_revisions where agent_id = 'agent_01' and revision = 7`,
		).toEqual(before);
		const [effects] =
			await adminClient`select (select count(*) from platform.agent_configuration_revisions) configurations, (select count(*) from platform.idempotency_records) idempotency, (select count(*) from platform.outbox_items) outbox, (select count(*) from platform.audit_events) audit`;
		expect(effects).toEqual({
			configurations: "1",
			idempotency: "1",
			outbox: "0",
			audit: "0",
		});
		await expect(
			configuration.update(
				{
					...command,
					schemaVersion: 2,
					idempotencyKey: "v2-environment",
					changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
				},
				actor,
			),
		).resolves.toMatchObject({ revision: 8, changedFields: ["environment"] });
		const rows =
			await adminClient`select revision::text, configuration from platform.agent_configuration_revisions order by revision`;
		expect(rows[0]?.configuration).toEqual(legacy);
		expect(rows[1]?.configuration).toMatchObject({
			schemaVersion: 2,
			revision: 8,
		});
		expect(rows[1]?.configuration).not.toHaveProperty("actions");
		expect(rows[1]?.configuration).not.toHaveProperty("actionSetRevision");
	});

	agentConfigurationUseCaseConformance(async () => {
		await clearDatabase();
		await seed();
		const adapter = openTransaction();
		let lastPlan: AgentConfigurationWritePlanV1 | null = null;
		let failNextCommitAsStale = false;
		const transaction: AgentConfigurationTransactionPortV1 = {
			read: adapter.read.bind(adapter),
			async commit(plan, attachments) {
				if (failNextCommitAsStale) {
					failNextCommitAsStale = false;
					await adminClient`
						update platform.agents
						set authorization_revision = 'authorization_concurrent'
						where id = 'agent_01'
					`;
				}
				const decision = await adapter.commit(
					plan,
					await materializeSecretRecordFixtureAttachments(attachments),
				);
				if (decision.outcome === "committed") lastPlan = structuredClone(plan);
				return decision;
			},
		};
		const baseDependencies = dependencies(transaction);
		return {
			useCase: createAgentConfigurationUseCaseV1(baseDependencies, {
				now: () => new Date(occurredAt),
			}),
			useCaseWithDependencies(overrides) {
				return createAgentConfigurationUseCaseV1(
					{ ...baseDependencies, ...overrides },
					{ now: () => new Date(occurredAt) },
				);
			},
			async snapshot() {
				const stored = await snapshot();
				return {
					configuration: stored.configuration,
					authorizationRevision: stored.authorizationRevision,
					commitCount: stored.configurationCount - 1,
					lastPlan,
					idempotencyCount: stored.idempotencyCount,
					outboxCount: stored.outboxCount,
					auditCount: stored.auditCount,
				};
			},
			async failNextCommitAsStale() {
				failNextCommitAsStale = true;
			},
			async close() {},
		};
	});

	describe("Runtime revision (ADR-0028)", () => {
		const update = (
			transaction: AgentConfigurationTransactionPortV1,
			key: string,
			changes: Record<string, unknown>,
		) =>
			useCase(transaction).update(
				{
					schemaVersion: 2,
					agentId: "agent_01",
					idempotencyKey: key,
					requestId: `request-${key}`,
					traceId: `trace-${key}`,
					changes: changes as never,
				},
				actor,
			);
		const bind = {
			channels: [
				{ kind: "wecom_bot", enabled: true, bindingReference: "binding_01" },
			],
		};
		const runtimeRevisions = () => adminClient<
			{ revision: number; runtime_revision: number }[]
		>`select revision::int, runtime_revision::int from platform.agent_configuration_revisions
			where agent_id = 'agent_01' order by revision`;

		it("inherits the Runtime revision for channel changes and advances it for Runtime inputs", async () => {
			await clearDatabase();
			await seed();
			const adapter = openTransaction();
			await update(adapter, "runtime-bind", bind);
			await update(adapter, "runtime-environment", {
				environment: [{ name: "LOG_LEVEL", value: "debug" }],
			});
			await update(adapter, "runtime-unbind", {
				channels: [{ kind: "wecom_bot", enabled: false }],
			});
			expect(await runtimeRevisions()).toEqual([
				{ revision: 7, runtime_revision: 7 },
				{ revision: 8, runtime_revision: 7 },
				{ revision: 9, runtime_revision: 9 },
				{ revision: 10, runtime_revision: 9 },
			]);
			// Only the Runtime input revision wakes Workload reconciliation.
			expect(
				await adminClient`select operation, payload->>'configurationRevision' as revision
					from platform.outbox_items order by created_at`,
			).toEqual([
				{ operation: "agent.configuration.revised.v1", revision: "9" },
			]);
			// Every revision keeps its configuration audit with the real changed fields.
			expect(
				await adminClient`select details from platform.audit_events
					where action = 'agent.configuration.revised' order by occurred_at, id`,
			).toHaveLength(3);
		});

		it("rejects a channel-only plan that also rewrites Runtime inputs", async () => {
			await clearDatabase();
			await seed();
			const adapter = openTransaction();
			const before = await rawSnapshot();
			const tampering: AgentConfigurationTransactionPortV1 = {
				read: adapter.read.bind(adapter),
				commit: (plan, attachments) =>
					adapter.commit(
						{
							...plan,
							configuration: {
								...plan.configuration,
								environment: [{ name: "LOG_LEVEL", value: "debug" }],
							},
						},
						attachments,
					),
			};
			await expect(update(tampering, "runtime-tamper", bind)).rejects.toThrow();
			expect(await rawSnapshot()).toEqual(before);
		});

		it("keeps configuration CAS on the configuration revision after a channel change", async () => {
			await clearDatabase();
			await seed();
			const adapter = openTransaction();
			let stalePlan: AgentConfigurationWritePlanV1 | undefined;
			await update(
				{
					read: adapter.read.bind(adapter),
					async commit(plan) {
						stalePlan = structuredClone(plan);
						return { outcome: "stale" };
					},
				},
				"runtime-captured",
				{ environment: [{ name: "LOG_LEVEL", value: "debug" }] },
			).catch(() => undefined);
			if (!stalePlan) throw new Error("Expected a captured plan");
			await update(adapter, "runtime-bind-first", bind);
			// The Runtime revision is unchanged, but a write based on revision 7 is stale.
			await expect(adapter.commit(stalePlan)).resolves.toEqual({
				outcome: "stale",
			});
			expect(await runtimeRevisions()).toEqual([
				{ revision: 7, runtime_revision: 7 },
				{ revision: 8, runtime_revision: 7 },
			]);
		});
	});

	it("atomically persists direct configuration Secret ciphertext records", async () => {
		await clearDatabase();
		await seed();
		const adapter = openTransaction();
		const input = {
			schemaVersion: 2 as const,
			agentId: "agent_01",
			idempotencyKey: "configuration-secret-sidecar",
			requestId: "request_01",
			traceId: "trace_secret_sidecar",
			changes: { secrets: [{ name: "BOT_TOKEN", replace: true as const }] },
		};
		const first = await useCase(adapter).update(
			input,
			actor,
			createSecretRecordFixtureResolver(),
		);
		const records = await adminClient`
			select agent_id, secret_id, secret_version, configuration_revision,
				owner_id, lifecycle_state, record
			from platform.secret_records
			order by secret_id
		`;
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			agent_id: "agent_01",
			secret_id: "secret_bot_token",
			secret_version: "3",
			configuration_revision: "8",
			owner_id: "owner_01",
			lifecycle_state: "pending",
		});
		expect(JSON.stringify(records)).not.toContain("fixture:");
		const replayResolve = vi.fn();
		await expect(
			useCase(adapter).update(input, actor, { resolve: replayResolve }),
		).resolves.toEqual(first);
		expect(replayResolve).not.toHaveBeenCalled();
		expect(
			await adminClient`select count(*) as count from platform.secret_records`,
		).toEqual([{ count: "1" }]);
	});

	it("does not insert pending Secret records after a stale revision", async () => {
		await clearDatabase();
		await seed();
		const adapter = openTransaction();
		const fixture = createSecretRecordFixtureResolver();
		const resolve = vi.fn(fixture.resolve);
		const transaction: AgentConfigurationTransactionPortV1 = {
			read: adapter.read.bind(adapter),
			async commit(plan, attachments) {
				await adminClient`
					update platform.agents set current_configuration_revision = 8
					where id = 'agent_01'
				`;
				return await adapter.commit(plan, attachments);
			},
		};
		await expect(
			useCase(transaction).update(
				{
					schemaVersion: 2,
					agentId: "agent_01",
					idempotencyKey: "configuration-secret-stale",
					requestId: "request_01",
					traceId: "trace_secret_stale",
					changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
				},
				actor,
				{ resolve },
			),
		).rejects.toMatchObject({ code: "stale_revision" });
		expect(resolve).toHaveBeenCalledOnce();
		expect(
			await adminClient`select count(*) as count from platform.secret_records`,
		).toEqual([{ count: "0" }]);
	});

	it("rejects a reused DEK fingerprint without committing a second revision", async () => {
		await clearDatabase();
		await seed();
		const adapter = openTransaction();
		await useCase(adapter).update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "configuration-secret-first",
				requestId: "request_01",
				traceId: "trace_secret_first",
				changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
			},
			actor,
			createSecretRecordFixtureResolver(),
		);
		const [persisted] = await adminClient`
			select dek_fingerprint from platform.secret_records
		`;
		const fingerprint = String(persisted?.dek_fingerprint);
		const admissions = new FakeAgentConfigurationAdmissionsV1({
			...agentConfigurationConformanceAdmissionsV1,
			secretReplacements: [
				{
					requestId: "request_collision",
					name: "BOT_TOKEN",
					secretId: "secret_bot_token_replacement",
					version: 4,
				},
			],
		});
		const collisionUseCase = createAgentConfigurationUseCaseV1(
			{
				transaction: adapter,
				authorizationAdmission: admissions,
				imageAdmission: admissions,
				modelAdmission: admissions,
				secretAdmission: admissions,
				channelAdmission: admissions,
			},
			{ now: () => new Date(occurredAt) },
		);
		const fixture = createSecretRecordFixtureResolver();
		await expect(
			collisionUseCase.update(
				{
					schemaVersion: 2,
					agentId: "agent_01",
					idempotencyKey: "configuration-secret-collision",
					requestId: "request_collision",
					traceId: "trace_secret_collision",
					changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
				},
				actor,
				{
					async resolve(input) {
						const records = await fixture.resolve(input);
						if (!Array.isArray(records) || records.length !== 1) {
							throw new Error("Expected one fixture record");
						}
						return records.map((record) => ({
							...(record as Record<string, unknown>),
							crypto: {
								...(record as { crypto: Record<string, unknown> }).crypto,
								dekFingerprint: fingerprint,
							},
						}));
					},
				},
			),
		).rejects.toMatchObject({ code: "persistence_failed" });
		expect(await snapshot()).toMatchObject({
			currentRevision: 8,
			configurationCount: 2,
			idempotencyCount: 1,
			outboxCount: 1,
			auditCount: 1,
		});
		expect(
			await adminClient`select count(*) as count from platform.secret_records`,
		).toEqual([{ count: "1" }]);
	});

	it("rolls back the configuration revision when pending Secret insertion fails", async () => {
		await clearDatabase();
		await seed();
		await armFailure(
			"secret_record",
			"platform.secret_records",
			"insert",
			false,
		);
		try {
			await expect(
				useCase(openTransaction()).update(
					{
						schemaVersion: 2,
						agentId: "agent_01",
						idempotencyKey: "configuration-secret-rollback",
						requestId: "request_01",
						traceId: "trace_secret_rollback",
						changes: { secrets: [{ name: "BOT_TOKEN", replace: true }] },
					},
					actor,
					createSecretRecordFixtureResolver(),
				),
			).rejects.toMatchObject({ code: "persistence_failed" });
		} finally {
			await disarmFailure("secret_record", "platform.secret_records");
		}
		expect(await snapshot()).toMatchObject({
			currentRevision: 7,
			configurationCount: 1,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
		});
		expect(
			await adminClient`select count(*) as count from platform.secret_records`,
		).toEqual([{ count: "0" }]);
	});

	agentConfigurationCustomImageUpgradeConformance(async (input) => {
		await clearDatabase();
		await seed("agent_01", input.record);
		const adapter = openTransaction();
		let lastPlan: AgentConfigurationWritePlanV1 | null = null;
		let commitFailureArmed = false;
		let failNextCommitAsStale = false;
		async function disarmCommitFailure() {
			if (!commitFailureArmed) return;
			await disarmFailure(
				"custom_image_upgrade",
				"platform.agent_configuration_revisions",
			);
			commitFailureArmed = false;
		}
		const transaction: AgentConfigurationTransactionPortV1 = {
			read: adapter.read.bind(adapter),
			async commit(plan) {
				if (failNextCommitAsStale) {
					failNextCommitAsStale = false;
					await adminClient`
						update platform.agents
						set authorization_revision = 'authorization_concurrent'
						where id = 'agent_01'
					`;
				}
				try {
					const decision = await adapter.commit(plan);
					if (decision.outcome === "committed")
						lastPlan = structuredClone(plan);
					return decision;
				} finally {
					await disarmCommitFailure();
				}
			},
		};
		const admission = new FakeAgentConfigurationAdmissionsV1({
			...agentConfigurationConformanceAdmissionsV1,
			images: [{ selection: input.selection, source: input.source }],
		});
		const baseDependencies = {
			...dependencies(transaction),
			imageAdmission: admission,
		};
		return {
			async failNextCommit() {
				await armFailure(
					"custom_image_upgrade",
					"platform.agent_configuration_revisions",
					"insert",
					false,
				);
				commitFailureArmed = true;
			},
			useCase: createAgentConfigurationUseCaseV1(baseDependencies, {
				now: () => new Date(occurredAt),
			}),
			useCaseWithDependencies(overrides) {
				return createAgentConfigurationUseCaseV1(
					{ ...baseDependencies, ...overrides },
					{ now: () => new Date(occurredAt) },
				);
			},
			async snapshot() {
				const stored = await snapshot();
				return {
					configuration: stored.configuration,
					authorizationRevision: stored.authorizationRevision,
					commitCount: stored.configurationCount - 1,
					lastPlan,
					idempotencyCount: stored.idempotencyCount,
					outboxCount: stored.outboxCount,
					auditCount: stored.auditCount,
				};
			},
			async failNextCommitAsStale() {
				failNextCommitAsStale = true;
			},
			async close() {
				await disarmCommitFailure();
			},
		};
	});

	it("reads one bounded configuration record with its persisted authorization revision", async () => {
		await clearDatabase();
		await seed();
		const adapter = openTransaction();
		await expect(
			adapter.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "read-current-record",
				requestDigest: "0".repeat(64),
			}),
		).resolves.toEqual({
			outcome: "ready",
			record: {
				schemaVersion: 1,
				configuration: agentConfigurationConformanceRecordV1,
				authorizationRevision: "authorization_9",
			},
		});
	});

	it.each([true, false])(
		"rolls back every write and the deferred commit boundary (runtime=%s)",
		async (runtimeChange) => {
			const plan = await captureAccessPlan("authorization_10", runtimeChange);
			const points = [
				[
					"configuration",
					"platform.agent_configuration_revisions",
					"insert",
					"before",
				],
				["pointer", "platform.agents", "update", "before"],
				["access", "platform.agent_applications", "update", "before"],
				["owners_delete", "platform.agent_owners", "delete", "before"],
				["owners", "platform.agent_owners", "insert", "before"],
				[
					"availability_delete",
					"platform.agent_availability",
					"delete",
					"before",
				],
				["availability", "platform.agent_availability", "insert", "before"],
				["idempotency", "platform.idempotency_records", "insert", "before"],
				["outbox", "platform.outbox_items", "insert", "before"],
				["audit", "platform.audit_events", "insert", "before"],
				["commit", "platform.audit_events", "insert", "after"],
			] as const;
			for (const [point, table, operation, timing] of points) {
				if (!runtimeChange && (point === "configuration" || point === "outbox"))
					continue;
				await clearDatabase();
				await seed();
				if (point === "availability_delete") {
					await adminClient`
					insert into platform.agent_availability
						(agent_id, target_type, target_id)
					values ('agent_01', 'user', 'member_previous')
				`;
				}
				await armFailure(point, table, operation, timing === "after");
				const adapter = openTransaction();
				await expect(adapter.commit(plan)).rejects.toEqual(
					expect.objectContaining({
						name: "AgentConfigurationStoreError",
						code: "unavailable",
					}),
				);
				await disarmFailure(point, table);
				const stored = await snapshot();
				expect(stored).toMatchObject({
					currentRevision: 7,
					authorizationRevision: "authorization_9",
					managementRevision: 11,
					configurationCount: 1,
					idempotencyCount: 0,
					outboxCount: 0,
					auditCount: 0,
				});
			}
		},
	);

	it("rejects non-canonical payloads and bounded access inputs before writes", async () => {
		await clearDatabase();
		await seed();
		const plan = await captureAccessPlan();
		const malformedPlans = [
			{
				...plan,
				outboxIntent: {
					...plan.outboxIntent,
					payload: {
						...plan.outboxIntent?.payload,
						plaintext: "database-secret",
					},
				},
			},
			{
				...plan,
				accessUpdate: {
					...plan.accessUpdate,
					ownerIds: Array.from({ length: 257 }, (_, index) => `owner_${index}`),
				},
			},
			{
				...plan,
				auditEvent: { ...plan.auditEvent, actorId: "a".repeat(1025) },
			},
			{ ...plan, expectedAuthorizationRevision: "" },
			{ ...plan, nextAuthorizationRevision: "" },
		] as readonly AgentConfigurationWritePlanV1[];
		const adapter = openTransaction();
		for (const malformed of malformedPlans) {
			await expect(adapter.commit(malformed)).rejects.toEqual(
				expect.objectContaining({
					name: "AgentConfigurationStoreError",
					code: "unavailable",
				}),
			);
		}
		expect(await snapshot()).toMatchObject({
			currentRevision: 7,
			managementRevision: 11,
			configurationCount: 1,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
		});
	});

	it("commits the bounded access fragment and replays without duplicate effects", async () => {
		await clearDatabase();
		await seed();
		const plan = await captureAccessPlan();
		const adapter = openTransaction();
		await expect(adapter.commit(plan)).resolves.toEqual({
			outcome: "committed",
			result: plan.result,
		});
		await expect(adapter.commit(plan)).resolves.toEqual({
			outcome: "replayed",
			result: plan.result,
		});
		const [owners, availability, effects] = await Promise.all([
			adminClient`
				select owner_id from platform.agent_owners
				where agent_id = 'agent_01' order by owner_id
			`,
			adminClient`
				select target_type, target_id from platform.agent_availability
				where agent_id = 'agent_01' order by target_type, target_id
			`,
			adminClient`
				select
					(select result from platform.idempotency_records limit 1) as result,
					(select payload from platform.outbox_items limit 1) as payload,
					(select details from platform.audit_events limit 1) as details
			`,
		]);
		expect(owners.map(({ owner_id }) => owner_id)).toEqual([
			"owner_01",
			"owner_02",
		]);
		expect(availability).toEqual([
			expect.objectContaining({
				target_type: "organization",
				target_id: "org_platform",
			}),
		]);
		expect(effects[0]).toMatchObject({
			result: plan.result,
			payload: plan.outboxIntent?.payload,
			details: { changedFields: plan.auditEvent.changedFields },
		});
		expect(await snapshot()).toMatchObject({
			currentRevision: 8,
			managementRevision: 12,
			configurationCount: 2,
			idempotencyCount: 1,
			outboxCount: 1,
			auditCount: 1,
		});
	});

	it.each([
		{ coOwnerIds: ["owner_02"] },
		{ availability: [{ kind: "user" as const, userId: "owner_02" }] },
	])("preserves runtime only for availability changes: %j", async (changes) => {
		const revision = changes.coOwnerIds ? 8 : 7;
		const expectedConfiguration = {
			...agentConfigurationConformanceRecordV1,
			revision,
		};
		await clearDatabase();
		await seed();
		const configuration = useCase(openTransaction(), true, "authorization_10");
		const command = {
			schemaVersion: 2 as const,
			agentId: "agent_01",
			idempotencyKey: "access-only",
			requestId: "request_access",
			traceId: "trace_access",
			changes: {
				...changes,
				environment: [{ name: "LOG_LEVEL", value: "info" }],
			},
		};
		const result = await configuration.update(command, actor);
		expect(result).toMatchObject({ revision });
		await expect(configuration.update(command, actor)).resolves.toEqual(result);
		expect(await snapshot()).toMatchObject({
			configuration: expectedConfiguration,
			currentRevision: revision,
			configurationCount: changes.coOwnerIds ? 2 : 1,
			managementRevision: 12,
			authorizationRevision: "authorization_10",
			idempotencyCount: 1,
			outboxCount: changes.coOwnerIds ? 1 : 0,
			auditCount: 1,
		});
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		await expect(
			query.readAuthority({
				agentId: "agent_01",
				actorId: "owner_01",
				organizationIds: [],
				isAdministrator: false,
			}),
		).resolves.toMatchObject({
			outcome: "found",
			configuration: expectedConfiguration,
			management: {
				revision: 12,
				ownerIds: changes.coOwnerIds ? ["owner_01", "owner_02"] : ["owner_01"],
				availability: changes.availability ?? [],
			},
		});
	});

	it("keeps typed application entries through a people-only availability update (#4283)", async () => {
		await clearDatabase();
		await seed();
		await adminClient`
			insert into platform.agent_availability (agent_id, target_type, target_id)
			values ('agent_01', 'application', 'shared_01'),
				('agent_01', 'user', 'shared_01')
		`;
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		const owner = {
			agentId: "agent_01",
			actorId: "owner_01",
			organizationIds: [],
			isAdministrator: false,
		};
		const before = await query.readAuthority(owner);
		if (before.outcome !== "found" || !before.management)
			throw new Error("Expected the Owner authority");
		expect(before.management.availability).toEqual([
			{ kind: "user", userId: "shared_01" },
			{ kind: "application", applicationId: "shared_01" },
		]);
		await expect(
			query.read({ ...owner, intent: "manage" }),
		).resolves.toMatchObject({
			outcome: "found",
			configuration: {
				availability: [
					{ kind: "application", applicationId: "shared_01" },
					{ kind: "user", userId: "shared_01" },
				],
			},
		});
		// The application entry never admits the user or organization with the same bare ID.
		await expect(
			query.read({
				agentId: "agent_01",
				actorId: "member_01",
				organizationIds: ["shared_01"],
				isAdministrator: false,
				intent: "discover",
			}),
		).resolves.toEqual({ outcome: "unavailable" });
		const configuration = createAgentConfigurationUseCaseV1(
			{
				...dependencies(openTransaction()),
				authorizationAdmission: new FakeAgentConfigurationAdmissionsV1({
					...agentConfigurationConformanceAdmissionsV1,
					authorizations: [
						{
							agentId: "agent_01",
							actorId: "owner_01",
							authorizationRevision: "authorization_10",
							accessAuthority: {
								...accessAuthority,
								state: before.management,
								authorityContext: {
									...accessAuthority.authorityContext,
									users: [
										...accessAuthority.authorityContext.users,
										{ userId: "shared_01", accountStatus: "active" },
									],
								},
							},
						},
					],
				}),
			},
			{ now: () => new Date(occurredAt) },
		);
		await configuration.update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "people-only",
				requestId: "request_people",
				traceId: "trace_people",
				changes: { availability: [{ kind: "user", userId: "owner_02" }] },
			},
			actor,
		);
		await expect(
			adminClient`
				select target_type, target_id from platform.agent_availability
				where agent_id = 'agent_01' order by target_type, target_id
			`.then((rows) => rows.map((row) => ({ ...row }))),
		).resolves.toEqual([
			{ target_type: "user", target_id: "owner_02" },
			{ target_type: "application", target_id: "shared_01" },
		]);
		const after = await query.readAuthority(owner);
		expect(after).toMatchObject({
			outcome: "found",
			management: {
				revision: 12,
				availability: [
					{ kind: "user", userId: "owner_02" },
					{ kind: "application", applicationId: "shared_01" },
				],
			},
		});
		const [audit] = await adminClient`
			select details from platform.audit_events
			where action = 'agent.access.updated'
		`;
		expect(audit?.details).toMatchObject({
			changedFields: ["availability"],
		});
	});

	it("serializes competing authorization, configuration, and Owner updates", async () => {
		await clearDatabase();
		await seed();
		const first = openTransaction();
		const second = openTransaction();
		let readCount = 0;
		let releaseReads: (() => void) | undefined;
		const bothRead = new Promise<void>((resolve) => {
			releaseReads = resolve;
		});
		const barrier = (adapter: PostgresAgentConfigurationTransactionV1) => ({
			async read(
				input: Parameters<AgentConfigurationTransactionPortV1["read"]>[0],
			) {
				const result = await adapter.read(input);
				readCount += 1;
				if (readCount === 2) releaseReads?.();
				await bothRead;
				return result;
			},
			commit: adapter.commit.bind(adapter),
		});
		const configurationUpdate = useCase(
			barrier(first),
			false,
			"authorization_10",
		).update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "configuration-concurrent",
				requestId: "request_configuration",
				traceId: "trace_configuration",
				changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
			},
			actor,
		);
		const ownerUpdate = useCase(
			barrier(second),
			true,
			"authorization_11",
		).update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "owner-concurrent",
				requestId: "request_owner",
				traceId: "trace_owner",
				changes: { coOwnerIds: ["owner_02"] },
			},
			actor,
		);
		const outcomes = await Promise.allSettled([
			configurationUpdate,
			ownerUpdate,
		]);
		expect(
			outcomes.filter(({ status }) => status === "fulfilled"),
		).toHaveLength(1);
		expect(outcomes.filter(({ status }) => status === "rejected")).toEqual([
			expect.objectContaining({
				status: "rejected",
				reason: expect.objectContaining({ code: "stale_revision" }),
			}),
		]);
		const stored = await snapshot();
		expect(stored).toMatchObject({
			currentRevision: 8,
			authorizationRevision:
				outcomes[0]?.status === "fulfilled"
					? "authorization_10"
					: "authorization_11",
			configurationCount: 2,
			idempotencyCount: 1,
			outboxCount: 1,
			auditCount: 1,
		});
	});

	it.each(["Owner removal", "availability shrink"] as const)(
		"rejects a pending runtime write after concurrent %s",
		async (change) => {
			const removesOwner = change === "Owner removal";
			await clearDatabase();
			await seed();
			await adminClient`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent_01', 'owner_02', ${occurredAt})`;
			const availability = removesOwner
				? []
				: [{ kind: "user" as const, userId: "owner_02" }];
			if (!removesOwner)
				await adminClient`insert into platform.agent_availability (agent_id,target_type,target_id) values ('agent_01','user','owner_02')`;
			const state = {
				...accessState,
				ownerIds: ["owner_01", "owner_02"],
				availability,
			};
			const currentAdmissions = (actorId: string) =>
				new FakeAgentConfigurationAdmissionsV1({
					...agentConfigurationConformanceAdmissionsV1,
					authorizations: [
						{
							agentId: "agent_01",
							actorId,
							authorizationRevision: "authorization_9",
							accessAuthority: {
								...accessAuthority,
								state,
								actorContext: {
									...accessAuthority.actorContext,
									userId: actorId,
								},
							},
						},
					],
				});
			const pendingAdapter = openTransaction();
			let captured: (() => void) | undefined;
			const prepared = new Promise<void>((resolve) => {
				captured = resolve;
			});
			let release: (() => void) | undefined;
			const continueCommit = new Promise<void>((resolve) => {
				release = resolve;
			});
			const pending = createAgentConfigurationUseCaseV1({
				...dependencies(pendingAdapter),
				authorizationAdmission: currentAdmissions("owner_02"),
				transaction: {
					read: pendingAdapter.read.bind(pendingAdapter),
					async commit(plan, attachments) {
						captured?.();
						await continueCommit;
						return pendingAdapter.commit(plan, attachments);
					},
				},
			}).update(
				{
					schemaVersion: 2,
					agentId: "agent_01",
					idempotencyKey: "removed-owner-runtime",
					requestId: "pending-runtime",
					traceId: "pending-runtime",
					changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
				},
				{ ...actor, actorId: "owner_02" },
			);
			const outcome = Promise.allSettled([pending]);
			await prepared;
			try {
				const removalAdapter = openTransaction();
				await createAgentConfigurationUseCaseV1({
					...dependencies(removalAdapter),
					authorizationAdmission: currentAdmissions("owner_01"),
				}).update(
					{
						schemaVersion: 2,
						agentId: "agent_01",
						idempotencyKey: "remove-owner",
						requestId: "remove-owner",
						traceId: "remove-owner",
						changes: removesOwner ? { coOwnerIds: [] } : { availability: [] },
					},
					actor,
				);
			} finally {
				release?.();
			}
			expect(await outcome).toEqual([
				expect.objectContaining({
					status: "rejected",
					reason: expect.objectContaining({ code: "stale_revision" }),
				}),
			]);
			expect(await snapshot()).toMatchObject({
				configuration: {
					...agentConfigurationConformanceRecordV1,
					revision: removesOwner ? 8 : 7,
				},
				currentRevision: removesOwner ? 8 : 7,
				configurationCount: removesOwner ? 2 : 1,
				managementRevision: 12,
				authorizationRevision: "authorization_9",
				idempotencyCount: 1,
				outboxCount: removesOwner ? 1 : 0,
				auditCount: 1,
			});
			expect(
				await adminClient`select count(*) from platform.secret_records`,
			).toMatchObject([{ count: "0" }]);
		},
	);

	it("rejects a runtime mutation disguised as an availability-only plan", async () => {
		await clearDatabase();
		await seed();
		const plan = await captureAccessPlan("authorization_9", false);
		await expect(
			openTransaction().commit({
				...plan,
				configuration: {
					...plan.configuration,
					environment: [{ name: "LOG_LEVEL", value: "debug" }],
				},
			}),
		).rejects.toMatchObject({ name: "AgentConfigurationStoreError" });
		expect(await snapshot()).toMatchObject({
			configuration: agentConfigurationConformanceRecordV1,
			currentRevision: 7,
			configurationCount: 1,
			managementRevision: 11,
			idempotencyCount: 0,
			outboxCount: 0,
			auditCount: 0,
		});
	});

	it("uses one lock order for management and access-configuration commits", async () => {
		await clearDatabase();
		await seed();
		const plan = await captureAccessPlan();
		const blocker = postgres(databaseUrl, { max: 1 });
		let releaseBlocker: (() => void) | undefined;
		const blockerReleased = new Promise<void>((resolve) => {
			releaseBlocker = resolve;
		});
		let markBlockerLocked: (() => void) | undefined;
		const blockerLocked = new Promise<void>((resolve) => {
			markBlockerLocked = resolve;
		});
		const blockerTask = Promise.resolve(
			blocker.begin(async (transaction) => {
				await transaction`select pg_advisory_lock(287)`;
				markBlockerLocked?.();
				await blockerReleased;
				await transaction`select pg_advisory_unlock(287)`;
			}),
		);
		await blockerLocked;
		await adminClient.unsafe(`
			create function platform.pause_agent_management_update()
			returns trigger language plpgsql as $$
			begin
				perform pg_advisory_xact_lock(287);
				return new;
			end
			$$
		`);
		await adminClient.unsafe(`
			create trigger pause_agent_management_update
			before update on platform.agent_applications
			for each row execute function platform.pause_agent_management_update()
		`);
		const managementAdapter = new PostgresAgentManagementTransactionV1({
			databaseUrl,
		});
		const configurationAdapter = openTransaction();
		adapters.push(managementAdapter);
		const management = createAgentManagementV1(managementAdapter);
		let managementCommit: Promise<unknown> | undefined;
		let configurationCommit: Promise<unknown> | undefined;
		try {
			managementCommit = management.executeManagementCommand(
				{
					schemaVersion: 1,
					command: "stop_agent",
					agentId: "agent_01",
					expectedRevision: 11,
					idempotencyKey: "management-lock-order",
					requestId: "request_management_lock_order",
					traceId: "trace_management_lock_order",
				},
				accessAuthority.actorContext,
			);
			await waitForBlockedQuery(["update", "agent_applications"]);
			configurationCommit = configurationAdapter.commit(plan);
			await waitForBlockedQuery(["select"]);
			releaseBlocker?.();
			const [managementResult, configurationResult] = await Promise.all([
				managementCommit,
				configurationCommit,
			]);
			expect([
				(managementResult as { outcome: string }).outcome,
				(configurationResult as { outcome: string }).outcome,
			]).toEqual(expect.arrayContaining(["accepted", "stale"]));
		} finally {
			releaseBlocker?.();
			await Promise.allSettled([
				blockerTask,
				...(managementCommit ? [managementCommit] : []),
				...(configurationCommit ? [configurationCommit] : []),
			]);
			await adminClient.unsafe(
				"drop trigger if exists pause_agent_management_update on platform.agent_applications",
			);
			await adminClient.unsafe(
				"drop function if exists platform.pause_agent_management_update()",
			);
			await blocker.end();
		}
	});

	it("returns the same result for concurrent same-key commits", async () => {
		await clearDatabase();
		await seed();
		const first = openTransaction();
		const second = openTransaction();
		let readCount = 0;
		let releaseReads: (() => void) | undefined;
		const bothRead = new Promise<void>((resolve) => {
			releaseReads = resolve;
		});
		const barrier = (adapter: PostgresAgentConfigurationTransactionV1) => ({
			async read(
				input: Parameters<AgentConfigurationTransactionPortV1["read"]>[0],
			) {
				const result = await adapter.read(input);
				readCount += 1;
				if (readCount === 2) releaseReads?.();
				await bothRead;
				return result;
			},
			commit: adapter.commit.bind(adapter),
		});
		const command = {
			schemaVersion: 2 as const,
			agentId: "agent_01",
			idempotencyKey: "same-key-concurrent",
			requestId: "request_same_key",
			traceId: "trace_same_key",
			changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
		};
		const results = await Promise.all([
			useCase(barrier(first)).update(command, actor),
			useCase(barrier(second)).update(command, actor),
		]);
		expect(results[0]).toEqual(results[1]);
		expect(await snapshot()).toMatchObject({
			currentRevision: 8,
			configurationCount: 2,
			idempotencyCount: 1,
			outboxCount: 1,
			auditCount: 1,
		});
	});

	it("rejects stale base, access, and authorization predicates without effects", async () => {
		const plan = await captureAccessPlan();
		for (const stale of ["base", "access", "authorization"] as const) {
			await clearDatabase();
			await seed();
			if (stale === "base") {
				const revision = {
					...structuredClone(agentConfigurationConformanceRecordV1),
					revision: 8,
				};
				await adminClient`
					insert into platform.agent_configuration_revisions
						(agent_id, revision, source_reference, created_at, configuration)
					values ('agent_01', 8, 'template_01', ${occurredAt},
						${adminClient.json(revision as never)})
				`;
				await adminClient`
					update platform.agents set current_configuration_revision = 8
					where id = 'agent_01'
				`;
			} else if (stale === "access") {
				await adminClient`
					update platform.agent_applications set management_revision = 12
					where agent_id = 'agent_01'
				`;
			} else {
				await adminClient`
					update platform.agents set authorization_revision = 'authorization_10'
					where id = 'agent_01'
				`;
			}
			await expect(openTransaction().commit(plan)).resolves.toEqual({
				outcome: "stale",
			});
			const [counts] = await adminClient`
				select
					(select count(*) from platform.idempotency_records) as idempotency_count,
					(select count(*) from platform.outbox_items) as outbox_count,
					(select count(*) from platform.audit_events) as audit_count
			`;
			expect(Number(counts?.idempotency_count)).toBe(0);
			expect(Number(counts?.outbox_count)).toBe(0);
			expect(Number(counts?.audit_count)).toBe(0);
		}
	});

	it("scopes replay by Agent, actor, key, and digest", async () => {
		await clearDatabase();
		await seed();
		await seed("agent_02");
		const adapter = openTransaction();
		const command = {
			schemaVersion: 2 as const,
			agentId: "agent_01",
			idempotencyKey: "scope-key",
			requestId: "request_scope",
			traceId: "trace_scope",
			changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
		};
		const result = await useCase(adapter).update(command, actor);
		const [record] = await adminClient`
			select request_digest from platform.idempotency_records
			where scope_id = 'agent_01' and actor_id = 'owner_01'
		`;
		const digest = String(record?.request_digest);
		await expect(
			adapter.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "scope-key",
				requestDigest: digest,
			}),
		).resolves.toEqual({ outcome: "replayed", result });
		await expect(
			adapter.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "scope-key",
				requestDigest: "f".repeat(64),
			}),
		).resolves.toEqual({ outcome: "idempotency_conflict" });
		for (const [agentId, actorId, key] of [
			["agent_02", "owner_01", "scope-key"],
			["agent_01", "owner_02", "scope-key"],
			["agent_01", "owner_01", "other-key"],
		] as const) {
			await expect(
				adapter.read({
					schemaVersion: 1,
					agentId,
					actorId,
					idempotencyKey: key,
					requestDigest: digest,
				}),
			).resolves.toMatchObject({ outcome: "ready" });
		}
		expect((await snapshot()).idempotencyCount).toBe(1);
	});
});

async function runtimeExpectation(query: PostgresAgentConfigurationQueryV1) {
	const authority = await query.readAuthority({
		agentId: "agent_01",
		actorId: "owner_01",
		organizationIds: [],
		isAdministrator: false,
	});
	if (authority.outcome !== "found")
		throw new Error("Expected fixture Owner authority");
	return {
		configurationRevision: authority.configuration.revision,
		management: authority.management,
	};
}

async function runtimePresentationFixture(record?: AgentConfigurationRecordV2) {
	await clearDatabase();
	const deployment = {
		...workloadDesiredFixture(1, "agent_01", "internal-only"),
		configRevision: 7,
	};
	const configuration = record ?? {
		...agentConfigurationConformanceRecordV1,
		source: {
			kind: "custom" as const,
			imageDigest: deployment.imageDigest,
			admissionRevision: "verified-image",
			interactionMode: "platform-adapter" as const,
			connectionEnabled: true,
		},
		modelConfiguration: null,
	};
	await seed("agent_01", configuration);
	const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
	adapters.push(query);
	const input = {
		expected: await runtimeExpectation(query),
		agentId: "agent_01",
		actorId: "owner_01",
		accountStatus: "active" as const,
		organizationIds: [],
		isAdministrator: false,
	};
	const version = {
		configuration,
		deployment,
	} as unknown as import("@agent-infra/platform-core").WorkloadVersionV1;
	const state = {
		schemaVersion: 1,
		agentId: "agent_01",
		sourceConfigurationRevision: 7,
		sourceLifecycleRevision: 1,
		revision: 1,
		fence: 1,
		phase: "ready",
		candidate: version,
		verified: version,
		verifiedRevision: 1,
		identity: { uid: "observed-uid", generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
		capabilities: { conversation: true, connection: false },
	} satisfies WorkloadReconciliationStateV1;
	const persist = async (value: unknown) => {
		await adminClient`insert into platform.workload_reconciliations (agent_id, revision, state, next_attempt_at) values ('agent_01', 1, ${adminClient.json(value as postgres.JSONValue)}, now()) on conflict (agent_id) do update set state = excluded.state`;
	};
	return { query, input, configuration, deployment, version, state, persist };
}

async function seedActiveCoOwnerSecrets() {
	const records = await createSecretRecordFixtureResolver().resolve({
		schemaVersion: 1,
		expected: [
			{ name: "BOT_TOKEN", secretId: "secret_bot_token" },
			{ name: "model:model_primary", secretId: "secret_model_primary" },
		].map((reference) => ({
			schemaVersion: 1,
			...reference,
			ownerType: "agent-owner",
			ownerId: "owner_02",
			agentId: "agent_01",
			secretVersion: 1,
			configurationRevision: 7,
			occurredAt: occurredAt.toISOString(),
		})),
	});
	if (!Array.isArray(records))
		throw new Error("Expected fixture Secret records");
	for (const value of records) {
		const pending = validatePlatformSecretRecordV1(value);
		const name = immutableSecretNameV1({
			schemaVersion: 1,
			agentId: pending.agentId,
			secretId: pending.secretId,
			secretVersion: pending.secretVersion,
			configRevision: pending.configRevision,
			ownerType: pending.ownerType,
			ownerId: pending.ownerId,
			name: pending.name,
			wrappingKeyVersion: pending.crypto.wrappingKeyVersion,
			lifecycleState: "active",
			failureRetryable: null,
			encryptedRecord: pending,
		});
		const record = validatePlatformSecretRecordV1({
			...pending,
			lifecycleState: "active",
			kubernetesSecretRef: {
				schemaVersion: 1,
				ownerType: pending.ownerType,
				ownerId: pending.ownerId,
				agentId: pending.agentId,
				secretId: pending.secretId,
				secretVersion: pending.secretVersion,
				configRevision: pending.configRevision,
				algorithmVersion: pending.crypto.algorithmVersion,
				wrappingAlgorithmVersion: pending.crypto.wrappingAlgorithmVersion,
				wrappingKeyVersion: pending.crypto.wrappingKeyVersion,
				name,
			},
			activationFence: {
				schemaVersion: 1,
				agentId: pending.agentId,
				secretId: pending.secretId,
				secretVersion: pending.secretVersion,
				configRevision: pending.configRevision,
				kubernetesSecretName: name,
				workloadUid: "observed-uid",
				workloadGeneration: 1,
				fence: 1,
			},
		});
		await adminClient`insert into platform.secret_records
			(agent_id,secret_id,secret_version,configuration_revision,owner_type,owner_id,name,lifecycle_state,dek_fingerprint,wrapping_key_version,record,created_at,updated_at)
			values (${record.agentId},${record.secretId},${record.secretVersion},${record.configRevision},${record.ownerType},${record.ownerId},${record.name},${record.lifecycleState},${record.crypto.dekFingerprint},${record.crypto.wrappingKeyVersion},${adminClient.json(record)},now(),now())`;
	}
}

describe("PostgreSQL Agent configuration query", () => {
	it("checks maintenance access against the original human creator and current ownership", async () => {
		await clearDatabase();
		await seed();
		await seed("second-agent");
		await adminClient`update platform.agent_applications set applicant_id = 'co-owner'
			where agent_id = 'second-agent'`;
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		const access = (actorId: string, agentId = "agent_01") =>
			query.readMaintenanceTerminalAccess({ agentId, actorId });
		await adminClient`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent_01', 'co-owner', now()), ('second-agent', 'co-owner', now())`;
		expect(await access("owner_01")).toBe(true);
		expect(await access("co-owner")).toBe(false);
		expect(await access("co-owner", "second-agent")).toBe(true);
		expect(await access("owner_01", "second-agent")).toBe(false);
		expect(await access("owner_01", "missing-agent")).toBe(false);

		for (const status of [
			"pending_approval",
			"rejected",
			"withdrawn",
		] as const) {
			await adminClient`update platform.agent_applications set status = ${status},
				approval_revision = null, desired_state = 'stopped', service_availability = null,
				workload_revision = 0, fence = 0, decision_reason = ${status === "rejected" ? "synthetic reason" : null}
				where agent_id = 'second-agent'`;
			expect(await access("co-owner", "second-agent")).toBe(false);
		}

		await adminClient`update platform.agent_applications set approval_revision = null,
			creation_channel = 'api', creator_principal_type = 'user', creator_principal_id = 'co-owner'
			where agent_id = 'agent_01'`;
		expect(await access("co-owner")).toBe(true);
		expect(await access("owner_01")).toBe(false);
		await adminClient`delete from platform.agent_owners where agent_id = 'agent_01' and owner_id = 'co-owner'`;
		expect(await access("co-owner")).toBe(false);

		await adminClient`update platform.agent_applications set creator_principal_type = 'application',
			creator_principal_id = 'owner_01' where agent_id = 'agent_01'`;
		expect(await access("owner_01")).toBe(false);
		await adminClient`delete from platform.agent_applications where agent_id = 'second-agent'`;
		expect(await access("co-owner", "second-agent")).toBe(false);
	});

	it("confirms only registered active applications for a new availability entry (#4283)", async () => {
		await adminClient`truncate platform.platform_applications cascade`;
		await adminClient`
			insert into platform.platform_applications
				(id, name, responsible_user_id, status, authorization_revision)
			values ('app_active', 'Active', 'owner_01', 'active', 'rev_1'),
				('app_disabled', 'Disabled', 'owner_01', 'disabled', 'rev_1')
		`;
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		await expect(
			query.confirmActiveApplications({
				agentId: "agent_01",
				applicationIds: [
					"app_active",
					"app_disabled",
					"app_missing",
					"owner_01",
				],
			}),
		).resolves.toEqual(["app_active"]);
		for (const applicationIds of [[], [""], ["a\0b"]])
			await expect(
				query.confirmActiveApplications({
					agentId: "agent_01",
					applicationIds,
				}),
			).rejects.toBeInstanceOf(AgentConfigurationStoreError);
	});

	it("projects a persisted multi-service manifest as source material", async () => {
		await clearDatabase();
		const manifest = '{"schemaVersion":1,"entryServiceName":"api"}';
		const record: AgentConfigurationRecordV2 = {
			...structuredClone(agentConfigurationConformanceRecordV1),
			source: {
				kind: "custom",
				imageDigest: `sha256:${"b".repeat(64)}`,
				admissionRevision: "multi-service-policy-1",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				connectionEnabled: false,
				manifest,
			},
			modelConfiguration: null,
		};
		await seed("agent_01", record);
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);

		await expect(
			query.read({
				agentId: "agent_01",
				actorId: "owner_01",
				organizationIds: [],
				isAdministrator: false,
				intent: "discover",
			}),
		).resolves.toMatchObject({
			outcome: "found",
			configuration: {
				source: {
					kind: "custom",
					interactionMode: "self-managed",
					identityResponsibility: "self-managed",
					connectionEnabled: false,
					manifest,
				},
			},
		});
	});

	it.each(["availability", "owners", "owners+availability"] as const)(
		"gates the old runtime with active coOwner env/model Secrets after %s changes",
		async (change) => {
			const record: AgentConfigurationRecordV2 = {
				...agentConfigurationConformanceRecordV1,
				source: {
					...agentConfigurationConformanceRecordV1.source,
					imageDigest: `sha256:${"1".repeat(64)}`,
				},
				secrets: [
					{
						name: "BOT_TOKEN",
						secretId: "secret_bot_token",
						isSet: true,
						version: 1,
					},
				],
			};
			const { query, input, state, persist } =
				await runtimePresentationFixture(record);
			await adminClient`insert into platform.agent_owners (agent_id,owner_id,created_at) values ('agent_01','owner_02',${occurredAt})`;
			await seedActiveCoOwnerSecrets();
			await persist(state);
			const store = openPostgresWorkloadReconciliationStoreV1({
				databaseUrl,
				retryDelayMs: 0,
				monitorDelayMs: 0,
			});
			adapters.push(store);
			const observeCurrent = async () =>
				store.runNext("test-worker", async (current) => {
					expect(
						current.secrets?.bindings.map(({ record: secret }) => {
							const decoded = validatePlatformSecretRecordV1(secret);
							return {
								name: decoded.name,
								ownerId: decoded.ownerId,
								lifecycleState: decoded.lifecycleState,
							};
						}),
					).toEqual([
						{
							name: "BOT_TOKEN",
							ownerId: "owner_02",
							lifecycleState: "active",
						},
						{
							name: "model:model_primary",
							ownerId: "owner_02",
							lifecycleState: "active",
						},
					]);
					if (!current.state) throw new Error("Expected a verified runtime");
					return current.state;
				});
			await observeCurrent();
			await expect(
				query.readRuntimePresentation({
					...input,
					expected: await runtimeExpectation(query),
				}),
			).resolves.toMatchObject({ capabilities: state.capabilities });
			const admission = new FakeAgentConfigurationAdmissionsV1({
				...agentConfigurationConformanceAdmissionsV1,
				authorizations: [
					{
						agentId: "agent_01",
						actorId: "owner_01",
						authorizationRevision: "authorization_9",
						accessAuthority: {
							...accessAuthority,
							state: { ...accessState, ownerIds: ["owner_01", "owner_02"] },
						},
					},
				],
			});
			const removesOwner = change !== "availability";
			await createAgentConfigurationUseCaseV1(
				{
					...dependencies(openTransaction()),
					authorizationAdmission: admission,
				},
				{ now: () => new Date(occurredAt) },
			).update(
				{
					schemaVersion: 2,
					agentId: "agent_01",
					idempotencyKey: "active-secret-access",
					requestId: "active-secret-access",
					traceId: "active-secret-access",
					changes: {
						...(removesOwner ? { coOwnerIds: [] } : {}),
						...(change !== "owners"
							? {
									availability: [{ kind: "user" as const, userId: "owner_02" }],
								}
							: {}),
					},
				},
				actor,
			);
			if (removesOwner) {
				const step = vi.fn();
				await expect(
					store.runNext("test-worker", async () => {
						step();
						throw new Error("Removed Secret owner reached reconciliation");
					}),
				).rejects.toThrow("Workload reconciliation persistence failed");
				expect(step).not.toHaveBeenCalled();
			} else {
				await observeCurrent();
			}
			// Refresh management and configuration expectations: the remaining Owner
			// must not see persisted ready state as current after Secret ownership changed.
			await expect(
				query.readRuntimePresentation({
					...input,
					expected: await runtimeExpectation(query),
				}),
			).resolves.toMatchObject({
				capabilities: removesOwner ? null : state.capabilities,
			});
			expect(await snapshot()).toMatchObject({
				currentRevision: removesOwner ? 8 : 7,
				configurationCount: removesOwner ? 2 : 1,
				outboxCount: removesOwner ? 1 : 0,
			});
			expect(
				await adminClient`select state from platform.workload_reconciliations where agent_id='agent_01'`,
			).toMatchObject([
				{ state: { phase: "ready", sourceConfigurationRevision: 7 } },
			]);
			expect(
				await adminClient`select name,owner_id,lifecycle_state from platform.secret_records order by name`,
			).toEqual([
				{ name: "BOT_TOKEN", owner_id: "owner_02", lifecycle_state: "active" },
				{
					name: "model:model_primary",
					owner_id: "owner_02",
					lifecycle_state: "active",
				},
			]);
			expect(
				await adminClient`select action from platform.audit_events where action like 'agent.%'`,
			).toMatchObject([{ action: "agent.access.updated" }]);
		},
	);

	it("projects a verified self-managed path binding through the persistent reader", async () => {
		const workload = {
			...workloadDesiredFixture(1, "agent_01", "self-managed"),
			configRevision: 7,
		};
		const configuration = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom" as const,
				imageDigest: workload.imageDigest,
				admissionRevision: "verified-image",
				interactionMode: "self-managed" as const,
				identityResponsibility: "self-managed" as const,
				connectionEnabled: false,
			},
			modelConfiguration: null,
		} as unknown as AgentConfigurationRecordV2;
		const { query, input, version, state, persist } =
			await runtimePresentationFixture(configuration);
		const prefix = `agent-${createHash("sha256").update("agent_01").digest("hex").slice(0, 32)}`;
		const path = `/a/${prefix}/`;
		const verified = {
			...version,
			deployment: {
				...workload,
				route: {
					...workload.route,
					name: prefix,
					exposure: "self-managed",
					interactionOrigin: {
						schemaVersion: 1,
						origin: "https://apps.example.test",
					},
					interactionPath: path,
				},
			},
		};
		await persist({ ...state, candidate: verified, verified });
		await expect(query.readRuntimePresentation(input)).resolves.toMatchObject({
			outcome: "found",
			interactionUrl: `https://apps.example.test${path}`,
		});
		await expect(
			query.readRuntimePresentation({ ...input, actorId: "unrelated" }),
		).resolves.toEqual({ outcome: "unavailable" });
	});

	it("presents only current subject-scoped verified runtime capabilities and never invents an interaction URL", async () => {
		const { query, input, configuration, deployment, version, state, persist } =
			await runtimePresentationFixture();
		const withoutRuntime = {
			outcome: "found",
			sourceReference: deployment.imageDigest,
			channels: [],
			capabilities: null,
			interactionUrl: null,
		};
		await expect(query.readRuntimePresentation(input)).resolves.toEqual(
			withoutRuntime,
		);
		await persist(state);
		await expect(query.readRuntimePresentation(input)).resolves.toEqual({
			...withoutRuntime,
			capabilities: state.capabilities,
		});
		for (const accountStatus of ["disabled", "revoked"] as const) {
			await expect(
				query.readRuntimePresentation({ ...input, accountStatus }),
			).resolves.toEqual({ outcome: "unavailable" });
		}
		await expect(
			query.readRuntimePresentation({ ...input, actorId: "unrelated" }),
		).resolves.toEqual({ outcome: "unavailable" });
		const { capabilities: _capabilities, ...noCapabilities } = state;
		for (const invalid of [
			noCapabilities,
			{ ...state, phase: "promoting" },
			{ ...state, fence: 2 },
			{ ...state, sourceLifecycleRevision: 2 },
			{ ...state, sourceConfigurationRevision: 8 },
			{ ...state, verifiedRevision: null },
			{ ...state, identity: null },
			{
				...state,
				candidate: {
					...version,
					deployment: {
						...deployment,
						route: { ...deployment.route, exposure: "self-managed" },
					},
				},
			},
			{
				...state,
				candidate: {
					...version,
					configuration: { ...configuration, revision: 99 },
				},
			},
		]) {
			await persist(invalid);
			await expect(query.readRuntimePresentation(input)).resolves.toEqual(
				withoutRuntime,
			);
		}
		await persist(state);
		await adminClient`update platform.agent_applications set status = 'stopped', service_availability = null, desired_state = 'stopped' where agent_id = 'agent_01'`;
		await expect(query.readRuntimePresentation(input)).resolves.toEqual({
			outcome: "stale",
		});
		input.expected = await runtimeExpectation(query);
		await expect(query.readRuntimePresentation(input)).resolves.toEqual(
			withoutRuntime,
		);
		await adminClient`update platform.agent_applications set status = 'available', service_availability = 'ready', desired_state = 'running' where agent_id = 'agent_01'`;
		await adminClient`insert into platform.agent_availability (agent_id, target_type, target_id) values ('agent_01', 'user', 'viewer')`;
		input.expected = await runtimeExpectation(query);
		await expect(
			query.readRuntimePresentation({ ...input, actorId: "viewer" }),
		).resolves.toEqual({ ...withoutRuntime, capabilities: state.capabilities });
		await adminClient`delete from platform.agent_availability where agent_id = 'agent_01'`;
		await expect(
			query.readRuntimePresentation({ ...input, actorId: "viewer" }),
		).resolves.toEqual({ outcome: "unavailable" });
	});

	it("keeps verified Runtime capabilities after a channel-only revision and binds channels to the configuration revision (ADR-0028)", async () => {
		const { query, input, deployment, state, persist } =
			await runtimePresentationFixture();
		await persist(state);
		await useCase(openTransaction()).update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "presentation-channel-only",
				requestId: "presentation-channel-only",
				traceId: "presentation-channel-only",
				changes: {
					channels: [
						{
							kind: "wecom_bot",
							enabled: true,
							bindingReference: "binding_01",
						},
					],
				},
			},
			actor,
		);
		// The caller's expected snapshot still compares the configuration revision.
		await expect(query.readRuntimePresentation(input)).resolves.toEqual({
			outcome: "stale",
		});
		const expected = await runtimeExpectation(query);
		expect(expected.configurationRevision).toBe(8);
		await expect(
			query.readRuntimePresentation({ ...input, expected }),
		).resolves.toEqual({
			outcome: "found",
			sourceReference: deployment.imageDigest,
			channels: [{ kind: "wecom_bot", status: "binding" }],
			capabilities: state.capabilities,
			interactionUrl: null,
		});
	});

	// #3304：漂移恢复只推进 Workload revision，verified 部署保留产生它的修订（#1480）。
	it("presents the pre-drift capabilities after the PostgreSQL Workload Store recovers a drift", async () => {
		const { query, input, deployment, state, persist } =
			await runtimePresentationFixture();
		const capabilities = {
			modelSelection: true,
			attachments: true,
			resultFiles: true,
			nativeMetadata: true,
		};
		await persist({ ...state, capabilities });
		const found = {
			outcome: "found",
			sourceReference: deployment.imageDigest,
			channels: [],
			capabilities,
			interactionUrl: null,
		};
		await expect(query.readRuntimePresentation(input)).resolves.toEqual(found);
		const store = openPostgresWorkloadReconciliationStoreV1({
			databaseUrl,
			retryDelayMs: 0,
			monitorDelayMs: 0,
		});
		adapters.push(store);
		const health: ("healthy" | "drifted")[] = ["drifted"];
		const runtime: WorkloadRuntimePortV1 = {
			capabilities: async () => structuredClone(capabilities),
			preflight: async () => {
				throw new Error("Drift recovery must not re-run preflight");
			},
			closeRoute: async () => undefined,
			apply: async () => ({ uid: "observed-uid", generation: 2 }),
			observe: async () => health.shift() ?? "healthy",
			activateSecrets: async () => "active",
			promote: async () => undefined,
			discardUnactivatedSecrets: async () => true,
			cleanup: async () => true,
		};
		const worker = createWorkloadReconciliationV1({ store, runtime });
		const phases: string[] = [];
		const read = async () => {
			const [row] = await adminClient<
				{ revision: string; state: WorkloadReconciliationStateV1 }[]
			>`select revision::text, state from platform.workload_reconciliations where agent_id = 'agent_01'`;
			if (!row) throw new Error("Expected a persisted Workload state");
			return row;
		};
		for (let step = 0; step < 5; step++) {
			await expect(worker.tick("test-worker")).resolves.toBe("advanced");
			phases.push((await read()).state.phase);
			if (step === 0) {
				// 恢复期间管理可用性为 updating，投影按当前快照不给出能力。
				input.expected = await runtimeExpectation(query);
				await expect(query.readRuntimePresentation(input)).resolves.toEqual({
					...found,
					capabilities: null,
				});
			}
		}
		expect(phases).toEqual([
			"applying",
			"observing",
			"activating",
			"promoting",
			"ready",
		]);
		const recovered = await read();
		expect(recovered.revision).toBe("2");
		expect(recovered.state).toMatchObject({
			phase: "ready",
			revision: 2,
			verifiedRevision: 2,
			verified: { deployment: { workloadRevision: 1, fence: 1 } },
			capabilities,
		});
		input.expected = await runtimeExpectation(query);
		expect(input.expected.management.serviceAvailability).toBe("ready");
		await expect(query.readRuntimePresentation(input)).resolves.toEqual(found);
	});

	it("projects an already persisted drift-recovered Workload without restarting the Agent", async () => {
		const { query, input, deployment, version, state } =
			await runtimePresentationFixture();
		// 固定环境回读的形态：revision=verifiedRevision=3，verified 部署修订仍为 2。
		const persisted = (
			workloadRevision: number,
			changes: Partial<WorkloadReconciliationStateV1> = {},
		) => {
			const verified = {
				...version,
				deployment: { ...deployment, workloadRevision },
			};
			return {
				...state,
				revision: 3,
				verifiedRevision: 3,
				candidate: verified,
				verified,
				...changes,
			};
		};
		const write = (value: unknown) =>
			adminClient`insert into platform.workload_reconciliations (agent_id, revision, state, next_attempt_at) values ('agent_01', 3, ${adminClient.json(value as postgres.JSONValue)}, now()) on conflict (agent_id) do update set revision = excluded.revision, state = excluded.state`;
		await write(persisted(2));
		await expect(query.readRuntimePresentation(input)).resolves.toMatchObject({
			outcome: "found",
			capabilities: state.capabilities,
		});
		for (const invalid of [
			persisted(4),
			persisted(2, { verifiedRevision: 2 }),
			persisted(2, { fence: 2 }),
			{
				...persisted(2),
				candidate: {
					...version,
					deployment: { ...deployment, workloadRevision: 3 },
				},
			},
		]) {
			await write(invalid);
			await expect(query.readRuntimePresentation(input)).resolves.toMatchObject(
				{ outcome: "found", capabilities: null },
			);
		}
	});

	it("uses current user API grants for runtime presentation without Browser Owner/admin fallback", async () => {
		const { query, input, state, persist } = await runtimePresentationFixture();
		await persist(state);
		const api = {
			...input,
			actorId: "api-reader",
			isAdministrator: false,
			intent: "api_metadata" as const,
		};
		await expect(query.readRuntimePresentation(api)).resolves.toEqual({
			outcome: "unavailable",
		});
		await expect(
			query.readRuntimePresentation({ ...input, intent: "api_metadata" }),
		).resolves.toEqual({ outcome: "unavailable" });
		await expect(
			query.readRuntimePresentation({ ...api, isAdministrator: true }),
		).resolves.toEqual({ outcome: "unavailable" });
		await adminClient`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values('agent_01','application','api-reader','use','api-grant')`;
		await expect(query.readRuntimePresentation(api)).resolves.toEqual({
			outcome: "unavailable",
		});
		await adminClient`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values('agent_01','user','api-reader','use','api-grant')`;
		await expect(query.readRuntimePresentation(api)).resolves.toEqual({
			outcome: "unavailable",
		});
		await adminClient`insert into platform.agent_availability(agent_id,target_type,target_id) values('agent_01','user','api-reader')`;
		api.expected = await runtimeExpectation(query);

		await expect(query.readRuntimePresentation(api)).resolves.toMatchObject({
			outcome: "found",
			capabilities: state.capabilities,
		});
		await expect(
			query.readRuntimePresentation({ ...api, actorId: "another-user" }),
		).resolves.toEqual({ outcome: "unavailable" });
		await expect(
			query.readRuntimePresentation({ ...api, accountStatus: "disabled" }),
		).resolves.toEqual({ outcome: "unavailable" });
		await adminClient`update platform.agent_principal_grants set revoked_at=clock_timestamp() where principal_type='user' and principal_id='api-reader'`;
		await expect(query.readRuntimePresentation(api)).resolves.toEqual({
			outcome: "unavailable",
		});
	});

	it("rejects a newer configuration and runtime instead of mixing them into an earlier projection", async () => {
		const { query, input, configuration, state, persist } =
			await runtimePresentationFixture();
		await persist(state);
		const upstream = await query.read({ ...input, intent: "discover" });
		expect(upstream).toMatchObject({
			outcome: "found",
			configuration: { revision: 7 },
		});
		await expect(query.readRuntimePresentation(input)).resolves.toMatchObject({
			outcome: "found",
			capabilities: state.capabilities,
		});
		const nextDeployment = {
			...workloadDesiredFixture(2, "agent_01", "internal-only"),
			configRevision: 8,
			fence: 1,
		};
		const nextDigest = nextDeployment.imageDigest;
		const nextConfiguration = {
			...configuration,
			revision: 8,
			source: { ...configuration.source, imageDigest: nextDigest },
		};
		const nextVersion = {
			configuration: nextConfiguration,
			deployment: nextDeployment,
		};
		const nextState = {
			...state,
			revision: 2,
			sourceConfigurationRevision: 8,
			verifiedRevision: 2,
			candidate: nextVersion,
			verified: nextVersion,
			capabilities: {
				conversation: true,
				modelSelection: true,
				connection: true,
			},
		};
		await adminClient.begin(async (transaction) => {
			await transaction`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, created_at, configuration) values ('agent_01', 8, ${nextDigest}, ${occurredAt}, ${transaction.json(nextConfiguration as postgres.JSONValue)})`;
			await transaction`update platform.agents set current_configuration_revision = 8 where id = 'agent_01'`;
			await transaction`update platform.workload_reconciliations set revision = 2, state = ${transaction.json(nextState as postgres.JSONValue)} where agent_id = 'agent_01'`;
		});
		await expect(query.readRuntimePresentation(input)).resolves.toEqual({
			outcome: "stale",
		});
		input.expected = await runtimeExpectation(query);
		await expect(query.readRuntimePresentation(input)).resolves.toEqual({
			outcome: "found",
			sourceReference: nextDigest,
			channels: [],
			capabilities: nextState.capabilities,
			interactionUrl: null,
		});
	});

	it("rejects same-revision management changes and hides revoked access before reporting staleness", async () => {
		const { query, input, state, persist } = await runtimePresentationFixture();
		await persist(state);
		await adminClient`insert into platform.agent_availability (agent_id, target_type, target_id) values ('agent_01', 'user', 'viewer')`;
		input.expected = await runtimeExpectation(query);
		const viewer = { ...input, actorId: "viewer" };
		await expect(query.readRuntimePresentation(viewer)).resolves.toMatchObject({
			outcome: "found",
			capabilities: state.capabilities,
		});
		await adminClient`update platform.agent_applications set service_availability = 'updating' where agent_id = 'agent_01'`;
		const current = await runtimeExpectation(query);
		expect(current.configurationRevision).toBe(
			input.expected.configurationRevision,
		);
		expect(current.management.revision).toBe(
			input.expected.management.revision,
		);
		await expect(query.readRuntimePresentation(viewer)).resolves.toEqual({
			outcome: "stale",
		});
		await expect(
			query.readRuntimePresentation({ ...input, expected: current }),
		).resolves.toEqual({
			outcome: "found",
			sourceReference: state.verified.configuration.source.imageDigest,
			channels: [],
			capabilities: null,
			interactionUrl: null,
		});
		await adminClient`delete from platform.agent_availability where agent_id = 'agent_01'`;
		await expect(query.readRuntimePresentation(viewer)).resolves.toEqual({
			outcome: "unavailable",
		});
	});

	// #2910：企微渠道状态只取当前 Agent、当前绑定引用的连接与会话事实，不受其他 Agent 或旧引用影响。
	it("projects WeCom channel status only from the current Agent binding facts", async () => {
		const channels = [
			{ kind: "wecom_bot" as const, bindingReference: "bot_ref" },
			{ kind: "wecom_app" as const, bindingReference: "app_ref" },
		];
		const record = {
			...agentConfigurationConformanceRecordV1,
			source: {
				kind: "custom" as const,
				imageDigest: workloadDesiredFixture(1, "agent_01", "internal-only")
					.imageDigest,
				admissionRevision: "verified-image",
				interactionMode: "platform-adapter" as const,
				connectionEnabled: true,
			},
			modelConfiguration: null,
			channels,
		};
		const { query, input } = await runtimePresentationFixture(record);
		await seed("agent_02", { ...record, agentId: "agent_02" });
		const statuses = async (actorId = "owner_01") => {
			const result = await query.readRuntimePresentation({
				...input,
				actorId,
			});
			return result.outcome === "found"
				? Object.fromEntries(
						result.channels.map(({ kind, status }) => [kind, status]),
					)
				: result;
		};
		const connection = (
			botId: string,
			agentId: string,
			reference: string,
			status: string,
			lease = "1 minute",
		) =>
			adminClient`insert into platform.wecom_connections (bot_id,agent_id,binding_reference,holder_id,fence,lease_until,status)
				values (${botId},${agentId},${reference},'worker',1,clock_timestamp() + ${lease}::interval,${status})
				on conflict (bot_id) do update set agent_id=excluded.agent_id,binding_reference=excluded.binding_reference,lease_until=excluded.lease_until,status=excluded.status`;
		const session = (
			sessionId: string,
			agentId: string,
			kind: string,
			status: string,
			botId: string | null,
			callbackVerified: boolean,
		) =>
			adminClient`insert into platform.wecom_setup_sessions (session_id,agent_id,actor_id,configuration_revision,authorization_revision,state_digest,expires_at,status,kind,bot_id,callback_verified_at)
				values (${sessionId},${agentId},'owner_01',7,'authorization_9',${"a".repeat(64)},now() + interval '5 minutes',${status},${kind},${botId},case when ${callbackVerified}::boolean then clock_timestamp() end)`;

		// 已配置但尚无连接事实：未证实，不能显示为已绑定。
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "binding",
			wecom_app: "binding",
		});
		// 其他 Agent 同一绑定引用的连接与会话、本 Agent 旧绑定引用的连接都不参与。
		await connection("bot_foreign", "agent_02", "bot_ref", "connected");
		await connection("bot_old", "agent_01", "old_ref", "connected");
		await session("app_ref", "agent_02", "wecom_app", "active", null, true);
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "binding",
			wecom_app: "binding",
		});
		await adminClient`delete from platform.wecom_setup_sessions where session_id = 'app_ref'`;

		await connection("bot_01", "agent_01", "bot_ref", "verifying");
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "binding",
			wecom_app: "binding",
		});
		await connection("bot_01", "agent_01", "bot_ref", "connected");
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "bound",
			wecom_app: "binding",
		});
		// 租约失效后残留的 connected 不能证明仍在连接。
		await connection("bot_01", "agent_01", "bot_ref", "connected", "-1 second");
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "failed",
			wecom_app: "binding",
		});
		await connection("bot_01", "agent_01", "bot_ref", "auth_failed");
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "failed",
			wecom_app: "binding",
		});

		// 托管绑定只认会话记录的机器人；会话失效即连接异常。
		await connection("bot_01", "agent_01", "bot_ref", "connected");
		await session(
			"bot_ref",
			"agent_01",
			"wecom_bot",
			"active",
			"bot_02",
			false,
		);
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "binding",
			wecom_app: "binding",
		});
		await adminClient`update platform.wecom_setup_sessions set bot_id = 'bot_01' where session_id = 'bot_ref'`;
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "bound",
			wecom_app: "binding",
		});
		await adminClient`update platform.wecom_setup_sessions set status = 'cancelled' where session_id = 'bot_ref'`;
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "failed",
			wecom_app: "binding",
		});

		// 自建应用：激活且回调已验证为已绑定；探测行释放后的 disconnected 不影响。
		await session(
			"app_ref",
			"agent_01",
			"wecom_app",
			"active",
			"app:probe",
			true,
		);
		await connection(
			"app:probe",
			"agent_01",
			"app_ref",
			"disconnected",
			"-1 second",
		);
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "failed",
			wecom_app: "bound",
		});
		await connection("app:probe", "agent_01", "app_ref", "auth_failed");
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "failed",
			wecom_app: "failed",
		});
		await adminClient`update platform.wecom_connections set status = 'disconnected' where bot_id = 'app:probe'`;
		await adminClient`update platform.wecom_setup_sessions set callback_verified_at = null where session_id = 'app_ref'`;
		await expect(statuses()).resolves.toEqual({
			wecom_bot: "failed",
			wecom_app: "failed",
		});

		// 不可见的主体拿不到任何渠道事实。
		await expect(statuses("unrelated")).resolves.toEqual({
			outcome: "unavailable",
		});
	});

	it("returns current admission authority to Owners and the narrow rescue marker", async () => {
		await clearDatabase();
		await seed();
		const legacy = {
			...agentConfigurationConformanceRecordV1,
			schemaVersion: 1,
			actions: [],
			actionSetRevision: "old-policy",
		};
		await adminClient`update platform.agent_configuration_revisions set configuration = ${adminClient.json(legacy as unknown as postgres.JSONValue)} where agent_id = 'agent_01'`;
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		const input = {
			agentId: "agent_01",
			actorId: "owner_01",
			organizationIds: [],
			isAdministrator: false,
		};
		await expect(query.readAuthority(input)).resolves.toMatchObject({
			outcome: "found",
			configuration: agentConfigurationConformanceRecordV1,
			management: { agentId: "agent_01", ownerIds: ["owner_01"] },
			authorizationRevision: "authorization_9",
		});
		for (const changes of [
			{ actorId: "administrator", isAdministrator: true },
			{ actorId: "user_03", organizationIds: ["org_platform"] },
			{ agentId: "agent_missing" },
		]) {
			await expect(
				query.readAuthority({ ...input, ...changes }),
			).resolves.toEqual({ outcome: "unavailable" });
		}
		// The rescue marker only admits the access-only path to Core; the Core
		// policy still rejects it while an active Owner remains.
		await expect(
			query.readAuthority({
				...input,
				actorId: "administrator",
				isAdministrator: true,
				allowAdministratorRescue: true,
			}),
		).resolves.toMatchObject({ outcome: "found" });
		await adminClient`delete from platform.agent_owners where agent_id = 'agent_01' and owner_id = 'owner_01'`;
		await expect(
			query.readAuthority({ ...input, isAdministrator: true }),
		).resolves.toEqual({ outcome: "unavailable" });
		await expect(
			query.readAuthority({ ...input, organizationIds: [""] }),
		).rejects.toThrow(AgentConfigurationStoreError);
	});

	it("returns versioned admission authority for keyless (V3) records with the same Owner scoping (#2401)", async () => {
		await clearDatabase();
		await seed("agent_01", keylessRecord());
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		const input = {
			agentId: "agent_01",
			actorId: "owner_01",
			organizationIds: [],
			isAdministrator: false,
		};
		await expect(query.readVersionedAuthority(input)).resolves.toMatchObject({
			outcome: "found",
			configuration: { schemaVersion: 3, agentId: "agent_01" },
			management: { agentId: "agent_01", ownerIds: ["owner_01"] },
			authorizationRevision: "authorization_9",
		});
		// 授权范围与 V2 完全相同：非 Owner、无救援标记的管理员、不存在的 Agent 一律不可见。
		for (const changes of [
			{ actorId: "administrator", isAdministrator: true },
			{ actorId: "user_03", organizationIds: ["org_platform"] },
			{ agentId: "agent_missing" },
		]) {
			await expect(
				query.readVersionedAuthority({ ...input, ...changes }),
			).resolves.toEqual({ outcome: "unavailable" });
		}
		// 旧消费者（企微绑定等）仍只接收 V2，直到各自的生命周期接收 V3。
		await expect(query.readAuthority(input)).resolves.toEqual({
			outcome: "unavailable",
		});
	});

	it("returns one redacted domain projection and hides missing or forbidden Agents", async () => {
		await clearDatabase();
		await seed();
		await adminClient`
			insert into platform.agent_availability (agent_id, target_type, target_id)
			values ('agent_01', 'organization', 'org_platform')
		`;
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		const found = await query.read({
			agentId: "agent_01",
			actorId: "member_01",
			organizationIds: ["org_platform"],
			isAdministrator: false,
			intent: "discover",
		});
		expect(found).toMatchObject({
			outcome: "found",
			configuration: {
				agentId: "agent_01",
				revision: 7,
				source: { kind: "standard", templateId: "template_01" },
				ownerIds: ["owner_01"],
				defaultModelOptionId: "model_primary",
				modelOptions: [
					{
						optionId: "model_primary",
						endpointId: "endpoint_01",
					},
				],
				secrets: [],
			},
		});
		expect(JSON.stringify(found)).not.toMatch(
			/secret_model_primary|sha256:|image_policy_7|binding_01/,
		);
		const forbidden = await query.read({
			agentId: "agent_01",
			actorId: "outsider",
			organizationIds: [],
			isAdministrator: false,
			intent: "discover",
		});
		const missing = await query.read({
			agentId: "agent_missing",
			actorId: "outsider",
			organizationIds: [],
			isAdministrator: false,
			intent: "discover",
		});
		expect(forbidden).toEqual({ outcome: "unavailable" });
		expect(missing).toEqual(forbidden);
	});

	it("fails closed on legacy NULL and malicious configuration, authorization, or replay records", async () => {
		await clearDatabase();
		await seed();
		const transaction = openTransaction();
		await adminClient`
			update platform.agent_configuration_revisions
			set configuration = null where agent_id = 'agent_01' and revision = 7
		`;
		await expect(
			transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "legacy-key",
				requestDigest: "0".repeat(64),
			}),
		).resolves.toEqual({ outcome: "missing" });

		await clearDatabase();
		await seed();
		await adminClient`
			update platform.agents set authorization_revision = null
			where id = 'agent_01'
		`;
		await expect(
			transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "legacy-authorization-key",
				requestDigest: "0".repeat(64),
			}),
		).rejects.toEqual(expect.any(AgentConfigurationStoreError));

		await clearDatabase();
		await seed();
		await adminClient`
			update platform.agent_configuration_revisions
			set configuration = configuration || '{"plaintext":"database-secret"}'::jsonb
			where agent_id = 'agent_01' and revision = 7
		`;
		await expect(
			transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "malicious-key",
				requestDigest: "0".repeat(64),
			}),
		).rejects.toEqual(expect.any(AgentConfigurationStoreError));
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		await expect(
			query.read({
				agentId: "agent_01",
				actorId: "owner_01",
				organizationIds: [],
				isAdministrator: false,
				intent: "manage",
			}),
		).rejects.toMatchObject({
			name: "AgentConfigurationStoreError",
			message: "Agent configuration persistence unavailable",
		});

		await clearDatabase();
		await seed();
		await adminClient`
			update platform.agent_configuration_revisions
			set source_reference = 'template_tampered'
			where agent_id = 'agent_01' and revision = 7
		`;
		await expect(
			transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "tampered-source-key",
				requestDigest: "0".repeat(64),
			}),
		).rejects.toEqual(expect.any(AgentConfigurationStoreError));

		await clearDatabase();
		await seed();
		const digest = "a".repeat(64);
		await adminClient`
			insert into platform.idempotency_records
				(id, scope_type, scope_id, actor_id, command_type, idempotency_key,
				 request_digest, status, result, created_at, updated_at)
			values ('malicious_replay', 'agent', 'agent_01', 'owner_01',
				'agent.configuration.update.v1', 'malicious-replay-key', ${digest},
				'completed', ${adminClient.json({
					schemaVersion: 1,
					agentId: "agent_01",
					revision: 8,
					changedFields: ["environment"],
					plaintext: "database-secret",
				})}, ${occurredAt}, ${occurredAt})
		`;
		await expect(
			transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "malicious-replay-key",
				requestDigest: digest,
			}),
		).rejects.toMatchObject({
			name: "AgentConfigurationStoreError",
			message: "Agent configuration persistence unavailable",
		});

		await adminClient`
			insert into platform.idempotency_records
				(id, scope_type, scope_id, actor_id, command_type, idempotency_key,
				 request_digest, status, result, created_at, updated_at)
			values ('cross_agent_replay', 'agent', 'agent_01', 'owner_01',
				'agent.configuration.update.v1', 'cross-agent-replay-key', ${digest},
				'completed', ${adminClient.json({
					schemaVersion: 1,
					agentId: "agent_02",
					revision: 8,
					changedFields: ["environment"],
				})}, ${occurredAt}, ${occurredAt})
		`;
		await expect(
			transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "cross-agent-replay-key",
				requestDigest: digest,
			}),
		).rejects.toMatchObject({
			name: "AgentConfigurationStoreError",
			message: "Agent configuration persistence unavailable",
		});

		await clearDatabase();
		await seed();
		await adminClient`
			update platform.agent_owners set owner_id = ${"a".repeat(1025)}
			where agent_id = 'agent_01'
		`;
		const boundedQuery = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(boundedQuery);
		await expect(
			boundedQuery.read({
				agentId: "agent_01",
				actorId: "owner_01",
				organizationIds: [],
				isAdministrator: true,
				intent: "manage",
			}),
		).rejects.toMatchObject({ name: "AgentConfigurationStoreError" });
	});

	it("binds decoded configuration identity to the selected Agent row", async () => {
		await clearDatabase();
		await seed();
		const transaction = openTransaction();
		const query = new PostgresAgentConfigurationQueryV1({ databaseUrl });
		adapters.push(query);
		await adminClient`
			alter table platform.agent_configuration_revisions
			drop constraint agent_configuration_identity_matches
		`;
		try {
			await adminClient`
				update platform.agent_configuration_revisions
				set configuration = jsonb_set(
					configuration, '{agentId}', '"agent_other"'::jsonb
				)
				where agent_id = 'agent_01' and revision = 7
			`;
			await expect(
				transaction.read({
					schemaVersion: 1,
					agentId: "agent_01",
					actorId: "owner_01",
					idempotencyKey: "mismatched-identity",
					requestDigest: "0".repeat(64),
				}),
			).rejects.toMatchObject({ name: "AgentConfigurationStoreError" });
			await expect(
				query.read({
					agentId: "agent_01",
					actorId: "owner_01",
					organizationIds: [],
					isAdministrator: true,
					intent: "manage",
				}),
			).rejects.toMatchObject({ name: "AgentConfigurationStoreError" });
		} finally {
			await clearDatabase();
			await adminClient.unsafe(`
				alter table platform.agent_configuration_revisions
				add constraint agent_configuration_identity_matches check (
					configuration is null or (
						jsonb_typeof(configuration) = 'object'
						and configuration @> jsonb_build_object(
							'schemaVersion', 1,
							'agentId', agent_id,
							'revision', revision
						)
					)
				)
			`);
		}
	});

	it("sanitizes PostgreSQL failures", async () => {
		const transaction = new PostgresAgentConfigurationTransactionV1({
			databaseUrl:
				"postgres://platform_user:database-secret@127.0.0.1:1/platform",
		});
		let failure: unknown;
		try {
			await transaction.read({
				schemaVersion: 1,
				agentId: "agent_01",
				actorId: "owner_01",
				idempotencyKey: "failure-key",
				requestDigest: "0".repeat(64),
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({
			name: "AgentConfigurationStoreError",
			code: "unavailable",
			message: "Agent configuration persistence unavailable",
		});
		expect(String(failure)).not.toMatch(
			/database-secret|127\.0\.0\.1|select|sql/i,
		);
		await transaction.close().catch(() => {});
	});
});

/** 带 Agent 默认 Relay Key 的标准 Agent 持久化为 V3：模型配置不含任何凭证（#2401）。 */
function keylessRecord(): typeof agentConfigurationConformanceRecordV1 {
	const record = structuredClone(agentConfigurationConformanceRecordV1);
	const model = record.modelConfiguration;
	if (!model) throw new Error("fixture model missing");
	return {
		...record,
		schemaVersion: 3,
		modelConfiguration: {
			...model,
			options: model.options.map(
				({ credential: _credential, ...option }) => option,
			),
		},
	} as unknown as typeof agentConfigurationConformanceRecordV1;
}

const keylessInput = {
	schemaVersion: 2 as const,
	agentId: "agent_01",
	idempotencyKey: "keyless-update",
	requestId: "request_keyless",
	traceId: "trace_keyless",
	changes: { environment: [{ name: "LOG_LEVEL", value: "debug" }] },
};

/** 用内存事务端口从指定基线捕获一份写入计划。 */
async function captureUpdatePlan(
	base: typeof agentConfigurationConformanceRecordV1,
	input: Parameters<ReturnType<typeof useCase>["update"]>[0] = keylessInput,
): Promise<AgentConfigurationWritePlanV1> {
	let captured: AgentConfigurationWritePlanV1 | undefined;
	const transaction: AgentConfigurationTransactionPortV1 = {
		async read() {
			return {
				outcome: "ready",
				record: {
					schemaVersion: 1,
					configuration: structuredClone(base),
					authorizationRevision: "authorization_9",
				},
			};
		},
		async commit(plan) {
			captured = structuredClone(plan);
			return { outcome: "stale" };
		},
	};
	await expect(useCase(transaction).update(input, actor)).rejects.toMatchObject(
		{ code: "stale_revision" },
	);
	if (!captured) throw new Error("Expected a captured configuration plan");
	return captured;
}

async function captureAccessPlan(
	nextAuthorizationRevision = "authorization_9",
	runtimeChange = true,
): Promise<AgentConfigurationWritePlanV1> {
	let captured: AgentConfigurationWritePlanV1 | undefined;
	const transaction: AgentConfigurationTransactionPortV1 = {
		async read() {
			return {
				outcome: "ready",
				record: {
					schemaVersion: 1,
					configuration: structuredClone(agentConfigurationConformanceRecordV1),
					authorizationRevision: "authorization_9",
				},
			};
		},
		async commit(plan) {
			captured = structuredClone(plan);
			return { outcome: "stale" };
		},
	};
	await expect(
		useCase(transaction, true, nextAuthorizationRevision).update(
			{
				schemaVersion: 2,
				agentId: "agent_01",
				idempotencyKey: "access-plan",
				requestId: "request_access",
				traceId: "trace_access",
				changes: {
					...(runtimeChange ? { coOwnerIds: ["owner_02"] } : {}),
					availability: [
						{ kind: "organization", organizationId: "org_platform" },
					],
					...(runtimeChange
						? { environment: [{ name: "LOG_LEVEL", value: "debug" }] }
						: {}),
				},
			},
			actor,
		),
	).rejects.toMatchObject({ code: "stale_revision" });
	if (!captured) throw new Error("Expected a captured configuration plan");
	return captured;
}

async function armFailure(
	point: string,
	table: string,
	operation: "delete" | "insert" | "update",
	deferred: boolean,
) {
	const functionName = `platform.agent_configuration_fail_${point}`;
	const triggerName = `agent_configuration_fail_${point}`;
	await adminClient.unsafe(`
		create function ${functionName}() returns trigger language plpgsql as $$
		begin
			raise exception 'injected Agent configuration failure';
		end
		$$
	`);
	await adminClient.unsafe(
		deferred
			? `create constraint trigger ${triggerName} after ${operation} on ${table}
				deferrable initially deferred for each row execute function ${functionName}()`
			: `create trigger ${triggerName} before ${operation} on ${table}
				for each row execute function ${functionName}()`,
	);
}

async function disarmFailure(point: string, table: string) {
	await adminClient.unsafe(
		`drop trigger if exists agent_configuration_fail_${point} on ${table}`,
	);
	await adminClient.unsafe(
		`drop function if exists platform.agent_configuration_fail_${point}()`,
	);
}
