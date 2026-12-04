import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
	codexSessionExecutorAttestationV1,
	codexSessionExecutorBindingDigestV1,
	createCodexSessionExecutorBindingV1,
	issueExecutorStartIdentityV1,
} from "@agent-infra/agent-runtime";
import {
	canonicalWorkspaceCheckpointChainV1,
	type WorkspaceCheckpointRestoreV1,
} from "@agent-infra/contracts/files";
import { executorInstanceStartV2 } from "@agent-infra/contracts/runtime";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	sessionSandboxFileExchangeTokenV1,
	transitionExecutorInstanceV2,
} from "@agent-infra/platform-core";
import { openPostgresWorkloadReconciliationStoreV1 } from "@agent-infra/platform-store";
import {
	KubeConfig,
	type V1Pod,
	type V1Secret,
	type V1Service,
} from "@kubernetes/client-node";
import postgres from "postgres";
import { pack } from "tar-stream";
import { describe, expect, it } from "vitest";
import {
	archiveWorkspaceCheckpoint,
	collectWorkspaceCheckpoint,
} from "../../../apps/agent-runtime-host/src/workspace-checkpoint-archive.js";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { seedSessionSandboxFixture } from "../../../packages/platform-store/src/session-sandbox.fixture.js";
import { createProductionSessionSandboxReceiverV1 } from "./conversation-deployment.js";
import { createPlatformConversationWorkerV2 } from "./conversation-worker.js";
import {
	workloadDesiredFixture,
	workloadRegistryFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	createSessionSandboxWorkloadAdapterV1,
	type SessionSandboxAllocationV1,
	type SessionSandboxResourceInputV1,
	sessionSandboxExecutorReserveResourcesV1,
	sessionSandboxLabelsV1,
} from "./session-workload-adapter.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxModelProjectionFixture,
	sessionSandboxRuntimeAuthFixture,
	sessionSandboxRuntimeInputFixture,
	sessionSandboxTemplateBindingFixture,
} from "./test-support/session-sandbox-v4.js";
import {
	type WorkloadRuntimeOptionsV1,
	workloadResourceConfigurationHashV1,
} from "./workload-runtime.js";
import { observeWorkspaceCheckpointRestoreV1 } from "./workspace-checkpoint-pod.js";

const execFile = promisify(execFileCallback);
const enabled = process.env.WORKLOAD_KIND_SESSION_TEST === "1";
const namespace =
	process.env.WORKLOAD_KIND_SESSION_NAMESPACE ??
	`sandbox-${Date.now().toString(36)}-${process.pid}`;
