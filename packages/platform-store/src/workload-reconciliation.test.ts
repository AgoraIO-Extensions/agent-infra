import { createHash, generateKeyPairSync } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
	type ImageRegistryAdmissionResultV1,
	type PlatformSecretRecordV1,
	validateAgentWorkloadDesiredV1,
	validatePlatformSecretRecordV1,
} from "@agent-infra/contracts/workload";
import {
	createDeploymentModelCatalogAdapterV1,
	createFakeModelAccessValidatorV1,
} from "@agent-infra/model-catalog";
import {
	createAgentManagementV1,
	createWorkloadReconciliationV1,
	immutableSecretNameV1,
	WorkloadPreflightRejectedErrorV1,
	type WorkloadReconciliationInputV1,
	type WorkloadReconciliationStateV1,
	type WorkloadRuntimePortV1,
} from "@agent-infra/platform-core";
import { createSecretEncryptorV1 } from "@agent-infra/secret-store";
import {
	createSecretKeyringDecryptorV1,
	createWorkloadSecretKeyringDecryptorV1,
} from "@agent-infra/secret-store/worker";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from "vitest";
import {
	fakeKubernetesApi,
	workloadDesiredFixture,
	workloadRegistryFixture,
	workloadTestPolicy,
} from "../../../apps/platform-worker/src/kubernetes.fixture.js";
import { WorkloadKubernetesError } from "../../../apps/platform-worker/src/kubernetes-client.js";
import { createKubernetesRuntimeAdapterV1 } from "../../../apps/platform-worker/src/kubernetes-runtime-adapter.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxRuntimeAuthFixture,
} from "../../../apps/platform-worker/src/test-support/session-sandbox-v4.js";
import { createWorkloadRuntimeV1 } from "../../../apps/platform-worker/src/workload-runtime.js";
import { catalogFixture } from "../../model-catalog/src/catalog.fixture.js";
import { agentConfigurationConformanceRecordV1 } from "../../platform-core/src/agent-configuration.conformance.ts";
import {
	PostgresAgentManagementTransactionV1,
	type persistAcceptedAgentManagement,
} from "./agent-management.ts";
import { migratePlatformDatabase } from "./migrate.js";
import type {
	advanceAgentConfigurationRevision,
	insertAgentConfigurationEffects,
	insertAgentManagementEffects,
	insertAgentManagementHistory,
	replaceAgentAccess,
} from "./plan-writes.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.js";
import {
	decodePersistedWorkloadStateV1,
	openPostgresWorkloadReconciliationStoreV1,
	openPostgresWorkloadStateReaderV1,
} from "./workload-reconciliation.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 90_000 });
let database: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
let first: ReturnType<typeof openPostgresWorkloadReconciliationStoreV1>;
let second: ReturnType<typeof openPostgresWorkloadReconciliationStoreV1>;

