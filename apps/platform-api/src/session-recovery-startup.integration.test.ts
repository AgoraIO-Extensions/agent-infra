import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	copyFile,
	mkdir,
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
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { SessionRecoveryProjectionV1Schema } from "@agent-infra/contracts/pilot";
import { workloadResourceConfigurationHashV1 } from "@agent-infra/platform-core";
import { migratePlatformDatabase } from "@agent-infra/platform-store";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { parseAllDocuments } from "yaml";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { renderAckChart } from "../../../tests/support/ack-chart.js";
import { workloadTestPolicy } from "../../platform-worker/src/kubernetes.fixture.js";
import {
	createPlatformApiShutdown,
	startPlatformApiFromDeployment,
} from "./index.js";
import { createStartupRecoveryFixture } from "./session-recovery-startup.fixture.js";

const command = promisify(execFile);

async function readFromRenderedProductionProxy(
	folder: string,
	apiPort: number,
	fixture: { body: string; token: string },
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
	const certFolder = join(folder, "tls");
	const docker = (args: string[]) =>
		command("docker", args, { timeout: 35_000 });
	try {
		await mkdir(certFolder);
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
		const post = () =>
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
							Authorization: `Bearer ${fixture.token}`,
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
				outgoing.end(fixture.body);
			});
		for (let i = 0; i < 10; i++) {
			const response = await post().catch(() => undefined);
			if (response?.status) return response;
			await delay(150);
		}
		throw new Error("The rendered 8444 proxy did not become reachable");
	} finally {
		await docker(["rm", "--force", instance]).catch(() => {});
		await new Promise<void>((resolve) => bridge.close(() => resolve()));
	}
}

