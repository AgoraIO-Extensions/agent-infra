import { createHash, randomUUID } from "node:crypto";
import { workspaceCheckpointLimitBytesV1 } from "@agent-infra/contracts/files";
import { FakeObjectStorageV1 } from "@agent-infra/object-storage";
import {
	migratePlatformDatabase,
	PostgresSessionWorkspaceReclamationStoreV1,
	PostgresWorkspaceCheckpointStoreV1,
} from "@agent-infra/platform-store";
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
import { createPlatformHealthApp } from "../../platform-api/src/app.js";
import { registerWorkspaceCheckpointRoutesV1 } from "../../platform-api/src/http/workspace-checkpoint-routes.js";
import { workloadTestPolicy } from "./kubernetes.fixture.js";
import {
	createWorkerKubernetesClientV1,
	type WorkerKubernetesClientV1,
} from "./kubernetes-client.js";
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
		const converterClient: WorkerKubernetesClientV1 = {
			...client,
			create: (resource) => {
				// Run the production Pods and Secret issuance. Replace only the
				// image's archive script with a test process that holds the mount.
				if (resource.kind === "Pod") {
					const pod = resource as V1Pod;
					if (pod.spec) pod.spec.terminationGracePeriodSeconds = 0;
					pod.spec?.containers[0]?.volumeMounts?.push({
						name: "fixture",
						mountPath: "/app/dist",
					});
					pod.spec?.volumes?.push({
						name: "fixture",
						configMap: { name: "mount-observer" },
					});
				}
				return client.create(resource);
			},
		};
		const archiveIntentFixture = (
			target: {
				namespace: string;
				uid: string;
				sandboxId: string;
				sessionId: string;
				resourceFence: number;
				sessionGeneration: number;
			},
			operationId = randomUUID(),
			chargeApplicable = true,
		) => ({
			target,
			operationId,
			phase: "copy",
			sequence: 1,
			chargeApplicable,
			namespace: target.namespace,
			sessionId: target.sessionId,
			sandboxId: target.sandboxId,
			resourceFence: target.resourceFence,
			generation: target.sessionGeneration,
			uid: target.uid,
		});

		const signal = new AbortController().signal;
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
			let replacement: Awaited<ReturnType<typeof createClaim>>;
			const archiveDatabase = await startPostgresTestDatabase(
				"workspace-converter-kind",
			);
			const archiveSql = postgres(archiveDatabase.databaseUrl, {
				onnotice: () => undefined,
			});
			const checkpoints = new PostgresWorkspaceCheckpointStoreV1(
				archiveDatabase.databaseUrl,
			);
			const archives = new PostgresSessionWorkspaceReclamationStoreV1(
				archiveDatabase.databaseUrl,
				{
					namespace,
					minimumStoppedMs: 90 * 86_400_000,
					retainedAgentIds: [],
					retainedSessionIds: [],
					retainedSandboxIds: [],
				},
				"converter-fixture",
			);
			try {
				await migratePlatformDatabase({
					databaseUrl: archiveDatabase.databaseUrl,
				});
				const stoppedPvc = {
					...original,
					kind: "PersistentVolumeClaim",
					namespace,
					name,
				};
				const observation = {
					status: "stopped",
					resources: [stoppedPvc],
					sourceStop: { retainedPVC: stoppedPvc },
				};
				const archive = {
					...archiveIntentFixture(target, operationId, false),
					profile,
				};
				await archiveSql`insert into platform.agents(id,current_configuration_revision,authorization_revision)
				values (${target.agentId},1,'auth')`;
				await archiveSql`insert into platform.conversations (id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision)
				values (${target.sessionId},${target.agentId},'user','web','ready',1,'auth')`;
				await archiveSql`insert into platform.session_sandbox_allocations (sandbox_id,conversation_id,agent_id,actor_id,principal_type,channel_id,session_generation,
				resource_name,workspace_scope,status,created_at,updated_at,resource_fence,desired_state,resource_observation,checkpoint_state,checkpoint_last_sequence)
				values (${sandboxId},${target.sessionId},${target.agentId},'user','user','web',1,${name},${sandboxId},'stopped',now(),now(),2,'stopped',${archiveSql.json(observation)},${archiveSql.json({ profile, archive })},1)`;
				const release = vi.spyOn(archives, "releasePvcArchivePod");
				const authorize = vi.spyOn(archives, "authorizePvcArchiveCopy");
				const serviceToken = "fixture-only-authentication-material";
				const archiver = createSessionWorkspaceArchiver({
					store: archives,
					client: converterClient,
					admission: {
						profile: {
							...profile,
							initImage: `registry.example.test/worker@sha256:${"0".repeat(64)}`,
						},
						pvc,
						policy,
						serviceToken,
					},
				});
				const app = createPlatformHealthApp();
				registerWorkspaceCheckpointRoutesV1(app, {
					store: checkpoints,
					storage: new FakeObjectStorageV1({
						contentPolicy: "workspace-checkpoint",
					}),
					services: [{ token: serviceToken, agentIds: [target.agentId] }],
					maxDeltas: 2,
					maxDeltaBytes: 1024,
					maxPartBytes: 1024,
					maxConcurrentTransfers: 1,
					timeoutMs: 1500,
				});
				const archivePath = `/internal/v1/files/conversations/${target.sessionId}/checkpoints/archive`;
				const headers = (token: string, uid: string) => ({
					authorization: `Bearer ${token}`,
					"x-platform-checkpoint-operation": operationId,
					"x-platform-archive-pod-uid": uid,
				});
				const send = (token: string, uid: string) =>
					app.request(`${archivePath}/confirm`, {
						method: "POST",
						headers: headers(token, uid),
					});
				async function mountClaim() {
					const pod = await vi.waitFor(
						async () => {
							await archiver.runOnce(signal);
							const candidate = await client.read<V1Pod>("Pod", converter);
							expect(
								candidate?.status?.containerStatuses?.[0]?.state?.running,
							).toBeTruthy();
							if (!candidate?.metadata?.uid)
								throw new Error("Pod identity unavailable");
							expect((await archives.readPvcArchive(sandboxId))?.podUid).toBe(
								candidate.metadata.uid,
							);
							return candidate;
						},
						{ timeout: 90_000, interval: 250 },
					);
					const uid = pod.metadata?.uid;
					const secretName = pod.spec?.volumes?.find(
						(volume) => volume.name === "token",
					)?.secret?.secretName;
					if (!secretName)
						throw new Error("Converter Secret reference unavailable");
					const credential = await root.readNamespacedSecret({
						namespace,
						name: secretName,
					});
					expect(credential.metadata?.ownerReferences).toEqual([
						{ apiVersion: "v1", kind: "Pod", name: converter, uid },
					]);
					expect(credential.immutable).toBe(true);
					expect(Object.keys(credential.data ?? {})).toEqual(["token"]);
					if (!uid || !credential.data?.token)
						throw new Error("Converter credential unavailable");
					return {
						pod,
						secretName,
						uid,
						token: Buffer.from(credential.data.token, "base64").toString(),
					};
				}

				await archiver.runOnce(signal);
				expect(authorize).not.toHaveBeenCalled();
				expect(await client.read("Pod", converter)).toBeNull();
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
				const originalConverter = await mountClaim();
				expect(authorize).toHaveBeenCalledTimes(1);
				const auth = headers(originalConverter.token, originalConverter.uid);
				const bytes = Buffer.from("synthetic converter part");
				const upload = {
					kind: "full",
					baseSequence: 0,
					workspaceBytes: bytes.length,
					parts: [
						{
							sizeBytes: bytes.length,
							sha256: createHash("sha256").update(bytes).digest("hex"),
						},
					],
				};
				const reserve = (requestHeaders: Record<string, string>) =>
					app.request(archivePath, {
						method: "POST",
						headers: { ...requestHeaders, "content-type": "application/json" },
						body: JSON.stringify(upload),
					});
				expect((await reserve(auth)).status).toBe(200);
				expect(
					(
						await app.request(`${archivePath}/parts/0`, {
							method: "PUT",
							headers: {
								...auth,
								"content-type": "application/octet-stream",
								"content-length": String(bytes.length),
							},
							body: bytes,
						})
					).status,
				).toBe(204);
				expect(
					(await send(originalConverter.token, originalConverter.uid)).status,
				).toBe(200);
				const retiredPodUid = originalConverter.uid;
				await client.delete(originalConverter.pod);
				await vi.waitFor(
					async () => expect(await client.read("Pod", converter)).toBeNull(),
					{ timeout: 60_000, interval: 250 },
				);
				await archiver.runOnce(signal);
				expect(release).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						operationId,
						confirmedPodUid: retiredPodUid,
						result: expect.objectContaining({ outcome: "saved" }),
					}),
					retiredPodUid,
				);
				expect(
					(await archives.readPvcArchive(sandboxId))?.podUid,
				).toBeUndefined();

				authorize.mockClear();
				const retryConverter = await mountClaim();
				expect(authorize).toHaveBeenCalledTimes(1);
				expect(retryConverter.uid).not.toBe(retiredPodUid);
				expect(retryConverter.secretName).not.toBe(
					originalConverter.secretName,
				);
				expect(
					(await send(originalConverter.token, retryConverter.uid)).status,
				).toBe(404);
				expect(
					(await send(retryConverter.token, retryConverter.uid)).status,
				).toBe(409);
				expect(
					(await reserve(headers(retryConverter.token, retryConverter.uid)))
						.status,
				).toBe(200);
				expect(
					(await send(retryConverter.token, retryConverter.uid)).status,
				).toBe(200);
				expect(await pvc.read(name)).toMatchObject({ uid: original.uid });
				await client.delete(retryConverter.pod);
				await vi.waitFor(
					async () => expect(await client.read("Pod", converter)).toBeNull(),
					{ timeout: 60_000, interval: 250 },
				);
				await archiver.runOnce(signal);
				expect(
					(await archives.readPvcArchive(sandboxId))?.podUid,
				).toBeUndefined();
				await pvc.delete(target);
				await vi.waitFor(async () => expect(await pvc.read(name)).toBeNull(), {
					timeout: 60_000,
					interval: 250,
				});
				replacement = await createClaim(secondPV);
				expect(replacement.uid).not.toBe(original.uid);
				authorize.mockClear();
				release.mockClear();
				await archiver.runOnce(signal);
				expect(authorize).not.toHaveBeenCalled();
				expect(release).not.toHaveBeenCalled();
				expect(await client.read("Pod", converter)).toBeNull();
				expect((await pvc.read(name))?.uid).toBe(replacement.uid);

				await vi.waitFor(async () => {
					expect(
						await client.readMetadata?.("Secret", originalConverter.secretName),
					).toBeNull();
					expect(
						await client.readMetadata?.("Secret", retryConverter.secretName),
					).toBeNull();
				});
			} finally {
				await Promise.all([
					archives.close(),
					checkpoints.close(),
					archiveSql.end(),
				]);
				await archiveDatabase.stop();
			}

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
				const expiredTarget = {
					...expired,
					namespace,
					name: expiredName,
					sandboxId: expiredSandbox,
					sessionId: "expired",
					agentId: "agent",
					sessionGeneration: 1,
					resourceFence: 2,
				};
				const oversized = {
					...archiveIntentFixture(expiredTarget),
					profile,
				};
				await sql`update platform.session_sandbox_allocations set checkpoint_last_sequence=1,
					checkpoint_state=${sql.json({ profile, archive: oversized })} where sandbox_id=${expiredSandbox}`;
				const retentionPolicy = {
					namespace,
					minimumStoppedMs: 90 * 86_400_000,
					retainedAgentIds: [],
					retainedSessionIds: ["protected"],
					retainedSandboxIds: [],
				};
				const archiveStore = new PostgresSessionWorkspaceReclamationStoreV1(
					database.databaseUrl,
					retentionPolicy,
					"converter-fixture",
				);
				const checkpoints = new PostgresWorkspaceCheckpointStoreV1(
					database.databaseUrl,
				);
				try {
					const launcher = createSessionWorkspaceArchiver({
						store: archiveStore,
						client: converterClient,
						pvc,
						admission: {
							profile,
							policy,
							serviceToken: "fixture-only-archive-token",
						},
					});
					const podUid = await vi.waitFor(
						async () => {
							await launcher.runOnce(signal);
							const uid = (await archiveStore.readPvcArchive(expiredSandbox))
								?.podUid;
							if (!uid) throw new Error("Expected converter authorization");
							return uid;
						},
						{ timeout: 90_000, interval: 250 },
					);
					const expiredConverterName = `${expiredName}-cold-archive`;
					expect(
						(await client.read<V1Pod>("Pod", expiredConverterName))?.metadata
							?.uid,
					).toBe(podUid);
					expect(
						await checkpoints.reserve(
							{
								sessionId: expiredTarget.sessionId,
								purpose: "archive",
								operationId: oversized.operationId,
								archivePodUid: podUid,
								authorize: () => true,
							},
							{
								kind: "over_limit",
								baseSequence: 0,
								workspaceBytes: workspaceCheckpointLimitBytesV1 + 1,
							},
							{
								maxPartBytes: 1024,
								maxDeltaBytes: 1024,
								maxDeltas: 2,
							},
						),
					).toEqual({ outcome: "over_limit", sequence: 1 });
					const mOnly = createSessionWorkspaceArchiver({
						store: archiveStore,
						client,
						pvc,
					});
					await vi.waitFor(
						async () => {
							await mOnly.runOnce(signal);
							expect(await client.read("Pod", expiredConverterName)).toBeNull();
							expect(
								await archiveStore.readPvcArchive(expiredSandbox),
							).toBeUndefined();
						},
						{ timeout: 60_000, interval: 250 },
					);
					expect(await pvc.read(expiredName)).toMatchObject({
						uid: expired.uid,
					});
					expect(
						await sql`select released from platform.session_sandbox_resource_charges where sandbox_id=${expiredSandbox}`,
					).toEqual([{ released: false }]);
					expect(
						await sql`select outcome from platform.audit_events where action='conversation.workspace.archive.over_limit'`,
					).toEqual([{ outcome: "failed" }]);
				} finally {
					await Promise.all([archiveStore.close(), checkpoints.close()]);
				}

				const retention = startSessionWorkspaceRetention({
					databaseUrl: database.databaseUrl,
					client,
					signal,
					policy: retentionPolicy,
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
