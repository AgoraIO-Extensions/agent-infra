import type {
	SessionRecoveryConversationAdmissionsV1,
	SessionRecoveryReserveWriterStateV1,
	WorkerNetworkMountV1,
} from "@agent-infra/platform-core";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	jsonb,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";
import { platformSchema } from "./schema-common.js";

export const sessionRecoveryWriterObservations = platformSchema.table(
	"session_recovery_writer_observations",
	{
		storeId: uuid("store_id").primaryKey(),
		processId: uuid("process_id").notNull(),
		publicationId: uuid("publication_id").notNull(),
		podUid: uuid("pod_uid").notNull(),
		component: text("component").notNull(),
		leaseOwner: uuid("lease_owner"),
		configurationSha256: text("configuration_sha256").notNull(),
		scopedConfigurationSha256: text("scoped_configuration_sha256"),
		accepting: boolean("accepting").notNull(),
		continuing: boolean("continuing").notNull(),
		conversationClaims: text("conversation_claims").array(),
		conversationAdmissions: jsonb(
			"conversation_admissions",
		).$type<SessionRecoveryConversationAdmissionsV1>(),
		reserveState:
			jsonb("reserve_state").$type<SessionRecoveryReserveWriterStateV1>(),
		sequence: bigint("sequence", { mode: "bigint" }).notNull().default(sql`1`),
		lastAt: timestamp("last_at", { withTimezone: true }).notNull(),
		previousAt: timestamp("previous_at", { withTimezone: true }),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		ordinaryCapacitySha256: text("ordinary_capacity_sha256"),
		ordinaryNamespaceUid: uuid("ordinary_namespace_uid"),
		ordinaryRevision: bigint("ordinary_revision", { mode: "number" }),
		ordinaryPreviousAt: timestamp("ordinary_previous_at", {
			withTimezone: true,
		}),
		workerNetworkMount: jsonb(
			"worker_network_mount",
		).$type<WorkerNetworkMountV1>(),
		workerNetworkMountPreviousAt: timestamp(
			"worker_network_mount_previous_at",
			{ withTimezone: true },
		),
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
		check(
			"ordinary_worker_capacity_sha",
			sql`(${table.ordinaryCapacitySha256} IS NULL AND ${table.ordinaryNamespaceUid} IS NULL) OR (${table.component} = 'platform-worker' AND ${table.ordinaryNamespaceUid} IS NOT NULL AND ${table.ordinaryCapacitySha256} IS NOT NULL AND ${table.ordinaryCapacitySha256} ~ '^[a-f0-9]{64}$')`,
		),
	],
);
