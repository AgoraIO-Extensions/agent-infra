import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	copyFile,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createServer, request } from "node:http";
import { request as secureRequest } from "node:https";
import { createConnection, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { SessionRecoveryProjectionV1Schema } from "@agent-infra/contracts/pilot";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	createFakeModelCatalogAdapterV1,
	projectRuntimeModelConfigurationV4,
} from "@agent-infra/model-catalog";
import {
	decodeAgentConfigurationRecordV3,
	type SessionSandboxReserveConfigurationV1,
	type WorkloadExecutionCapacityV1,
	workloadResourceConfigurationHashV1,
} from "@agent-infra/platform-core";
import {
	migratePlatformDatabase,
	PostgresSessionSandboxReserveStoreV1,
} from "@agent-infra/platform-store";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { parseAllDocuments } from "yaml";
import { catalogFixture } from "../../../packages/model-catalog/src/catalog.fixture.js";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { renderAckChart } from "../../../tests/support/ack-chart.js";
import {
	workloadDesiredFixture,
	workloadTestPolicy,
} from "../../platform-worker/src/kubernetes.fixture.js";
import {
	createPlatformApiShutdown,
	startPlatformApiFromDeployment,
} from "./index.js";
import {
	createStartupRecoveryFixture,
	renderedRecoveryDeployment,
	renderedRecoverySecretValue,
	type StartupRecoveryRequest,
	startupRecoveryManifests,
} from "./session-recovery-startup.fixture.js";

const command = promisify(execFile);

const recoveryReserveAgentId = "recovery-reserve-agent";

