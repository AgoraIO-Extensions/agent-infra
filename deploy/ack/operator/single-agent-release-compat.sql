-- Retained writer for bindings that predate the preview registration protocol.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
SELECT set_config('deployment_ops.release_record', :'release_record', true) AS release_input,
       set_config('deployment_ops.database', :'database_name', true) AS database_input,
       set_config('deployment_ops.application_role', :'application_role', true) AS application_input,
       set_config('deployment_ops.administrator_role', :'administrator_role', true) AS administrator_input \gset
\if :{?next_release_record}
SELECT set_config('deployment_ops.next_release_record', :'next_release_record', true) AS next_input \gset
\endif

DO $publish$
DECLARE
    approval jsonb := current_setting('deployment_ops.release_record')::jsonb;
    candidate jsonb := COALESCE(NULLIF(approval, 'null'::jsonb),
        NULLIF(current_setting('deployment_ops.next_release_record', true), '')::jsonb);
    binding_doc jsonb := approval->'binding';
    target_doc jsonb := binding_doc->'target';
    database_name text := current_setting('deployment_ops.database');
    application_role text := current_setting('deployment_ops.application_role');
    administrator_role text := current_setting('deployment_ops.administrator_role');
    writer oid;
    schema_owner oid;
    relation regclass;
    previous_binding jsonb;
    previous_source text;
