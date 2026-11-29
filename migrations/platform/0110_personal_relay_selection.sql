CREATE TABLE "platform"."personal_relay_selections" (
	"subject_id" text NOT NULL,
	"service_id" text NOT NULL,
	"service_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"override_ref" text,
	"manual" boolean DEFAULT false NOT NULL,
	CONSTRAINT "personal_relay_selections_subject_id_service_id_pk" PRIMARY KEY("subject_id","service_id")
);
--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" DROP CONSTRAINT "relay_key_version_ciphertext_binding";--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ALTER COLUMN "ciphertext" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."external_service_versions" ADD COLUMN "relay_authorization" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD COLUMN "service_id" text;--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD COLUMN "service_revision" integer;--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD COLUMN "authorization_ref" text;--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD COLUMN "authorization_version" text;--> statement-breakpoint
ALTER TABLE "platform"."personal_relay_selections" ADD CONSTRAINT "personal_relay_selections_service_id_service_revision_external_service_versions_id_revision_fk" FOREIGN KEY ("service_id","service_revision") REFERENCES "platform"."external_service_versions"("id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD CONSTRAINT "relay_key_versions_service_id_service_revision_external_service_versions_id_revision_fk" FOREIGN KEY ("service_id","service_revision") REFERENCES "platform"."external_service_versions"("id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD CONSTRAINT "relay_key_provider_version_unique" UNIQUE("purpose","subject_id","service_id","service_revision","authorization_ref","authorization_version");--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD CONSTRAINT "relay_key_version_source" CHECK (("platform"."relay_key_versions"."ciphertext" is not null and num_nonnulls("platform"."relay_key_versions"."service_id","platform"."relay_key_versions"."service_revision","platform"."relay_key_versions"."authorization_ref","platform"."relay_key_versions"."authorization_version")=0) or ("platform"."relay_key_versions"."ciphertext" is null and num_nonnulls("platform"."relay_key_versions"."service_id","platform"."relay_key_versions"."service_revision","platform"."relay_key_versions"."authorization_ref","platform"."relay_key_versions"."authorization_version")=4));--> statement-breakpoint
ALTER TABLE "platform"."relay_key_versions" ADD CONSTRAINT "relay_key_version_ciphertext_binding" CHECK ("platform"."relay_key_versions"."ciphertext" is null or ("platform"."relay_key_versions"."ciphertext"->>'purpose' = "platform"."relay_key_versions"."purpose"
				and "platform"."relay_key_versions"."ciphertext"->>'subjectId' = "platform"."relay_key_versions"."subject_id"
				and "platform"."relay_key_versions"."ciphertext"->>'keyId' = "platform"."relay_key_versions"."key_id"
				and "platform"."relay_key_versions"."ciphertext"->>'keyVersion' = "platform"."relay_key_versions"."key_version"::text) is true);