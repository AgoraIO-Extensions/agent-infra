import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	type ApprovedConnectionConsumerTargetV1,
	resolveApprovedConnectionConsumerProfileV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import {
	ConnectionInstallationAuthorizationV1Schema,
	ConnectionInstallationCallbackV1Schema,
	ConnectionInstallationCommandV1Schema,
	type ConnectionInstallationReferenceV1,
	type PaseoStdioCandidateIdentityV1,
	PaseoStdioCandidateIdentityV1Schema,
	type RuntimeOAuthConfigurationV1,
	RuntimeOAuthConfigurationV1Schema,
} from "@agent-infra/contracts/runtime";
import { parseRuntimeOAuthConfigurationsByAgentAndPrincipalV1 } from "@agent-infra/contracts/runtime/oauth-installation-node";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import { validateRuntimeModelProjectionV4 } from "@agent-infra/model-catalog";
import {
	type ConnectionConsumerRegistrationPolicyV1,
	type ConnectionInstallationCommandDrainStoreV1,
	ConnectionInstallationErrorV1,
	type ConnectionInstallationPendingCommandV1,
	type ConnectionInstallationSavedV1,
	type ConnectionInstallationStoreV1,
	type ConnectionInstallationTransactionV1,
	type ConnectionManualInstallationSavedV1,
	captureConnectionConsumerRegistrationPolicyV1,
	connectionInstallationCallbackLeaseMs,
	isAgentAccessAllowedV1,
	isTaskAuthorizationCurrentV1,
	parseCurrentTaskUserV1,
	parseTaskAuthorizationBoundaryV1,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { readAgentManagementState } from "./agent-management.js";
import { readRegisteredConnectionConsumerBindingsV1 } from "./connection-consumer-registration.js";
import {
	type ConnectionManualInstallationPolicyInputV1,
	type ConnectionManualInstallationPolicyV1,
	captureConnectionManualInstallationPolicyV1,
	confirmConnectionManualInstallationV1,
	createConnectionManualInstallationV1,
	lockConnectionManualAssociationForInstallationV1,
	readConnectionManualInstallationBindingV1,
	readConnectionManualInstallationFactsV1,
	readConnectionManualInstallationV1,
	receiptConnectionManualInstallationV1,
	requestConnectionManualInstallationStatusV1,
} from "./connection-manual-installations.js";
import postgres from "./observed-postgres.js";
import {
	type CandidateAdmission,
	paseoStdioSessionBindingMatchesV1,
} from "./preview-candidate-admission.js";
import {
	connectionInstallationAuthorizations as authorizations,
	connectionInstallationCommands as commands,
} from "./schema-connection-installation.js";
import {
	connectionAssociationGenerations,
	connectionConsumerRegistrations,
} from "./schema-connection-registration.js";

type Transaction = Parameters<
	Parameters<ReturnType<typeof drizzle>["transaction"]>[0]
>[0];
type StdioReceiver = {
	readonly candidate: PaseoStdioCandidateIdentityV1;
	readonly imageDigest: string;
	readonly runtimeRevision: number;
	readonly projectionFingerprint: string;
};

class StdioAdmissionRequired extends Error {
	constructor(
		readonly record: ConnectionManualInstallationSavedV1,
		readonly receiver: StdioReceiver,
	) {
		super("STDIO_INSTALLATION_ADMISSION_REQUIRED");
	}
}

type StdioInstallationAdmission = {
	readonly original: StdioAdmissionRequired;
	readonly current: NonNullable<Awaited<ReturnType<CandidateAdmission>>>;
	recheck?: () => Promise<void>;
};

function unsupportedInstallationReceiver(): never {
	throw new ConnectionInstallationErrorV1("unsupported_session");
}

/** The existing begin link/state parser; the manual first begin persists the same mapping. */
export function parseConnectionInstallationAuthorizationRedirectV1(
	value: string,
	configuration: RuntimeOAuthConfigurationV1,
	expiresAt: number,
) {
	return parseAuthorizationRedirect(value, configuration, expiresAt);
}
function parseAuthorizationRedirect(
	value: string,
	configuration: RuntimeOAuthConfigurationV1,
	expiresAt: number,
) {
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
		throw new ConnectionInstallationErrorV1("invalid_input");
	const actual = new URL(value);
	const expected = new URL(configuration.authorizationEndpoint);
	const keys = [...actual.searchParams.keys()].sort().join(",");
	if (
		actual.protocol !== "https:" ||
		actual.origin !== expected.origin ||
		actual.pathname !== expected.pathname ||
		actual.username ||
		actual.password ||
		actual.hash ||
		keys !==
			"client_id,code_challenge,code_challenge_method,redirect_uri,resource,response_type,scope,state" ||
		actual.searchParams.get("client_id") !== configuration.clientId ||
		actual.searchParams.get("redirect_uri") !== configuration.callbackUrl ||
		actual.searchParams.get("resource") !== configuration.resource ||
		actual.searchParams.get("response_type") !== "code" ||
		actual.searchParams.get("scope") !== configuration.scope ||
		actual.searchParams.get("code_challenge_method") !== "S256" ||
		!/^[a-f0-9]{64}$/.test(actual.searchParams.get("state") ?? "") ||
		!/^[A-Za-z0-9_-]{43}$/.test(actual.searchParams.get("code_challenge") ?? "")
	)
		throw new ConnectionInstallationErrorV1("invalid_input");
	return actual.searchParams.get("state") as string;
}
function decode(
	row: typeof authorizations.$inferSelect,
): ConnectionInstallationSavedV1 {
	return {
		authorization: ConnectionInstallationAuthorizationV1Schema.parse({
			schemaVersion: 1,
			authorizationId: row.id,
			confirmationRevision: row.confirmationRevision,
			...row.binding,
			status: row.status,
			expiresAt: row.expiresAt.getTime(),
		}),
		identityRevision: row.identityRevision,
		agentAuthorizationRevision: row.agentAuthorizationRevision,
	};
}

export interface ConnectionInstallationBindingInputV1 {
	readonly configuration: RuntimeOAuthConfigurationV1;
	readonly profile: unknown;
	readonly approval: unknown;
}

type InstallationBinding = {
	readonly configuration: RuntimeOAuthConfigurationV1;
	readonly target: ApprovedConnectionConsumerTargetV1;
};

function captureInstallationBinding(
	input: ConnectionInstallationBindingInputV1,
): InstallationBinding {
	const configuration = RuntimeOAuthConfigurationV1Schema.parse(
		structuredClone(input.configuration),
	);
	const approved = resolveApprovedConnectionConsumerProfileV1(
		input.profile,
		input.approval,
	);
	if (
		approved.status !== "available" ||
		approved.configFingerprint !== configuration.configFingerprint ||
		!isDeepStrictEqual(approved.source, configuration.source) ||
		approved.profile.publicOrigin + approved.profile.mcpPath !==
			configuration.resource ||
		new URL(configuration.issuer).origin !== approved.profile.publicOrigin
	)
		throw new ConnectionInstallationErrorV1("unavailable");
	return {
		configuration,
		target: {
			...approved,
			url: approved.profile.publicOrigin + approved.profile.mcpPath,
		},
	};
}

/** Same Platform database and original Execution facts, with no credentials or parallel identity. */
export class PostgresConnectionInstallationAuthorizationTransactionV1
	implements
		ConnectionInstallationStoreV1,
		ConnectionInstallationCommandDrainStoreV1
{
	readonly #client: ReturnType<typeof postgres>;
	readonly #database: ReturnType<typeof drizzle>;
	readonly #directory: TaskUserDirectoryV1;
	readonly #registrationPolicy:
		| ConnectionConsumerRegistrationPolicyV1
		| undefined;
	readonly #callbackConfiguration: RuntimeOAuthConfigurationV1 | undefined;
	readonly #sharedBinding: InstallationBinding | undefined;
	readonly #bindingsByAgentAndPrincipal:
		| ReadonlyMap<string, ReadonlyMap<string, InstallationBinding>>
		| undefined;
	readonly #bindingsByAgent:
		| ReadonlyMap<string, InstallationBinding | null>
		| undefined;
	/** Explicit manual EP-1060 rollout (§13.5.7); absent keeps manual Agents unavailable. */
	readonly #manualPolicy: ConnectionManualInstallationPolicyV1 | undefined;
	readonly #candidateAdmission: CandidateAdmission | undefined;
	constructor(options: {
		databaseUrl: string;
		directory: TaskUserDirectoryV1;
		configuration?: RuntimeOAuthConfigurationV1;
		profile?: unknown;
		approval?: unknown;
		/** Selected automatic source; every installation must match its persistent association. */
		connectionConsumerRegistration?: ConnectionConsumerRegistrationPolicyV1;
		bindingsByAgent?: Readonly<
			Record<string, ConnectionInstallationBindingInputV1>
		>;
		bindingsByAgentAndPrincipal?: Readonly<
			Record<
				string,
				Readonly<Record<string, ConnectionInstallationBindingInputV1>>
			>
		>;
		manualInstallation?: ConnectionManualInstallationPolicyInputV1;
		candidateAdmission?: CandidateAdmission;
	}) {
		this.#directory = options.directory;
		this.#candidateAdmission = options.candidateAdmission;
		this.#manualPolicy =
			options.manualInstallation === undefined
				? undefined
				: captureConnectionManualInstallationPolicyV1(
						options.manualInstallation,
					);
		const manualOnly =
			this.#manualPolicy !== undefined &&
			options.configuration === undefined &&
			options.profile === undefined &&
			options.approval === undefined &&
			options.bindingsByAgent === undefined &&
			options.bindingsByAgentAndPrincipal === undefined;
		this.#registrationPolicy =
			options.connectionConsumerRegistration === undefined
				? undefined
				: captureConnectionConsumerRegistrationPolicyV1(
						options.connectionConsumerRegistration,
					);
		if (
			this.#registrationPolicy &&
			options.bindingsByAgentAndPrincipal === undefined &&
			!manualOnly
		)
			throw new ConnectionInstallationErrorV1("unavailable");
		if (manualOnly) {
			// Only per-install bound configurations exist; no static Consumer fallback.
		} else if (options.bindingsByAgentAndPrincipal !== undefined) {
			if (
				options.configuration !== undefined ||
				options.profile !== undefined ||
				options.approval !== undefined ||
				options.bindingsByAgent !== undefined ||
				!options.bindingsByAgentAndPrincipal ||
				typeof options.bindingsByAgentAndPrincipal !== "object" ||
				Array.isArray(options.bindingsByAgentAndPrincipal)
			)
				throw new ConnectionInstallationErrorV1("unavailable");
			const configurations: Record<
				string,
				Record<string, RuntimeOAuthConfigurationV1>
			> = {};
			const bindings = new Map<
				string,
				ReadonlyMap<string, InstallationBinding>
			>();
			for (const [agentId, users] of Object.entries(
				options.bindingsByAgentAndPrincipal,
			)) {
				if (!users || typeof users !== "object" || Array.isArray(users))
					throw new ConnectionInstallationErrorV1("unavailable");
				const entries = Object.entries(users).map(
					([userId, value]) =>
						[userId, captureInstallationBinding(value)] as const,
				);
				bindings.set(agentId, new Map(entries));
				Object.defineProperty(configurations, agentId, {
					value: Object.fromEntries(
						entries.map(([id, binding]) => [id, binding.configuration]),
					),
					enumerable: true,
				});
			}
			parseRuntimeOAuthConfigurationsByAgentAndPrincipalV1(configurations);
			this.#bindingsByAgentAndPrincipal = bindings;
		} else if (options.bindingsByAgent !== undefined) {
			if (
				options.configuration !== undefined ||
				options.profile !== undefined ||
				options.approval !== undefined ||
				!options.bindingsByAgent ||
				typeof options.bindingsByAgent !== "object" ||
				Array.isArray(options.bindingsByAgent)
			)
				throw new ConnectionInstallationErrorV1("unavailable");
			const bindings = new Map<string, InstallationBinding | null>();
			for (const [agentId, value] of Object.entries(options.bindingsByAgent)) {
				if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(agentId))
					throw new ConnectionInstallationErrorV1("unavailable");
				try {
					bindings.set(agentId, captureInstallationBinding(value));
				} catch {
					bindings.set(agentId, null);
				}
			}
			this.#bindingsByAgent = bindings;
		} else {
			if (!options.configuration)
				throw new ConnectionInstallationErrorV1("unavailable");
			this.#sharedBinding = captureInstallationBinding({
				configuration: options.configuration,
				profile: options.profile,
				approval: options.approval,
			});
		}
		const bindings = this.#bindingsByAgentAndPrincipal
			? [...this.#bindingsByAgentAndPrincipal.values()].flatMap((users) => [
					...users.values(),
				])
			: this.#bindingsByAgent
				? [...this.#bindingsByAgent.values()].filter(
						(binding): binding is InstallationBinding => binding !== null,
					)
				: this.#sharedBinding
					? [this.#sharedBinding]
					: [];
		const first = bindings[0]?.configuration;
		if (
			first &&
			bindings.some(
				({ configuration }) =>
					configuration.callbackUrl !== first.callbackUrl ||
					configuration.issuer !== first.issuer ||
					Boolean(configuration.patBinding) !== Boolean(first.patBinding),
			)
		)
			throw new ConnectionInstallationErrorV1("unavailable");
		this.#callbackConfiguration = first;
		this.#client = postgres(options.databaseUrl);
		this.#database = drizzle(this.#client);
	}
	get callbackConfiguration(): RuntimeOAuthConfigurationV1 | undefined {
		return this.#callbackConfiguration
			? structuredClone(this.#callbackConfiguration)
			: undefined;
	}
	#bindingForAgent(
		agentId: string,
		userId: string,
	): InstallationBinding | null {
		if (this.#bindingsByAgentAndPrincipal !== undefined)
			return (
				this.#bindingsByAgentAndPrincipal.get(agentId)?.get(userId) ?? null
			);
		return this.#bindingsByAgent === undefined
			? (this.#sharedBinding ?? null)
			: (this.#bindingsByAgent.get(agentId) ?? null);
	}

	async transaction<T>(
		work: (tx: ConnectionInstallationTransactionV1) => Promise<T>,
	): Promise<T> {
		const run = async (tx: Transaction, stdio?: StdioInstallationAdmission) => {
			await tx.execute(sql`set local lock_timeout = '5s'`);
			await tx.execute(sql`set local statement_timeout = '15s'`);
			const result = await work(this.#operations(tx, stdio));
			await stdio?.recheck?.();
			return result;
		};
		try {
			try {
				return await this.#database.transaction((tx) => run(tx));
			} catch (error) {
				if (!(error instanceof StdioAdmissionRequired)) throw error;
				// Only a new candidate reaches this point. The probe rolled back;
				// replay, caller authority and eligibility are checked again under the decision.
				return await this.#runWithStdioAdmission(error, run);
			}
		} catch (error) {
			if (error instanceof ConnectionInstallationErrorV1) throw error;
			throw new ConnectionInstallationErrorV1("unavailable");
		}
	}

	async #runWithStdioAdmission<T>(
		original: StdioAdmissionRequired,
		work: (tx: Transaction, stdio: StdioInstallationAdmission) => Promise<T>,
	): Promise<T> {
		const current = await this.#candidateAdmission?.({
			agentId: original.record.reference.agentId,
			actorId: original.record.principal.id,
			principalKind: "user",
			operation: "connection.installation.begin",
			session: { paseoStdioCandidate: original.receiver.candidate },
		}).catch(() => unsupportedInstallationReceiver());
		if (!current) unsupportedInstallationReceiver();
		if (
			!isDeepStrictEqual(
				current.paseoStdioCandidate,
				original.receiver.candidate,
			) ||
			current.imageDigest !== original.receiver.imageDigest ||
			current.runtimeRevision !== original.receiver.runtimeRevision ||
			current.validUntil !== original.receiver.candidate.validUntil
		) {
			await current.release().catch(() => {});
			unsupportedInstallationReceiver();
		}
		// An acknowledged outer commit establishes the savepoint's disposition.
		// If the outer transaction fails, keep the decision for terminal readback.
		const settled = await this.#database.transaction(async (tx) => {
			try {
				const value = await tx.transaction((savepoint) =>
					work(savepoint, { original, current }),
				);
				return { outcome: "success" as const, value };
			} catch (error) {
				return { outcome: "failure" as const, error };
			}
		});
		await current.release().catch(() => {});
		if (settled.outcome === "failure") throw settled.error;
		return settled.value;
	}

	#operations(
		tx: Transaction,
		stdio?: StdioInstallationAdmission,
	): ConnectionInstallationTransactionV1 {
		const manualPolicy = this.#manualPolicy;
		const databaseMilliseconds = sql`(extract(epoch from clock_timestamp()) * 1000)::bigint`;
		/** Manual callback deadlines use the database clock; other rows keep the caller time. */
		const callbackClock = (now: number) => sql`(case when exists (
			select 1 from platform.connection_manual_installations clocked
			where clocked.authorization_id=connection_installation_authorizations.id
		) then ${databaseMilliseconds} else ${now}::bigint end)`;
		/**
		 * Settles a manual callback attempt after its row lock, then rechecks the
		 * original mapping, current association and deadlines at the same write.
		 */
		const settleManualCallback = async (
			policy: ConnectionManualInstallationPolicyV1,
			authorizationId: string,
			input: {
				stateHash: string;
				attemptId: string;
				status: "delivered" | "unknown";
			},
		) => {
			const associated = await lockConnectionManualAssociationForInstallationV1(
				tx,
				authorizationId,
			);
			const [locked] = await tx.execute(sql`
				select binding, status from platform.connection_installation_authorizations
				where id=${authorizationId} and binding->'callback'->>'stateHash'=${input.stateHash}
					and binding->'callback'->>'status'='sending'
					and binding->'callback'->>'attemptId'=${input.attemptId}
				for update
			`);
			if (!locked) return false;
			const binding = locked.binding as {
				principal?: { id?: unknown };
				reference?: {
					agentId?: unknown;
					executionId?: unknown;
					sessionGeneration?: unknown;
				};
				scope?: { sandboxId?: unknown; podUid?: unknown };
				callback?: { runtimeOrigin?: unknown };
			};
			const fields = [
				binding.principal?.id,
				binding.reference?.agentId,
				binding.reference?.executionId,
				binding.scope?.sandboxId,
				binding.scope?.podUid,
			];
			const selected =
				associated &&
				["awaiting_confirmation", "confirmed"].includes(
					locked.status as string,
				) &&
				fields.every((value) => typeof value === "string" && value) &&
				Number.isSafeInteger(binding.reference?.sessionGeneration)
					? await readConnectionManualInstallationBindingV1(tx, policy, {
							authorizationId,
							userId: binding.principal?.id as string,
							agentId: binding.reference?.agentId as string,
							executionId: binding.reference?.executionId as string,
							sandboxId: binding.scope?.sandboxId as string,
							podUid: binding.scope?.podUid as string,
							sessionGeneration: binding.reference?.sessionGeneration as number,
						})
					: null;
			const bound =
				!!selected &&
				selected.configuration.runtimeOrigin ===
					binding.callback?.runtimeOrigin;
			const result = await tx.execute(sql`
				update platform.connection_installation_authorizations
				set binding=(jsonb_set(
					binding,
					'{callback,status}',
					to_jsonb(case when ${bound}
						and coalesce((binding->'callback'->>'attemptExpiresAt')::bigint, 0) > ${databaseMilliseconds}
						and expires_at > clock_timestamp()
						and status in ('awaiting_confirmation','confirmed')
						then ${input.status} else 'unknown' end::text),
					true
				) #- '{callback,attemptId}' #- '{callback,attemptExpiresAt}'),
					revision=revision+1, updated_at=clock_timestamp()
				where id=${authorizationId} and binding->'callback'->>'stateHash'=${input.stateHash}
					and binding->'callback'->>'status'='sending'
					and binding->'callback'->>'attemptId'=${input.attemptId}
				returning binding->'callback'->>'status' as status
			`);
			return result[0]?.status === input.status;
		};
		const isManual = async (authorizationId: string) => {
			const rows = await tx.execute(
				sql`select 1 from platform.connection_manual_installations where authorization_id=${authorizationId}`,
			);
			return rows.length > 0;
		};
		// A selected candidate cannot fall back to the ordinary receiver decision when
		// either half of its allocation/prepare evidence is absent or inconsistent.
		const readManualStdioReceiver = async (
			record: ConnectionManualInstallationSavedV1,
		): Promise<StdioReceiver | undefined> => {
			const { reference, principal, preparation } = record;
			const [source] = await tx.execute<{
				policy: {
					namespace?: string;
					configurationRevision?: number;
					workloadRevision?: number;
					imageDigest?: string;
				} | null;
				requires_receiver_evidence: boolean;
				pod_in_p3: boolean | null;
				audits: {
					agentId: string;
					actorId: string;
					details: {
						sandboxId?: string;
						sessionGeneration?: number;
						paseoStdioCandidate?: unknown;
					} | null;
				}[];
				preparations: {
					status: string;
					payload: {
						schemaVersion?: number;
						conversationId?: string;
						sessionGeneration?: number;
						deployment?: unknown;
						modelProjection?: unknown;
					} | null;
				}[];
				checked_at: number;
			}>(sql`
				select s.resource_policy as policy,
					(exists (select 1 from platform.conversation_audit_events a
						where a.conversation_id=s.conversation_id and a.action='conversation.sandbox.allocated'
							and a.details ? 'paseoStdioCandidate')
					or exists (select 1 from platform.outbox_items o
						where o.scope_type='conversation' and o.scope_id=s.conversation_id
							and o.operation='conversation.sandbox.reconcile.v1'
							and (o.payload #> '{modelProjection,standardTemplateBinding,paseoStdioCandidate}' is not null
								or o.payload #> '{lifecycle,source,modelProjection,standardTemplateBinding,paseoStdioCandidate}' is not null
								or (o.payload->'sessionGeneration'=to_jsonb(s.session_generation)
									and (o.payload #> '{modelProjection,standardTemplateBinding,claudePaseoScope}' is not null
										or (o.payload #>> '{modelProjection,standardTemplateBinding,driver}'='claude'
											and o.payload #>> '{modelProjection,standardTemplateBinding,transport}'='paseo-sdk-pod')))))) as requires_receiver_evidence,
					s.resource_observation->'resources' @> jsonb_build_array(jsonb_build_object(
						'kind','Pod','namespace','agent-infra-preview-p3','uid',${preparation.podUid}::text)) as pod_in_p3,
					array(select jsonb_build_object('agentId',a.agent_id,'actorId',a.actor_id,'details',a.details)
						from platform.conversation_audit_events a
						where a.conversation_id=s.conversation_id and a.action='conversation.sandbox.allocated' limit 2) as audits,
					array(select jsonb_build_object('status',o.status,'payload',o.payload)
						from platform.outbox_items o where o.scope_type='conversation' and o.scope_id=s.conversation_id
							and o.operation='conversation.sandbox.reconcile.v1'
							and o.payload->'sessionGeneration'=to_jsonb(s.session_generation) limit 2) as preparations,
					floor(extract(epoch from clock_timestamp()) * 1000)::double precision as checked_at
				from platform.session_sandbox_allocations s
				where s.sandbox_id=${preparation.sandboxId} and s.conversation_id=${reference.conversationId}
					and s.actor_id=${principal.id} and s.agent_id=${reference.agentId}
					and s.session_generation=${reference.sessionGeneration}
			`);
			if (source && !source.requires_receiver_evidence) return undefined;
			if (source?.audits.length !== 1 || source.preparations.length !== 1)
				unsupportedInstallationReceiver();
			const [audit] = source.audits;
			const [prepared] = source.preparations;
			const candidate = PaseoStdioCandidateIdentityV1Schema.safeParse(
				audit?.details?.paseoStdioCandidate,
			);
			const payload = prepared?.payload;
			if (
				!candidate.success ||
				!candidate.data.sourceCommit ||
				candidate.data.validUntil <= source.checked_at ||
				audit?.agentId !== reference.agentId ||
				audit.actorId !== principal.id ||
				audit.details?.sandboxId !== preparation.sandboxId ||
				audit.details.sessionGeneration !== reference.sessionGeneration ||
				prepared?.status !== "succeeded" ||
				payload?.schemaVersion !== 1 ||
				payload.conversationId !== reference.conversationId ||
				payload.sessionGeneration !== reference.sessionGeneration ||
				source.policy?.namespace !== "agent-infra-preview-p3" ||
				source.pod_in_p3 !== true
			)
				unsupportedInstallationReceiver();
			try {
				const deployment = validateAgentWorkloadDesiredV1(payload.deployment);
				const projection = validateRuntimeModelProjectionV4(
					payload.modelProjection,
				);
				if (
					deployment.agentId === reference.agentId &&
					deployment.desiredState === "running" &&
					deployment.runtimeManifest.interactionMode === "platform-adapter" &&
					deployment.configRevision === source.policy.configurationRevision &&
					deployment.workloadRevision === source.policy.workloadRevision &&
					deployment.imageDigest === source.policy.imageDigest &&
					projection.agentId === reference.agentId &&
					projection.configurationRevision ===
						source.policy.configurationRevision &&
					projection.standardTemplateBinding.imageDigest ===
						source.policy.imageDigest &&
					paseoStdioSessionBindingMatchesV1(candidate.data, projection)
				)
					return {
						candidate: candidate.data,
						imageDigest: deployment.imageDigest,
						runtimeRevision: projection.configurationRevision,
						projectionFingerprint: projection.fingerprint,
					};
			} catch {
				// Unreadable or invalid persisted deployment/projection cannot admit a receiver.
			}
			unsupportedInstallationReceiver();
		};
		const requireCurrentStdioAdmission = async (
			admission: StdioInstallationAdmission,
		) => {
			const { original, current } = admission;
			const [authorized] = await tx.execute(sql`
				select clock_timestamp() < ${new Date(current.validUntil).toISOString()}::timestamptz as live
				from platform.agents a join platform.agent_configuration_revisions c
					on c.agent_id=a.id and c.revision=a.current_configuration_revision
				where a.id=${original.record.reference.agentId}
					and c.revision=${current.configurationRevision}
					and c.runtime_revision=${current.runtimeRevision}
					and c.configuration #>> '{source,kind}'='standard'
					and c.configuration #>> '{source,templateId}'=${original.receiver.candidate.provider}
					and c.configuration #>> '{source,imageDigest}'=${original.receiver.imageDigest}
				for share of a, c
			`);
			if (authorized?.live !== true) unsupportedInstallationReceiver();
		};
		const requireInstallationReceiver = async (
			reference: ConnectionInstallationReferenceV1,
		) => {
			// Use the template bound to this Session's prepared deployment. The Agent
			// can have changed transports since then; older Native Sessions lack this snapshot.
			const [binding, other] = await tx.execute(sql`
				select o.payload #>> '{modelProjection,standardTemplateBinding,driver}' as driver,
					o.payload #>> '{modelProjection,standardTemplateBinding,transport}' as transport
				from platform.session_sandbox_allocations s
				join platform.outbox_items o on o.scope_type='conversation' and o.scope_id=s.conversation_id
					and o.operation='conversation.sandbox.reconcile.v1'
				where s.conversation_id=${reference.conversationId} and s.agent_id=${reference.agentId}
					and s.session_generation=${reference.sessionGeneration} and o.status='succeeded'
					and o.payload->'schemaVersion'='1'::jsonb and o.payload->>'conversationId'=s.conversation_id
					and o.payload->'sessionGeneration'=to_jsonb(s.session_generation)
					and o.payload #>> '{deployment,agentId}'=s.agent_id
					and o.payload #> '{deployment,workloadRevision}'=s.resource_policy->'workloadRevision'
					and o.payload #> '{deployment,configRevision}'=s.resource_policy->'configurationRevision'
					and o.payload #>> '{deployment,imageDigest}'=s.resource_policy->>'imageDigest'
					and o.payload #> '{modelProjection,schemaVersion}'='4'::jsonb
					and o.payload #>> '{modelProjection,agentId}'=s.agent_id
					and o.payload #> '{modelProjection,configurationRevision}'=s.resource_policy->'configurationRevision'
					and o.payload #>> '{modelProjection,standardTemplateBinding,imageDigest}'=s.resource_policy->>'imageDigest'
				limit 2
			`);
			if (
				!other &&
				binding?.driver === "claude" &&
				binding.transport === "paseo-sdk-pod"
			)
				throw new ConnectionInstallationErrorV1("unsupported_session");
		};
		const read = async (userId: string, id: string) => {
			if (
				manualPolicy &&
				(await isManual(id)) &&
				!(await lockConnectionManualAssociationForInstallationV1(tx, id))
			)
				return null;
			const [row] = await tx
				.select()
				.from(authorizations)
				.where(
					and(eq(authorizations.id, id), eq(authorizations.userId, userId)),
				)
				.for("update");
			// A manual pre-registration authorization has no OAuth scope yet.
			return row &&
				row.status !== "preparing" &&
				(row.binding as { scope?: unknown }).scope !== undefined
				? decode(row)
				: null;
		};
		return {
			...(manualPolicy
				? {
						currentManual: (userId: string, executionId: string) =>
							readConnectionManualInstallationFactsV1(
								tx,
								this.#directory,
								userId,
								executionId,
							),
						createManual: async (
							record: Parameters<
								NonNullable<ConnectionInstallationTransactionV1["createManual"]>
							>[0],
							command: Parameters<
								NonNullable<ConnectionInstallationTransactionV1["createManual"]>
							>[1],
							key: string,
						) => {
							const receiver = await readManualStdioReceiver(record);
							if (receiver && !stdio)
								throw new StdioAdmissionRequired(record, receiver);
							if (stdio) {
								const original = stdio.original;
								if (
									!isDeepStrictEqual(receiver, original.receiver) ||
									!isDeepStrictEqual(
										record.reference,
										original.record.reference,
									) ||
									!isDeepStrictEqual(
										record.principal,
										original.record.principal,
									) ||
									!isDeepStrictEqual(
										record.preparation,
										original.record.preparation,
									)
								)
									unsupportedInstallationReceiver();
								await requireCurrentStdioAdmission(stdio);
								stdio.recheck = async () => {
									if (
										!isDeepStrictEqual(
											await readManualStdioReceiver(record),
											receiver,
										)
									)
										unsupportedInstallationReceiver();
									await requireCurrentStdioAdmission(stdio);
								};
							} else {
								await requireInstallationReceiver(record.reference);
							}
							return createConnectionManualInstallationV1(
								tx,
								manualPolicy,
								record,
								command,
								key,
							);
						},
						readManual: (userId: string, authorizationId: string) =>
							readConnectionManualInstallationV1(tx, userId, authorizationId),
						receiptManual: (
							userId: string,
							key: string,
							command: string,
							digest: string,
						) =>
							receiptConnectionManualInstallationV1(
								tx,
								userId,
								key,
								command,
								digest,
							),
						requestManualStatus: (userId: string, authorizationId: string) =>
							requestConnectionManualInstallationStatusV1(
								tx,
								userId,
								authorizationId,
							),
						confirmManual: (
							input: Parameters<
								NonNullable<
									ConnectionInstallationTransactionV1["confirmManual"]
								>
							>[0],
						) => confirmConnectionManualInstallationV1(tx, manualPolicy, input),
					}
				: {}),
			claimCallback: async ({ stateHash, now }) => {
				if (manualPolicy) {
					const [manual] = await tx.execute(sql`
						select m.authorization_id from platform.connection_manual_installations m
						join platform.connection_installation_authorizations a on a.id=m.authorization_id
						where a.binding->'callback'->>'stateHash'=${stateHash}
					`);
					if (
						manual &&
						!(await lockConnectionManualAssociationForInstallationV1(
							tx,
							manual.authorization_id as string,
						))
					)
						return null;
				}
				await tx.execute(sql`
					update platform.connection_installation_authorizations
					set binding=(jsonb_set(
						binding,
						'{callback,status}',
						to_jsonb('unknown'::text),
						true
					) #- '{callback,attemptId}' #- '{callback,attemptExpiresAt}'),
					revision=revision+1, updated_at=clock_timestamp()
					where binding->'callback'->>'status'='sending'
					  and (binding->'callback'->>'attemptExpiresAt')::bigint <= ${callbackClock(now)}
					  and (binding->'callback'->>'stateHash'=${stateHash} or not exists (
						select 1 from platform.connection_manual_installations m
						where m.authorization_id=connection_installation_authorizations.id
					  ))
				`);
				const rows = await tx.execute(sql`
					select id, binding, confirmation_revision, identity_revision, agent_authorization_revision, status, expires_at
					from platform.connection_installation_authorizations
					where binding->'callback'->>'stateHash'=${stateHash}
					  and binding->'callback'->>'status'='pending'
					  and (binding->'callback'->>'expiresAt')::bigint > ${callbackClock(now)}
					  and expires_at > clock_timestamp()
					  and status in ('awaiting_confirmation','confirmed')
					for update
				`);
				if (rows.length !== 1) return null;
				const row = rows[0];
				if (!row) return null;
				const binding = row.binding as Record<string, unknown>;
				const callback = ConnectionInstallationCallbackV1Schema.parse(
					binding.callback,
				);
				const authorization = ConnectionInstallationAuthorizationV1Schema.parse(
					{
						schemaVersion: 1,
						authorizationId: row.id,
						confirmationRevision: row.confirmation_revision,
						...binding,
						status: row.status,
						expiresAt: new Date(row.expires_at as string).getTime(),
					},
				);
				const manual = await isManual(authorization.authorizationId);
				const selected = manual
					? manualPolicy &&
						(await readConnectionManualInstallationBindingV1(tx, manualPolicy, {
							authorizationId: authorization.authorizationId,
							userId: authorization.principal.id,
							agentId: authorization.reference.agentId,
							executionId: authorization.reference.executionId,
							sandboxId: authorization.scope.sandboxId,
							podUid: authorization.scope.podUid,
							sessionGeneration: authorization.reference.sessionGeneration,
						}))
					: this.#bindingForAgent(
							authorization.reference.agentId,
							authorization.principal.id,
						);
				if (
					!selected ||
					selected.configuration.runtimeOrigin !== callback.runtimeOrigin
				)
					return null;
				const current = await this.#operations(tx).current(
					authorization.principal.id,
					authorization.reference.executionId,
					authorization.authorizationId,
				);
				if (!current) return null;
				if (
					current.user.accountStatus !== "active" ||
					current.agent.status !== "available" ||
					current.agent.desiredState !== "running" ||
					!isTaskAuthorizationCurrentV1({
						boundary: current.boundary,
						user: current.user,
						agent: current.agent,
					}) ||
					!isAgentAccessAllowedV1(
						current.agent,
						{
							schemaVersion: 1,
							userId: current.user.userId,
							accountStatus: current.user.accountStatus,
							organizationIds: current.user.organizationIds,
							isAdministrator: false,
						},
						"use",
					) ||
					!isDeepStrictEqual(current.reference, authorization.reference) ||
					!isDeepStrictEqual(current.scope, authorization.scope) ||
					current.user.authorizationRevision !== row.identity_revision ||
					current.agentAuthorizationRevision !==
						row.agent_authorization_revision
				)
					return null;
				const attemptId = randomUUID();
				// A manual claim recommits the original mapping, authorization and
				// deadlines on the database clock after the directory read.
				const claimed = await tx.execute(sql`
					update platform.connection_installation_authorizations
					set binding=jsonb_set(
						jsonb_set(
							jsonb_set(binding, '{callback,status}', to_jsonb('sending'::text), true),
							'{callback,attemptId}', to_jsonb(${attemptId}::text), true
						),
						'{callback,attemptExpiresAt}',
						to_jsonb(${manual ? sql`${databaseMilliseconds} + ${connectionInstallationCallbackLeaseMs}::bigint` : sql`${now + connectionInstallationCallbackLeaseMs}::bigint`}), true
					), revision=revision+1, updated_at=clock_timestamp()
					where id=${row.id}${
						manual
							? sql` and binding=${JSON.stringify(row.binding)}::jsonb
						and binding->'callback'->>'status'='pending'
						and (binding->'callback'->>'expiresAt')::bigint > ${databaseMilliseconds}
						and expires_at > clock_timestamp()
						and status in ('awaiting_confirmation','confirmed')`
							: sql``
					}
					returning id
				`);
				if (claimed.length !== 1) return null;
				return {
					authorizationId: row.id as string,
					runtimeOrigin: callback.runtimeOrigin,
					callbackPath: "/internal/runtime/oauth/v1/callback",
					attemptId,
					expiresAt: callback.expiresAt,
					issuer: selected.configuration.issuer,
				};
			},
			settleCallback: async ({ stateHash, attemptId, now, status }) => {
				const [manual] = manualPolicy
					? await tx.execute(sql`
						select m.authorization_id from platform.connection_manual_installations m
						join platform.connection_installation_authorizations a on a.id=m.authorization_id
						where a.binding->'callback'->>'stateHash'=${stateHash}
					`)
					: [];
				if (manualPolicy && manual)
					return settleManualCallback(
						manualPolicy,
						manual.authorization_id as string,
						{ stateHash, attemptId, status },
					);
				const result = await tx.execute(sql`
					update platform.connection_installation_authorizations
					set binding=(jsonb_set(
						binding,
						'{callback,status}',
						to_jsonb(case when coalesce((binding->'callback'->>'attemptExpiresAt')::bigint, 0) > ${now} then ${status} else 'unknown' end::text),
						true
					) #- '{callback,attemptId}' #- '{callback,attemptExpiresAt}'),
						revision=revision+1, updated_at=clock_timestamp()
					where binding->'callback'->>'stateHash'=${stateHash}
					  and binding->'callback'->>'status'='sending'
					  and binding->'callback'->>'attemptId'=${attemptId}
					returning binding->'callback'->>'status' as status
				`);
				return result[0]?.status === status;
			},
			hasUnresolvedSend: async (id, exclude) => {
				const rows = await tx
					.select({
						status: commands.status,
						id: commands.id,
						attemptId: commands.attemptId,
						attemptOwner: commands.attemptOwner,
					})
					.from(commands)
					.where(eq(commands.authorizationId, id));
				return rows.some(
					(row) =>
						(row.status === "sending" || row.status === "unknown") &&
						(!exclude ||
							row.id !== exclude.commandId ||
							row.attemptId !== exclude.attemptId ||
							row.attemptOwner !== exclude.attemptOwner),
				);
			},
			commandAllowed: async (id, command, attempt) => {
				const rows = await tx
					.select({
						status: commands.status,
						id: commands.id,
						attemptId: commands.attemptId,
						attemptOwner: commands.attemptOwner,
					})
					.from(commands)
					.where(
						and(
							eq(commands.authorizationId, id),
							eq(commands.command, command),
						),
					);
				if (attempt) {
					return (
						rows.length === 1 &&
						rows[0]?.id === attempt.commandId &&
						rows[0]?.status === "sending" &&
						rows[0]?.attemptId === attempt.attemptId &&
						rows[0]?.attemptOwner === attempt.attemptOwner
					);
				}
				return rows.length === 1 && rows[0]?.status === "pending";
			},
			read,
			async now() {
				const rows = await tx.execute(sql`select clock_timestamp() as now`);
				return new Date(rows[0]?.now as string).getTime();
			},
			current: async (userId, executionId, authorizationId) => {
				await tx.execute(
					sql`lock table platform.platform_user_disables in share mode`,
				);
				const sessionInstallation =
					this.#manualPolicy !== undefined && authorizationId !== undefined
						? sql`exists(select 1 from platform.connection_manual_installations install
       join platform.connection_installation_authorizations authorized on authorized.id=install.authorization_id
       where install.authorization_id=${authorizationId} and install.agent_id=e.agent_id
        and authorized.user_id=${userId} and authorized.execution_id=e.execution_id)`
						: sql`false`;

				const rows = await tx.execute(sql`
					select e.execution_id, e.conversation_id, e.agent_id, e.actor_id, e.channel_id, e.principal_type,
					 e.session_generation, e.authorization_revision, c.host_session_ref, a.authorization_revision as agent_revision,
					 t.boundary, s.sandbox_id, s.resource_name, s.workspace_scope, s.resource_observation
					from platform.agents a
					join platform.conversation_executions e on e.agent_id = a.id
					join platform.conversations c on c.id=e.conversation_id and c.agent_id=e.agent_id and c.actor_id=e.actor_id and c.principal_type=e.principal_type and c.channel_id=e.channel_id and c.session_generation=e.session_generation
					join platform.task_authorization_records t on t.execution_id=e.execution_id and t.revoked_at is null
					join platform.session_sandbox_allocations s on s.sandbox_id=e.sandbox_id and s.conversation_id=e.conversation_id and s.agent_id=e.agent_id and s.actor_id=e.actor_id and s.principal_type=e.principal_type and s.channel_id=e.channel_id and s.session_generation=e.session_generation
					where e.execution_id=${executionId} and e.actor_id=${userId} and e.principal_type='user' and e.channel_id='web'
					 and (${sessionInstallation} or e.status='processing') and e.runtime_submit_protocol='v4'
					 and (case when ${sessionInstallation}
					  then coalesce(e.accepted_original_host_session_ref,e.original_submit_host_session_ref)
					  else e.original_submit_host_session_ref end)=c.host_session_ref
					 and s.status='ready' and s.desired_state='running'
					 and (${sessionInstallation} or exists(select 1 from platform.outbox_items o where o.scope_type='conversation' and o.scope_id=e.conversation_id and o.payload->>'executionId'=e.execution_id and o.status='processing' and o.lease_owner is not null and o.lease_expires_at > clock_timestamp() and o.operation in ('conversation.turn.submit.v1','conversation.turn.regenerate.v1','conversation.turn.supplement.v1')))
					 and not exists(select 1 from platform.platform_user_disables where user_id=${userId})
					 and not exists(select 1 from platform.conversation_stops where execution_id=e.execution_id and status='submitted')
					 and not exists(select 1 from platform.conversation_generation_tombstones where execution_id=e.execution_id and status='pending')
					for share of a,c,e,t,s
				`);
				const row = rows[0];
				if (
					!row ||
					row.authorization_revision !== row.agent_revision ||
					row.workspace_scope !== row.sandbox_id
				)
					return null;
				const observation = row.resource_observation as {
					status: string;
					resources: { kind: string; uid: string; name: string }[];
				};
				const pods = observation?.resources?.filter((r) => r.kind === "Pod");
				if (
					observation?.status !== "ready" ||
					pods?.length !== 1 ||
					!pods[0]?.uid ||
					pods[0].name !== row.resource_name
				)
					return null;
				const userValue = await this.#directory.resolveUser(userId);
				if (!userValue) return null;
				const user = parseCurrentTaskUserV1(userValue);
				const agent = await readAgentManagementState(
					tx,
					row.agent_id as string,
				);
				if (!agent) return null;
				let selected = this.#bindingForAgent(
					row.agent_id as string,
					user.userId,
				);
				let manualSelected = false;
				if (!selected && manualPolicy && authorizationId) {
					const bound = await readConnectionManualInstallationBindingV1(
						tx,
						manualPolicy,
						{
							authorizationId,
							userId: user.userId,
							agentId: row.agent_id as string,
							executionId: row.execution_id as string,
							sandboxId: row.sandbox_id as string,
							podUid: pods[0].uid,
							sessionGeneration: Number(row.session_generation),
						},
					);
					if (bound) {
						selected = bound;
						manualSelected = true;
					}
				}
				if (!selected) return null;
				if (!manualSelected && !this.#registrationPolicy) {
					const [association] = await tx
						.select({
							operationId: connectionConsumerRegistrations.operationId,
						})
						.from(connectionConsumerRegistrations)
						.where(
							eq(
								connectionConsumerRegistrations.agentId,
								row.agent_id as string,
							),
						)
						.limit(1)
						.for("share");
					if (association) return null;
					// An Agent that ever had an Owner manual association, including after
					// disconnect, never uses a static or shared deployment Consumer.
					const [manual] = await tx
						.select({ agentId: connectionAssociationGenerations.agentId })
						.from(connectionAssociationGenerations)
						.where(
							eq(
								connectionAssociationGenerations.agentId,
								row.agent_id as string,
							),
						)
						.limit(1)
						.for("share");
					if (manual) return null;
				}
				if (!manualSelected && this.#registrationPolicy) {
					const bindings = await readRegisteredConnectionConsumerBindingsV1(
						tx,
						this.#registrationPolicy,
						row.agent_id as string,
					);
					const registered = bindings[row.agent_id as string];
					if (
						!registered ||
						selected.target.profile.consumerId !==
							registered.receipt.consumerId ||
						!isDeepStrictEqual(selected.target.source, registered.source) ||
						selected.configuration.callbackUrl !==
							registered.intent.callbackUrl ||
						selected.configuration.resource !== registered.intent.resource ||
						selected.configuration.scope !== registered.intent.scope ||
						selected.configuration.patBinding !== undefined
					)
						return null;
				}
				const reference = {
					agentId: row.agent_id as string,
					conversationId: row.conversation_id as string,
					executionId: row.execution_id as string,
					sessionGeneration: Number(row.session_generation),
				};
				return {
					user,
					agent,
					boundary: parseTaskAuthorizationBoundaryV1(row.boundary),
					agentAuthorizationRevision: row.agent_revision as string,
					reference,
					scope: {
						agentId: reference.agentId,
						sandboxId: row.sandbox_id as string,
						podUid: pods[0].uid,
						sessionGeneration: reference.sessionGeneration,
						configFingerprint: selected.target.configFingerprint,
						source: selected.target.source,
						oauthConfiguration: {
							ref: selected.configuration.ref,
							revision: selected.configuration.revision,
						},
					},
				};
			},
			receipt: async (userId, key, command, digest) => {
				await tx.execute(
					sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["connection_installation", userId, command, key])},0))`,
				);
				const rows = await tx.execute(
					sql`select request_digest,result from platform.idempotency_records where scope_type='connection_installation' and scope_id=${userId} and actor_id=${userId} and command_type=${command} and idempotency_key=${key}`,
				);
				if (!rows[0]) return null;
				if (rows[0].request_digest !== digest)
					throw new ConnectionInstallationErrorV1("conflict");
				const value = rows[0].result as { authorizationId: string };
				const record = await read(userId, value.authorizationId);
				if (!record) throw new ConnectionInstallationErrorV1("unavailable");
				return record.authorization;
			},
			save: async (record) => {
				const value = ConnectionInstallationAuthorizationV1Schema.parse(
					record.authorization,
				);
				const existing = await read(value.principal.id, value.authorizationId);
				if (existing) {
					if (
						existing.authorization.confirmationRevision !==
						value.confirmationRevision
					)
						throw new ConnectionInstallationErrorV1("conflict");
					await tx
						.update(authorizations)
						.set({
							status: value.status,
							revision: sql`${authorizations.revision}+1`,
							updatedAt: new Date(),
						})
						.where(
							and(
								eq(authorizations.id, value.authorizationId),
								eq(authorizations.userId, value.principal.id),
							),
						);
				} else {
					if (stdio) unsupportedInstallationReceiver();
					await requireInstallationReceiver(value.reference);
					await tx.insert(authorizations).values({
						id: value.authorizationId,
						executionId: value.reference.executionId,
						userId: value.principal.id,
						confirmationRevision: value.confirmationRevision,
						binding: {
							principal: value.principal,
							reference: value.reference,
							scope: value.scope,
						},
						identityRevision: record.identityRevision,
						agentAuthorizationRevision: record.agentAuthorizationRevision,
						status: value.status,
						expiresAt: new Date(value.expiresAt),
					});
				}
			},
			command: async (command, key) => {
				await tx.insert(commands).values({
					id: command.commandId,
					authorizationId: command.authorizationId,
					command: command.command,
					idempotencyKey: key,
					requestDigest: command.requestDigest,
					status: command.status,
					attemptId: command.attemptId,
					attemptOwner: command.attemptOwner,
					createdAt: new Date(command.createdAt),
					updatedAt: new Date(command.updatedAt),
				});
			},
			completeReceipt: async (
				userId,
				key,
				command,
				digest,
				authorizationId,
			) => {
				await tx.execute(
					sql`insert into platform.idempotency_records(id,scope_type,scope_id,actor_id,command_type,idempotency_key,request_digest,status,result) values (${randomUUID()},'connection_installation',${userId},${userId},${command},${key},${digest},'completed',${JSON.stringify({ authorizationId })}::jsonb)`,
				);
			},
			audit: async (userId, id, command, requestId, traceId) => {
				// Also covers a manual pre-registration row, which has no OAuth scope.
				const [installation] = await tx.execute(
					sql`select binding->'reference'->>'agentId' as agent_id from platform.connection_installation_authorizations where id=${id} and user_id=${userId}`,
				);
				if (
					typeof installation?.agent_id !== "string" ||
					!installation.agent_id
				)
					throw new ConnectionInstallationErrorV1("unavailable");
				await tx.execute(
					sql`insert into platform.audit_events(id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,trace_id,details) values (${randomUUID()},'user',${userId},${`connection.installation.${command}`},'agent',${installation.agent_id},'succeeded',${requestId},${traceId},${JSON.stringify({ authorizationId: id })}::jsonb)`,
				);
			},
		};
	}
	async close() {
		// A lost transaction connection can leave the driver waiting during shutdown.
		await this.#client.end({ timeout: 5 });
	}
	async listPending(
		limit: number,
		executionIds: readonly string[] = [],
	): Promise<readonly ConnectionInstallationPendingCommandV1[]> {
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 256 ||
			executionIds.length === 0
		)
			return [];
		try {
			const rows = await this.#database.transaction(async (tx) => {
				await tx.execute(sql`set local lock_timeout = '5s'`);
				await tx.execute(sql`set local statement_timeout = '15s'`);
				await tx.execute(
					sql`update platform.connection_installation_commands set status='unknown', updated_at=clock_timestamp() where status='sending' and attempt_expires_at is not null and attempt_expires_at <= clock_timestamp()`,
				);
				return tx.execute(sql`
				select c.*, a.binding, a.confirmation_revision, a.status as authorization_status,
				 a.expires_at, a.identity_revision, a.agent_authorization_revision
				from platform.connection_installation_commands c
				join platform.connection_installation_authorizations a on a.id=c.authorization_id
				where c.status='pending' and c.attempt_id is null and ((c.command='begin' and a.status in ('awaiting_confirmation','confirmed')) or (c.command='confirm' and a.status='confirmed'))
				 and a.expires_at > clock_timestamp()
				 and not exists (select 1 from platform.connection_manual_installations mi where mi.authorization_id=a.id)
				and (a.binding->'reference'->>'executionId') in (${sql.join(
					executionIds.map((id) => sql`${id}`),
					sql`, `,
				)})
				 and not exists (select 1 from platform.connection_installation_commands prior where prior.authorization_id=c.authorization_id and prior.created_at < c.created_at and prior.status in ('pending','sending','unknown'))
				order by c.created_at, c.id limit ${limit}
				`);
			});
			return rows.map((row) => ({
				authorization: ConnectionInstallationAuthorizationV1Schema.parse({
					schemaVersion: 1,
					authorizationId: row.authorization_id,
					confirmationRevision: row.confirmation_revision,
					...(row.binding as Record<string, unknown>),
					status: row.authorization_status,
					expiresAt: new Date(row.expires_at as string).getTime(),
				}),
				command: ConnectionInstallationCommandV1Schema.parse({
					schemaVersion: 1,
					commandId: row.id,
					authorizationId: row.authorization_id,
					command: row.command,
					requestDigest: row.request_digest,
					status: row.status,
					attemptId: row.attempt_id,
					attemptOwner: row.attempt_owner,
					createdAt: new Date(row.created_at as string).getTime(),
					updatedAt: new Date(row.updated_at as string).getTime(),
				}),
			}));
		} catch {
			throw new ConnectionInstallationErrorV1("unavailable");
		}
	}
	async claimPending(input: {
		commandId: string;
		attemptId: string;
		attemptOwner: string;
	}): Promise<ConnectionInstallationPendingCommandV1 | null> {
		try {
			return await this.#database.transaction(async (tx) => {
				await tx.execute(sql`set local lock_timeout = '5s'`);
				await tx.execute(sql`set local statement_timeout = '15s'`);
				await tx.execute(
					sql`select id from platform.connection_installation_authorizations where id=(select authorization_id from platform.connection_installation_commands where id=${input.commandId}) for update`,
				);
				const rows = await tx.execute(sql`
					update platform.connection_installation_commands c
					set status='sending', attempt_id=${input.attemptId}, attempt_owner=${input.attemptOwner}, attempt_expires_at=clock_timestamp()+interval '15 seconds', updated_at=clock_timestamp()
					from platform.connection_installation_authorizations a
					where c.id=${input.commandId} and c.status='pending' and c.attempt_id is null
					 and not exists (select 1 from platform.connection_manual_installations mi where mi.authorization_id=c.authorization_id)
					 and a.id=c.authorization_id and ((c.command='begin' and a.status in ('awaiting_confirmation','confirmed')) or (c.command='confirm' and a.status='confirmed')) and a.expires_at > clock_timestamp()
					 and not exists (select 1 from platform.connection_installation_commands prior where prior.authorization_id=c.authorization_id and prior.created_at < c.created_at and prior.status in ('pending','sending','unknown'))
					returning c.*, a.binding, a.confirmation_revision, a.status as authorization_status, a.expires_at
				`);
				const row = rows[0];
				if (!row) return null;
				return {
					authorization: ConnectionInstallationAuthorizationV1Schema.parse({
						schemaVersion: 1,
						authorizationId: row.authorization_id,
						confirmationRevision: row.confirmation_revision,
						...(row.binding as Record<string, unknown>),
						status: row.authorization_status,
						expiresAt: new Date(row.expires_at as string).getTime(),
					}),
					command: ConnectionInstallationCommandV1Schema.parse({
						schemaVersion: 1,
						commandId: row.id,
						authorizationId: row.authorization_id,
						command: row.command,
						requestDigest: row.request_digest,
						status: row.status,
						attemptId: row.attempt_id,
						attemptOwner: row.attempt_owner,
						createdAt: new Date(row.created_at as string).getTime(),
						updatedAt: new Date(row.updated_at as string).getTime(),
					}),
				};
			});
		} catch {
			throw new ConnectionInstallationErrorV1("unavailable");
		}
	}
	async settle(input: {
		commandId: string;
		attemptId: string;
		attemptOwner: string;
		status: "completed" | "unknown";
		authorizationUrl?: string;
		authorizationExpiresAt?: number;
		callbackStateHash?: string;
	}): Promise<boolean> {
		try {
			const result = await this.#database.transaction(async (tx) => {
				await tx.execute(sql`set local lock_timeout = '5s'`);
				await tx.execute(sql`set local statement_timeout = '15s'`);
				const owned = await tx.execute(sql`
					select c.command, c.authorization_id, a.binding, a.expires_at
					from platform.connection_installation_commands c
					join platform.connection_installation_authorizations a on a.id=c.authorization_id
					where c.id=${input.commandId} and c.status='sending' and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
					 and not exists (select 1 from platform.connection_manual_installations mi where mi.authorization_id=c.authorization_id)
					for update
				`);
				const command = owned[0];
				if (!command) return 0;
				const binding = command.binding as Record<string, unknown>;
				const scope = binding.scope as Record<string, unknown> | undefined;
				const reference = binding.reference as
					| Record<string, unknown>
					| undefined;
				const principal = binding.principal as
					| Record<string, unknown>
					| undefined;
				const selected =
					typeof reference?.agentId === "string" &&
					principal?.kind === "user" &&
					typeof principal.id === "string"
						? this.#bindingForAgent(reference.agentId, principal.id)
						: null;
				if (!selected || scope?.agentId !== reference?.agentId)
					throw new ConnectionInstallationErrorV1("invalid_input");
				const configuration = selected.configuration;
				if (
					!scope ||
					scope.configFingerprint !== configuration.configFingerprint ||
					!isDeepStrictEqual(scope.source, configuration.source) ||
					!isDeepStrictEqual(scope.oauthConfiguration, {
						ref: configuration.ref,
						revision: configuration.revision,
					})
				)
					throw new ConnectionInstallationErrorV1("invalid_input");
				const status = await tx.execute(sql`
				update platform.connection_installation_commands
				set status=case when attempt_expires_at is null or attempt_expires_at > clock_timestamp() then ${input.status} else 'unknown' end, attempt_expires_at=null, updated_at=clock_timestamp()
				where id=${input.commandId} and status='sending' and attempt_id=${input.attemptId} and attempt_owner=${input.attemptOwner}
				returning status
				`);
				const effectiveStatus = status[0]?.status;
				if (
					input.authorizationUrl !== undefined &&
					input.authorizationExpiresAt !== undefined &&
					effectiveStatus === "completed" &&
					command.command === "begin"
				) {
					let callbackStateHash: string;
					if (configuration.patBinding) {
						if (
							!input.callbackStateHash ||
							!/^[a-f0-9]{64}$/.test(input.callbackStateHash)
						)
							throw new ConnectionInstallationErrorV1("invalid_input");
						const authorizationUrl = new URL(input.authorizationUrl);
						const issuer = new URL(configuration.issuer);
						if (
							authorizationUrl.protocol !== "https:" ||
							authorizationUrl.origin !== issuer.origin ||
							authorizationUrl.username ||
							authorizationUrl.password ||
							authorizationUrl.hash ||
							!authorizationUrl.pathname.startsWith("/connection/pat-bindings/")
						)
							throw new ConnectionInstallationErrorV1("invalid_input");
						callbackStateHash = input.callbackStateHash;
					} else {
						const state = parseAuthorizationRedirect(
							input.authorizationUrl,
							configuration,
							input.authorizationExpiresAt,
						);
						if (input.callbackStateHash)
							throw new ConnectionInstallationErrorV1("invalid_input");
						callbackStateHash = createHash("sha256")
							.update(state)
							.digest("hex");
					}
					if (
						input.authorizationExpiresAt >
						new Date(command.expires_at as string).getTime()
					)
						throw new ConnectionInstallationErrorV1("invalid_input");
					const callback = {
						stateHash: callbackStateHash,
						runtimeOrigin: configuration.runtimeOrigin,
						expiresAt: input.authorizationExpiresAt,
						status: "pending" as const,
					};
					await tx.execute(sql`
						update platform.connection_installation_authorizations
						set binding=jsonb_set(
							jsonb_set(binding, '{authorizationUrl}', to_jsonb(${input.authorizationUrl}::text), true),
							'{callback}', ${JSON.stringify(callback)}::jsonb, true
						), revision=revision+1, updated_at=clock_timestamp()
						where id=${command.authorization_id}
					`);
				}
				return status.length;
			});
			return result === 1;
		} catch {
			throw new ConnectionInstallationErrorV1("unavailable");
		}
	}
}
