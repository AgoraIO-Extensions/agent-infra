ALTER TABLE "platform"."conversations" ADD COLUMN "personal_runtime_target" jsonb;--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "personal_runtime_target" jsonb;--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "personal_submit_fence" bigint;--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "personal_session_ref" text;--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "personal_workspace_ref" text;
--> statement-breakpoint
-- The configured owner and exact instance version come only from Platform state.
-- A configured but disabled service keeps its target, with a null serviceRevision.
CREATE FUNCTION platform.current_personal_runtime(target_agent text)
RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object(
        'ownerId', b.owner_id, 'serviceId', b.service_id,
        'serviceRevision', CASE WHEN v.runtime_discovery THEN s.active END,
        'bindingRevision', b.revision, 'deviceRef', b.target->>'deviceRef',
        'runtimeRef', b.target->>'runtimeRef')
    FROM platform.agent_personal_runtime_bindings b
    JOIN platform.external_services s ON s.id=b.service_id
    LEFT JOIN platform.external_service_versions v ON (v.id,v.revision)=(s.id,s.active)
    WHERE b.agent_id=target_agent AND b.target IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION platform.personal_runtime_authorized(target jsonb, target_agent text, actor text, principal text)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT coalesce(principal='user' AND target->>'ownerId'=actor
        AND target->>'serviceRevision' IS NOT NULL
        AND target->>'deviceRef' IS NOT NULL AND target->>'runtimeRef' IS NOT NULL
        AND target-'serviceRevision'=platform.current_personal_runtime(target_agent)-'serviceRevision'
        AND EXISTS (SELECT 1 FROM platform.agent_owners WHERE agent_id=target_agent AND owner_id=actor)
        AND NOT EXISTS (SELECT 1 FROM platform.platform_user_disables WHERE user_id=actor), false)
$$;
--> statement-breakpoint
CREATE FUNCTION platform.personal_runtime_admission_allowed(
    target jsonb, target_agent text, actor text, principal text, channel text, conv text, new_execution boolean DEFAULT false)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT (target IS NULL OR (
        (channel IN ('web','api','api:user') OR split_part(channel, ':', 1) IN ('wecom_app','wecom_bot'))
        AND platform.personal_runtime_authorized(target,target_agent,actor,principal)
        -- The provider currently creates a new session per submit. #4442 supplies verified continuation.
        AND (NOT new_execution OR NOT EXISTS (SELECT 1 FROM platform.conversation_executions e WHERE e.conversation_id=conv))))
    AND NOT EXISTS (SELECT 1 FROM platform.conversations c WHERE c.id=conv
        AND c.personal_runtime_target IS DISTINCT FROM target)
$$;
--> statement-breakpoint
CREATE FUNCTION platform.pin_personal_runtime() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    target jsonb;
BEGIN
    -- All normal entry points lock Agent before Conversation. The same order also
    -- serializes first admission with bind/unbind and parallel sends on this Conversation.
    PERFORM 1 FROM platform.agents WHERE id=NEW.agent_id FOR SHARE;

    PERFORM 1 FROM platform.external_services s
        JOIN platform.agent_personal_runtime_bindings b ON b.service_id=s.id
        WHERE b.agent_id=NEW.agent_id AND b.target IS NOT NULL FOR SHARE OF s,b;
    target := platform.current_personal_runtime(NEW.agent_id);
    IF target IS NOT NULL THEN
        LOCK TABLE platform.platform_user_disables IN SHARE MODE;
    END IF;
    IF TG_TABLE_NAME='conversation_executions' THEN
        PERFORM 1 FROM platform.conversations WHERE id=NEW.conversation_id FOR UPDATE;
        IF NOT platform.personal_runtime_admission_allowed(target,NEW.agent_id,NEW.actor_id,NEW.principal_type,NEW.channel_id,NEW.conversation_id,true) THEN
            RAISE EXCEPTION 'Conversation personal Runtime unavailable' USING ERRCODE='23514', CONSTRAINT='personal_runtime_execution_scope';
        END IF;
    ELSIF NOT platform.personal_runtime_admission_allowed(target,NEW.agent_id,NEW.actor_id,NEW.principal_type,NEW.channel_id,NULL) THEN
        RAISE EXCEPTION 'Personal Runtime unavailable' USING ERRCODE='23514', CONSTRAINT='personal_runtime_execution_scope';
    END IF;
    NEW.personal_runtime_target := target;
    RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pin_personal_runtime_conversation BEFORE INSERT ON platform.conversations
FOR EACH ROW EXECUTE FUNCTION platform.pin_personal_runtime();
--> statement-breakpoint
CREATE TRIGGER pin_personal_runtime_execution BEFORE INSERT ON platform.conversation_executions
FOR EACH ROW EXECUTE FUNCTION platform.pin_personal_runtime();

--> statement-breakpoint
CREATE FUNCTION platform.personal_runtime_reply_allowed(execution text, recipient text, conversation_type text)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT NOT EXISTS (SELECT 1 FROM platform.conversation_executions e WHERE e.execution_id=execution
        AND e.personal_runtime_target IS NOT NULL AND (conversation_type IS DISTINCT FROM 'single'
            OR NOT platform.personal_runtime_authorized(e.personal_runtime_target,e.agent_id,recipient,e.principal_type)))
$$;
