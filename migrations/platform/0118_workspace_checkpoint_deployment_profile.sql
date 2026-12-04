CREATE TABLE "platform"."workspace_checkpoint_deployment_profiles" (
	"template_id" text PRIMARY KEY NOT NULL,
	"profile" jsonb,
	CONSTRAINT "workspace_checkpoint_deployment_profile_pi" CHECK ("platform"."workspace_checkpoint_deployment_profiles"."template_id" = 'pi')
);