async function seedStartupRecoveryReserve(
	pg: postgres.Sql,
	capacity: WorkloadExecutionCapacityV1,
) {
	const agentId = recoveryReserveAgentId;
	const { imageDigest } = capacity;
	const binding = {
		templateId: "codex",
		imageDigest,
		driver: "codex" as const,
		protocol: "openai-responses-v1" as const,
	};
	const configuration = decodeAgentConfigurationRecordV3({
		schemaVersion: 3,
		agentId,
		revision: 1,
		source: {
			kind: "standard",
			templateId: "codex",
			imageDigest,
			admissionRevision: "admitted",
			allowedEnvironmentKeys: [],
			allowedSecretKeys: [],
			platformManagedKeys: [],
			connectionEnabled: false,
		},
		modelConfiguration: {
			catalogRevision: "catalog-a",
			options: [
				{
					optionId: "primary",
					endpointId: "endpoint-a",
					modelId: "model-a",
					reasoningLevels: ["high"],
				},
			],
			defaultOptionId: "primary",
			defaultReasoningLevel: "high",
		},
		environment: [],
		secrets: [],
		channels: [],
		channelRevision: "channels-a",
	});
	const modelProjection = await projectRuntimeModelConfigurationV4({
		configuration,
		standardTemplateBinding: binding,
		catalog: createFakeModelCatalogAdapterV1(catalogFixture()),
		signal: AbortSignal.timeout(1000),
	});
	const desired = workloadDesiredFixture(1, agentId, "internal-only");
	const deployment = validateAgentWorkloadDesiredV1({
		...desired,
		imageDigest,
		registryAdmission: {
			...desired.registryAdmission,
			immutableDigest: imageDigest,
			policyEvidence: {
				...desired.registryAdmission.policyEvidence,
				imageDigest,
			},
		},
	});
	const version = {
		configuration,
		deployment,
		modelProjection,
		executionCapacity: capacity,
	};
	const state = {
		schemaVersion: 1,
		agentId,
		sourceConfigurationRevision: 1,
		sourceLifecycleRevision: 1,
		revision: 1,
		fence: 1,
		phase: "ready",
		candidate: version,
		verified: version,
		verifiedRevision: 1,
		identity: { uid: "workload-reserve-fixture", generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	await pg`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${agentId},1,'agent-1')`;
	await pg`insert into platform.agent_configuration_revisions(agent_id,revision,runtime_revision,source_reference,created_at,configuration) values(${agentId},1,1,'codex',now(),${pg.json(configuration as unknown as postgres.JSONValue)})`;
	await pg`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,desired_state,service_availability,workload_revision,fence) values('application-reserve-fixture',${agentId},'fixture-owner','Agent','Synthetic','available','trace','request',now(),1,1,'running','ready',1,1)`;
	await pg`insert into platform.agent_owners(agent_id,owner_id,created_at) values(${agentId},'fixture-owner',now())`;
	await pg`insert into platform.workload_reconciliations(agent_id,revision,state,next_attempt_at) values(${agentId},1,${pg.json(state as unknown as postgres.JSONValue)},now())`;
	return binding;
}

async function withRenderedProductionProxy(
	folder: string,
	apiPort: number,
	exercise: (
		post: (
			replay?: StartupRecoveryRequest,
		) => Promise<{ status: number; body: string }>,
	) => Promise<void>,
	createRequest: () => Promise<StartupRecoveryRequest>,
) {
	const instance = `agent-infra-recovery-proxy-${randomUUID()}`;
	const bridge = createTcpServer((socket) => {
		const upstream = createConnection(apiPort, "127.0.0.1");
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
		socket.pipe(upstream).pipe(socket);
	});
	const host = "agent-infra-template-publication.agent-infra.svc";
	bridge.listen(0, "0.0.0.0");
	await once(bridge, "listening");
	const bound = bridge.address();
	if (!bound || typeof bound === "string")
		throw new Error("No proxy fixture bridge");
	const upstreamHost =
		process.platform === "darwin"
			? "host.lima.internal"
			: "host.docker.internal";
	const certFolder = await mkdtemp(join(folder, "tls-"));
	const docker = (args: string[]) =>
		command("docker", args, { timeout: 35_000 });
	try {
		await command("openssl", [
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			`/CN=${host}`,
			"-addext",
			`subjectAltName=DNS:${host}`,
			"-keyout",
			join(certFolder, "tls.key"),
			"-out",
			join(certFolder, "tls.crt"),
		]);
		const root = new URL("../../../", import.meta.url);
		const dockerfile = await readFile(
			new URL("apps/web/Dockerfile", root),
			"utf8",
		);
		const image = dockerfile.match(/^FROM (nginx:[^ ]+) AS runner$/m)?.[1];
		if (!image) throw new Error("Missing pinned chart proxy base");
		const route = await readFile(
			new URL("deploy/ack/chart/files/publication-deployer.conf", root),
			"utf8",
		);
		const resolved = await docker([
			"run",
			"--rm",
			"--add-host",
			"host.docker.internal:host-gateway",
			"--entrypoint",
			"getent",
			image,
			"hosts",
			upstreamHost,
		]);
		const upstreamIp = resolved.stdout.trim().split(/\s+/)[0];
		if (!upstreamIp || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(upstreamIp))
			throw new Error("Fixture Docker host is unreachable");
		const routePath = join(folder, "proxy.conf");
		await writeFile(
			routePath,
			route.replaceAll("127.0.0.1:3000", `${upstreamIp}:${bound.port}`),
		);
		await docker([
			"create",
			"--name",
			instance,
			"--add-host",
			"host.docker.internal:host-gateway",
			"-p",
			"127.0.0.1::8444",
			image,
		]);
		await docker([
			"cp",
			routePath,
			`${instance}:/etc/nginx/conf.d/default.conf`,
		]);
		await docker(["cp", certFolder, `${instance}:/server`]);
		await docker(["start", instance]);
		const mapped = await docker(["port", instance, "8444/tcp"]);
		const port = Number(mapped.stdout.trim().split(":").at(-1));
		const ca = await readFile(join(certFolder, "tls.crt"), "utf8");
		const send = (body: string, token: string) =>
			new Promise<{ status: number; body: string }>((resolve, reject) => {
				const outgoing = secureRequest(
					{
						host: "127.0.0.1",
						port,
						servername: host,
						ca,
						method: "POST",
						path: "/internal/ops/session-compute-recovery",
						headers: {
							"Content-Type": "application/json",
							Authorization: `Bearer ${token}`,
						},
						signal: AbortSignal.timeout(8_000),
					},
					(response) => {
						response.setEncoding("utf8");
						let body = "";
						response.on("data", (chunk) => {
							body += chunk;
						});
						response.once("end", () =>
							resolve({ status: response.statusCode ?? 0, body }),
						);
					},
				);
				outgoing.once("error", reject);
				outgoing.end(body);
			});
		await exercise(async (replay) => {
			for (let i = 0; i < 10; i++) {
				const evidence = replay ?? (await createRequest());
				const token = await evidence.sign();
				const response = await send(evidence.body, token).catch(
					() => undefined,
				);
				if (response?.status) return response;
				await delay(150);
			}
			throw new Error("The rendered 8444 proxy did not become reachable");
		});
	} finally {
		await docker(["rm", "--force", instance]).catch(() => {});
		await new Promise<void>((resolve) => bridge.close(() => resolve()));
	}
}

function observeStartupWorker(child: ChildProcess) {
	const failure = Promise.withResolvers<string>();
	let reason: string | undefined;
	const record = (code: string) => {
		if (reason !== undefined) return;
		reason = code;
		failure.resolve(code);
	};
	if (child.stderr) {
		const stderr = createInterface({ input: child.stderr });
		stderr.on("line", (line) => {
			if (line === "SESSION_RESERVE_RECONCILE_UNAVAILABLE") record(line);
			if (
				line ===
				"Platform Worker failed to start; check deployment configuration"
			)
				record("PLATFORM_WORKER_STARTUP_FAILED");
		});
	}
	child.once("error", () => record("WORKER_SPAWN_FAILED"));
	child.once("close", (code, signal) =>
		record(`WORKER_EXITED code=${code ?? "none"} signal=${signal ?? "none"}`),
	);
	return {
		failure: failure.promise,
		get reason() {
			return reason;
		},
	};
}

async function waitForReserveStage(
	observed: Promise<void>,
	diagnostics: ReturnType<typeof observeStartupWorker>,
	stage: "read" | "CREATE",
	timeoutMessage: string,
) {
	const timer = new AbortController();
	try {
		await Promise.race([
			observed,
			diagnostics.failure.then((reason) => {
				throw new Error(`Reserve ${stage} failed: ${reason}`);
			}),
			delay(10_000, undefined, { signal: timer.signal }).then(() => {
				throw new Error(timeoutMessage);
			}),
		]);
	} finally {
		timer.abort();
	}
}

it("reports the first reserve failure without copying Worker stderr", async () => {
	const child = spawn(
		process.execPath,
		[
			"-e",
			'console.error("synthetic private detail"); console.error("SESSION_RESERVE_RECONCILE_UNAVAILABLE");',
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	const closed = once(child, "close");
	try {
		await expect(
			waitForReserveStage(
				new Promise(() => {}),
				observeStartupWorker(child),
				"CREATE",
				"timeout",
			),
		).rejects.toThrow(
			/^Reserve CREATE failed: SESSION_RESERVE_RECONCILE_UNAVAILABLE$/u,
		);
	} finally {
		await closed;
	}
});

it("distinguishes reserve preparation and original CREATE through the production TLS read", async () => {
	const database = await startPostgresTestDatabase(
		"session-recovery-api-startup",
	);
	const pg = postgres(database.databaseUrl);
	const folder = await mkdtemp(join(tmpdir(), "recovery-api-deployment-"));
	const podUid = randomUUID();
	let cleanup: (() => Promise<void>) | undefined;
	let pending: ReturnType<typeof request> | undefined;
	let worker: ChildProcess | undefined;
	let workerDirectory: string | undefined;
	const reserveRead = Promise.withResolvers<void>();
	const releaseRead = Promise.withResolvers<void>();
	const reserveCreate = Promise.withResolvers<void>();
	const releaseCreate = Promise.withResolvers<void>();
	const kube = createServer(async (incoming, outgoing) => {
		const url = new URL(incoming.url ?? "/", "http://fixture").pathname;
		if (incoming.method === "GET" && url === "/api/v1") {
			outgoing.writeHead(200, { "content-type": "application/json" });
			outgoing.end(
				JSON.stringify({
					apiVersion: "v1",
					kind: "APIResourceList",
					groupVersion: "v1",
					resources: [
						{
							name: "persistentvolumeclaims",
							namespaced: true,
							kind: "PersistentVolumeClaim",
							verbs: ["get", "create"],
						},
					],
				}),
			);
			return;
		}
		if (incoming.method === "GET" && /\/sandbox-[0-9a-f-]{36}$/u.test(url)) {
			reserveRead.resolve();
			await releaseRead.promise;
			outgoing.writeHead(404, { "content-type": "application/json" });
			outgoing.end(
				JSON.stringify({
					apiVersion: "v1",
					kind: "Status",
					status: "Failure",
					reason: "NotFound",
					code: 404,
				}),
			);
			return;
		}
		if (incoming.method === "POST" && url.endsWith("/persistentvolumeclaims")) {
			let body = "";
			for await (const chunk of incoming) body += chunk.toString();
			const resource = JSON.parse(body);
			reserveCreate.resolve();
			await releaseCreate.promise;
			outgoing.writeHead(201, { "content-type": "application/json" });
			outgoing.end(
				JSON.stringify({
					...resource,
					metadata: {
						...resource.metadata,
						uid: randomUUID(),
						resourceVersion: "1",
					},
				}),
			);
			return;
		}
		outgoing.writeHead(200, { "content-type": "application/json" });
		outgoing.end(
			JSON.stringify({
				apiVersion: "v1",
				kind: "List",
				metadata: { resourceVersion: "1" },
				items: [],
			}),
		);
	});
	try {
		await migratePlatformDatabase(database);
		await pg`create role recovery_startup_app login password 'test-only-startup'`;
		await pg`grant usage on schema platform to recovery_startup_app`;
		await pg`grant select, insert, update, delete on all tables in schema platform to recovery_startup_app`;
		await pg`grant usage on all sequences in schema platform to recovery_startup_app`;
		await pg`create function platform.test_assert_recovery_writer_role() returns trigger language plpgsql as
			'begin if current_user <> ''recovery_startup_app'' then raise exception ''Unexpected recovery writer role''; end if; return new; end'`;
		await pg`create trigger test_assert_recovery_writer_role before insert or update on platform.session_recovery_writer_observations
			for each row execute function platform.test_assert_recovery_writer_role()`;
		const appDatabase = new URL(database.databaseUrl);
		appDatabase.username = "recovery_startup_app";
		appDatabase.password = "test-only-startup";
		const module = join(folder, "configuration.mjs");
		const proxy = join(folder, "proxy-token");
		const publicKey = generateKeyPairSync("rsa", {
			modulusLength: 3072,
		}).publicKey.export({ format: "der", type: "spki" });
		const sha = (value: string | Buffer) =>
			createHash("sha256").update(value).digest("hex");
		await writeFile(proxy, "a".repeat(43));
		const apiConfiguration = `
import { readFile } from "node:fs/promises";
export const oidc = {issuer:"https://issuer.example.test",clientId:"platform",clientSecret:"fixture",allowEmailLink:true};
export const directorySnapshot = {endpoint:"https://directory.example.test",token:"x".repeat(32),organizationIdForDepartment:()=>"org"};
export const directorySearch = async () => [];
export const publicOrigin = "https://platform.example.test";
export const sessionComputeRecovery = { installationSha256: await readFile(new URL("./session-compute-recovery.sha256", import.meta.url), "utf8") };
export const apiInput = {
  taskAdmissionPolicy: {maximumWaitingTasksPerAgent: 2, waitingTimeoutMs: 60000},
  loadAuthorityContext: async () => ({schemaVersion: 1, users: [], organizationIds: []}),
  imageRepository: "registry.example.test/agent",
  registry: {endpoint: "https://registry.example.test", imageReferencePrefix: "registry.example.test", admissionPolicyRef: "fixture", policy: {authorize: async () => ({status: "rejected"})}},
  templates: [], modelCatalog: {revision: "fixture", load: async () => ({})},
  channelPolicy: {revision: "fixture", bindings: []},
  encryptionKeys: {schemaVersion:1,activeWrappingKeyVersion:"key_01",keys:[{schemaVersion:1,keyVersion:"key_01",wrappingAlgorithmVersion:"rsa-oaep-sha256:v1",publicKeySpkiDerBase64:${JSON.stringify(publicKey.toString("base64"))},publicKeyFingerprint:${JSON.stringify(sha(publicKey))},rsaModulusBits:3072,status:"active"}]},
  resourceProfile: {profileId:"small",displayName:"Small",estimatedResources:{cpuMillicores:1000,memoryMiB:2048,storageGiB:20}},
};`;
		kube.listen(0, "127.0.0.1");
		await once(kube, "listening");
		const kubeAddress = kube.address();
		if (!kubeAddress || typeof kubeAddress === "string")
			throw new Error("No fixture Kubernetes address");
		const server = `http://127.0.0.1:${kubeAddress.port}`;
		const kubeconfig = join(folder, "kubeconfig.json");
		await writeFile(
			kubeconfig,
			JSON.stringify({
				apiVersion: "v1",
				kind: "Config",
				"current-context": "test",
				clusters: [
					{
						name: "test",
						cluster: { server, "insecure-skip-tls-verify": true },
					},
				],
				users: [{ name: "worker", user: { token: "controlled-fixture" } }],
				contexts: [
					{
						name: "test",
						context: {
							cluster: "test",
							user: "worker",
							namespace: "agent-infra",
						},
					},
				],
			}),
		);
		const signing = generateKeyPairSync("ed25519");
		const signingPem = signing.privateKey.export({
			type: "pkcs8",
			format: "pem",
		});
		const keyDer = generateKeyPairSync("rsa", {
			modulusLength: 3072,
		}).privateKey.export({ type: "pkcs8", format: "der" });
		const policy = {
			...workloadTestPolicy,
			namespace: "agent-infra",
			codexContainerBoundaryEnabled: true,
			runtimeAuth: {
				workerId: "worker-transport",
				grantIssuer: "worker-platform",
				grantKeyId: "worker-key",
				grantPublicKey: signing.publicKey.export({
					type: "spki",
					format: "pem",
				}),
				serviceTokenSecret: { name: "runtime-transport", key: "token" },
			},
		};
		const profiles = [
			{
				schemaVersion: 1 as const,
				imageDigest: `sha256:${"a".repeat(64)}`,
				resourceProfileRef: policy.resourceProfileRef,
				resourceConfigurationHash: workloadResourceConfigurationHashV1(policy),
				maximumConcurrentExecutions: 1,
				conformanceEvidenceHash: "b".repeat(64),
			},
		];
		const [current] = profiles;
		if (!current) throw new Error("Missing current capacity");
		const reserveTemplate = await seedStartupRecoveryReserve(pg, {
			...current,
			imageDigest: `sha256:${"d".repeat(64)}`,
		});
		const workerConfiguration = `
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
export const signing = { workerId: "worker-transport", issuer:"worker-platform", keyId:"worker-key", privateKey:createPrivateKey(${JSON.stringify(signingPem)}) };
export const serviceToken = "f".repeat(43);
export const directory = { resolveUser: async () => null };
export const workloadInput = {
	policy: JSON.parse(readFileSync(new URL("./session-capacity.json", import.meta.url), "utf8")), kubernetes:{mode:"kubeconfig",path:${JSON.stringify(kubeconfig)},context:"test",expectedServer:${JSON.stringify(server)}},
	registry:{endpoint:"https://registry.example.test",imageReferencePrefix:"registry.example.test",policy:{authorize:async()=>({status:"rejected"})}},
	admissionPolicyRef:"policy",registrySubjectRef:"worker",templateModelBindings:${JSON.stringify([reserveTemplate])},executionCapacityProfiles:JSON.parse(readFileSync(new URL("./execution-capacity-profiles.json", import.meta.url), "utf8")).profiles,
	keyring:{keys:[{keyVersion:"key",privateKeyPkcs8DerBase64:${JSON.stringify(keyDer.toString("base64"))}}]},
	modelCatalog:{load:async()=>({})},pollIntervalMs:100
};`;
		const databaseSecret = "agent-infra-platform-database";
		const costs = {
			cpuMillis: 100,
			memoryBytes: 128 * 1024 ** 2,
			storageBytes: 64 * 1024 ** 2,
		};
		const reserveConfiguration: SessionSandboxReserveConfigurationV1 = {
			schemaVersion: 1,
			enabled: true,
			revision: 1,
			namespace: "agent-infra",
			totalBudget: costs,
			resourceCosts: [
				{
					resourceConfigurationHash: current.resourceConfigurationHash,
					resources: costs,
				},
			],
			maximumReserves: 1,
			maximumConcurrentCreates: 1,
			ttlMs: 60000,
			cooldownMs: 1000,
			failureBackoffMs: 1000,
			profiles: [
				{
					agentId: recoveryReserveAgentId,
					templateId: reserveTemplate.templateId,
					imageDigest: reserveTemplate.imageDigest,
					resourceConfigurationHash: current.resourceConfigurationHash,
					resources: costs,
					storageConfigurationVersion: "storage-1",
					networkPolicyVersion: "network-1",
					signingConfigurationVersion: "signing-1",
					transportConfigurationVersion: "transport-1",
					connectionConfigurationVersion: "connection-1",
					minimum: 1,
					maximum: 1,
				},
			],
		};
		const encode = (value: unknown) =>
			Buffer.from(JSON.stringify(value)).toString("base64");
		const reserves = encode(reserveConfiguration);
		const rendered = renderAckChart({
			configuration: {
				enabled: true,
				api: {
					"configuration.mjs": Buffer.from(apiConfiguration).toString("base64"),
					"session-reserves.json": reserves,
				},
				worker: {
					"configuration.mjs":
						Buffer.from(workerConfiguration).toString("base64"),
					"session-capacity.json": encode({ ...policy, schemaVersion: 1 }),
					"execution-capacity-profiles.json": encode({
						schemaVersion: 1,
						profiles,
					}),
					"session-reserves.json": reserves,
				},
			},
			chartSecrets: {
				enabled: true,
				items: {
					[databaseSecret]: {
						data: {
							url: Buffer.from(appDatabase.toString()).toString("base64"),
						},
					},
				},
			},
		});
		expect(rendered.status, rendered.stderr).toBe(0);
		const manifests = startupRecoveryManifests.parse(
			parseAllDocuments(rendered.stdout)
				.map((entry): unknown => entry.toJSON())
				.filter(Boolean),
		);
		const workerPod = randomUUID();
		function roleMaterial(role: "api" | "worker", uid: string) {
			const deployment = renderedRecoveryDeployment(manifests, role);
			const template = deployment.spec.template.spec;
			const env = template.containers.find(
				(container) => container.name === `platform-${role}`,
			)?.env;
			expect(
				env?.find(
					(entry) => entry.name === "PLATFORM_SESSION_RECOVERY_WRITER_POD_UID",
				)?.valueFrom?.fieldRef?.fieldPath,
			).toBe("metadata.uid");
			const ref = env?.find((entry) => entry.name === "PLATFORM_DATABASE_URL")
				?.valueFrom?.secretKeyRef;
			expect(ref?.name).toBe(databaseSecret);
			const configName = template.volumes.find(
				(entry) => entry.name === `${role}-configuration`,
			)?.secret?.secretName;
			if (!ref || !configName)
				throw new Error("Missing rendered writer Secret");
			return {
				value: (key: string) =>
					renderedRecoverySecretValue(manifests, configName, key),
				contents: renderedRecoverySecretValue(
					manifests,
					configName,
					"configuration.mjs",
				),
				environment: {
					PLATFORM_DATABASE_URL: renderedRecoverySecretValue(
						manifests,
						ref.name,
						ref.key,
					).toString("utf8"),
					PLATFORM_SESSION_RECOVERY_WRITER_POD_UID: uid,
				},
			};
		}
		const fixture = await createStartupRecoveryFixture(
			rendered.stdout,
			manifests,
			[podUid, workerPod],
			policy,
			profiles,
			reserveTemplate,
		);
		await writeFile(
			join(folder, "session-compute-recovery.json"),
			fixture.installation,
		);
		await writeFile(
			join(folder, "session-compute-recovery.sha256"),
			sha(fixture.installation),
		);
		vi.stubGlobal("fetch", fixture.fetchEvidence);
		const api = roleMaterial("api", podUid);
		const work = roleMaterial("worker", workerPod);
		await writeFile(module, api.contents);
		const apiReserves = join(folder, "session-reserves.json");
		await writeFile(apiReserves, api.value("session-reserves.json"));
		const workerDist = fileURLToPath(
			new URL("../../platform-worker/dist/", import.meta.url),
		);
		const deployedWorkerDirectory = await mkdtemp(
			join(workerDist, "session-recovery-fixture-"),
		);
		workerDirectory = deployedWorkerDirectory;
		for (const name of await readdir(workerDist)) {
			if (name.endsWith(".mjs"))
				await copyFile(
					join(workerDist, name),
					join(deployedWorkerDirectory, name),
				);
		}
		await writeFile(
			join(deployedWorkerDirectory, "configuration.mjs"),
			work.contents,
		);
		await writeFile(
			join(deployedWorkerDirectory, "deployment-observed.mjs"),
			`export * from "./deployment.mjs";
import { createPlatformSessionReserveWorkerOptionsV1 as createReserveOptions } from "./deployment.mjs";
export async function createPlatformSessionReserveWorkerOptionsV1(signal) {
	const options = await createReserveOptions(signal);
	if (!options) return options;
	return {
		...options,
		log(code) {
			options.log?.(code);
			if (code === "SESSION_RESERVE_RECONCILE_UNAVAILABLE") process.stderr.write(code + "\\n");
		},
	};
}`,
		);
		for (const key of [
			"session-capacity.json",
			"execution-capacity-profiles.json",
			"session-reserves.json",
		]) {
			await writeFile(join(deployedWorkerDirectory, key), work.value(key));
		}
		for (const [key, value] of Object.entries(api.environment))
			vi.stubEnv(key, value);
		vi.stubEnv("PLATFORM_API_CONFIGURATION_MODULE", pathToFileURL(module).href);
		vi.stubEnv("PLATFORM_API_SESSION_RESERVES_FILE", apiReserves);
		vi.stubEnv("PLATFORM_API_PROXY_TOKEN_FILE", proxy);
		const app = await startPlatformApiFromDeployment({
			port: 0,
			moduleSpecifier: new URL("../dist/deployment.mjs", import.meta.url).href,
		});
		cleanup = createPlatformApiShutdown(app);
		const port = app.server.address();
		if (!port || typeof port === "string")
			throw new Error("API startup fixture has no HTTP port");
		const witness = async () => {
			const [row] = await pg<{ accepting: boolean; continuing: boolean }[]>`
				select accepting, continuing from platform.session_recovery_writer_observations
				where component = 'platform-api' and pod_uid = ${podUid} and sequence >= 2`;
			return row;
		};
		for (let i = 0; i < 50 && !(await witness())?.accepting; i++)
			await delay(100);
		expect(await witness()).toMatchObject({ accepting: true });
		await withRenderedProductionProxy(
			folder,
			port.port,
			async (post) => {
				const reserveStore = new PostgresSessionSandboxReserveStoreV1({
					databaseUrl: appDatabase.toString(),
					configuration: reserveConfiguration,
				});
				let sandboxId: string | null;
				try {
					sandboxId = await reserveStore.prepare(recoveryReserveAgentId);
				} finally {
					await reserveStore.close();
				}
				if (!sandboxId)
					throw new Error("Fixture Agent did not qualify for a reserve");
				const startWorker = () =>
					spawn(process.execPath, [join(workerDist, "index.mjs")], {
						env: {
							...process.env,
							...work.environment,
							PLATFORM_WORKER_NAMESPACE: "agent-infra",
							PLATFORM_WORKER_SESSION_RESERVES_FILE: join(
								deployedWorkerDirectory,
								"session-reserves.json",
							),
							PLATFORM_WORKER_DEPLOYMENT_MODULE: pathToFileURL(
								join(deployedWorkerDirectory, "deployment-observed.mjs"),
							).href,
							PORT: "0",
						},
						stdio: ["ignore", "ignore", "pipe"],
					});
				const deployedWorker = startWorker();
				worker = deployedWorker;
				const diagnostics = observeStartupWorker(deployedWorker);
				const workerWitness = async () =>
					(
						await pg`
					select 1 from platform.session_recovery_writer_observations
					where component = 'platform-worker' and pod_uid = ${workerPod} and sequence >= 2 and accepting`
					).length === 1;
				const workerDeadline = performance.now() + 30_000;
				while (
					performance.now() < workerDeadline &&
					diagnostics.reason === undefined &&
					!(await workerWitness())
				)
					await delay(100);
				expect(await workerWitness(), diagnostics.reason).toBe(true);
				try {
					await waitForReserveStage(
						reserveRead.promise,
						diagnostics,
						"read",
						"Reserve never reached the real adapter read",
					);
				} catch (error) {
					const [reserve] =
						await pg`select status, delivery_fence::text, jsonb_array_length(operations) as attempts
						from platform.session_sandbox_reserves where sandbox_id = ${sandboxId}`;
					throw new Error(
						`Reserve did not reach read phase: ${JSON.stringify(reserve)} ${diagnostics.reason ?? "WORKER_STILL_RUNNING"}`,
						{ cause: error },
					);
				}
				const originalRequest = await fixture.createRequest();
				const response = await post(originalRequest);
				expect(response.status, response.body).toBe(200);
				const projection = SessionRecoveryProjectionV1Schema.parse(
					JSON.parse(response.body),
				);
				expect(
					projection.bindings.map(({ allocation, writer }) => [
						allocation,
						writer,
					]),
				).toEqual([
					["absent", "absent"],
					["absent", "unknown"],
					["absent", "unknown"],
				]);
				releaseRead.resolve();
				await waitForReserveStage(
					reserveCreate.promise,
					diagnostics,
					"CREATE",
					"Reserve never sent the actual CREATE",
				);
				const exited = once(deployedWorker, "exit");
				expect(deployedWorker.kill("SIGTERM")).toBe(true);
				await vi.waitFor(
					async () => {
						const [row] = await pg`select reserve_state as state
				from platform.session_recovery_writer_observations where pod_uid = ${workerPod}`;
						expect(row?.state).toMatchObject({
							accepting: false,
							createAttemptSha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
						});
					},
					{ timeout: 5_000, interval: 100 },
				);
				const drainingResponse = await post();
				expect(drainingResponse.status, drainingResponse.body).toBe(200);
				const draining = SessionRecoveryProjectionV1Schema.parse(
					JSON.parse(drainingResponse.body),
				);
				expect(
					draining.bindings.find(
						(entry) => entry.imageDigest === reserveTemplate.imageDigest,
					),
				).toMatchObject({
					allocation: "absent",
					writer: "present",
				});
				releaseCreate.resolve();
				await vi.waitFor(
					async () => {
						const [receipt] =
							await pg`select operations->0->>'writeCompletion' as completion,
				operations->0->>'status' as status from platform.session_sandbox_reserves where sandbox_id = ${sandboxId}`;
						expect(receipt).toEqual({
							completion: "response",
							status: "confirmed",
						});
					},
					{ timeout: 5_000, interval: 100 },
				);
				const [original] = await pg<
					{ process_id: string; store_id: string; lease_owner: string }[]
				>`
					select process_id, store_id, lease_owner from platform.session_recovery_writer_observations
					where pod_uid = ${workerPod}`;
				if (!original) throw new Error("Missing original Worker attestation");
				await exited;
				const replacement = startWorker();
				worker = replacement;
				const replacementDiagnostics = observeStartupWorker(replacement);
				// The protected readback supplied with every request keeps the original
				// container status. Only the database witness changes on this Pod UID.
				await vi.waitFor(
					async () => {
						const [row] = await pg<
							{ process_id: string; store_id: string; lease_owner: string }[]
						>`
						select process_id, store_id, lease_owner
						from platform.session_recovery_writer_observations
						where pod_uid = ${workerPod} and store_id <> ${original.store_id}
							and sequence >= 2 and accepting
							and not exists (
								select 1 from platform.session_recovery_writer_observations
								where store_id = ${original.store_id} and expires_at > clock_timestamp())`;
						expect(row, replacementDiagnostics.reason).toBeDefined();
						expect(row?.process_id).not.toBe(original.process_id);
						expect(row?.lease_owner).not.toBe(original.lease_owner);
					},
					{ timeout: 10_000, interval: 100 },
				);
				// Bind a fresh JWT to the original registered request so rejection
				// exercises the production readback deadline rather than JWT expiry.
				await delay(
					Math.max(
						0,
						Date.parse(originalRequest.observedAt) + 31_000 - Date.now(),
					),
				);
				const expired = await post(originalRequest);
				expect(expired.status, expired.body).toBe(403);
				const afterRestart = await post();
				expect(afterRestart.status, afterRestart.body).toBe(200);
				const recovered = SessionRecoveryProjectionV1Schema.parse(
					JSON.parse(afterRestart.body),
				);
				expect(recovered.requestSha256).not.toBe(projection.requestSha256);
				expect(recovered.configurationSha256).toBe(
					draining.configurationSha256,
				);
				expect(recovered.observationSha256).not.toBe(
					draining.observationSha256,
				);
				expect(recovered.bindings[0]).toMatchObject({
					allocation: "absent",
					writer: "absent",
				});
			},
			fixture.createRequest,
		);
		const entered = once(app.server, "request", {
			signal: AbortSignal.timeout(3_000),
		});
		pending = request({
			port: port.port,
			host: "127.0.0.1",
			method: "POST",
			path: "/internal/ops/session-compute-recovery",
			headers: {
				Authorization: "Bearer controlled-test",
				"Content-Type": "application/json",
				"Content-Length": 32,
				"X-Platform-Recovery-Proxy": "1",
			},
		});
		pending.on("error", () => {});
		pending.flushHeaders();
		pending.write("{");
		await entered;
		void cleanup().catch(() => {});
		for (let i = 0; i < 35 && (await witness())?.accepting !== false; i++)
			await delay(100);
		expect(await witness()).toMatchObject({
			accepting: false,
			continuing: false,
		});
	} finally {
		releaseRead.resolve();
		releaseCreate.resolve();
		pending?.destroy();
		if (cleanup) await Promise.race([cleanup().catch(() => {}), delay(5_000)]);
		if (worker?.exitCode === null) {
			worker.kill("SIGTERM");
			await Promise.race([
				once(worker, "exit"),
				delay(4_000).then(() => worker?.kill("SIGKILL")),
			]);
		}
		await new Promise<void>((resolve) => kube.close(() => resolve()));
		if (workerDirectory)
			await rm(workerDirectory, { recursive: true, force: true });
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await pg.end();
		await database.stop();
		await rm(folder, { recursive: true, force: true });
	}
}, 120_000);