function kubeArgs() {
	const kubeconfig = process.env.KUBECONFIG;
	const context = process.env.WORKLOAD_KIND_CONTEXT;
	if (!kubeconfig || !context)
		throw new Error(
			"Explicit KUBECONFIG and WORKLOAD_KIND_CONTEXT are required",
		);
	return ["--kubeconfig", kubeconfig, "--context", context];
}
async function kubectl(...args: string[]) {
	return (
		await execFile(
			"kubectl",
			[...kubeArgs(), "--namespace", namespace, ...args],
			{ timeout: 30_000 },
		)
	).stdout.trim();
}
async function eventually<T>(
	read: () => Promise<T>,
	done: (value: T) => boolean,
) {
	for (let attempt = 0; attempt < 180; attempt++) {
		const value = await read();
		if (done(value)) return value;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error("Session Sandbox resources did not converge");
}
// Pod Ready 后 EndpointSlice 与 kube-proxy 路由仍在异步收敛：只对 Service 不可达
// （exit 3）做有界重试；可达但状态码或 marker 不符（exit 2）仍立即失败。
async function expectServiceRetained(probePod: string, target: string) {
	for (let attempt = 1; ; attempt++) {
		try {
			await kubectl(
				"exec",
				probePod,
				"--",
				"node",
				"-e",
				`fetch('http://${target}.${namespace}.svc:8080/healthz',{signal:AbortSignal.timeout(2500)}).then(async r=>{const body=await r.json();if(r.status!==200||body.marker!=='retained')process.exit(2)}).catch(()=>process.exit(3))`,
			);
			return;
		} catch (error) {
			if ((error as { code?: unknown }).code !== 3 || attempt >= 30)
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
	}
}

const checkpointResultPath =
	"pi-paseo-workspaces/00000000-0000-4000-8000-000000000011/workspace/result.txt";
const checkpointHostPath = "runtime/host.json";
const sha256 = (content: string | Buffer) =>
	createHash("sha256").update(content).digest("hex");

function checkpointData(
	bytes: Buffer,
	sequence: number,
	workspaceBytes: number,
) {
	const metadata: WorkspaceCheckpointRestoreV1 = {
		sequence,
		chain: [
			{
				sequence,
				kind: "full",
				workspaceBytes,
				parts: [{ sizeBytes: bytes.length, sha256: sha256(bytes) }],
			},
		],
	};
	return { bytes, metadata };
}

async function coldCheckpointFixture() {
	const contents = '{"fixture":"restored"}';
	const archive = pack();
	archive.entry(
		{ name: "manifest.json" },
		JSON.stringify({
			schemaVersion: 1,
			sequence: 2,
			baseSequence: 0,
			kind: "full",
			deletePaths: [],
		}),
	);
	archive.entry({ name: `files/${checkpointHostPath}` }, contents);
	archive.finalize();
	return {
		...checkpointData(
			gzipSync(await buffer(archive)),
			2,
			Buffer.byteLength(contents),
		),
		contents,
	};
}

async function writeCheckpointPodFile(
	pod: string,
	path: string,
	contents: string,
) {
	await kubectl(
		"exec",
		pod,
		"--",
		"node",
		"-e",
		`const fs=require('node:fs'); const [file,contents]=process.argv.slice(1);
		 fs.mkdir(require('node:path').dirname(file),{recursive:true});
		 fs.writeFileSync(file,contents);`,
		`/workspace/${path}`,
		contents,
	);
}

function readCheckpointPodFile(pod: string, path: string) {
	return kubectl("exec", pod, "--", "cat", `/workspace/${path}`);
}

async function captureCheckpointPod(pod: string, sequence: number) {
	const snapshotDirectory = await mkdtemp(join(tmpdir(), "kind-checkpoint-"));
	try {
		for (const path of [checkpointHostPath, checkpointResultPath]) {
			const file = join(snapshotDirectory, path);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, await readCheckpointPodFile(pod, path));
		}
		const snapshot = await collectWorkspaceCheckpoint(snapshotDirectory);
		const archive = archiveWorkspaceCheckpoint(snapshot, sequence, 0);
		return checkpointData(
			await buffer(archive.body),
			sequence,
			snapshot.workspaceBytes,
		);
	} finally {
		await rm(snapshotDirectory, { recursive: true, force: true });
	}
}

async function serveCheckpointData(
	client: ReturnType<typeof createWorkerKubernetesClientV1>,
	image: string,
	token: string,
	{ bytes, metadata }: ReturnType<typeof checkpointData>,
) {
	const name = "platform-api";
	const labels = { component: name };
	const operationId = "00000000-0000-4000-8000-000000000021";
	const serve = `require('node:http').createServer((req,res)=>{
		if(req.url==='/healthz') return res.end('ok');
		const [token, operation, metadata, data] = process.argv.slice(1);
		const base='/internal/v1/files/conversations/session-kind-pi/checkpoints/restore';
		if(req.headers.authorization !== 'Bearer '+token ||
		   req.headers['x-platform-checkpoint-operation'] !== operation) {
			res.statusCode=404; return res.end();
		}
		if(req.url===base) return res.end(metadata);
		if(req.url===base+'/parts/0') return res.end(Buffer.from(data,'base64'));
		res.statusCode=404; res.end();
	}).listen(3000,'0.0.0.0')`;
	await client.create({
		apiVersion: "v1",
		kind: "Pod",
		metadata: { name, labels, namespace },
		spec: {
			containers: [
				{
					name,
					image,
					command: ["node", "-e", serve],
					args: [
						token,
						operationId,
						JSON.stringify(metadata),
						bytes.toString("base64"),
					],
					readinessProbe: { httpGet: { path: "/healthz", port: 3000 } },
				},
			],
		},
	} as V1Pod);
	await client.create({
		apiVersion: "v1",
		kind: "Service",
		metadata: { name, namespace },
		spec: { selector: labels, ports: [{ port: 3000, targetPort: 3000 }] },
	} as V1Service);
	await kubectl(
		"wait",
		"--for=condition=Ready",
		"pod/platform-api",
		"--timeout=60s",
	);
	return {
		sequence: metadata.sequence,
		operationId,
		chainSha256: sha256(canonicalWorkspaceCheckpointChainV1(metadata)),
	};
}

describe.skipIf(!enabled)("real SessionSandbox Worker isolation", () => {
	const modes = ["new", "cold", "loss-midturn", "loss-after-confirm"] as const;
	it.each(modes)(
		"%s checkpoint init",
		async (mode) => {
			const repository = process.env.WORKLOAD_KIND_REPOSITORY;
			const imageDigest = process.env.WORKLOAD_KIND_IMAGE_A;
			const initImage = process.env.WORKLOAD_KIND_CHECKPOINT_INIT_IMAGE;
			const evidenceDirectory = process.env.WORKLOAD_KIND_EVIDENCE_DIR;
			assert(repository && imageDigest && initImage && evidenceDirectory);
			const admin = new KubeConfig();
			admin.loadFromFile(process.env.KUBECONFIG ?? "");
			admin.setCurrentContext(process.env.WORKLOAD_KIND_CONTEXT ?? "");
			await execFile("kubectl", [
				...kubeArgs(),
				"create",
				"namespace",
				namespace,
			]);
			try {
				const client = createWorkerKubernetesClientV1(namespace, admin);
				const name = "sandbox-checkpoint-kind";
				const runtime = sessionSandboxRuntimeInputFixture({
					agentId: "agent-kind-pi",
					namespace,
					sandboxId: "checkpoint-kind",
				});
				const model = JSON.parse(runtime.modelConfiguration);
				for (const option of model.modelOptions) {
					option.protocol = "anthropic-messages-v1";
					option.authentication = "api-key";
				}
				const identity = {
					namespace,
					sandboxId: "checkpoint-kind",
					generation: 1,
					resourceFence: 1,
				};
				const token = sessionSandboxFileExchangeTokenV1(
					sessionSandboxDeploymentTokenFixture,
					identity,
				);
				const image = `${repository}@${imageDigest}`;
				const cold =
					mode === "cold" ? await coldCheckpointFixture() : undefined;
				let restoreBinding = cold
					? await serveCheckpointData(client, image, token, cold)
					: undefined;
				let allocation: SessionSandboxAllocationV1 = {
					...identity,
					schemaVersion: 1,
					principal: { kind: "user", id: "kind-user" },
					channelId: "web",
					agentId: "agent-kind-pi",
					sessionId: "session-kind-pi",
					resourceName: name,
					workspaceScope: identity.sandboxId,
					podName: name,
					serviceName: name,
					serviceAccountName: name,
					pvcName: name,
					networkPolicyName: name,
					secretName: name,
					imageDigest: image,
					authorizedIngressSelector: { component: "worker" },
					containerPort: 8080,
					workspaceMountPath: "/workspace",
					resources: {
						requests: { cpu: "100m", memory: "128Mi" },
						limits: { cpu: "1", memory: "1Gi" },
					},
					storageSize: "1Gi",
					desiredState: "running",
					checkpoint: {
						volumeBytes: 16 * 1024 ** 3,
						ephemeralStorageBytes: 20 * 1024 ** 3,
						initImage,
						...(restoreBinding && { restore: restoreBinding }),
					},
					egress: {
						dnsEgress: [
							{
								namespace: "kube-system",
								podLabels: { "k8s-app": "kube-dns" },
							},
						],
						fileExchangeEgress: [
							{
								destination: {
									namespace,
									podLabels: { component: "platform-api" },
								},
								port: 3000,
							},
						],
					},
					runtime: {
						...runtime,
						driver: "pi",
						modelConfiguration: JSON.stringify(model),
						fileExchange: {
							origin: `http://platform-api.${namespace}.svc:3000`,
							serviceToken: token,
						},
					},
				};
				const adapter = createSessionSandboxWorkloadAdapterV1({ client });
				const readyPod = () =>
					eventually(
						() => client.read<V1Pod>("Pod", name),
						(current) =>
							Boolean(
								current?.status?.conditions?.some(
									(condition) =>
										condition.type === "Ready" && condition.status === "True",
								),
							),
					);
				await adapter.apply(allocation);
				let pod = await readyPod();
				assert(pod?.metadata?.uid);
				let lostPodUid: string | undefined;
				let expectedResult: string | undefined;
				let expectedHost = cold?.contents;
				if (mode === "loss-midturn" || mode === "loss-after-confirm") {
					lostPodUid = pod.metadata.uid;
					const deliveredSequence = 2;
					const completedSequence =
						mode === "loss-midturn" ? 1 : deliveredSequence;
					expectedResult = `completed round ${completedSequence}`;
					expectedHost = JSON.stringify({
						terminalExecution: completedSequence,
					});
					await writeCheckpointPodFile(name, checkpointHostPath, expectedHost);
					await writeCheckpointPodFile(
						name,
						checkpointResultPath,
						expectedResult,
					);
					const checkpoint = await captureCheckpointPod(
						name,
						completedSequence,
					);
					restoreBinding = await serveCheckpointData(
						client,
						image,
						token,
						checkpoint,
					);

					if (mode === "loss-midturn") {
						const inFlightResult = `unconfirmed round ${deliveredSequence}`;
						await writeCheckpointPodFile(
							name,
							checkpointHostPath,
							JSON.stringify({ activeExecution: deliveredSequence }),
						);
						await writeCheckpointPodFile(
							name,
							checkpointResultPath,
							inFlightResult,
						);
						expect(
							await readCheckpointPodFile(name, checkpointResultPath),
						).toBe(inFlightResult);
					}
					// Simulate real EmptyDir loss after the next task starts or
					// after confirmation but before a terminal response is sent.
					const original = await client.read<V1Pod>("Pod", name);
					assert(original?.metadata?.uid === lostPodUid);
					await client.delete(original);
					await eventually(
						() => client.read<V1Pod>("Pod", name),
						(current) => current === null,
					);
					assert(allocation.checkpoint);
					allocation = {
						...allocation,
						checkpoint: { ...allocation.checkpoint, restore: restoreBinding },
					};
					await adapter.apply(allocation);
					pod = await readyPod();
					assert(pod?.metadata?.uid);
					expect(pod.metadata.uid).not.toBe(lostPodUid);
					expect(restoreBinding.sequence).toBe(completedSequence);
				}
				const restore = observeWorkspaceCheckpointRestoreV1(
					pod,
					restoreBinding,
				);
				expect(restore).toEqual({
					status: "complete",
					proof: {
						schemaVersion: 1,
						podUid: pod.metadata.uid,
						sequence: restoreBinding?.sequence ?? 0,
						...(restoreBinding && { chainSha256: restoreBinding.chainSha256 }),
					},
				});
				if (expectedHost)
					expect(await readCheckpointPodFile(name, checkpointHostPath)).toBe(
						expectedHost,
					);
				if (expectedResult)
					expect(await readCheckpointPodFile(name, checkpointResultPath)).toBe(
						expectedResult,
					);
				expect(
					pod.spec?.volumes?.filter((volume) => volume.persistentVolumeClaim),
				).toEqual([]);
				expect(await client.read("PersistentVolumeClaim", name)).toBeNull();
				const readback = await adapter.observe(allocation, [], "control");
				expect(readback.status).toBe("observed");
				expect(readback.resources.map(({ kind }) => kind).sort()).toEqual([
					"NetworkPolicy",
					"Pod",
					"Secret",
					"Service",
					"ServiceAccount",
				]);
				for (const resource of readback.resources) {
					const live = await client.read(resource.kind, resource.name);
					expect(resource).toMatchObject({
						uid: live?.metadata?.uid,
						resourceVersion: live?.metadata?.resourceVersion,
					});
				}
				await writeFile(
					`${evidenceDirectory}/checkpoint-init-${mode}.json`,
					JSON.stringify(
						{ initImage, lostPodUid, resources: readback.resources, restore },
						null,
						2,
					),
				);
			} finally {
				await execFile("kubectl", [
					...kubeArgs(),
					"delete",
					"namespace",
					namespace,
					"--wait=true",
				]);
			}
		},
		240_000,
	);

	it("reconciles two Store allocations through the Worker loop and proves isolation", async () => {
		const imageDigest = process.env.WORKLOAD_KIND_IMAGE_A;
		const imageRepository = process.env.WORKLOAD_KIND_REPOSITORY;
		const evidenceDirectory = process.env.WORKLOAD_KIND_EVIDENCE_DIR;
		assert(imageDigest && imageRepository && evidenceDirectory);
		const admin = new KubeConfig();
		admin.loadFromFile(process.env.KUBECONFIG ?? "");
		admin.setCurrentContext(process.env.WORKLOAD_KIND_CONTEXT ?? "");
		await execFile("kubectl", [
			...kubeArgs(),
			"create",
			"namespace",
			namespace,
		]);
		const client = createWorkerKubernetesClientV1(namespace, admin);
		const policy = { ...workloadTestPolicy, namespace, imageRepository };
		const desiredBase = workloadDesiredFixture(
			1,
			"agent-kind",
			"internal-only",
		);
		const desired = validateAgentWorkloadDesiredV1({
			...desiredBase,
			imageDigest,
			registryAdmission: {
				...desiredBase.registryAdmission,
				immutableDigest: imageDigest,
				policyEvidence: {
					...desiredBase.registryAdmission.policyEvidence,
					imageDigest,
				},
			},
		});
		const configuration = {
			schemaVersion: 2,
			agentId: desired.agentId,
			revision: 1,
			source: {
				kind: "custom",
				imageDigest: desired.imageDigest,
				admissionRevision: "kind",
				interactionMode: "platform-adapter",
				connectionEnabled: false,
			},
			modelConfiguration: null,
			environment: [],
			secrets: [],
			channels: [],
			channelRevision: "kind",
		};
		const capacity = {
			schemaVersion: 1,
			imageDigest: desired.imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			conformanceEvidenceHash: "c".repeat(64),
			maximumConcurrentExecutions: 1,
		};
		// Session Sandboxes accept only a keyless V4 projection (#1466).
		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId: desired.agentId,
			configurationRevision: 1,
			imageDigest: desired.imageDigest,
		});
		const version = {
			configuration,
			deployment: desired,
			executionCapacity: capacity,
			modelProjection,
		};
		const state = {
			schemaVersion: 1,
			agentId: desired.agentId,
			sourceConfigurationRevision: 1,
			sourceLifecycleRevision: 1,
			revision: 1,
			fence: 1,
			phase: "ready",
			candidate: version,
			verified: version,
			verifiedRevision: 1,
			identity: { uid: "controlled", generation: 1 },
			rollback: false,
			failureCode: null,
			attempts: 0,
			capabilities: {
				modelSelection: false,
				attachments: false,
				resultFiles: false,
				supplementaryInstruction: true,
				connection: false,
			},
		};
		const database = await startPostgresTestDatabase("session-sandbox-kind");
		const sql = postgres(database.databaseUrl, { onnotice: () => undefined });
		const controller = new AbortController();
		let worker:
			| ReturnType<typeof createPlatformConversationWorkerV2>
			| undefined;
		try {
			await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
			for (const sessionId of ["session-kind-a", "session-kind-b"]) {
				await sql`insert into platform.conversations (id, agent_id, actor_id, principal_type, channel_id, status, session_generation, authorization_revision, created_at, updated_at) values (${sessionId}, 'agent-kind', ${`actor-${sessionId}`}, 'user', 'web', 'ready', 1, 'kind', now(), now())`;
				await seedSessionSandboxFixture(sql, sessionId);
			}
			await sql`insert into platform.agents (id, current_configuration_revision, authorization_revision) values ('agent-kind', 1, 'kind')`;
			await sql`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-kind', 'actor-session-kind-a', now()), ('agent-kind', 'actor-session-kind-b', now())`;
			await sql`insert into platform.agent_applications (id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at, management_revision, approval_revision, desired_state, service_availability, workload_revision, fence) values ('application-kind', 'agent-kind', 'kind-user', 'Kind Agent', 'Test', 'available', 'trace', 'request', now(), 1, 1, 'running', 'ready', 1, 1)`;
			await sql`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, created_at, configuration) values ('agent-kind', 1, 'kind', now(), ${sql.json(configuration)})`;
			await sql`insert into platform.workload_reconciliations (agent_id, revision, state, next_attempt_at) values ('agent-kind', 1, ${sql.json(state)}, now() + interval '1 hour')`;
			// The fixture supplies only controlled admission. Store owns every lifecycle transition below.
			await sql`update platform.session_sandbox_allocations set status = 'allocated', resource_observation = null, updated_at = now() where conversation_id in ('session-kind-a', 'session-kind-b')`;
			await sql`update platform.outbox_items set status = 'pending', lease_owner = null, lease_expires_at = null, available_at = now(), updated_at = now() where scope_type = 'conversation' and scope_id in ('session-kind-a', 'session-kind-b') and operation = 'conversation.sandbox.reconcile.v1'`;
			await sql`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id, available_at, created_at, updated_at, status) select 'conversation:sandbox:' || conversation_id || ':1', 'conversation', conversation_id, 'conversation.sandbox.reconcile.v1', jsonb_build_object('schemaVersion', 1, 'conversationId', conversation_id, 'sessionGeneration', 1), 'trace', 'request', now(), now(), now(), 'pending' from platform.session_sandbox_allocations where conversation_id in ('session-kind-a', 'session-kind-b') on conflict (id) do update set status = 'pending', available_at = now(), lease_owner = null, lease_expires_at = null`;
			const workload: WorkloadRuntimeOptionsV1 = {
				workerId: "kind-session-worker",
				client,
				policy: { ...policy, runtimeAuth: sessionSandboxRuntimeAuthFixture },
				registry: workloadRegistryFixture(),
				admissionPolicyRef: "kind-policy",
				registrySubjectRef: "kind-subject",
				templateModelBindings: [
					sessionSandboxTemplateBindingFixture(desired.imageDigest),
				],
				decryptor: {
					decrypt: async () => ({
						outcome: "failed",
						code: "SECRET_KEY_UNAVAILABLE",
					}),
				},
				probeRuntime: async () => ({ core: "passed", capabilities: {} }),
			};
			const receiveSandbox = createProductionSessionSandboxReceiverV1(
				workload,
				{ serviceToken: sessionSandboxDeploymentTokenFixture },
			);
			const keys = generateKeyPairSync("ed25519");
			worker = createPlatformConversationWorkerV2({
				databaseUrl: database.databaseUrl,
				workerId: "kind-session-worker",
				signing: {
					issuer: "kind",
					workerId: "kind-session-worker",
					keyId: "kind-key",
					privateKey: keys.privateKey,
				},
				directory: {
					resolveUser: async (userId) => ({
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: [],
						authorizationRevision: "kind",
					}),
				},
				resolveRuntimeHost: async () => ({
					baseUrl: "http://unused.invalid",
					serviceToken: "kind",
					workerId: "kind-session-worker",
				}),
				sandboxPolicy: {
					namespace,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(policy),
				},
				receiveSandbox,
				signal: controller.signal,
				pollIntervalMs: 100,
				leaseDurationMs: 30_000,
				log: () => undefined,
			});
			worker.start();
			const readyRows = await eventually(
				async () =>
					sql`select sandbox_id, conversation_id, agent_id, resource_name, session_generation, resource_fence, status, resource_observation from platform.session_sandbox_allocations where conversation_id in ('session-kind-a', 'session-kind-b') order by conversation_id`,
				(rows) =>
					rows.length === 2 && rows.every((row) => row.status === "ready"),
			);
			const observations = readyRows.map(
				(row) =>
					row.resource_observation as {
						resources: Array<{
							kind: string;
							name: string;
							namespace: string;
							uid: string;
							resourceVersion: string;
						}>;
					},
			);
			for (const observation of observations) {
				expect(observation.resources).toHaveLength(6);
				expect(
					new Set(observation.resources.map((resource) => resource.kind)),
				).toEqual(
					new Set([
						"Pod",
						"Service",
						"ServiceAccount",
						"PersistentVolumeClaim",
						"NetworkPolicy",
						"Secret",
					]),
				);
				for (const resource of observation.resources) {
					expect(resource.namespace).toBe(namespace);
					expect(resource.uid).toBeTruthy();
					expect(resource.resourceVersion).toBeTruthy();
				}
			}
			expect(new Set(readyRows.map((row) => row.resource_name)).size).toBe(2);
			for (const row of readyRows) {
				const observation = row.resource_observation as {
					resources: Array<{
						kind: string;
						name: string;
						uid: string;
						resourceVersion: string;
					}>;
				};
				for (const identity of observation.resources) {
					const resource = await client.read(
						identity.kind as Parameters<typeof client.read>[0],
						identity.name,
					);
					expect(resource?.metadata?.labels).toMatchObject(
						sessionSandboxLabelsV1({
							agentId: row.agent_id,
							sessionId: row.conversation_id,
							sandboxId: row.sandbox_id,
							generation: Number(row.session_generation),
						}),
					);
					expect(resource?.metadata?.annotations).toMatchObject({
						"agent-infra.agora.io/agent-id": row.agent_id,
						"agent-infra.agora.io/session-id": row.conversation_id,
						"agent-infra.agora.io/managed": "session-sandbox-v1",
						"agent-infra.agora.io/fence": String(row.resource_fence),
					});
				}
			}
			const [a, b] = readyRows.map((row) => row.resource_name as string);
			assert(a && b);
			const workerProbe = "session-worker-probe";
			await kubectl(
				"run",
				workerProbe,
				"--image",
				`${imageRepository}@${imageDigest}`,
				"--restart=Never",
				"--labels",
				"component=worker",
				"--command",
				"--",
				"node",
				"-e",
				"setInterval(()=>{},60000)",
			);
			await kubectl(
				"wait",
				"pods",
				"--all",
				"--for=condition=Ready",
				"--timeout=120s",
			);
			for (const target of [a, b])
				await expectServiceRetained(workerProbe, target);
			for (const pod of [a, b])
				await kubectl(
					"exec",
					pod,
					"--",
					"node",
					"-e",
					"fetch('http://127.0.0.1:8080/healthz',{signal:AbortSignal.timeout(2500)}).then(async r=>{const body=await r.json();if(r.status!==200||body.marker!=='retained')process.exit(2)}).catch(()=>process.exit(3))",
				);
			const podA = await client.read<V1Pod>("Pod", a);
			const podB = await client.read<V1Pod>("Pod", b);
			const resourceSets = readyRows.map((row) => {
				const resources = (
					row.resource_observation as {
						resources: Array<{ kind: string; name: string; uid: string }>;
					}
				).resources;
				return {
					names: new Set(resources.map((resource) => resource.name)),
					uids: new Set(resources.map((resource) => resource.uid)),
				};
			});
			const [resourcesA, resourcesB] = resourceSets;
			assert(resourcesA && resourcesB);
			expect([...resourcesA.uids].some((uid) => resourcesB.uids.has(uid))).toBe(
				false,
			);
			const managedPodInputs = [
				{ pod: podA, resources: resourcesA },
				{ pod: podB, resources: resourcesB },
			] as const;
			for (const { pod, resources } of managedPodInputs) {
				const spec = pod?.spec;
				assert(spec);
				expect(resources.names.has(spec.serviceAccountName ?? "")).toBe(true);
				const workspace = spec.volumes?.find(
					(volume) => volume.name === "workspace",
				);
				expect(workspace?.persistentVolumeClaim?.claimName).toBeTruthy();
				expect(
					resources.names.has(
						workspace?.persistentVolumeClaim?.claimName ?? "",
					),
				).toBe(true);
				const secretRefs = spec.containers?.flatMap(
					(container) =>
						container.env?.flatMap((env) =>
							env.valueFrom?.secretKeyRef?.name
								? [env.valueFrom.secretKeyRef.name]
								: [],
						) ?? [],
				);
				expect(secretRefs.length).toBeGreaterThan(0);
				expect(secretRefs.every((name) => resources.names.has(name))).toBe(
					true,
				);
			}
			assert(podA?.status?.podIP && podB?.status?.podIP);
			for (const [source, targetIp] of [
				[a, podB.status.podIP],
				[b, podA.status.podIP],
			] as const) {
				const result = await execFile(
					"kubectl",
					[
						...kubeArgs(),
						"--namespace",
						namespace,
						"exec",
						source,
						"--",
						"node",
						"-e",
						`fetch('http://${targetIp}:8080/healthz',{signal:AbortSignal.timeout(2500)}).then(()=>process.exit(2)).catch(error=>{if(error.name==='TimeoutError'){console.log('DENIED_NETWORK_POLICY');process.exit(0)}console.error('UNEXPECTED_FETCH_FAILURE',error.name);process.exit(3)})`,
					],
					{ timeout: 30_000 },
				);
				expect(result.stdout.trim()).toMatch(
					/^DENIED_(HTTP_403|NETWORK_POLICY)$/,
				);
			}
			// A new verified deployment upgrades each idle Sandbox in place:
			// same Sandbox and PVC, new compute under the next fence (#1523).
			const upgradedState = structuredClone(state);
			upgradedState.revision = 2;
			upgradedState.verifiedRevision = 2;
			upgradedState.candidate = {
				...version,
				deployment: { ...desired, workloadRevision: 2 },
			};
			upgradedState.verified = upgradedState.candidate;
			await sql`update platform.workload_reconciliations set revision = 2, state = ${sql.json(upgradedState)}, next_attempt_at = now() where agent_id = 'agent-kind'`;
			// The periodic monitor step keeps the ready state; its write-back
			// writes the upgrade intents, as in production.
			const workloadStore = openPostgresWorkloadReconciliationStoreV1({
				databaseUrl: database.databaseUrl,
				retryDelayMs: 0,
				monitorDelayMs: 300_000,
			});
			try {
				expect(
					await workloadStore.runNext("kind-workload-worker", async (input) => {
						assert(input.state);
						return input.state;
					}),
				).toBe("advanced");
			} finally {
				await workloadStore.close();
			}
			const upgradedRows = await eventually(
				async () =>
					sql`select sandbox_id, resource_name, resource_fence::int as resource_fence, status, resource_policy, resource_observation from platform.session_sandbox_allocations where conversation_id in ('session-kind-a', 'session-kind-b') order by conversation_id`,
				(rows) =>
					rows.length === 2 &&
					rows.every(
						(row) =>
							row.status === "ready" &&
							row.resource_fence === 2 &&
							row.resource_policy?.workloadRevision === 2,
					),
			);
			const identity = (
				row: (typeof readyRows)[number] | (typeof upgradedRows)[number],
				kind: string,
			) =>
				(
					row.resource_observation as {
						resources: Array<{ kind: string; uid: string }>;
					}
				).resources.find((resource) => resource.kind === kind)?.uid;
			for (const [index, row] of upgradedRows.entries()) {
				const before = readyRows[index];
				assert(before);
				expect(row.sandbox_id).toBe(before.sandbox_id);
				expect(row.resource_name).toBe(before.resource_name);
				expect(identity(row, "PersistentVolumeClaim")).toBe(
					identity(before, "PersistentVolumeClaim"),
				);
				expect(identity(row, "Pod")).not.toBe(identity(before, "Pod"));
				const pod = await client.read<V1Pod>(
					"Pod",
					row.resource_name as string,
				);
				expect(pod?.metadata?.annotations).toMatchObject({
					"agent-infra.agora.io/fence": "2",
				});
			}
			await kubectl(
				"wait",
				"pods",
				"--all",
				"--for=condition=Ready",
				"--timeout=120s",
			);
			for (const target of [a, b])
				await expectServiceRetained(workerProbe, target);
			// Idle reclaim uses the same production Workload write-back and the
			// packaged Conversation Worker drain. The one-millisecond threshold
			// keeps this fixed kind receipt bounded.
			const pvcBeforeIdle = new Map(
				upgradedRows.map((row) => [
					row.sandbox_id as string,
					identity(row, "PersistentVolumeClaim"),
				]),
			);
			await sql`update platform.conversations
				set updated_at = clock_timestamp() - interval '1 minute'
				where id in ('session-kind-a', 'session-kind-b')`;
			await sql`update platform.workload_reconciliations
				set next_attempt_at = clock_timestamp() where agent_id = 'agent-kind'`;
			const idleWorkloadStore = openPostgresWorkloadReconciliationStoreV1({
				databaseUrl: database.databaseUrl,
				retryDelayMs: 0,
				monitorDelayMs: 300_000,
				idleSandboxReclaimAfterMs: 1,
			});
			try {
				expect(
					await idleWorkloadStore.runNext("kind-idle-worker", async (input) => {
						assert(input.state);
						return input.state;
					}),
				).toBe("advanced");
			} finally {
				await idleWorkloadStore.close();
			}
			const reclaimedRows = await eventually(
				async () =>
					sql`select sandbox_id, resource_name, resource_fence::int as resource_fence, status, resource_observation from platform.session_sandbox_allocations where conversation_id in ('session-kind-a', 'session-kind-b') order by conversation_id`,
				(rows) =>
					rows.length === 2 &&
					rows.every(
						(row) => row.status === "stopped" && row.resource_fence === 3,
					),
			);
			for (const row of reclaimedRows) {
				expect(
					await client.read("Pod", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("Service", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("ServiceAccount", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("NetworkPolicy", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("Secret", row.resource_name as string),
				).toBeNull();
				expect(identity(row, "PersistentVolumeClaim")).toBe(
					pvcBeforeIdle.get(row.sandbox_id as string),
				);
			}
			// The idle reclaim receipt above already proves the stopped lifecycle;
			// management-stop coverage remains in the existing Workload kind suite.
			const stoppedRows = reclaimedRows;
			for (const row of stoppedRows) {
				expect(
					await client.read("Pod", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("Service", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("ServiceAccount", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("NetworkPolicy", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read("Secret", row.resource_name as string),
				).toBeNull();
				expect(
					await client.read(
						"PersistentVolumeClaim",
						row.resource_name as string,
					),
				).not.toBeNull();
				expect(
					(
						row.resource_observation as { resources: Array<{ kind: string }> }
					).resources.map((resource) => resource.kind),
				).toEqual(["PersistentVolumeClaim"]);
			}
			await mkdir(evidenceDirectory, { recursive: true });
			await writeFile(
				`${evidenceDirectory}/session-sandbox-isolation.json`,
				`${JSON.stringify({ schemaVersion: 1, namespace, context: process.env.WORKLOAD_KIND_CONTEXT, databaseRows: readyRows, upgradedRows, stoppedRows, crossSessionAccess: "denied", upgrade: "same-sandbox-and-PVC", lifecycle: "stopped-with-retained-PVC", evidenceKind: "controlled-runtime" }, null, 2)}\n`,
			);
			await kubectl(
				"delete",
				"pod",
				workerProbe,
				"--ignore-not-found=true",
			).catch((error) => {
				console.warn("SESSION_SANDBOX_PROBE_CLEANUP_FAILED", error);
			});
		} finally {
			controller.abort();
			if (worker) await worker.stop().catch(() => undefined);
			await sql`delete from platform.session_sandbox_allocations where conversation_id in ('session-kind-a', 'session-kind-b')`;
			await sql`delete from platform.conversation_audit_events where conversation_id in ('session-kind-a', 'session-kind-b')`;
			await sql`delete from platform.conversations where id in ('session-kind-a', 'session-kind-b')`;
			await sql.end();
			await database.stop();
			await execFile(
				"kubectl",
				[
					...kubeArgs(),
					"delete",
					"namespace",
					namespace,
					"--ignore-not-found=true",
					"--wait=true",
				],
				{ timeout: 120_000 },
			).catch((error) => {
				console.warn("SESSION_SANDBOX_NAMESPACE_CLEANUP_FAILED", error);
			});
		}
	}, 600_000);

	it("creates a two-container reserve with its Pod-owned projection and enforces real UID/RV deletion preconditions (#4248 B3b)", async () => {
		const image = process.env.WORKLOAD_KIND_HOST_IMAGE;
		const repository = process.env.WORKLOAD_KIND_REPOSITORY;
		assert(image && repository);
		const ownNamespace = `${namespace}-reserve`;
		const config = new KubeConfig();
		config.loadFromFile(process.env.KUBECONFIG!);
		config.setCurrentContext(process.env.WORKLOAD_KIND_CONTEXT!);
		await execFile("kubectl", [
			...kubeArgs(),
			"create",
			"namespace",
			ownNamespace,
		]);
		const client = createWorkerKubernetesClientV1(ownNamespace, config);
		try {
			const sandboxId = "reserve-kind";
			const name = `sandbox-${sandboxId}`;
			const issuer = generateKeyPairSync("ed25519");
			const binding = createCodexSessionExecutorBindingV1({
				namespace: ownNamespace,
				podName: name,
				agentId: "agent-kind",
				conversationId: "session-kind",
				sessionGeneration: 1,
				sandboxId,
				resourceFence: 1,
				imageDigest: `${repository}@${image}`,
			});
			const runtime = sessionSandboxRuntimeInputFixture({
				agentId: "agent-kind",
				namespace: ownNamespace,
				sandboxId,
				sessionId: "session-kind",
				imageDigest: image,
			});
			const input: SessionSandboxResourceInputV1 = {
				schemaVersion: 1,
				agentId: "agent-kind",
				sessionId: "session-kind",
				sandboxId,
				generation: 1,
				resourceFence: 1,
				resourceName: name,
				workspaceScope: sandboxId,
				namespace: ownNamespace,
				podName: name,
				serviceName: name,
				serviceAccountName: name,
				pvcName: name,
				networkPolicyName: name,
				secretName: name,
				egress: {},
				imageDigest: `${repository}@${image}`,
				authorizedIngressSelector: { component: "dispatcher" },
				containerPort: 3003,
				workspaceMountPath: "/workspace",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "1Gi" },
				},
				storageSize: "64Mi",
				desiredState: "running",
				runtime: {
					...runtime,
					grantPublicKey: issuer.publicKey
						.export({ format: "pem", type: "spki" })
						.toString(),
					sessionExecutor: {
						binding,
						attestation: codexSessionExecutorAttestationV1(
							binding,
							runtime.serviceToken,
						),
					},
				},
				codexSessionExecutor: {
					resources: {
						requests: { cpu: "100m", memory: "128Mi" },
						limits: { cpu: "1", memory: "1Gi" },
					},
				},
			};
			const authority = {
				namespace: ownNamespace,
				podName: name,
				sandboxId,
				generation: 1,
				resourceFence: 1,
				configurationRevision: 1,
				imageDigest: image,
				now: Date.now(),
				hasUnresolvedExecution: false,
				proofVerified: false,
			};
			let state = transitionExecutorInstanceV2({
				state: null,
				mutation: {
					kind: "prepare",
					bindingDigest: codexSessionExecutorBindingDigestV1(binding),
					configurationVersion: JSON.parse(runtime.modelConfiguration)
						.configVersion,
					timeoutMs: 60000,
					approval: {
						schemaVersion: 2,
						imageDigest: input.imageDigest,
						verificationRef: "kind-consumer-v2",
					},
				},
				authority,
			})!.state;
			const startup = {
				schemaVersion: 1 as const,
				startupRef: state.startupRef,
				deadlineMs: state.expiresAt,
				writer: { owner: "kind-worker", fence: 1 },
				projection: null,
				consumption: null,
				instance: state,
			};
			const desired = sessionSandboxExecutorReserveResourcesV1(input, startup);
			const observed = [];
			for (const resource of desired)
				observed.push(await client.create(resource));
			const pod = observed.find((x) => x.kind === "Pod") as V1Pod;
			expect(pod.spec?.containers.map((c) => c.name)).toEqual([
				"runtime",
				"codex-session-executor",
			]);
			expect(
				pod.spec?.containers
					.find((c) => c.name === "codex-session-executor")
					?.volumeMounts?.some((x) => x.name === "runtime-secret"),
			).toBe(false);
			state = transitionExecutorInstanceV2({
				state,
				mutation: {
					kind: "pod-create",
					attemptId: state.attemptId,
					revision: state.revision,
				},
				authority,
			})!.state;
			state = transitionExecutorInstanceV2({
				state,
				mutation: {
					kind: "bind",
					attemptId: state.attemptId,
					revision: state.revision,
					podUid: pod.metadata!.uid!,
					resources: observed
						.filter((x) => x.kind === "Pod" || x.kind === "Service")
						.map((x) => ({
							kind: x.kind as "Pod" | "Service",
							name,
							namespace: ownNamespace,
							uid: x.metadata!.uid!,
							resourceVersion: x.metadata!.resourceVersion!,
						})),
				},
				authority,
			})!.state;
			const material = issueExecutorStartIdentityV1(
				executorInstanceStartV2(state),
				issuer.privateKey,
			);
			const secret: V1Secret = {
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				immutable: true,
				metadata: {
					name: state.startupRef,
					namespace: ownNamespace,
					ownerReferences: [
						{ apiVersion: "v1", kind: "Pod", name, uid: pod.metadata!.uid! },
					],
				},
				data: {
					host: Buffer.from(JSON.stringify(material.host)).toString("base64"),
					runner: Buffer.from(JSON.stringify(material.runner)).toString(
						"base64",
					),
				},
			};
			const created = await client.create(secret);
			const metadata = await client.readMetadata!("Secret", state.startupRef);
			expect(metadata?.metadata?.uid).toBe(created.metadata?.uid);
			expect(metadata).not.toHaveProperty("data");
			await execFile("kubectl", [
				...kubeArgs(),
				"-n",
				ownNamespace,
				"annotate",
				"secret",
				state.startupRef,
				"kind-rv=advanced",
			]);
			await expect(client.deleteResult!(created)).rejects.toMatchObject({
				details: { status: 409 },
			});
			const advanced = await client.readMetadata!("Secret", state.startupRef);
			expect(advanced?.metadata?.uid).toBe(created.metadata?.uid);
			expect(advanced?.metadata?.resourceVersion).not.toBe(
				created.metadata?.resourceVersion,
			);
			expect(
				await client.deleteResult!({
					apiVersion: "v1",
					kind: "Secret",
					metadata: advanced!.metadata,
				}),
			).toBe("acknowledged");
			await eventually(
				() => client.readMetadata!("Secret", state.startupRef),
				(value) => value === null,
			);
			const replacement = await client.create(secret);
			expect(replacement.metadata?.uid).not.toBe(created.metadata?.uid);
			await expect(client.deleteResult!(created)).rejects.toMatchObject({
				details: { status: 409 },
			});
			expect(
				(await client.readMetadata!("Secret", state.startupRef))?.metadata?.uid,
			).toBe(replacement.metadata?.uid);
		} finally {
			await execFile(
				"kubectl",
				[...kubeArgs(), "delete", "namespace", ownNamespace, "--wait=true"],
				{ timeout: 120000 },
			);
		}
	}, 180000);
});