beforeAll(async () => {
	database = await startPostgresTestDatabase("workload");
	await migratePlatformDatabase(database);
	sql = postgres(database.databaseUrl, { onnotice: () => undefined });
	first = openPostgresWorkloadReconciliationStoreV1({
		...database,
		retryDelayMs: 0,
		monitorDelayMs: 0,
	});
	second = openPostgresWorkloadReconciliationStoreV1({
		...database,
		retryDelayMs: 0,
		monitorDelayMs: 0,
	});
});
afterAll(async () => {
	await first?.close();
	await second?.close();
	await sql?.end();
	await database?.stop();
});
beforeEach(async () => {
	await sql`truncate platform.agents, platform.outbox_items, platform.audit_events, platform.persisted_events, platform.idempotency_records cascade`;
	const configuration = {
		...structuredClone(agentConfigurationConformanceRecordV1),
		agentId: "agent-a",
		revision: 1,
		modelConfiguration: null,
		secrets: [],
		source: {
			kind: "custom",
			imageDigest: `sha256:${"a".repeat(64)}`,
			admissionRevision: "admission-a",
			interactionMode: "self-managed",
			identityResponsibility: "self-managed",
			connectionEnabled: false,
		},
	};
	await sql`insert into platform.agents(id, current_configuration_revision, authorization_revision) values ('agent-a', 1, 'authorization-a')`;
	await sql`insert into platform.agent_applications(id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at, management_revision, approval_revision, desired_state, workload_revision, fence) values ('application-a', 'agent-a', 'owner-a', 'Agent', 'Fixture', 'creating', 'trace-a', 'request-a', now(), 1, 1, 'running', 1, 1)`;
	await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 1, ${configuration.source.imageDigest}, ${sql.json(configuration as unknown as postgres.JSONValue)}, now())`;
	await sql`insert into platform.agent_owners(agent_id, owner_id, created_at) values ('agent-a', 'owner-a', now())`;
	await sql`insert into platform.outbox_items(id, scope_type, scope_id, operation, payload, trace_id, request_id) values ('task-a', 'agent', 'agent-a', 'agent.workload.reconcile.v1', ${sql.json({ schemaVersion: 1, agentId: "agent-a", revision: 1, workloadRevision: 1, fence: 1, desiredState: "running" })}, 'trace-a', 'request-a')`;
});

it("keeps attempted deployment metadata out of the V1 row and invalidates it after a legacy write", async () => {
	const fingerprint = "b".repeat(64);
	const worker = createWorkloadReconciliationV1({
		store: first,
		runtime: { ...runtime(), deploymentBindingFingerprint: () => fingerprint },
	});
	const legacyStoreModule = process.env.WORKLOAD_LEGACY_STORE_MODULE;
	const legacyCoreModule = process.env.WORKLOAD_LEGACY_CORE_MODULE;
	expect(Boolean(legacyStoreModule)).toBe(Boolean(legacyCoreModule));
	const priorStore: typeof import("@agent-infra/platform-store") | undefined =
		legacyStoreModule
			? await import(pathToFileURL(legacyStoreModule).href)
			: undefined;
	const priorCore: typeof import("@agent-infra/platform-core") | undefined =
		legacyCoreModule
			? await import(pathToFileURL(legacyCoreModule).href)
			: undefined;
	const priorWriter = priorStore?.openPostgresWorkloadReconciliationStoreV1({
		...database,
		retryDelayMs: 0,
		monitorDelayMs: 0,
	});
	const reader = (
		priorStore?.openPostgresWorkloadStateReaderV1 ??
		openPostgresWorkloadStateReaderV1
	)(database);
	const transaction = new PostgresAgentManagementTransactionV1(database);
	const currentReconciliation = () =>
		sql`
		select revision::text, state, updated_at::text,
			attempted_deployment_binding,
			attempted_deployment_binding->'updatedAt' = to_jsonb(extract(epoch from updated_at)) as bound
		from platform.workload_reconciliations where agent_id = 'agent-a'
	`.then((rows) => rows[0]!);
	try {
		for (let index = 0; index < 8; index++) await worker.tick("worker-current");
		const saved = await currentReconciliation();
		expect(saved).toMatchObject({ state: { phase: "ready" }, bound: true });
		expect(saved.state).not.toHaveProperty("attemptedDeploymentBinding");
		expect(saved.attempted_deployment_binding.fingerprint).toBe(fingerprint);
		expect(await reader.readCurrentState("agent-a")).toEqual(saved.state);
		const prior = (
			priorCore?.createWorkloadReconciliationV1 ??
			createWorkloadReconciliationV1
		)({
			store: priorWriter ?? first,
			runtime: runtime(),
		});
		if (priorWriter) {
			expect(await prior.tick("worker-original")).toBe("advanced");
		} else {
			// Emulate the legacy state write with unchanged state and revision.
			await sql`update platform.workload_reconciliations
				set updated_at = statement_timestamp()
				where agent_id = 'agent-a' and revision = ${saved.revision}`;
		}
		const changed = await currentReconciliation();
		expect(changed).toMatchObject({ revision: saved.revision, bound: false });
		expect(changed.state).toEqual(saved.state);
		expect(changed.attempted_deployment_binding).toEqual(
			saved.attempted_deployment_binding,
		);
		let reloaded: WorkloadReconciliationStateV1 | null = null;
		await first.runNext("worker-check-metadata", async (input) => {
			reloaded = input.state;
			if (!input.state) throw new Error("Missing Workload");
			return input.state;
		});
		expect(reloaded).not.toBeNull();
		expect(reloaded).not.toHaveProperty("attemptedDeploymentBinding");
		const manage = createAgentManagementV1(transaction);
		const [agent] =
			await sql`select management_revision::int as revision from platform.agent_applications where agent_id = 'agent-a'`;
		const stopped = await manage.executeManagementCommand(
			{
				schemaVersion: 1,
				agentId: "agent-a",
				command: "stop_agent",
				expectedRevision: agent!.revision,
				idempotencyKey: "compatible-stop",
				requestId: "compatible-stop",
				traceId: "compatible-stop",
			},
			{
				schemaVersion: 1,
				userId: "owner-a",
				accountStatus: "active",
				organizationIds: [],
				isAdministrator: false,
			},
		);
		expect(stopped.outcome).toBe("accepted");
		for (let index = 0; index < 8; index++) await prior.tick("worker-original");
		expect(await reader.readCurrentState("agent-a")).toMatchObject({
			phase: "stopped",
			fence: 2,
		});
	} finally {
		await transaction.close();
		await reader.close();
		await priorWriter?.close();
	}
});

const certificateHandoffModes = [
	"pending",
	"retained",
	"retained-cleaning",
	"claimed-stop",
	"stopped-before-handoff",
] as const;

it.each([
	...certificateHandoffModes.map((mode) => ({ mode, phased: false })),
	...certificateHandoffModes.map((mode) => ({ mode, phased: true })),
	{ mode: "route-policy", phased: true } as const,
])(
	"hands off $mode certificate reconciliation (two-phase rollout: $phased)",
	async ({ mode, phased }) => {
		const legacyStoreModule = process.env.WORKLOAD_LEGACY_STORE_MODULE;
		const legacyCoreModule = process.env.WORKLOAD_LEGACY_CORE_MODULE;
		// CI always verifies the V1 payload and the new write/read cycle. The
		// compatibility replay also runs the original reader and writer binaries.
		const legacyStore:
			| typeof import("@agent-infra/platform-store")
			| undefined = legacyStoreModule
			? await import(pathToFileURL(legacyStoreModule).href)
			: undefined;
		const legacyCore: typeof import("@agent-infra/platform-core") | undefined =
			legacyCoreModule
				? await import(pathToFileURL(legacyCoreModule).href)
				: undefined;
		expect(Boolean(legacyStore)).toBe(Boolean(legacyCore));
		const legacyOrCompatibleStore = (
			legacyStore?.openPostgresWorkloadReconciliationStoreV1 ??
			openPostgresWorkloadReconciliationStoreV1
		)({
			...database,
			retryDelayMs: 0,
			monitorDelayMs: 0,
		});

		const adapter = runtime();
		const worker = createWorkloadReconciliationV1({
			store: first,
			runtime: adapter,
			certificateReconciliationWrites: true,
		});
		const reader = openPostgresWorkloadStateReaderV1(database);
		const rollbackRuntime = runtime();
		const cleanup = vi.spyOn(rollbackRuntime, "cleanup");
		const apply = vi.spyOn(rollbackRuntime, "apply");
		const promote = vi.spyOn(rollbackRuntime, "promote");
		const compatibility = createWorkloadReconciliationV1({
			store: first,
			runtime: rollbackRuntime,
			certificateReconciliationWrites: false,
		});
		const oldWorker = (
			legacyCore?.createWorkloadReconciliationV1 ??
			createWorkloadReconciliationV1
		)({ store: legacyOrCompatibleStore, runtime: runtime() });
		const rollbackReader = (
			legacyStore?.openPostgresWorkloadStateReaderV1 ??
			openPostgresWorkloadStateReaderV1
		)(database);
		const rollbackWorker = phased
			? compatibility
			: (
					legacyCore?.createWorkloadReconciliationV1 ??
					createWorkloadReconciliationV1
				)({
					store: legacyOrCompatibleStore,
					runtime: rollbackRuntime,
				});
		const retainingCleanup =
			mode === "retained-cleaning" || mode === "claimed-stop";
		const certificate =
			mode === "route-policy"
				? undefined
				: mode === "pending"
					? "certificate-pending"
					: "certificate-invalid";

		const transaction = new PostgresAgentManagementTransactionV1(database);
		try {
			if (phased) {
				for (let i = 0; i < 7; i++) await oldWorker.tick("worker-old");
				expect(await reader.readCurrentState("agent-a")).toMatchObject({
					phase: "ready",
					fence: 1,
				});
				// A false installation over the original release remains healthy.
				// Cert failure uses legacy transitions and writes no extension.
				rollbackRuntime.observe = async (_state, reconcileCertificateState) =>
					reconcileCertificateState ? "certificate-invalid" : "drifted";
				expect(await compatibility.tick("worker-compatible")).toBe("advanced");
				expect(await reader.readCurrentState("agent-a")).toMatchObject({
					phase: "applying",
					fence: 1,
				});
				const [disabled] = await sql`
					select certificate_reconciliation from platform.workload_reconciliations
					where agent_id = 'agent-a'
				`;
				expect(disabled?.certificate_reconciliation).toBeNull();
				rollbackRuntime.observe = async () => "healthy";
				for (let i = 0; i < 5; i++)
					await compatibility.tick("worker-compatible");
				expect(await reader.readCurrentState("agent-a")).toMatchObject({
					phase: "ready",
					fence: 1,
				});
				cleanup.mockClear();
				apply.mockClear();
				promote.mockClear();
			} else {
				for (let i = 0; i < 7; i++) await worker.tick("worker-new");
			}
			if (retainingCleanup || mode === "route-policy") {
				// Start from the ready revision of a previously completed rollback.
				await sql`update platform.workload_reconciliations
					set state = jsonb_set(state, '{rollback}', 'true'::jsonb)
					where agent_id = 'agent-a'`;
			}
			if (mode === "route-policy") {
				await sql`update platform.workload_reconciliations
					set state = jsonb_set(state, '{phase}', '"rejected"'::jsonb)
					where agent_id = 'agent-a'`;
				rollbackRuntime.rollbackRouteCompatible = () => false;
				await compatibility.tick("worker-compatible");
				const [disabled] = await sql`
					select certificate_reconciliation from platform.workload_reconciliations
					where agent_id = 'agent-a'
				`;
				expect(disabled?.certificate_reconciliation).toBeNull();
				promote.mockClear();
				adapter.rollbackRouteCompatible = () => false;
			}
			if (certificate !== undefined) adapter.observe = async () => certificate;
			await worker.tick("worker-new");
			if (
				mode === "retained" ||
				mode === "stopped-before-handoff" ||
				mode === "route-policy"
			) {
				await worker.tick("worker-new");
			} else if (mode === "pending") {
				expect(await worker.tick("worker-new")).toBe("advanced");
				expect(await worker.tick("worker-new")).toBe("idle");
			}
			const [row] = await sql`
				select state, next_attempt_at = 'infinity'::timestamptz as parked
				from platform.workload_reconciliations where agent_id = 'agent-a'
			`;
			expect(row?.parked).toBe(true);
			expect(row?.state).not.toHaveProperty("certificateWait");
			expect(row?.state).not.toHaveProperty("retainedFailure");
			const base = decodePersistedWorkloadStateV1(row?.state, "agent-a");
			expect(base).toMatchObject({
				legacy: false,
				state: {
					phase:
						mode === "pending"
							? "observing"
							: retainingCleanup
								? "closing"
								: "failed",
					rollback: retainingCleanup || mode === "route-policy",
					verifiedRevision: phased ? 2 : 1,
				},
			});
			expect(await reader.readCurrentState("agent-a")).toMatchObject(
				mode === "pending"
					? { certificateWait: { attempts: 2 } }
					: {
							retainedFailure:
								mode === "route-policy"
									? { rollbackRouteRejected: true }
									: { certificate: "certificate-invalid" },
							phase: retainingCleanup ? "cleaning" : "failed",
						},
			);
			if (legacyStore && !phased) {
				expect(await rollbackReader.readCurrentState("agent-a")).toEqual(
					base?.state,
				);
				expect(await rollbackWorker.tick("worker-old")).toBe("idle");
			}
			if (
				phased &&
				(mode === "pending" || mode === "retained" || mode === "route-policy")
			) {
				// A same-fence wake can continue an existing wait. It cannot
				// reactivate a retained route or enter full cleanup.
				if (mode === "pending")
					rollbackRuntime.observe = async () => "certificate-pending";
				await sql`insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id)
					select 'late-running-wakeup', scope_type, scope_id, operation, payload,
						'trace-late-running', 'request-late-running'
					from platform.outbox_items where id = 'task-a'`;
				expect(await rollbackWorker.tick("worker-compatible")).toBe("advanced");
				expect(await reader.readCurrentState("agent-a")).toMatchObject({
					phase: mode === "pending" ? "observing" : "failed",
					fence: 1,
					...(mode === "pending" ? { certificateWait: { attempts: 3 } } : {}),
				});
				expect(cleanup).not.toHaveBeenCalled();
				expect(apply).not.toHaveBeenCalled();
				expect(promote).not.toHaveBeenCalled();
			}
			const [management] = await sql`
				select management_revision::int as revision, fence::int as fence
				from platform.agent_applications where agent_id = 'agent-a'
			`;
			expect(
				(
					await createAgentManagementV1(transaction).executeManagementCommand(
						{
							schemaVersion: 1,
							command: "stop_agent",
							agentId: "agent-a",
							expectedRevision: management?.revision,
							idempotencyKey: "stop-after-certificate",
							requestId: "stop-after-certificate",
							traceId: "stop-after-certificate",
						},
						{
							schemaVersion: 1,
							userId: "owner-a",
							accountStatus: "active",
							organizationIds: [],
							isAdministrator: false,
						},
					)
				).outcome,
			).toBe("accepted");
			if (mode === "claimed-stop") {
				expect(await worker.tick("worker-new")).toBe("advanced");
				const [handoff] = await sql`
					select state->>'phase' as phase, state->>'fence' as fence,
						next_attempt_at <= clock_timestamp() as due,
						(select count(*)::int from platform.outbox_items
							where status in ('pending', 'retry_scheduled', 'processing')) as work
					from platform.workload_reconciliations where agent_id = 'agent-a'
				`;
				expect(handoff).toEqual({
					phase: "closing",
					fence: "2",
					due: true,
					work: 0,
				});
			}
			if (mode === "stopped-before-handoff") {
				for (let i = 0; i < 5; i++) await worker.tick("worker-new");
				const stopped = await reader.readCurrentState("agent-a");
				expect(stopped).toMatchObject({ phase: "stopped", fence: 2 });
				expect(stopped).not.toHaveProperty("retainedFailure");
				const [current] = await sql`
					select management_revision::int as revision, workload_revision::int as workload_revision,
						fence::int as fence from platform.agent_applications where agent_id = 'agent-a'
				`;
				await sql`insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id)
					values ('late-stop-wakeup','agent','agent-a','agent.workload.reconcile.v1',
						${sql.json({
							schemaVersion: 1,
							agentId: "agent-a",
							revision: current?.revision,
							workloadRevision: current?.workload_revision,
							fence: current?.fence,
							desiredState: "stopped",
						})},'trace-late','request-late')`;
			}

			for (let i = 0; i < 5; i++) await rollbackWorker.tick("worker-old");
			expect(cleanup).not.toHaveBeenCalled();
			expect(apply).toHaveBeenCalled();
			expect(
				apply.mock.calls.every(
					([state, stopped]) =>
						state.fence === management?.fence + 1 && stopped,
				),
			).toBe(true);
			const final = await reader.readCurrentState("agent-a");
			expect(final).toMatchObject({
				phase: "stopped",
				fence: management?.fence + 1,
				verifiedRevision: phased ? 2 : 1,
			});
			expect(final).not.toHaveProperty("certificateWait");
			expect(final).not.toHaveProperty("retainedFailure");
		} finally {
			await Promise.all([
				reader.close(),
				rollbackReader.close(),
				legacyOrCompatibleStore.close(),
				transaction.close(),
			]);
		}
	},
);

it("completes an application submission before workload reconciliation", async () => {
	await sql`insert into platform.outbox_items(id, scope_type, scope_id, operation, payload, trace_id, request_id, available_at, created_at, updated_at)
		values ('application-a', 'agent', 'agent-a', 'agent.application.submitted.v1', ${sql.json(
			{
				schemaVersion: 1,
				applicationId: "application-a",
				agentId: "agent-a",
				configurationRevision: 1,
			},
		)}, 'application-trace', 'application-request', now() - interval '1 second', now() - interval '1 second', now() - interval '1 second')`;
	const step = vi.fn();
	expect(await first.runNext("worker-application", step)).toBe("advanced");
	expect(step).not.toHaveBeenCalled();
	const rows =
		await sql`select id, status, operation from platform.outbox_items order by id`;
	expect(rows).toEqual([
		{
			id: "application-a",
			status: "succeeded",
			operation: "agent.application.submitted.v1",
		},
		{
			id: "task-a",
			status: "pending",
			operation: "agent.workload.reconcile.v1",
		},
	]);
	const [event] =
		await sql`select event_type, payload from platform.persisted_events where event_id like 'outbox:application-a:%'`;
	expect(event).toMatchObject({
		event_type: "outbox.succeeded",
		payload: {
			operation: "agent.application.submitted.v1",
			agentId: "agent-a",
			applicationId: "application-a",
		},
	});
});

it("fails closed for an application submission with a mismatched identity", async () => {
	await sql`insert into platform.outbox_items(id, scope_type, scope_id, operation, payload, trace_id, request_id, available_at, created_at, updated_at)
		values ('application-invalid', 'agent', 'agent-a', 'agent.application.submitted.v1', ${sql.json(
			{
				schemaVersion: 1,
				applicationId: "other-application",
				agentId: "agent-a",
				configurationRevision: 1,
			},
		)}, 'application-trace', 'application-request', now() - interval '1 second', now() - interval '1 second', now() - interval '1 second')`;
	const step = vi.fn();
	expect(await first.runNext("worker-application", step)).toBe("advanced");
	expect(step).not.toHaveBeenCalled();
	const [row] =
		await sql`select status from platform.outbox_items where id = 'application-invalid'`;
	expect(row?.status).toBe("failed");
	const [event] =
		await sql`select event_type, payload from platform.persisted_events where event_id like 'outbox:application-invalid:%'`;
	expect(event).toMatchObject({
		event_type: "outbox.failed",
		payload: {
			errorCode: "INVALID_APPLICATION_SUBMISSION_PAYLOAD",
			applicationId: "application-a",
		},
	});
});

async function rejectRegistryAdmission(request: {
	readonly requestId: string;
	readonly traceId: string;
}): Promise<ImageRegistryAdmissionResultV1> {
	return {
		schemaVersion: 1,
		status: "rejected",
		requestId: request.requestId,
		traceId: request.traceId,
		error: {
			schemaVersion: 1,
			code: "IMAGE_NOT_ADMITTED",
			message: "The image is not admitted by deployment policy",
			retryable: false,
			traceId: request.traceId,
		},
	};
}

function preflightState(
	input: WorkloadReconciliationInputV1,
	attempts = 0,
): WorkloadReconciliationStateV1 {
	return {
		schemaVersion: 1,
		agentId: input.management.agentId,
		sourceConfigurationRevision: input.configuration.revision,
		sourceLifecycleRevision: input.management.workloadRevision,
		revision: 1,
		fence: input.management.fence,
		phase: "preflight",
		candidate: { configuration: input.configuration, deployment: null },
		verified: null,
		verifiedRevision: null,
		identity: null,
		rollback: false,
		failureCode: null,
		attempts,
	};
}

/** Hold one step open so tests can observe locks and concurrent writers. */
function heldStep(attempts = 0) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		started: started.promise,
		release: () => release.resolve(),
		step: async (input: WorkloadReconciliationInputV1) => {
			started.resolve();
			await release.promise;
			return preflightState(input, attempts);
		},
	};
}

function runtime(): WorkloadRuntimePortV1 {
	return {
		capabilities: async () => ({}),
		preflight: async (_input, state) => ({
			...state.candidate,
			deployment: { admitted: true },
		}),
		closeRoute: async () => undefined,
		apply: async () => ({ uid: "uid-a", generation: 1 }),
		observe: async () => "healthy",
		activateSecrets: async () => "active",
		promote: async () => undefined,
		discardUnactivatedSecrets: async () => true,
		cleanup: async () => true,
	};
}

describe("lifecycle scheduling (#3722)", () => {
	let store: ReturnType<typeof openPostgresWorkloadReconciliationStoreV1>;
	beforeEach(async () => {
		await sql`delete from platform.outbox_items`;
		store = openPostgresWorkloadReconciliationStoreV1({
			...database,
			retryDelayMs: 1_000,
			monitorDelayMs: 30_000,
		});
	});
	afterEach(async () => store.close());

	async function seedAgent(
		agentId: string,
		phase: WorkloadReconciliationStateV1["phase"],
	) {
		const [source] = await sql<
			{
				configuration: WorkloadReconciliationStateV1["candidate"]["configuration"];
			}[]
		>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
		if (!source) throw new Error();
		const configuration = { ...source.configuration, agentId };
		if (agentId !== "agent-a") {
			await sql`insert into platform.agents (id, current_configuration_revision, authorization_revision) values (${agentId}, 1, ${`authorization-${agentId}`})`;
			await sql`insert into platform.agent_applications (id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at, management_revision, approval_revision, desired_state, workload_revision, fence) values (${`application-${agentId}`}, ${agentId}, 'owner-a', 'Agent', 'Fixture', 'creating', 'trace-a', 'request-a', now(), 1, 1, 'running', 1, 1)`;
			await sql`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, configuration, created_at) values (${agentId}, 1, 'fixture', ${sql.json(configuration as unknown as postgres.JSONValue)}, now())`;
			await sql`insert into platform.agent_owners (agent_id, owner_id, created_at) values (${agentId}, 'owner-a', now())`;
		}
		const candidate = { configuration, deployment: { admitted: true } };
		const state: WorkloadReconciliationStateV1 = {
			schemaVersion: 1,
			agentId,
			sourceConfigurationRevision: 1,
			sourceLifecycleRevision: 1,
			revision: 1,
			fence: 1,
			phase,
			candidate,
			verified: phase === "ready" ? candidate : null,
			verifiedRevision: phase === "ready" ? 1 : null,
			identity: { uid: `uid-${agentId}`, generation: 1 },
			rollback: false,
			failureCode: null,
			attempts: 0,
		};
		await sql`insert into platform.workload_reconciliations (agent_id, revision, state, next_attempt_at) values (${agentId}, 1, ${sql.json(state as unknown as postgres.JSONValue)}, clock_timestamp())`;
		return state;
	}

	async function scheduledDelay(agentId = "agent-a") {
		const [row] = await sql<{ milliseconds: number; due: boolean }[]>`
			select next_attempt_at <= clock_timestamp() as due,
				extract(epoch from (next_attempt_at - updated_at))::float8 * 1000 as milliseconds
			from platform.workload_reconciliations where agent_id = ${agentId}
		`;
		return row?.due
			? 0
			: Math.round((row?.milliseconds ?? Number.NaN) / 1000) * 1000;
	}

	describe("bounded lanes (#3732)", () => {
		let lifecycle: ReturnType<typeof openPostgresWorkloadReconciliationStoreV1>;
		let monitor: ReturnType<typeof openPostgresWorkloadReconciliationStoreV1>;
		beforeEach(() => {
			lifecycle = openPostgresWorkloadReconciliationStoreV1({
				...database,
				selection: "lifecycle",
			});
			monitor = openPostgresWorkloadReconciliationStoreV1({
				...database,
				selection: "monitor",
			});
		});
		afterEach(async () => {
			await Promise.all([lifecycle.close(), monitor.close()]);
		});

		it("rejects an unknown selection before opening a poller", () => {
			expect(() =>
				openPostgresWorkloadReconciliationStoreV1({
					...database,
					selection: "unknown" as never,
				}),
			).toThrow("Invalid Workload selection");
		});

		it("advances another Agent while its monitor remains in flight", async () => {
			await seedAgent("agent-a", "applying");
			await seedAgent("agent-b", "ready");
			await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() + interval '1 hour' where agent_id = 'agent-a'`;
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let monitorFinished = false;
			const pending = monitor.runNext("worker-monitor", async (input) => {
				expect(input.management.agentId).toBe("agent-b");
				started.resolve();
				await release.promise;
				monitorFinished = true;
				if (!input.state) throw new Error();
				return input.state;
			});
			await started.promise;
			try {
				await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() where agent_id = 'agent-a'`;
				const worker = createWorkloadReconciliationV1({
					store: lifecycle,
					runtime: runtime(),
				});
				for (const phase of ["observing", "activating", "promoting", "ready"]) {
					expect(await worker.tick("worker-lifecycle")).toBe("advanced");
					expect(
						(
							await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
						)[0]?.state.phase,
					).toBe(phase);
					expect(monitorFinished).toBe(false);
				}
			} finally {
				release.resolve();
				await pending;
			}
		});

		it.each(["configuration", "fence"] as const)(
			"keeps the same Agent locked across lanes and discards a monitor after %s changes",
			async (change) => {
				const original = await seedAgent("agent-a", "ready");
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const pending = monitor.runNext("worker-monitor", async (input) => {
					started.resolve();
					await release.promise;
					if (!input.state) throw new Error();
					return { ...input.state, attempts: 1 };
				});
				await started.promise;
				try {
					if (change === "configuration") {
						const configuration = {
							...original.candidate.configuration,
							revision: 2,
						};
						await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, 'fixture', ${sql.json(configuration as unknown as postgres.JSONValue)}, now())`;
						await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
					} else {
						await sql`update platform.agent_applications set fence = 2, management_revision = 2 where agent_id = 'agent-a'`;
					}
					await sql`insert into platform.outbox_items(id, scope_type, scope_id, operation, payload, trace_id) values ('restart-a', 'agent', 'agent-a', 'agent.workload.reconcile.v1', '{}', 'trace-restart')`;
					const concurrent = vi.fn();
					expect(await lifecycle.runNext("worker-lifecycle", concurrent)).toBe(
						"idle",
					);
					expect(concurrent).not.toHaveBeenCalled();
				} finally {
					release.resolve();
					await pending;
				}
				expect(
					(
						await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
					)[0]?.state,
				).toEqual(original);
				expect(
					await createWorkloadReconciliationV1({
						store: lifecycle,
						runtime: runtime(),
					}).tick("worker-lifecycle"),
				).toBe("advanced");
				expect(
					(
						await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
					)[0]?.state,
				).toMatchObject(
					change === "configuration"
						? { sourceConfigurationRevision: 2, fence: 1 }
						: { sourceConfigurationRevision: 1, fence: 2 },
				);
			},
		);

		it("selects missing state only for lifecycle and terminal states only for monitors", async () => {
			const unexpected = vi.fn();
			expect(await monitor.runNext("worker-monitor", unexpected)).toBe("idle");
			expect(unexpected).not.toHaveBeenCalled();
			expect(
				await lifecycle.runNext("worker-lifecycle", async (input) =>
					preflightState(input),
				),
			).toBe("advanced");
			await sql`delete from platform.workload_reconciliations`;
			for (const [agentId, phase] of [
				["agent-a", "ready"],
				["agent-b", "rejected"],
				["agent-c", "stopped"],
				["agent-d", "failed"],
			] as const)
				await seedAgent(agentId, phase);
			expect(await lifecycle.runNext("worker-lifecycle", unexpected)).toBe(
				"idle",
			);
			expect(unexpected).not.toHaveBeenCalled();
			const seen: string[] = [];
			for (let index = 0; index < 4; index++) {
				await expect(
					monitor.runNext("worker-monitor", async (input) => {
						seen.push(input.management.agentId);
						throw new Error(
							"observe selection without changing terminal state",
						);
					}),
				).rejects.toThrow("Workload reconciliation persistence failed");
			}
			expect(seen).toEqual(["agent-a", "agent-b", "agent-c", "agent-d"]);
		});

		it("keeps unknown phases in lifecycle selection and rotates after decoding fails", async () => {
			await seedAgent("agent-a", "applying");
			await seedAgent("agent-b", "applying");
			await sql`update platform.workload_reconciliations set state = jsonb_set(state, '{phase}', '"unknown"') where agent_id = 'agent-a'`;
			expect(await monitor.runNext("worker-monitor", vi.fn())).toBe("idle");
			await expect(
				lifecycle.runNext("worker-lifecycle", vi.fn()),
			).rejects.toThrow("Workload reconciliation persistence failed");
			const selected = vi.fn(async (input: WorkloadReconciliationInputV1) => {
				if (!input.state) throw new Error();
				return input.state;
			});
			expect(await lifecycle.runNext("worker-lifecycle", selected)).toBe(
				"advanced",
			);
			expect(selected.mock.calls[0]?.[0].management.agentId).toBe("agent-b");
		});

		it.each(["pending", "retry_scheduled", "processing"] as const)(
			"admits only matching claimable %s intents to lifecycle",
			async (status) => {
				for (const agentId of ["agent-a", "agent-b", "agent-c", "agent-d"])
					await seedAgent(agentId, "ready");
				for (const [agentId, scope, operation, delay] of [
					[
						"agent-a",
						"conversation",
						"agent.workload.reconcile.v1",
						-3_600_000,
					],
					["agent-b", "agent", "agent.unrelated.v1", -3_600_000],
					["agent-c", "agent", "agent.workload.reconcile.v1", 3_600_000],
					["agent-d", "agent", "agent.configuration.revised.v1", -3_600_000],
				] as const) {
					await sql`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, status, available_at, lease_owner, lease_expires_at) values (${`intent-${agentId}`}, ${scope}, ${agentId}, ${operation}, '{}', 'trace-a', ${status}, clock_timestamp() + ${delay} * interval '1 millisecond', ${status === "processing" ? "old-worker" : null}, case when ${status} = 'processing' then clock_timestamp() + ${delay} * interval '1 millisecond' else null end)`;
				}
				const seen: string[] = [];
				for (let index = 0; index < 3; index++) {
					expect(
						await monitor.runNext("worker-monitor", async (input) => {
							seen.push(input.management.agentId);
							if (!input.state) throw new Error();
							return input.state;
						}),
					).toBe("advanced");
				}
				expect(seen).toEqual(["agent-a", "agent-b", "agent-c"]);
				expect(await monitor.runNext("worker-monitor", vi.fn())).toBe("idle");
				expect(
					await lifecycle.runNext("worker-lifecycle", async (input) => {
						expect(input.management.agentId).toBe("agent-d");
						if (!input.state) throw new Error();
						return input.state;
					}),
				).toBe("advanced");
				expect(await lifecycle.runNext("worker-lifecycle", vi.fn())).toBe(
					"idle",
				);
				expect(
					await sql`select scope_id, status from platform.outbox_items where scope_id <> 'agent-d' order by scope_id`,
				).toEqual([
					{ scope_id: "agent-a", status },
					{ scope_id: "agent-b", status },
					{ scope_id: "agent-c", status },
				]);
			},
		);

		it.each(["lifecycle", "monitor"] as const)(
			"rotates past busy and malformed Agents within the %s lane",
			async (selection) => {
				const phase = selection === "lifecycle" ? "applying" : "ready";
				await seedAgent("agent-a", phase);
				await seedAgent("agent-b", phase);
				await seedAgent("agent-c", phase);
				const held = heldStep();
				const pending = store.runNext("worker-holder", held.step);
				await held.started;
				try {
					await sql`update platform.agent_configuration_revisions set configuration = jsonb_build_object('schemaVersion', 1, 'agentId', agent_id, 'revision', revision) where agent_id = 'agent-b'`;
					const lane = selection === "lifecycle" ? lifecycle : monitor;
					await expect(lane.runNext("worker-lane", vi.fn())).rejects.toThrow(
						"Workload reconciliation persistence failed",
					);
					const selected = vi.fn(
						async (input: WorkloadReconciliationInputV1) => {
							if (!input.state) throw new Error();
							return input.state;
						},
					);
					expect(await lane.runNext("worker-lane", selected)).toBe("advanced");
					expect(selected.mock.calls[0]?.[0].management.agentId).toBe(
						"agent-c",
					);
				} finally {
					held.release();
					await pending;
				}
			},
		);
	});

	it("advances successive Core lifecycle steps before a slow ready monitor", async () => {
		await seedAgent("agent-a", "applying");
		await seedAgent("agent-b", "ready");
		const monitorStarted = Promise.withResolvers<void>();
		const releaseMonitor = Promise.withResolvers<void>();
		const worker = createWorkloadReconciliationV1({
			store,
			runtime: {
				...runtime(),
				observe: async (state) => {
					if (state.agentId === "agent-b") {
						monitorStarted.resolve();
						await releaseMonitor.promise;
					}
					return "healthy";
				},
			},
		});
		let pending: Promise<"idle" | "advanced"> | undefined;
		try {
			for (const phase of ["observing", "activating", "promoting", "ready"]) {
				await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() where agent_id = 'agent-a'`;
				pending = worker.tick("worker-lifecycle");
				expect(
					await Promise.race([
						pending,
						monitorStarted.promise.then(() => "monitor-blocked"),
					]),
				).toBe("advanced");
				expect(
					(
						await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
					)[0]?.state.phase,
				).toBe(phase);
			}
			expect(await scheduledDelay()).toBe(30_000);
			pending = worker.tick("worker-lifecycle");
			await monitorStarted.promise;
		} finally {
			releaseMonitor.resolve();
			await pending;
		}
	});

	it("continues new Core lifecycle phases immediately with the production retry delay", async () => {
		const worker = createWorkloadReconciliationV1({
			store,
			runtime: runtime(),
		});
		for (const phase of [
			"preflight",
			"closing",
			"applying",
			"observing",
			"activating",
			"promoting",
			"ready",
		]) {
			expect(await worker.tick("worker-progress")).toBe("advanced");
			expect(
				(
					await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
				)[0]?.state.phase,
			).toBe(phase);
			expect(await scheduledDelay()).toBe(phase === "ready" ? 30_000 : 0);
		}
	});

	it("round-robins both classes with at most four due lifecycle selections per monitor", async () => {
		for (const [agentId, phase] of [
			["agent-a", "applying"],
			["agent-b", "ready"],
			["agent-c", "closing"],
			["agent-d", "ready"],
			["agent-f", "ready"],
		] as const)
			await seedAgent(agentId, phase);
		const seen: string[] = [];
		for (let tick = 0; tick < 15; tick++) {
			await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp()`;
			expect(
				await store.runNext("worker-fair", async (input) => {
					seen.push(input.management.agentId);
					if (!input.state) throw new Error();
					return input.state;
				}),
			).toBe("advanced");
		}
		expect(seen).toEqual([
			"agent-a",
			"agent-c",
			"agent-a",
			"agent-c",
			"agent-b",
			"agent-a",
			"agent-c",
			"agent-a",
			"agent-c",
			"agent-d",
			"agent-a",
			"agent-c",
			"agent-a",
			"agent-c",
			"agent-f",
		]);
	});

	it.each(["busy", "malformed"] as const)(
		"counts a %s lifecycle selection toward fairness and advances its cursor",
		async (unavailable) => {
			await seedAgent("agent-a", "applying");
			const held = heldStep();
			let pending: Promise<"idle" | "advanced"> | undefined;
			if (unavailable === "busy") {
				pending = second.runNext("worker-holder", held.step);
				await held.started;
			}
			try {
				await seedAgent("agent-b", "ready");
				await seedAgent("agent-c", "applying");
				if (unavailable === "malformed")
					await sql`update platform.agent_configuration_revisions set configuration = jsonb_build_object('schemaVersion', 1, 'agentId', agent_id, 'revision', revision) where agent_id = 'agent-a'`;
				const seen: string[] = [];
				for (let tick = 0; tick < 3; tick++) {
					await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() where agent_id = 'agent-c'`;
					if (unavailable === "malformed" && tick < 2)
						await expect(
							store.runNext("worker-fair", async () => {
								throw new Error("must not enter");
							}),
						).rejects.toThrow("Workload reconciliation persistence failed");
					await store.runNext("worker-fair", async (input) => {
						seen.push(input.management.agentId);
						if (!input.state) throw new Error();
						return input.state;
					});
				}
				expect(seen).toEqual(["agent-c", "agent-c", "agent-b"]);
			} finally {
				held.release();
				await pending;
			}
		},
	);

	it("rotates past a malformed monitor while lifecycle traffic remains due", async () => {
		await seedAgent("agent-a", "applying");
		await seedAgent("agent-b", "ready");
		await seedAgent("agent-d", "ready");
		await sql`update platform.agent_configuration_revisions set configuration = jsonb_build_object('schemaVersion', 1, 'agentId', agent_id, 'revision', revision) where agent_id = 'agent-b'`;
		const seen: string[] = [];
		for (let tick = 0; tick < 10; tick++) {
			await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() where agent_id = 'agent-a'`;
			const result = store.runNext("worker-monitor-fair", async (input) => {
				seen.push(input.management.agentId);
				if (!input.state) throw new Error();
				return input.state;
			});
			if (tick === 4)
				await expect(result).rejects.toThrow(
					"Workload reconciliation persistence failed",
				);
			else expect(await result).toBe("advanced");
		}
		expect(seen).toEqual([...Array<string>(8).fill("agent-a"), "agent-d"]);
	});

	it.each(["pending", "retry_scheduled", "processing"] as const)(
		"prioritizes only a claimable %s Agent intent with matching scope and operation",
		async (status) => {
			for (const agentId of [
				"agent-a",
				"agent-b",
				"agent-c",
				"agent-d",
				"agent-e",
				"agent-f",
			])
				await seedAgent(agentId, "ready");
			await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() + interval '1 hour' where agent_id <> 'agent-a'`;
			for (const [agentId, scope, operation, delay] of [
				["agent-b", "conversation", "agent.workload.reconcile.v1", -3_600_000],
				["agent-c", "agent", "agent.unrelated.v1", -3_600_000],
				["agent-d", "agent", "agent.workload.reconcile.v1", 3_600_000],
				["agent-e", "agent", "agent.configuration.revised.v1", -3_600_000],
			] as const) {
				await sql`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, status, available_at, lease_owner, lease_expires_at)
					values (${`task-${agentId}`}, ${scope}, ${agentId}, ${operation}, '{}', 'trace-a', ${status}, clock_timestamp() + ${delay} * interval '1 millisecond', ${status === "processing" ? "old-worker" : null}, case when ${status} = 'processing' then clock_timestamp() + ${delay} * interval '1 millisecond' else null end)`;
			}
			const seen: string[] = [];
			for (let tick = 0; tick < 2; tick++) {
				expect(
					await store.runNext("worker-intent", async (input) => {
						seen.push(input.management.agentId);
						if (!input.state) throw new Error();
						return input.state;
					}),
				).toBe("advanced");
			}
			expect(seen).toEqual(["agent-e", "agent-a"]);
			expect(
				await store.runNext("worker-intent", async () => {
					throw new Error("not due");
				}),
			).toBe("idle");
			expect(
				await sql`select scope_id, status from platform.outbox_items where scope_id <> 'agent-e' order by scope_id`,
			).toEqual([
				{ scope_id: "agent-b", status },
				{ scope_id: "agent-c", status },
				{ scope_id: "agent-d", status },
			]);
		},
	);

	it.each(["identity", "candidate"] as const)(
		"immediately continues real same-phase %s progress but delays an unchanged result",
		async (progress) => {
			await seedAgent("agent-a", "applying");
			const worker = createWorkloadReconciliationV1({
				store,
				runtime: {
					...runtime(),
					apply: async (state) => ({
						status: "prepared",
						candidate:
							progress === "candidate"
								? {
										...state.candidate,
										deployment: { admitted: true, applied: true },
									}
								: state.candidate,
						identity:
							progress === "identity"
								? { uid: "new-uid", generation: 2 }
								: state.identity,
					}),
				},
			});
			expect(await worker.tick("worker-progress")).toBe("advanced");
			expect(await scheduledDelay()).toBe(0);
			expect(await worker.tick("worker-progress")).toBe("advanced");
			expect(await scheduledDelay()).toBe(1_000);
			expect(await worker.tick("worker-progress")).toBe("idle");
		},
	);

	it("keeps pending and failed cleanup or close steps at their existing retry intervals", async () => {
		const original = await seedAgent("agent-a", "applying");
		for (const phase of [
			"applying",
			"observing",
			"closing",
			"cleaning",
		] as const) {
			const state = {
				...original,
				phase,
				attempts: phase === "closing" || phase === "cleaning" ? 5 : 0,
			};
			await sql`update platform.workload_reconciliations set state = ${sql.json(state as unknown as postgres.JSONValue)}, next_attempt_at = clock_timestamp()`;
			const worker = createWorkloadReconciliationV1({
				store,
				runtime: {
					...runtime(),
					apply: async () => "pending",
					observe: async () => "pending",
					closeRoute: async () => {
						throw new Error("temporary failure");
					},
				},
			});
			expect(await worker.tick("worker-pending")).toBe("advanced");
			expect(await scheduledDelay()).toBe(
				phase === "closing" || phase === "cleaning" ? 2_000 : 1_000,
			);
			expect(await worker.tick("worker-pending")).toBe("idle");
		}
	});

	it("does not treat cleared attempts or refreshed capability observations as progress", async () => {
		const state = await seedAgent("agent-a", "applying");
		await sql`update platform.workload_reconciliations set state = ${sql.json({ ...state, attempts: 3 } as unknown as postgres.JSONValue)}`;
		expect(
			await store.runNext("worker-observation", async (input) => {
				if (!input.state) throw new Error();
				return {
					...input.state,
					attempts: 0,
					capabilities: {
						browser: {
							status: "available",
							observedAt: new Date().toISOString(),
						},
					},
				};
			}),
		).toBe("advanced");
		expect(await scheduledDelay()).toBe(1_000);
	});
});

function secretCryptoFixture() {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", {
		modulusLength: 3072,
	});
	const publicKeySpkiDer = publicKey.export({ format: "der", type: "spki" });
	const privateKeyPkcs8Der = privateKey.export({
		format: "der",
		type: "pkcs8",
	});
	const encryptionKeys = {
		schemaVersion: 1 as const,
		activeWrappingKeyVersion: "key-a",
		keys: [
			{
				schemaVersion: 1 as const,
				keyVersion: "key-a",
				wrappingAlgorithmVersion: "rsa-oaep-sha256:v1" as const,
				publicKeySpkiDerBase64: publicKeySpkiDer.toString("base64"),
				publicKeyFingerprint: createHash("sha256")
					.update(publicKeySpkiDer)
					.digest("hex"),
				rsaModulusBits: 3072,
				status: "active" as const,
			},
		],
	};
	const keys = [
		{
			keyVersion: "key-a",
			privateKeyPkcs8DerBase64: privateKeyPkcs8Der.toString("base64"),
		},
	];
	return {
		encryptor: createSecretEncryptorV1({ encryptionKeys }),
		decryptor: createSecretKeyringDecryptorV1({ keys }),
		workloadDecryptor: createWorkloadSecretKeyringDecryptorV1({ keys }),
	};
}

async function configureSecretReference(
	revision: number,
	reference: {
		readonly secretId: string;
		readonly name: string;
		readonly version: number;
	},
) {
	const [row] = await sql<
		{ configuration: Record<string, unknown> }[]
	>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
	const configuration = {
		...row?.configuration,
		revision,
		secrets: [{ ...reference, isSet: true }],
	};
	if (revision === 1) {
		await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(configuration as unknown as postgres.JSONValue)} where agent_id = 'agent-a' and revision = 1`;
		return;
	}
	await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) select 'agent-a', ${revision}, source_reference, ${sql.json(configuration)}, now() from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
	await sql`update platform.agents set current_configuration_revision = ${revision} where id = 'agent-a'`;
}

