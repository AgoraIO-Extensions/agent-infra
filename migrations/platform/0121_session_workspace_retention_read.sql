-- Keep operator retention previews aligned with the Worker without granting access to
-- checkpoint chains, raw lifecycle payloads, or principal identifiers.
CREATE FUNCTION platform_reclamation_read.checkpoint_fact(value jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'object' THEN (
    SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
    FROM jsonb_each(value)
    WHERE key IN ('schemaVersion', 'podUid', 'sequence', 'outcome', 'operationId', 'intentId', 'expiredAt')
      AND jsonb_typeof(value) IN ('string', 'number', 'boolean', 'null')
  ) ELSE 'null'::jsonb END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION platform_reclamation_read.identity(value jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'object' THEN (SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}'::jsonb END)
    WHERE key IN ('kind', 'namespace', 'name', 'uid', 'resourceVersion', 'controllerUid', 'sdkTextOnly')
      AND jsonb_typeof(value) IN ('string', 'number', 'boolean', 'null'))
    || CASE WHEN jsonb_typeof(value->'controllerUid') IN ('object', 'array')
      THEN '{"controllerUid":null}'::jsonb ELSE '{}'::jsonb END
  ELSE 'null'::jsonb END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION platform_reclamation_read.stop_receipt(value jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'object' THEN
    (SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}'::jsonb END)
    WHERE key IN ('schemaVersion', 'sandboxId', 'sessionId', 'sourceGeneration', 'sourceResourceFence', 'targetGeneration', 'targetResourceFence')
      AND jsonb_typeof(value) IN ('string', 'number', 'boolean', 'null'))
    || jsonb_build_object(
      'retainedPVC', platform_reclamation_read.identity(value->'retainedPVC'),
      'removed', CASE WHEN jsonb_typeof(value->'removed') = 'array' THEN (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
          'resource', platform_reclamation_read.identity(item->'resource'),
          'preconditions', platform_reclamation_read.identity(item->'preconditions'),
          'absence', platform_reclamation_read.identity(item->'absence')
        ) ORDER BY ord), '[]'::jsonb)
        FROM jsonb_array_elements(value->'removed') WITH ORDINALITY AS e(item, ord)
      ) ELSE 'null'::jsonb END
    )
    || CASE WHEN value ? 'checkpoint' THEN jsonb_build_object('checkpoint', platform_reclamation_read.checkpoint_fact(value->'checkpoint')) ELSE '{}'::jsonb END
  ELSE 'null'::jsonb END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION platform_reclamation_read.observation(value jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'object' THEN
    (SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(value) = 'object' THEN value ELSE '{}'::jsonb END)
    WHERE key = 'status'
      AND jsonb_typeof(value) IN ('string', 'number', 'boolean', 'null'))
    -- Keep malformed field presence as JSON null so Core rejects it without seeing its contents.
    || CASE WHEN value ? 'failureCode' THEN jsonb_build_object('failureCode',
      platform_reclamation_read.scalar(value->'failureCode')) ELSE '{}'::jsonb END
    || jsonb_build_object('resources', CASE WHEN jsonb_typeof(value->'resources') = 'array' THEN (
      SELECT coalesce(jsonb_agg(platform_reclamation_read.identity(item) ORDER BY ord), '[]'::jsonb)
      FROM jsonb_array_elements(value->'resources') WITH ORDINALITY AS e(item, ord)
    ) ELSE 'null'::jsonb END)
    || CASE WHEN value ? 'sourceStop' THEN jsonb_build_object('sourceStop', platform_reclamation_read.stop_receipt(value->'sourceStop')) ELSE '{}'::jsonb END
    || CASE WHEN value ? 'deletionProgress' THEN jsonb_build_object('deletionProgress', platform_reclamation_read.deletion_progress(value->'deletionProgress')) ELSE '{}'::jsonb END
    || CASE WHEN value ? 'workspaceCheckpointRestore' THEN jsonb_build_object('workspaceCheckpointRestore', (
      SELECT CASE WHEN value->'workspaceCheckpointRestore' = projected THEN projected ELSE 'null'::jsonb END
      FROM (
        SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) AS projected
        FROM jsonb_each(CASE WHEN jsonb_typeof(value->'workspaceCheckpointRestore') = 'object'
          THEN value->'workspaceCheckpointRestore' ELSE '{}'::jsonb END) AS e
        WHERE (e.key = 'schemaVersion' AND e.value = '1'::jsonb)
           OR (e.key = 'sequence' AND jsonb_typeof(e.value) = 'number')
           OR (e.key = 'podUid' AND jsonb_typeof(e.value) = 'string')
           OR (e.key = 'chainSha256' AND e.value #>> '{}' ~ '^[a-f0-9]{64}$')
      ) restore
    )) ELSE '{}'::jsonb END
    || CASE WHEN value ? 'workspaceSnapshot' THEN jsonb_build_object('workspaceSnapshot', (
      SELECT CASE WHEN value->'workspaceSnapshot' = projected THEN projected ELSE 'null'::jsonb END
      FROM (
        SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) AS projected
        FROM jsonb_each(CASE WHEN jsonb_typeof(value->'workspaceSnapshot') = 'object'
          THEN value->'workspaceSnapshot' ELSE '{}'::jsonb END) AS e
        WHERE e.key IN ('podUid', 'imageDigest', 'outcome', 'attempt', 'durationMs')
          AND jsonb_typeof(e.value) IN ('string', 'number', 'boolean', 'null')
      ) snapshot
    )) ELSE '{}'::jsonb END
  ELSE 'null'::jsonb END;
