import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ConnectionRegistrationTemplateV1Schema } from "@agent-infra/contracts/runtime";
import {
	connectionRegistrationKeyHashV1,
	connectionRegistrationTemplateDigestV1,
	matchConnectionRegistrationReceiptV1,
} from "@agent-infra/contracts/runtime/connection-install-node";
import {
	type ConnectionHistoricalRevocationTargetV1,
	type ConnectionPrincipalPinAdministrationStoreV1,
	connectionInstallationCallbackLeaseMs,
	parseConnectionHistoricalRevocationReceiptV1,
} from "@agent-infra/platform-core";
import { sql } from "drizzle-orm";
import {
	admitHistoricalReceipt,
	historicalSourceScope,
	lockHistoricalReceiptSources,
	trustedHistoricalReceipt,
} from "./connection-historical-revocation-trust.js";
import {
	connectionManualCommandEligibleSql,
	templateSessionHolds,
} from "./connection-manual-installation-store.js";
import { readLockedManualConsumers } from "./connection-manual-installations.js";
import type { ConnectionPrincipalPinTransactionV1 } from "./connection-principal-pin-rules.js";

type Transaction = ConnectionPrincipalPinTransactionV1;
type ArchiveInput = Parameters<
	ConnectionPrincipalPinAdministrationStoreV1["archiveRevocation"]
>[0];
type Target = ConnectionHistoricalRevocationTargetV1;
type CommandRow = {
	id: string;
	command: string;
	status: string;
	idempotency_key: string;
	request_digest: string;
	attempt_id: string | null;
	leased: boolean | null;
	last_possible_delivery_ms: string;
	claimable: boolean;
};

