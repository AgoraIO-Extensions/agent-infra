CREATE TABLE "platform"."connection_historical_revocation_receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"authorization_id" text NOT NULL,
	"command_id" text NOT NULL,
	"target" jsonb NOT NULL,
	"evidence" jsonb NOT NULL,
	"administrator_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connection_historical_revocation_binding" CHECK (("platform"."connection_historical_revocation_receipts"."target"->>'authorizationId'="platform"."connection_historical_revocation_receipts"."authorization_id"
				and "platform"."connection_historical_revocation_receipts"."target"->>'commandId'="platform"."connection_historical_revocation_receipts"."command_id"
				and "platform"."connection_historical_revocation_receipts"."evidence"->>'connectionAgentId'="platform"."connection_historical_revocation_receipts"."target"->>'connectionAgentId'
				and "platform"."connection_historical_revocation_receipts"."evidence"->>'registrationKeyHash'="platform"."connection_historical_revocation_receipts"."target"->>'registrationKeyHash'
				and "platform"."connection_historical_revocation_receipts"."evidence"->>'registrationState'='revoked'
				and "platform"."connection_historical_revocation_receipts"."evidence"->>'clientState'='revoked'
				and "platform"."connection_historical_revocation_receipts"."evidence"->>'instanceState'='revoked'
				and "platform"."connection_historical_revocation_receipts"."evidence"->'uniqueRegistrationBinding'='true'::jsonb) is true)
);
--> statement-breakpoint
ALTER TABLE "platform"."connection_historical_revocation_receipts" ADD CONSTRAINT "connection_historical_revocation_receipts_authorization_id_connection_manual_installations_authorization_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "platform"."connection_manual_installations"("authorization_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."connection_historical_revocation_receipts" ADD CONSTRAINT "connection_historical_revocation_receipts_command_id_connection_installation_commands_id_fk" FOREIGN KEY ("command_id") REFERENCES "platform"."connection_installation_commands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "connection_historical_revocation_install_unique" ON "platform"."connection_historical_revocation_receipts" USING btree ("authorization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "connection_historical_revocation_source_unique" ON "platform"."connection_historical_revocation_receipts" USING btree (("evidence"->>'sourceContract'),("evidence"->>'sourceReference'));