it("withdraws acceptance while a production-entry HTTP request drains and preserves the active request witness", async () => {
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
	const kube = createServer((_incoming, outgoing) => {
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
				clusters: [{ name: "test", cluster: { server } }],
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
		const workerConfiguration = `
import { createPrivateKey } from "node:crypto";
export const signing = { workerId: "worker-transport", issuer:"worker-platform", keyId:"worker-key", privateKey:createPrivateKey(${JSON.stringify(signingPem)}) };
export const serviceToken = "synthetic-runtime-token";
export const directory = { resolveUser: async () => null };
export const workloadInput = {
	policy: ${JSON.stringify(policy)}, kubernetes:{mode:"kubeconfig",path:${JSON.stringify(kubeconfig)},context:"test",expectedServer:${JSON.stringify(server)}},
	registry:{endpoint:"https://registry.example.test",imageReferencePrefix:"registry.example.test",policy:{authorize:async()=>({status:"rejected"})}},
	admissionPolicyRef:"policy",registrySubjectRef:"worker",templateModelBindings:[],executionCapacityProfiles:${JSON.stringify(profiles)},
	keyring:{keys:[{keyVersion:"key",privateKeyPkcs8DerBase64:${JSON.stringify(keyDer.toString("base64"))}}]},
	modelCatalog:{load:async()=>({})},pollIntervalMs:100
};`;
		const databaseSecret = "agent-infra-platform-database";
		const rendered = renderAckChart({
			configuration: {
				enabled: true,
				api: {
					"configuration.mjs": Buffer.from(apiConfiguration).toString("base64"),
				},
				worker: {
					"configuration.mjs":
						Buffer.from(workerConfiguration).toString("base64"),
				},
			},
			chartSecrets: {
				enabled: true,
				items: {
					[databaseSecret]: {
						data: { url: Buffer.from(database.databaseUrl).toString("base64") },
					},
				},
			},
		});
		expect(rendered.status, rendered.stderr).toBe(0);
		const manifests = parseAllDocuments(rendered.stdout)
			.map((entry) => entry.toJSON())
			.filter(Boolean);
		const workerPod = randomUUID();
		function roleMaterial(role: "api" | "worker", uid: string) {
			const deployment = manifests.find(
				(entry) =>
					entry.kind === "Deployment" &&
					entry.metadata.name === `agent-infra-${role}`,
			);
			const template = deployment.spec.template.spec;
			const env = template.containers.find(
				(container: { name: string }) => container.name === `platform-${role}`,
			).env;
			expect(
				env.find(
					(entry: { name: string }) =>
						entry.name === "PLATFORM_SESSION_RECOVERY_WRITER_POD_UID",
				).valueFrom.fieldRef.fieldPath,
			).toBe("metadata.uid");
			const ref = env.find(
				(entry: { name: string }) => entry.name === "PLATFORM_DATABASE_URL",
			).valueFrom.secretKeyRef;
			expect(ref.name).toBe(databaseSecret);
			const bootstrap = manifests.find(
				(entry) => entry.kind === "Secret" && entry.metadata.name === ref.name,
			);
			const volume = template.volumes.find(
				(entry: { name: string }) => entry.name === `${role}-configuration`,
			);
			const config = manifests.find(
				(entry) =>
					entry.kind === "Secret" &&
					entry.metadata.name === volume.secret.secretName,
			);
			return {
				contents: Buffer.from(config.data["configuration.mjs"], "base64"),
				environment: {
					PLATFORM_DATABASE_URL: Buffer.from(
						bootstrap.data[ref.key],
						"base64",
					).toString("utf8"),
					PLATFORM_SESSION_RECOVERY_WRITER_POD_UID: uid,
				},
			};
		}
		const fixture = await createStartupRecoveryFixture(
			manifests,
			[podUid, workerPod],
			policy,
			profiles,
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
		const workerDist = fileURLToPath(
			new URL("../../platform-worker/dist/", import.meta.url),
		);
		workerDirectory = await mkdtemp(
			join(workerDist, "session-recovery-fixture-"),
		);
		for (const name of await readdir(workerDist)) {
			if (name.endsWith(".mjs"))
				await copyFile(join(workerDist, name), join(workerDirectory, name));
		}
		await writeFile(join(workerDirectory, "configuration.mjs"), work.contents);
		const errors: string[] = [];
		worker = spawn(process.execPath, [join(workerDist, "index.mjs")], {
			env: {
				...process.env,
				...work.environment,
				PLATFORM_WORKER_NAMESPACE: "agent-infra",
				PLATFORM_WORKER_DEPLOYMENT_MODULE: pathToFileURL(
					join(workerDirectory, "deployment.mjs"),
				).href,
				PORT: "0",
			},
			stdio: ["ignore", "ignore", "pipe"],
		});
		worker.stderr?.on("data", (value) => {
			if (errors.length < 8) errors.push(String(value));
		});
		for (const [key, value] of Object.entries(api.environment))
			vi.stubEnv(key, value);
		vi.stubEnv("PLATFORM_API_CONFIGURATION_MODULE", pathToFileURL(module).href);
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
		const workerWitness = async () =>
			(
				await pg`
			select 1 from platform.session_recovery_writer_observations
			where component = 'platform-worker' and pod_uid = ${workerPod} and sequence >= 2 and accepting`
			).length === 1;
		const workerDeadline = performance.now() + 30_000;
		while (
			performance.now() < workerDeadline &&
			worker.exitCode === null &&
			!(await workerWitness())
		)
			await delay(100);
		expect(await workerWitness(), errors.join("").slice(0, 2000)).toBe(true);
		const response = await readFromRenderedProductionProxy(
			folder,
			port.port,
			fixture,
		);
		expect(response.status, response.body).toBe(200);
		const projection = SessionRecoveryProjectionV1Schema.parse(
			JSON.parse(response.body),
		);
		expect(
			projection.bindings.map(({ allocation, writer }) => [allocation, writer]),
		).toEqual([
			["absent", "absent"],
			["absent", "present"],
		]);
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
			continuing: true,
		});
	} finally {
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
}, 80_000);
