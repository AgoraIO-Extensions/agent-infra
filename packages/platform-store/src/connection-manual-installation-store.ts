import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	ConnectionInstallationAuthorizationV1Schema,
	type ConnectionInstallCommandResponseV1,
	ConnectionInstallCommandResponseV1Schema,
	type ConnectionInstallReadbackRequestV1,
	ConnectionInstallReadbackRequestV1Schema,
	type ConnectionManualConfirmCandidateV1,
	ConnectionManualConfirmCandidateV1Schema,
	type ConnectionManualInstallDescriptorV1,
	ConnectionManualInstallDescriptorV1Schema,
	type ConnectionRegistrationReceiptV1,
	ConnectionRegistrationReceiptV1Schema,
	type ConnectionRegistrationTemplateV1,
	ConnectionRegistrationTemplateV1Schema,
	PaseoStdioCandidateIdentityV1Schema,
	type RuntimeOAuthConfigurationV1,
	RuntimeOAuthConfigurationV1Schema,
	type RuntimeOAuthResponseV1,
	RuntimeOAuthResponseV1Schema,
} from "@agent-infra/contracts/runtime";
import {
	connectionInstallConfigurationDigestV1,
	connectionManualConfirmCandidateDigestV1,
	connectionManualInstallConfigurationV1,
	connectionManualInstallDescriptorDigestV1,
	connectionManualInstallDescriptorV1,
	connectionRegistrationKeyHashV1,
	connectionRegistrationReceiptDigestV1,
	connectionRegistrationTemplateDigestV1,
	matchConnectionRegistrationReceiptV1,
	verifyConnectionRegistrationTemplateV1,
} from "@agent-infra/contracts/runtime/connection-install-node";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import { validateRuntimeModelProjectionV4 } from "@agent-infra/model-catalog";
import {
	ConnectionInstallationErrorV1,
	type ConnectionManualInstallationCurrentV1,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { parseConnectionInstallationAuthorizationRedirectV1 } from "./connection-installation.js";
import {
	type ConnectionManualInstallationClaimV1,
	type ConnectionManualInstallationPolicyInputV1,
	type ConnectionManualInstallationPolicyV1,
	captureConnectionManualInstallationPolicyV1,
	connectionManualCurrentAllowedV1,
	lockConnectionManualAssociationForInstallationV1,
	manualTemplateMatchesCurrentV1,
	readConnectionManualInstallationFactsV1,
	readLockedManualConsumers,
} from "./connection-manual-installations.js";
import {
	closeConnectionExceptionInstallationsV1,
	connectionEmployeePinAllowsInstallationSql,
	connectionManualExceptionLiveV1,
	connectionPrincipalPinDeadlineSql,
	connectionPrincipalPinPermitsSql,
	insertConnectionPrincipalPinAuditV1,
	lockEmployeeConnectionPins,
	recordConnectionInstallationExpiryV1,
	sweepConnectionPrincipalPinRulesV1,
} from "./connection-principal-pin-rules.js";
import { exactPayload } from "./conversation-dispatch-validation.js";
import postgres from "./observed-postgres.js";
import { paseoStdioSessionBindingMatchesV1 } from "./preview-candidate-admission.js";

type Transaction = Parameters<
	Parameters<ReturnType<typeof drizzle>["transaction"]>[0]
>[0];
type Row = Record<string, unknown>;
type ManualCommand = ConnectionManualInstallationClaimV1["command"]["command"];
type DispatchReceiver = NonNullable<
	ConnectionManualInstallationClaimV1["receiver"]
>;

const manualCommands: readonly ManualCommand[] = [
	"prepare",
	"status",
	"revoke",
	"begin",
	"begin_status",
	"confirm",
];
/** §13.5.6 exception confirm phase commands; each is a row of the original confirm. */
type ConfirmPhaseCommand = "confirm_binding_readback" | "confirm_exchange";
/** Two bounded network hops (supply, then one Connection request) per attempt. */
const attemptLifetime = sql`interval '60 seconds'`;
/**
 * One unsupplied-prepare recovery pass reads at most one page and starts no new
 * candidate after its deadline or on cancellation. Each candidate is a single
 * transaction under the lock and statement timeouts; the rest of the backlog
 * keeps its eligibility and the next tick continues after the last handled id.
 */
const unsuppliedPassBudget = 32;
const unsuppliedPassMs = 2_000;

function unavailable(): never {
	throw new ConnectionInstallationErrorV1("unavailable");
}

function sha256(value: string) {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function candidateDecisionLive(validUntil: number | undefined) {
	return validUntil === undefined
		? sql`true`
		: sql`clock_timestamp() < to_timestamp(${validUntil}::double precision / 1000)`;
}

/** Candidate origin comes from the allocation and its frozen original prepare, not today's Agent default. */
async function readDispatchReceiver(
	tx: Transaction,
	current: ConnectionManualInstallationCurrentV1,
): Promise<DispatchReceiver> {
	const { reference, preparation } = current;
	const [source] = await tx.execute<{
		policy: {
			namespace?: string;
			configurationRevision?: number;
			workloadRevision?: number;
			imageDigest?: string;
		} | null;
		pod_in_p3: boolean | null;
		candidate_marked: boolean;
		audits: {
			agentId: string;
			actorId: string;
			details: {
				sandboxId?: string;
				sessionGeneration?: number;
				paseoStdioCandidate?: unknown;
			} | null;
		}[];
		prepares: {
			status: string;
			payload: {
				schemaVersion?: number;
				conversationId?: string;
				sessionGeneration?: number;
				deployment?: unknown;
				modelProjection?: unknown;
			} | null;
		}[];
	}>(sql`
		select s.resource_policy as policy,
			s.resource_observation->'resources' @> jsonb_build_array(jsonb_build_object(
				'kind','Pod','namespace','agent-infra-preview-p3','uid',${preparation.podUid}::text)) as pod_in_p3,
			(exists (select 1 from platform.conversation_audit_events a
				where a.conversation_id=s.conversation_id and a.action='conversation.sandbox.allocated'
					and a.details ? 'paseoStdioCandidate')
			or exists (select 1 from platform.outbox_items o
				where o.scope_type='conversation' and o.scope_id=s.conversation_id
					and o.operation='conversation.sandbox.reconcile.v1'
					and (o.payload #> '{modelProjection,standardTemplateBinding,paseoStdioCandidate}' is not null
						or o.payload #> '{lifecycle,source,modelProjection,standardTemplateBinding,paseoStdioCandidate}' is not null))) as candidate_marked,
			array(select jsonb_build_object('agentId',a.agent_id,'actorId',a.actor_id,'details',a.details)
				from platform.conversation_audit_events a
				where a.conversation_id=s.conversation_id and a.action='conversation.sandbox.allocated'
					and (a.details->>'sandboxId'=s.sandbox_id or a.details->'sessionGeneration'=to_jsonb(s.session_generation))
				limit 2) as audits,
			array(select jsonb_build_object('status',o.status,'payload',o.payload)
				from platform.outbox_items o where o.scope_type='conversation' and o.scope_id=s.conversation_id
					and o.operation='conversation.sandbox.reconcile.v1'
					and o.payload->'sessionGeneration'=to_jsonb(s.session_generation)
				limit 2) as prepares
		from platform.session_sandbox_allocations s
		where s.sandbox_id=${preparation.sandboxId} and s.conversation_id=${reference.conversationId}
			and s.actor_id=${current.user.userId} and s.agent_id=${reference.agentId}
			and s.session_generation=${reference.sessionGeneration}
	`);
	if (!source) return { kind: "denied" };
	// Leave other installations on their historical path. A p3 Worker must
	// still distinguish another slot's candidate from an ordinary receiver.
	if (
		source.policy?.namespace !== "agent-infra-preview-p3" &&
		!source.pod_in_p3
	)
		return { kind: source.candidate_marked ? "other-candidate" : "legacy" };
	const [prepare] = source.prepares;
	const payload = prepare?.payload;
	const policy = source.policy;
	if (
		!policy ||
		source.prepares.length !== 1 ||
		prepare?.status !== "succeeded" ||
		payload?.schemaVersion !== 1 ||
		payload.conversationId !== reference.conversationId ||
		payload.sessionGeneration !== reference.sessionGeneration
	)
		return { kind: "denied" };
	try {
		const deployment = validateAgentWorkloadDesiredV1(payload.deployment);
		const projection = validateRuntimeModelProjectionV4(
			payload.modelProjection,
		);
		const binding = projection.standardTemplateBinding;
		if (
			deployment.agentId !== reference.agentId ||
			deployment.desiredState !== "running" ||
			deployment.runtimeManifest.interactionMode !== "platform-adapter" ||
			deployment.configRevision !== policy.configurationRevision ||
			deployment.workloadRevision !== policy.workloadRevision ||
			deployment.imageDigest !== policy.imageDigest ||
			projection.agentId !== reference.agentId ||
			projection.configurationRevision !== policy.configurationRevision ||
			binding.imageDigest !== policy.imageDigest
		)
			return { kind: "denied" };
		const [audit] = source.audits;
		const originalAuditMatches =
			source.audits.length === 1 &&
			audit?.agentId === reference.agentId &&
			audit.actorId === current.user.userId &&
			audit.details?.sandboxId === preparation.sandboxId &&
			audit.details.sessionGeneration === reference.sessionGeneration;
		if (
			!binding.paseoStdioCandidate &&
			(!source.candidate_marked ||
				(originalAuditMatches &&
					audit?.details &&
					!Object.hasOwn(audit.details, "paseoStdioCandidate"))) &&
			!binding.claudePaseoScope &&
			!(binding.driver === "claude" && binding.transport === "paseo-sdk-pod")
		)
			return { kind: "ordinary" };
		const candidate = PaseoStdioCandidateIdentityV1Schema.safeParse(
			audit?.details?.paseoStdioCandidate,
		);
		if (
			!originalAuditMatches ||
			policy.namespace !== "agent-infra-preview-p3" ||
			source.pod_in_p3 !== true ||
			!candidate.success ||
			!candidate.data.sourceCommit ||
			!paseoStdioSessionBindingMatchesV1(candidate.data, projection)
		)
			return { kind: "denied" };
		return {
			kind: "p3-stdio",
			candidate: candidate.data,
			templateBinding: binding,
			runtimeRevision: deployment.configRevision,
		};
	} catch {
		return { kind: "denied" };
	}
}

/** §13.5.6 final Session predicate; the installation command has its own CAS/lease. */
function installationSessionHolds(
	reference: {
		readonly agentId: string;
		readonly conversationId: string;
		readonly executionId: string;
		readonly sessionGeneration: number;
	},
	claim: { readonly owner: string; readonly fence: number },
	target: { readonly sandboxId: string; readonly podUid: string },
) {
	return sql`exists(select 1 from platform.conversation_executions e
 join platform.conversations c on c.id=e.conversation_id and c.agent_id=e.agent_id
   and c.actor_id=e.actor_id and c.principal_type=e.principal_type and c.channel_id=e.channel_id
   and c.session_generation=e.session_generation
 join platform.session_sandbox_allocations s on s.sandbox_id=e.sandbox_id
   and s.conversation_id=c.id and s.agent_id=c.agent_id and s.actor_id=c.actor_id
   and s.principal_type=c.principal_type and s.channel_id=c.channel_id and s.session_generation=c.session_generation
 join platform.task_authorization_records t on t.execution_id=e.execution_id and t.revoked_at is null
 join platform.agents a on a.id=e.agent_id and a.authorization_revision=e.authorization_revision
 join platform.agent_applications app on app.agent_id=a.id
 where e.execution_id=${reference.executionId} and e.conversation_id=${reference.conversationId}
   and e.agent_id=${reference.agentId} and e.session_generation=${reference.sessionGeneration}
   and e.principal_type='user' and e.channel_id='web'
   and coalesce(e.accepted_original_host_session_ref,e.original_submit_host_session_ref)=c.host_session_ref and c.host_session_ref=${claim.owner}
   and s.resource_fence=${claim.fence} and s.desired_state='running' and s.status='ready'
   and s.sandbox_id=${target.sandboxId} and s.workspace_scope=s.sandbox_id
   and s.resource_observation->>'status'='ready'
   and (select count(*) from jsonb_array_elements(s.resource_observation->'resources') r where r->>'kind'='Pod')=1
   and exists(select 1 from jsonb_array_elements(s.resource_observation->'resources') r
     where r->>'kind'='Pod' and r->>'uid'=${target.podUid} and r->>'name'=s.resource_name)
   and app.desired_state='running' and app.status='available'
   and not exists(select 1 from platform.platform_user_disables where user_id=e.actor_id)
   and not exists(select 1 from platform.conversation_generation_tombstones where execution_id=e.execution_id and status='pending')
 )`;
}

/** The fixed template's Session binding, or a predicate that never holds. */
export function templateSessionHolds(template: unknown) {
	if (!template) return sql`false`;
	const fixed = ConnectionRegistrationTemplateV1Schema.parse(template);
	return installationSessionHolds(fixed.reference, fixed.claim, fixed.target);
}

/** SQL predicate for when a manual command may be claimed, by its kind. */
export const connectionManualCommandEligibleSql = sql`(
	(c.command = 'prepare' and a.status = 'preparing' and m.registration_state = 'pending' and m.supply_state in ('pending','confirmed'))
	or (c.command = 'status' and a.status = 'preparing' and ((m.registration_state = 'unknown' and m.supply_state = 'confirmed')
		or (m.registration_state = 'pending' and m.supply_state = 'unknown')))
	or (c.command = 'begin' and a.status in ('awaiting_confirmation','confirmed') and m.registration_state = 'registered' and m.supply_state = 'confirmed')
	or (c.command = 'begin_status' and a.status in ('awaiting_confirmation','confirmed') and m.registration_state = 'registered' and m.supply_state = 'confirmed')
	or (c.command = 'revoke' and m.revoke_state = 'pending' and m.supply_state = 'confirmed')
	or (c.command = 'confirm' and a.status = 'confirmed' and m.registration_state = 'registered'
		and m.supply_state = 'confirmed' and m.revoke_state = 'not_required' and m.descriptor_digest is not null)
) and (c.command = 'revoke' or a.expires_at > clock_timestamp())`;

/**
 * Worker-side Store port of the first manual Owner EP-1060 install (§13.5.5–
 * §13.5.7). Every transition is a CAS on the original authorization, manual
 * row and command attempt; nothing here holds or returns credential bytes
 * except the original application ciphertext handed to the Worker keyring.
 */
export class PostgresConnectionManualInstallationStoreV1 {
	readonly #client: ReturnType<typeof postgres>;
	readonly #database: ReturnType<typeof drizzle>;
	readonly #directory: TaskUserDirectoryV1;
	readonly #policy: ConnectionManualInstallationPolicyV1;
	/** Last unsupplied prepare a recovery pass handled; the next pass continues after it. */
	#unsuppliedAfter = "";

	constructor(options: {
		readonly databaseUrl: string;
		readonly directory: TaskUserDirectoryV1;
		readonly policy: ConnectionManualInstallationPolicyInputV1;
	}) {
		this.#policy = captureConnectionManualInstallationPolicyV1(options.policy);
		this.#directory = options.directory;
		this.#client = postgres(options.databaseUrl, { max: 4 });
		this.#database = drizzle(this.#client);
	}

	async #transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
		try {
			return await this.#database.transaction(
				async (tx) => {
					await tx.execute(sql`set local lock_timeout = '5s'`);
					await tx.execute(sql`set local statement_timeout = '15s'`);
					return work(tx);
				},
				{ isolationLevel: "read committed" },
			);
		} catch (error) {
			if (error instanceof ConnectionInstallationErrorV1) throw error;
			unavailable();
		}
	}

	async #lockInstallation(
		tx: Transaction,
		authorizationId: string,
		lock: "update" | "share" = "update",
	): Promise<(Row & { associationLocked: boolean }) | undefined> {
		const associationLocked =
			await lockConnectionManualAssociationForInstallationV1(
				tx,
				authorizationId,
			);
		await tx.execute(sql`select id from platform.connection_installation_authorizations
			where id=${authorizationId} ${lock === "update" ? sql`for update` : sql`for share`}`);
		const row = await this.#row(tx, authorizationId, lock);
		return row ? { ...row, associationLocked } : undefined;
	}

	async #facts(tx: Transaction, userId: string, executionId: string) {
		const current = await readConnectionManualInstallationFactsV1(
			tx,
			this.#directory,
			userId,
			executionId,
		);
		return connectionManualCurrentAllowedV1(current, userId) ? current : null;
	}

	/**
	 * A prepare claimed but expired before fixSupply committed sent nothing: no
	 * template, supply attempt or ciphertext exists, and registration needs a
	 * confirmed supply. Each such prepare, across Executions, either reopens for
	 * the same installation or, when its authorization or association no longer
	 * holds, closes as unknown with its original key. The locks follow
	 * association → authorization → installation → command. A pass is bounded
	 * (see `unsuppliedPassBudget`); the blind sweep below never touches these
	 * rows, so whatever a pass leaves stays eligible for the next one.
	 */
	async #reopenUnsuppliedPrepares(signal?: AbortSignal) {
		const deadline = performance.now() + unsuppliedPassMs;
		const read = (after: string, upTo: string | null, limit: number) =>
			this.#transaction((tx) =>
				tx.execute(sql`
				select c.id, c.authorization_id from platform.connection_installation_commands c
				join platform.connection_manual_installations m on m.authorization_id=c.authorization_id
				where c.command='prepare' and c.status='pending' and c.attempt_id is not null
					and c.attempt_expires_at <= clock_timestamp() and c.delivery_digest is null
					and m.template is null and m.supply_attempt_id is null
					and m.supply_state='pending' and m.registration_state='pending'
					and c.id > ${after} and (${upTo === null} or c.id <= ${upTo ?? ""})
				order by c.id limit ${limit}
			`),
			);
		// Continue after the previous pass, then wrap to the ids before it.
		const cursor = this.#unsuppliedAfter;
		const page = [...(await read(cursor, null, unsuppliedPassBudget))];
		if (page.length < unsuppliedPassBudget && cursor !== "")
			page.push(
				...(await read("", cursor, unsuppliedPassBudget - page.length)),
			);
		for (const candidate of page) {
			if (signal?.aborted || performance.now() >= deadline) return;
			this.#unsuppliedAfter = candidate.id as string;
			try {
				await this.#settleUnsuppliedPrepare(
					candidate.id as string,
					candidate.authorization_id as string,
				);
			} catch {
				// A failed candidate keeps its eligibility; a later pass retries it.
			}
		}
		// Every candidate fit in this pass; the next one starts from the beginning.
		if (page.length < unsuppliedPassBudget) this.#unsuppliedAfter = "";
	}

	async #settleUnsuppliedPrepare(commandId: string, authorizationId: string) {
		await this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, authorizationId);
			if (!row) return;
			const reopened = row.associationLocked
				? await tx.execute(sql`
					update platform.connection_installation_commands c
					set status='pending', attempt_id=null, attempt_owner=null, attempt_expires_at=null,
						updated_at=clock_timestamp()
					from platform.connection_manual_installations m, platform.connection_installation_authorizations a
					where c.id=${commandId} and c.command='prepare' and c.status='pending'
						and c.attempt_id is not null and c.attempt_expires_at <= clock_timestamp()
						and c.delivery_digest is null
						and m.authorization_id=c.authorization_id and a.id=c.authorization_id
						and a.status='preparing' and a.expires_at > clock_timestamp()
						and m.template is null and m.supply_attempt_id is null
						and m.supply_state='pending' and m.registration_state='pending'
					returning c.id
				`)
				: [];
			if (reopened.length === 1) return;
			await tx.execute(sql`
				update platform.connection_installation_commands set status='unknown', updated_at=clock_timestamp()
				where id=${commandId} and command='prepare' and status='pending'
					and attempt_id is not null and attempt_expires_at <= clock_timestamp()
			`);
		});
	}

	/**
	 * Close expired authorizations. For a fresh reauthorization, the prepare
	 * delivery commit distinguishes remote registration from Host-only supply.
	 * A lost supply remains unknown even if registration is known to be unsent.
	 */
	async #expireManualInstallations() {
		await this.#transaction(async (tx) => {
			const expiredPreparations = await tx.execute(sql`
				select a.id
				from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				where a.status='preparing' and a.expires_at <= clock_timestamp()
					and ((m.reauthorization is null and m.registration_state='pending' and m.supply_state='unknown')
						or (m.reauthorization is not null and (m.registration_state='failed'
							or (m.registration_state='pending' and not exists (
								select 1 from platform.connection_installation_commands c
								where c.authorization_id=a.id and c.command='prepare'
									and (c.delivery_digest is not null or c.status in ('sending','completed')))))))
				order by a.id limit 64
				for update of a, m skip locked
			`);
			for (const { id } of expiredPreparations) {
				const authorizationId = id as string;
				await tx.execute(sql`
					update platform.connection_installation_authorizations
					set status='expired', revision=revision+1, updated_at=clock_timestamp()
					where id=${authorizationId} and status='preparing' and expires_at <= clock_timestamp()
				`);
				await tx.execute(sql`
					update platform.connection_manual_installations
					set registration_state=case when registration_state='failed' then 'failed'
							when reauthorization is null then 'unknown' else 'closed' end,
						supply_state=case when supply_state='sending' then 'unknown' else supply_state end,
						revision=revision+1, updated_at=clock_timestamp()
					where authorization_id=${authorizationId}
				`);
				await tx.execute(sql`
					update platform.connection_installation_commands
					set status='rejected', updated_at=clock_timestamp()
					where authorization_id=${authorizationId} and status='pending' and attempt_id is null
						and command <> 'revoke'
				`);
				await recordConnectionInstallationExpiryV1(tx, authorizationId);
			}
			await closeConnectionExceptionInstallationsV1(tx, {
				reason: "authorization-expired",
				terminalStatus: "expired",
			});
		});
	}

	/** Expired attempts become unknown, including the registration they were sending. */
	async #sweep(signal?: AbortSignal) {
		// §13.5.1 exception items 4 and 8: deadlines, expiry and pending releases.
		await this.#expireManualInstallations();
		await this.#transaction((tx) =>
			sweepConnectionPrincipalPinRulesV1(tx, this.#policy),
		);
		if (signal?.aborted) return;
		await this.#reopenUnsuppliedPrepares(signal);
		if (signal?.aborted) return;
		await this.#transaction((tx) =>
			tx.execute(sql`
			update platform.connection_installation_commands c set status='unknown', updated_at=clock_timestamp()
			where (c.status='sending' or (c.status='pending' and c.command='prepare' and c.attempt_id is not null
					and not exists (select 1 from platform.connection_manual_installations unsupplied
						where unsupplied.authorization_id=c.authorization_id and unsupplied.template is null
							and unsupplied.supply_attempt_id is null and unsupplied.supply_state='pending'
							and unsupplied.registration_state='pending')))
				and c.attempt_expires_at is not null and c.attempt_expires_at <= clock_timestamp()
				and c.authorization_id in (select authorization_id from platform.connection_manual_installations)
		`),
		);
		await this.#transaction((tx) =>
			tx.execute(sql`
			update platform.connection_manual_installations m
			set registration_state = case when m.registration_state = 'sending' then 'unknown' else m.registration_state end,
				supply_state = case when m.registration_state = 'pending' then 'unknown' else m.supply_state end,
				revision = m.revision + 1, updated_at = clock_timestamp()
			where (m.registration_state = 'sending' or m.supply_state = 'sending'
				or (m.registration_state = 'pending' and m.supply_state = 'confirmed'
					and exists (select 1 from platform.connection_installation_commands original
						where original.authorization_id=m.authorization_id and original.command='prepare'
							and original.status='unknown' and original.delivery_digest is null)))
				and not exists (select 1 from platform.connection_installation_commands c
					where c.authorization_id = m.authorization_id and c.attempt_id is not null
						and (c.status = 'sending' or (c.command='prepare' and c.status='pending'))
						and c.command in ('prepare','status'))
		`),
		);
		await this.#transaction((tx) =>
			tx.execute(sql`
			update platform.connection_manual_installations m set revoke_state='unknown', revision=m.revision+1, updated_at=clock_timestamp()
			where m.revoke_state='sending' and not exists (select 1 from platform.connection_installation_commands c
				where c.authorization_id = m.authorization_id and c.command='revoke' and c.status='sending')
		`),
		);
		if (signal?.aborted) return;
		await this.#closeStrandedConfirms();
	}

	/**
	 * §13.5.6 (#4309 S2, #4312 S1): a logical confirm that ended unknown after
	 * phase 1 committed its pin, without a permit, is closed at once and its
	 * original key queued for revocation at Connection, whether its `exchange`
	 * never opened, completed or stayed unknown. Only the original attempt drives
	 * the phases, so nothing is resent or re-granted; the pin stays (exception
	 * item 6). Closing at once, not when the installation Session binding ends, is what lets
	 * the revoke still reach Connection: every install command, the revoke
	 * included, runs only under that installation Session binding.
	 */
	async #closeStrandedConfirms() {
		await this.#transaction(async (tx) => {
			const stranded = await tx.execute(sql`
				select a.id from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				join platform.connection_installation_commands c on c.authorization_id=a.id
					and c.command='confirm' and c.status='unknown'
				join platform.connection_installation_commands b on b.authorization_id=a.id
					and b.command='confirm_binding_readback' and b.status='completed'
					and b.idempotency_key='confirm-phase:' || c.id || ':confirm_binding_readback'
				where a.status='confirmed' and m.revoke_state='not_required'
					-- Defensive: commitPermit completes the confirm in the same CAS, so
					-- a permitted installation never reaches here with an unknown confirm.
					and not exists (select 1 from platform.connection_manual_install_permits t
						where t.authorization_id=a.id)
				order by a.id
				limit 32
				for update of a, m
			`);
			for (const { id } of stranded)
				await this.#closeForOriginalKeyRevoke(
					tx,
					id as string,
					"confirm-stranded",
				);
		});
	}

	/**
	 * Pending manual commands of live Sessions. The
	 * expiry sweep before the listing is one bounded recovery pass; a cancelled
	 * signal yields before or after it without listing.
	 */
	async listPending(
		limit: number,
		executionIds: readonly string[],
		signal?: AbortSignal,
	): Promise<
		readonly {
			readonly commandId: string;
			readonly command: ManualCommand;
			readonly authorizationId: string;
			readonly executionId: string;
		}[]
	> {
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 256 ||
			signal?.aborted
		)
			return [];
		await this.#sweep(signal);
		if (signal?.aborted) return [];
		const rows = await this.#transaction(async (tx) => {
			return tx.execute(sql`
				select c.id, c.command, c.authorization_id, a.execution_id
				from platform.connection_installation_commands c
				join platform.connection_installation_authorizations a on a.id = c.authorization_id
				join platform.connection_manual_installations m on m.authorization_id = a.id
				where c.status = 'pending' and c.attempt_id is null and ${connectionManualCommandEligibleSql}
					and ${
						executionIds.length === 0
							? sql`true`
							: sql`a.execution_id in (${sql.join(
									executionIds.map((id) => sql`${id}`),
									sql`, `,
								)})`
					}
					and not exists (select 1 from platform.connection_installation_commands prior
						where prior.authorization_id = c.authorization_id and prior.created_at < c.created_at
							and prior.status in ('pending','sending'))
				order by c.created_at, c.id limit ${limit}
			`);
		});
		return rows.map((row) => ({
			commandId: row.id as string,
			command: row.command as ManualCommand,
			authorizationId: row.authorization_id as string,
			executionId: row.execution_id as string,
		}));
	}

	async #row(
		tx: Transaction,
		authorizationId: string,
		lock: "update" | "share",
	) {
		const rows =
			lock === "update"
				? await tx.execute(sql`
					select a.id, a.user_id, a.confirmation_revision, a.binding, a.status, a.expires_at,
						a.execution_id, m.template, m.template_digest, m.registration_key, m.registration_key_hash,
						m.supply_attempt_id, m.supply_state, m.registration_state, m.receipt, m.configuration,
						m.revoke_state, m.consumer_id, m.agent_id, m.association_revision, m.connection_agent_id,
						m.descriptor, m.descriptor_digest, m.preparation, m.reauthorization,
						a.expires_at > clock_timestamp() as live
					from platform.connection_installation_authorizations a
					join platform.connection_manual_installations m on m.authorization_id = a.id
					where a.id = ${authorizationId}
					for update of a, m`)
				: await tx.execute(sql`
					select a.id, a.user_id, a.confirmation_revision, a.binding, a.status, a.expires_at,
						a.execution_id, m.template, m.template_digest, m.registration_key, m.registration_key_hash,
						m.supply_attempt_id, m.supply_state, m.registration_state, m.receipt, m.configuration,
						m.revoke_state, m.consumer_id, m.agent_id, m.association_revision, m.connection_agent_id,
						m.descriptor, m.descriptor_digest, m.preparation, m.reauthorization,
						a.expires_at > clock_timestamp() as live
					from platform.connection_installation_authorizations a
					join platform.connection_manual_installations m on m.authorization_id = a.id
					where a.id = ${authorizationId}
					for share of a, m`);
		return rows[0];
	}

	#authorization(
		row: Row,
	): ConnectionManualInstallationClaimV1["authorization"] {
		const binding = row.binding as {
			principal: { kind: "user"; id: string };
			reference: ConnectionManualInstallationClaimV1["authorization"]["reference"];
		};
		return {
			authorizationId: row.id as string,
			confirmationRevision: row.confirmation_revision as string,
			principal: { kind: "user", id: binding.principal.id },
			reference: structuredClone(binding.reference),
			expiresAt: new Date(row.expires_at as string).getTime(),
		};
	}

	#installation(row: Row): ConnectionManualInstallationClaimV1["installation"] {
		return {
			...(row.template
				? {
						template: ConnectionRegistrationTemplateV1Schema.parse(
							row.template,
						),
					}
				: {}),
			...(row.registration_key
				? { registrationKey: row.registration_key as string }
				: {}),
			...(row.supply_attempt_id
				? { supplyAttemptId: row.supply_attempt_id as string }
				: {}),
			supplyState: row.supply_state as string,
			registrationState: row.registration_state as string,
			...(row.receipt
				? { receipt: ConnectionRegistrationReceiptV1Schema.parse(row.receipt) }
				: {}),
			...(row.configuration
				? {
						configuration: RuntimeOAuthConfigurationV1Schema.parse(
							row.configuration,
						),
					}
				: {}),
			revokeState: row.revoke_state as string,
		};
	}

	/**
	 * Commits `sending` for one command attempt of the claim holder. A command
	 * whose installation Session binding, Execution, Sandbox, Pod or association changed is
	 * rejected here (nothing was sent) and never moves to another claim.
	 */
	async claim(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
	}): Promise<ConnectionManualInstallationClaimV1 | null> {
		return this.#transaction(async (tx) => {
			const [command] = await tx.execute(sql`
				select c.id, c.command, c.authorization_id from platform.connection_installation_commands c
				where c.id = ${input.commandId} and c.status = 'pending' and c.attempt_id is null
			`);
			if (
				!command ||
				!manualCommands.includes(command.command as ManualCommand)
			)
				return null;
			const row = await this.#lockInstallation(
				tx,
				command.authorization_id as string,
			);
			if (!row) return null;
			const authorization = this.#authorization(row);
			const current = row.associationLocked
				? await this.#facts(
						tx,
						authorization.principal.id,
						authorization.reference.executionId,
					)
				: null;
			if (
				!current ||
				!isDeepStrictEqual(row.preparation, current.preparation) ||
				row.live !== true ||
				!isDeepStrictEqual(current.reference, authorization.reference) ||
				String(row.association_revision) !==
					String(current.preparation.association.revision) ||
				row.connection_agent_id !==
					current.preparation.association.connectionAgentId ||
				(row.template &&
					!manualTemplateMatchesCurrentV1(
						this.#policy,
						ConnectionRegistrationTemplateV1Schema.parse(row.template),
						authorization,
						current,
						row.registration_key_hash as string,
					))
			) {
				// The installation Session binding or Host binding no longer holds: nothing is sent.
				return this.#claimLost(tx, input.commandId, command.command as string);
			}
			const updated = await tx.execute(sql`
				update platform.connection_installation_commands c
				set status=case when c.command='prepare' then 'pending' else 'sending' end, attempt_id=${input.attemptId}, attempt_owner=${input.attemptOwner},
					attempt_expires_at=clock_timestamp() + ${attemptLifetime}, delivery_digest=null,
					updated_at=clock_timestamp()
				from platform.connection_installation_authorizations a, platform.connection_manual_installations m
				where c.id=${input.commandId} and c.status='pending' and c.attempt_id is null
					and a.id=c.authorization_id and m.authorization_id=a.id and ${connectionManualCommandEligibleSql}
					and ${installationSessionHolds(current.reference, current.claim, current.preparation)}
					and not exists (select 1 from platform.connection_installation_commands prior
						where prior.authorization_id = c.authorization_id and prior.created_at < c.created_at
							and prior.status in ('pending','sending'))
				returning c.id
			`);
			if (updated.length !== 1) {
				// A claim lost during the directory read is final for its fence.
				const [held] = await tx.execute(
					sql`select ${installationSessionHolds(current.reference, current.claim, current.preparation)} as held`,
				);
				if (held?.held !== true)
					return this.#claimLost(
						tx,
						input.commandId,
						command.command as string,
					);
				return null;
			}
			if (command.command === "revoke")
				await tx.execute(sql`
					update platform.connection_manual_installations set revoke_state='sending', revision=revision+1,
						updated_at=clock_timestamp() where authorization_id=${authorization.authorizationId}
				`);
			const receiver =
				command.command === "prepare" ||
				command.command === "begin" ||
				command.command === "confirm"
					? await readDispatchReceiver(tx, current)
					: undefined;
			return {
				command: {
					commandId: input.commandId,
					command: command.command as ManualCommand,
					attemptId: input.attemptId,
					attemptOwner: input.attemptOwner,
				},
				authorization,
				current,
				...(receiver && { receiver }),
				installation: this.#installation(row),
			};
		});
	}

	/** An admission denial has no Host request to reconcile. Seal only this undelivered attempt. */
	async rejectUndelivered(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly command: "begin" | "confirm";
	}) {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			const command =
				row && (await this.#sending(tx, input, input.command, false, true));
			if (command?.delivery_digest === null)
				await this.#finishCommand(tx, input.commandId, "rejected");
		});
	}

	/**
	 * A command whose installation Session binding or binding no longer holds sends nothing.
	 * A pending compensation revoke keeps its original key and receipt as
	 * unknown for the Connection owner instead of a rejected command beside a
	 * still-pending installation.
	 */
	async #claimLost(tx: Transaction, commandId: string, command: string) {
		if (command === "revoke") {
			const [lost] = await tx.execute(sql`
				update platform.connection_installation_commands set status='unknown', updated_at=clock_timestamp()
				where id=${commandId} and status='pending' and attempt_id is null
				returning authorization_id
			`);
			if (lost)
				await tx.execute(sql`
					update platform.connection_manual_installations set revoke_state='unknown', revision=revision+1,
						updated_at=clock_timestamp()
					where authorization_id=${lost.authorization_id as string} and revoke_state='pending'
				`);
			return null;
		}
		await tx.execute(sql`
			update platform.connection_installation_commands set status='rejected', updated_at=clock_timestamp()
			where id=${commandId} and status='pending'
		`);
		return null;
	}

	async #sending(
		tx: Transaction,
		input: {
			commandId: string;
			attemptId: string;
			attemptOwner: string;
			authorizationId: string;
		},
		command: ManualCommand | ConfirmPhaseCommand,
		allowReservedPrepare = false,
		includeExpired = false,
	) {
		const [row] = await tx.execute(sql`
			select id, authorization_id, delivery_digest, attempt_expires_at > clock_timestamp() as live
			from platform.connection_installation_commands
			where id=${input.commandId} and command=${command} and authorization_id=${input.authorizationId}
				and (status='sending' or (${allowReservedPrepare} and command='prepare' and status='pending'))
				and attempt_id=${input.attemptId} and attempt_owner=${input.attemptOwner}
			for update
		`);
		return row && (includeExpired || row.live === true) ? row : undefined;
	}

	#installationPinAllows() {
		return sql`(${connectionManualExceptionLiveV1(this.#policy)}
			and ${connectionEmployeePinAllowsInstallationSql(sql`a.user_id`, sql`m.reauthorization`, this.#policy)})`;
	}

	/** Recheck the DB clock and original Session after any audit/lock wait, before delivery. */
	async #deliveryCurrent(
		tx: Transaction,
		input: {
			authorizationId: string;
			commandId: string;
			attemptId: string;
			attemptOwner: string;
		},
		template: ConnectionRegistrationTemplateV1,
	) {
		const [row] =
			await tx.execute(sql`select exists(select 1 from platform.connection_installation_commands c
   join platform.connection_installation_authorizations a on a.id=c.authorization_id
   where c.id=${input.commandId} and a.id=${input.authorizationId}
    and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
    and c.status in ('pending','sending') and c.attempt_expires_at > clock_timestamp()
    and a.expires_at > clock_timestamp() and ${templateSessionHolds(template)}) as live`);
		return row?.live === true;
	}

	/**
	 * Fixes the template, registration key and supply attempt in the original
	 * installation transaction, then returns the association ciphertext for the
	 * Worker keyring. Ciphertext is issued only for the first delivery.
	 */
	async fixSupply(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly command:
			| "prepare"
			| "status"
			| "revoke"
			| "begin"
			| "begin_status";
		readonly template: ConnectionRegistrationTemplateV1;
		readonly registrationKey: string;
		readonly supplyAttemptId: string;
	}): Promise<{
		readonly ciphertext: unknown;
		readonly binding: {
			readonly agentId: string;
			readonly ownerId: string;
			readonly associationRevision: number;
		};
	} | null> {
		const template = ConnectionRegistrationTemplateV1Schema.parse(
			input.template,
		);
		const keyHash = connectionRegistrationKeyHashV1(input.registrationKey);
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, template.authorizationId);
			if (
				!(await this.#sending(
					tx,
					{ ...input, authorizationId: template.authorizationId },
					input.command,
					true,
				))
			)
				return null;
			if (row?.live !== true) return null;
			const authorization = this.#authorization(row);
			const current = row.associationLocked
				? await this.#facts(
						tx,
						authorization.principal.id,
						authorization.reference.executionId,
					)
				: null;
			if (
				!current ||
				!isDeepStrictEqual(row.preparation, current.preparation) ||
				!manualTemplateMatchesCurrentV1(
					this.#policy,
					template,
					authorization,
					current,
					keyHash,
				)
			)
				return null;
			const digest = connectionRegistrationTemplateDigestV1(template);
			if (
				template.expiresAt !== authorization.expiresAt ||
				input.command !== "prepare" ||
				row.template !== null ||
				row.supply_state !== "pending" ||
				row.registration_state !== "pending"
			)
				return null;
			// Recheck the attempt, authorization and installation Session binding after the directory read.
			const fixed = await tx.execute(sql`
					update platform.connection_manual_installations m
					set template=${JSON.stringify(template)}::jsonb, template_digest=${digest},
						registration_key=${input.registrationKey}, registration_key_hash=${keyHash},
						supply_attempt_id=${input.supplyAttemptId}, supply_state='sending',
						revision=m.revision+1, updated_at=clock_timestamp()
					from platform.connection_installation_commands c, platform.connection_installation_authorizations a
					where m.authorization_id=${template.authorizationId} and m.template is null
						and c.id=${input.commandId} and c.authorization_id=m.authorization_id
						and c.command='prepare' and c.status='pending' and c.attempt_id=${input.attemptId}
						and c.attempt_owner=${input.attemptOwner} and c.attempt_expires_at > clock_timestamp()
						and a.id=m.authorization_id and a.expires_at > clock_timestamp()
						and ${installationSessionHolds(template.reference, template.claim, template.target)}
					returning m.authorization_id
				`);
			if (fixed.length !== 1) return null;
			await this.#auditDelivery(
				tx,
				template.authorizationId,
				"supply",
				input.supplyAttemptId,
				`supply:${input.supplyAttemptId}`,
				"sending",
			);
			const [association] = await tx.execute(sql`
				select credential_ciphertext, owner_id, association_revision
				from platform.connection_manual_associations
				where agent_id=${current.reference.agentId}
					and association_revision=${template.association.revision}
					and connection_agent_id=${template.association.connectionAgentId}
				for share
			`);
			if (
				!association ||
				!(await this.#deliveryCurrent(
					tx,
					{ ...input, authorizationId: template.authorizationId },
					template,
				))
			)
				return null;
			return {
				ciphertext: association.credential_ciphertext,
				binding: {
					agentId: current.reference.agentId,
					ownerId: association.owner_id as string,
					associationRevision: Number(association.association_revision),
				},
			};
		});
	}

	/** Records the supply delivery outcome of the same fixed attempt only. */
	async settleSupply(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly command:
			| "prepare"
			| "status"
			| "revoke"
			| "begin"
			| "begin_status";
		readonly authorizationId: string;
		readonly supplyAttemptId: string;
		readonly outcome: "confirmed" | "unknown";
	}): Promise<boolean> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			if (!row) return false;
			if (
				input.command !== "prepare" ||
				!(await this.#sending(tx, input, "prepare", true, true))
			)
				return false;
			// The supply was already sent: a late or unbound outcome keeps the original key as unknown.
			const [updated] = await tx.execute(sql`
				update platform.connection_manual_installations m
				set supply_state = case when ${row.associationLocked}
						and c.attempt_expires_at > clock_timestamp() and a.expires_at > clock_timestamp()
						and ${templateSessionHolds(row.template)}
					then ${input.outcome} else 'unknown' end,
					revision = m.revision + 1, updated_at = clock_timestamp()
				from platform.connection_installation_commands c, platform.connection_installation_authorizations a
				where m.authorization_id=${input.authorizationId} and m.supply_attempt_id=${input.supplyAttemptId}
					and m.supply_state = 'sending' and m.registration_state = 'pending'
					and c.id=${input.commandId} and c.authorization_id=m.authorization_id and a.id=m.authorization_id
				returning m.supply_state
			`);
			if (!updated) return false;
			if (updated.supply_state === "unknown")
				await this.#finishCommand(tx, input.commandId, "unknown");
			return updated.supply_state === input.outcome;
		});
	}

	/** Reopens only a prepare that provably never entered sending. */
	async recoverSupply(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly supplyAttemptId: string;
		readonly confirmed: boolean;
	}): Promise<string | undefined> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			const status = await this.#sending(tx, input, "status", false, true);
			if (
				!status?.delivery_digest ||
				row?.live !== true ||
				row.status !== "preparing" ||
				row.registration_state !== "pending" ||
				row.supply_state !== "unknown" ||
				row.supply_attempt_id !== input.supplyAttemptId
			)
				return;
			const authorization = this.#authorization(row);
			const current = row.associationLocked
				? await this.#facts(
						tx,
						authorization.principal.id,
						authorization.reference.executionId,
					)
				: null;
			if (
				status.live !== true ||
				!input.confirmed ||
				!current ||
				!manualTemplateMatchesCurrentV1(
					this.#policy,
					ConnectionRegistrationTemplateV1Schema.parse(row.template),
					authorization,
					current,
					row.registration_key_hash as string,
				)
			) {
				await this.#finishCommand(tx, input.commandId, "unknown");
				return;
			}
			const originals = await tx.execute(sql`
				select id from platform.connection_installation_commands
				where authorization_id=${input.authorizationId} and command='prepare'
					and status='unknown' and delivery_digest is null
				for update
			`);
			const [original] = originals;
			if (originals.length !== 1 || !original) {
				await this.#finishCommand(tx, input.commandId, "unknown");
				return;
			}
			// Both commands are locked. Reopen prepare only if the original status is still live.
			const reopened = await tx.execute(sql`
				update platform.connection_installation_commands p
				set status='pending', attempt_id=null, attempt_owner=null,
					attempt_expires_at=null, updated_at=clock_timestamp()
				from platform.connection_installation_commands c
				join platform.connection_installation_authorizations a on a.id=c.authorization_id
				where p.id=${original.id as string} and p.authorization_id=a.id
					and c.id=${input.commandId} and c.status='sending'
					and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
					and c.attempt_expires_at > clock_timestamp() and a.expires_at > clock_timestamp()
					and ${templateSessionHolds(row.template)}
				returning p.id
			`);
			if (reopened.length !== 1) {
				await this.#finishCommand(tx, input.commandId, "unknown");
				return;
			}
			await tx.execute(sql`
				update platform.connection_manual_installations
				set supply_state='confirmed', revision=revision+1, updated_at=clock_timestamp()
				where authorization_id=${input.authorizationId}
			`);
			await tx.execute(sql`
				update platform.connection_installation_commands set status='completed', updated_at=clock_timestamp()
				where id=${input.commandId}
			`);
			return original.id as string;
		});
	}

	/**
	 * Persists the exact signed wire digest and, for prepare, registration
	 * `sending` before any byte is sent; the Host's readback compares it.
	 */
	async commitDelivery(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly command: ManualCommand | ConfirmPhaseCommand;
		readonly authorizationId: string;
		readonly deliveryDigest: string;
	}): Promise<boolean> {
		if (!/^[a-f0-9]{64}$/.test(input.deliveryDigest)) return false;
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			const command = await this.#sending(tx, input, input.command, true);
			if (!command || command.delivery_digest !== null) return false;
			const supplyStatus =
				input.command === "status" &&
				row?.supply_state === "unknown" &&
				row.registration_state === "pending" &&
				row.status === "preparing";
			if (row?.supply_state !== "confirmed" && !supplyStatus) return false;
			if (
				input.command === "prepare" &&
				(row.registration_state !== "pending" || row.status !== "preparing")
			)
				return false;
			if (!row.associationLocked) return false;
			if (input.command !== "revoke")
				await lockEmployeeConnectionPins(tx, row.user_id as string);
			// Commit point: attempt, authorization (revoke uses its own attempt) and installation Session binding.
			const committed = await tx.execute(sql`
				update platform.connection_installation_commands c set status='sending', delivery_digest=${input.deliveryDigest},
					updated_at=clock_timestamp()
				from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				where c.id=${input.commandId} and c.delivery_digest is null
					and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
					and c.attempt_expires_at > clock_timestamp()
					and a.id=c.authorization_id and (c.command='revoke' or a.expires_at > clock_timestamp())
					and ${
						input.command === "revoke"
							? sql`true`
							: this.#installationPinAllows()
					}
					and ${templateSessionHolds(row.template)}
				returning c.id
			`);
			if (committed.length !== 1) return false;
			await this.#auditDelivery(
				tx,
				input.authorizationId,
				input.command,
				input.attemptId,
				`${input.commandId}:${input.attemptId}`,
				"sending",
			);
			if (input.command === "prepare")
				await tx.execute(sql`
					update platform.connection_manual_installations set registration_state='sending',
						revision=revision+1, updated_at=clock_timestamp()
					where authorization_id=${input.authorizationId} and registration_state='pending'
				`);
			return this.#deliveryCurrent(
				tx,
				input,
				ConnectionRegistrationTemplateV1Schema.parse(row.template),
			);
		});
	}

	/**
	 * §13.5.6 exception confirm: final-write predicate of a phase. The phase and
	 * its logical confirm are sending for the same attempt, the original
	 * Execution is processing, the authorization is confirmed and live, the
	 * installation is open with its descriptor, and the installation Session binding, fence and
	 * the exception's `notAfter` hold at the database clock.
	 */
	#phaseHolds(input: {
		readonly confirmCommandId: string;
		readonly phaseCommandId: string;
		readonly phase: ConfirmPhaseCommand;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly template: ConnectionRegistrationTemplateV1;
	}) {
		return sql`exists (select 1 from platform.connection_installation_commands p
			join platform.connection_installation_commands c on c.id=${input.confirmCommandId}
				and c.authorization_id=p.authorization_id
			join platform.connection_installation_authorizations a on a.id=p.authorization_id
			join platform.connection_manual_installations m on m.authorization_id=a.id
			join platform.conversation_executions e on e.execution_id=a.execution_id
			where p.id=${input.phaseCommandId} and p.command=${input.phase} and p.status='sending'
				and p.attempt_id=${input.attemptId} and p.attempt_owner=${input.attemptOwner}
				and p.attempt_expires_at > clock_timestamp() and p.delivery_digest is not null
				and c.command='confirm' and c.status='sending'
				and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
				and c.attempt_expires_at > clock_timestamp()
				and a.id=${input.authorizationId} and a.status='confirmed' and a.expires_at > clock_timestamp()
				and m.registration_state='registered' and m.supply_state='confirmed'
				and m.revoke_state='not_required' and m.descriptor_digest is not null
				and ${connectionManualExceptionLiveV1(this.#policy)}
				and ${installationSessionHolds(input.template.reference, input.template.claim, input.template.target)})`;
	}

	/**
	 * Opens one exception confirm phase as `sending` under the logical confirm's
	 * attempt (§13.5.6). `binding_readback` comes first; `exchange` only after
	 * this confirm's first-pin receipt committed and its pin is still active.
	 * Neither phase is ever reopened, re-keyed or moved to another claim.
	 */
	async openConfirmPhase(input: {
		readonly confirmCommandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly phase: ConfirmPhaseCommand;
	}): Promise<{
		readonly phaseCommandId: string;
		readonly requestDigest: string;
		readonly receipt?: {
			readonly id: string;
			readonly revision: number;
			readonly candidateDigest: string;
		};
	} | null> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			if (!row?.associationLocked || !row.template) return null;
			const template = ConnectionRegistrationTemplateV1Schema.parse(
				row.template,
			);
			if (input.phase === "confirm_exchange")
				await lockEmployeeConnectionPins(tx, row.user_id as string);
			const [receipt] =
				input.phase === "confirm_exchange"
					? await tx.execute(sql`
						select r.id, r.revision, r.candidate_digest from platform.connection_principal_pin_receipts r
						join platform.connection_manual_installations m on m.authorization_id=r.authorization_id
						join platform.connection_principal_pins pin on pin.id=r.pin_id and pin.revision=r.pin_revision
							and ${connectionPrincipalPinPermitsSql(sql`pin`, sql`m.reauthorization`, this.#policy)}
						join platform.connection_installation_commands b on b.authorization_id=r.authorization_id
							and b.id=r.phase_command_id and b.command='confirm_binding_readback' and b.status='completed'
						where r.confirm_command_id=${input.confirmCommandId} and r.authorization_id=${input.authorizationId}
							and r.attempt_id=${input.attemptId} and r.claim_owner=${input.attemptOwner}
							and r.claim_fence=${template.claim.fence} and r.expires_at > clock_timestamp()`)
					: [undefined];
			if (input.phase === "confirm_exchange" && !receipt) return null;
			const phaseCommandId = randomUUID();
			const requestDigest = sha256(
				JSON.stringify([
					input.phase,
					input.confirmCommandId,
					input.authorizationId,
					receipt?.id ?? null,
					receipt?.candidate_digest ?? null,
				]),
			);
			// The phase row is inserted only while the logical confirm and every
			// binding still hold; a phase that ever existed is never opened again.
			const opened = await tx.execute(sql`
				insert into platform.connection_installation_commands
					(id, authorization_id, command, idempotency_key, request_digest, status,
					 attempt_id, attempt_owner, attempt_expires_at)
				select ${phaseCommandId}, c.authorization_id, ${input.phase},
					${`confirm-phase:${input.confirmCommandId}:${input.phase}`}, ${requestDigest}, 'sending',
					c.attempt_id, c.attempt_owner, c.attempt_expires_at
				from platform.connection_installation_commands c
				join platform.connection_installation_authorizations a on a.id=c.authorization_id
				join platform.connection_manual_installations m on m.authorization_id=a.id
				join platform.conversation_executions e on e.execution_id=a.execution_id
				where c.id=${input.confirmCommandId} and c.authorization_id=${input.authorizationId}
					and c.command='confirm' and c.status='sending'
					and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
					and c.attempt_expires_at > clock_timestamp()
					and a.status='confirmed' and a.expires_at > clock_timestamp()
					and m.registration_state='registered' and m.supply_state='confirmed'
					and m.revoke_state='not_required' and m.descriptor_digest is not null
					and ${connectionManualExceptionLiveV1(this.#policy)}
					and (${input.phase === "confirm_binding_readback"} or ${this.#installationPinAllows()})
					and ${installationSessionHolds(template.reference, template.claim, template.target)}
					and not exists (select 1 from platform.connection_installation_commands prior
						where prior.authorization_id=c.authorization_id
							and prior.idempotency_key=${`confirm-phase:${input.confirmCommandId}:${input.phase}`})
					and (${input.phase === "confirm_binding_readback"} or exists (
						select 1 from platform.connection_installation_commands b
						where b.authorization_id=c.authorization_id and b.command='confirm_binding_readback'
							and b.idempotency_key=${`confirm-phase:${input.confirmCommandId}:confirm_binding_readback`}
							and b.status='completed'))
				on conflict (authorization_id, command, idempotency_key) do nothing
				returning id
			`);
			if (opened.length !== 1) return null;
			return {
				phaseCommandId,
				requestDigest,
				...(receipt
					? {
							receipt: {
								id: receipt.id as string,
								revision: Number(receipt.revision),
								candidateDigest: receipt.candidate_digest as string,
							},
						}
					: {}),
			};
		});
	}

	/**
	 * §13.5.6 exception confirm, step 2: the Worker commits the first pin from
	 * the Host's phase-1 candidate. One Store CAS checks the candidate against
	 * this installation, the per-issuer uniqueness (pins and Principals confirmed
	 * outside the exception), the user's existing pin and the capacity, then
	 * saves the pin (or reuses the same one), the phase result and this confirm's
	 * own commit receipt. A refused candidate closes the installation and revokes
	 * its original key; a write whose bindings no longer hold commits nothing.
	 */
	async commitConfirmPin(input: {
		readonly confirmCommandId: string;
		readonly phaseCommandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly candidate: ConnectionManualConfirmCandidateV1;
		readonly candidateValidUntil?: number;
	}): Promise<
		| {
				readonly outcome: "pinned";
				readonly receipt: {
					readonly id: string;
					readonly revision: number;
					readonly candidateDigest: string;
				};
		  }
		| { readonly outcome: "rejected" | "unknown" | "stale" }
	> {
		const parsed = ConnectionManualConfirmCandidateV1Schema.safeParse(
			input.candidate,
		);
		// Rolls the whole CAS back; #transaction rethrows Connection errors as-is.
		class Uncommitted extends ConnectionInstallationErrorV1 {
			constructor() {
				super("unavailable");
			}
		}
		const uncommitted = () => new Uncommitted();
		try {
			return await this.#transaction(async (tx) => {
				const row = await this.#lockInstallation(tx, input.authorizationId);
				if (!row?.associationLocked || !row.template)
					return { outcome: "stale" };
				const template = ConnectionRegistrationTemplateV1Schema.parse(
					row.template,
				);
				const phase = await this.#sending(
					tx,
					{
						commandId: input.phaseCommandId,
						attemptId: input.attemptId,
						attemptOwner: input.attemptOwner,
						authorizationId: input.authorizationId,
					},
					"confirm_binding_readback",
				);
				if (!phase?.delivery_digest) return { outcome: "stale" };
				const authorization = this.#authorization(row);
				// Core recheck of the original user and Agent use, after which every
				// write below re-evaluates the bindings at the database clock.
				const current = await this.#facts(
					tx,
					authorization.principal.id,
					authorization.reference.executionId,
				);
				const phaseHolds = this.#phaseHolds({
					...input,
					phase: "confirm_binding_readback",
					template,
				});
				const holds = sql`${phaseHolds} and ${candidateDecisionLive(input.candidateValidUntil)}`;
				if (
					!current ||
					!manualTemplateMatchesCurrentV1(
						this.#policy,
						template,
						authorization,
						current,
						row.registration_key_hash as string,
					)
				)
					return { outcome: "unknown" };
				const candidate = parsed.success ? parsed.data : undefined;
				const fixedReceipt = row.receipt
					? ConnectionRegistrationReceiptV1Schema.parse(row.receipt)
					: undefined;
				const exception = this.#policy.dynamic.principalMapping;
				const issuer = this.#policy.access.system.issuer;
				const descriptor = ConnectionManualInstallDescriptorV1Schema.parse(
					row.descriptor,
				);
				const mapping = descriptor.principalMapping;
				const matches =
					candidate !== undefined &&
					mapping.kind === "consistency-exception-v1" &&
					(mapping.pinnedPrincipalId === null ||
						candidate.verified.principalId === mapping.pinnedPrincipalId) &&
					isDeepStrictEqual(candidate.principal, authorization.principal) &&
					isDeepStrictEqual(candidate.reference, authorization.reference) &&
					candidate.authorizationId === authorization.authorizationId &&
					candidate.confirmationRevision ===
						authorization.confirmationRevision &&
					candidate.association.connectionAgentId === row.connection_agent_id &&
					candidate.association.revision === Number(row.association_revision) &&
					candidate.confirm.commandId === input.confirmCommandId &&
					candidate.confirm.phaseCommandId === input.phaseCommandId &&
					candidate.confirm.requestDigest === phase.delivery_digest &&
					isDeepStrictEqual(candidate.target, template.target) &&
					candidate.descriptorDigest === row.descriptor_digest &&
					isDeepStrictEqual(candidate.supply, template.supply) &&
					isDeepStrictEqual(candidate.exceptionPolicy, exception.policy) &&
					candidate.verified.issuer === issuer &&
					fixedReceipt !== undefined &&
					candidate.verified.registrationKey === row.registration_key &&
					candidate.verified.clientId === fixedReceipt.clientId &&
					candidate.verified.consumerId === fixedReceipt.consumerId &&
					candidate.verified.instanceId === fixedReceipt.instanceId &&
					candidate.verified.redirectUri ===
						template.registration.redirectUri &&
					candidate.verified.resource === template.registration.resource;
				if (!candidate || !matches) {
					if (!(await this.#rejectConfirm(tx, input, holds)))
						throw uncommitted();
					return { outcome: "rejected" };
				}
				const principalId = candidate.verified.principalId;
				const userId = authorization.principal.id;
				// Serialize every pin decision for this Principal, this user and the
				// exception's capacity, in one fixed order. The capacity lock is taken on
				// every decision because whether this is a first pin is only known
				// under the user lock; without it two users' first pins could both
				// count the same free slot under READ COMMITTED. It spans every issuer
				// because `maximumPinnedPrincipals` bounds the total count below.
				for (const scope of [
					["connection-principal-pin", "capacity"],
					["connection-principal-pin", issuer, "principal", principalId],
					["connection-principal-pin", issuer, "user", userId],
				].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
					await tx.execute(
						sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(scope)}, 0))`,
					);
				const pins = await tx.execute(sql`
					select id, revision, principal_id, user_id,
						${connectionPrincipalPinPermitsSql(
							sql`connection_principal_pins`,
							sql`(select reauthorization from platform.connection_manual_installations where authorization_id=${input.authorizationId})`,
							this.#policy,
						)} as permits
					from platform.connection_principal_pins
					where issuer=${issuer} and released_at is null
						and (principal_id=${principalId} or user_id=${userId})
					for update
				`);
				const own = pins.find((pin) => pin.user_id === userId);
				const holder = pins.find(
					(pin) => pin.principal_id === principalId && pin.user_id !== userId,
				);
				const conflict =
					holder !== undefined ||
					(own !== undefined && own.principal_id !== principalId) ||
					this.#policy.confirmedPrincipals.some(
						(entry) =>
							entry.issuer === issuer &&
							entry.principalId === principalId &&
							entry.userId !== userId,
					);
				// §13.5.1 item 4: a second user's verified readback on a held
				// `principalId` suspends the holder's new permits under this confirm's
				// installation Session binding and fence; the holder resumes only on a consistent
				// verification record. A holder still "主体待核对" keeps the deadline
				// counted from its first pin (and its overdue mark); only a holder
				// already verified consistent re-enters verification with a new window.
				// The CASE arms read the row before this update.
				if (holder) {
					const suspended = await tx.execute(sql`
						update platform.connection_principal_pins
						set suspended_at=coalesce(suspended_at, clock_timestamp()), verification_state='pending',
							verified_at=null, verification_actor_id=null, verification_reference=null,
							verification_deadline=case when verification_state='pending' then verification_deadline
								else ${connectionPrincipalPinDeadlineSql(this.#policy)} end,
							overdue_at=case when verification_state='pending' then overdue_at else null end,
							rule_revision=rule_revision+1
						where id=${holder.id as string} and released_at is null and verification_state <> 'mismatch'
							and ${holds}
						returning id
					`);
					if (suspended.length === 1)
						await insertConnectionPrincipalPinAuditV1(tx, {
							action: "suspended",
							pinId: holder.id as string,
							actor: { type: "system", id: "platform-worker" },
							outcome: "succeeded",
							details: { userId: holder.user_id, conflictingUserId: userId },
						});
				}
				const [capacity] = own
					? [{ full: false }]
					: await tx.execute(sql`
						select count(*) >= ${exception.maximumPinnedPrincipals} as full
						from platform.connection_principal_pins where released_at is null`);
				// The new authorization must still refer to the same pin and boundaries.
				// A released pin may not turn its outstanding reauthorization into a first pin.
				if (
					conflict ||
					capacity?.full === true ||
					(own !== undefined && own.permits !== true) ||
					(own === undefined && row.reauthorization != null)
				) {
					if (!(await this.#rejectConfirm(tx, input, holds)))
						throw uncommitted();
					return { outcome: "rejected" };
				}
				const pinId = (own?.id as string | undefined) ?? randomUUID();
				if (!own) {
					const inserted = await tx.execute(sql`
						insert into platform.connection_principal_pins
							(id, issuer, principal_id, user_id, policy_ref, policy_revision, verification_deadline)
						select ${pinId}, ${issuer}, ${principalId}, ${userId},
							${exception.policy.ref}, ${exception.policy.revision},
							${connectionPrincipalPinDeadlineSql(this.#policy)}
						where ${holds}
						returning id
					`);
					if (inserted.length !== 1) throw uncommitted();
				}
				const receiptId = randomUUID();
				const candidateDigest =
					connectionManualConfirmCandidateDigestV1(candidate);
				const receipt = await tx.execute(sql`
					insert into platform.connection_principal_pin_receipts
						(id, authorization_id, confirm_command_id, phase_command_id, pin_id, pin_revision,
						 candidate, candidate_digest, claim_owner, claim_fence, attempt_id, expires_at)
					select ${receiptId}, a.id, ${input.confirmCommandId}, ${input.phaseCommandId}, pin.id, pin.revision,
						${JSON.stringify(candidate)}::jsonb, ${candidateDigest}, ${input.attemptOwner},
						${template.claim.fence}, ${input.attemptId}, a.expires_at
					from platform.connection_installation_authorizations a
					join platform.connection_principal_pins pin on pin.id=${pinId} and pin.released_at is null
						and pin.issuer=${issuer} and pin.principal_id=${principalId} and pin.user_id=${userId}
					join platform.connection_manual_installations m on m.authorization_id=a.id
					where a.id=${input.authorizationId} and ${holds}
						and ${connectionPrincipalPinPermitsSql(sql`pin`, sql`m.reauthorization`, this.#policy)}
					returning id, revision
				`);
				const done = await tx.execute(sql`
					update platform.connection_installation_commands set status='completed', updated_at=clock_timestamp()
					where id=${input.phaseCommandId} and status='sending' and ${holds}
					returning id
				`);
				if (receipt.length !== 1 || done.length !== 1) throw uncommitted();
				return {
					outcome: "pinned",
					receipt: {
						id: receiptId,
						revision: Number(receipt[0]?.revision),
						candidateDigest,
					},
				};
			});
		} catch (error) {
			// Nothing of this CAS committed: no partial pin, phase result or receipt.
			if (error instanceof Uncommitted) return { outcome: "unknown" };
			throw error;
		}
	}

	/**
	 * Settles an exception confirm phase without a phase-1 candidate. `rejected`
	 * means the Host's EP-1060 readback failed the exception gates (§13.5.1 item
	 * 2) or, in `exchange`, no longer matched the pinned candidate: no exchange,
	 * close and revoke the original key. `exchanged` (phase 2 only) completes the
	 * exchange phase while every binding still holds; the logical confirm stays
	 * open for the publication permit and MCP stays closed. Anything else,
	 * including a lost response, keeps the phase and the logical confirm unknown;
	 * neither is resent automatically.
	 */
	async settleConfirmPhase(input: {
		readonly confirmCommandId: string;
		readonly phaseCommandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly phase?: ConfirmPhaseCommand;
		readonly outcome: "rejected" | "unknown" | "exchanged";
	}): Promise<"rejected" | "unknown" | "exchanged" | "stale"> {
		const phase = input.phase ?? "confirm_binding_readback";
		if (input.outcome === "exchanged" && phase !== "confirm_exchange")
			throw new ConnectionInstallationErrorV1("unavailable");
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			if (!row?.template) return "stale";
			const template = ConnectionRegistrationTemplateV1Schema.parse(
				row.template,
			);
			const holds = this.#phaseHolds({ ...input, phase, template });
			if (
				input.outcome === "rejected" &&
				(await this.#rejectConfirm(tx, input, holds))
			)
				return "rejected";
			if (input.outcome === "exchanged") {
				const done = await tx.execute(sql`
					update platform.connection_installation_commands set status='completed', updated_at=clock_timestamp()
					where id=${input.phaseCommandId} and command='confirm_exchange' and status='sending' and ${holds}
					returning id
				`);
				if (done.length === 1) return "exchanged";
			}
			const settled = await tx.execute(sql`
				update platform.connection_installation_commands set status='unknown', updated_at=clock_timestamp()
				where id in (${input.phaseCommandId}, ${input.confirmCommandId})
					and authorization_id=${input.authorizationId} and status='sending'
					and attempt_id=${input.attemptId} and attempt_owner=${input.attemptOwner}
				returning id
			`);
			return settled.length === 2 ? "unknown" : "stale";
		});
	}

	/**
	 * §13.5.6 动态安装的启用许可: after a completed `exchange`, while the same
	 * attempt, the installation Session binding and every binding still hold at the database
	 * clock, one installation CAS writes the permit from the Host's committed
	 * publication evidence and completes the logical confirm. The permit binds
	 * the logical confirm, the exchange phase (reference and request digest),
	 * this confirm's first-pin receipt on an active pin, the descriptor and the
	 * Host/Pod/Sandbox/generation/resourceFence; it expires with the published
	 * material or the exception's `notAfter`, whichever is first. Its id is the
	 * exchange phase command reference, which the Host already holds for the
	 * permit read (§13.5.6, ADR-0048). Anything else
	 * commits nothing.
	 */
	async commitPermit(input: {
		readonly confirmCommandId: string;
		readonly exchangeCommandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly candidateValidUntil?: number;
		readonly publication: {
			readonly commitDigest: string;
			/** Epoch milliseconds. */
			readonly expiresAt: number;
		};
	}): Promise<"permitted" | "stale"> {
		if (
			!/^[a-f0-9]{64}$/.test(input.publication.commitDigest) ||
			!Number.isSafeInteger(input.publication.expiresAt) ||
			input.publication.expiresAt < 1
		)
			throw new ConnectionInstallationErrorV1("unavailable");
		// Rolls the whole CAS back; #transaction rethrows Connection errors as-is.
		class Uncommitted extends ConnectionInstallationErrorV1 {
			constructor() {
				super("unavailable");
			}
		}
		const uncommitted = () => new Uncommitted();
		try {
			return await this.#transaction(async (tx) => {
				const row = await this.#lockInstallation(tx, input.authorizationId);
				if (!row?.associationLocked || !row.template || !row.descriptor_digest)
					throw uncommitted();
				const template = ConnectionRegistrationTemplateV1Schema.parse(
					row.template,
				);
				const exception = this.#policy.dynamic.principalMapping;
				const holds = sql`exists (select 1 from platform.connection_installation_commands p
					join platform.connection_installation_commands c on c.id=${input.confirmCommandId}
						and c.authorization_id=p.authorization_id
					join platform.connection_installation_authorizations a on a.id=p.authorization_id
					join platform.connection_manual_installations m on m.authorization_id=a.id
					join platform.conversation_executions e on e.execution_id=a.execution_id
					where p.id=${input.exchangeCommandId} and p.command='confirm_exchange' and p.status='completed'
						and p.idempotency_key='confirm-phase:' || c.id || ':confirm_exchange'
						and p.attempt_id=${input.attemptId} and p.attempt_owner=${input.attemptOwner}
						and c.command='confirm' and c.status='sending'
						and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
						and c.attempt_expires_at > clock_timestamp()
						and ${candidateDecisionLive(input.candidateValidUntil)}
						and a.id=${input.authorizationId} and a.status='confirmed' and a.expires_at > clock_timestamp()
						and m.registration_state='registered' and m.supply_state='confirmed'
						and m.revoke_state='not_required' and m.descriptor_digest=${row.descriptor_digest as string}
						and ${this.#installationPinAllows()}
						and ${installationSessionHolds(template.reference, template.claim, template.target)})`;
				// The receipt the exchange phase was opened with, still on its active pin.
				const [source] = await tx.execute(sql`
					select r.id, r.candidate_digest, p.request_digest
					from platform.connection_installation_commands p
					join platform.connection_principal_pin_receipts r on r.confirm_command_id=${input.confirmCommandId}
						and r.authorization_id=p.authorization_id and r.attempt_id=p.attempt_id
						and r.claim_owner=p.attempt_owner and r.claim_fence=${template.claim.fence}
					join platform.connection_principal_pins pin on pin.id=r.pin_id
						and pin.revision=r.pin_revision and pin.released_at is null
					where p.id=${input.exchangeCommandId} and p.authorization_id=${input.authorizationId}
						and p.command='confirm_exchange'
					for share of r, pin
				`);
				if (
					!source ||
					source.request_digest !==
						sha256(
							JSON.stringify([
								"confirm_exchange",
								input.confirmCommandId,
								input.authorizationId,
								source.id,
								source.candidate_digest,
							]),
						)
				)
					throw uncommitted();
				const binding = {
					schemaVersion: 1,
					principal: template.principal,
					agentId: template.reference.agentId,
					conversationId: template.reference.conversationId,
					association: template.association,
					target: {
						hostRef: template.target.hostRef,
						sandboxId: template.target.sandboxId,
						podUid: template.target.podUid,
						sessionGeneration: template.target.sessionGeneration,
						resourceFence: template.target.resourceFence,
					},
				};
				const expiresAt = new Date(input.publication.expiresAt).toISOString();
				const inserted = await tx.execute(sql`
					insert into platform.connection_manual_install_permits
						(id, authorization_id, confirm_command_id, exchange_command_id, exchange_request_digest,
						 pin_receipt_id, binding, descriptor_digest, commit_digest, claim_owner, claim_fence,
						 attempt_id, expires_at)
					select ${input.exchangeCommandId}, ${input.authorizationId}, ${input.confirmCommandId}, ${input.exchangeCommandId},
						${source.request_digest as string}, ${source.id as string}, ${JSON.stringify(binding)}::jsonb,
						${row.descriptor_digest as string}, ${input.publication.commitDigest}, ${input.attemptOwner},
						${template.claim.fence}, ${input.attemptId},
						least(${expiresAt}::timestamptz, ${exception.notAfter}::timestamptz)
					where ${holds} and least(${expiresAt}::timestamptz, ${exception.notAfter}::timestamptz) > clock_timestamp()
					on conflict (authorization_id) do nothing
					returning id
				`);
				const done = await tx.execute(sql`
					update platform.connection_installation_commands set status='completed', updated_at=clock_timestamp()
					where id=${input.confirmCommandId} and status='sending' and ${holds}
					returning id
				`);
				if (inserted.length !== 1 || done.length !== 1) throw uncommitted();
				return "permitted" as const;
			});
		} catch (error) {
			// No partial permit or completed confirm survives a failed CAS.
			if (error instanceof Uncommitted) return "stale";
			throw error;
		}
	}

	/**
	 * §13.5.6 exception recovery after the exchange (C1c-2b-2b): an `exchange`
	 * that completed without a permit can never be enabled later, because only
	 * this attempt may write the permit and nothing is re-exchanged. Its own
	 * attempt therefore ends the logical confirm unknown at once, closes the
	 * installation and queues the revoke of the original key, instead of
	 * leaving the confirm open until its attempt lapses. Closing never waits
	 * for the installation Session binding; the revoke itself is still sent only under it.
	 * Another attempt, another installation's phase, an exchange that did not
	 * complete or a permitted confirm commits nothing.
	 */
	async endConfirmWithoutPermit(input: {
		readonly confirmCommandId: string;
		readonly exchangeCommandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
	}): Promise<"unknown" | "stale"> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			if (!row?.template) return "stale";
			const [ended] = await tx.execute(sql`
				update platform.connection_installation_commands c set status='unknown', updated_at=clock_timestamp()
				where c.id=${input.confirmCommandId} and c.authorization_id=${input.authorizationId}
					and c.command='confirm' and c.status='sending'
					and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
					and exists (select 1 from platform.connection_installation_commands e
						where e.id=${input.exchangeCommandId} and e.authorization_id=c.authorization_id
							and e.command='confirm_exchange' and e.status='completed'
							and e.idempotency_key='confirm-phase:' || c.id || ':confirm_exchange')
					and not exists (select 1 from platform.connection_manual_install_permits t
						where t.authorization_id=c.authorization_id)
				returning c.id
			`);
			if (!ended) return "stale";
			await this.#closeForOriginalKeyRevoke(
				tx,
				input.authorizationId,
				"confirm-exchanged-without-permit",
			);
			return "unknown";
		});
	}

	/**
	 * Closes a confirmed installation and queues the revoke of its original key
	 * (§13.5.7 逐安装撤销); the pin stays (exception item 6). An installation
	 * whose revoke is already pending, sent or settled gets no second command.
	 */
	async #closeForOriginalKeyRevoke(
		tx: Transaction,
		authorizationId: string,
		reason: string,
	) {
		await tx.execute(sql`
			update platform.connection_installation_authorizations set status='revoked', revision=revision+1,
				updated_at=clock_timestamp() where id=${authorizationId} and status='confirmed'
		`);
		const queued = await tx.execute(sql`
			update platform.connection_manual_installations set revoke_state='pending', revision=revision+1,
				updated_at=clock_timestamp() where authorization_id=${authorizationId} and revoke_state='not_required'
			returning authorization_id
		`);
		if (queued.length !== 1) return;
		await tx.execute(sql`
			insert into platform.connection_installation_commands
				(id, authorization_id, command, idempotency_key, request_digest, status)
			values (${randomUUID()}, ${authorizationId}, 'revoke', ${`manual-revoke:${authorizationId}`},
				${sha256(JSON.stringify(["revoke", reason, authorizationId]))}, 'pending')
			on conflict (authorization_id, command, idempotency_key) do nothing
		`);
	}

	/** Refused principal (§13.5.1 item 2): no exchange; close and revoke the original key. */
	async #rejectConfirm(
		tx: Transaction,
		input: {
			readonly confirmCommandId: string;
			readonly phaseCommandId: string;
			readonly authorizationId: string;
		},
		holds: ReturnType<typeof sql>,
	) {
		const closed = await tx.execute(sql`
			update platform.connection_installation_commands set status='rejected', updated_at=clock_timestamp()
			where id in (${input.phaseCommandId}, ${input.confirmCommandId}) and status='sending' and ${holds}
			returning id
		`);
		if (closed.length !== 2) return false;
		await tx.execute(sql`
			update platform.connection_installation_authorizations set status='revoked', revision=revision+1,
				updated_at=clock_timestamp() where id=${input.authorizationId} and status='confirmed'
		`);
		await tx.execute(sql`
			update platform.connection_manual_installations set revoke_state='pending', revision=revision+1,
				updated_at=clock_timestamp() where authorization_id=${input.authorizationId} and revoke_state='not_required'
		`);
		await tx.execute(sql`
			insert into platform.connection_installation_commands
				(id, authorization_id, command, idempotency_key, request_digest, status)
			select ${randomUUID()}, a.id, 'revoke', ${`manual-revoke:${input.authorizationId}`},
				${sha256(JSON.stringify(["revoke", "principal-unverified", input.authorizationId]))}, 'pending'
			from platform.connection_installation_authorizations a where a.id=${input.authorizationId}
			on conflict (authorization_id, command, idempotency_key) do nothing
		`);
		return true;
	}

	/** Fixed metadata only; Grant IDs identify the already committed command attempt. */
	async #auditDelivery(
		tx: Transaction,
		authorizationId: string,
		command: string,
		attemptId: string,
		grantId: string,
		status: string,
	) {
		await tx.execute(sql`insert into platform.audit_events(id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,trace_id,details)
   select ${randomUUID()},'system','platform-worker','connection.installation.delivery','agent',m.agent_id,
    ${status === "completed" || status === "sending" ? "succeeded" : "failed"},${attemptId},${attemptId},
    ${JSON.stringify({ grantId, authorizationId, command, attemptId, status })}::jsonb
   from platform.connection_manual_installations m where m.authorization_id=${authorizationId}`);
	}

	async #finishCommand(
		tx: Transaction,
		commandId: string,
		status: "completed" | "unknown" | "rejected",
	) {
		const settled = await tx.execute(sql`
			update platform.connection_installation_commands
			set status = case when attempt_expires_at > clock_timestamp() then ${status} else 'unknown' end,
				updated_at = clock_timestamp()
			where id = ${commandId} and (status='sending' or (command='prepare' and status='pending' and attempt_id is not null))
 returning authorization_id, command, attempt_id, status
		`);
		for (const row of settled)
			if (row.attempt_id)
				await this.#auditDelivery(
					tx,
					row.authorization_id as string,
					row.command as string,
					row.attempt_id as string,
					`${commandId}:${row.attempt_id}`,
					row.status as string,
				);
	}

	/**
	 * Receipt CAS (§13.5.7): the actual EP-1060 receipt must deep-match the
	 * original template and key while the original user, Agent, association,
	 * Host/Pod, generation, claim and fence still hold. Only then is the full
	 * configuration bound and the first begin enqueued. Late, replaced or
	 * mismatching receipts stay unknown and never open a link.
	 */
	async settleRegistration(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly command: "prepare" | "status";
		readonly authorizationId: string;
		readonly response?: ConnectionInstallCommandResponseV1;
	}): Promise<"registered" | "unknown" | "failed" | "rejected" | "stale"> {
		const response =
			input.response === undefined
				? undefined
				: ConnectionInstallCommandResponseV1Schema.parse(input.response);
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			const command = await this.#sending(tx, input, input.command, true, true);
			if (!command) return "stale";
			if (!row) return "stale";
			if (
				response?.outcome !== "rejected" &&
				(!row.template || !row.registration_key)
			)
				return "stale";
			const expectedState = input.command === "prepare" ? "sending" : "unknown";
			const unknown = async (verified?: ConnectionRegistrationReceiptV1) => {
				// A verified late receipt is kept beside the original key for exact reconciliation.
				await tx.execute(sql`
					update platform.connection_manual_installations
					set registration_state = case when registration_state in ('sending','unknown') then 'unknown' else registration_state end,
						receipt = case when registration_state in ('sending','unknown')
							then coalesce(${verified ? JSON.stringify(verified) : null}::jsonb, receipt) else receipt end,
						revision = revision + 1, updated_at = clock_timestamp()
					where authorization_id = ${input.authorizationId}
				`);
				await this.#finishCommand(tx, input.commandId, "unknown");
				return "unknown" as const;
			};
			if (command.live !== true || row.live !== true) return unknown();
			if (
				!response ||
				response.outcome === "unknown" ||
				response.outcome === "revoked" ||
				response.outcome === "supply_confirmed"
			)
				return unknown();
			if (response.outcome === "rejected") {
				// Definite: the Host sent nothing to Connection for this command.
				if (
					input.command === "prepare" &&
					["pending", "sending"].includes(row.registration_state as string)
				) {
					await tx.execute(sql`
						update platform.connection_manual_installations set registration_state='failed',
							supply_state=case when supply_state='sending' then 'closed' else supply_state end,
							revision=revision+1, updated_at=clock_timestamp()
						where authorization_id=${input.authorizationId} and registration_state in ('pending','sending')
					`);
					await this.#finishCommand(tx, input.commandId, "rejected");
					return "failed";
				}
				await this.#finishCommand(tx, input.commandId, "rejected");
				return "rejected";
			}
			const template = ConnectionRegistrationTemplateV1Schema.parse(
				row.template,
			);
			const receipt = matchConnectionRegistrationReceiptV1(
				response.receipt,
				template,
				row.registration_key as string,
			);
			const verifiedConsumers = await readLockedManualConsumers(
				tx,
				row.agent_id as string,
				Number(row.association_revision),
				row.id as string,
				{ currentRegistrationsOnly: row.reauthorization != null },
			);
			// Historical trust still governs existing reconciliation. A fresh reauthorization
			// uses the locked current association and this verified registration receipt.
			if (verifiedConsumers === null) return unknown();
			const authorization = this.#authorization(row);
			const current = row.associationLocked
				? await this.#facts(
						tx,
						authorization.principal.id,
						authorization.reference.executionId,
					)
				: null;
			// Only a matched receipt from the originating installation can be bound or compensated.
			if (
				!receipt ||
				!current ||
				row.supply_state !== "confirmed" ||
				!manualTemplateMatchesCurrentV1(
					this.#policy,
					template,
					authorization,
					current,
					row.registration_key_hash as string,
				)
			)
				return unknown(receipt);
			const bindable =
				row.live === true &&
				row.status === "preparing" &&
				row.registration_state === expectedState &&
				command.delivery_digest !== null &&
				verifiedConsumers.every((consumer) => consumer === receipt.consumerId);
			await lockEmployeeConnectionPins(tx, authorization.principal.id);
			// Settle the original attempt once. Eligibility at this write decides whether
			// to bind its known client or compensate it with the original key.
			const [settled] = await tx.execute(sql`
				update platform.connection_installation_commands c
				set status='completed', updated_at=clock_timestamp()
				from platform.connection_installation_authorizations a
				join platform.connection_manual_installations m on m.authorization_id=a.id
				where c.id=${input.commandId} and a.id=c.authorization_id
					and c.status='sending' and c.attempt_id=${input.attemptId} and c.attempt_owner=${input.attemptOwner}
					and c.attempt_expires_at > clock_timestamp() and a.expires_at > clock_timestamp()
					and ${installationSessionHolds(template.reference, template.claim, template.target)}
				returning ${this.#installationPinAllows()} as eligible,
					(select p.principal_id from platform.connection_principal_pins p
						where p.user_id=a.user_id and p.issuer=${this.#policy.access.system.issuer}
							and p.released_at is null) as pinned_principal_id
			`);
			if (!settled) return unknown(receipt);
			if (!bindable || settled.eligible !== true) {
				await this.#closeForCompensation(tx, row, receipt);
				return "unknown";
			}
			const configuration = connectionManualInstallConfigurationV1({
				access: this.#policy.access,
				template,
				receipt,
			});
			// The signed first begin carries the current fixed Principal, if one exists.
			const descriptor = connectionManualInstallDescriptorV1({
				approval: this.#policy.dynamic,
				template,
				receipt,
				configuration,
				pinnedPrincipalId:
					(settled.pinned_principal_id as string | null) ?? null,
			});
			const scope = {
				agentId: template.reference.agentId,
				sandboxId: template.target.sandboxId,
				podUid: template.target.podUid,
				sessionGeneration: template.target.sessionGeneration,
				configFingerprint: configuration.configFingerprint,
				source: configuration.source,
				oauthConfiguration: {
					ref: configuration.ref,
					revision: configuration.revision,
				},
			};
			const binding = {
				principal: authorization.principal,
				reference: authorization.reference,
				scope,
			};
			ConnectionInstallationAuthorizationV1Schema.parse({
				schemaVersion: 1,
				authorizationId: authorization.authorizationId,
				confirmationRevision: authorization.confirmationRevision,
				...binding,
				status: "awaiting_confirmation",
				expiresAt: authorization.expiresAt,
			});
			await tx.execute(sql`
				update platform.connection_manual_installations
				set registration_state='registered', receipt=${JSON.stringify(receipt)}::jsonb,
					consumer_id=${receipt.consumerId}, client_id=${receipt.clientId}, instance_id=${receipt.instanceId},
					configuration=${JSON.stringify(configuration)}::jsonb,
					descriptor=${JSON.stringify(descriptor)}::jsonb,
					descriptor_digest=${connectionManualInstallDescriptorDigestV1(descriptor)},
					revision=revision+1, updated_at=clock_timestamp()
				where authorization_id=${input.authorizationId} and registration_state=${expectedState}
			`);
			await tx.execute(sql`
				update platform.connection_installation_authorizations
				set status='awaiting_confirmation', binding=${JSON.stringify(binding)}::jsonb,
					revision=revision+1, updated_at=clock_timestamp()
				where id=${input.authorizationId} and status='preparing'
			`);
			await tx.execute(sql`
				insert into platform.connection_installation_commands
					(id, authorization_id, command, idempotency_key, request_digest, status)
				values (${randomUUID()}, ${input.authorizationId}, 'begin',
					${`manual-first-begin:${input.authorizationId}`},
					${sha256(JSON.stringify(["begin", authorization.reference.executionId, input.authorizationId]))},
					'pending')
			`);
			return "registered";
		});
	}

	async #closeForCompensation(
		tx: Transaction,
		row: Row,
		receipt: ConnectionRegistrationReceiptV1,
	) {
		await tx.execute(sql`
			update platform.connection_manual_installations
			set registration_state='closed', receipt=${JSON.stringify(receipt)}::jsonb,
				client_id=${receipt.clientId}, instance_id=${receipt.instanceId},
				revoke_state='pending', revision=revision+1, updated_at=clock_timestamp()
			where authorization_id=${row.id as string}
		`);
		await tx.execute(sql`
			update platform.connection_installation_authorizations set status='revoked', revision=revision+1,
				updated_at=clock_timestamp() where id=${row.id as string} and status='preparing'
		`);
		await tx.execute(sql`
			insert into platform.connection_installation_commands
				(id, authorization_id, command, idempotency_key, request_digest, status)
			values (${randomUUID()}, ${row.id as string}, 'revoke', ${`manual-revoke:${row.id as string}`},
				${sha256(JSON.stringify(["revoke", row.execution_id, row.id]))}, 'pending')
			on conflict (authorization_id, command, idempotency_key) do nothing
		`);
	}

	/** DELETE of the original key only; lost responses stay unknown for the Connection owner. */
	async settleRevoke(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		readonly response?: ConnectionInstallCommandResponseV1;
	}): Promise<"revoked" | "unknown" | "stale"> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			if (row?.revoke_state !== "sending") return "stale";
			if (!(await this.#sending(tx, input, "revoke", false, true)))
				return "stale";
			// Compensation applies to a closed authorization and uses its own attempt deadline
			// and the installation Session binding and fence.
			const [settled] = await tx.execute(sql`
				with outcome as (
					update platform.connection_installation_commands
					set status=case when ${row.associationLocked && input.response?.outcome === "revoked"}
						and attempt_expires_at > clock_timestamp()
						and ${templateSessionHolds(row.template)} then 'completed' else 'unknown' end,
						updated_at=clock_timestamp()
					where id=${input.commandId} and authorization_id=${input.authorizationId} and command='revoke'
						and status='sending' and attempt_id=${input.attemptId} and attempt_owner=${input.attemptOwner}
					returning authorization_id, status
				)
				update platform.connection_manual_installations m
				set revoke_state=case when outcome.status='completed' then 'revoked' else 'unknown' end,
					supply_state='closed', revision=m.revision+1, updated_at=clock_timestamp()
				from outcome where m.authorization_id=outcome.authorization_id and m.revoke_state='sending'
				returning m.revoke_state
			`);
			if (!settled) return "stale";
			return settled.revoke_state === "revoked" ? "revoked" : "unknown";
		});
	}

	/** Bound facts the Worker needs for the first begin of a confirmed receipt CAS. */
	async firstBeginContext(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly authorizationId: string;
		/** `confirm` reads the same fixed facts for the logical confirm's phases. */
		readonly command: "begin" | "begin_status" | "confirm";
	}): Promise<{
		readonly template: ConnectionRegistrationTemplateV1;
		readonly registrationKey: string;
		readonly supplyAttemptId: string;
		readonly receipt: ConnectionRegistrationReceiptV1;
		readonly configuration: RuntimeOAuthConfigurationV1;
		readonly descriptor: ConnectionManualInstallDescriptorV1;
		readonly beginCommandId?: string;
	} | null> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			if (!(await this.#sending(tx, input, input.command))) return null;
			if (
				row?.registration_state !== "registered" ||
				row.supply_state !== "confirmed" ||
				!row.template ||
				!row.receipt ||
				!row.configuration ||
				!row.descriptor
			)
				return null;
			const [begin] =
				input.command === "begin_status"
					? await tx.execute(sql`
						select id from platform.connection_installation_commands
						where authorization_id=${input.authorizationId} and command='begin' and status='unknown'
						order by created_at limit 1`)
					: [undefined];
			if (input.command === "begin_status" && !begin) return null;
			return {
				template: ConnectionRegistrationTemplateV1Schema.parse(row.template),
				registrationKey: row.registration_key as string,
				supplyAttemptId: row.supply_attempt_id as string,
				receipt: ConnectionRegistrationReceiptV1Schema.parse(row.receipt),
				configuration: RuntimeOAuthConfigurationV1Schema.parse(
					row.configuration,
				),
				descriptor: ConnectionManualInstallDescriptorV1Schema.parse(
					row.descriptor,
				),
				...(begin ? { beginCommandId: begin.id as string } : {}),
			};
		});
	}

	/**
	 * Persists the first begin's link and callback mapping (same format as the
	 * existing installation settle) or, for begin_status, recommits the mapping
	 * of the original consumed begin. A failed CAS keeps unknown and no link.
	 */
	async settleBegin(input: {
		readonly commandId: string;
		readonly attemptId: string;
		readonly attemptOwner: string;
		readonly command: "begin" | "begin_status";
		readonly authorizationId: string;
		readonly result?: RuntimeOAuthResponseV1;
	}): Promise<"mapped" | "unknown" | "stale"> {
		return this.#transaction(async (tx) => {
			const row = await this.#lockInstallation(tx, input.authorizationId);
			const command = await this.#sending(
				tx,
				input,
				input.command,
				false,
				true,
			);
			if (!command) return "stale";
			const result =
				input.result === undefined
					? undefined
					: RuntimeOAuthResponseV1Schema.safeParse(input.result);
			const fail = async () => {
				await this.#finishCommand(tx, input.commandId, "unknown");
				return "unknown" as const;
			};
			if (
				!row ||
				!result?.success ||
				command.live !== true ||
				command.delivery_digest === null ||
				row.live !== true ||
				!["awaiting_confirmation", "confirmed"].includes(
					row.status as string,
				) ||
				row.registration_state !== "registered" ||
				!row.configuration
			)
				return fail();
			const binding = row.binding as { callback?: unknown };
			if (binding.callback !== undefined) return fail();
			const authorization = this.#authorization(row);
			const current = row.associationLocked
				? await this.#facts(
						tx,
						authorization.principal.id,
						authorization.reference.executionId,
					)
				: null;
			const template = ConnectionRegistrationTemplateV1Schema.parse(
				row.template,
			);
			if (
				!current ||
				!manualTemplateMatchesCurrentV1(
					this.#policy,
					template,
					authorization,
					current,
					row.registration_key_hash as string,
				)
			)
				return fail();
			const configuration = RuntimeOAuthConfigurationV1Schema.parse(
				row.configuration,
			);
			const value = result.data;
			if (
				value.authorizationId !== input.authorizationId ||
				value.phase !== "awaiting_callback" ||
				!value.authorizationUrl ||
				value.callbackStateHash !== undefined
			)
				return fail();
			// The Platform callback window never outlives the original authorization.
			const mappingExpiresAt = Math.min(
				value.expiresAt,
				authorization.expiresAt,
			);
			let state: string;
			try {
				state = parseConnectionInstallationAuthorizationRedirectV1(
					value.authorizationUrl,
					configuration,
					mappingExpiresAt,
				);
			} catch {
				return fail();
			}
			const callback = {
				stateHash: sha256(state),
				runtimeOrigin: configuration.runtimeOrigin,
				expiresAt: mappingExpiresAt,
				status: "pending",
			};
			// Commit the mapping and its command outcome at the same deadline check.
			const updated = await tx.execute(sql`
				with mapped as (
					update platform.connection_installation_authorizations a
					set binding = jsonb_set(jsonb_set(binding, '{authorizationUrl}', to_jsonb(${value.authorizationUrl}::text), true),
					'{callback}', ${JSON.stringify(callback)}::jsonb, true),
 expires_at=least(a.expires_at,to_timestamp(${mappingExpiresAt}::double precision / 1000)),
					revision = revision + 1, updated_at = clock_timestamp()
					where a.id = ${input.authorizationId} and a.binding->'callback' is null
						and a.expires_at > clock_timestamp()
						and to_timestamp(${mappingExpiresAt}::double precision / 1000) > clock_timestamp()
						and exists (select 1 from platform.connection_installation_commands c
							where c.id=${input.commandId} and c.authorization_id=a.id
								and c.status='sending' and c.attempt_id=${input.attemptId}
								and c.attempt_owner=${input.attemptOwner} and c.attempt_expires_at > clock_timestamp())
						and ${installationSessionHolds(template.reference, template.claim, template.target)}
					returning a.id
				)
				update platform.connection_installation_commands c
				set status='completed', updated_at=clock_timestamp()
				from mapped where c.id=${input.commandId} and c.authorization_id=mapped.id
				returning c.id
			`);
			if (updated.length !== 1) return fail();
			if (input.command === "begin_status")
				await tx.execute(sql`
					update platform.connection_installation_commands set status='completed', updated_at=clock_timestamp()
					where authorization_id=${input.authorizationId} and command='begin' and status='unknown'
				`);
			return "mapped";
		});
	}

	/**
	 * §13.5.6 已提交许可读取 (read-only). A currently approved Execution of the
	 * same installation — same user, Agent, Conversation, Session generation,
	 * Host/Pod/Sandbox and resourceFence, with a live claim of its own — reads
	 * the committed permit. The original confirm's claim is only the permit's
	 * source and need not still hold; the original command need not be
	 * sending. It never issues, records or extends a permit.
	 *
	 * Interface for exception items 4/6/8 (C1d): every condition that stops a
	 * permit from being used lives in `#permitUsable`; the pin and `notAfter`
	 * checks are there already, and further stop conditions belong there too.
	 */
	async #permitReadback(
		tx: Transaction,
		request: ConnectionInstallReadbackRequestV1,
	): Promise<"allowed" | "denied"> {
		const permit = request.permit;
		if (!permit || request.command) return "denied";
		const row = await this.#lockInstallation(
			tx,
			request.authorizationId,
			"share",
		);
		if (!row?.associationLocked || !row.template || !row.descriptor_digest)
			return "denied";
		const template = ConnectionRegistrationTemplateV1Schema.parse(row.template);
		// Every readback purpose checks the deployment's current system access
		// approval (§13.5.6 Worker 权威回读), the permit read included.
		try {
			verifyConnectionRegistrationTemplateV1(
				template,
				this.#policy.access,
				this.#policy.clientName,
			);
		} catch {
			return "denied";
		}
		const reference = request.reference;
		if (
			row.user_id !== request.principal.id ||
			!isDeepStrictEqual(template.principal, request.principal) ||
			row.confirmation_revision !== request.confirmationRevision ||
			row.template_digest !== request.templateDigest ||
			connectionRegistrationTemplateDigestV1(template) !==
				request.templateDigest ||
			!isDeepStrictEqual(template.target, request.target) ||
			row.supply_attempt_id !== request.supply.attemptId ||
			template.supply.ref !== request.supply.ref ||
			template.supply.revision !== request.supply.revision ||
			reference.agentId !== template.reference.agentId ||
			reference.conversationId !== template.reference.conversationId ||
			reference.sessionGeneration !== template.reference.sessionGeneration
		)
			return "denied";
		// Capture the original Worker claim before the directory lookup. A replacement
		// claim during that lookup cannot authorize this read.
		const [nativeClaim] = await tx.execute(sql`
			select lease_owner, delivery_fence::text,
				operation='conversation.native-capability.invoke.v1' and status='processing'
				and lease_owner is not null and delivery_fence > 0 and lease_expires_at > clock_timestamp() as active
			from platform.outbox_items
			where id=${`conversation:native-capability:${reference.executionId}`}
				and scope_type='conversation' and scope_id=${reference.conversationId}
		`);
		if (nativeClaim && nativeClaim.active !== true) return "denied";
		const current = await this.#facts(
			tx,
			request.principal.id,
			reference.executionId,
		);
		if (
			!current ||
			!isDeepStrictEqual(current.reference, reference) ||
			current.preparation.hostRef !== template.target.hostRef ||
			current.preparation.sandboxId !== template.target.sandboxId ||
			current.preparation.podUid !== template.target.podUid ||
			current.preparation.sessionGeneration !==
				template.target.sessionGeneration ||
			current.preparation.resourceFence !== template.target.resourceFence ||
			current.preparation.association.connectionAgentId !==
				template.association.connectionAgentId ||
			current.preparation.association.revision !== template.association.revision
		)
			return "denied";
		const [found] = await tx.execute(sql`
			select binding from platform.connection_manual_install_permits
			where id=${permit.id} and authorization_id=${request.authorizationId}
				and commit_digest=${permit.commitDigest} and descriptor_digest=${row.descriptor_digest as string}
		`);
		if (
			!found ||
			!isDeepStrictEqual(found.binding, {
				schemaVersion: 1,
				principal: template.principal,
				agentId: template.reference.agentId,
				conversationId: template.reference.conversationId,
				association: template.association,
				target: {
					hostRef: template.target.hostRef,
					sandboxId: template.target.sandboxId,
					podUid: template.target.podUid,
					sessionGeneration: template.target.sessionGeneration,
					resourceFence: template.target.resourceFence,
				},
			})
		)
			return "denied";
		// The directory read may have outlasted the permit or the current claim.
		await lockEmployeeConnectionPins(tx, row.user_id as string);
		const currentPermit = sql`${this.#permitUsable(permit.id, request.authorizationId)}
			and ${installationSessionHolds(current.reference, current.claim, current.preparation)}`;
		if (nativeClaim) {
			const native = await tx.execute(sql`
				select o.payload, allocation.details->'paseoStdioCandidate' as candidate,
					floor(extract(epoch from clock_timestamp()) * 1000)::double precision as checked_at_ms
				from platform.conversation_executions e
				join platform.outbox_items o on o.id='conversation:native-capability:' || e.execution_id
					and o.scope_type='conversation' and o.scope_id=e.conversation_id
				join platform.idempotency_records admission
					on admission.scope_type='conversation' and admission.scope_id=e.conversation_id
					and admission.actor_id=e.actor_id and admission.command_type='native-capability.invoke'
					and admission.status='completed'
					and admission.result #>> '{plan,executionId}'=e.execution_id
				join platform.conversation_audit_events allocation
					on allocation.conversation_id=e.conversation_id and allocation.agent_id=e.agent_id
					and allocation.actor_id=e.actor_id and allocation.action='conversation.sandbox.allocated'
					and allocation.details->>'sandboxId'=e.sandbox_id
					and allocation.details->'sessionGeneration'=to_jsonb(e.session_generation)
				where e.execution_id=${reference.executionId} and e.status='processing'
					and e.runtime_submit_protocol='v4' and e.original_operation_digest is not null
					and e.original_submit_host_session_ref=${template.target.hostRef}
					and e.accepted_original_host_session_ref=e.original_submit_host_session_ref
					and o.operation='conversation.native-capability.invoke.v1'
					and o.status='processing' and o.lease_owner=${nativeClaim.lease_owner as string | null}
					and o.delivery_fence=${nativeClaim.delivery_fence as string}::bigint
					and o.delivery_fence=e.delivery_fence and o.lease_expires_at > clock_timestamp()
					and not exists (select 1 from platform.conversation_stops stop
						where stop.execution_id=e.execution_id and stop.status='submitted')
					and o.payload->>'executionId'=e.execution_id
					and o.payload->>'conversationId'=e.conversation_id
					and o.payload->>'agentId'=e.agent_id and o.payload->>'actorId'=e.actor_id
					and o.payload->>'channelId'=e.channel_id and o.payload->>'turnId'=e.turn_id
					and o.payload->'sessionGeneration'=to_jsonb(e.session_generation)
					and admission.result #>> '{plan,authorizationRevision}'=e.authorization_revision
					and admission.result #>> '{plan,capability,name}'='connection-result'
					and admission.result #>> '{plan,capability,kind}'='skill'
					and admission.result #>> '{plan,capability,source,name}'='fixed-deployment'
					and admission.result #>> '{plan,capability,availability}'='discovered'
					and admission.result #> '{plan,capability,id}'=o.payload->'capabilityId'
					and admission.result #> '{plan,capability,directoryRevision}'=o.payload->'directoryRevision'
					and admission.result #> '{plan,capability,source,version}'=o.payload->'capabilitySourceVersion'
					and admission.result #>> '{plan,outbox,id}'=o.id
					and admission.result #>> '{plan,outbox,operation}'=o.operation
					and admission.result #>> '{plan,outbox,requestId}'=o.request_id
					and admission.result #>> '{plan,outbox,traceId}'=o.trace_id
					and admission.result #> '{plan,outbox,payload}'=o.payload
					and ${currentPermit}
			`);
			const binding = PaseoStdioCandidateIdentityV1Schema.safeParse(
				native[0]?.candidate,
			);
			const checkedAtMs = native[0]?.checked_at_ms;
			const skill = exactPayload(
				native[0]?.payload,
				"conversation.native-capability.invoke.v1",
			)?.nativeCapability;
			return native.length === 1 &&
				binding.success &&
				binding.data.sourceCommit &&
				typeof checkedAtMs === "number" &&
				binding.data.validUntil > checkedAtMs &&
				skill?.capabilityKind === "skill" &&
				skill.attachments === undefined
				? "allowed"
				: "denied";
		}
		// The acceptance audit is persisted with the native admission and survives
		// a missing outbox. An ordinary delivery cannot stand in for that origin.
		const [final] = await tx.execute(sql`
			select ${currentPermit}
				and exists (
					select 1 from platform.conversation_executions e
					join platform.outbox_items o on o.scope_id=e.conversation_id
						and o.payload->>'executionId'=e.execution_id
					where e.execution_id=${reference.executionId} and e.status='processing'
						and o.scope_type='conversation' and o.status='processing' and o.lease_owner is not null
						and o.lease_expires_at > clock_timestamp() and o.delivery_fence=e.delivery_fence
						and o.operation in ('conversation.turn.submit.v1','conversation.turn.regenerate.v1','conversation.turn.supplement.v1')
						and not exists (
							select 1 from platform.conversation_audit_events admission
							where admission.execution_id=e.execution_id and admission.conversation_id=e.conversation_id
								and admission.action='conversation.native_capability.accepted'
						)
				) as live
		`);
		return final?.live === true ? "allowed" : "denied";
	}

	/**
	 * When a committed permit may be used, at the database clock: it has not
	 * expired, the installation is still confirmed, registered, supplied and not
	 * being revoked, the logical confirm and its exchange completed, the
	 * first-pin receipt's pin is still active at the same revision (item 6) and
	 * the exception is live (item 8 `notAfter`).
	 */
	#permitUsable(permitId: string, authorizationId: string) {
		return sql`exists (select 1 from platform.connection_manual_install_permits t
			join platform.connection_installation_authorizations a on a.id=t.authorization_id
			join platform.connection_manual_installations m on m.authorization_id=a.id
			join platform.connection_installation_commands c on c.id=t.confirm_command_id
				and c.authorization_id=a.id and c.command='confirm' and c.status='completed'
			join platform.connection_installation_commands x on x.id=t.exchange_command_id
				and x.authorization_id=a.id and x.command='confirm_exchange' and x.status='completed'
			join platform.connection_principal_pin_receipts r on r.id=t.pin_receipt_id and r.authorization_id=a.id
			join platform.connection_principal_pins pin on pin.id=r.pin_id
				and pin.revision=r.pin_revision and pin.released_at is null
			where t.id=${permitId} and t.authorization_id=${authorizationId}
				and t.expires_at > clock_timestamp()
				and a.status='confirmed' and m.registration_state='registered'
				and m.supply_state='confirmed' and m.revoke_state='not_required'
				and m.descriptor_digest=t.descriptor_digest
				and ${connectionPrincipalPinPermitsSql(sql`pin`, sql`m.reauthorization`, this.#policy, { readExisting: true })})`;
	}

	/**
	 * Host→Worker authoritative readback (§13.5.6). Read-only: purpose `supply`
	 * matches the original persisted supply attempt; purpose `command` matches the
	 * signed command's own persisted `sending` record and wire digest.
	 */
	async readback(
		input: ConnectionInstallReadbackRequestV1,
	): Promise<"allowed" | "denied" | "unavailable"> {
		let request: ConnectionInstallReadbackRequestV1;
		try {
			request = ConnectionInstallReadbackRequestV1Schema.parse(input);
		} catch {
			return "denied";
		}
		try {
			return await this.#transaction(async (tx) => {
				if (request.purpose === "permit")
					return this.#permitReadback(tx, request);
				const row = await this.#lockInstallation(
					tx,
					request.authorizationId,
					"share",
				);
				if (!row?.associationLocked || !row.template || row.live !== true)
					return "denied";
				const authorization = this.#authorization(row);
				const template = ConnectionRegistrationTemplateV1Schema.parse(
					row.template,
				);
				if (
					row.user_id !== request.principal.id ||
					!isDeepStrictEqual(authorization.principal, request.principal) ||
					!isDeepStrictEqual(authorization.reference, request.reference) ||
					authorization.confirmationRevision !== request.confirmationRevision ||
					row.template_digest !== request.templateDigest ||
					connectionRegistrationTemplateDigestV1(template) !==
						request.templateDigest ||
					!isDeepStrictEqual(template.target, request.target) ||
					row.supply_attempt_id !== request.supply.attemptId ||
					template.supply.ref !== request.supply.ref ||
					template.supply.revision !== request.supply.revision
				)
					return "denied";
				const current = await this.#facts(
					tx,
					authorization.principal.id,
					authorization.reference.executionId,
				);
				if (
					!current ||
					!manualTemplateMatchesCurrentV1(
						this.#policy,
						template,
						authorization,
						current,
						row.registration_key_hash as string,
					)
				)
					return "denied";
				/**
				 * Final permit (§13.5.6 Worker 权威回读): the directory read may have
				 * outlasted the authorization or the installation Session binding, so both are
				 * rechecked at the database clock. Only the template's own claim and
				 * fence count; another live claim of the same Execution never does.
				 */
				const registrationResult = request.purpose === "registration_result";
				const permit = async (commandId?: string) => {
					// Compensation and already-sent registration results only resolve the original attempt.
					const cleanup =
						registrationResult ||
						request.command?.command === "revoke" ||
						(request.purpose === "supply" && row.revoke_state === "sending");
					if (!cleanup)
						await lockEmployeeConnectionPins(tx, authorization.principal.id);
					const [final] = await tx.execute(sql`
						select a.expires_at > clock_timestamp()
							and ${installationSessionHolds(template.reference, template.claim, template.target)}
							and ${cleanup ? sql`true` : this.#installationPinAllows()}
							and (${commandId === undefined} or exists (select 1 from platform.connection_installation_commands c
								where c.id=${commandId ?? null} and c.authorization_id=a.id and c.status='sending'
									and c.attempt_expires_at > clock_timestamp())) as live
						from platform.connection_installation_authorizations a
						join platform.connection_manual_installations m on m.authorization_id=a.id
						where a.id=${request.authorizationId}
					`);
					return final?.live === true ? "allowed" : "denied";
				};
				if (request.purpose === "supply_delivery")
					return row.status === "preparing" &&
						row.supply_state === "sending" &&
						row.registration_state === "pending"
						? permit()
						: "denied";
				if (request.purpose === "supply")
					return ["sending", "confirmed"].includes(
						row.supply_state as string,
					) &&
						(!["failed", "closed"].includes(row.registration_state as string) ||
							// The originating attempt's compensation DELETE still needs its supply.
							row.revoke_state === "sending")
						? permit()
						: "denied";
				const command = request.command;
				if (
					!command ||
					(registrationResult &&
						command.command !== "prepare" &&
						command.command !== "status")
				)
					return "denied";
				const supplyStatus = command.command === "supply_status";
				if (row.supply_state !== (supplyStatus ? "unknown" : "confirmed"))
					return "denied";
				const [persisted] = await tx.execute(sql`
					select command, status, attempt_id, attempt_owner, delivery_digest,
						attempt_expires_at > clock_timestamp() as live
					from platform.connection_installation_commands
					where id=${command.commandId} and authorization_id=${request.authorizationId}
					for share
				`);
				if (
					!persisted ||
					persisted.command !== (supplyStatus ? "status" : command.command) ||
					persisted.status !== "sending" ||
					persisted.live !== true ||
					persisted.attempt_id !== command.attemptId ||
					persisted.attempt_owner !== command.attemptOwner ||
					persisted.delivery_digest !== command.requestDigest ||
					command.registrationKeyHash !== row.registration_key_hash
				)
					return "denied";
				const binding = row.binding as { callback?: unknown };
				const allowed = () => permit(command.commandId);
				switch (command.command) {
					case "prepare":
					case "status":
						return (row.status === "preparing" ||
							(registrationResult && row.status === "revoked")) &&
							row.registration_state ===
								(command.command === "prepare" ? "sending" : "unknown")
							? allowed()
							: "denied";
					case "supply_status":
						return row.status === "preparing" &&
							row.registration_state === "pending"
							? allowed()
							: "denied";
					case "revoke":
						return row.revoke_state === "sending" ? allowed() : "denied";
					case "confirm_binding_readback": {
						// §13.5.6 exception confirm phase 1: read-only; the phase and its
						// logical confirm are sending for this attempt and the descriptor holds.
						const [phase] = await tx.execute(sql`
							select 1 from platform.connection_installation_commands p
							join platform.connection_installation_commands c on c.authorization_id=p.authorization_id
								and c.command='confirm' and c.status='sending'
								and c.attempt_id=p.attempt_id and c.attempt_owner=p.attempt_owner
								and p.idempotency_key='confirm-phase:' || c.id || ':confirm_binding_readback'
							where p.id=${command.commandId}`);
						return phase &&
							row.status === "confirmed" &&
							row.registration_state === "registered" &&
							row.revoke_state === "not_required" &&
							row.descriptor_digest !== null &&
							command.descriptorDigest === row.descriptor_digest
							? allowed()
							: "denied";
					}
					case "confirm_exchange": {
						// §13.5.6 exception confirm phase 2: read-only. The phase and its
						// logical confirm are sending for this attempt, the phase was opened
						// with exactly this confirm's first-pin receipt, that receipt is still
						// committed for the same attempt, claim and fence, its pin is active
						// at the same revision and phase 1 completed. Nothing here writes.
						// The pin must still back permits (§13.5.1 items 4, 6 and 8), so a
						// suspended, overdue, inconsistent, releasing or expired pin
						// exchanges nothing.
						const receipt = command.pinReceipt;
						if (!receipt) return "denied";
						const [phase] = await tx.execute(sql`
							select p.request_digest, c.id as confirm_id
							from platform.connection_installation_commands p
							join platform.connection_installation_commands c on c.authorization_id=p.authorization_id
								and c.command='confirm' and c.status='sending'
								and c.attempt_id=p.attempt_id and c.attempt_owner=p.attempt_owner
								and p.idempotency_key='confirm-phase:' || c.id || ':confirm_exchange'
							join platform.connection_principal_pin_receipts r on r.id=${receipt.id}
								and r.authorization_id=p.authorization_id and r.confirm_command_id=c.id
								and r.candidate_digest=${receipt.candidateDigest}
								and r.attempt_id=p.attempt_id and r.claim_owner=p.attempt_owner
								and r.claim_fence=${template.claim.fence} and r.expires_at > clock_timestamp()
							join platform.connection_principal_pins pin on pin.id=r.pin_id
								and pin.revision=r.pin_revision and pin.released_at is null
							join platform.connection_manual_installations m on m.authorization_id=r.authorization_id
								and ${connectionPrincipalPinPermitsSql(sql`pin`, sql`m.reauthorization`, this.#policy)}
							join platform.connection_installation_commands b on b.id=r.phase_command_id
								and b.authorization_id=p.authorization_id and b.command='confirm_binding_readback'
								and b.status='completed'
								and b.idempotency_key='confirm-phase:' || c.id || ':confirm_binding_readback'
							where p.id=${command.commandId} and p.command='confirm_exchange'`);
						return phase &&
							phase.request_digest ===
								sha256(
									JSON.stringify([
										"confirm_exchange",
										phase.confirm_id,
										request.authorizationId,
										receipt.id,
										receipt.candidateDigest,
									]),
								) &&
							row.status === "confirmed" &&
							row.registration_state === "registered" &&
							row.revoke_state === "not_required" &&
							row.descriptor_digest !== null &&
							command.descriptorDigest === row.descriptor_digest
							? allowed()
							: "denied";
					}
					case "begin":
					case "begin_status": {
						if (
							!["awaiting_confirmation", "confirmed"].includes(
								row.status as string,
							) ||
							row.registration_state !== "registered" ||
							!row.configuration ||
							!row.receipt ||
							!row.descriptor_digest ||
							binding.callback !== undefined
						)
							return "denied";
						if (command.command === "begin_status") return allowed();
						const configuration = RuntimeOAuthConfigurationV1Schema.parse(
							row.configuration,
						);
						const receipt = ConnectionRegistrationReceiptV1Schema.parse(
							row.receipt,
						);
						return command.configurationDigest ===
							connectionInstallConfigurationDigestV1(configuration) &&
							command.receiptDigest ===
								connectionRegistrationReceiptDigestV1(receipt) &&
							command.descriptorDigest === row.descriptor_digest
							? allowed()
							: "denied";
					}
				}
			});
		} catch {
			return "unavailable";
		}
	}

	/** Current manual facts for one original Execution (Worker template building). */
	async current(
		userId: string,
		executionId: string,
	): Promise<ConnectionManualInstallationCurrentV1 | null> {
		return this.#transaction((tx) => this.#facts(tx, userId, executionId));
	}

	close() {
		return this.#client.end();
	}
}
