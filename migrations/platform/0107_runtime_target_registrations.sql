CREATE TABLE "platform"."runtime_target_registrations" (
	"agent_id" text NOT NULL,
	"source" text NOT NULL,
	"registration" jsonb NOT NULL,
	CONSTRAINT "runtime_target_registrations_agent_id_source_pk" PRIMARY KEY("agent_id","source"),
	CONSTRAINT "runtime_target_registration_source" CHECK ("platform"."runtime_target_registrations"."source" in ('managed', 'personal'))
);
--> statement-breakpoint
ALTER TABLE "platform"."conversation_executions" ADD COLUMN "managed_runtime_target" jsonb;--> statement-breakpoint
ALTER TABLE "platform"."workload_reconciliations" ADD COLUMN "registered_pod_uid" text;--> statement-breakpoint
ALTER TABLE "platform"."runtime_target_registrations" ADD CONSTRAINT "runtime_target_registrations_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "platform"."agents"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- Both publishers enter through their authenticated, fenced Platform transactions.
-- The Adapter owns its device/Runtime references. Kubernetes identity belongs to the deployer.
CREATE FUNCTION platform.runtime_target_publication_v1(target_agent text, publisher text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,platform AS $$
SELECT jsonb_build_object('schemaVersion', 1, 'serviceId', 'platform-managed',
    'deviceRef', w.agent_id, 'runtimeRef', w.agent_id, 'revision', w.revision,
    'instance', w.state->'identity', 'podUid', w.registered_pod_uid, 'fence', w.state->'fence') AS registration
FROM platform.workload_reconciliations w
WHERE w.agent_id = target_agent AND publisher = 'managed' AND w.registered_pod_uid IS NOT NULL AND w.state->>'phase' = 'ready' AND w.state->'verifiedRevision' = to_jsonb(w.revision)
  AND jsonb_typeof(w.state->'fence') = 'number'
  AND jsonb_typeof(w.state#>'{identity,generation}') = 'number'
  AND length(w.state#>>'{identity,uid}') > 0
  AND w.state#>>'{verified,deployment,agentId}' = w.agent_id
  AND w.state#>>'{verified,deployment,runtimeManifest,interactionMode}' = 'platform-adapter'
UNION ALL
SELECT jsonb_build_object('schemaVersion', 1, 'serviceId', b.service_id,
    'deviceRef', b.target->'deviceRef', 'runtimeRef', b.target->'runtimeRef',
    'revision', b.revision, 'ownerId', b.owner_id) AS registration
FROM platform.agent_personal_runtime_bindings b
WHERE b.agent_id = target_agent AND publisher = 'personal' AND b.target IS NOT NULL
$$;
--> statement-breakpoint
-- The proposal can only publish the exact current source row. A reconnect with the
-- same facts leaves the row untouched. A delayed proposal for a replaced target fails.
CREATE FUNCTION platform.register_runtime_target_v1(target_agent text, publisher text, proposal jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,platform AS $$
DECLARE authorized jsonb;
BEGIN
  IF publisher = 'managed' THEN
    PERFORM 1 FROM platform.workload_reconciliations WHERE agent_id=target_agent FOR SHARE;
  ELSIF publisher = 'personal' THEN
    PERFORM 1 FROM platform.agent_personal_runtime_bindings WHERE agent_id=target_agent FOR SHARE;
  ELSE
    RETURN false;
  END IF;
  authorized := platform.runtime_target_publication_v1(target_agent,publisher);
  IF proposal IS DISTINCT FROM authorized THEN RETURN false; END IF;
  IF authorized IS NULL THEN
    DELETE FROM platform.runtime_target_registrations WHERE agent_id=target_agent AND source=publisher;
  ELSE
    INSERT INTO platform.runtime_target_registrations AS r(agent_id,source,registration)
    VALUES(target_agent,publisher,authorized)
    ON CONFLICT(agent_id,source) DO UPDATE SET registration=excluded.registration
      WHERE r.registration IS DISTINCT FROM excluded.registration;
  END IF;
  RETURN true;
END
$$;
--> statement-breakpoint
CREATE FUNCTION platform.publish_runtime_target_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,platform AS $$
DECLARE target_agent text := coalesce(NEW.agent_id,OLD.agent_id);
DECLARE proposal jsonb;
BEGIN
  proposal := platform.runtime_target_publication_v1(target_agent,TG_ARGV[0]);
  PERFORM platform.register_runtime_target_v1(target_agent,TG_ARGV[0],proposal);
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- During a rolling upgrade an older Worker writes state without supplying fresh Pod evidence.
-- Closing a generation withdraws its proof, including on writers predating this column.
CREATE FUNCTION platform.clear_superseded_runtime_pod_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,platform AS $$
BEGIN
  IF NEW.state->>'phase' IS DISTINCT FROM 'ready' OR
    (NEW.registered_pod_uid IS NOT DISTINCT FROM OLD.registered_pod_uid AND
      (NEW.revision IS DISTINCT FROM OLD.revision OR NEW.state->'identity' IS DISTINCT FROM OLD.state->'identity'
       OR NEW.state->'fence' IS DISTINCT FROM OLD.state->'fence')) THEN
    NEW.registered_pod_uid := NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER clear_superseded_runtime_pod BEFORE UPDATE OF state,revision ON platform.workload_reconciliations
  FOR EACH ROW EXECUTE FUNCTION platform.clear_superseded_runtime_pod_v1();
--> statement-breakpoint
CREATE TRIGGER managed_runtime_target_publication AFTER INSERT OR UPDATE OF state,revision,registered_pod_uid OR DELETE
  ON platform.workload_reconciliations FOR EACH ROW EXECUTE FUNCTION platform.publish_runtime_target_v1('managed');
--> statement-breakpoint
CREATE TRIGGER personal_runtime_target_publication AFTER INSERT OR UPDATE OF target,revision,owner_id,service_id OR DELETE
  ON platform.agent_personal_runtime_bindings FOR EACH ROW EXECUTE FUNCTION platform.publish_runtime_target_v1('personal');
--> statement-breakpoint
INSERT INTO platform.runtime_target_registrations(agent_id,source,registration)
  SELECT agent_id,'personal',platform.runtime_target_publication_v1(agent_id,'personal')
  FROM platform.agent_personal_runtime_bindings WHERE target IS NOT NULL;
--> statement-breakpoint
-- Preserve the configured personal lane even while its registration is unavailable.
-- New Task admission and the hosted publisher now consume the same registration contract.
CREATE OR REPLACE FUNCTION platform.current_personal_runtime(target_agent text)
RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object(
        'ownerId', b.owner_id, 'serviceId', b.service_id,
        'serviceRevision', CASE WHEN v.runtime_discovery AND r.registration IS NOT NULL THEN s.active END,
        'bindingRevision', b.revision, 'deviceRef', r.registration->>'deviceRef',
        'runtimeRef', r.registration->>'runtimeRef')
    FROM platform.agent_personal_runtime_bindings b
    JOIN platform.external_services s ON s.id=b.service_id
    LEFT JOIN platform.runtime_target_registrations r ON r.agent_id=b.agent_id AND r.source='personal'
    LEFT JOIN platform.external_service_versions v ON (v.id,v.revision)=(s.id,s.active)
    WHERE b.agent_id=target_agent AND b.target IS NOT NULL
$$;
