import {
	type ChildProcess,
	execFile as execFileCallback,
	spawn,
} from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	createRuntimeExecutionGrantVerifierV2,
	createWorkloadReadinessVerifierV1,
	FakeRuntimeDriver,
	FileRuntimeStore,
	RuntimeHost,
	registeredSessionPodToken,
} from "@agent-infra/agent-runtime";
import { connectionConsumerProfileFingerprintV1 } from "@agent-infra/contracts/connection-consumer-profile";
import { createConversationExecutionUseCaseV1 } from "@agent-infra/platform-core";
import {
	PostgresConversationExecutionTransactionV1,
	PostgresTaskAuthorizationStoreV1,
} from "@agent-infra/platform-store";
import { KubeConfig, type V1Pod } from "@kubernetes/client-node";
import postgres from "postgres";
import { expect, it } from "vitest";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { createRuntimeHostApp } from "../../agent-runtime-host/src/app.js";
import { createRuntimeConnectionConsumerSnapshotV1 } from "./connection-consumer-projection.js";
import {
	fakeKubernetesApi,
	workloadDesiredFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import {
	createKubernetesRuntimeAdapterV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-adapter.js";
import { sessionSandboxServiceTokenV1 } from "./session-workload-adapter.js";
import {
	sessionSandboxModelProjectionFixture,
	sessionSandboxTemplateBindingFixture,
} from "./test-support/session-sandbox-v4.js";
import { workloadResourceConfigurationHashV1 } from "./workload-runtime.js";

const execFile = promisify(execFileCallback);
async function waitUntil(
	check: () => Promise<boolean>,
	label: string,
	attempts = 150,
) {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw Error(`Timed out: ${label}`);
}

async function waitUntilWithAttempts(
	check: () => Promise<boolean>,
	label: string,
	attempts: number,
) {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw Error(`Timed out: ${label}`);
}

// Real PostgreSQL and the packaged production module/CLI, with controlled Kubernetes
// and Runtime HTTP. This is not real model, identity-provider or Connection acceptance.
it("automatically dispatches lawful Core admissions through two packaged Worker processes", async () => {
	const directory = await mkdtemp(join(tmpdir(), "worker-766-"));
	const database = await startPostgresTestDatabase("766-worker-dispatch");
	const sql = postgres(database.databaseUrl, { max: 2 });
	const children: ChildProcess[] = [];
	const output: string[] = [];
	const traces: string[] = [];
	const admissions: { executionId: string; conversationId: string }[] = [];
	const dispatchSnapshots: unknown[] = [];
	// 失败诊断用的时间线（#2533）：只记录 Execution 状态、事件行和 submit 条目的变化，
	// 用独立连接采样，不影响被测流程。
	const timeline: unknown[] = [];
	let observer: ReturnType<typeof postgres> | undefined;
	let sampling = false;
	let lastSample = "";
	async function sampleTimeline() {
		if (!observer) return;
		try {
			const [row] = await observer`
				select
					(select coalesce(jsonb_agg(jsonb_build_object('id', left(execution_id, 8), 'status', status) order by execution_id), '[]'::jsonb)
						from platform.conversation_executions) as executions,
					(select coalesce(jsonb_agg(jsonb_build_object('id', left(execution_id, 8), 'type', event_type, 'status', event_payload->>'status', 'source', source) order by persisted_at, sequence), '[]'::jsonb)
						from platform.conversation_events) as events,
					(select coalesce(jsonb_agg(jsonb_build_object('id', left(payload->>'executionId', 8), 'status', status, 'attempt', attempt_count) order by id), '[]'::jsonb)
						from platform.outbox_items where operation = 'conversation.turn.submit.v1') as submits`;
			const key = JSON.stringify(row);
			if (key === lastSample) return;
			lastSample = key;
			timeline.push({ atMs: Math.round(performance.now()), ...row });
		} catch {
			/* observational only */
		}
	}
	async function snapshotDispatch(
		stage:
			| "initial_workers"
			| "old_workers_exited"
			| "stop_cancelled"
			| "failed",
	) {
		const observedAtMs = performance.now();
		if (admissions.length !== 2) {
			dispatchSnapshots.push({
				stage,
				observedAtMs,
				code: "ADMISSIONS_INCOMPLETE",
			});
			return;
		}
		try {
			const executionIds = admissions.map((admission) => admission.executionId);
			const conversationIds = admissions.map(
				(admission) => admission.conversationId,
			);
			const state = await sql.begin(
				"isolation level repeatable read read only",
				async (transaction) => ({
					databaseAt: (await transaction`select clock_timestamp() as at`)[0]
						?.at,
					outbox: await transaction`
						select o.id, o.operation, o.status, o.lease_owner, o.lease_expires_at,
							o.available_at, o.attempt_count, o.delivery_fence, o.updated_at,
							e.execution_id, e.conversation_id
						from platform.outbox_items o
						join platform.conversation_executions e on e.execution_id = o.payload->>'executionId'
						where e.execution_id = any(${transaction.array(executionIds)}::text[])
							and e.conversation_id = any(${transaction.array(conversationIds)}::text[])
							and o.scope_type = 'conversation' and o.scope_id = e.conversation_id
						order by o.id`,
					execution: await transaction`
						select execution_id, conversation_id, status, session_generation, delivery_fence
						from platform.conversation_executions
						where execution_id = any(${transaction.array(executionIds)}::text[])
							and conversation_id = any(${transaction.array(conversationIds)}::text[])
						order by execution_id`,
					pendingTombstones: await transaction`
						select item_id, execution_id, status
						from platform.conversation_generation_tombstones
						where execution_id = any(${transaction.array(executionIds)}::text[])
							and conversation_id = any(${transaction.array(conversationIds)}::text[])
							and status = 'pending'
						order by item_id`,
				}),
			);
			dispatchSnapshots.push({ stage, observedAtMs, ...state });
		} catch {
			dispatchSnapshots.push({
				stage,
				observedAtMs,
				code: "SNAPSHOT_UNAVAILABLE",
			});
		}
	}
	const requests: {
		path: string;
		executionId?: string;
		deliveryFence?: number;
		confirmedCursor?: string;
		responseStatus?: number;
		requestBody?: Record<string, unknown>;
		bearer?: string;
		/** True when the bearer is a Session Sandbox token, never the deployment one. */
		sandboxToken?: boolean;
	}[] = [];
	const keys = generateKeyPairSync("ed25519");
	const wrapping = generateKeyPairSync("rsa", { modulusLength: 3072 });
	const signing = {
		workerId: "worker-transport",
		issuer: "worker-platform",
		keyId: "worker-key",
	};
	const connectionConsumerProfile = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp/v1",
		consumerId: "platform-worker",
		audience: "connection-api",
		egressProfile: { ref: "egress-platform", revision: "r1" },
	};
	const connectionConsumerApproval = {
		schemaVersion: 1 as const,
		configFingerprint: connectionConsumerProfileFingerprintV1(
			connectionConsumerProfile,
		),
		egressEnforced: true,
		source: { ref: "platform-deployment", revision: "r1" },
	};
	const connectionConsumerTarget = {
		status: "available" as const,
		schemaVersion: 1 as const,
		profile: connectionConsumerProfile,
		configFingerprint: connectionConsumerApproval.configFingerprint,
		source: connectionConsumerApproval.source,
		url: `${connectionConsumerProfile.publicOrigin}${connectionConsumerProfile.mcpPath}`,
	};
	const connectionConsumerSnapshot = createRuntimeConnectionConsumerSnapshotV1(
		connectionConsumerProfile,
		connectionConsumerApproval,
	);
	if (!connectionConsumerSnapshot) throw Error("Missing Connection fixture");
	const connectionInstallationSupply = {
		ref: "approved-session-export",
		revision: "r7",
	};
	const connectionInstallationRevision = JSON.stringify([
		connectionInstallationSupply.ref,
		connectionInstallationSupply.revision,
	]);
	const policy = {
		...workloadTestPolicy,
		codexContainerBoundaryEnabled: true,
		connectionConsumerSnapshot,
		connectionInstallationRevision,
		runtimeAuth: {
			workerId: signing.workerId,
			grantIssuer: signing.issuer,
			grantKeyId: signing.keyId,
			grantPublicKey: keys.publicKey
				.export({ type: "spki", format: "pem" })
				.toString(),
			serviceTokenSecret: { name: "runtime-transport", key: "token" },
			nativeMetadataWorkerOrigin: "http://platform-worker-native-metadata",
		},
	};
	const {
		connectionConsumerSnapshot: _connectionConsumerSnapshot,
		connectionInstallationRevision: _connectionInstallationRevision,
		...deploymentPolicy
	} = policy;
	const fake = fakeKubernetesApi();
	const kinds: Record<string, string> = {
		pods: "Pod",
		services: "Service",
		secrets: "Secret",
		persistentvolumeclaims: "PersistentVolumeClaim",
		serviceaccounts: "ServiceAccount",
		statefulsets: "StatefulSet",
		networkpolicies: "NetworkPolicy",
		ingresses: "Ingress",
	};
	const kube = createServer(async (request, response) => {
		traces.push(`kube:${request.method}:${request.url}`);
		const url = new URL(request.url ?? "/", "http://localhost");
		const parts = url.pathname.split("/");
		const marker = parts.indexOf("namespaces");
		const requestBody =
			request.method === "GET" || request.method === "DELETE"
				? undefined
				: JSON.parse(
						(
							await new Promise<Buffer>((resolve) => {
								const chunks: Buffer[] = [];
								request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
								request.on("end", () => resolve(Buffer.concat(chunks)));
							})
						).toString("utf8") || "{}",
					);
		let writeResult: unknown;
		if (
			marker >= 0 &&
			["POST", "PUT", "DELETE"].includes(request.method ?? "")
		) {
			const kind = kinds[parts[marker + 2] ?? ""];
			const name = parts[marker + 3];
			if (!kind || (request.method !== "POST" && !name)) {
				response.writeHead(404);
				response.end();
				return;
			}
			if (request.method === "POST")
				writeResult = await fake.client.create(
					requestBody as Parameters<typeof fake.client.create>[0],
				);
			else if (request.method === "PUT")
				writeResult = await fake.client.replace(
					requestBody as Parameters<typeof fake.client.replace>[0],
				);
			else {
				if (!name) {
					response.writeHead(404);
					response.end();
					return;
				}
				const current = await fake.client.read(
					kind as Parameters<typeof fake.client.read>[0],
					name,
				);
				if (!current) {
					response.writeHead(404);
					response.end();
					return;
				}
				await fake.client.delete(current);
				writeResult = current;
			}
			if (kind === "Pod" && writeResult) {
				const pod = fake.resources.get(
					`Pod/${(writeResult as { metadata: { name: string } }).metadata.name}`,
				) as V1Pod | undefined;
				if (pod) {
					pod.status = {
						phase: "Running",
						podIP: "10.244.0.10",
						conditions: [{ type: "Ready", status: "True" }],
					};
					writeResult = pod;
					const sandboxId =
						pod.metadata?.labels?.["agent-infra.agora.io/sandbox-id"];
					if (sandboxId && pod.metadata?.uid)
						registerSandboxHost(sandboxId, pod.metadata.uid);
				}
			}
			response.writeHead(request.method === "POST" ? 201 : 200, {
				"content-type": "application/json",
			});
			response.end(JSON.stringify(writeResult));
			return;
		}
		let body: unknown;
		if (marker < 0)
			body = {
				kind: "APIResourceList",
				apiVersion: "v1",
				groupVersion: parts.slice(parts[1] === "api" ? 2 : 2).join("/"),
				resources: Object.entries(kinds).map(([name, kind]) => ({
					name,
					kind,
					namespaced: true,
					verbs: ["get", "list"],
				})),
			};
		else {
			const kind = kinds[parts[marker + 2] ?? ""];
			const name = parts[marker + 3];
			body = name
				? fake.resources.get(`${kind}/${name}`)
				: {
						apiVersion: "v1",
						kind: `${kind}List`,
						items: [...fake.resources.values()].filter(
							(value) => value.kind === kind,
						),
					};
		}
		if (
			body &&
			typeof body === "object" &&
			(body as { kind?: string }).kind === "NetworkPolicy"
		) {
			const network = structuredClone(body) as {
				spec?: { ingress?: Array<Record<string, unknown>> };
			};
			if (network.spec?.ingress) {
				network.spec.ingress = network.spec.ingress.map((rule) => ({
					...rule,
					from: rule.from ?? rule._from,
					_from: rule._from ?? rule.from,
				}));
			}
			body = network;
		}
		response.writeHead(body ? 200 : 404, {
			"content-type": "application/json",
		});
		response.end(
			JSON.stringify(body ?? { kind: "Status", code: 404, reason: "NotFound" }),
		);
	});
	let host: RuntimeHost | undefined;
	let runtimeServer: ReturnType<typeof createServer> | undefined;
	const sandboxApps = new Map<
		string,
		ReturnType<typeof createRuntimeHostApp>
	>();
	let registerSandboxHost: (sandboxId: string, podUid: string) => void = () => {
		throw Error("Runtime Host is not ready");
	};
	let execution: PostgresConversationExecutionTransactionV1 | undefined;
	let authorization: PostgresTaskAuthorizationStoreV1 | undefined;
	let moduleDirectory: string | undefined;
	try {
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		const desired = workloadDesiredFixture(1, "agent-cli", "internal-only");
		const modelProjection = sessionSandboxModelProjectionFixture({
			agentId: desired.agentId,
			configurationRevision: 1,
			imageDigest: desired.imageDigest,
		});
		const adapter = createKubernetesRuntimeAdapterV1({
			client: fake.client,
			policy,
			probe: async () => true,
		});
		const identity = await adapter.apply(desired);
		if (!identity || identity === "pending")
			throw Error("Expected controlled Workload identity");
		await adapter.promote(desired, identity);
		const hostPod = await fake.client.read(
			"Pod",
			`${workloadResourceNameV1(desired.agentId)}-0`,
		);
		if (!hostPod?.metadata?.uid)
			throw Error("Expected promoted Agent Host Pod UID");
		const configuration = {
			schemaVersion: 2,
			agentId: desired.agentId,
			revision: 1,
			source: {
				kind: "custom",
				imageDigest: desired.imageDigest,
				admissionRevision: "admitted",
				interactionMode: "platform-adapter",
				connectionEnabled: false,
			},
			modelConfiguration: null,
			environment: [],
			secrets: [],
			channels: [],
			channelRevision: "channels-1",
		};
		const capacity = {
			schemaVersion: 1,
			imageDigest: desired.imageDigest,
			resourceProfileRef: policy.resourceProfileRef,
			resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
			conformanceEvidenceHash: "c".repeat(64),
			maximumConcurrentExecutions: 1,
		};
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
			verified: { ...version, persistentVolumeUid: "retained-original-claim" },
			verifiedRevision: 1,
			identity,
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
		await sql`insert into platform.agents (id, current_configuration_revision, authorization_revision) values (${desired.agentId}, 1, 'authority-1')`;
		await sql`insert into platform.agent_applications (id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at, management_revision, approval_revision, desired_state, service_availability, workload_revision, fence) values ('application-cli', ${desired.agentId}, 'user-cli', 'Controlled Agent', 'Fixture', 'available', 'trace', 'request', now(), 1, 1, 'running', 'ready', 1, 1)`;
		await sql`insert into platform.agent_owners (agent_id, owner_id, created_at) values (${desired.agentId}, 'user-cli', now())`;
		await sql`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, created_at, configuration) values (${desired.agentId}, 1, 'admitted', now(), ${sql.json(configuration)})`;
		await sql`insert into platform.workload_reconciliations (agent_id, revision, state, registered_pod_uid, next_attempt_at) values (${desired.agentId}, 1, ${sql.json(state)}, ${hostPod.metadata.uid}, now() + interval '1 hour')`;
		const driver = await FakeRuntimeDriver.open(join(directory, "driver.json"));
		host = await RuntimeHost.open({
			driver: Object.assign(driver, {
				probeReadiness: () => driver.getCapabilities(),
			}),
			readinessVerifier: createWorkloadReadinessVerifierV1({
				publicKeys: new Map([[signing.keyId, keys.publicKey]]),
				expectedIssuer: signing.issuer,
				binding: {
					workerId: signing.workerId,
					agentId: desired.agentId,
					workloadRevision: 1,
					fence: 1,
					imageDigest: desired.imageDigest,
				},
			}),
			store: await FileRuntimeStore.open(join(directory, "host.json")),
			grantValidation: { expectedIssuer: signing.issuer },
			grantValidationV2: {
				expectedIssuer: signing.issuer,
				expectedWorkerId: signing.workerId,
			},
		});
		const hostAppOptions = {
			host,
			runtimeWorkerId: signing.workerId,
			readinessWorkerId: signing.workerId,
			serviceToken: "synthetic-runtime-token",
			connectionConsumer: connectionConsumerTarget,
			verifyGrant: () => {
				throw Error("V1 disabled");
			},
			verifyGrantV2: createRuntimeExecutionGrantVerifierV2(
				new Map([[signing.keyId, keys.publicKey]]),
			),
		};
		const app = createRuntimeHostApp(hostAppOptions);
		registerSandboxHost = (sandboxId, podUid) => {
			const token = sessionSandboxServiceTokenV1(
				"synthetic-runtime-token",
				policy.namespace,
				sandboxId,
			);
			sandboxApps.set(
				registeredSessionPodToken(token, podUid),
				createRuntimeHostApp({
					...hostAppOptions,
					serviceToken: token,
					registeredPodUid: podUid,
				}),
			);
		};
		let ackCount = 0;
		runtimeServer = createServer(async (req, res) => {
			traces.push(`runtime:${req.method}:${req.url}`);
			if (req.url === "/healthz") {
				res.end("ok");
				return;
			}
			const chunks: Uint8Array[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = Buffer.concat(chunks).toString();
			const parsed = body ? JSON.parse(body) : {};
			const bearer = String(req.headers.authorization ?? "").replace(
				/^Bearer /,
				"",
			);
			const sandboxApp = sandboxApps.get(bearer);
			const observedRequest: (typeof requests)[number] = {
				path: req.url ?? "",
				executionId: parsed.executionId,
				deliveryFence: parsed.operation?.executionDeliveryFence,
				confirmedCursor: parsed.confirmedCursor,
				requestBody: parsed,
				bearer,
				sandboxToken: sandboxApp !== undefined,
			};
			requests.push(observedRequest);
			const requestController = new AbortController();
			res.on("close", () => requestController.abort());
			const response = await (sandboxApp ?? app).request(
				`http://runtime${req.url}`,
				{
					signal: requestController.signal,
					method: req.method,
					headers: req.headers as Record<string, string>,
					...(body ? { body } : {}),
				},
			);
			observedRequest.responseStatus = response.status;
			if (req.url?.endsWith("/ack") && response.ok) ackCount++;
			traces.push(`response:${req.url}:${response.status}`);
			res.writeHead(response.status, Object.fromEntries(response.headers));
			if (response.body) {
				const stream = Readable.fromWeb(response.body as never);
				res.on("close", () => stream.destroy());
				stream.pipe(res);
			} else res.end();
		});
		kube.listen(0, "127.0.0.1");
		runtimeServer.listen(0, "127.0.0.1");
		await Promise.all([
			once(kube, "listening"),
			once(runtimeServer, "listening"),
		]);
		const address = kube.address();
		const runtimeAddress = runtimeServer.address();
		if (
			!address ||
			typeof address === "string" ||
			!runtimeAddress ||
			typeof runtimeAddress === "string"
		)
			throw Error();
		const kubeUrl = `http://127.0.0.1:${address.port}`;
		const runtimeUrl = `http://127.0.0.1:${runtimeAddress.port}`;
		const config = new KubeConfig();
		config.loadFromOptions({
			clusters: [{ name: "test", server: kubeUrl, skipTLSVerify: true }],
			users: [{ name: "worker", token: "synthetic-token" }],
			contexts: [
				{
					name: "test",
					cluster: "test",
					user: "worker",
					namespace: policy.namespace,
				},
			],
			currentContext: "test",
		});
		const kubePath = join(directory, "kubeconfig");
		await writeFile(kubePath, config.exportConfig(), { mode: 0o600 });
		await writeFile(
			join(directory, "signing.pem"),
			keys.privateKey.export({ type: "pkcs8", format: "pem" }),
			{ mode: 0o600 },
		);
		await writeFile(
			join(directory, "wrapping.der"),
			wrapping.privateKey.export({ type: "pkcs8", format: "der" }),
			{ mode: 0o600 },
		);
		// The build publishes the real deployment module without the mounted configuration.
		await execFile("pnpm", ["build"], {
			cwd: resolve(import.meta.dirname, ".."),
			timeout: 30_000,
		});
		moduleDirectory = await mkdtemp(
			join(resolve(import.meta.dirname, "../dist"), "cli-test-"),
		);
		const packagedDirectory = resolve(import.meta.dirname, "../dist");
		for (const entry of await readdir(packagedDirectory)) {
			if (entry.endsWith(".mjs"))
				await copyFile(
					join(packagedDirectory, entry),
					join(moduleDirectory, entry),
				);
		}
		const configSource = `import { readFile } from 'node:fs/promises'; import { createPrivateKey } from 'node:crypto';
export const signing = { ...${JSON.stringify(signing)}, privateKey: createPrivateKey(await readFile(${JSON.stringify(join(directory, "signing.pem"))})) };
export const serviceToken = 'synthetic-runtime-token';
export const directory = { async resolveUser(userId) { if (userId !== 'user-cli') return null; return { schemaVersion: 1, userId, accountStatus:'active',organizationIds:[],authorizationRevision:'identity-1'}; } };
export const connectionConsumerProfile = ${JSON.stringify(connectionConsumerProfile)};
export const connectionConsumerApproval = ${JSON.stringify(connectionConsumerApproval)};
export const connectionInstallationSupply = ${JSON.stringify(connectionInstallationSupply)};
export const workloadInput = { policy: ${JSON.stringify(deploymentPolicy)},
kubernetes: { mode:'kubeconfig', path:${JSON.stringify(kubePath)}, context:'test', expectedServer:${JSON.stringify(kubeUrl)} },
registry: { endpoint:'https://registry.example.test', imageReferencePrefix:'registry.example.test', policy:{authorize:async()=>({status:'rejected'})} },
admissionPolicyRef:'policy',registrySubjectRef:'worker', templateModelBindings:[${JSON.stringify(sessionSandboxTemplateBindingFixture(desired.imageDigest))}], executionCapacityProfiles:[${JSON.stringify(capacity)}],
keyring: { keys:[{keyVersion:'key',privateKeyPkcs8DerBase64:(await readFile(${JSON.stringify(join(directory, "wrapping.der"))})).toString('base64')}] },
modelCatalog:{load:async()=>({})}, runtimeFetch: (url, init)=> fetch(${JSON.stringify(runtimeUrl)} + new URL(url).pathname,init), pollIntervalMs:100 };
`;
		await writeFile(join(moduleDirectory, "configuration.mjs"), configSource, {
			mode: 0o600,
		});
		const start = () => {
			const child = spawn(
				process.execPath,
				[resolve(import.meta.dirname, "../dist/index.mjs")],
				{
					env: {
						...process.env,
						PLATFORM_DATABASE_URL: database.databaseUrl,
						PLATFORM_WORKER_NAMESPACE: policy.namespace,
						PLATFORM_WORKER_DEPLOYMENT_MODULE: pathToFileURL(
							join(moduleDirectory ?? "", "deployment.mjs"),
						).href,
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			child.stdout?.on("data", (data) => output.push(String(data)));
			child.stderr?.on("data", (data) => output.push(String(data)));
			children.push(child);
			return child;
		};
		execution = new PostgresConversationExecutionTransactionV1({
			databaseUrl: database.databaseUrl,
		});
		authorization = new PostgresTaskAuthorizationStoreV1({
			databaseUrl: database.databaseUrl,
		});
		const taskStore = authorization;
		const api = createConversationExecutionUseCaseV1({
			transaction: execution,
			authorization: {
				async authorize() {
					const boundary = await taskStore.captureUserBoundary({
						user: {
							schemaVersion: 1,
							userId: "user-cli",
							accountStatus: "active",
							organizationIds: [],
							authorizationRevision: "identity-1",
						},
						agentId: desired.agentId,
						channelId: "web",
					});
					if (!boundary) return { outcome: "denied" as const };
					return {
						outcome: "allowed" as const,
						authority: {
							schemaVersion: 1 as const,
							actorId: "user-cli",
							agentId: desired.agentId,
							channelId: "web",
							authorizationRevision: boundary.agentAuthorizationRevision,
							supportsSupplementaryInstruction: true,
							taskBoundary: boundary,
						},
					};
				},
			},
		});
		const createConversation = async (id: string) => {
			const created = await api.createConversation({
				schemaVersion: 1,
				agentId: desired.agentId,
				idempotencyKey: id,
				requestId: id,
				traceId: id,
			});
			if (created.outcome !== "accepted")
				throw Error(`Create: ${created.outcome}`);
			return created.result.conversationId;
		};
		const accept = async (id: string, conversationId: string) => {
			const accepted = await api.accept({
				schemaVersion: 1,
				command: "message",
				conversationId,
				text: "controlled dispatch",
				idempotencyKey: id,
				requestId: id,
				traceId: id,
			});
			if (accepted.outcome !== "accepted")
				throw Error(`Accept: ${accepted.outcome}`);
			admissions.push({
				executionId: accepted.result.executionId,
				conversationId,
			});
			return {
				...accepted.result,
				conversationId,
			};
		};
		const firstConversationId = await createConversation("first");
		const secondConversationId = await createConversation("second");

		// A database failure must not acknowledge a Runtime event that did not commit.
		await sql.unsafe("create sequence platform.test_event_attempts");
		await sql.unsafe(
			"create function platform.test_event_failure() returns trigger language plpgsql as $$ begin perform nextval('platform.test_event_attempts'); raise exception 'injected event transaction failure'; end $$",
		);
		await sql.unsafe(
			"create trigger test_event_failure before insert on platform.conversation_events for each row execute function platform.test_event_failure()",
		);
		observer = postgres(database.databaseUrl, { max: 1 });
		sampling = true;
		void (async () => {
			while (sampling) {
				await sampleTimeline();
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		})();
		start();
		start();
		await waitUntil(
			async () =>
				(
					await sql`
						select count(*)::int as count
						from platform.session_sandbox_allocations
						where conversation_id in (${firstConversationId}, ${secondConversationId})
							and status = 'ready' and resource_observation is not null`
				)[0]?.count === 2,
			"production Session Sandbox receipts",
		);
		const sessionScopes = [...fake.resources.values()]
			.filter((resource): resource is V1Pod => resource.kind === "Pod")
			.flatMap(
				(pod) =>
					pod.spec?.containers
						.find(({ name }) => name === "runtime")
						?.env?.filter(
							({ name }) =>
								name === "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
						)
						.map(({ value }) => value) ?? [],
			);
		expect(sessionScopes.sort()).toEqual(
			[firstConversationId, secondConversationId]
				.map((id) => `${desired.agentId}:${id}`)
				.sort(),
		);
		const first = await accept("first", firstConversationId);
		const second = await accept("second", secondConversationId);
		await waitUntil(
			async () => (await driver.sideEffectCount()) === 1,
			"single effective first dispatch",
		);
		expect(children.every((child) => child.exitCode === null)).toBe(true);
		await waitUntil(
			async () =>
				(await sql`select is_called from platform.test_event_attempts`)[0]
					?.is_called === true,
			"injected event transaction failure",
		);
		expect(await sql`select 1 from platform.conversation_events`).toHaveLength(
			0,
		);
		expect(ackCount).toBe(0);
		await sql.unsafe(
			"drop trigger test_event_failure on platform.conversation_events",
		);

		// 注入的失败会让这次分发被重试并把 Execution 标成 unknown；触发器被删除之后，平台还会
		// 补记一条 source=platform 的 execution.status=unknown 事件。它不是 Runtime 的运行事件，
		// 只数事件行会把它当成「运行事件已落库」，随后读到 unknown 而不是 processing（#2533）。
		// 所以这里只认 Runtime 发出的 processing 状态事件，并等 Execution 真正进入 processing。
		await waitUntil(
			async () =>
				(
					await sql`
						select 1 from platform.conversation_events
						where (execution_id=${first.executionId} or execution_id=${second.executionId})
							and source = 'runtime' and event_type = 'execution.status'
							and event_payload->>'status' = 'processing'`
				).length === 1,
			"persisted running event",
			600,
		);
		await waitUntil(
			async () =>
				(
					await sql`select 1 from platform.conversation_executions where status='processing'`
				).length === 1,
			"running Execution",
		);
		const [active] =
			await sql`select execution_id, conversation_id from platform.conversation_executions where status='processing'`;
		if (!active) throw Error("No running execution");
		expect(await driver.sideEffectCount()).toBe(1);
		// Kill both process owners, expire only this test's owned lease, and recover
		// through automatic discovery. The Execution and Host session remain the same while the lease fence advances.
		// The lone running event waits for the next cumulative ACK (#1525); the
		// takeover below must confirm it before reading on.
		expect(ackCount).toBe(0);
		const [before] =
			await sql`select delivery_fence::int as fence, host_session_ref from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id where e.execution_id=${active.execution_id}`;
		const priorRequests = requests.length;
		await snapshotDispatch("initial_workers");
		for (const child of children) child.kill("SIGKILL");
		await Promise.all(children.map((child) => once(child, "exit")));
		await snapshotDispatch("old_workers_exited");
		if (
			children.length !== 2 ||
			children.some((child) => child.signalCode !== "SIGKILL")
		)
			throw Error("Old Worker cohort has not exited");
		const deferredAdmissions = admissions.filter(
			(admission) => admission.executionId !== active.execution_id,
		);
		if (
			admissions.length !== 2 ||
			deferredAdmissions.length !== 1 ||
			!deferredAdmissions[0]
		)
			throw Error("Deferred admission is ambiguous");
		const deferred = deferredAdmissions[0];
		const [deferredItem] = await sql`
			select o.id, o.status, o.lease_owner, o.delivery_fence::int as fence, o.attempt_count,
				e.status as execution_status
			from platform.outbox_items o join platform.conversation_executions e
				on e.execution_id = o.payload->>'executionId'
			where o.id=${`conversation:turn:${deferred.executionId}`} and o.scope_type='conversation'
				and o.scope_id=${deferred.conversationId} and o.operation='conversation.turn.submit.v1'
				and e.execution_id=${deferred.executionId} and e.conversation_id=${deferred.conversationId}
				and o.payload->>'conversationId'=${deferred.conversationId}`;
		if (deferredItem?.execution_status !== "submitted")
			throw Error("Deferred recovery identity or Execution status changed");
		if (deferredItem.status === "processing") {
			if (!deferredItem.lease_owner) throw Error("Dead claim has no owner");
			const expired = await sql`
				update platform.outbox_items set lease_expires_at=now()-interval '1 second'
				where id=${deferredItem.id} and scope_type='conversation' and scope_id=${deferred.conversationId}
					and operation='conversation.turn.submit.v1' and payload->>'executionId'=${deferred.executionId}
					and payload->>'conversationId'=${deferred.conversationId} and status='processing'
					and lease_owner=${deferredItem.lease_owner} and delivery_fence=${deferredItem.fence}
					and attempt_count=${deferredItem.attempt_count}
					and exists (select 1 from platform.conversation_executions e
						where e.execution_id=${deferred.executionId} and e.conversation_id=${deferred.conversationId}
							and e.status='submitted')
				returning id, lease_owner, delivery_fence::int as fence, attempt_count,
					lease_expires_at < now() as expired`;
			if (expired.length !== 1 || expired[0]?.expired !== true)
				throw Error("Dead deferred claim changed before expiry");
			console.info(
				JSON.stringify({
					component: "worker-dispatch-test",
					deadCohortExpiry: expired[0],
				}),
			);
		} else if (
			deferredItem.status !== "pending" &&
			deferredItem.status !== "retry_scheduled"
		) {
			throw Error("Deferred outbox status is unexpected");
		}
		await sql`update platform.outbox_items set lease_expires_at=now()-interval '1 second' where payload->>'executionId'=${active.execution_id} and status='processing'`;
		start();
		start();
		await waitUntil(
			async () =>
				requests
					.slice(priorRequests)
					.some(
						(request) =>
							request.path.endsWith("/status") &&
							request.executionId === active.execution_id,
					),
			"takeover queries original Runtime execution",
		);
		await waitUntil(
			async () =>
				requests
					.slice(priorRequests)
					.some(
						(request) =>
							request.path.endsWith("/ack") &&
							request.executionId === active.execution_id &&
							request.responseStatus === 200,
					),
			"takeover acknowledges existing committed cursor",
		);
		expect(await driver.sideEffectCount()).toBe(1);
		expect(
			requests.filter((request) => request.path.endsWith("/turns")),
		).toHaveLength(1);
		// Session business calls carry only the target Sandbox's token (#1466).
		expect(
			requests
				.filter((request) => request.executionId)
				.every((request) => request.sandboxToken),
		).toBe(true);
		// A Sandbox Host rejects the deployment token and every other Sandbox's token.
		const sandboxHosts = [...sandboxApps.entries()];
		expect(sandboxHosts.length).toBeGreaterThanOrEqual(2);
		const [[, firstHost] = [], [secondToken] = []] = sandboxHosts;
		for (const token of ["synthetic-runtime-token", secondToken])
			expect(
				(
					await firstHost?.request("http://runtime/internal/runtime/v1/turns", {
						method: "POST",
						headers: {
							authorization: `Bearer ${token}`,
							"content-type": "application/json",
						},
						body: "{}",
					})
				)?.status,
			).toBe(401);
		const firstTurn = requests.find(
			(request) =>
				request.path.endsWith("/turns") &&
				request.sandboxToken &&
				request.requestBody &&
				request.bearer,
		);
		if (!firstTurn?.requestBody || !firstTurn.bearer)
			throw Error("Missing Session Runtime turn receipt");
		const replayHost = sandboxApps.get(firstTurn.bearer);
		if (!replayHost) throw Error("Missing first Session Runtime Host");
		const replay = structuredClone(firstTurn.requestBody);
		const binding = (
			replay.businessRequest &&
			typeof replay.businessRequest === "object" &&
			!Array.isArray(replay.businessRequest)
				? replay.businessRequest
				: replay
		) as Record<string, unknown>;
		if (
			typeof binding !== "object" ||
			Array.isArray(binding) ||
			typeof binding.conversationId !== "string" ||
			typeof binding.executionId !== "string"
		)
			throw Error("Runtime turn receipt has no execution binding");
		binding.conversationId = second.conversationId;
		binding.executionId = second.executionId;
		const crossSession = await replayHost.request(
			`http://runtime${firstTurn.path}`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${firstTurn.bearer}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(replay),
			},
		);
		// RuntimeHost may expose either unauthorized or dependency-unavailable for
		// a substituted signed binding; both are fail-closed before Driver entry.
		expect([401, 503]).toContain(crossSession.status);
		await crossSession.body?.cancel();
		expect(await driver.sideEffectCount()).toBe(1);
		const [after] =
			await sql`select delivery_fence::int as fence, host_session_ref from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id where e.execution_id=${active.execution_id}`;
		expect(after?.host_session_ref).toBe(before?.host_session_ref);
		expect(after?.fence).toBeGreaterThan(before?.fence);
		expect(
			requests
				.slice(priorRequests)
				.filter((request) => request.executionId === active.execution_id)
				.every((request) => request.deliveryFence === after?.fence),
		).toBe(true);
		// The same Conversation cannot start another concurrent reply.
		const supplement = await api.accept({
			schemaVersion: 1,
			command: "message",
			conversationId: active.conversation_id,
			text: "supplement",
			idempotencyKey: "supplement",
			requestId: "supplement",
			traceId: "supplement",
		});
		expect(supplement.outcome).toBe("accepted");
		if (supplement.outcome !== "accepted")
			throw Error("Expected supplementary instruction");
		expect(supplement.result.executionId).toBe(active.execution_id);
		await waitUntil(
			async () =>
				requests.some(
					(request) =>
						request.path.endsWith("/instructions") &&
						request.executionId === active.execution_id &&
						request.responseStatus === 200,
				),
			"supplement preserves the active Execution",
		);
		const stop = await api.stop({
			schemaVersion: 1,
			command: "stop",
			targetExecutionId: active.execution_id,
			conversationId: active.conversation_id,
			idempotencyKey: "stop",
			requestId: "stop",
			traceId: "stop",
		});
		expect(stop.outcome).toBe("accepted");
		await waitUntil(
			async () =>
				(
					await sql`select 1 from platform.conversation_executions where execution_id=${active.execution_id} and status='cancelled'`
				).length === 1,
			"durable stop completion",
		);
		await snapshotDispatch("stop_cancelled");
		await waitUntil(
			async () =>
				(
					await sql`select 1 from platform.conversation_executions where execution_id<>${active.execution_id} and status='processing'`
				).length === 1,
			"deferred conversation after capacity release",
		);
		expect(ackCount).toBeGreaterThan(0);
		const [revoked] =
			await sql`select execution_id from platform.conversation_executions where status='processing' limit 1`;
		if (!revoked) throw Error("No resumed execution to revoke");
		// Freeze the restarted Worker cohort at the revocation boundary so an
		// in-flight submit cannot race the persisted authorization change.
		for (const child of children.slice(2)) child.kill("SIGSTOP");
		await new Promise((resolve) => setTimeout(resolve, 100));
		const sideEffectsBeforeRevoke = await driver.sideEffectCount();
		const [revokedRecord] = await sql`
			update platform.task_authorization_records
			set revoked_at=clock_timestamp()
			where execution_id=${revoked.execution_id} and revoked_at is null
			returning execution_id
		`;
		if (!revokedRecord)
			throw Error("Execution authorization record was not revoked");
		for (const child of children.slice(2)) child.kill("SIGCONT");
		await waitUntilWithAttempts(
			async () =>
				(
					await sql`select 1 from platform.outbox_items where operation='conversation.turn.stop.v1' and payload->>'executionId'=${revoked.execution_id} and status in ('pending','processing','succeeded')`
				).length === 1,
			"revocation stop intent",
			150,
		);
		const sideEffectsAfterRevoke = await driver.sideEffectCount();
		// A revoked record must emit the existing stop intent before another
		// Runtime side effect is permitted.
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(await driver.sideEffectCount()).toBeLessThanOrEqual(
			sideEffectsBeforeRevoke + 1,
		);
		expect(sideEffectsAfterRevoke).toBeLessThanOrEqual(
			sideEffectsBeforeRevoke + 1,
		);
		expect(
			await sql`select 1 from platform.task_authorization_records where execution_id=${revoked.execution_id} and revoked_at is not null`,
		).toHaveLength(1);
		for (const child of children.slice(2)) child.kill("SIGTERM");
		await Promise.all(
			children.map((child) =>
				child.exitCode !== null || child.signalCode
					? Promise.resolve()
					: once(child, "exit"),
			),
		);
		expect(children.slice(2).map((child) => child.exitCode)).toEqual([0, 0]);
		expect(children.slice(0, 2).map((child) => child.signalCode)).toEqual([
			"SIGKILL",
			"SIGKILL",
		]);
		expect(output.join("")).not.toContain("PRIVATE KEY");
	} catch (error) {
		await snapshotDispatch("failed");
		throw new Error(
			JSON.stringify({
				dispatchSnapshots,
				timeline: timeline.slice(-60),
				// 每个 unknown Execution 在 Worker 进程日志里的相关片段，说明它为什么没有确认。
				unknownExecutions: await Promise.all(
					(
						await sql`select execution_id from platform.conversation_executions where status = 'unknown'`.catch(
							() => [],
						)
					).map(async ({ execution_id }) => ({
						executionId: execution_id,
						workerLog: output
							.join("")
							.split("\n")
							.filter((line) => line.includes(execution_id))
							.slice(-12),
					})),
				),
				traces: traces.slice(-30),
				output: output.slice(-30),
				processes: children.map((child) => ({
					exitCode: child.exitCode,
					signalCode: child.signalCode,
				})),
				audit:
					await sql`select event_type, payload->>'errorCode' as error_code from platform.persisted_events`,
				execution:
					await sql`select execution_id,status from platform.conversation_executions`,
				sandbox:
					await sql`select conversation_id, status, resource_policy, resource_observation from platform.session_sandbox_allocations`,
				outbox:
					await sql`select id, status, operation, attempt_count, lease_owner, lease_expires_at from platform.outbox_items where operation = 'conversation.sandbox.reconcile.v1'`,
			}),
			{ cause: error },
		);
	} finally {
		try {
			console.info(
				JSON.stringify({
					component: "worker-dispatch-test",
					dispatchSnapshots,
				}),
			);
		} catch {
			/* observational only */
		}
		sampling = false;
		for (const child of children)
			if (child.exitCode === null) child.kill("SIGKILL");
		await Promise.all(
			children.map((child) =>
				child.exitCode !== null || child.signalCode
					? Promise.resolve()
					: once(child, "exit"),
			),
		);
		await Promise.all([
			execution?.close(),
			authorization?.close(),
			observer?.end({ timeout: 0 }),
			sql.end({ timeout: 0 }),
		]);
		await host?.close();
		runtimeServer?.closeAllConnections();
		kube.closeAllConnections();
		await Promise.all([
			runtimeServer
				? new Promise<void>((done) => runtimeServer?.close(() => done()))
				: undefined,
			new Promise<void>((done) => kube.close(() => done())),
		]);
		await database.stop();
		if (moduleDirectory)
			await rm(moduleDirectory, { recursive: true, force: true });
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