BEGIN
    IF current_database() <> database_name OR current_user <> administrator_role THEN
        RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_WRITER_INVALID';
    END IF;
    SELECT oid INTO STRICT writer FROM pg_roles WHERE rolname = current_user;

    -- Serialize the first installation, replacements and revocations in this database.
    PERFORM pg_advisory_xact_lock(hashtextextended('deployment_ops.single_agent_template_release', 0));
    SELECT nspowner INTO schema_owner FROM pg_namespace WHERE nspname = 'deployment_ops';
    IF schema_owner IS NOT NULL AND schema_owner <> writer THEN
        RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_SCHEMA_OWNER_INVALID';
    END IF;
    relation := to_regclass('deployment_ops.single_agent_template_release');
    IF relation IS NOT NULL AND NOT EXISTS (
        SELECT FROM pg_class WHERE oid = relation AND relowner = writer AND relkind = 'r'
    ) THEN
        RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_TABLE_OWNER_INVALID';
    END IF;
    IF approval = 'null'::jsonb AND relation IS NULL THEN
        RETURN;
    END IF;

    IF approval <> 'null'::jsonb THEN
        IF (jsonb_typeof(approval) = 'object'
            AND approval - ARRAY['sourceSha','binding'] = '{}'::jsonb
            AND jsonb_typeof(approval->'sourceSha') = 'string'
            AND approval->>'sourceSha' ~ '^[a-f0-9]{40}$'
            AND jsonb_typeof(binding_doc) = 'object'
            AND binding_doc - ARRAY['schemaVersion','revision','target','operatorIds','expiresAt'] = '{}'::jsonb
            AND binding_doc->'schemaVersion' = '1'::jsonb
            AND jsonb_typeof(binding_doc->'revision') = 'string'
            AND length(binding_doc->>'revision') BETWEEN 1 AND 1024
            AND jsonb_typeof(binding_doc->'operatorIds') = 'array'
            AND jsonb_array_length(binding_doc->'operatorIds') = 1
            AND jsonb_typeof(binding_doc#>'{operatorIds,0}') = 'string'
            AND length(binding_doc#>>'{operatorIds,0}') BETWEEN 1 AND 1024
            AND jsonb_typeof(target_doc) = 'object'
            AND target_doc - ARRAY['schemaVersion','releaseId','agentId','templateId',
                'expectedConfigurationRevision','expectedImageDigest','targetImageDigest'] = '{}'::jsonb
            AND target_doc->'schemaVersion' = '1'::jsonb
            AND jsonb_typeof(target_doc->'releaseId') = 'string'
            AND target_doc->>'releaseId' ~ '^[A-Za-z0-9._~-]{1,128}$'
            AND jsonb_typeof(target_doc->'agentId') = 'string'
            AND length(target_doc->>'agentId') BETWEEN 1 AND 1024
            AND jsonb_typeof(target_doc->'templateId') = 'string'
            AND length(target_doc->>'templateId') BETWEEN 1 AND 1024
            AND jsonb_typeof(target_doc->'expectedConfigurationRevision') = 'number'
            AND target_doc->>'expectedConfigurationRevision' ~ '^[1-9][0-9]*$'
            AND (target_doc->>'expectedConfigurationRevision')::numeric <= 9007199254740991
            AND target_doc->>'expectedImageDigest' ~ '^sha256:[a-f0-9]{64}$'
            AND target_doc->>'targetImageDigest' ~ '^sha256:[a-f0-9]{64}$'
            AND target_doc->>'expectedImageDigest' <> target_doc->>'targetImageDigest'
        ) IS NOT TRUE THEN
            RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_RECORD_INVALID';
        END IF;
        IF binding_doc ? 'expiresAt' AND (
            jsonb_typeof(binding_doc->'expiresAt') = 'string'
            AND binding_doc->>'expiresAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
            AND isfinite((binding_doc->>'expiresAt')::timestamptz)
        ) IS NOT TRUE THEN
            RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_EXPIRY_INVALID';
        END IF;
    END IF;

    IF relation IS NOT NULL THEN
        SELECT source_sha, binding INTO previous_source, previous_binding
        FROM deployment_ops.single_agent_template_release WHERE id;
        IF FOUND THEN
            IF previous_binding->>'revision' = candidate#>>'{binding,revision}'
               AND (previous_source, previous_binding) IS DISTINCT FROM (candidate->>'sourceSha', candidate->'binding') THEN
                RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_REVISION_REUSED';
            END IF;
            -- Platform holds the shared side from authorization through the configuration commit.
            PERFORM pg_advisory_xact_lock(hashtextextended('template-publication:' || (previous_binding#>>'{target,templateId}'), 0));
        END IF;
    END IF;

    IF schema_owner IS NULL THEN
        EXECUTE format('CREATE SCHEMA deployment_ops AUTHORIZATION %I', administrator_role);
    END IF;
    IF relation IS NULL THEN
        CREATE TABLE deployment_ops.single_agent_template_release (
            id boolean PRIMARY KEY CHECK (id),
            source_sha text NOT NULL CHECK (source_sha ~ '^[a-f0-9]{40}$'),
            binding jsonb NOT NULL CHECK (jsonb_typeof(binding) = 'object')
        );
    END IF;
    EXECUTE format('REVOKE ALL ON SCHEMA deployment_ops FROM PUBLIC, %I', application_role);
    EXECUTE format('GRANT USAGE ON SCHEMA deployment_ops TO %I', application_role);
    EXECUTE format('REVOKE ALL ON deployment_ops.single_agent_template_release FROM PUBLIC, %I', application_role);
    EXECUTE format('GRANT SELECT ON deployment_ops.single_agent_template_release TO %I', application_role);
    -- Default privileges or role memberships must not give the API writes indirectly.
    IF EXISTS (
        SELECT FROM pg_roles r WHERE pg_has_role(application_role, r.oid, 'SET')
        AND (r.oid = writer OR has_schema_privilege(r.oid, 'deployment_ops', 'CREATE')
            OR has_table_privilege(r.oid, 'deployment_ops.single_agent_template_release',
                                   'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            OR has_any_column_privilege(r.oid, 'deployment_ops.single_agent_template_release',
                                        'INSERT, UPDATE, REFERENCES'))
    ) THEN
        RAISE EXCEPTION 'SINGLE_AGENT_RELEASE_API_ACL_INVALID';
    END IF;

    IF approval = 'null'::jsonb THEN
        DELETE FROM deployment_ops.single_agent_template_release WHERE id;
    ELSE
        INSERT INTO deployment_ops.single_agent_template_release AS current_binding (id, source_sha, binding)
        VALUES (true, approval->>'sourceSha', binding_doc)
        ON CONFLICT (id) DO UPDATE SET source_sha = EXCLUDED.source_sha, binding = EXCLUDED.binding
        WHERE (current_binding.source_sha, current_binding.binding)
            IS DISTINCT FROM (EXCLUDED.source_sha, EXCLUDED.binding);
    END IF;
END
$publish$;
COMMIT;
