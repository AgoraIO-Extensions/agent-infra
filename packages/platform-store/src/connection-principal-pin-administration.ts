import { randomUUID } from "node:crypto";
import {
	ConnectionInstallationErrorV1,
	type ConnectionManualInstallationViewV1,
	type ConnectionPrincipalPinAdministrationStoreV1,
} from "@agent-infra/platform-core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import {
	archiveHistoricalRevocation,
	readHistoricalRevocationTarget,
} from "./connection-historical-revocation.js";
import { recordHistoricalRevocationDistrust } from "./connection-historical-revocation-trust.js";
import {
	type ConnectionManualInstallationPolicyInputV1,
	type ConnectionManualInstallationPolicyV1,
	captureConnectionManualInstallationPolicyV1,
} from "./connection-manual-installations.js";
import {
	type ConnectionPrincipalPinTransactionV1,
	closeConnectionExceptionInstallationsV1,
	connectionPinHasOutstandingRevocations,
	insertConnectionPrincipalPinAuditV1,
	sweepConnectionPrincipalPinRulesV1,
} from "./connection-principal-pin-rules.js";
import postgres from "./observed-postgres.js";

/**
 * The administrator's written record of one exception pin operation. The
 * caller is the audited operations entry that re-verified a current
 * `system_admin` (Spec §9.1); this store records who and on what written
 * conclusion, never a Connection credential or session.
 */
export interface ConnectionPrincipalPinAdministrationInputV1 {
	readonly pinId: string;
	readonly expectedRuleRevision: number;
	readonly administratorId: string;
	/** Link to the written conclusion or request, e.g. the Issue comment. */
	readonly reference: string;
	readonly requestId: string;
	readonly traceId: string;
	/**
	 * The entry's final check of the current administrator, run inside the
	 * transaction after every write and before commit. Whatever it throws rolls
	 * the record, its closures and its audit back and reaches the caller as is.
	 */
	readonly beforeCommit?: () => Promise<void>;
}

/** One pin as the operations entry reads it; never a credential or session. */
export interface ConnectionPrincipalPinRecordV1 {
	readonly pinId: string;
	readonly userId: string;
	readonly issuer: string;
	readonly principalId: string;
	readonly verificationState: "pending" | "verified" | "mismatch";
	readonly verificationDeadline: string;
	readonly suspended: boolean;
	readonly overdue: boolean;
	readonly releasing: boolean;
	readonly releaseReason: "administrator" | "mismatch" | null;
	readonly released: boolean;
	readonly ruleRevision: number;
}

/** Raised by the caller's final check; carries its error past the rollback. */
class CommitVetoed extends Error {
	constructor(readonly reason: unknown) {
		super("Connection principal pin record was not committed");
	}
}

export type ConnectionPrincipalPinAdministrationResultV1 =
	| {
			readonly outcome: "recorded";
			readonly ruleRevision: number;
			/** Installations closed in this operation; their revokes are queued. */
			readonly closed: number;
	  }
	| { readonly outcome: "stale" | "not_found" };

function text(value: unknown, max = 1024): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= max &&
		!value.includes("\0") &&
		value.trim() === value
	);
}

function parse(input: ConnectionPrincipalPinAdministrationInputV1) {
	if (
		!text(input?.pinId) ||
		!Number.isSafeInteger(input.expectedRuleRevision) ||
		input.expectedRuleRevision < 1 ||
		!text(input.administratorId) ||
		!text(input.reference, 512) ||
		!text(input.requestId) ||
		!text(input.traceId)
	)
		throw new ConnectionInstallationErrorV1("invalid_input");
	return input;
}

/**
 * §13.5.1 exception items 4 and 6: the administrator records for exception
 * pins. Each operation is one transaction with its audit event: a stale
 * `rule_revision` writes nothing. Closing installations queues their revoke
 * with the original key; the release itself completes in the drain sweep only
 * after every revoke settled (item 6: close and revoke first, then unpin).
 */
