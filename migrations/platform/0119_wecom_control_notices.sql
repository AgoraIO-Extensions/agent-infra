ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "control_execution_id" text;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "busy_notice_execution_id" text;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "busy_notice_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform"."wecom_receipts" ADD COLUMN "stop_unknown_notice_handled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "wecom_busy_notice_started" ON "platform"."wecom_receipts" USING btree ("busy_notice_execution_id","busy_notice_started_at") WHERE "platform"."wecom_receipts"."busy_notice_started_at" is not null;