async function insertSecretRecord(record: PlatformSecretRecordV1) {
	await sql`insert into platform.secret_records(agent_id, secret_id, secret_version, configuration_revision, owner_type, owner_id, name, lifecycle_state, dek_fingerprint, wrapping_key_version, record, created_at, updated_at) values (${record.agentId}, ${record.secretId}, ${record.secretVersion}, ${record.configRevision}, ${record.ownerType}, ${record.ownerId}, ${record.name}, ${record.lifecycleState}, ${record.crypto.dekFingerprint}, ${record.crypto.wrappingKeyVersion}, ${sql.json(record)}, now(), now())`;
}

function materializedRecord(
	record: PlatformSecretRecordV1,
	lifecycleState: "applying" | "observed" | "failed",
) {
	const name = immutableSecretNameV1({
		schemaVersion: 1,
		agentId: record.agentId,
		secretId: record.secretId,
		secretVersion: record.secretVersion,
		configRevision: record.configRevision,
		ownerType: record.ownerType,
		ownerId: record.ownerId,
		name: record.name,
		wrappingKeyVersion: record.crypto.wrappingKeyVersion,
		lifecycleState,
		failureRetryable: lifecycleState === "failed" ? false : null,
		encryptedRecord: record,
	});
	const kubernetesSecretRef = {
		schemaVersion: 1 as const,
		ownerType: record.ownerType,
		ownerId: record.ownerId,
		agentId: record.agentId,
		secretId: record.secretId,
		secretVersion: record.secretVersion,
		configRevision: record.configRevision,
		algorithmVersion: record.crypto.algorithmVersion,
		wrappingAlgorithmVersion: record.crypto.wrappingAlgorithmVersion,
		wrappingKeyVersion: record.crypto.wrappingKeyVersion,
		name,
	};
	const activationFence = {
		schemaVersion: 1 as const,
		agentId: record.agentId,
		secretId: record.secretId,
		secretVersion: record.secretVersion,
		configRevision: record.configRevision,
		kubernetesSecretName: name,
		workloadUid: "workload-a",
		workloadGeneration: 1,
		fence: 1,
	};
	return validatePlatformSecretRecordV1({
		...record,
		lifecycleState,
		...(lifecycleState === "failed"
			? {
					error: {
						schemaVersion: 1,
						code: "SECRET_METADATA_INVALID",
						message: "Secret metadata is invalid",
						retryable: false,
						traceId: "trace-a",
					},
				}
			: { kubernetesSecretRef, activationFence }),
	});
}

async function expectResolverRejection() {
	const step = vi.fn();
	await expect(
		first.runNext("worker-a", async () => {
			step();
			throw new Error("resolver accepted an invalid Secret binding");
		}),
	).rejects.toThrow("Workload reconciliation persistence failed");
	expect(step).not.toHaveBeenCalled();
}

