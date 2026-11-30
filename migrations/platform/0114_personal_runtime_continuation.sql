ALTER TABLE "platform"."conversation_executions" ADD COLUMN "personal_previous_execution_id" text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION platform.personal_runtime_admission_allowed(
    target jsonb, target_agent text, actor text, principal text, channel text, conv text, new_execution boolean DEFAULT false)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT (target IS NULL OR (
        (channel IN ('web','api','api:user') OR split_part(channel, ':', 1) IN ('wecom_app','wecom_bot'))
        AND platform.personal_runtime_authorized(target,target_agent,actor,principal)
        AND (NOT new_execution OR NOT EXISTS (
            SELECT 1 FROM platform.conversation_executions e
            JOIN platform.conversations c ON c.id=e.conversation_id
            WHERE e.conversation_id=conv AND (
                e.personal_runtime_target IS DISTINCT FROM target OR e.session_generation<>c.session_generation
                OR e.status NOT IN ('completed','failed','cancelled')
                OR (e.personal_submit_fence IS NOT NULL AND
                    (e.personal_session_ref IS NULL OR e.personal_workspace_ref IS NULL)))))))
    AND NOT EXISTS (SELECT 1 FROM platform.conversations c WHERE c.id=conv
        AND c.personal_runtime_target IS DISTINCT FROM target)
$$;
--> statement-breakpoint
-- Called before the first reservation, while the current Execution still occupies the Conversation.
-- An earlier terminal Task that never reached the provider has no native Session to resume.
CREATE FUNCTION platform.personal_runtime_predecessor(conv text, current_execution text)
RETURNS text LANGUAGE sql STABLE AS $$
    SELECT execution_id FROM platform.conversation_executions
    WHERE conversation_id=conv AND execution_id<>current_execution AND personal_submit_fence IS NOT NULL
    ORDER BY created_at DESC, execution_id DESC LIMIT 1
$$;
--> statement-breakpoint
-- During a rolling update a legacy Worker must not reserve a continuation as a fresh native Session.
CREATE FUNCTION platform.check_personal_runtime_predecessor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.personal_previous_execution_id IS DISTINCT FROM
        platform.personal_runtime_predecessor(NEW.conversation_id, NEW.execution_id) THEN
        RAISE EXCEPTION 'Personal Runtime predecessor changed' USING ERRCODE='23514', CONSTRAINT='personal_runtime_predecessor';
    END IF;
    RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER check_personal_runtime_predecessor BEFORE UPDATE OF personal_submit_fence ON platform.conversation_executions
FOR EACH ROW WHEN (NEW.personal_runtime_target IS NOT NULL AND OLD.personal_submit_fence IS NULL AND NEW.personal_submit_fence IS NOT NULL)
EXECUTE FUNCTION platform.check_personal_runtime_predecessor();
