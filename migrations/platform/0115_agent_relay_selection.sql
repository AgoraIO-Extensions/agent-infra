CREATE TABLE "platform"."agent_relay_selections" (
	"agent_id" text NOT NULL,
	"service_id" text NOT NULL,
	"service_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"override_ref" text,
	"manual" boolean DEFAULT false NOT NULL,
	CONSTRAINT "agent_relay_selections_agent_id_service_id_pk" PRIMARY KEY("agent_id","service_id")
);
--> statement-breakpoint
ALTER TABLE "platform"."agent_relay_selections" ADD CONSTRAINT "agent_relay_selections_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "platform"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."agent_relay_selections" ADD CONSTRAINT "agent_relay_selection_service_revision_fk" FOREIGN KEY ("service_id","service_revision") REFERENCES "platform"."external_service_versions"("id","revision") ON DELETE no action ON UPDATE no action;