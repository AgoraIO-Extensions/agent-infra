ALTER TABLE "platform"."conversation_messages" ADD COLUMN "batch_position" integer;--> statement-breakpoint
ALTER TABLE "platform"."conversation_messages" ADD COLUMN "batch_attachments" text[];