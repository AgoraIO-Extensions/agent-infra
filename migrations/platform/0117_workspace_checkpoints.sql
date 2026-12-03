ALTER TABLE "platform"."conversation_events" DROP CONSTRAINT "conversation_event_source_binding";--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "required_checkpoint_sequence" bigint;--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "checkpoint_admission" jsonb;--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "checkpoint_result" jsonb;--> statement-breakpoint
ALTER TABLE "platform"."session_sandbox_allocations" ADD COLUMN "workspace_storage" text DEFAULT 'pvc' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."session_sandbox_allocations" ADD COLUMN "checkpoint_last_sequence" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform"."session_sandbox_allocations" ADD COLUMN "checkpoint_state" jsonb;--> statement-breakpoint
ALTER TABLE "platform"."conversation_events" ADD CONSTRAINT "conversation_event_source_binding" CHECK ((
					"platform"."conversation_events"."source" = 'runtime'
					AND "platform"."conversation_events"."runtime_cursor" IS NOT NULL
					AND char_length("platform"."conversation_events"."runtime_cursor") > 0
					AND "platform"."conversation_events"."event_type" not in ('model.selection.fell_back', 'task.status')
				) OR (
					"platform"."conversation_events"."source" = 'platform'
					AND "platform"."conversation_events"."runtime_cursor" IS NULL
					AND (
						"platform"."conversation_events"."event_type" in ('model.selection.fell_back', 'task.status')
						OR (
							"platform"."conversation_events"."event_type" = 'execution.status'
							AND ("platform"."conversation_events"."event_payload"->>'status' in ('cancelled', 'failed', 'unknown')) IS TRUE
						) OR (
							"platform"."conversation_events"."event_type" = 'execution.detail'
							AND "platform"."conversation_events"."adapter_event_key" = 'platform:workspace-checkpoint-over-limit'
							AND ("platform"."conversation_events"."event_payload"->>'category' = 'status'
								AND "platform"."conversation_events"."event_payload"->>'summary' = '本轮改动未保存') IS TRUE
						)
					)
				));--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD CONSTRAINT "conversation_execution_checkpoint_sequence_safe" CHECK ("platform"."conversation_executions"."required_checkpoint_sequence" between 1 and 9007199254740991);--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD CONSTRAINT "conversation_execution_checkpoint_binding" CHECK (("platform"."conversation_executions"."required_checkpoint_sequence" is null or "platform"."conversation_executions"."sandbox_id" is not null)
				and (("platform"."conversation_executions"."checkpoint_admission" is null) = ("platform"."conversation_executions"."required_checkpoint_sequence" is null))
				and ("platform"."conversation_executions"."checkpoint_result" is null or "platform"."conversation_executions"."required_checkpoint_sequence" is not null));--> statement-breakpoint
ALTER TABLE "platform"."session_sandbox_allocations" ADD CONSTRAINT "session_sandbox_workspace_storage_valid" CHECK ("platform"."session_sandbox_allocations"."workspace_storage" in ('pvc', 'checkpoint'));--> statement-breakpoint
ALTER TABLE "platform"."session_sandbox_allocations" ADD CONSTRAINT "session_sandbox_checkpoint_sequence_safe" CHECK ("platform"."session_sandbox_allocations"."checkpoint_last_sequence" between 0 and 9007199254740991);