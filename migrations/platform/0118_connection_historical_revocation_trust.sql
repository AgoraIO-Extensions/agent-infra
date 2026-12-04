CREATE TABLE "platform"."connection_historical_revocation_trust" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" jsonb NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"key_thumbprint" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connection_historical_revocation_trust_kind" CHECK ((
			("platform"."connection_historical_revocation_trust"."kind"='approved_key' and "platform"."connection_historical_revocation_trust"."key_thumbprint" ~ '^[0-9a-f]{64}$')
			or ("platform"."connection_historical_revocation_trust"."kind" in ('kid', 'reference') and "platform"."connection_historical_revocation_trust"."key_thumbprint" is null)
		) is true)
);
--> statement-breakpoint
DROP INDEX "platform"."connection_historical_revocation_install_unique";--> statement-breakpoint
ALTER TABLE "platform"."connection_historical_revocation_receipts" ADD COLUMN "supersedes_id" text;--> statement-breakpoint
ALTER TABLE "platform"."connection_historical_revocation_receipts" ADD COLUMN "closed_during_archive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_historical_revocation_trust_scope_unique" ON "platform"."connection_historical_revocation_trust" USING btree ("scope","kind","value");--> statement-breakpoint
CREATE UNIQUE INDEX "connection_historical_revocation_trust_key_unique" ON "platform"."connection_historical_revocation_trust" USING btree ("scope","key_thumbprint");--> statement-breakpoint
ALTER TABLE "platform"."connection_historical_revocation_receipts" ADD CONSTRAINT "connection_historical_revocation_supersedes_fk" FOREIGN KEY ("supersedes_id") REFERENCES "platform"."connection_historical_revocation_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_historical_revocation_supersedes_unique" ON "platform"."connection_historical_revocation_receipts" USING btree ("supersedes_id");--> statement-breakpoint
CREATE INDEX "connection_historical_revocation_install_idx" ON "platform"."connection_historical_revocation_receipts" USING btree ("authorization_id");