/** Use the same lock order as the delivery and association retirement transactions. */
async function original(tx: Transaction, authorizationId: string) {
	const [association] =
		await tx.execute(sql`select s.association_revision from platform.connection_manual_associations s
		join platform.connection_manual_installations m on m.agent_id=s.agent_id
		where m.authorization_id=${authorizationId} for share of s`);
	const [row] = await tx.execute(sql`
		select a.id, a.revision as authorization_revision, a.status, a.confirmation_revision,
			a.expires_at <= clock_timestamp() as expired, a.binding, m.revision, m.agent_id, m.user_id,
			case a.binding #>> '{callback,status}'
				when 'sending' then (a.binding #>> '{callback,attemptExpiresAt}')::numeric
				when 'delivered' then ceil(extract(epoch from a.updated_at) * 1000)
				-- Settlement removes the attempt deadline. An unknown forward may have used its full lease.
				when 'unknown' then ceil(extract(epoch from a.updated_at) * 1000) + ${connectionInstallationCallbackLeaseMs}::bigint
			end as callback_deadline_ms,
			m.execution_id, m.connection_agent_id, m.association_revision, m.template, m.template_digest,
			m.registration_key, m.registration_key_hash, m.registration_state, m.revoke_state,
			m.receipt, m.consumer_id, m.client_id, m.instance_id, m.supply_state
		from platform.connection_installation_authorizations a
		join platform.connection_manual_installations m on m.authorization_id=a.id
			and m.user_id=a.user_id and m.execution_id=a.execution_id
		where a.id=${authorizationId} and (
			a.binding #>> '{callback,status}' is distinct from 'sending'
			or (a.binding #>> '{callback,attemptExpiresAt}')::numeric <= extract(epoch from clock_timestamp()) * 1000
		) for update of a, m
	`);
	if (!row) return null;

	// The authorization lock prevents a new employee command from appearing after this read.
	const commands: CommandRow[] =
		await tx.execute(sql`select c.id, c.command, c.status, c.idempotency_key, c.request_digest,
			c.attempt_id, c.attempt_expires_at > clock_timestamp() as leased,
			ceil(extract(epoch from greatest(c.updated_at,
				case when c.status='unknown' then c.attempt_expires_at end)) * 1000)::bigint as last_possible_delivery_ms,
		(${connectionManualCommandEligibleSql} and ${templateSessionHolds(row.template)}) as claimable
		from platform.connection_installation_commands c
		join platform.connection_installation_authorizations a on a.id=c.authorization_id
		join platform.connection_manual_installations m on m.authorization_id=c.authorization_id
		where c.authorization_id=${authorizationId} order by c.id for update of c`);
	const preparing = row.status === "preparing";
	if (
		(!preparing && row.status !== "revoked" && row.status !== "expired") ||
		commands.some(
			(c) =>
				c.status === "sending" ||
				(c.status === "pending" &&
					(c.attempt_id !== null || c.claimable === true)),
		) ||
		(row.registration_state !== "unknown" && row.revoke_state !== "unknown")
	)
		return null;
	const fixed = ConnectionRegistrationTemplateV1Schema.safeParse(row.template);
	if (!fixed.success || typeof row.registration_key !== "string") return null;
	const template = fixed.data;
	const binding = row.binding as { principal: unknown; reference: unknown };
	if (
		template.authorizationId !== authorizationId ||
		template.confirmationRevision !== row.confirmation_revision ||
		template.reference.executionId !== row.execution_id ||
		template.reference.agentId !== row.agent_id ||
		template.principal.id !== row.user_id ||
		!isDeepStrictEqual(template.principal, binding.principal) ||
		!isDeepStrictEqual(template.reference, binding.reference) ||
		template.association.connectionAgentId !== row.connection_agent_id ||
		template.association.revision !== Number(row.association_revision) ||
		connectionRegistrationTemplateDigestV1(template) !== row.template_digest ||
		template.registration.registrationKeyHash !== row.registration_key_hash ||
		connectionRegistrationKeyHashV1(row.registration_key) !==
			row.registration_key_hash
	)
		return null;

	if (preparing && row.expired !== true) {
		// Temporary Host unavailability cannot prove that its original authority ended.
		const [authority] = await tx.execute(sql`select exists (
			select 1 from platform.conversations c where c.id=${template.reference.conversationId}
				and c.agent_id=${template.reference.agentId} and c.session_generation > ${template.reference.sessionGeneration}
			union all select 1 from platform.session_sandbox_allocations s where s.sandbox_id=${template.target.sandboxId}
				and s.resource_fence > ${template.target.resourceFence}
			union all select 1 from platform.task_authorization_records t where t.execution_id=${template.reference.executionId}
				and t.revoked_at is not null
			union all select 1 from platform.connection_manual_associations s where s.agent_id=${row.agent_id as string}
				and s.association_revision > ${template.association.revision}) as superseded`);
		if (authority?.superseded !== true) return null;
	}
	// Delivery can mark a command unknown while its original lease is still held.
	// A settled response already proved the local command finished; an unknown attempt
	// with an unexpired lease might still be on the wire.
	if (commands.some((c) => c.status === "unknown" && c.leased === true))
		return null;
	const revokes = commands.filter((c) => c.command === "revoke");
	const originals = revokes.length
		? revokes
		: commands.filter((c) => c.command === "prepare");
	if (originals.length !== 1) return null;
	const command = originals[0];
	if (
		!command ||
		(command.command === "revoke" &&
			(command.idempotency_key !== `manual-revoke:${authorizationId}` ||
				row.revoke_state !== "unknown"))
	)
		return null;
	const registered =
		row.receipt === null
			? undefined
			: matchConnectionRegistrationReceiptV1(
					row.receipt,
					template,
					row.registration_key,
				);
	if (row.receipt !== null && !registered) return null;
	// Owner retirement can close a registered installation without issuing a DELETE.
	// Its settled prepare is the original command that identifies the remote object.
	const retiredRegistration =
		command.command === "prepare" &&
		command.status === "completed" &&
		row.status === "revoked" &&
		row.registration_state === "registered" &&
		row.revoke_state === "unknown" &&
		row.supply_state === "closed" &&
		registered !== undefined &&
		(!association ||
			Number(association.association_revision) > template.association.revision);
	if (command.status !== "unknown" && !retiredRegistration) return null;
	if (
		(row.consumer_id !== null && row.consumer_id !== registered?.consumerId) ||
		(row.client_id !== null && row.client_id !== registered?.clientId) ||
		(row.instance_id !== null && row.instance_id !== registered?.instanceId)
	)
		return null;
	// A lost registration response still belongs to the Consumer already proven
	// for its original association. Hold the Worker settlement lock through commit.
	const verifiedConsumers = registered
		? []
		: await readLockedManualConsumers(
				tx,
				template.reference.agentId,
				template.association.revision,
				authorizationId,
			);
	if (verifiedConsumers && verifiedConsumers.length > 1) return null;
	const target: Target = {
		authorizationId,
		authorizationRevision: Number(row.authorization_revision),
		installationRevision: Number(row.revision),
		confirmationRevision: template.confirmationRevision,
		associationRevision: template.association.revision,
		userId: template.principal.id,
		agentId: template.reference.agentId,
		connectionAgentId: template.association.connectionAgentId,
		templateDigest: row.template_digest as string,
		registrationKeyHash: template.registration.registrationKeyHash,
		command: command.command as Target["command"],
		commandStatus: retiredRegistration ? "completed" : "unknown",
		commandId: command.id as string,
		commandKeyHash: createHash("sha256")
			.update(command.idempotency_key as string)
			.digest("hex"),
		commandRequestDigest: command.request_digest as string,
		consumerId: registered?.consumerId ?? verifiedConsumers?.[0] ?? null,
		clientId: registered?.clientId ?? null,
		instanceId: registered?.instanceId ?? null,
	};
	// A later delivery (including a status readback) makes an older observation unsuitable.
	const lastCommandDelivery = Math.max(
		...commands
			.filter((c) => c.attempt_id !== null || c.id === command.id)
			.map((c) => Number(c.last_possible_delivery_ms)),
	);
	return {
		target,
		preparing,
		lastCommandDelivery,
		callbackDeadline: Number(row.callback_deadline_ms),
	};
}

export async function readHistoricalRevocationTarget(
	tx: Transaction,
	authorizationId: string,
) {
	return (await original(tx, authorizationId))?.target ?? null;
}

