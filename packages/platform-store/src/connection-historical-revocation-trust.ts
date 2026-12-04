import { randomUUID } from "node:crypto";
import {
	ConnectionHistoricalRevocationDistrustV1Schema,
	type ConnectionHistoricalRevocationScopeV1,
	ConnectionHistoricalRevocationScopeV1Schema,
} from "@agent-infra/contracts/runtime";
import {
	type ConnectionHistoricalRevocationReceiptV1,
	ConnectionInstallationErrorV1,
	type ConnectionPrincipalPinAdministrationStoreV1,
} from "@agent-infra/platform-core";
import { type SQL, sql } from "drizzle-orm";
import type { ConnectionPrincipalPinTransactionV1 } from "./connection-principal-pin-rules.js";

type Transaction = Pick<ConnectionPrincipalPinTransactionV1, "execute">;

function scopeValues(scope: ConnectionHistoricalRevocationScopeV1) {
	return [scope.publisherId, scope.sourceEnvironment, scope.audience];
}

export function historicalSourceScope(evidence: SQL) {
	return sql`jsonb_build_array(${evidence}->>'publisherId', ${evidence}->>'sourceEnvironment', ${evidence}->>'audience')`;
}

async function lockSource(tx: Transaction, scope: unknown, exclusive = false) {
	const lock = sql`hashtextextended('connection-historical-revocation:' || ${JSON.stringify(scope)}::jsonb::text, 0)`;
	await tx.execute(
		exclusive
			? sql`select pg_advisory_xact_lock(${lock})`
			: sql`select pg_advisory_xact_lock_shared(${lock})`,
	);
}

/** Capture the scopes allowed in the final decision, then re-read trust after acquiring their locks. */
export async function lockHistoricalReceiptSources(
	tx: Transaction,
	scopes: SQL,
) {
	const sources = await tx.execute(
		sql`select distinct scope from (${scopes}) s order by scope`,
	);
	const locked = [];
	for (const { scope } of sources) {
		await lockSource(tx, scope);
		locked.push(scope);
	}
	return locked;
}

export function trustedHistoricalReceipt(
	evidence: SQL,
	locked?: readonly unknown[],
) {
	const scope = historicalSourceScope(evidence);
	const withinLocks =
		locked === undefined
			? sql`true`
			: sql`${scope} in (select value from jsonb_array_elements(${JSON.stringify(locked)}::jsonb))`;
	return sql`(${withinLocks}
		and ${evidence}->>'sourceContract'='connection-historical-revocation-v1'
		and ${evidence}->>'approvalRevision' is not null
		and ${evidence}->>'jwsDigest' is not null
		and exists (select 1 from platform.connection_historical_revocation_trust approved
			where approved.scope=${scope} and approved.kind='approved_key'
				and approved.value=${evidence}->>'kid'
				and approved.key_thumbprint=${evidence}->>'keyThumbprint')
		and not exists (select 1 from platform.connection_historical_revocation_trust denied
			where denied.scope=${scope}
				and ((denied.kind='kid' and denied.value=${evidence}->>'kid')
					or (denied.kind='reference' and denied.value=${evidence}->>'sourceReference'))))`;
}

export async function admitHistoricalReceipt(
	tx: Transaction,
	receipt: ConnectionHistoricalRevocationReceiptV1,
) {
	const scope = scopeValues(receipt);
	await lockSource(tx, scope);
	await tx.execute(sql`insert into platform.connection_historical_revocation_trust (id, scope, kind, value, key_thumbprint)
		select ${randomUUID()}, ${JSON.stringify(scope)}::jsonb, 'approved_key', ${receipt.kid}, ${receipt.keyThumbprint}
		where not exists (select 1 from platform.connection_historical_revocation_trust denied
			where denied.scope=${JSON.stringify(scope)}::jsonb
				and ((denied.kind='kid' and denied.value=${receipt.kid})
					or (denied.kind='reference' and denied.value=${receipt.sourceReference})))
		on conflict do nothing`);
	const [result] = await tx.execute(
		sql`select ${trustedHistoricalReceipt(sql`(${JSON.stringify(receipt)}::jsonb)`)} as trusted`,
	);
	return result?.trusted === true;
}

export async function recordHistoricalRevocationDistrust(
	tx: Transaction,
	input: Parameters<
		ConnectionPrincipalPinAdministrationStoreV1["recordHistoricalRevocationDistrust"]
	>[0],
) {
	const scope = ConnectionHistoricalRevocationScopeV1Schema.safeParse(
		input.scope,
	);
	const distrust = ConnectionHistoricalRevocationDistrustV1Schema.safeParse(
		input.distrust,
	);
	if (!scope.success || !distrust.success)
		throw new ConnectionInstallationErrorV1("invalid_input");
	const values = scopeValues(scope.data);
	await lockSource(tx, values, true);
	const { kind } = distrust.data;
	const value =
		kind === "kid" ? distrust.data.kid : distrust.data.sourceReference;
	const id = randomUUID();
	const [inserted] =
		await tx.execute(sql`insert into platform.connection_historical_revocation_trust
		(id, scope, kind, value) values (${id}, ${JSON.stringify(values)}::jsonb, ${kind}, ${value})
		on conflict do nothing returning id`);
	if (!inserted) {
		const [existing] =
			await tx.execute(sql`select id from platform.connection_historical_revocation_trust
			where scope=${JSON.stringify(values)}::jsonb and kind=${kind} and value=${value}`);
		if (typeof existing?.id !== "string")
			throw new ConnectionInstallationErrorV1("unavailable");
		return { distrustId: existing.id };
	}
	await tx.execute(sql`insert into platform.audit_events
		(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details)
		values (${randomUUID()}, ${input.traceId}, 'user', ${input.administratorId},
			'connection.installation.historical_revocation_distrusted',
			'connection_historical_revocation_trust', ${id}, 'succeeded', ${input.requestId},
			${JSON.stringify({ ...scope.data, ...distrust.data })}::jsonb)`);
	return { distrustId: id };
}
