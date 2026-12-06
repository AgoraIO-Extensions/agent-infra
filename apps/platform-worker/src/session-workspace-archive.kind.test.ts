import { randomUUID } from "node:crypto";
import { migratePlatformDatabase } from "@agent-infra/platform-store";
import {
	CoreV1Api,
	KubeConfig,
	type V1ConfigMap,
	type V1NetworkPolicy,
	type V1PersistentVolumeClaim,
	type V1Pod,
} from "@kubernetes/client-node";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { workloadTestPolicy } from "./kubernetes.fixture.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import { createSessionWorkspaceArchiver } from "./session-workspace-archive.js";
import {
	sessionWorkspacePvcPort,
	startSessionWorkspaceRetention,
} from "./session-workspace-retention.js";
import { sessionSandboxRuntimeAuthFixture } from "./test-support/session-sandbox-v4.js";
import { workloadEgressRulesV1 } from "./workload-network.js";

it.skipIf(process.env.WORKSPACE_RETENTION_KIND_TEST !== "1")(
	"checks the real mounted PVC identity and expires only the due unprotected workspace",
	async () => {
		const context = process.env.WORKLOAD_KIND_CONTEXT;
		const kubeconfig = process.env.KUBECONFIG;
		const image = process.env.WORKSPACE_RETENTION_KIND_IMAGE;
		if (
			!context?.startsWith("kind-workload-") ||
			!kubeconfig ||
			!image?.includes("@sha256:")
		)
			throw new Error(
				"An explicit isolated kind configuration and pinned fixture image are required",
			);
		const config = new KubeConfig();
		config.loadFromFile(kubeconfig);
		config.setCurrentContext(context);
		const root = config.makeApiClient(CoreV1Api);
		const namespace = `retention-${randomUUID().slice(0, 8)}`;
		const client = createWorkerKubernetesClientV1(namespace, config);
		const pvc = sessionWorkspacePvcPort(client);
		const sandboxId = randomUUID();
		const name = `sandbox-${sandboxId}`;
		const operationId = randomUUID();
		const converter = `${name}-cold-archive`;
		const metadata = {
			namespace,
			name: converter,
			labels: { "agent-infra.agora.io/workspace-archive": operationId },
		};
		const profile = {
			namespace,
			templateImage: image,
			initImage: image,
			volumeBytes: 16 * 1024 ** 3,
			ephemeralStorageBytes: 20 * 1024 ** 3,
		};
		const policy = {
			...workloadTestPolicy,
			namespace,
			runtimeAuth: {
				...sessionSandboxRuntimeAuthFixture,
				fileExchangeOrigin: "http://fixture-file-plane:3000",
			},
			fileExchangeEgress: [
				{
					destination: { namespace, podLabels: { app: "fixture-file-plane" } },
					port: 3000,
				},
			],
		};
		const egress = workloadEgressRulesV1({
			fileExchangeEgress: policy.fileExchangeEgress,
			dnsEgress: policy.dnsEgress,
		});
		const archiveNetwork = {
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata,
			spec: {
				podSelector: { matchLabels: metadata.labels },
				policyTypes: ["Ingress", "Egress"],
				ingress: [],
				egress,
			},
		} satisfies V1NetworkPolicy;
		const firstPV = `${namespace}-original`;
		const secondPV = `${namespace}-replacement`;
		const expiryPV = `${namespace}-expiry`;
		async function createClaim(pv: string, claimName = name) {
			await root.createPersistentVolume({
				body: {
					apiVersion: "v1",
					kind: "PersistentVolume",
					metadata: { name: pv },
					spec: {
						storageClassName: "",
						claimRef: { name: claimName, namespace },
						capacity: { storage: "1Mi" },
						accessModes: ["ReadWriteOnce"],
						persistentVolumeReclaimPolicy: "Retain",
						hostPath: { path: `/tmp/${pv}`, type: "DirectoryOrCreate" },
					},
				},
			});
			await client.create<V1PersistentVolumeClaim>({
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: { name: claimName, namespace },
				spec: {
					storageClassName: "",
					volumeName: pv,
					accessModes: ["ReadWriteOnce"],
					resources: { requests: { storage: "1Mi" } },
				},
			});
			return vi.waitFor(
				async () => {
					const live = await client.read<V1PersistentVolumeClaim>(
						"PersistentVolumeClaim",
						claimName,
					);
					const uid = live?.metadata?.uid;
					const resourceVersion = live?.metadata?.resourceVersion;
					expect(live?.status?.phase).toBe("Bound");
					expect(live?.metadata?.finalizers).toContain(
						"kubernetes.io/pvc-protection",
					);
					if (!uid || !resourceVersion)
						throw new Error("Claim identity unavailable");
					return { uid, resourceVersion };
				},
				{ timeout: 30_000, interval: 200 },
			);
		}
		async function mountClaim() {
			await client.create<V1Pod>({
				apiVersion: "v1",
				kind: "Pod",
				metadata,
				spec: {
					automountServiceAccountToken: false,
					containers: [
						{
							name: "archive",
							image,
							command: ["node", "/app/dist/workspaceCheckpointArchive.mjs"],
							volumeMounts: [
								{
									name: "source",
									mountPath: "/archive-source",
									readOnly: true,
								},
								{ name: "fixture", mountPath: "/app/dist" },
							],
						},
					],
					volumes: [
						{
							name: "source",
							persistentVolumeClaim: { claimName: name, readOnly: true },
						},
						{ name: "fixture", configMap: { name: "mount-observer" } },
					],
				},
			});
			return vi.waitFor(
				async () => {
					const pod = await client.read<V1Pod>("Pod", converter);
					expect(
						pod?.status?.containerStatuses?.[0]?.state?.running,
					).toBeTruthy();
					if (!pod?.metadata?.uid) throw new Error("Pod identity unavailable");
					return pod;
				},
				{ timeout: 90_000, interval: 300 },
			);
		}
		await root.createNamespace({ body: { metadata: { name: namespace } } });
		try {
			await client.create<V1ConfigMap>({
				apiVersion: "v1",
				kind: "ConfigMap",
				metadata: { name: "mount-observer", namespace },
				data: {
					"workspaceCheckpointArchive.mjs": "setInterval(() => {}, 1000)",
				},
			});
			await client.create(archiveNetwork);
			await client.create<V1NetworkPolicy>({
				...archiveNetwork,
				metadata: { namespace, name: "unrelated-session" },
				spec: {
					podSelector: {
						matchExpressions: [{ key: "session", operator: "Exists" }],
					},
					policyTypes: ["Egress"],
					egress: [{}],
				},
			});
			await client.create<V1NetworkPolicy>({
				...archiveNetwork,
				metadata: { namespace, name: "approved-file-plane" },
				spec: {
					podSelector: {},
					policyTypes: ["Egress"],
					egress,
				},
			});
			await client.create<V1NetworkPolicy>({
				...archiveNetwork,
				metadata: { namespace, name: "unapproved-destination" },
				spec: {
					podSelector: {
						matchExpressions: [{ key: "session", operator: "DoesNotExist" }],
					},
					policyTypes: ["Egress"],
					egress: [{}],
				},
			});
			const original = await createClaim(firstPV);
			const originalPod = await mountClaim();
			const target = {
				...original,
				name,
				namespace,
				sandboxId,
				sessionId: "fixture-session",
				agentId: "fixture-agent",
				sessionGeneration: 1,
				resourceFence: 2,
			};
			type FixtureArchive = NonNullable<
				Awaited<
					ReturnType<
						Parameters<
							typeof createSessionWorkspaceArchiver
						>[0]["store"]["readPvcArchive"]
					>
				>
			>;
			let intent: FixtureArchive = {
				target,
				operationId,
				profile,
				phase: "copy",
				sequence: 1,
				chargeApplicable: false,
			};
			const release = vi.fn(async () => {
				const {
					podUid: _pod,
					confirmedPodUid: _confirmed,
					result: _saved,
					...unbound
				} = intent;
				intent = unbound;
			});
			const authorize = vi.fn(async () => undefined);
			const unexpected = async () => {
				throw new Error("Unexpected write after a read-only mount");
			};
			const archiver = createSessionWorkspaceArchiver({
				store: {
					pendingPvcArchives: async () => ({ targets: [intent], next: "" }),
					withPvcArchiveLock: async (_id, apply) => apply(),
					readPvcArchive: async () => intent,
					duePvcArchives: async () => ({ candidates: [], next: "" }),
					authorizePvcArchiveCopy: authorize,
					releasePvcArchivePod: release,
					preparePvcArchive: unexpected,
					prepareArchivedPvcDeletion: unexpected,
					completePvcArchive: unexpected,
				},
				client,
				profile: {
					...profile,
					initImage: `registry.example.test/worker@sha256:${"0".repeat(64)}`,
				},
				pvc,
				policy,
				serviceToken: "fixture-only-authentication-material",
			});
			const signal = new AbortController().signal;
			await archiver.runOnce(signal);
			expect(authorize).not.toHaveBeenCalled();
			const unapproved = await client.read<V1NetworkPolicy>(
				"NetworkPolicy",
				"unapproved-destination",
			);
			if (!unapproved)
				throw new Error("Unapproved NetworkPolicy fixture unavailable");
			await client.delete(unapproved);
			await vi.waitFor(async () =>
				expect(
					await client.read("NetworkPolicy", "unapproved-destination"),
				).toBeNull(),
			);
			await archiver.runOnce(signal);
			expect(authorize).toHaveBeenCalledExactlyOnceWith(
				intent,
				originalPod.metadata?.uid,
			);
			await client.delete(originalPod);
			await vi.waitFor(
				async () => expect(await client.read("Pod", converter)).toBeNull(),
				{ timeout: 60_000, interval: 250 },
			);
			const retiredPodUid = originalPod.metadata?.uid;
			const abandonedResult = {
				...intent,
				podUid: retiredPodUid,
				confirmedPodUid: retiredPodUid,
				result: { outcome: "saved" as const },
			};
			intent = abandonedResult;
			await archiver.runOnce(signal);
			expect(release).toHaveBeenCalledExactlyOnceWith(
				abandonedResult,
				retiredPodUid,
			);

			const retryPod = await mountClaim();
			authorize.mockClear();
			await archiver.runOnce(signal);
			expect(authorize).toHaveBeenCalledExactlyOnceWith(
				intent,
				retryPod.metadata?.uid,
			);
			expect(await pvc.read(name)).toMatchObject({ uid: original.uid });
			await client.delete(retryPod);
			await vi.waitFor(
				async () => expect(await client.read("Pod", converter)).toBeNull(),
				{ timeout: 60_000, interval: 250 },
			);
			await pvc.delete(target);
			await vi.waitFor(async () => expect(await pvc.read(name)).toBeNull(), {
				timeout: 60_000,
				interval: 250,
			});
			const replacement = await createClaim(secondPV);
			expect(replacement.uid).not.toBe(original.uid);
			const replacementPod = await mountClaim();
			expect(replacementPod.metadata?.uid).not.toBe(originalPod.metadata?.uid);
			authorize.mockClear();
			release.mockClear();
			await archiver.runOnce(signal);
			expect(authorize).not.toHaveBeenCalled();
			expect(release).not.toHaveBeenCalled();
			expect((await pvc.read(name))?.uid).toBe(replacement.uid);

			// The expiry Worker shares the real API above with its PostgreSQL journal.
			const expiredSandbox = randomUUID();
			const expiredName = `sandbox-${expiredSandbox}`;
			const expired = await createClaim(expiryPV, expiredName);
			const database = await startPostgresTestDatabase(
				"workspace-retention-kind",
			);
			const sql = postgres(database.databaseUrl, { onnotice: () => undefined });
			try {
				await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
				await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values ('agent',1,'auth')`;
				for (const sample of [
					{
						sessionId: "expired",
						sandboxId: expiredSandbox,
						name: expiredName,
						physical: expired,
					},
					{ sessionId: "protected", sandboxId, name, physical: replacement },
				]) {
					const identity = {
						...sample.physical,
						kind: "PersistentVolumeClaim",
						namespace,
						name: sample.name,
					};
					const stopReceipt = {
						schemaVersion: 1,
						sandboxId: sample.sandboxId,
						sessionId: sample.sessionId,
						sourceGeneration: 1,
						sourceResourceFence: 1,
						targetGeneration: 1,
						targetResourceFence: 2,
						removed: [],
						retainedPVC: identity,
					};
					const observation = {
						status: "stopped",
						resources: [identity],
						sourceStop: stopReceipt,
					};
					const lifecycle = {
						schemaVersion: 1,
						reason: "idle_reclaim",
						source: {
							sandbox: {
								schemaVersion: 1,
								sandboxId: sample.sandboxId,
								sessionId: sample.sessionId,
								agentId: "agent",
								principal: { kind: "user", id: "user" },
								channelId: "web",
								generation: 1,
								resourceName: sample.name,
								workspaceScope: sample.sandboxId,
							},
							resourceFence: 1,
							policy: {
								namespace,
								resourceConfigurationHash: "retention",
								configurationRevision: 1,
								workloadRevision: 1,
								managementFence: 1,
								imageDigest: "sha256:fixture",
							},
							observation: { status: "stopped", resources: [identity] },
						},
						stopReceipt,
					};
					await sql`insert into platform.conversations
						(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision)
						values (${sample.sessionId},'agent','user','web','ready',1,'auth')`;
					await sql`insert into platform.session_sandbox_allocations (sandbox_id,conversation_id,agent_id,actor_id,principal_type,channel_id,session_generation,
						resource_name,workspace_scope,status,created_at,updated_at,resource_fence,desired_state,resource_observation)
						values (${sample.sandboxId},${sample.sessionId},'agent','user','user','web',1,${sample.name},${sample.sandboxId},'stopped',now(),now(),2,'stopped',${sql.json(observation)})`;
					await sql`insert into platform.session_sandbox_resource_charges (sandbox_id,namespace,resources,compute_released)
						values (${sample.sandboxId},${namespace},'{}',true)`;
					await sql`insert into platform.outbox_items (id,scope_type,scope_id,operation,payload,status,trace_id)
						values (${sample.sessionId},'conversation',${sample.sessionId},'conversation.sandbox.reconcile.v1',${sql.json({ lifecycle })},'succeeded','trace')`;
					await sql`insert into platform.conversation_audit_events (id,conversation_id,agent_id,actor_id,action,trace_id,request_id,occurred_at,details)
						values (${sample.sessionId},${sample.sessionId},'agent','user','conversation.sandbox.observed','trace','request',now()-interval '91 days',
						${sql.json({ sandboxId: sample.sandboxId, sessionGeneration: 1, resourceFence: 2, status: "stopped" })})`;
				}
				const retention = startSessionWorkspaceRetention({
					databaseUrl: database.databaseUrl,
					client,
					signal,
					policy: {
						namespace,
						minimumStoppedMs: 90 * 86_400_000,
						retainedAgentIds: [],
						retainedSessionIds: ["protected"],
						retainedSandboxIds: [],
					},
				});
				try {
					await vi.waitFor(
						async () => {
							expect(await pvc.read(expiredName)).toBeNull();
							expect(
								await sql`select target_id from platform.audit_events where action='conversation.workspace.reclamation.completed'`,
							).toEqual([{ target_id: "expired" }]);
						},
						{ timeout: 75_000, interval: 250 },
					);
					expect((await pvc.read(name))?.uid).toBe(replacement.uid);
					expect(
						await sql`select id,status from platform.conversations order by id`,
					).toEqual([
						{ id: "expired", status: "unavailable" },
						{ id: "protected", status: "ready" },
					]);
				} finally {
					await retention.close();
				}
			} finally {
				await sql.end();
				await database.stop();
			}
		} finally {
			await root.deleteNamespace({ name: namespace });
			for (const name of [firstPV, secondPV, expiryPV])
				await root.deletePersistentVolume({ name }).catch(() => {});
		}
	},
	330_000,
);
