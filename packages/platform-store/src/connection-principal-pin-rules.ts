import { createHash, randomUUID } from "node:crypto";

import { type SQL, sql } from "drizzle-orm";
import type { PgTransaction } from "drizzle-orm/pg-core";
import {
	historicalSourceScope,
	lockHistoricalReceiptSources,
	trustedHistoricalReceipt,
} from "./connection-historical-revocation-trust.js";
import type { ConnectionManualInstallationPolicyV1 } from "./connection-manual-installations.js";

// biome-ignore lint/suspicious/noExplicitAny: drizzle's transaction generics are internal here.
export type ConnectionPrincipalPinTransactionV1 = PgTransaction<any, any, any>;

type Transaction = ConnectionPrincipalPinTransactionV1;

function sha256(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

/** The active pin, independent of its historical cleanup boundaries. */
const trustedPin = (
	pin: SQL,
	legacyReader = sql`false`,
) => sql`(${pin}.released_at is null
	and (${pin}.suspended_at is null or ${legacyReader}) and ${pin}.verification_state <> 'mismatch')`;

const overdueBoundary = (pin: SQL) => sql`case
	when ${pin}.verification_state = 'pending' and ${pin}.verification_deadline <= clock_timestamp()
	then extract(epoch from ${pin}.verification_deadline) end`;

const releaseBoundary = (pin: SQL) =>
	sql`extract(epoch from ${pin}.release_requested_at)`;

/** Database timestamps remain exact across services and JS timestamp round-trips. */
const reauthorizationScope = (pin: SQL) => sql`jsonb_build_object(
	'pinId', ${pin}.id, 'pinRevision', ${pin}.revision,
	'overdueDeadline', ${overdueBoundary(pin)}, 'releaseRequestedAt', ${releaseBoundary(pin)})`;

const needsReauthorization = (pin: SQL) =>
	sql`(${pin}.release_requested_at is not null or (${overdueBoundary(pin)}) is not null)`;

/** The exception's `notAfter` against the database clock (§13.5.1 item 8). */
export function connectionManualExceptionLiveV1(
	policy: ConnectionManualInstallationPolicyV1,
) {
	return sql`${policy.dynamic.principalMapping.notAfter}::timestamptz > clock_timestamp()`;
}

/** §13.5.7: use only the same persisted pin and cleanup boundaries. */
export function connectionPrincipalPinPermitsSql(
	pin: SQL,
	scope: SQL,
	policy: ConnectionManualInstallationPolicyV1,
	options: { readonly readExisting?: boolean } = {},
) {
	// Only legacy permits keep their existing lifetime on a conflict suspension.
	const legacyReader = options.readExisting ? sql`${scope} is null` : undefined;
	return sql`(${trustedPin(pin, legacyReader)} and
		(case when ${needsReauthorization(pin)} then
			${pin}.issuer=${policy.access.system.issuer} and
			coalesce(${scope}=${reauthorizationScope(pin)}, false)
		else ${scope} is null end) and ${connectionManualExceptionLiveV1(policy)})`;
}

/** Wait for concurrent pin decisions before evaluating time-limited attempt or Session fences. */
export async function lockEmployeeConnectionPins(
	tx: Transaction,
	userId: string,
) {
	await tx.execute(sql`select id from platform.connection_principal_pins
		where user_id=${userId} and released_at is null order by id for share`);
}

/** Evaluate the current pin at the same gate as the original installation binding. */
export function connectionEmployeePinAllowsInstallationSql(
	userId: SQL,
	scope: SQL,
	policy: ConnectionManualInstallationPolicyV1,
) {
	return sql`(not exists (select 1 from platform.connection_principal_pins p
		where p.user_id=${userId} and p.released_at is null
			and not ${connectionPrincipalPinPermitsSql(sql`p`, scope, policy)})
		and (${scope} is null or exists (select 1 from platform.connection_principal_pins p
			where p.user_id=${userId} and p.id=${scope}->>'pinId' and p.released_at is null)))`;
}

const activeInstall = sql`a.status in ('preparing', 'awaiting_confirmation', 'confirmed')`;

const beforeOverdue = (pin: SQL) => sql`not coalesce(
	m.reauthorization->>'pinId'=${pin}.id
	and m.reauthorization->'overdueDeadline'=to_jsonb(extract(epoch from ${pin}.verification_deadline)), false)`;

const beforeRelease = (
	pin: SQL,
) => sql`(${pin}.verification_state='mismatch' or not coalesce(
	m.reauthorization->>'pinId'=${pin}.id
	and m.reauthorization->'releaseRequestedAt'=to_jsonb(${releaseBoundary(pin)}), false))`;

const hasOpenInstallations = (pin: SQL, scope: SQL) =>
	sql`exists (select 1 from platform.connection_manual_installations m
		join platform.connection_installation_authorizations a on a.id=m.authorization_id
		where m.user_id=${pin}.user_id and ${activeInstall} and ${scope})`;

/** Admit a fresh authorization only after its affected predecessors are closed locally. */
export function connectionReauthorizationScopeSql(
	userId: string,
	policy: ConnectionManualInstallationPolicyV1,
) {
	const pin = sql`p`;
	return sql`(select ${reauthorizationScope(pin)}
		from platform.connection_principal_pins p
		where p.user_id=${userId} and p.issuer=${policy.access.system.issuer}
			and ${trustedPin(pin)} and ${needsReauthorization(pin)}
			and not ${hasOpenInstallations(
				pin,
				sql`(
				((${overdueBoundary(pin)}) is not null and ${beforeOverdue(pin)})
				or (p.release_requested_at is not null and ${beforeRelease(pin)}))`,
			)})`;
}

/** First-pin verification deadline: database clock plus the approved window. */
export function connectionPrincipalPinDeadlineSql(
	policy: ConnectionManualInstallationPolicyV1,
) {
	return sql`clock_timestamp() + make_interval(hours => ${policy.dynamic.principalMapping.verificationWindowHours}::int)`;
}

const pinRow = sql`connection_principal_pins`;

/**
 * The pin's user still has an installation that may hold a client without a
 * settled revoke: an unsettled revoke, or a live installation whose
 * registration is in flight, unknown or registered. An unknown registration
 * waits for its original-key status verification; it never counts as absent.
 */
const userHasOutstanding = (
	locked?: readonly unknown[],
) => sql`exists (select 1 from platform.connection_manual_installations m
	join platform.connection_installation_authorizations a on a.id=m.authorization_id
	where m.user_id=connection_principal_pins.user_id
		and (m.revoke_state in ('pending', 'sending', 'unknown')
			or (m.revoke_state='not_required' and m.registration_state in ('sending','registered','unknown'))
			or (${activeInstall} and m.reauthorization->>'pinId'=connection_principal_pins.id))
		and not exists (select 1 from platform.connection_historical_revocation_receipts r
			join platform.connection_installation_commands c on c.id=r.command_id
				and c.authorization_id=r.authorization_id and c.status=r.target->>'commandStatus'
			where r.authorization_id=m.authorization_id and a.status in ('revoked','expired')
				and m.revoke_state in ('not_required','unknown')
				and ${trustedHistoricalReceipt(sql`r.evidence`, locked)}
				and not exists (select 1 from platform.connection_historical_revocation_receipts successor
					where successor.supersedes_id=r.id)
				and a.revision=(r.target->>'authorizationRevision')::bigint + r.closed_during_archive::integer
				and m.revision=(r.target->>'installationRevision')::bigint + r.closed_during_archive::integer
				and not exists (select 1 from platform.connection_installation_commands later
					where later.authorization_id=m.authorization_id
						and later.command in ('prepare','revoke') and later.status in ('pending','sending','unknown')
						and later.updated_at>(r.evidence->>'observedAt')::timestamptz)
				and r.target->>'registrationKeyHash'=m.registration_key_hash
				and r.target->>'connectionAgentId'=m.connection_agent_id
				and r.target->>'associationRevision'=m.association_revision::text))`;

export async function connectionPinHasOutstandingRevocations(
	tx: Transaction,
	pinId: string,
	userId: string,
) {
	const locked = await lockHistoricalReceiptSources(
		tx,
		sql`
		select ${historicalSourceScope(sql`r.evidence`)} as scope
		from platform.connection_historical_revocation_receipts r
		join platform.connection_manual_installations m on m.authorization_id=r.authorization_id
		where m.user_id=${userId}`,
	);
	const [outstanding] = await tx.execute(sql`
		select (${hasOpenInstallations(pinRow, sql`true`)} or ${userHasOutstanding(locked)}) as open
		from platform.connection_principal_pins where id=${pinId}
	`);
	return outstanding?.open !== false;
}

/** Enforce the original cutoff, and send compensation only to a known original client. */
export async function closeConnectionExceptionInstallationsV1(
	tx: Transaction,
	input: {
		readonly reason: string;
		readonly limit?: number;
		readonly pin?: {
			readonly id: string;
			readonly boundary: "overdue" | "release";
		};
		readonly terminalStatus?: "revoked" | "expired";
	},
): Promise<number> {
	const terminalStatus = input.terminalStatus ?? "revoked";
	const eligible =
		terminalStatus === "expired"
			? sql`a.status = 'awaiting_confirmation' and a.expires_at <= clock_timestamp()
				and m.revoke_state='not_required' and m.registration_state='registered'`
			: activeInstall;
	const boundary = input.pin?.boundary;
	const scope = input.pin
		? sql`exists (select 1 from platform.connection_principal_pins p where p.id=${input.pin.id}
			and p.user_id=m.user_id and ${boundary === "overdue" ? beforeOverdue(sql`p`) : beforeRelease(sql`p`)})`
		: sql`true`;
	const closed = await tx.execute(sql`
		select a.id, (m.registration_state='registered' and m.revoke_state='not_required') as revoke
		from platform.connection_installation_authorizations a
		join platform.connection_manual_installations m on m.authorization_id=a.id
		where ${eligible} and ${scope}
		order by a.id
		limit ${input.limit ?? 64}
		for update of a, m skip locked
	`);
	for (const { id, revoke } of closed) {
		const authorizationId = id as string;
		await tx.execute(sql`
			update platform.connection_installation_authorizations set status=${terminalStatus}, revision=revision+1,
				updated_at=clock_timestamp() where id=${authorizationId}
		`);
		await tx.execute(sql`
			update platform.connection_installation_commands set status='rejected', updated_at=clock_timestamp()
			where authorization_id=${authorizationId} and status='pending' and attempt_id is null
				and command <> 'revoke'
		`);
		if (revoke === true) {
			await tx.execute(sql`
				update platform.connection_manual_installations set revoke_state='pending', revision=revision+1,
					updated_at=clock_timestamp() where authorization_id=${authorizationId} and revoke_state='not_required'
			`);
			await tx.execute(sql`
				insert into platform.connection_installation_commands
					(id, authorization_id, command, idempotency_key, request_digest, status)
				values (${randomUUID()}, ${authorizationId}, 'revoke', ${`manual-revoke:${authorizationId}`},
					${sha256(JSON.stringify(["revoke", input.reason, authorizationId]))}, 'pending')
				on conflict (authorization_id, command, idempotency_key) do nothing
			`);
		}
		if (terminalStatus === "expired")
			await recordConnectionInstallationExpiryV1(tx, authorizationId);
	}
	return closed.length;
}

export async function recordConnectionInstallationExpiryV1(
	tx: Transaction,
	authorizationId: string,
) {
	const id = randomUUID();
	await tx.execute(sql`
		insert into platform.audit_events
			(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details)
		select ${id}, ${id}, 'system', 'platform-worker', 'connection.installation.expired',
			'agent', m.agent_id, 'succeeded', ${id},
			jsonb_build_object('authorizationId', m.authorization_id, 'reason', 'authorization-expired')
		from platform.connection_manual_installations m where m.authorization_id=${authorizationId}
	`);
}

export async function insertConnectionPrincipalPinAuditV1(
	tx: Transaction,
	input: {
		readonly action: string;
		readonly pinId: string;
		readonly actor: { readonly type: "user" | "system"; readonly id: string };
		readonly outcome: "succeeded" | "rejected" | "failed";
		readonly requestId?: string;
		readonly traceId?: string;
		readonly details: Record<string, unknown>;
	},
) {
	const id = randomUUID();
	await tx.execute(sql`
		insert into platform.audit_events
			(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details)
		values (${id}, ${input.traceId ?? id}, ${input.actor.type}, ${input.actor.id},
			${`connection.principal_pin.${input.action}`}, 'connection_principal_pin', ${input.pinId},
			${input.outcome}, ${input.requestId ?? id}, ${JSON.stringify(input.details)}::jsonb)
	`);
}

/**
 * One bounded pass of the exception item 4 and 8 rules, run with the drain's
 * recovery sweep (§13.5.1):
 *
 * - past `notAfter`, every confirmed exception installation closes and revokes;
 * - a pin still "主体待核对" past its deadline closes and revokes the user's
 *   exception installations and is marked overdue once; it stays pinned and is
 *   released only by the audited unpin (item 6);
 * - a requested release completes only after every installation of the user
 *   is closed and its revoke settled; an unknown revoke keeps the pin until it
 *   is verified with the original key.
 */
export async function sweepConnectionPrincipalPinRulesV1(
	tx: Transaction,
	policy: ConnectionManualInstallationPolicyV1,
) {
	const [expired] = await tx.execute(sql`
		select ${policy.dynamic.principalMapping.notAfter}::timestamptz <= clock_timestamp() as past
	`);
	if (expired?.past === true)
		await closeConnectionExceptionInstallationsV1(tx, {
			reason: "exception-expired",
		});
	// An overdue pin already marked and with nothing left to close drops out of
	// the candidates, so a batch never keeps re-selecting the same pins.
	const overdue = await tx.execute(sql`
		select id, user_id, overdue_at from platform.connection_principal_pins
		where released_at is null and verification_state='pending'
			and verification_deadline <= clock_timestamp()
			and (overdue_at is null or ${hasOpenInstallations(pinRow, beforeOverdue(pinRow))})
		order by id limit 32
		for update skip locked
	`);
	for (const pin of overdue) {
		await closeConnectionExceptionInstallationsV1(tx, {
			pin: { id: pin.id as string, boundary: "overdue" },
			reason: "principal-verification-overdue",
		});
		if (pin.overdue_at === null) {
			await tx.execute(sql`
				update platform.connection_principal_pins set overdue_at=clock_timestamp()
				where id=${pin.id as string} and overdue_at is null
			`);
			await insertConnectionPrincipalPinAuditV1(tx, {
				action: "verification_overdue",
				pinId: pin.id as string,
				actor: { type: "system", id: "platform-worker" },
				outcome: "succeeded",
				details: { userId: pin.user_id },
			});
		}
	}
	// Only releases this pass can advance: something left to close, or nothing
	// outstanding. A pin waiting on an unsettled revoke does not hold a slot.
	const releasing = await tx.execute(sql`
		select id, user_id, release_reason from platform.connection_principal_pins
		where released_at is null and release_requested_at is not null
			and (${hasOpenInstallations(pinRow, beforeRelease(pinRow))} or not ${userHasOutstanding()})
		order by id limit 32
		for update skip locked
	`);
	for (const pin of releasing) {
		const userId = pin.user_id as string;
		await closeConnectionExceptionInstallationsV1(tx, {
			pin: { id: pin.id as string, boundary: "release" },
			reason: "principal-pin-release",
		});
		if (
			await connectionPinHasOutstandingRevocations(tx, pin.id as string, userId)
		)
			continue;
		const released = await tx.execute(sql`
			update platform.connection_principal_pins set released_at=clock_timestamp(), revision=revision+1
			where id=${pin.id as string} and released_at is null and release_requested_at is not null
			returning id
		`);
		if (released.length === 1)
			await insertConnectionPrincipalPinAuditV1(tx, {
				action: "released",
				pinId: pin.id as string,
				actor: { type: "system", id: "platform-worker" },
				outcome: "succeeded",
				details: { userId, reason: pin.release_reason },
			});
	}
}
