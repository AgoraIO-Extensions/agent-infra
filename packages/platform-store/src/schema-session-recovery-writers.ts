import type { SessionRecoveryReserveWriterStateV1 } from "@agent-infra/platform-core";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { platformSchema } from "./schema-common.js";

export const sessionRecoveryWriterObservations = platformSchema.table(
	"session_recovery_writer_observations",
	{
		connectionId: uuid("connection_id").primaryKey(),
		processId: uuid("process_id").notNull(),
		podUid: uuid("pod_uid").notNull(),
		component: text("component").notNull(),
		leaseOwner: uuid("lease_owner"),
		configurationSha256: text("configuration_sha256").notNull(),
		scopedConfigurationSha256: text("scoped_configuration_sha256"),
		backendPid: integer("backend_pid").notNull(),
		backendStartedAt: timestamp("backend_started_at", {
			withTimezone: true,
		}).notNull(),
		accepting: boolean("accepting").notNull(),
		continuing: boolean("continuing").notNull(),
		conversationClaims: text("conversation_claims").array(),
		reserveState:
			jsonb("reserve_state").$type<SessionRecoveryReserveWriterStateV1>(),
		sequence: bigint("sequence", { mode: "bigint" }).notNull().default(sql`1`),
		lastAt: timestamp("last_at", { withTimezone: true }).notNull(),
		previousAt: timestamp("previous_at", { withTimezone: true }),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
	},
	(table) => [
		index("session_recovery_writer_pod_idx").on(table.podUid),
		index("session_recovery_writer_expiry_idx").on(table.expiresAt),
		check(
			"session_recovery_writer_role",
			sql`(${table.component} = 'platform-worker' AND ${table.leaseOwner} IS NOT NULL) OR (${table.component} = 'platform-api' AND ${table.leaseOwner} IS NULL)`,
		),
		check(
			"session_recovery_writer_configuration",
			sql`${table.configurationSha256} ~ '^[a-f0-9]{64}$'`,
		),
		check(
			"session_recovery_writer_scoped_configuration",
			sql`${table.scopedConfigurationSha256} IS NULL OR ${table.scopedConfigurationSha256} ~ '^[a-f0-9]{64}$'`,
		),
	],
);
