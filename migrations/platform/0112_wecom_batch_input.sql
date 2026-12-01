ALTER TABLE "platform"."conversation_messages" ADD COLUMN "batch_position" integer;--> statement-breakpoint
ALTER TABLE "platform"."conversation_messages" ADD COLUMN "batch_attachments" text[];--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "pending_media_hint_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "wecom_pending_media_hint" ON "platform"."wecom_receipts" USING btree ("pending_media_hint_key") WHERE "platform"."wecom_receipts"."pending_media_hint_key" is not null;