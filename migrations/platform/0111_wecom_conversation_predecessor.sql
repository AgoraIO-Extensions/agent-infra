CREATE TABLE "platform"."wecom_conversation_predecessors" (
	"conversation_id" text PRIMARY KEY NOT NULL,
	"predecessor_execution_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "platform"."wecom_conversation_rotations" ADD COLUMN "predecessor_execution_id" text;--> statement-breakpoint
ALTER TABLE "platform"."wecom_conversation_predecessors" ADD CONSTRAINT "wecom_conversation_predecessors_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "platform"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform"."wecom_conversation_predecessors" ADD CONSTRAINT "wecom_conversation_predecessor_execution_fk" FOREIGN KEY ("predecessor_execution_id") REFERENCES "platform"."conversation_executions"("execution_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "platform"."conversations" ADD COLUMN "wecom_content_closed" boolean DEFAULT false NOT NULL;
