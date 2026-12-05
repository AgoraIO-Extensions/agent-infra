ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "stream_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "queue_reply_limited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "stream_revalidation_notice" boolean;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "provider_reply_expires_at" timestamp with time zone;--> statement-breakpoint
UPDATE "platform"."wecom_receipts" r
SET "provider_reply_expires_at" = r.expires_at,
    "expires_at" = r.created_at + interval '330 seconds'
WHERE r.connection_bot_id IS NOT NULL
  AND r.stream_frame_seq > 0
  AND r.stream_status = 'open'
  AND r.delivery_status IN ('claimed', 'pending')
  AND r.expires_at > r.created_at + interval '330 seconds'
  AND NOT EXISTS (
    SELECT 1 FROM "platform"."wecom_connections" w
    WHERE w.bot_id = r.connection_bot_id AND w.fence = r.connection_fence AND w.lease_until > clock_timestamp()
  );
