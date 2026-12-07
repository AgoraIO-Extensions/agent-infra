CREATE TABLE "platform"."session_recovery_writer_observations" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"process_id" uuid NOT NULL,
	"pod_uid" uuid NOT NULL,
	"component" text NOT NULL,
	"lease_owner" uuid,
	"configuration_sha256" text NOT NULL,
	"scoped_configuration_sha256" text,
	"backend_pid" integer NOT NULL,
	"backend_started_at" timestamp with time zone NOT NULL,
	"accepting" boolean NOT NULL,
	"continuing" boolean NOT NULL,
	"conversation_claims" text[],
	"reserve_state" jsonb,
	"sequence" bigint DEFAULT 1 NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"previous_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "session_recovery_writer_role" CHECK (("platform"."session_recovery_writer_observations"."component" = 'platform-worker' AND "platform"."session_recovery_writer_observations"."lease_owner" IS NOT NULL) OR ("platform"."session_recovery_writer_observations"."component" = 'platform-api' AND "platform"."session_recovery_writer_observations"."lease_owner" IS NULL)),
	CONSTRAINT "session_recovery_writer_configuration" CHECK ("platform"."session_recovery_writer_observations"."configuration_sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "session_recovery_writer_scoped_configuration" CHECK ("platform"."session_recovery_writer_observations"."scoped_configuration_sha256" IS NULL OR "platform"."session_recovery_writer_observations"."scoped_configuration_sha256" ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX "session_recovery_writer_pod_idx" ON "platform"."session_recovery_writer_observations" USING btree ("pod_uid");--> statement-breakpoint
CREATE INDEX "session_recovery_writer_expiry_idx" ON "platform"."session_recovery_writer_observations" USING btree ("expires_at");