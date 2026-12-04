ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "stream_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "queue_reply_limited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "stream_revalidation_notice" boolean DEFAULT false NOT NULL;
