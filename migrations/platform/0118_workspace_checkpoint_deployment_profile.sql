CREATE TABLE "platform"."workspace_checkpoint_deployment_profiles" (
	"template_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"profile" jsonb,
	CONSTRAINT "workspace_checkpoint_deployment_profile_pi" CHECK ("platform"."workspace_checkpoint_deployment_profiles"."template_id" = 'pi'),
	CONSTRAINT "workspace_checkpoint_deployment_revision_safe" CHECK ("platform"."workspace_checkpoint_deployment_profiles"."revision" between 1 and 9007199254740991)
);