$$;
--> statement-breakpoint
CREATE OR REPLACE VIEW platform_reclamation_read.allocations WITH (security_barrier = true) AS
SELECT a.session_generation, a.resource_fence, a.agent_id, a.conversation_id, a.sandbox_id,
       a.resource_name, a.status, a.desired_state,
       platform_reclamation_read.observation(a.resource_observation) AS resource_observation,
       a.workspace_storage,
       coalesce(a.checkpoint_state ? 'archive', false) AS archive_pending,
       (a.checkpoint_last_sequence = 0 AND NOT coalesce(
         a.checkpoint_state #>> '{archiveFailure,sessionGeneration}' = a.session_generation::text
         AND a.checkpoint_state #>> '{archiveFailure,resourceFence}' = a.resource_fence::text
         AND a.checkpoint_state #>> '{archiveFailure,uid}' = a.resource_observation #>> '{sourceStop,retainedPVC,uid}', false)) AS archive_unattempted,
       CASE WHEN coalesce(a.checkpoint_state #>> '{archivedSource,settledFence}', a.checkpoint_state #>> '{archivedSource,resourceFence}') = a.resource_fence::text
         AND a.resource_observation->'resources' = '[]'::jsonb
         AND a.resource_observation->'sourceStop' = a.checkpoint_state #> '{archivedSource,observation,sourceStop}'
         THEN a.checkpoint_state #>> '{archivedSource,resourceFence}' END AS archive_source_fence,
       platform_reclamation_read.observation(a.checkpoint_state #> '{archivedSource,observation}') AS archived_observation,
       a.resource_policy->>'namespace' AS policy_namespace,
       a.checkpoint_state #>> '{profile,namespace}' AS checkpoint_namespace,
       (c.personal_runtime_target IS NULL AND c.actor_id = a.actor_id
         AND c.principal_type = a.principal_type AND c.channel_id = a.channel_id) AS matches_platform_session
FROM platform.session_sandbox_allocations a
JOIN platform.conversations c ON c.id = a.conversation_id
WHERE a.status = 'stopped' AND a.desired_state = 'stopped';
--> statement-breakpoint
CREATE OR REPLACE VIEW platform_reclamation_read.outbox_items WITH (security_barrier = true) AS
SELECT id, scope_type, scope_id, operation, status, lease_owner, updated_at,
       jsonb_build_object('lifecycle', jsonb_build_object(
         'source', jsonb_build_object(
           'sandbox', jsonb_build_object(
             'agentId', platform_reclamation_read.scalar(payload #> '{lifecycle,source,sandbox,agentId}'),
             'sessionId', platform_reclamation_read.scalar(payload #> '{lifecycle,source,sandbox,sessionId}'),
             'sandboxId', platform_reclamation_read.scalar(payload #> '{lifecycle,source,sandbox,sandboxId}'),
             'generation', platform_reclamation_read.scalar(payload #> '{lifecycle,source,sandbox,generation}'),
             'resourceName', platform_reclamation_read.scalar(payload #> '{lifecycle,source,sandbox,resourceName}')
           ),
           'resourceFence', platform_reclamation_read.scalar(payload #> '{lifecycle,source,resourceFence}'),
           'policy', CASE WHEN nullif(payload #> '{lifecycle,source,policy}', 'null') IS NOT NULL
             THEN jsonb_build_object('namespace', platform_reclamation_read.scalar(payload #> '{lifecycle,source,policy,namespace}'))
               || CASE WHEN nullif(payload #> '{lifecycle,source,policy,workspaceCheckpoint}', 'null') IS NOT NULL
                 THEN '{"workspaceCheckpoint":true}'::jsonb ELSE '{}'::jsonb END
               || CASE WHEN payload #>> '{lifecycle,source,policy,podController}' = 'sig-core-v1.0.12'
                 THEN '{"podController":"sig-core-v1.0.12"}'::jsonb ELSE '{}'::jsonb END END,
           'observation', platform_reclamation_read.observation(payload #> '{lifecycle,source,observation}'),
           'deployment', CASE WHEN nullif(payload #> '{lifecycle,source,deployment}', 'null') IS NOT NULL THEN true END,
           'modelProjection', CASE WHEN nullif(payload #> '{lifecycle,source,modelProjection}', 'null') IS NOT NULL THEN true END
         ),
         'authority', jsonb_build_object('managementFence', platform_reclamation_read.scalar(payload #> '{lifecycle,authority,managementFence}')),
         'stopReceipt', CASE WHEN EXISTS (
           SELECT 1 FROM platform.session_sandbox_allocations a
           WHERE a.sandbox_id = payload #>> '{lifecycle,stopReceipt,sandboxId}'
             AND a.conversation_id = scope_id
             AND a.resource_observation->'sourceStop' = payload #> '{lifecycle,stopReceipt}'
         ) THEN platform_reclamation_read.stop_receipt(payload #> '{lifecycle,stopReceipt}') END,
         'preparation', CASE WHEN nullif(payload #> '{lifecycle,preparation}', 'null') IS NOT NULL THEN true END,
         'resumeRequested', CASE WHEN nullif(payload #> '{lifecycle,resumeRequested}', 'null') <> 'false' THEN true END
       ) || CASE WHEN (payload->'lifecycle') ? 'deletionProgress'
            THEN jsonb_build_object('deletionProgress',
              platform_reclamation_read.deletion_progress(payload #> '{lifecycle,deletionProgress}'))
            ELSE '{}'::jsonb END
         || CASE WHEN payload->'lifecycle' ? 'checkpointDeletion' THEN
              jsonb_build_object('checkpointDeletion', platform_reclamation_read.checkpoint_fact(payload #> '{lifecycle,checkpointDeletion}'))
            ELSE '{}'::jsonb END) AS payload,
       (payload #>> '{lifecycle,source,modelProjection,standardTemplateBinding,templateId}' = 'pi'
         AND payload #>> '{lifecycle,source,modelProjection,standardTemplateBinding,driver}' = 'pi'
         AND payload #>> '{lifecycle,source,modelProjection,standardTemplateBinding,imageDigest}' =
             payload #>> '{lifecycle,source,policy,imageDigest}') AS pi_source
FROM platform.outbox_items
WHERE scope_type = 'conversation' AND operation = 'conversation.sandbox.reconcile.v1'
  AND status = 'succeeded' AND lease_owner IS NULL;
--> statement-breakpoint
CREATE VIEW platform_reclamation_read.workspace_state WITH (security_barrier = true) AS
SELECT a.conversation_id, a.sandbox_id, a.agent_id,
       coalesce(a.resource_policy->>'namespace', a.resource_observation #>> '{sourceStop,retainedPVC,namespace}') AS namespace,
       c.status AS conversation_status, a.status AS sandbox_status, a.workspace_storage,
       coalesce(a.checkpoint_state #>> '{archive,phase}',
         CASE WHEN a.checkpoint_state #>> '{archiveFailure,outcome}' = 'over_limit' THEN 'failed' END) AS archive_phase,
       coalesce(a.checkpoint_state #>> '{archive,result,outcome}',
         CASE WHEN a.checkpoint_state #>> '{archiveFailure,outcome}' = 'over_limit' THEN 'over_limit' END) AS archive_copy_outcome,
       a.checkpoint_state #>> '{expiration,id}' AS expiration, ch.released, ch.compute_released
FROM platform.session_sandbox_allocations a
JOIN platform.conversations c ON c.id = a.conversation_id
LEFT JOIN platform.session_sandbox_resource_charges ch ON ch.sandbox_id = a.sandbox_id;
--> statement-breakpoint
CREATE VIEW platform_reclamation_read.workspace_journal WITH (security_barrier = true) AS
SELECT id, target_id, agent_id, details->>'sandboxId' AS sandbox_id, details->>'namespace' AS namespace,
       action, request_id, occurred_at
FROM platform.audit_events
WHERE target_type = 'conversation' AND action IN (
  'conversation.workspace.reclamation.started', 'conversation.workspace.reclamation.completed',
  'conversation.workspace.archive.started', 'conversation.workspace.archive.delete_authorized',
  'conversation.workspace.archive.completed', 'conversation.workspace.archive.over_limit',
  'conversation.workspace.checkpoint.expiration.started',
  'conversation.workspace.checkpoint.expiration.completed'
);