export async function archiveHistoricalRevocation(
	tx: Transaction,
	input: ArchiveInput,
): ReturnType<
	ConnectionPrincipalPinAdministrationStoreV1["archiveRevocation"]
> {
	const current = await original(tx, input.target.authorizationId);
	if (!current) return { outcome: "not_found" };
	const [previous] =
		await tx.execute(sql`select r.id, r.target, r.evidence, r.closed_during_archive
		from platform.connection_historical_revocation_receipts r
		where r.authorization_id=${current.target.authorizationId}
			and not exists (select 1 from platform.connection_historical_revocation_receipts later
				where later.supersedes_id=r.id)`);
	const receipt = parseConnectionHistoricalRevocationReceiptV1(
		input.receipt,
		input.receipt.sourceReference,
		current.target,
	);
	if (!receipt) return { outcome: "stale" };
	const previousId = (previous?.id as string | undefined) ?? null;
	const evidence = JSON.stringify(receipt);
	const locked = await lockHistoricalReceiptSources(
		tx,
		sql`
		select ${historicalSourceScope(sql`r.evidence`)} as scope
		from platform.connection_historical_revocation_receipts r where r.id=${previousId}
		union select ${historicalSourceScope(sql`(${evidence}::jsonb)`)} as scope
	`,
	);
	const previousEvidence = previous?.evidence as
		| Record<string, unknown>
		| undefined;
	const sameReference =
		previousEvidence?.sourceReference === receipt.sourceReference;
	if (sameReference && previousId) {
		const originalTarget = previous.target as Target;
		const archivedTarget =
			previous.closed_during_archive === true
				? {
						...originalTarget,
						authorizationRevision: originalTarget.authorizationRevision + 1,
						installationRevision: originalTarget.installationRevision + 1,
					}
				: originalTarget;
		const sameTarget =
			isDeepStrictEqual(current.target, archivedTarget) &&
			(isDeepStrictEqual(input.target, archivedTarget) ||
				isDeepStrictEqual(input.target, originalTarget));
		const priorTrust =
			await tx.execute(sql`select ${trustedHistoricalReceipt(sql`evidence`, locked)} as trusted
			from platform.connection_historical_revocation_receipts where id=${previousId}`);
		return sameTarget &&
			priorTrust[0]?.trusted === true &&
			Date.parse(receipt.observedAt) >=
				Math.max(
					current.lastCommandDelivery,
					previous.closed_during_archive === true
						? 0
						: current.callbackDeadline,
				) &&
			isDeepStrictEqual(
				{ ...previousEvidence, approvalRevision: receipt.approvalRevision },
				receipt,
			)
			? { outcome: "recorded", receiptId: previousId }
			: { outcome: "stale" };
	}
	if (
		!isDeepStrictEqual(current.target, input.target) ||
		Date.parse(receipt.observedAt) <
			Math.max(current.lastCommandDelivery, current.callbackDeadline)
	)
		return { outcome: "stale" };
	if (previousId) {
		const [prior] =
			await tx.execute(sql`select ${trustedHistoricalReceipt(sql`evidence`, locked)} as trusted
			from platform.connection_historical_revocation_receipts where id=${previousId}`);
		if (prior?.trusted !== false) return { outcome: "stale" };
	}
	if (!(await admitHistoricalReceipt(tx, receipt))) return { outcome: "stale" };
	const receiptId = randomUUID();
	const [inserted] =
		await tx.execute(sql`insert into platform.connection_historical_revocation_receipts
		(id, authorization_id, command_id, target, evidence, administrator_id, supersedes_id, closed_during_archive)
		values (${receiptId}, ${current.target.authorizationId}, ${current.target.commandId},
			${JSON.stringify(current.target)}::jsonb, ${evidence}::jsonb, ${input.administratorId},
			${previousId}, ${current.preparing})
		on conflict do nothing returning id`);
	if (!inserted) return { outcome: "stale" };
	if (current.preparing) {
		await tx.execute(sql`update platform.connection_installation_authorizations set status='revoked',
			revision=revision+1, updated_at=clock_timestamp() where id=${current.target.authorizationId}`);
		await tx.execute(sql`update platform.connection_manual_installations set supply_state='closed', revoke_state='unknown',
			revision=revision+1, updated_at=clock_timestamp() where authorization_id=${current.target.authorizationId}`);
	}
	await tx.execute(sql`insert into platform.audit_events
		(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details)
		values (${randomUUID()}, ${input.traceId}, 'user', ${input.administratorId}, 'connection.installation.historical_revocation_archived',
			'connection_installation', ${current.target.authorizationId}, 'succeeded', ${input.requestId},
			${JSON.stringify({
				receiptId,
				commandId: current.target.commandId,
				supersedesId: previousId,
				sourceContract: receipt.sourceContract,
				sourceReference: receipt.sourceReference,
				publisherId: receipt.publisherId,
				sourceEnvironment: receipt.sourceEnvironment,
				audience: receipt.audience,
				kid: receipt.kid,
				approvalRevision: receipt.approvalRevision,
				jwsDigest: receipt.jwsDigest,
			})}::jsonb)`);
	return { outcome: "recorded", receiptId };
}
