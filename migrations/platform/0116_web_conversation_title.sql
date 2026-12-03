ALTER TABLE "platform"."conversations" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "platform"."conversations" ADD CONSTRAINT "conversation_web_title" CHECK ("platform"."conversations"."title" IS NULL OR ("platform"."conversations"."channel_id" = 'web' AND "platform"."conversations"."principal_type" = 'user' AND char_length("platform"."conversations"."title") BETWEEN 1 AND 60));
--> statement-breakpoint
CREATE FUNCTION platform.web_conversation_title(first_message text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
	SELECT CASE WHEN first_message !~ '^[[:space:]]*$' THEN left(first_message, 30) END;
$$;
--> statement-breakpoint
CREATE FUNCTION platform.initialize_web_conversation_title()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
	-- The message admission transaction holds the conversation row lock.
	UPDATE platform.conversations c
	SET title = platform.web_conversation_title(NEW.text)
	WHERE c.id = NEW.conversation_id AND c.channel_id = 'web'
		AND c.principal_type = 'user' AND c.title IS NULL
		AND NOT EXISTS (SELECT 1 FROM platform.conversation_messages m WHERE m.conversation_id = c.id);
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER initialize_web_conversation_title
BEFORE INSERT ON platform.conversation_messages
FOR EACH ROW EXECUTE FUNCTION platform.initialize_web_conversation_title();
--> statement-breakpoint
UPDATE platform.conversations c
SET title = platform.web_conversation_title((
	SELECT m.text FROM platform.conversation_messages m
	WHERE m.conversation_id = c.id
	ORDER BY m.created_at, m.message_id
	LIMIT 1
))
WHERE c.channel_id = 'web' AND c.principal_type = 'user' AND c.title IS NULL
	AND EXISTS (SELECT 1 FROM platform.conversation_messages m WHERE m.conversation_id = c.id);