describe("PostgreSQL Workload steps", () => {
	it("discovers API-created Agents without an approval revision", async () => {
		await sql`update platform.agent_applications
			set creation_channel = 'api', creator_principal_type = 'application',
				creator_principal_id = 'api-application', approval_revision = null
			where agent_id = 'agent-a'`;
		const step = vi.fn(async (input: WorkloadReconciliationInputV1) =>
			preflightState(input),
		);
		expect(await first.runNext("worker-api-discovery", step)).toBe("advanced");
		expect(step).toHaveBeenCalledTimes(1);
		expect(step.mock.calls[0]?.[0].management.status).toBe("creating");
	});

	it.each(["candidate", "verified"] as const)(
		"rejects invalid historical %s configurations before a Worker step",
		async (key) => {
			const [row] = await sql<
				{ configuration: Record<string, unknown> }[]
			>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a'`;
			if (!row) throw new Error();
			for (const corrupt of [
				{ agentId: "other-agent" },
				{ schemaVersion: 99 },
				{
					source: {
						...(row.configuration.source as Record<string, unknown>),
						imageDigest: `sha256:${"b".repeat(64)}`,
					},
				},
				{
					secrets: [{ name: "TOKEN", secretId: "x", version: 0, isSet: true }],
				},
			]) {
				const legacy = {
					...row.configuration,
					schemaVersion: 1,
					actions: [],
					actionSetRevision: "legacy-policy",
				};
				const version = {
					configuration: legacy,
					deployment: { admitted: true },
				};
				const state = {
					schemaVersion: 1,
					agentId: "agent-a",
					sourceConfigurationRevision: 1,
					sourceLifecycleRevision: 1,
					revision: 1,
					fence: 1,
					phase: "ready",
					candidate: version,
					verified: version,
					verifiedRevision: 1,
					identity: { uid: "uid-a", generation: 1 },
					rollback: false,
					failureCode: null,
					attempts: 0,
					[key]: { ...version, configuration: { ...legacy, ...corrupt } },
				};
				await sql`insert into platform.workload_reconciliations (agent_id, revision, state, next_attempt_at) values ('agent-a', 1, ${sql.json(state as unknown as postgres.JSONValue)}, clock_timestamp()) on conflict (agent_id) do update set state = excluded.state`;
				const step = vi.fn();
				await expect(
					first.runNext("worker-invalid-snapshot", step),
				).rejects.toThrow("Workload reconciliation persistence failed");
				expect(step).not.toHaveBeenCalled();
				expect(
					(
						await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
					)[0]?.state,
				).toEqual(state);
			}
		},
	);

	it("backs durable cleanup retries off but keeps waiting for readiness at a fixed interval (#2532)", async () => {
		const store = openPostgresWorkloadReconciliationStoreV1({
			...database,
			retryDelayMs: 1_000,
			monitorDelayMs: 30_000,
		});
		const scheduledIn = async (
			phase: WorkloadReconciliationStateV1["phase"],
			attempts: number,
		) => {
			await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() where agent_id = 'agent-a'`;
			expect(
				await store.runNext("worker-backoff", async (input) => ({
					...preflightState(input, attempts),
					phase,
					...(phase === "cleaning"
						? { failureCode: "reconciliation_failed" as const }
						: {}),
				})),
			).toBe("advanced");
			const [row] = await sql<{ seconds: number }[]>`
				select extract(epoch from (next_attempt_at - clock_timestamp()))::float8 as seconds
				from platform.workload_reconciliations where agent_id = 'agent-a'
			`;
			return Math.round(row?.seconds ?? Number.NaN);
		};
		try {
			expect(await scheduledIn("cleaning", 1)).toBe(1);
			expect(await scheduledIn("cleaning", 6)).toBe(2);
			expect(await scheduledIn("cleaning", 11)).toBe(60);
			// 等待就绪的 attempts 再大也不退避，否则会拖慢就绪检测。
			expect(await scheduledIn("observing", 40)).toBe(1);
			expect(await scheduledIn("ready", 0)).toBe(30);
		} finally {
			await store.close();
		}
	});

	it("starts a new fenced generation after an accepted management command", async () => {
		const worker = createWorkloadReconciliationV1({
			store: first,
			runtime: runtime(),
		});
		for (let i = 0; i < 7; i++) await worker.tick("worker-a");
		const [before] = await sql<
			{
				management_revision: string;
				workload_revision: string;
				fence: string;
			}[]
		>`select management_revision::text, workload_revision::text, fence::text from platform.agent_applications where agent_id = 'agent-a'`;
		expect(before).toEqual({
			management_revision: "2",
			workload_revision: "1",
			fence: "1",
		});

		const transaction = new PostgresAgentManagementTransactionV1({
			databaseUrl: database.databaseUrl,
		});
		try {
			const decision = await createAgentManagementV1(
				transaction,
			).executeManagementCommand(
				{
					schemaVersion: 1,
					command: "stop_agent",
					agentId: "agent-a",
					expectedRevision: 2,
					idempotencyKey: "stop-after-ready",
					requestId: "request-stop-after-ready",
					traceId: "trace-stop-after-ready",
				},
				{
					schemaVersion: 1,
					userId: "owner-a",
					accountStatus: "active",
					organizationIds: [],
					isAdministrator: false,
				},
			);
			expect(decision.outcome).toBe("accepted");
		} finally {
			await transaction.close();
		}

		await worker.tick("worker-a");
		const [after] = await sql<
			{
				workload_revision: string;
				fence: string;
				state: {
					sourceLifecycleRevision: number;
					revision: number;
					fence: number;
					phase: string;
				};
			}[]
		>`select workload_revision::text, fence::text, (select state from platform.workload_reconciliations where agent_id = 'agent-a') state from platform.agent_applications where agent_id = 'agent-a'`;
		expect(after).toEqual({
			workload_revision: "2",
			fence: "2",
			state: expect.objectContaining({
				sourceLifecycleRevision: 2,
				revision: 2,
				fence: 2,
				phase: "closing",
			}),
		});
	});

	it.each([
		{ managementFence: 3, legacyRevision: 7, expectedFence: 8 },
		{ managementFence: 11, legacyRevision: 7, expectedFence: 12 },
	])(
		"takes over a legacy Workload state with management fence $managementFence",
		async ({ managementFence, legacyRevision, expectedFence }) => {
			const [configurationRow] = await sql<
				{ configuration: Record<string, unknown> }[]
			>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
			if (!configurationRow) throw new Error();
			await sql`update platform.agent_applications set fence = ${managementFence} where agent_id = 'agent-a'`;
			await sql`
				insert into platform.workload_reconciliations
					(agent_id, revision, state, next_attempt_at)
				values (
					'agent-a',
					${legacyRevision},
					${sql.json({
						schemaVersion: 1,
						agentId: "agent-a",
						sourceConfigurationRevision: 1,
						sourceLifecycleRevision: 1,
						revision: legacyRevision,
						phase: "preflight",
						candidate: {
							configuration: configurationRow.configuration,
							deployment: null,
						},
						verified: null,
						verifiedRevision: null,
						identity: null,
						rollback: false,
						failureCode: null,
						attempts: 0,
					} as unknown as postgres.JSONValue)},
					clock_timestamp()
				)
			`;

			const step = vi.fn(async (input) => {
				expect(input.management.fence).toBe(expectedFence);
				expect(input.state).toMatchObject({
					revision: legacyRevision,
					fence: expectedFence,
				});
				if (!input.state) throw new Error();
				return input.state;
			});
			expect(await first.runNext("worker-a", step)).toBe("advanced");
			expect(step).toHaveBeenCalledOnce();

			const [application] = await sql<
				{ fence: string }[]
			>`select fence::text from platform.agent_applications where agent_id = 'agent-a'`;
			const [persisted] = await sql<
				{ revision: string; state: { revision: number; fence: number } }[]
			>`select revision::text, state from platform.workload_reconciliations where agent_id = 'agent-a'`;
			expect(application?.fence).toBe(String(expectedFence));
			expect(persisted).toEqual({
				revision: String(legacyRevision),
				state: expect.objectContaining({
					revision: legacyRevision,
					fence: expectedFence,
				}),
			});

			await sql`update platform.agent_applications set fence = ${managementFence} where agent_id = 'agent-a'`;
			await sql`update platform.workload_reconciliations set state = state - 'fence', next_attempt_at = clock_timestamp() where agent_id = 'agent-a'`;
			await expect(
				first.runNext("worker-a", async (input) => {
					expect(input.management.fence).toBe(expectedFence);
					throw new Error("synthetic takeover failure");
				}),
			).rejects.toThrow("Workload reconciliation persistence failed");
			// The takeover commits both fences together before the step runs, so a
			// failed step neither splits them nor repeats the epoch on retry.
			const takenOver = async () => {
				const [application] = await sql<
					{ fence: string }[]
				>`select fence::text from platform.agent_applications where agent_id = 'agent-a'`;
				const [state] = await sql<
					{ fence: number | null }[]
				>`select (state->>'fence')::int as fence from platform.workload_reconciliations where agent_id = 'agent-a'`;
				return { application: application?.fence, state: state?.fence };
			};
			expect(await takenOver()).toEqual({
				application: String(expectedFence),
				state: expectedFence,
			});
			await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() where agent_id = 'agent-a'`;
			await expect(
				first.runNext("worker-a", async (input) => {
					expect(input.management.fence).toBe(expectedFence);
					throw new Error("synthetic retry failure");
				}),
			).rejects.toThrow("Workload reconciliation persistence failed");
			expect(await takenOver()).toEqual({
				application: String(expectedFence),
				state: expectedFence,
			});
		},
	);

	it("advances a migrated legacy fence with a real stop command", async () => {
		const [configurationRow] = await sql<
			{ configuration: Record<string, unknown> }[]
		>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
		if (!configurationRow) throw new Error();
		await sql`update platform.agent_applications set status = 'available', service_availability = 'ready', fence = 3 where agent_id = 'agent-a'`;
		await sql`
			insert into platform.workload_reconciliations
				(agent_id, revision, state, next_attempt_at)
			values (
				'agent-a',
				7,
				${sql.json({
					schemaVersion: 1,
					agentId: "agent-a",
					sourceConfigurationRevision: 1,
					sourceLifecycleRevision: 1,
					revision: 7,
					phase: "ready",
					candidate: {
						configuration: configurationRow.configuration,
						deployment: { admitted: true },
					},
					verified: {
						configuration: configurationRow.configuration,
						deployment: { admitted: true },
					},
					verifiedRevision: 7,
					identity: { uid: "uid-a", generation: 1 },
					rollback: false,
					failureCode: null,
					attempts: 0,
				} as unknown as postgres.JSONValue)},
				clock_timestamp()
			)
		`;
		await first.runNext("worker-migrate", async (input) => {
			expect(input.management.fence).toBe(8);
			if (!input.state) throw new Error();
			return input.state;
		});

		const transaction = new PostgresAgentManagementTransactionV1({
			databaseUrl: database.databaseUrl,
		});
		try {
			const decision = await createAgentManagementV1(
				transaction,
			).executeManagementCommand(
				{
					schemaVersion: 1,
					command: "stop_agent",
					agentId: "agent-a",
					expectedRevision: 1,
					idempotencyKey: "stop-after-legacy-takeover",
					requestId: "request-stop-after-legacy-takeover",
					traceId: "trace-stop-after-legacy-takeover",
				},
				{
					schemaVersion: 1,
					userId: "owner-a",
					accountStatus: "active",
					organizationIds: [],
					isAdministrator: false,
				},
			);
			expect(decision.outcome).toBe("accepted");
		} finally {
			await transaction.close();
		}

		await createWorkloadReconciliationV1({
			store: first,
			runtime: runtime(),
		}).tick("worker-stop");
		const [result] = await sql<
			{
				fence: string;
				workload_revision: string;
				state: {
					fence: number;
					revision: number;
					sourceLifecycleRevision: number;
					phase: string;
				};
			}[]
		>`select fence::text, workload_revision::text, (select state from platform.workload_reconciliations where agent_id = 'agent-a') state from platform.agent_applications where agent_id = 'agent-a'`;
		expect(result).toEqual({
			fence: "9",
			workload_revision: "2",
			state: expect.objectContaining({
				fence: 9,
				revision: 8,
				sourceLifecycleRevision: 2,
				phase: "closing",
			}),
		});
	});

	it.each([1, 2])(
		"persists interrupted rollback cleanup from configuration V%s before adopting newer configuration",
		async (configurationVersion) => {
			const [base] = await sql<
				{ configuration: Record<string, unknown> }[]
			>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
			if (!base) throw new Error();
			for (const revision of [2, 3]) {
				const configuration = { ...base.configuration, revision };
				await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', ${revision}, 'synthetic-configuration', ${sql.json(configuration)}, now())`;
			}
			await sql`update platform.agents set current_configuration_revision = 3 where id = 'agent-a'`;
			const rollbackCandidate = {
				configuration: base.configuration,
				deployment: { admitted: true },
			};
			const persistedCandidate =
				configurationVersion === 1
					? {
							...rollbackCandidate,
							configuration: {
								...base.configuration,
								schemaVersion: 1,
								actions: [],
								actionSetRevision: "historical-policy",
							},
						}
					: rollbackCandidate;
			if (configurationVersion === 1)
				await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(persistedCandidate.configuration as postgres.JSONValue)} where agent_id = 'agent-a' and revision = 1`;
			const identity = { uid: "uid-rollback", generation: 2 };
			await sql`insert into platform.workload_reconciliations(agent_id, revision, state, next_attempt_at) values ('agent-a', 2, ${sql.json(
				{
					schemaVersion: 1,
					agentId: "agent-a",
					sourceConfigurationRevision: 2,
					sourceLifecycleRevision: 1,
					revision: 2,
					fence: 1,
					phase: "cleaning",
					candidate: persistedCandidate,
					verified: persistedCandidate,
					verifiedRevision: 1,
					identity,
					rollback: true,
					failureCode: "reconciliation_failed",
					attempts: 0,
				} as unknown as postgres.JSONValue,
			)}, clock_timestamp())`;
			const readState = async () => {
				const [row] = await sql<
					{ state: WorkloadReconciliationStateV1 }[]
				>`select state from platform.workload_reconciliations where agent_id = 'agent-a'`;
				if (!row) throw new Error();
				return row.state;
			};
			const cleanup = vi
				.fn()
				.mockResolvedValueOnce(false)
				.mockResolvedValue(true);
			const closeRoute = vi.fn(async () => undefined);
			const preflight = vi.fn(runtime().preflight);
			const apply = vi.fn(runtime().apply);
			const adapter = { ...runtime(), cleanup, closeRoute, preflight, apply };
			expect(
				await createWorkloadReconciliationV1({
					store: first,
					runtime: adapter,
				}).tick("worker-interrupt"),
			).toBe("advanced");
			const interrupted = await readState();
			expect(interrupted).toMatchObject({
				phase: "cleaning",
				rollback: true,
				cleanupInterrupted: true,
				sourceConfigurationRevision: 3,
				revision: 2,
				fence: 1,
				candidate: rollbackCandidate,
				identity,
			});
			expect(closeRoute).toHaveBeenCalledWith(interrupted);
			expect(cleanup).not.toHaveBeenCalled();
			// A separate Store instance consumes the durable state after interruption.
			const resumed = createWorkloadReconciliationV1({
				store: second,
				runtime: adapter,
			});
			expect(await resumed.tick("worker-resume")).toBe("advanced");
			expect(await readState()).toEqual(interrupted);
			expect(cleanup).toHaveBeenCalledWith(
				interrupted,
				false,
				expect.anything(),
			);
			expect(preflight).not.toHaveBeenCalled();
			expect(apply).not.toHaveBeenCalled();
			expect(await resumed.tick("worker-finish")).toBe("advanced");
			const next = await readState();
			expect(next).toMatchObject({
				phase: "preflight",
				rollback: false,
				revision: 3,
				identity: null,
				candidate: { configuration: { revision: 3 }, deployment: null },
			});
			expect(next).not.toHaveProperty("cleanupInterrupted");
			expect(cleanup).toHaveBeenCalledTimes(2);
			await expect(
				first.runNext("worker-invalid-phase", async (input) => {
					if (!input.state) throw new Error();
					return { ...input.state, phase: "ready", cleanupInterrupted: true };
				}),
			).rejects.toThrow("Workload reconciliation persistence failed");
			expect(await readState()).toEqual(next);
		},
	);

	it.each([false, true])(
		"resolves interrupted cleaning Secrets from historical candidate, initial=%s",
		async (initial) => {
			const crypto = secretCryptoFixture();
			const candidateSecret = crypto.encryptor.encrypt({
				schemaVersion: 1,
				secretId: "candidate-history-key",
				ownerType: "agent-owner",
				ownerId: "owner-a",
				agentId: "agent-a",
				name: "CANDIDATE_HISTORY_KEY",
				secretVersion: 1,
				configRevision: 2,
				plaintext: "synthetic-candidate-history-value",
				occurredAt: "2026-09-09T00:00:00Z",
			});
			const [base] = await sql<
				{ configuration: Record<string, unknown> }[]
			>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
			if (!base) throw new Error();
			const candidateConfiguration = {
				...base.configuration,
				revision: 2,
				secrets: [
					{
						secretId: candidateSecret.secretId,
						name: candidateSecret.name,
						version: candidateSecret.secretVersion,
						isSet: true,
					},
				],
			};
			const currentConfiguration = {
				...base.configuration,
				revision: 3,
				source: {
					...(base.configuration.source as Record<string, unknown>),
					imageDigest: `sha256:${"c".repeat(64)}`,
				},
				secrets: [],
			};
			await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, 'candidate-history', ${sql.json(candidateConfiguration)}, now()), ('agent-a', 3, ${currentConfiguration.source.imageDigest}, ${sql.json(currentConfiguration)}, now())`;
			await sql`update platform.agents set current_configuration_revision = 3 where id = 'agent-a'`;
			await insertSecretRecord(candidateSecret);
			await sql`insert into platform.workload_reconciliations(agent_id, revision, state, next_attempt_at) values ('agent-a', 2, ${sql.json(
				{
					schemaVersion: 1,
					agentId: "agent-a",
					sourceConfigurationRevision: 3,
					sourceLifecycleRevision: 1,
					revision: 2,
					fence: 1,
					phase: "cleaning",
					candidate: {
						configuration: candidateConfiguration,
						deployment: null,
					},
					verified: initial
						? null
						: { configuration: base.configuration, deployment: null },
					verifiedRevision: initial ? null : 1,
					identity: { uid: "uid-candidate", generation: 2 },
					rollback: false,
					cleanupInterrupted: true,
					failureCode: "reconciliation_failed",
					attempts: 0,
				} as unknown as postgres.JSONValue,
			)}, clock_timestamp())`;

			const step = vi.fn(async (input) => {
				expect(input.configuration.revision).toBe(3);
				expect(input.secrets?.bindings).toHaveLength(1);
				expect(
					validatePlatformSecretRecordV1(input.secrets?.bindings[0]?.record)
						.configRevision,
				).toBe(2);
				if (!input.state) throw new Error();
				return input.state;
			});
			expect(await first.runNext("worker-history", step)).toBe("advanced");
			expect(step).toHaveBeenCalledOnce();
		},
	);

	it("binds unchanged Secrets to image and environment revisions without stale activation", async () => {
		const crypto = secretCryptoFixture();
		const record = crypto.encryptor.encrypt({
			schemaVersion: 1,
			secretId: "fixture-key",
			ownerType: "agent-owner",
			ownerId: "owner-a",
			agentId: "agent-a",
			name: "FIXTURE_KEY",
			secretVersion: 1,
			configRevision: 1,
			plaintext: "synthetic-fixture-value",
			occurredAt: "2026-09-07T00:00:00Z",
		});
		await sql`update platform.agent_configuration_revisions set configuration = jsonb_set(configuration, '{secrets}', ${sql.json([{ secretId: record.secretId, name: record.name, version: 1, isSet: true }])}) where agent_id = 'agent-a'`;
		await sql`insert into platform.secret_records(agent_id, secret_id, secret_version, configuration_revision, owner_type, owner_id, name, lifecycle_state, dek_fingerprint, wrapping_key_version, record, created_at, updated_at) values ('agent-a', ${record.secretId}, 1, 1, 'agent-owner', 'owner-a', ${record.name}, 'pending', ${record.crypto.dekFingerprint}, 'key-a', ${sql.json(record)}, now(), now())`;
		const api = fakeKubernetesApi();
		const buffers: Uint8Array[] = [];
		api.failAfter(2);
		async function advance(registry = workloadRegistryFixture()) {
			for (let i = 0; i < 12; i++) {
				const runtime = createWorkloadRuntimeV1({
					templateModelBindings: [],
					workerId: `worker-${i}`,
					client: api.client,
					policy: workloadTestPolicy,
					registry,
					admissionPolicyRef: "policy-a",
					registrySubjectRef: "subject-a",
					decryptor: {
						async decrypt(input) {
							const result = await crypto.decryptor.decrypt(input);
							if (result.outcome === "decrypted")
								buffers.push(result.plaintext);
							return result;
						},
					},
					fetch: async () => new Response("ok"),
					probeRuntime: async () => ({ core: "passed", capabilities: {} }),
				});
				await createWorkloadReconciliationV1({
					store: i % 2 ? first : second,
					runtime,
				}).tick(`worker-${i}`);
			}
		}
		await advance();
		const [secret] = await sql`select record from platform.secret_records`;
		expect(secret?.record.lifecycleState).toBe("active");
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]?.state
				.phase,
		).toBe("ready");
		expect(
			[...api.resources.values()].filter(
				(resource) => resource.kind === "Secret",
			),
		).toHaveLength(1);
		expect(buffers.length).toBeGreaterThan(1);
		expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(
			true,
		);
		const audits = await sql`select action, details from platform.audit_events`;
		expect(audits.some((audit) => audit.action === "secret.decrypt")).toBe(
			true,
		);
		expect(JSON.stringify(audits)).not.toContain("synthetic-fixture-value");
		const [old] =
			await sql`select configuration from platform.agent_configuration_revisions where revision = 1`;
		const activationCount = (
			await sql`select * from platform.audit_events where action = 'secret.activate'`
		).length;
		const upgraded = {
			...old?.configuration,
			revision: 2,
			source: {
				...old?.configuration.source,
				imageDigest: `sha256:${"b".repeat(64)}`,
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, ${upgraded.source.imageDigest}, ${sql.json(upgraded)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
		const decryptCount = buffers.length;
		await advance();
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]
				?.state,
		).toMatchObject({
			phase: "ready",
			sourceConfigurationRevision: 2,
			candidate: { configuration: { revision: 2 } },
		});
		const revisionTwo = await sql<
			{
				configuration_revision: string;
				lifecycle_state: string;
				record: { crypto: { aadBinding: { configRevision: number } } };
			}[]
		>`
			select configuration_revision::text, lifecycle_state, record
			from platform.secret_records order by configuration_revision
		`;
		expect(revisionTwo).toHaveLength(1);
		expect(revisionTwo[0]).toMatchObject({
			configuration_revision: "1",
			lifecycle_state: "active",
			record: { crypto: { aadBinding: { configRevision: 1 } } },
		});
		expect(buffers).toHaveLength(decryptCount);
		expect(
			await sql`select * from platform.audit_events where action = 'secret.activate'`,
		).toHaveLength(activationCount);

		const envOnlyUpgrade = {
			...upgraded,
			revision: 3,
			environment: [{ name: "SYNTHETIC_FLAG", value: "enabled" }],
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 3, ${envOnlyUpgrade.source.imageDigest}, ${sql.json(envOnlyUpgrade)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 3 where id = 'agent-a'`;
		await Promise.all([
			createWorkloadReconciliationV1({
				store: first,
				runtime: createWorkloadRuntimeV1({
					templateModelBindings: [],
					workerId: "worker-r3-a",
					client: api.client,
					policy: workloadTestPolicy,
					registry: workloadRegistryFixture(),
					admissionPolicyRef: "policy-a",
					registrySubjectRef: "subject-a",
					decryptor: crypto.decryptor,
					fetch: async () => new Response("ok"),
					probeRuntime: async () => ({ core: "passed", capabilities: {} }),
				}),
			}).tick("worker-r3-a"),
			createWorkloadReconciliationV1({
				store: second,
				runtime: createWorkloadRuntimeV1({
					templateModelBindings: [],
					workerId: "worker-r3-b",
					client: api.client,
					policy: workloadTestPolicy,
					registry: workloadRegistryFixture(),
					admissionPolicyRef: "policy-a",
					registrySubjectRef: "subject-a",
					decryptor: crypto.decryptor,
					fetch: async () => new Response("ok"),
					probeRuntime: async () => ({ core: "passed", capabilities: {} }),
				}),
			}).tick("worker-r3-b"),
		]);
		await advance();
		await advance();
		const revisionThree = await sql<
			{
				configuration_revision: string;
				lifecycle_state: string;
				record: { crypto: { aadBinding: { configRevision: number } } };
			}[]
		>`
			select configuration_revision::text, lifecycle_state, record
			from platform.secret_records order by configuration_revision
		`;
		expect(revisionThree).toHaveLength(1);
		expect(revisionThree[0]).toMatchObject({
			configuration_revision: "1",
			lifecycle_state: "active",
			record: { crypto: { aadBinding: { configRevision: 1 } } },
		});
		expect(buffers).toHaveLength(decryptCount);

		const skippedRevision = {
			...envOnlyUpgrade,
			revision: 4,
			source: {
				...envOnlyUpgrade.source,
				imageDigest: `sha256:${"d".repeat(64)}`,
			},
		};
		const newestRevision = {
			...skippedRevision,
			revision: 5,
			source: {
				...skippedRevision.source,
				imageDigest: `sha256:${"e".repeat(64)}`,
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 4, ${skippedRevision.source.imageDigest}, ${sql.json(skippedRevision)}, now()), ('agent-a', 5, ${newestRevision.source.imageDigest}, ${sql.json(newestRevision)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 5 where id = 'agent-a'`;
		await advance();
		const afterStaleRevision = await sql<
			{
				configuration_revision: string;
				lifecycle_state: string;
			}[]
		>`
			select configuration_revision::text, lifecycle_state
			from platform.secret_records order by configuration_revision
		`;
		expect(afterStaleRevision).toEqual([
			{ configuration_revision: "1", lifecycle_state: "active" },
		]);
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]
				?.state,
		).toMatchObject({ sourceConfigurationRevision: 5, phase: "ready" });

		const rejectedRevision = {
			...newestRevision,
			revision: 6,
			source: {
				...newestRevision.source,
				imageDigest: `sha256:${"f".repeat(64)}`,
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 6, ${rejectedRevision.source.imageDigest}, ${sql.json(rejectedRevision)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 6 where id = 'agent-a'`;
		await advance({
			admit: rejectRegistryAdmission,
		});
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]
				?.state,
		).toMatchObject({
			phase: "rejected",
			verified: { configuration: { revision: 5 } },
		});
		expect(
			await sql`select * from platform.secret_records where configuration_revision = 6`,
		).toHaveLength(0);
		expect(
			(
				await sql`select record from platform.secret_records where configuration_revision = 1`
			)[0]?.record.lifecycleState,
		).toBe("active");

		const deniedRevision = {
			...rejectedRevision,
			revision: 7,
			source: {
				...rejectedRevision.source,
				imageDigest: `sha256:${"7".repeat(64)}`,
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 7, ${deniedRevision.source.imageDigest}, ${sql.json(deniedRevision)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 7 where id = 'agent-a'`;
		await advance({
			admit: rejectRegistryAdmission,
		});
		expect(
			await sql`select * from platform.secret_records where configuration_revision = 7`,
		).toHaveLength(0);
	});

	it("keeps an activating Secret bound to its candidate during an environment revision", async () => {
		const crypto = secretCryptoFixture();
		const record = crypto.encryptor.encrypt({
			schemaVersion: 1,
			secretId: "activating-secret",
			ownerType: "agent-owner",
			ownerId: "owner-a",
			agentId: "agent-a",
			name: "ACTIVATING_SECRET",
			secretVersion: 1,
			configRevision: 1,
			plaintext: "candidate-secret",
			occurredAt: "2026-09-07T00:00:00Z",
		});
		await configureSecretReference(1, {
			secretId: record.secretId,
			name: record.name,
			version: record.secretVersion,
		});
		const [base] = await sql<{ configuration: Record<string, unknown> }[]>`
			select configuration from platform.agent_configuration_revisions
			where agent_id = 'agent-a' and revision = 1
		`;
		if (!base) throw new Error("missing base configuration");
		const current = {
			...base.configuration,
			revision: 2,
			environment: [{ name: "LOG_LEVEL", value: "info" }],
		};
		await sql`
			insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, configuration, created_at)
			select 'agent-a', 2, source_reference, ${sql.json(current)}, now()
			from platform.agent_configuration_revisions
			where agent_id = 'agent-a' and revision = 1
		`;
		await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
		await insertSecretRecord(record);
		await sql`
			insert into platform.workload_reconciliations
			(agent_id, revision, state, next_attempt_at)
			values ('agent-a', 1, ${sql.json({
				schemaVersion: 1,
				agentId: "agent-a",
				sourceConfigurationRevision: 1,
				sourceLifecycleRevision: 1,
				revision: 1,
				fence: 1,
				phase: "activating",
				candidate: { configuration: base.configuration, deployment: null },
				verified: null,
				verifiedRevision: null,
				identity: null,
				rollback: false,
				failureCode: null,
				attempts: 1,
			} as unknown as postgres.JSONValue)}, clock_timestamp())
		`;
		const step = vi.fn(async (input: WorkloadReconciliationInputV1) => {
			if (!input.state) throw new Error("missing reconciliation state");
			return {
				...input.state,
				sourceConfigurationRevision: input.configuration.revision,
			};
		});
		expect(await first.runNext("worker-activating", step)).toBe("advanced");
		expect(step).toHaveBeenCalledOnce();
		const binding = step.mock.calls[0]?.[0]?.secrets?.bindings[0];
		expect(step.mock.calls[0]?.[0]?.secrets?.bindings).toHaveLength(1);
		expect(binding).toBeDefined();
		if (!binding) throw new Error("missing secret binding");
		expect(validatePlatformSecretRecordV1(binding.record).configRevision).toBe(
			1,
		);
	});
	it.each([
		["pending", false],
		["applying", false],
		["observed", false],
		["observed", true],
	] as const)(
		"reclaims a failed current %s Secret with verified rollback %s",
		async (lifecycleState, hasVerifiedWorkload) => {
			const crypto = secretCryptoFixture();
			const origin = crypto.encryptor.encrypt({
				schemaVersion: 1,
				secretId: "origin-key",
				ownerType: "agent-owner",
				ownerId: "owner-a",
				agentId: "agent-a",
				name: "ORIGIN_KEY",
				secretVersion: 1,
				configRevision: 1,
				plaintext: "synthetic-origin-value",
				occurredAt: "2026-09-08T00:00:00Z",
			});
			const activeOrigin = validatePlatformSecretRecordV1({
				...materializedRecord(origin, "observed"),
				lifecycleState: "active",
			});
			if (activeOrigin.lifecycleState !== "active") throw new Error();
			const pending = crypto.encryptor.encrypt({
				schemaVersion: 1,
				secretId: "candidate-key",
				ownerType: "agent-owner",
				ownerId: "owner-a",
				agentId: "agent-a",
				name: "CANDIDATE_KEY",
				secretVersion: 1,
				configRevision: 2,
				plaintext: "synthetic-candidate-value",
				occurredAt: "2026-09-08T00:00:00Z",
			});
			const [base] = await sql<
				{ configuration: Record<string, unknown>; source_reference: string }[]
			>`select configuration, source_reference from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
			const originReference = {
				secretId: origin.secretId,
				name: origin.name,
				version: origin.secretVersion,
				isSet: true,
			};
			const candidateConfigurationReference = {
				secretId: pending.secretId,
				name: pending.name,
				version: pending.secretVersion,
				isSet: true,
			};
			const originConfiguration = {
				...base?.configuration,
				secrets: [originReference],
			};
			const originSource = base?.configuration.source;
			if (
				!originSource ||
				typeof originSource !== "object" ||
				Array.isArray(originSource)
			)
				throw new Error("Fixture configuration is unavailable");
			const originImageDigest = Reflect.get(originSource, "imageDigest");
			if (typeof originImageDigest !== "string")
				throw new Error("Fixture image is unavailable");
			const candidateConfiguration = {
				...originConfiguration,
				revision: 2,
				source: {
					...originSource,
					imageDigest: `sha256:${"b".repeat(64)}`,
				},
				secrets: [candidateConfigurationReference, originReference],
			};
			await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(originConfiguration)} where agent_id = 'agent-a' and revision = 1`;
			await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, ${candidateConfiguration.source.imageDigest}, ${sql.json(candidateConfiguration)}, now())`;
			await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
			await insertSecretRecord(activeOrigin);

			const api = fakeKubernetesApi();
			const originName = immutableSecretNameV1({
				schemaVersion: 1,
				agentId: activeOrigin.agentId,
				secretId: activeOrigin.secretId,
				secretVersion: activeOrigin.secretVersion,
				configRevision: activeOrigin.configRevision,
				ownerType: activeOrigin.ownerType,
				ownerId: activeOrigin.ownerId,
				name: activeOrigin.name,
				wrappingKeyVersion: activeOrigin.crypto.wrappingKeyVersion,
				lifecycleState: "active",
				failureRetryable: null,
				encryptedRecord: activeOrigin,
			});
			api.resources.set(`Secret/${originName}`, {
				apiVersion: "v1",
				kind: "Secret",
				metadata: { name: originName },
			});
			const candidateReference = {
				schemaVersion: 1 as const,
				ownerType: pending.ownerType,
				ownerId: pending.ownerId,
				agentId: pending.agentId,
				secretId: pending.secretId,
				secretVersion: pending.secretVersion,
				configRevision: pending.configRevision,
				algorithmVersion: pending.crypto.algorithmVersion,
				wrappingAlgorithmVersion: pending.crypto.wrappingAlgorithmVersion,
				wrappingKeyVersion: pending.crypto.wrappingKeyVersion,
				name: immutableSecretNameV1({
					schemaVersion: 1,
					agentId: pending.agentId,
					secretId: pending.secretId,
					secretVersion: pending.secretVersion,
					configRevision: pending.configRevision,
					ownerType: pending.ownerType,
					ownerId: pending.ownerId,
					name: pending.name,
					wrappingKeyVersion: pending.crypto.wrappingKeyVersion,
					lifecycleState,
					failureRetryable: null,
					encryptedRecord: pending,
				}),
			};
			const fixtureDesired = workloadDesiredFixture(2);
			const candidateDesired = validateAgentWorkloadDesiredV1({
				...fixtureDesired,
				fence: 1,
				imageDigest: candidateConfiguration.source.imageDigest,
				registryAdmission: {
					...fixtureDesired.registryAdmission,
					immutableDigest: candidateConfiguration.source.imageDigest,
					policyEvidence: {
						...fixtureDesired.registryAdmission.policyEvidence,
						imageDigest: candidateConfiguration.source.imageDigest,
					},
				},
				secretRefs: [candidateReference],
			});
			const rejectedClient = {
				...api.client,
				async create(object: Parameters<typeof api.client.create>[0]) {
					if (object.kind !== "Secret")
						throw new WorkloadKubernetesError("unavailable");
					return api.client.create(object);
				},
			} as typeof api.client;
			let client = rejectedClient;
			if (lifecycleState === "pending") {
				await insertSecretRecord(pending);
			} else {
				const adapter = createKubernetesRuntimeAdapterV1({
					client: api.client,
					policy: workloadTestPolicy,
					probe: async () => true,
				});
				const secretUid = await adapter.applyImmutableSecret(
					candidateDesired,
					candidateReference.name,
					pending.name,
					new Uint8Array([1, 2, 3]),
				);
				const identity = await adapter.apply(candidateDesired);
				if (!identity || identity === "pending") throw new Error();
				const originDesired = validateAgentWorkloadDesiredV1({
					...candidateDesired,
					requestId: "request-origin",
					configRevision: 1,
					workloadRevision: 1,
					fence: 1,
					expectedWorkload: {
						state: "present",
						workloadUid: identity.uid,
						workloadGeneration: identity.generation,
					},
					imageDigest: originImageDigest,
					registryAdmission: {
						...candidateDesired.registryAdmission,
						immutableDigest: originImageDigest,
						policyEvidence: {
							...candidateDesired.registryAdmission.policyEvidence,
							imageDigest: originImageDigest,
						},
					},
					secretRefs: [activeOrigin.kubernetesSecretRef],
				});
				const activationFence = {
					schemaVersion: 1 as const,
					agentId: pending.agentId,
					secretId: pending.secretId,
					secretVersion: pending.secretVersion,
					configRevision: pending.configRevision,
					kubernetesSecretName: candidateReference.name,
					workloadUid: identity.uid,
					workloadGeneration: identity.generation,
					fence: 7,
				};
				await adapter.bindSecretFence(
					candidateDesired,
					identity,
					candidateReference.name,
					activationFence.fence,
					secretUid,
				);
				await insertSecretRecord(
					validatePlatformSecretRecordV1({
						...pending,
						lifecycleState,
						kubernetesSecretRef: candidateReference,
						activationFence,
					}),
				);
				await sql`insert into platform.workload_reconciliations(agent_id, revision, state, next_attempt_at) values ('agent-a', 2, ${sql.json(
					{
						schemaVersion: 1,
						agentId: "agent-a",
						sourceConfigurationRevision: 2,
						sourceLifecycleRevision: 1,
						revision: 2,
						fence: 1,
						phase: "cleaning",
						candidate: {
							configuration: candidateConfiguration,
							deployment: candidateDesired,
						},
						verified: hasVerifiedWorkload
							? {
									configuration: originConfiguration,
									deployment: originDesired,
								}
							: null,
						verifiedRevision: hasVerifiedWorkload ? 1 : null,
						identity,
						rollback: false,
						failureCode: "reconciliation_failed",
						attempts: 0,
					},
				)}, clock_timestamp())`;
				client = api.client;
			}
			const runtime = createWorkloadRuntimeV1({
				templateModelBindings: [],
				workerId: "worker-cleanup",
				client,
				policy: workloadTestPolicy,
				registry: workloadRegistryFixture(),
				admissionPolicyRef: "policy-a",
				registrySubjectRef: "subject-a",
				decryptor: crypto.decryptor,
				fetch: async () => new Response("ok"),
				probeRuntime: async () => ({ core: "passed", capabilities: {} }),
			});
			const worker = createWorkloadReconciliationV1({
				store: first,
				runtime,
				maximumAttempts: 2,
			});
			for (let i = 0; i < (lifecycleState === "pending" ? 6 : 1); i++)
				await worker.tick("worker-cleanup");

			expect(
				(await sql`select state from platform.workload_reconciliations`)[0]
					?.state,
			).toMatchObject(
				hasVerifiedWorkload
					? {
							phase: "applying",
							rollback: true,
							revision: 3,
							sourceConfigurationRevision: 2,
							candidate: { configuration: { revision: 1 } },
						}
					: { phase: "failed", sourceConfigurationRevision: 2 },
			);
			expect(
				await sql<
					{ secret_id: string; lifecycle_state: string; record: unknown }[]
				>`select secret_id, lifecycle_state, record from platform.secret_records order by secret_id`,
			).toEqual([
				{
					secret_id: "candidate-key",
					lifecycle_state: "failed",
					record: expect.anything(),
				},
				{
					secret_id: "origin-key",
					lifecycle_state: "active",
					record: expect.anything(),
				},
			]);
			expect(
				(
					await sql`select record from platform.secret_records where secret_id = 'candidate-key'`
				)[0]?.record,
			).toMatchObject({
				lifecycleState: "failed",
				error: { code: "SECRET_ACTIVATION_FAILED", retryable: true },
			});
			expect(
				[...api.resources.values()]
					.filter((resource) => resource.kind === "Secret")
					.map((resource) => resource.metadata?.name),
			).toEqual([originName]);
			if (hasVerifiedWorkload) {
				expect(
					await api.client.read("StatefulSet", candidateDesired.service.name),
				).not.toBeNull();
				expect(
					await api.client.read(
						"PersistentVolumeClaim",
						`${candidateDesired.service.name}-data`,
					),
				).not.toBeNull();
			} else {
				expect(
					[...api.resources.values()].filter(
						(resource) =>
							resource.kind === "Ingress" || resource.kind === "Service",
					),
				).toEqual([]);
			}
		},
	);
	it("rejects foreign owner, foreign Agent, retired, and mismatched Secret material", async () => {
		const crypto = secretCryptoFixture();
		const pending = crypto.encryptor.encrypt({
			schemaVersion: 1,
			secretId: "fixture-key",
			ownerType: "agent-owner",
			ownerId: "owner-a",
			agentId: "agent-a",
			name: "FIXTURE_KEY",
			secretVersion: 1,
			configRevision: 1,
			plaintext: "synthetic-fixture-value",
			occurredAt: "2026-09-07T00:00:00Z",
		});
		await configureSecretReference(1, {
			secretId: pending.secretId,
			name: pending.name,
			version: pending.secretVersion,
		});
		const foreignOwner = validatePlatformSecretRecordV1({
			...pending,
			ownerId: "owner-b",
			crypto: {
				...pending.crypto,
				aadBinding: { ...pending.crypto.aadBinding, ownerId: "owner-b" },
			},
		});
		await insertSecretRecord(foreignOwner);
		await expectResolverRejection();

		await sql`truncate platform.secret_records, platform.retired_secret_wrapping_keys cascade`;
		await insertSecretRecord(pending);
		await sql`insert into platform.retired_secret_wrapping_keys(key_version, retired_at) values (${pending.crypto.wrappingKeyVersion}, now())`;
		await expectResolverRejection();

		await sql`truncate platform.secret_records, platform.retired_secret_wrapping_keys cascade`;
		const mismatchedVersion = validatePlatformSecretRecordV1({
			...pending,
			secretVersion: 2,
			crypto: {
				...pending.crypto,
				dekFingerprint: "f".repeat(64),
				aadBinding: { ...pending.crypto.aadBinding, secretVersion: 2 },
			},
		});
		await insertSecretRecord(mismatchedVersion);
		await expectResolverRejection();

		await sql`insert into platform.agents(id, current_configuration_revision, authorization_revision) values ('agent-b', 1, 'authorization-b')`;
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) select 'agent-b', 1, source_reference, jsonb_set(configuration, '{agentId}', '"agent-b"'), now() from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
		await sql`insert into platform.agent_owners(agent_id, owner_id, created_at) values ('agent-b', 'owner-b', now())`;
		const foreignAgent = validatePlatformSecretRecordV1({
			...pending,
			agentId: "agent-b",
			ownerId: "owner-b",
			crypto: {
				...pending.crypto,
				dekFingerprint: "e".repeat(64),
				aadBinding: {
					...pending.crypto.aadBinding,
					agentId: "agent-b",
					ownerId: "owner-b",
				},
			},
		});
		await insertSecretRecord(foreignAgent);
		await expectResolverRejection();
	});
	it.each(["pending", "applying", "observed", "failed"] as const)(
		"rejects a historical %s Secret record",
		async (lifecycleState) => {
			const crypto = secretCryptoFixture();
			const pending = crypto.encryptor.encrypt({
				schemaVersion: 1,
				secretId: "fixture-key",
				ownerType: "agent-owner",
				ownerId: "owner-a",
				agentId: "agent-a",
				name: "FIXTURE_KEY",
				secretVersion: 1,
				configRevision: 1,
				plaintext: "synthetic-fixture-value",
				occurredAt: "2026-09-07T00:00:00Z",
			});
			await configureSecretReference(2, {
				secretId: pending.secretId,
				name: pending.name,
				version: pending.secretVersion,
			});
			await insertSecretRecord(
				lifecycleState === "pending"
					? pending
					: materializedRecord(pending, lifecycleState),
			);
			await expectResolverRejection();
		},
	);
	it.each(["custom", "standard"] as const)(
		"retains generic Secret active-origin checks for %s under trusted V4",
		async (kind) => {
			if (kind === "standard") {
				const [row] = await sql<
					{ configuration: Record<string, unknown> }[]
				>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
				const configuration = {
					...row?.configuration,
					environment: [],
					modelConfiguration: {
						catalogRevision: "catalog-a",
						options: [
							{
								optionId: "option-a",
								endpointId: "endpoint-a",
								modelId: "model-a",
								reasoningLevels: ["medium"],
								credential: {
									secretId: "model-option-a",
									version: 1,
									isSet: true,
								},
							},
						],
						defaultOptionId: "option-a",
						defaultReasoningLevel: "medium",
					},
					source: {
						kind,
						templateId: "template-a",
						imageDigest: `sha256:${"a".repeat(64)}`,
						admissionRevision: "admission-a",
						allowedEnvironmentKeys: [],
						allowedSecretKeys: ["API_KEY"],
						platformManagedKeys: [],
						connectionEnabled: false,
					},
				};
				await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(configuration)} where agent_id = 'agent-a' and revision = 1`;
			}
			const record = secretCryptoFixture().encryptor.encrypt({
				schemaVersion: 1,
				secretId: "generic-key",
				ownerType: "agent-owner",
				ownerId: "owner-a",
				agentId: "agent-a",
				name: "API_KEY",
				secretVersion: 1,
				configRevision: 1,
				plaintext: "synthetic-generic-value",
				occurredAt: "2026-09-07T00:00:00Z",
			});
			await insertSecretRecord(record);
			await configureSecretReference(2, {
				secretId: record.secretId,
				name: record.name,
				version: 1,
			});
			const store = openPostgresWorkloadReconciliationStoreV1({
				...database,
				runtimeModelVersion: 4,
			});
			const step = vi.fn(
				async (_input: Parameters<Parameters<typeof store.runNext>[1]>[0]) => {
					throw new Error("stop after input inspection");
				},
			);
			try {
				await expect(store.runNext("worker-a", step)).rejects.toThrow(
					"Workload reconciliation persistence failed",
				);
				expect(step).not.toHaveBeenCalled();
				const active = validatePlatformSecretRecordV1({
					...materializedRecord(record, "observed"),
					lifecycleState: "active",
				});
				await sql`update platform.secret_records set record = ${sql.json(active)}, lifecycle_state = 'active' where secret_id = 'generic-key'`;
				await expect(store.runNext("worker-a", step)).rejects.toThrow(
					"Workload reconciliation persistence failed",
				);
				expect(step).toHaveBeenCalledOnce();
				expect(step.mock.calls[0]?.[0].secrets?.bindings).toMatchObject([
					{
						materialization: "active-origin",
						record: { secretId: "generic-key", lifecycleState: "active" },
					},
				]);
			} finally {
				await store.close();
			}
		},
	);

	it.each(["ready-upgrade", "rejected-preflight"] as const)(
		"keeps pending model Keys untouched through V4 %s with the next configuration revision",
		async (scenario) => {
			const crypto = secretCryptoFixture();
			const api = fakeKubernetesApi();
			const catalog = catalogFixture();
			const catalogEndpoint = catalog.endpoints[0];
			if (!catalogEndpoint) throw new Error();
			catalog.endpoints.push({
				...catalogEndpoint,
				endpointId: "endpoint-b",
				baseUrl: "https://alternate.example.test/private/v1",
				origin: "https://alternate.example.test",
			});
			const modelOptions = ["a", "b"].map((id) => ({
				optionId: `option-${id}`,
				endpointId: `endpoint-${id}`,
				modelId: "model-a",
				reasoningLevels: ["medium"],
				credential: { secretId: `credential-${id}`, version: 1, isSet: true },
			}));
			const configuration = {
				...structuredClone(agentConfigurationConformanceRecordV1),
				agentId: "agent-a",
				revision: 1,
				secrets: [],
				environment: [],
				source: {
					kind: "standard",
					templateId: "template-a",
					imageDigest: `sha256:${"a".repeat(64)}`,
					admissionRevision: "admission-a",
					allowedEnvironmentKeys: [],
					allowedSecretKeys: [],
					platformManagedKeys: [],
					connectionEnabled: false,
				},
				modelConfiguration: {
					catalogRevision: "catalog-a",
					options: modelOptions,
					defaultOptionId: "option-a",
					defaultReasoningLevel: "medium",
				},
			};
			await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(configuration as unknown as postgres.JSONValue)} where agent_id = 'agent-a' and revision = 1`;
			for (const option of modelOptions)
				await insertSecretRecord(
					crypto.encryptor.encrypt({
						schemaVersion: 1,
						secretId: option.credential.secretId,
						ownerType: "agent-owner",
						ownerId: "owner-a",
						agentId: "agent-a",
						name: `model:${option.optionId}`,
						secretVersion: 1,
						configRevision: 1,
						plaintext: `synthetic-${option.optionId}-credential`,
						occurredAt: "2026-09-07T00:00:00Z",
					}),
				);
			const decrypt = vi.fn();
			const validate = vi.fn();
			const options = {
				runtimeModelVersion: 4 as const,
				workerId: "worker-a",
				client: api.client,
				policy: {
					...workloadTestPolicy,
					codexContainerBoundaryEnabled: true,
					runtimeAuth: sessionSandboxRuntimeAuthFixture,
				},
				containerBoundaryServiceToken: sessionSandboxDeploymentTokenFixture,
				registry: workloadRegistryFixture({
					schemaVersion: 1,
					interactionMode: "platform-adapter",
					protocol: "acp",
					service: { port: 8080 },
					health: { path: "/healthz" },
					capabilities: {},
				}),
				admissionPolicyRef: "policy-a",
				registrySubjectRef: "subject-a",
				modelCatalog: createDeploymentModelCatalogAdapterV1({
					load: async () => catalog,
				}),
				templateModelBindings: [
					{
						templateId: "template-a",
						imageDigest: `sha256:${"a".repeat(64)}`,
						driver: "codex" as const,
						protocol: "openai-responses-v1" as const,
					},
				],
				modelAccess: { validate },
				decryptor: { decrypt },
				fetch: (async () => new Response("ok")) as typeof fetch,
				probeRuntime: async () => ({
					core: "passed" as const,
					capabilities: {},
				}),
			};
			const store = openPostgresWorkloadReconciliationStoreV1({
				...database,
				runtimeModelVersion: 4,
				retryDelayMs: 0,
				monitorDelayMs: 0,
			});
			const originalRecords =
				await sql`select record from platform.secret_records order by secret_id`;
			try {
				for (const revision of scenario === "ready-upgrade" ? [1, 2] : [2]) {
					if (revision === 2) {
						const next = {
							...configuration,
							revision,
							modelConfiguration: {
								...configuration.modelConfiguration,
								defaultOptionId: "option-b",
							},
						};
						await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, ${configuration.source.imageDigest}, ${sql.json(next as unknown as postgres.JSONValue)}, now())`;
						await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
					}
					for (let step = 0; step < 16; step++)
						await createWorkloadReconciliationV1({
							store,
							runtime: createWorkloadRuntimeV1({
								...options,
								...(scenario === "rejected-preflight"
									? { registry: { admit: rejectRegistryAdmission } }
									: {}),
							}),
						}).tick("worker-a");
					const [row] =
						await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`;
					if (scenario === "ready-upgrade") {
						expect(row?.state).toMatchObject({
							phase: "ready",
							rollback: false,
							verified: {
								configuration: { revision },
								modelProjection: { schemaVersion: 4 },
							},
						});
					} else {
						// The revision-1 record is still pending when revision 2 fails
						// admission before projection. Cleanup must not require active-origin.
						expect(row?.state).toMatchObject({
							phase: "failed",
							verified: null,
						});
						expect(row?.state.candidate.modelProjection).toBeUndefined();
					}
					expect(
						await sql`select record from platform.secret_records order by secret_id`,
					).toEqual(originalRecords);
					expect(
						(
							await sql`select lifecycle_state from platform.secret_records order by secret_id`
						).map((row) => row.lifecycle_state),
					).toEqual(["pending", "pending"]);
					expect(decrypt).not.toHaveBeenCalled();
					expect(validate).not.toHaveBeenCalled();
					expect(
						await sql`select id from platform.audit_events where action = 'secret.decrypt'`,
					).toHaveLength(0);
					const serializedResources = JSON.stringify([
						...api.resources.values(),
					]);
					for (const forbidden of [
						"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_",
						"credential-a",
						"credential-b",
						"synthetic-option-a-credential",
						"synthetic-option-b-credential",
					])
						expect(serializedResources).not.toContain(forbidden);
				}
			} finally {
				await store.close();
			}
		},
	);

	it.each([4, undefined] as const)(
		"reconciles a V3 default Relay Key configuration without model Keys (runtimeModelVersion %s)",
		async (runtimeModelVersion) => {
			const api = fakeKubernetesApi();
			const catalog = catalogFixture();
			// V3（默认 Relay Key）配置的模型选项不含 credential 字段。
			const configuration = {
				...structuredClone(agentConfigurationConformanceRecordV1),
				schemaVersion: 3,
				agentId: "agent-a",
				revision: 1,
				secrets: [],
				environment: [],
				source: {
					kind: "standard",
					templateId: "template-a",
					imageDigest: `sha256:${"a".repeat(64)}`,
					admissionRevision: "admission-a",
					allowedEnvironmentKeys: [],
					allowedSecretKeys: [],
					platformManagedKeys: [],
					connectionEnabled: false,
				},
				modelConfiguration: {
					catalogRevision: "catalog-a",
					options: [
						{
							optionId: "option-a",
							endpointId: "endpoint-a",
							modelId: "model-a",
							reasoningLevels: ["medium"],
						},
					],
					defaultOptionId: "option-a",
					defaultReasoningLevel: "medium",
				},
			};
			await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(configuration as unknown as postgres.JSONValue)} where agent_id = 'agent-a' and revision = 1`;
			const decrypt = vi.fn();
			const validate = vi.fn();
			const store = openPostgresWorkloadReconciliationStoreV1({
				...database,
				...(runtimeModelVersion ? { runtimeModelVersion } : {}),
				retryDelayMs: 0,
				monitorDelayMs: 0,
			});
			try {
				for (let step = 0; step < 16; step++)
					await createWorkloadReconciliationV1({
						store,
						runtime: createWorkloadRuntimeV1({
							...(runtimeModelVersion ? { runtimeModelVersion } : {}),
							workerId: "worker-a",
							client: api.client,
							policy: {
								...workloadTestPolicy,
								codexContainerBoundaryEnabled: true,
								runtimeAuth: sessionSandboxRuntimeAuthFixture,
							},
							containerBoundaryServiceToken:
								sessionSandboxDeploymentTokenFixture,
							registry: workloadRegistryFixture({
								schemaVersion: 1,
								interactionMode: "platform-adapter",
								protocol: "acp",
								service: { port: 8080 },
								health: { path: "/healthz" },
								capabilities: {},
							}),
							admissionPolicyRef: "policy-a",
							registrySubjectRef: "subject-a",
							modelCatalog: createDeploymentModelCatalogAdapterV1({
								load: async () => catalog,
							}),
							templateModelBindings: [
								{
									templateId: "template-a",
									imageDigest: `sha256:${"a".repeat(64)}`,
									driver: "codex" as const,
									protocol: "openai-responses-v1" as const,
								},
							],
							modelAccess: { validate },
							decryptor: { decrypt },
							fetch: (async () => new Response("ok")) as typeof fetch,
							probeRuntime: async () => ({
								core: "passed" as const,
								capabilities: {},
							}),
						}),
					}).tick("worker-a");
				const [row] =
					await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`;
				if (runtimeModelVersion === 4) {
					expect(row?.state).toMatchObject({
						phase: "ready",
						rollback: false,
						verified: {
							configuration: { schemaVersion: 3, revision: 1 },
							modelProjection: { schemaVersion: 4 },
						},
					});
				} else {
					// 未启用 V4 keyless 投影的 Worker 必须在预检拒绝 V3，不退回 V1 凭证注入。
					expect(row?.state).toMatchObject({ verified: null });
					expect(["rejected", "failed"]).toContain(row?.state.phase);
				}
				expect(decrypt).not.toHaveBeenCalled();
				expect(validate).not.toHaveBeenCalled();
				expect(
					await sql`select secret_id from platform.secret_records`,
				).toHaveLength(0);
				expect(JSON.stringify([...api.resources.values()])).not.toContain(
					"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_",
				);
			} finally {
				await store.close();
			}
		},
	);

	async function verifyPersistedModelRecovery(
		rollout: "legacy" | "trusted-v4-restart",
	) {
		const crypto = secretCryptoFixture();
		const api = fakeKubernetesApi();
		const catalog = catalogFixture();
		const catalogEndpoint = catalog.endpoints[0];
		if (!catalogEndpoint) throw new Error();
		catalog.endpoints.push({
			...catalogEndpoint,
			endpointId: "endpoint-b",
			baseUrl: "https://alternate.example.test/private/v1",
			origin: "https://alternate.example.test",
		});
		const modelOptions = ["a", "b"].map((id) => ({
			optionId: `option-${id}`,
			endpointId: `endpoint-${id}`,
			modelId: "model-a",
			reasoningLevels: ["medium"],
			credential: { secretId: `credential-${id}`, version: 1, isSet: true },
		}));
		const configuration = {
			...structuredClone(agentConfigurationConformanceRecordV1),
			agentId: "agent-a",
			revision: 1,
			secrets: [],
			environment: [],
			source: {
				kind: "standard",
				templateId: "template-a",
				imageDigest: `sha256:${"a".repeat(64)}`,
				admissionRevision: "admission-a",
				allowedEnvironmentKeys: [],
				allowedSecretKeys: [],
				platformManagedKeys: [],
				connectionEnabled: false,
			},
			modelConfiguration: {
				catalogRevision: "catalog-a",
				options: modelOptions,
				defaultOptionId: "option-a",
				defaultReasoningLevel: "medium",
			},
		};
		await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(configuration as unknown as postgres.JSONValue)} where agent_id = 'agent-a' and revision = 1`;
		for (const option of modelOptions)
			await insertSecretRecord(
				crypto.encryptor.encrypt({
					schemaVersion: 1,
					secretId: option.credential.secretId,
					ownerType: "agent-owner",
					ownerId: "owner-a",
					agentId: "agent-a",
					name: `model:${option.optionId}`,
					secretVersion: 1,
					configRevision: 1,
					plaintext: `synthetic-${option.optionId}-credential`,
					occurredAt: "2026-09-07T00:00:00Z",
				}),
			);
		const buffers: Uint8Array[] = [];
		let failNextProbe = false;
		const options = {
			workerId: "worker-a",
			client: api.client,
			containerBoundaryServiceToken: sessionSandboxDeploymentTokenFixture,
			policy: {
				...workloadTestPolicy,
				codexContainerBoundaryEnabled: true,
				runtimeAuth: sessionSandboxRuntimeAuthFixture,
			},
			registry: workloadRegistryFixture({
				schemaVersion: 1,
				interactionMode: "platform-adapter",
				protocol: "acp",
				service: { port: 8080 },
				health: { path: "/healthz" },
				capabilities: {},
			}),
			admissionPolicyRef: "policy-a",
			registrySubjectRef: "subject-a",
			modelCatalog: createDeploymentModelCatalogAdapterV1({
				load: async () => catalog,
			}),
			templateModelBindings: [
				{
					templateId: "template-a",
					imageDigest: `sha256:${"a".repeat(64)}`,
					driver: "codex" as const,
					protocol: "openai-responses-v1" as const,
				},
			],
			modelAccess: createFakeModelAccessValidatorV1(
				modelOptions.map((option) => ({
					endpointId: option.endpointId,
					modelId: option.modelId,
					credential: `synthetic-${option.optionId}-credential`,
					reasoningLevels: option.reasoningLevels,
				})),
			),
			decryptor: {
				async decrypt(
					input: Parameters<typeof crypto.workloadDecryptor.decrypt>[0],
				) {
					const result = await crypto.workloadDecryptor.decrypt(input);
					if (result.outcome === "decrypted") buffers.push(result.plaintext);
					return result;
				},
			},
			fetch: (async () => new Response("ok")) as typeof fetch,
			probeRuntime: async () => {
				const core: "passed" | "failed" = failNextProbe ? "failed" : "passed";
				failNextProbe = false;
				return { core, capabilities: {} };
			},
		};
		async function advance(times: number) {
			for (let i = 0; i < times; i++)
				await createWorkloadReconciliationV1({
					store: i % 2 ? first : second,
					runtime: createWorkloadRuntimeV1(options),
				}).tick(`worker-${i % 2}`);
		}
		api.failAfter(2);
		await advance(16);
		const state = async () => {
			const row = (
				await sql`select state from platform.workload_reconciliations`
			)[0];
			if (!row) throw new Error();
			return row.state as WorkloadReconciliationStateV1;
		};
		const ready = await state();
		expect(ready.phase).toBe("ready");
		expect(ready.verified?.modelProjection).toEqual(
			ready.candidate.modelProjection,
		);
		expect(
			(
				await sql`select lifecycle_state from platform.secret_records order by secret_id`
			).map((row) => row.lifecycle_state),
		).toEqual(["active", "active"]);
		expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(
			true,
		);
		const name = validateAgentWorkloadDesiredV1(ready.candidate.deployment)
			.service.name;
		const projection = ready.candidate.modelProjection;
		expect(projection).toMatchObject({
			standardTemplateBinding: options.templateModelBindings[0],
			fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		await advance(1);
		const reloaded = await state();
		expect(reloaded.candidate.modelProjection).toEqual(projection);
		expect(reloaded.verified?.modelProjection).toEqual(projection);
		const secret = [...api.resources.values()].find(
			(resource) =>
				resource.kind === "Secret" &&
				resource.metadata?.name?.startsWith("model-config-"),
		);
		const modelSecretName = secret?.metadata?.name;
		if (!modelSecretName) throw new Error();
		api.resources.delete(`Secret/${modelSecretName}`);
		await advance(1);
		expect(
			(
				await api.client.read<{
					kind: "Service";
					spec?: { selector?: Record<string, string> };
				}>("Service", name)
			)?.spec?.selector?.["agent-infra.agora.io/revision"],
		).toBe("closed");
		await advance(12);
		expect((await state()).phase).toBe("ready");
		expect((await state()).candidate.modelProjection).toEqual(projection);
		expect(api.resources.has(`Secret/${modelSecretName}`)).toBe(true);
		const revisedConfiguration = {
			...configuration,
			revision: 2,
			modelConfiguration: {
				...configuration.modelConfiguration,
				defaultOptionId: "option-b",
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, ${configuration.source.imageDigest}, ${sql.json(revisedConfiguration as unknown as postgres.JSONValue)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
		failNextProbe = true;
		await advance(16);
		expect((await state()).phase).toBe("ready");
		expect((await state()).rollback).toBe(true);
		expect((await state()).verified?.configuration.revision).toBe(1);
		expect((await state()).candidate.modelProjection).toEqual(projection);
		expect(
			[...api.resources.values()]
				.filter(
					(resource) =>
						resource.kind === "Secret" &&
						resource.metadata?.name?.startsWith("model-config-"),
				)
				.map((resource) => resource.metadata?.name),
		).toEqual([modelSecretName]);
		if (rollout === "trusted-v4-restart") {
			// Restart from the actual persisted V1 rollback state and force repair.
			api.resources.delete(`Secret/${modelSecretName}`);
			const recordsBefore =
				await sql`select record from platform.secret_records order by secret_id`;
			const decryptionsBefore = buffers.length;
			const auditsBefore =
				await sql`select id from platform.audit_events where action = 'secret.decrypt' order by id`;
			const writesBefore = api.writes.length;
			const restartedStore = openPostgresWorkloadReconciliationStoreV1({
				...database,
				runtimeModelVersion: 4,
				retryDelayMs: 0,
				monitorDelayMs: 0,
			});
			const restartedRuntime = createWorkloadRuntimeV1({
				...options,
				runtimeModelVersion: 4,
			});
			const apply = vi.spyOn(restartedRuntime, "apply");
			try {
				for (let step = 0; step < 8; step++)
					await createWorkloadReconciliationV1({
						store: restartedStore,
						runtime: restartedRuntime,
					}).tick("worker-v4");
				expect(apply).toHaveBeenCalled();
				for (const attempt of apply.mock.results)
					await expect(attempt.value).rejects.toThrow(
						/^MODEL_CONFIGURATION_UNAVAILABLE$/,
					);
				const recovered = await state();
				expect(recovered.candidate.modelProjection).toEqual(projection);
				expect(recovered.phase).not.toBe("ready");
				expect(buffers).toHaveLength(decryptionsBefore);
				expect(
					await sql`select record from platform.secret_records order by secret_id`,
				).toEqual(recordsBefore);
				expect(
					await sql`select id from platform.audit_events where action = 'secret.decrypt' order by id`,
				).toEqual(auditsBefore);
				expect(api.resources.has(`Secret/${modelSecretName}`)).toBe(false);
				expect(
					api.writes
						.slice(writesBefore)
						.filter(
							(resource) =>
								resource.kind === "Secret" || resource.kind === "StatefulSet",
						),
				).toEqual([]);
			} finally {
				await restartedStore.close();
			}
			return;
		}
		const rejectedConfiguration = {
			...configuration,
			revision: 3,
			modelConfiguration: {
				...configuration.modelConfiguration,
				options: modelOptions.map((option, index) =>
					index === 1 ? { ...option, modelId: "forbidden-model" } : option,
				),
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 3, ${configuration.source.imageDigest}, ${sql.json(rejectedConfiguration as unknown as postgres.JSONValue)}, now())`;
		await sql`update platform.agents set current_configuration_revision = 3 where id = 'agent-a'`;
		const writes = api.writes.length;
		await advance(4);
		expect((await state()).phase).toBe("rejected");
		expect((await state()).verified?.configuration.revision).toBe(1);
		expect((await state()).candidate.modelProjection).toEqual(projection);
		expect(api.writes).toHaveLength(writes);
		const audits = JSON.stringify(
			await sql`select action, details from platform.audit_events`,
		);
		const annotations = JSON.stringify(
			[...api.resources.values()].map(
				(resource) => resource.metadata?.annotations,
			),
		);
		for (const value of [
			"synthetic-option-a-credential",
			"synthetic-option-b-credential",
			"models.example.test",
			"alternate.example.test",
		]) {
			expect(audits).not.toContain(value);
			expect(annotations).not.toContain(value);
		}
		expect(
			JSON.stringify(await sql`select record from platform.secret_records`),
		).not.toContain("synthetic-option-a-credential");
	}
	it.each(["legacy", "trusted-v4-restart"] as const)(
		"persists model projections across Workers and handles rollback under %s",
		verifyPersistedModelRecovery,
	);
	it("runs A-to-B, rejects C, recovers each step on another Worker and retains one PVC", async () => {
		const api = fakeKubernetesApi();
		const registry = workloadRegistryFixture();
		let reject = false;
		const options = {
			templateModelBindings: [],
			workerId: "worker-a",
			client: api.client,
			policy: workloadTestPolicy,
			registry: {
				admit: (request: Parameters<typeof registry.admit>[0]) => {
					if (reject) return rejectRegistryAdmission(request);
					return registry.admit(request);
				},
			},
			admissionPolicyRef: "policy-a",
			registrySubjectRef: "subject-a",
			decryptor: {
				decrypt: async () => ({
					outcome: "failed" as const,
					code: "SECRET_KEY_UNAVAILABLE" as const,
				}),
			},
			fetch: (async () => new Response("ok")) as typeof fetch,
			probeRuntime: async () => ({ core: "passed" as const, capabilities: {} }),
		};
		async function advance(times: number) {
			for (let i = 0; i < times; i++) {
				await createWorkloadReconciliationV1({
					store: i % 2 ? first : second,
					runtime: createWorkloadRuntimeV1(options),
				}).tick(`worker-${i % 2}`);
			}
		}
		await advance(8);
		const before =
			await sql`select state from platform.workload_reconciliations`;
		expect(before[0]?.state.phase).toBe("ready");
		const pvc = [...api.resources.values()].find(
			(resource) => resource.kind === "PersistentVolumeClaim",
		);
		async function revise(revision: number, digit: string) {
			const [row] =
				await sql`select configuration from platform.agent_configuration_revisions where revision = 1`;
			const configuration = {
				...row?.configuration,
				revision,
				source: {
					...row?.configuration.source,
					imageDigest: `sha256:${digit.repeat(64)}`,
				},
			};
			await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', ${revision}, ${configuration.source.imageDigest}, ${sql.json(configuration)}, now())`;
			await sql`update platform.agents set current_configuration_revision = ${revision} where id = 'agent-a'`;
		}
		await revise(2, "b");
		await advance(10);
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]?.state
				.verified.configuration.source.imageDigest,
		).toBe(`sha256:${"b".repeat(64)}`);
		reject = true;
		await revise(3, "c");
		const writes = api.writes.length;
		await advance(2);
		expect(
			(
				await sql`select service_availability from platform.agent_applications where agent_id = 'agent-a'`
			)[0]?.service_availability,
		).toBe("ready");
		await advance(2);
		expect(api.writes).toHaveLength(writes);
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]?.state
				.phase,
		).toBe("rejected");
		expect(
			(
				await sql`select service_availability from platform.agent_applications where agent_id = 'agent-a'`
			)[0]?.service_availability,
		).toBe("ready");
		expect(
			[...api.resources.values()].filter(
				(resource) => resource.kind === "Ingress",
			),
		).toHaveLength(1);
		expect(
			[...api.resources.values()].find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			)?.metadata?.uid,
		).toBe(pvc?.metadata?.uid);
	});
	it.each([
		{ retainIdentity: true, legacyUpdating: false },
		{ retainIdentity: false, legacyUpdating: false },
		{ retainIdentity: true, legacyUpdating: true },
		{ retainIdentity: false, legacyUpdating: true },
	])(
		"reports a rejected restart only as ready after a healthy observation (retained identity: $retainIdentity, legacy Worker: $legacyUpdating)",
		async ({ retainIdentity, legacyUpdating }) => {
			const adapter = runtime();
			let step = 0;
			const tick = async (steps: number) => {
				for (let i = 0; i < steps; i++) {
					const useFirst = step++ % 2 === 0;
					await createWorkloadReconciliationV1({
						store: useFirst ? first : second,
						runtime: adapter,
					}).tick(useFirst ? "restart-worker-a" : "restart-worker-b");
				}
			};
			const readService = async () => {
				const [row] = await sql`
					select service_availability, management_revision::int as revision
					from platform.agent_applications where agent_id = 'agent-a'`;
				if (!row) throw new Error("Missing Agent");
				return row;
			};
			const transaction = new PostgresAgentManagementTransactionV1(database);
			try {
				const manage = createAgentManagementV1(transaction);
				async function command(command: "stop_agent" | "restart_agent") {
					const decision = await manage.executeManagementCommand(
						{
							schemaVersion: 1,
							agentId: "agent-a",
							command,
							expectedRevision: (await readService()).revision,
							idempotencyKey: command,
							requestId: command,
							traceId: command,
						},
						{
							schemaVersion: 1,
							userId: "owner-a",
							accountStatus: "active",
							organizationIds: [],
							isAdministrator: false,
						},
					);
					expect(decision.outcome).toBe("accepted");
				}
				await tick(7);
				await command("stop_agent");
				const identity = { uid: "uid-a", generation: 2 };
				vi.spyOn(adapter, "apply").mockImplementation(
					async (_state, stopped) =>
						stopped && !retainIdentity ? null : identity,
				);
				await tick(3);
				const [stopped] =
					await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`;
				expect(stopped?.state).toMatchObject({
					phase: "stopped",
					verifiedRevision: 1,
					identity: retainIdentity ? identity : null,
				});
				await command("restart_agent");
				vi.spyOn(adapter, "preflight").mockRejectedValue(
					new WorkloadPreflightRejectedErrorV1("registry-admission"),
				);
				const observe = vi
					.spyOn(adapter, "observe")
					.mockResolvedValueOnce("unreachable");
				if (!retainIdentity) observe.mockResolvedValueOnce("pending");
				const promote = vi.spyOn(adapter, "promote");
				vi.mocked(adapter.apply).mockClear();
				await tick(1);
				expect((await readService()).service_availability).toBe("starting");
				if (legacyUpdating) {
					// Older Workers persisted "updating" on the first restart preflight tick.
					await sql`update platform.agent_applications set service_availability = 'updating' where agent_id = 'agent-a'`;
				}
				await tick(1);
				expect(observe).not.toHaveBeenCalled();
				expect((await readService()).service_availability).toBe("unavailable");
				const [previous] =
					await sql`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
				const revised = {
					...previous?.configuration,
					revision: 2,
					source: {
						...previous?.configuration.source,
						imageDigest: `sha256:${"b".repeat(64)}`,
					},
				};
				await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-a', 2, ${revised.source.imageDigest}, ${sql.json(revised)}, now())`;
				await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
				await tick(2);
				expect(observe).not.toHaveBeenCalled();
				expect((await readService()).service_availability).toBe("unavailable");
				await tick(1);
				expect(observe).toHaveBeenCalledOnce();
				expect((await readService()).service_availability).toBe("unavailable");
				expect(
					await sql`select id from platform.audit_events where action = 'agent.workload.service_ready'`,
				).toHaveLength(0);
				await tick(1);
				if (!retainIdentity) {
					expect((await readService()).service_availability).not.toBe("ready");
					expect(promote).not.toHaveBeenCalled();
					await tick(5);
					expect(adapter.apply).toHaveBeenCalledOnce();
				}
				expect(promote).toHaveBeenCalledOnce();
				expect((await readService()).service_availability).toBe("ready");
				expect(
					await sql`select id from platform.audit_events where action = 'agent.workload.service_ready'`,
				).toHaveLength(1);
			} finally {
				await transaction.close();
			}
		},
	);
	it("requires a real transaction for atomic management and plan writes", () => {
		expectTypeOf<PostgresJsDatabase>().not.toExtend<
			Parameters<typeof persistAcceptedAgentManagement>[0]
		>();
		expectTypeOf<PostgresJsDatabase>().not.toExtend<
			Parameters<typeof advanceAgentConfigurationRevision>[0]
		>();
		expectTypeOf<PostgresJsDatabase>().not.toExtend<
			Parameters<typeof replaceAgentAccess>[0]
		>();
		expectTypeOf<PostgresJsDatabase>().not.toExtend<
			Parameters<typeof insertAgentConfigurationEffects>[0]
		>();
		expectTypeOf<PostgresJsDatabase>().not.toExtend<
			Parameters<typeof insertAgentManagementHistory>[0]
		>();
		expectTypeOf<PostgresJsDatabase>().not.toExtend<
			Parameters<typeof insertAgentManagementEffects>[0]
		>();
	});
	it("rolls back management, effects and reconciliation when the final idempotency write fails", async () => {
		const worker = createWorkloadReconciliationV1({
			store: first,
			runtime: runtime(),
		});
		for (let i = 0; i < 6; i++) await worker.tick("worker-a");
		const snapshot = async () => ({
			applications:
				await sql`select * from platform.agent_applications order by id`,
			history:
				await sql`select * from platform.agent_management_history order by agent_id, revision`,
			audit: await sql`select * from platform.audit_events order by id`,
			outbox: await sql`select * from platform.outbox_items order by id`,
			progress:
				await sql`select * from platform.workload_reconciliations order by agent_id`,
			idempotency:
				await sql`select * from platform.idempotency_records order by id`,
		});
		const before = await snapshot();
		await sql`alter table platform.idempotency_records add constraint reject_workload_management_test check (command_type <> 'agent.management.v1')`;
		try {
			await expect(worker.tick("worker-a")).rejects.toThrow(
				"Workload reconciliation persistence failed",
			);
			expect(await snapshot()).toEqual(before);
		} finally {
			await sql`alter table platform.idempotency_records drop constraint reject_workload_management_test`;
		}
		await worker.tick("worker-a");
		expect(
			(await sql`select status from platform.agent_applications`)[0]?.status,
		).toBe("available");
	});
	it("persists progress, consumes outbox once, and writes lifecycle observations with audit atomically", async () => {
		const worker = createWorkloadReconciliationV1({
			store: first,
			runtime: runtime(),
		});
		for (let i = 0; i < 7; i++) await worker.tick("worker-a");
		expect(
			(
				await sql`select status, service_availability from platform.agent_applications`
			)[0],
		).toMatchObject({ status: "available", service_availability: "ready" });
		expect(
			(await sql`select state from platform.workload_reconciliations`)[0]?.state
				.phase,
		).toBe("ready");
		expect(
			(
				await sql`select status, delivery_fence::text from platform.outbox_items where id = 'task-a'`
			)[0],
		).toMatchObject({ status: "succeeded", delivery_fence: "1" });
		expect(
			await sql`select * from platform.audit_events where action = 'agent.workload.creation_succeeded'`,
		).toHaveLength(1);
		expect(
			await sql`select * from platform.persisted_events where stream_id = 'outbox:task-a'`,
		).toHaveLength(1);
	});
	it("does not consume another Worker's live outbox lease and fences an expired lease", async () => {
		await sql`update platform.outbox_items set status = 'processing', attempt_count = 4, delivery_fence = 7, lease_owner = 'worker-b', lease_expires_at = clock_timestamp() + interval '5 minutes' where id = 'task-a'`;
		const worker = createWorkloadReconciliationV1({
			store: first,
			runtime: runtime(),
		});
		await worker.tick("worker-a");
		expect(
			(
				await sql`select status, attempt_count, delivery_fence::text, lease_owner from platform.outbox_items where id = 'task-a'`
			)[0],
		).toMatchObject({
			status: "processing",
			attempt_count: 4,
			delivery_fence: "7",
			lease_owner: "worker-b",
		});
		await sql`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 millisecond' where id = 'task-a'`;
		await worker.tick("worker-a");
		expect(
			(
				await sql`select status, attempt_count, delivery_fence::text, lease_owner, lease_expires_at from platform.outbox_items where id = 'task-a'`
			)[0],
		).toMatchObject({
			status: "succeeded",
			attempt_count: 5,
			delivery_fence: "8",
			lease_owner: null,
			lease_expires_at: null,
		});
	});
	it("does not wake reconciliation from an equally named non-Agent outbox scope", async () => {
		const worker = createWorkloadReconciliationV1({
			store: first,
			runtime: runtime(),
		});
		await worker.tick("worker-a");
		await sql`update platform.workload_reconciliations set next_attempt_at = clock_timestamp() + interval '1 hour' where agent_id = 'agent-a'`;
		await sql`insert into platform.outbox_items(id, scope_type, scope_id, operation, payload, trace_id) values ('task-connection', 'connection', 'agent-a', 'agent.workload.reconcile.v1', ${sql.json({ schemaVersion: 1 })}, 'trace-connection')`;
		const step = vi.fn();
		expect(
			await first.runNext("worker-a", async () => {
				step();
				throw new Error("non-Agent task was claimed");
			}),
		).toBe("idle");
		expect(step).not.toHaveBeenCalled();
		expect(
			(
				await sql`select status from platform.outbox_items where id = 'task-connection'`
			)[0]?.status,
		).toBe("pending");
	});
	it("commits a claimed task after its lease expires while the step lock is held", async () => {
		const shortLeaseStore = openPostgresWorkloadReconciliationStoreV1({
			...database,
			retryDelayMs: 0,
			monitorDelayMs: 0,
			workloadLeaseMs: 1,
		});
		try {
			expect(
				await shortLeaseStore.runNext("worker-a", async (input) => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					return {
						schemaVersion: 1,
						agentId: input.management.agentId,
						sourceConfigurationRevision: input.configuration.revision,
						sourceLifecycleRevision: input.management.revision,
						revision: input.management.workloadRevision,
						fence: input.management.fence,
						phase: "preflight",
						candidate: { configuration: input.configuration, deployment: null },
						verified: null,
						verifiedRevision: null,
						identity: null,
						rollback: false,
						failureCode: null,
						attempts: 0,
					};
				}),
			).toBe("advanced");
			expect(
				(
					await sql`select status, lease_owner, lease_expires_at from platform.outbox_items where id = 'task-a'`
				)[0],
			).toMatchObject({
				status: "succeeded",
				lease_owner: null,
				lease_expires_at: null,
			});
		} finally {
			await shortLeaseStore.close();
		}
	});
	it("releases the step lock once per write-back without a PostgreSQL notice (#2287)", async () => {
		// postgres.js 未配置 onnotice 时用 console.log 输出服务端 notice。
		const notices = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(
				await first.runNext("worker-a", async (input) =>
					preflightState(input, 0),
				),
			).toBe("advanced");
			expect(
				notices.mock.calls.filter((call) =>
					JSON.stringify(call).includes("you don't own a lock"),
				),
			).toEqual([]);
		} finally {
			notices.mockRestore();
		}
		// 锁确已释放：另一个 Worker 可以立刻执行同一 Agent 的下一步。
		expect(
			await second.runNext("worker-b", async (input) =>
				preflightState(input, 0),
			),
		).toBe("advanced");
		expect(
			await sql`select count(*)::int as count from pg_locks where locktype = 'advisory'`,
		).toEqual([{ count: 0 }]);
	});
	it("runs a step without an open transaction or Agent row lock", async () => {
		const held = heldStep();
		const tick = first.runNext("worker-a", held.step);
		await held.started;
		try {
			expect(
				await sql`select count(*)::int as count from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'`,
			).toEqual([{ count: 0 }]);
			// Session Sandbox and Turn claims lock this row with a bounded wait.
			for (const mode of ["share", "update"] as const)
				await sql.begin(async (transaction) => {
					await transaction`select set_config('lock_timeout', '1s', true)`;
					await transaction.unsafe(
						`select id from platform.agents where id = 'agent-a' for ${mode}`,
					);
				});
		} finally {
			held.release();
		}
		expect(await tick).toBe("advanced");
	});
	it("admits one step per Agent across Workers while Agent writers commit", async () => {
		const held = heldStep();
		const tick = first.runNext("worker-a", held.step);
		await held.started;
		try {
			await sql`update platform.agents set authorization_revision = 'authorization-b' where id = 'agent-a'`;
			expect(
				await second.runNext("worker-b", async () => {
					throw new Error("Concurrent Worker entered");
				}),
			).toBe("idle");
		} finally {
			held.release();
		}
		expect(await tick).toBe("advanced");
		expect(
			(
				await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
			)[0]?.state,
		).toMatchObject({ phase: "preflight", sourceConfigurationRevision: 1 });
		expect(
			(
				await sql`select status from platform.outbox_items where id = 'task-a'`
			)[0]?.status,
		).toBe("succeeded");
	});
	it.each(["configuration", "fence"] as const)(
		"discards a step whose %s changed meanwhile and converges on the new intent",
		async (change) => {
			const held = heldStep();
			const tick = first.runNext("worker-a", held.step);
			await held.started;
			try {
				if (change === "configuration") {
					const [row] = await sql<
						{ configuration: Record<string, unknown> }[]
					>`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
					await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) select 'agent-a', 2, source_reference, ${sql.json({ ...row?.configuration, revision: 2 } as unknown as postgres.JSONValue)}, now() from platform.agent_configuration_revisions where agent_id = 'agent-a' and revision = 1`;
					await sql`update platform.agents set current_configuration_revision = 2 where id = 'agent-a'`;
				} else
					await sql`update platform.agent_applications set fence = 2 where agent_id = 'agent-a'`;
			} finally {
				held.release();
			}
			expect(await tick).toBe("advanced");
			expect(
				await sql`select * from platform.workload_reconciliations where agent_id = 'agent-a'`,
			).toHaveLength(0);
			expect(
				(
					await sql`select status, lease_owner, attempt_count from platform.outbox_items where id = 'task-a'`
				)[0],
			).toMatchObject({
				status: "retry_scheduled",
				lease_owner: null,
				attempt_count: 1,
			});
			await createWorkloadReconciliationV1({
				store: second,
				runtime: runtime(),
			}).tick("worker-b");
			expect(
				(
					await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
				)[0]?.state,
			).toMatchObject(
				change === "configuration"
					? { sourceConfigurationRevision: 2, fence: 1 }
					: { sourceConfigurationRevision: 1, fence: 2 },
			);
			expect(
				(
					await sql`select status from platform.outbox_items where id = 'task-a'`
				)[0]?.status,
			).toBe("succeeded");
		},
	);
	it("lets another Worker take over after the step owner's session ends", async () => {
		const held = heldStep(7);
		const tick = first.runNext("worker-a", held.step);
		await held.started;
		try {
			const holders = await sql<
				{ pid: number }[]
			>`select pid from pg_locks where locktype = 'advisory' and granted`;
			expect(holders).toHaveLength(1);
			await sql`select pg_terminate_backend(${holders[0]?.pid ?? 0})`;
			expect(
				await second.runNext("worker-b", async (input) =>
					preflightState(input, 3),
				),
			).toBe("advanced");
		} finally {
			held.release();
		}
		// The earlier owner's write-back sees the newer state and is discarded.
		expect(await tick).toBe("advanced");
		expect(
			(
				await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
			)[0]?.state.attempts,
		).toBe(3);
		expect(
			(
				await sql`select status, lease_owner from platform.outbox_items where id = 'task-a'`
			)[0],
		).toMatchObject({ status: "retry_scheduled", lease_owner: null });
	});
	it("discards the old step before a successor writes after its session ends", async () => {
		const held = heldStep(7);
		const tick = first.runNext("worker-a", held.step);
		await held.started;
		const holders = await sql<
			{ pid: number }[]
		>`select pid from pg_locks where locktype = 'advisory' and granted`;
		expect(holders).toHaveLength(1);
		await sql`select pg_terminate_backend(${holders[0]?.pid ?? 0})`;
		held.release();

		expect(await tick).toBe("advanced");
		expect(
			await sql`select * from platform.workload_reconciliations where agent_id = 'agent-a'`,
		).toHaveLength(0);
		expect(
			(
				await sql`select status, lease_owner from platform.outbox_items where id = 'task-a'`
			)[0],
		).toMatchObject({ status: "retry_scheduled", lease_owner: null });

		expect(
			await second.runNext("worker-b", async (input) =>
				preflightState(input, 3),
			),
		).toBe("advanced");
		expect(
			(
				await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
			)[0]?.state,
		).toMatchObject({ attempts: 3 });
		expect(
			(
				await sql`select status from platform.outbox_items where id = 'task-a'`
			)[0]?.status,
		).toBe("succeeded");
	});
	it("rotates past a malformed Agent after rollback and revisits it after repair", async () => {
		const [source] =
			await sql`select configuration from platform.agent_configuration_revisions where agent_id = 'agent-a'`;
		if (!source) throw new Error();
		const healthy = { ...source.configuration, agentId: "agent-b" };
		await sql`insert into platform.agents(id, current_configuration_revision, authorization_revision) values ('agent-b', 1, 'authorization-b')`;
		await sql`insert into platform.agent_applications(id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at, management_revision, approval_revision, desired_state, workload_revision, fence) values ('application-b', 'agent-b', 'owner-b', 'Agent B', 'Fixture', 'creating', 'trace-b', 'request-b', now(), 1, 1, 'running', 1, 1)`;
		await sql`insert into platform.agent_configuration_revisions(agent_id, revision, source_reference, configuration, created_at) values ('agent-b', 1, ${healthy.source.imageDigest}, ${sql.json(healthy)}, now())`;
		await sql`insert into platform.agent_owners(agent_id, owner_id, created_at) values ('agent-b', 'owner-b', now())`;
		await sql`update platform.agent_configuration_revisions set configuration = ${sql.json({ schemaVersion: 1, agentId: "agent-a", revision: 1 })} where agent_id = 'agent-a'`;
		const store = openPostgresWorkloadReconciliationStoreV1({
			...database,
			retryDelayMs: 0,
			monitorDelayMs: 0,
		});
		const seen: string[] = [];
		const worker = createWorkloadReconciliationV1({
			store,
			runtime: {
				...runtime(),
				preflight: async (input, state) => {
					seen.push(input.configuration.agentId);
					return { ...state.candidate, deployment: { admitted: true } };
				},
			},
		});
		try {
			for (let step = 0; step < 7; step++) {
				await expect(worker.tick("single-worker")).rejects.toThrow(
					"Workload reconciliation persistence failed",
				);
				await worker.tick("single-worker");
			}
			expect(seen).toEqual(["agent-b"]);
			expect(
				(
					await sql`select status from platform.agent_applications where agent_id = 'agent-b'`
				)[0]?.status,
			).toBe("available");
			expect(
				await sql`select * from platform.workload_reconciliations where agent_id = 'agent-a'`,
			).toHaveLength(0);
			expect(
				(
					await sql`select status, attempt_count from platform.outbox_items where id = 'task-a'`
				)[0],
			).toMatchObject({ status: "pending", attempt_count: 0 });
			await sql`update platform.agent_configuration_revisions set configuration = ${sql.json(source.configuration)} where agent_id = 'agent-a'`;
			// The completed lifecycle burst first owes agent-b a monitor turn.
			await worker.tick("single-worker");
			await worker.tick("single-worker");
			expect(
				(
					await sql`select state from platform.workload_reconciliations where agent_id = 'agent-a'`
				)[0]?.state.phase,
			).toBe("preflight");
		} finally {
			await store.close();
		}
	});
	it("recovers from a Worker crash without consuming the outbox or storing partial progress", async () => {
		await expect(
			first.runNext("worker-a", async () => {
				throw new Error("crash");
			}),
		).rejects.toThrow("Workload reconciliation persistence failed");
		expect(
			await sql`select * from platform.workload_reconciliations`,
		).toHaveLength(0);
		// The claim committed before the step; a failed step returns it at once.
		expect(
			(
				await sql`select status, lease_owner, available_at <= clock_timestamp() as due from platform.outbox_items where id = 'task-a'`
			)[0],
		).toMatchObject({
			status: "retry_scheduled",
			lease_owner: null,
			due: true,
		});
		const worker = createWorkloadReconciliationV1({
			store: second,
			runtime: runtime(),
		});
		await worker.tick("worker-b");
		expect(
			await sql`select * from platform.workload_reconciliations`,
		).toHaveLength(1);
		expect(
			(
				await sql`select status from platform.outbox_items where id = 'task-a'`
			)[0]?.status,
		).toBe("succeeded");
	});
});
