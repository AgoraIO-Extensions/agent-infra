import { createAgentVolumeReclamationV1 } from "@agent-infra/platform-core";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { PostgresAgentVolumeReclamationStoreV1 } from "./agent-volume-reclamation.js";
import { migratePlatformDatabase } from "./migrate.js";
import { startPostgresTestDatabase } from "./postgres-test.js";

it("checks stopped Agent and old Skill references and retains exact operation audit on a lost response", async () => {
	const db = await startPostgresTestDatabase("agent-volume-reclamation");
	const sql = postgres(db.databaseUrl, { onnotice: () => undefined });
	const store = new PostgresAgentVolumeReclamationStoreV1(
		db.databaseUrl,
		"ns-ref",
		"operator",
	);
	const target = {
		agentId: "agent-a",
		namespace: "platform",
		name: "agent-a51d7389ba2cb760d233154216317fce-data",
		uid: "original",
		resourceVersion: "9",
	};
	try {
		await migratePlatformDatabase(db);
		const configuration = {
			schemaVersion: 2,
			agentId: target.agentId,
			revision: 1,
			source: { kind: "standard" },
		};
		const state = {
			schemaVersion: 1,
			agentId: target.agentId,
			revision: 4,
			phase: "stopped",
			fence: 2,
			sourceLifecycleRevision: 2,
			identity: { uid: "controller-1", generation: 4 },
			candidate: { configuration },
			verified: {
				configuration,
				persistentVolumeUid: target.uid,
				deployment: {
					agentId: target.agentId,
					namespaceRef: "ns-ref",
					route: { exposure: "internal-only" },
					persistentVolume: { name: target.name, retention: "retain" },
				},
			},
		};
		await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values (${target.agentId},1,'auth')`;
		await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,workload_revision,fence)
			values ('application',${target.agentId},'owner','Agent','Test owner','disabled','trace','request',now(),2,1,'stopped',2,2)`;
		await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at)
			values (${target.agentId},1,'template',${sql.json(configuration)},now())`;
		await sql`insert into platform.workload_reconciliations(agent_id,revision,state) values (${target.agentId},4,${sql.json(state)})`;
		await sql`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision)
			values ('session',${target.agentId},'owner','web','active',1,'auth')`;
		await sql`insert into platform.outbox_items(id,scope_type,scope_id,operation,status,payload,trace_id,request_id)
			values ('session-prepare','conversation','session','conversation.sandbox.reconcile.v1','succeeded',
			'{"sessionGeneration":1,"deployment":{"skillGenerationId":"original-skill"}}'::jsonb,'trace','request')`;
		const read = vi.fn(async (): Promise<typeof target | null> => target);
		const remove = vi.fn(async () => {
			throw new Error("response lost");
		});
		const command = createAgentVolumeReclamationV1({
			store,
			policy: { namespace: target.namespace, retainedAgentIds: [] },
			volumes: { read, remove, unreferenced: async () => true },
		});
		await expect(command.dryRun([target.agentId])).resolves.toEqual([]);
		await sql`update platform.conversations set status = 'unavailable' where id = 'session'`;
		await expect(command.dryRun([target.agentId])).resolves.toEqual([target]);
		await expect(command.execute(target)).rejects.toThrow("response lost");
		await expect(command.inspect(target)).resolves.toEqual({
			journal: "started",
			pvc: target,
		});
		await expect(
			command.execute({ ...target, resourceVersion: "10" }),
		).rejects.toThrow("AGENT_VOLUME_AUDIT_CONFLICT");
		read.mockResolvedValue(null);
		await expect(command.execute(target)).resolves.toBe("completed");
		await expect(command.execute(target)).resolves.toBe("completed");
		await expect(command.inspect(target)).resolves.toEqual({
			journal: "completed",
			pvc: null,
		});
		expect(remove).toHaveBeenCalledExactlyOnceWith(target);
		const audit =
			await sql`select action, actor_id, details from platform.audit_events where target_id = ${target.agentId} order by occurred_at`;
		expect(Array.from(audit)).toEqual([
			{
				action: "agent.volume.reclamation.started",
				actor_id: "operator",
				details: target,
			},
			{
				action: "agent.volume.reclamation.completed",
				actor_id: "operator",
				details: target,
			},
		]);
	} finally {
		await Promise.all([store.close(), sql.end()]);
		await db.stop();
	}
}, 60_000);
