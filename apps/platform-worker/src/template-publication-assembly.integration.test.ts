import postgres from "postgres";
import { expect, it } from "vitest";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { createWorkerTemplatePublicationV1 } from "./template-publication-worker.js";

it("the assembly configuration leaves the original C1 assignment stopped with no new conversation or prepared publication", async () => {
	const assemblyFile = new URL(
		"../../../deploy/ack/isolated-publication-assembly.ts",
		import.meta.url,
	).href;
	const configurationFile = new URL(
		"../../../deploy/ack/chart/files/template-publication.mjs",
		import.meta.url,
	).href;
	const { assemblyValues } = await import(/* @vite-ignore */ assemblyFile);
	const { createWorkerPublicationConfiguration } = await import(
		/* @vite-ignore */ configurationFile
	);
	const sandboxId = "c1000000-0000-4000-8000-000000000001";
	const database = await startPostgresTestDatabase("4405-assembly");
	const sql = postgres(database.databaseUrl, { max: 2, onnotice: () => {} });
	try {
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision)
			values('agent-c1',1,'authority-c1')`;
		await sql`insert into platform.conversations
			(id,agent_id,actor_id,principal_type,channel_id,status,session_generation,authorization_revision,last_conversation_cursor,created_at,updated_at)
			values('conversation-c1','agent-c1','owner-c1','user','web','ready',3,'authority-c1',0,now(),now())`;
		await sql`insert into platform.session_sandbox_allocations
			(sandbox_id,conversation_id,agent_id,actor_id,principal_type,channel_id,session_generation,resource_name,workspace_scope,status,desired_state,resource_fence,resource_policy,resource_observation,created_at,updated_at)
			values(${sandboxId},'conversation-c1','agent-c1','owner-c1','user','web',3,${`sandbox-${sandboxId}`},${sandboxId},'stopped','stopped',7,
				'{}'::jsonb,${sql.json({
					status: "stopped",
					resources: [
						{
							kind: "PersistentVolumeClaim",
							namespace: "ack-community-m1-4405",
							name: "workspace-c1",
							uid: "pvc-c1",
							resourceVersion: "9",
						},
					],
				})},now(),now())`;

		const snapshot = async () => ({
			conversations:
				await sql`select id,agent_id,session_generation from platform.conversations order by id`,
			assignments:
				await sql`select sandbox_id,conversation_id,session_generation,status,desired_state,resource_fence,resource_observation
				from platform.session_sandbox_allocations order by sandbox_id`,
			publications:
				await sql`select id,status from platform.template_publications order by id`,
		});
		const before = await snapshot();
		const values = assemblyValues(
			{
				publicOrigin: "https://localhost:18451",
				ingress: { enabled: false },
				automaticTemplatePublication: { enabled: false },
				images: { runtimeHost: { digest: "previous" } },
			},
			"codex-fixture",
		);
		const selected = Object.values(
			values.automaticTemplatePublication.publicationIds,
		);
		const publications = await createWorkerPublicationConfiguration(
			values.automaticTemplatePublication.origin,
			selected,
		);
		const worker = createWorkerTemplatePublicationV1({
			databaseUrl: database.databaseUrl,
			templateModelBindings: [],
			publications,
		});
		try {
			await worker.runOnce();
		} finally {
			await worker.close();
		}
		expect(await snapshot()).toEqual(before);
		expect(before.assignments).toMatchObject([
			{
				sandbox_id: sandboxId,
				conversation_id: "conversation-c1",
				status: "stopped",
				desired_state: "stopped",
				resource_observation: { resources: [{ uid: "pvc-c1" }] },
			},
		]);
		expect(before.conversations).toHaveLength(1);
		expect(before.publications).toEqual([]);
	} finally {
		await sql.end();
		await database.stop();
	}
}, 45_000);