export class PostgresConnectionPrincipalPinAdministrationV1 {
	readonly #client: ReturnType<typeof postgres>;
	readonly #database: ReturnType<typeof drizzle>;
	readonly #policy: ConnectionManualInstallationPolicyV1;

	constructor(options: {
		readonly databaseUrl: string;
		readonly policy: ConnectionManualInstallationPolicyInputV1;
	}) {
		this.#policy = captureConnectionManualInstallationPolicyV1(options.policy);
		this.#client = postgres(options.databaseUrl, { max: 2 });
		this.#database = drizzle(this.#client);
	}

	async #transaction<T>(
		work: (tx: ConnectionPrincipalPinTransactionV1) => Promise<T>,
	): Promise<T> {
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
			if (error instanceof CommitVetoed) throw error.reason;
			if (error instanceof ConnectionInstallationErrorV1) throw error;
			throw new ConnectionInstallationErrorV1("unavailable");
		}
	}

	async #beforeCommit(
		input: Pick<ConnectionPrincipalPinAdministrationInputV1, "beforeCommit">,
	) {
		if (!input.beforeCommit) return;
		try {
			await input.beforeCommit();
		} catch (error) {
			throw new CommitVetoed(error);
		}
	}

	async readRevocationTarget(
		authorizationId: string,
		operation?: Parameters<
			ConnectionPrincipalPinAdministrationStoreV1["readRevocationTarget"]
		>[1],
	) {
		if (!text(authorizationId))
			throw new ConnectionInstallationErrorV1("invalid_input");
		return this.#transaction(async (tx) => {
			const target = await readHistoricalRevocationTarget(tx, authorizationId);
			if (!target || !operation) return target;
			await tx.execute(sql`insert into platform.audit_events
				(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id)
				values (${randomUUID()}, ${operation.traceId}, 'user', ${operation.administratorId},
					'connection.installation.historical_revocation_selector_read',
					'connection_installation', ${authorizationId}, 'succeeded', ${operation.requestId})`);
			await this.#beforeCommit(operation);
			return target;
		});
	}

	async recordHistoricalRevocationDistrust(
		input: Parameters<
			ConnectionPrincipalPinAdministrationStoreV1["recordHistoricalRevocationDistrust"]
		>[0],
	) {
		if (
			!text(input?.administratorId) ||
			!text(input.requestId) ||
			!text(input.traceId) ||
			typeof input.beforeCommit !== "function"
		)
			throw new ConnectionInstallationErrorV1("invalid_input");
		return this.#transaction(async (tx) => {
			const result = await recordHistoricalRevocationDistrust(tx, input);
			await this.#beforeCommit(input);
			return result;
		});
	}

	async readInstallation(
		authorizationId: string,
	): Promise<ConnectionManualInstallationViewV1 | null> {
		if (!text(authorizationId))
			throw new ConnectionInstallationErrorV1("invalid_input");
		const [row] = await this.#transaction((tx) =>
			tx.execute(sql`
			select a.id, a.status, m.supply_state, m.registration_state, m.revoke_state,
				exists (select 1 from platform.audit_events e
					where e.action='connection.installation.expired'
						and e.details->>'authorizationId'=a.id
						and e.details->>'reason'='authorization-expired') as expired
			from platform.connection_installation_authorizations a
			join platform.connection_manual_installations m on m.authorization_id=a.id
			where a.id=${authorizationId}
		`),
		);
		return row
			? {
					authorizationId: row.id as string,
					status: row.status as string,
					supplyState: row.supply_state as string,
					registrationState: row.registration_state as string,
					revokeState: row.revoke_state as string,
					reason: row.expired === true ? "authorization-expired" : null,
				}
			: null;
	}

	async archiveRevocation(
		input: Parameters<
			ConnectionPrincipalPinAdministrationStoreV1["archiveRevocation"]
		>[0],
	) {
		if (
			!text(input?.administratorId) ||
			!text(input.requestId) ||
			!text(input.traceId) ||
			!text(input.target?.authorizationId) ||
			typeof input.beforeCommit !== "function"
		)
			throw new ConnectionInstallationErrorV1("invalid_input");
		return this.#transaction(async (tx) => {
			const result = await archiveHistoricalRevocation(tx, input);
			await this.#beforeCommit(input);
			return result;
		});
	}

	/** The user's pins, newest first, including released ones. */
	async read(
		userId: string,
	): Promise<readonly ConnectionPrincipalPinRecordV1[]> {
		if (!text(userId)) throw new ConnectionInstallationErrorV1("invalid_input");
		const rows = await this.#transaction((tx) =>
			tx.execute(sql`
				select id, user_id, issuer, principal_id, verification_state,
					to_char(verification_deadline at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as deadline,
					suspended_at is not null as suspended, overdue_at is not null as overdue,
					release_requested_at is not null as releasing, release_reason,
					released_at is not null as released, rule_revision
				from platform.connection_principal_pins where user_id=${userId}
				order by pinned_at desc, id limit 16
			`),
		);
		return rows.map((row: Record<string, unknown>) => ({
			pinId: row.id as string,
			userId: row.user_id as string,
			issuer: row.issuer as string,
			principalId: row.principal_id as string,
			verificationState:
				row.verification_state as ConnectionPrincipalPinRecordV1["verificationState"],
			verificationDeadline: row.deadline as string,
			suspended: row.suspended === true,
			overdue: row.overdue === true,
			releasing: row.releasing === true,
			releaseReason:
				(row.release_reason as ConnectionPrincipalPinRecordV1["releaseReason"]) ??
				null,
			released: row.released === true,
			ruleRevision: Number(row.rule_revision),
		}));
	}

	async #lock(tx: ConnectionPrincipalPinTransactionV1, pinId: string) {
		const [pin] = await tx.execute(sql`
			select id, user_id, issuer, policy_ref, policy_revision, rule_revision, verification_state,
				suspended_at, release_requested_at, released_at
			from platform.connection_principal_pins where id=${pinId}
			for update
		`);
		return pin;
	}

	/**
	 * Item 6: unpin. Stops new permits at once, closes the user's exception
	 * installations and queues their revoke; the drain sweep sets `released_at`
	 * after every revoke settled.
	 */
	async requestRelease(
		input: ConnectionPrincipalPinAdministrationInputV1,
	): Promise<ConnectionPrincipalPinAdministrationResultV1> {
		const request = parse(input);
		return this.#transaction(async (tx) => {
			const pin = await this.#lock(tx, request.pinId);
			if (!pin || pin.released_at !== null) return { outcome: "not_found" };
			if (
				Number(pin.rule_revision) !== request.expectedRuleRevision ||
				pin.release_requested_at !== null
			)
				return { outcome: "stale" };
			const [updated] = await tx.execute(sql`
				update platform.connection_principal_pins
				set release_requested_at=clock_timestamp(), release_reason='administrator',
					release_actor_id=${request.administratorId}, release_reference=${request.reference},
					rule_revision=rule_revision+1
				where id=${request.pinId} and rule_revision=${request.expectedRuleRevision}
					and released_at is null and release_requested_at is null
				returning rule_revision
			`);
			if (!updated) return { outcome: "stale" };
			const closed = await closeConnectionExceptionInstallationsV1(tx, {
				pin: { id: request.pinId, boundary: "release" },
				reason: "principal-pin-release",
			});
			const outstandingRevocations =
				await connectionPinHasOutstandingRevocations(
					tx,
					request.pinId,
					pin.user_id as string,
				);
			await insertConnectionPrincipalPinAuditV1(tx, {
				action: "release_requested",
				pinId: request.pinId,
				actor: { type: "user", id: request.administratorId },
				outcome: "succeeded",
				requestId: request.requestId,
				traceId: request.traceId,
				details: {
					userId: pin.user_id,
					reference: request.reference,
					closedInstallations: closed,
					outstandingRevocations,
				},
			});
			await this.#beforeCommit(input);
			return {
				outcome: "recorded",
				ruleRevision: Number(updated.rule_revision),
				closed,
			};
		});
	}

	/**
	 * Item 4: records the verifier's written conclusion. `consistent` clears the
	 * "主体待核对" label and resumes a pin suspended by a uniqueness conflict,
	 * but only inside the verification window: once a pending pin's deadline
	 * has passed on the database clock it is overdue for good, so a late
	 * `consistent` is refused (`stale`) and the sweep still closes and revokes
	 * the installations; only the item 6 release remains. `inconsistent` stops
	 * permits, closes and revokes the user's exception installations and
	 * releases the pin once the revokes settle.
	 */
	async recordVerification(
		input: ConnectionPrincipalPinAdministrationInputV1 & {
			readonly result: "consistent" | "inconsistent";
		},
	): Promise<ConnectionPrincipalPinAdministrationResultV1> {
		const request = parse(input);
		if (input.result !== "consistent" && input.result !== "inconsistent")
			throw new ConnectionInstallationErrorV1("invalid_input");
		return this.#transaction(async (tx) => {
			const pin = await this.#lock(tx, request.pinId);
			if (!pin || pin.released_at !== null) return { outcome: "not_found" };
			const consistent = input.result === "consistent";
			if (
				Number(pin.rule_revision) !== request.expectedRuleRevision ||
				pin.verification_state === "mismatch" ||
				(consistent &&
					pin.release_requested_at !== null &&
					pin.suspended_at === null)
			)
				return { outcome: "stale" };

			const [updated] = consistent
				? await tx.execute(sql`
					update platform.connection_principal_pins
					set verification_state='verified', verified_at=clock_timestamp(),
						verification_actor_id=${request.administratorId}, verification_reference=${request.reference},
						suspended_at=null, rule_revision=rule_revision+1
					where id=${request.pinId} and rule_revision=${request.expectedRuleRevision}
						and released_at is null and (release_requested_at is null or suspended_at is not null)
						and (verification_state <> 'pending' or verification_deadline > clock_timestamp())
					returning rule_revision`)
				: await tx.execute(sql`
					update platform.connection_principal_pins
					set verification_state='mismatch', verified_at=null,
						verification_actor_id=${request.administratorId}, verification_reference=${request.reference},
						release_requested_at=coalesce(release_requested_at, clock_timestamp()),
						release_reason=coalesce(release_reason, 'mismatch'),
						release_actor_id=coalesce(release_actor_id, ${request.administratorId}),
						release_reference=coalesce(release_reference, ${request.reference}),
						rule_revision=rule_revision+1
					where id=${request.pinId} and rule_revision=${request.expectedRuleRevision}
						and released_at is null and verification_state <> 'mismatch'
					returning rule_revision`);
			if (!updated) return { outcome: "stale" };
			const closed = consistent
				? 0
				: await closeConnectionExceptionInstallationsV1(tx, {
						pin: { id: request.pinId, boundary: "release" },
						reason: "principal-verification-mismatch",
					});
			await insertConnectionPrincipalPinAuditV1(tx, {
				action: consistent ? "verified" : "verification_mismatch",
				pinId: request.pinId,
				actor: { type: "user", id: request.administratorId },
				outcome: "succeeded",
				requestId: request.requestId,
				traceId: request.traceId,
				details: {
					userId: pin.user_id,
					reference: request.reference,
					resumed: consistent && pin.suspended_at !== null,
					closedInstallations: closed,
				},
			});
			await this.#beforeCommit(input);
			return {
				outcome: "recorded",
				ruleRevision: Number(updated.rule_revision),
				closed,
			};
		});
	}

	/** One bounded pass of the item 4/8 rules; the drain runs the same pass. */
	async sweep(): Promise<void> {
		await this.#transaction((tx) =>
			sweepConnectionPrincipalPinRulesV1(tx, this.#policy),
		);
	}

	async close(): Promise<void> {
		await this.#client.end();
	}
}
