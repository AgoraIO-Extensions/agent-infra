import assert from "node:assert/strict";
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import {
	type AgentWorkloadDesiredV1,
	validateAgentWorkloadDesiredV1,
} from "@agent-infra/contracts/workload";
import {
	runtimeModelInjectionV1,
	validateRuntimeModelProjectionV1,
} from "@agent-infra/model-catalog";
import type { WorkloadReconciliationStateV1 } from "@agent-infra/platform-core";
import { migratePlatformDatabase } from "@agent-infra/platform-store";
import {
	KubeConfig,
	type KubernetesObject,
	type V1Ingress,
	type V1NetworkPolicy,
	type V1PersistentVolumeClaim,
	type V1Pod,
	type V1Secret,
	type V1Service,
	type V1StatefulSet,
} from "@kubernetes/client-node";
import postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import { seedStandardWorkloadHostV1 } from "../../../tests/fixtures/standard-workload-host-deployment.js";
import { createPlatformApp } from "../../platform-api/src/app.js";
import { assemblePlatformApi } from "../../platform-api/src/assembly.js";
import {
	workloadDesiredFixture,
	workloadRegistryFixture,
	workloadTestPolicy,
} from "./kubernetes.fixture.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import {
	createKubernetesRuntimeAdapterV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-adapter.js";
import {
	createWorkloadReadinessAuthorizationV1,
	createWorkloadRuntimeProbeV1,
} from "./workload-deployment.js";
import { workloadProbeIncompleteReasonV1 } from "./workload-probe-failure.js";
import type { WorkloadProbeObservationV1 } from "./workload-runtime.js";
import { createPlatformWorkloadWorkerV1 } from "./workload-worker.js";

const execFile = promisify(execFileCallback);
const namespace = workloadTestPolicy.namespace;
let workloadPolicy: typeof workloadTestPolicy;
function kubeArguments() {
	if (!process.env.KUBECONFIG || !process.env.WORKLOAD_KIND_CONTEXT)
		throw new Error("Explicit isolated kubeconfig/context are required");
	return [
		"--kubeconfig",
		process.env.KUBECONFIG,
		"--context",
		process.env.WORKLOAD_KIND_CONTEXT,
	];
}
async function kubectl(...args: string[]) {
	return (
		await execFile(
			"kubectl",
			[...kubeArguments(), "--namespace", namespace, ...args],
			{
				timeout: 30_000,
			},
		)
	).stdout.trim();
}
async function fetchThroughProbeProcess(
	executable: string,
	args: readonly string[],
	input: Parameters<typeof fetch>[0],
	init?: RequestInit,
): Promise<Response> {
	const request = new Request(input, init);
	const body = request.body ? await request.text() : undefined;
	const command = execFile(
		executable,
		[
			...args,
			"--input-type=module",
			"-e",
			`import { readFileSync } from "node:fs";
			const { url, ...init } = JSON.parse(readFileSync(0, "utf8"));
			const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) })
				.catch((error) => {
					const code = error.cause?.code ?? error.code;
					console.log(JSON.stringify({
						failure: { name: error.name, code: typeof code === "string" ? code : undefined },
					}));
				});
			if (response) {
				console.log(JSON.stringify({
					status: response.status,
					headers: Object.fromEntries(response.headers),
					body: Buffer.from(await response.arrayBuffer()).toString("base64"),
				}));
			}`,
		],
		{ signal: request.signal },
	);
	command.child.stdin?.end(
		JSON.stringify({
			url: request.url,
			method: request.method,
			headers: Object.fromEntries(request.headers),
			redirect: request.redirect,
			body,
		}),
	);
	const { stdout } = await command;
	const response = JSON.parse(stdout) as
		| (ResponseInit & { body: string })
		| { failure: { name: string; code?: string } };
	if ("failure" in response)
		throw Object.assign(
			new Error("Worker probe transport failed"),
			response.failure,
		);
	return new Response(
		response.body ? Buffer.from(response.body, "base64") : null,
		response,
	);
}
// Send the Worker's HTTP requests from the allowed network peer in kind.
const fetchFromWorkerPod: typeof fetch = (input, init) =>
	fetchThroughProbeProcess(
		"kubectl",
		[
			...kubeArguments(),
			"--namespace",
			namespace,
			"exec",
			"-i",
			"worker-probe",
			"--",
			"node",
		],
		input,
		init,
	);

it("preserves HTTP answers and classifies connection refusal across the probe process", async () => {
	const server = createServer((_request, response) => {
		response.writeHead(403).end("denied");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address === "object");
	const url = `http://127.0.0.1:${address.port}/`;
	try {
		const response = await fetchThroughProbeProcess(process.execPath, [], url);
		expect(response.status).toBe(403);
		expect(await response.text()).toBe("denied");
	} finally {
		await server[Symbol.asyncDispose]();
	}
	const error: unknown = await fetchThroughProbeProcess(
		process.execPath,
		[],
		url,
	).catch((failure: unknown) => failure);
	expect(workloadProbeIncompleteReasonV1(error)).toBe("connection");
});
async function waitForReadyPods() {
	try {
		await kubectl(
			"wait",
			"pods",
			"--all",
			"--for=condition=Ready",
			"--timeout=120s",
		);
	} catch (error) {
		const [pods, events] = await Promise.allSettled([
			kubectl("get", "pods", "-o=wide"),
			kubectl("get", "events", "--sort-by=.lastTimestamp"),
		]);
		const output = (result: PromiseSettledResult<string>) =>
			result.status === "fulfilled"
				? result.value
				: result.reason instanceof Error
					? result.reason.message
					: String(result.reason);
		throw new Error(
			`Fixture pods did not become ready: ${error instanceof Error ? error.message : String(error)}\nPods:\n${output(pods)}\nEvents:\n${output(events)}`,
		);
	}
}
function apply(object: unknown) {
	const result = spawnSync(
		"kubectl",
		[...kubeArguments(), "apply", "-f", "-"],
		{
			input: JSON.stringify(object),
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	if (result.status !== 0)
		throw new Error(`Fixture apply failed: ${result.stderr}`);
}
async function eventually<T>(
	read: () => Promise<T>,
	done: (value: T) => boolean,
): Promise<T> {
	for (let attempt = 0; attempt < 120; attempt++) {
		const value = await read();
		if (done(value)) return value;
		await setTimeout(1000);
	}
	throw new Error("Kubernetes lifecycle did not converge");
}

describe.skipIf(process.env.WORKLOAD_KIND_TEST !== "1")(
	"kind Workload lifecycle and isolation",
	() => {
		let adapter: ReturnType<typeof createKubernetesRuntimeAdapterV1>;
		let client: ReturnType<typeof createWorkerKubernetesClientV1>;
		let a: AgentWorkloadDesiredV1;
		const workerAccount = "workload-agent-infra-platform-worker";
		async function request(pod: string, url: string): Promise<string> {
			return kubectl(
				"exec",
				pod,
				"--",
				"node",
				"-e",
				"fetch(process.argv[1],{signal:AbortSignal.timeout(2500)}).then(async r=>{if(!r.ok)process.exit(2);console.log(await r.text())}).catch(()=>process.exit(3))",
				url,
			);
		}
		async function routeResponse(url: string) {
			try {
				return JSON.parse(await request("route-probe", url)) as {
					version: string;
					marker: string;
					secretPresent: boolean;
				};
			} catch {
				return null;
			}
		}
		async function waitForRoute(
			url: string,
			version: string,
		): Promise<{ version: string; marker: string; secretPresent: boolean }> {
			const response = await eventually(
				() => routeResponse(url),
				(response) => response?.version === version,
			);
			if (!response) throw new Error("Kubernetes route did not converge");
			return response;
		}
		async function waitForClosedRoute(url: string) {
			await eventually(
				() => routeResponse(url),
				(response) => response === null,
			);
		}
		async function connect(pod: string, host: string, port: string) {
			return kubectl(
				"exec",
				pod,
				"--",
				"node",
				"-e",
				"const s=require('net').connect(Number(process.argv[2]),process.argv[1]);s.setTimeout(2500);s.on('connect',()=>{s.destroy();process.exit(0)});s.on('timeout',()=>process.exit(2));s.on('error',()=>process.exit(3))",
				host,
				port,
			);
		}
		beforeAll(async () => {
			if (
				!process.env.KUBECONFIG ||
				!(await kubectl("config", "current-context")).startsWith(
					"kind-workload-",
				)
			)
				throw new Error("An isolated workload kind cluster is required");
			const imageDigest = process.env.WORKLOAD_KIND_IMAGE_A;
			if (!imageDigest) throw new Error("A fixture image digest is required");
			apply({
				apiVersion: "v1",
				kind: "Namespace",
				metadata: { name: namespace },
			});
			const chart = new URL("../../../deploy/helm/agent-infra", import.meta.url)
				.pathname;
			// Only extract Worker RBAC; this fixture does not deploy its production module.
			const rendered = await execFile("helm", [
				"template",
				"workload",
				chart,
				"--namespace",
				namespace,
				"--set-string",
				`images.platformWorker.digest=${imageDigest}`,
				"--set-string",
				`images.runtimeHost.digest=${imageDigest}`,
				"--set",
				"migration.enabled=false",
				"--set",
				"workloadTopology.enabled=true",
			]);
			for (const document of parseAllDocuments(rendered.stdout)) {
				const value = document.toJSON();
				if (
					["ServiceAccount", "Role", "RoleBinding"].includes(value?.kind) &&
					value?.metadata?.name === workerAccount
				)
					apply({ ...value, metadata: { ...value.metadata, namespace } });
			}
			const admin = new KubeConfig();
			admin.loadFromFile(process.env.KUBECONFIG);
			admin.setCurrentContext(process.env.WORKLOAD_KIND_CONTEXT ?? "");
			const config = new KubeConfig();
			config.loadFromOptions({
				clusters: admin.getClusters(),
				users: [
					{
						name: "worker",
						token: await kubectl("create", "token", workerAccount),
					},
				],
				contexts: [
					{
						name: "worker",
						cluster: admin.getCurrentCluster()?.name ?? "",
						user: "worker",
						namespace,
					},
				],
				currentContext: "worker",
			});
			client = createWorkerKubernetesClientV1(namespace, config);
			workloadPolicy = {
				...workloadTestPolicy,
				imageRepository: process.env.WORKLOAD_KIND_REPOSITORY ?? "",
				routeNamespace: namespace,
				resources: {
					requests: { cpu: "25m", memory: "64Mi" },
					limits: { cpu: "500m", memory: "256Mi" },
				},
			};
			const base = workloadDesiredFixture();
			a = validateAgentWorkloadDesiredV1({
				...base,
				imageDigest,
				registryAdmission: {
					...base.registryAdmission,
					immutableDigest: imageDigest,
					policyEvidence: {
						...base.registryAdmission.policyEvidence,
						imageDigest,
					},
				},
				secretRefs: [
					{
						schemaVersion: 1,
						ownerType: "agent-owner",
						ownerId: "owner-a",
						agentId: base.agentId,
						secretId: "fixture",
						secretVersion: 1,
						configRevision: 1,
						algorithmVersion: "aes-256-gcm:v1",
						wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
						wrappingKeyVersion: "fixture",
						name: "fixture-secret-v1-r1",
					},
				],
			});
			for (const [name, component] of [
				["worker-probe", "worker"],
				["route-probe", "gateway"],
				["untrusted-probe", "untrusted"],
			]) {
				apply({
					apiVersion: "v1",
					kind: "Pod",
					metadata: { name, namespace, labels: { component } },
					spec: {
						automountServiceAccountToken: false,
						containers: [
							{
								name: "probe",
								image: `${workloadPolicy.imageRepository}@${imageDigest}`,
								command: ["node", "-e", "setInterval(()=>{},60000)"],
								resources: workloadPolicy.resources,
							},
						],
					},
				});
			}
			await waitForReadyPods();
			adapter = createKubernetesRuntimeAdapterV1({
				client,
				policy: workloadPolicy,
				probe: async ({ desired, serviceOrigin }) => {
					try {
						await request(
							"worker-probe",
							`${serviceOrigin}${desired.health.path}`,
						);
						return true;
					} catch {
						return false;
					}
				},
			});
		}, 240_000);

		it("verifies signed readiness for the standard template Host with an ephemeral workspace", async () => {
			const sourceCommit = process.env.WORKLOAD_SOURCE_COMMIT;
			const imageDigest = process.env.WORKLOAD_KIND_HOST_IMAGE;
			const evidenceDirectory = process.env.WORKLOAD_KIND_EVIDENCE_DIR;
			assert(sourceCommit && imageDigest && evidenceDirectory);
			const database = await startPostgresTestDatabase("selector-host");
			const sql = postgres(database.databaseUrl, { onnotice: () => undefined });
			let worker: ReturnType<typeof createPlatformWorkloadWorkerV1> | undefined;
			try {
				await migratePlatformDatabase(database);
				const seed = await seedStandardWorkloadHostV1(
					database.databaseUrl,
					imageDigest,
				);
				const keys = generateKeyPairSync("ed25519");
				const workerId = "selector-host-worker";
				const grantKeyId = "selector-host";
				const grantIssuer = "selector-host-issuer";
				const tokenName = "selector-host-service-token";
				apply({
					apiVersion: "v1",
					kind: "Secret",
					metadata: { name: tokenName, namespace },
					immutable: true,
					type: "Opaque",
					stringData: { token: randomBytes(32).toString("base64") },
				});
				const tokenSecret = await client.read<V1Secret>("Secret", tokenName);
				assert(tokenSecret?.data?.token, "Runtime service token is missing");
				const tokenBytes = Buffer.from(tokenSecret.data.token, "base64");
				expect(tokenBytes.byteLength).toBe(44);
				expect(tokenBytes.every((byte) => byte >= 0x20 && byte <= 0x7e)).toBe(
					true,
				);
				const probeObservations: WorkloadProbeObservationV1[] = [];
				const activeWorker = createPlatformWorkloadWorkerV1({
					...seed.workerOptions,
					databaseUrl: database.databaseUrl,
					client,
					workerId,
					pollIntervalMs: 1,
					policy: {
						...workloadTestPolicy,
						imageRepository: process.env.WORKLOAD_KIND_REPOSITORY ?? "",
						routeNamespace: namespace,
						resources: {
							requests: { cpu: "100m", memory: "128Mi" },
							limits: { cpu: "1000m", memory: "512Mi" },
						},
						runtimeAuth: {
							workerId,
							grantKeyId,
							grantIssuer,
							grantPublicKey: keys.publicKey
								.export({ type: "spki", format: "pem" })
								.toString(),
							serviceTokenSecret: { name: tokenName, key: "token" },
						},
					},
					fetch: fetchFromWorkerPod,
					probeRuntime: createWorkloadRuntimeProbeV1({
						namespace,
						workerId,
						authorization: createWorkloadReadinessAuthorizationV1({
							workerId,
							keyId: grantKeyId,
							issuer: grantIssuer,
							privateKey: keys.privateKey,
							serviceToken: tokenBytes.toString("utf8"),
						}),
						fetch: fetchFromWorkerPod,
						log: console.info,
					}),
					onProbe(observation) {
						probeObservations.push(observation);
					},
				});
				worker = activeWorker;
				const readReconciliation = async () =>
					(
						await sql<
							{
								state: WorkloadReconciliationStateV1;
								registeredPodUid: string | null;
							}[]
						>`select state, registered_pod_uid as "registeredPodUid" from platform.workload_reconciliations where agent_id = ${seed.agentId}`
					)[0];
				let state: WorkloadReconciliationStateV1 | undefined;
				for (let attempt = 0; attempt < 12; attempt++) {
					await activeWorker.tick();
					state = (await readReconciliation())?.state;
					if (state?.phase === "observing") break;
					expect(["preflight", "closing", "applying"]).toContain(state?.phase);
					await setTimeout(25);
				}
				assert(state?.phase === "observing" && state.identity);
				expect(state.verified).toBeNull();
				expect(state.candidate.configuration).toEqual(seed.configuration);
				const projection = validateRuntimeModelProjectionV1(
					state.candidate.modelProjection,
					state.candidate.configuration.schemaVersion === 2
						? state.candidate.configuration
						: undefined,
				);
				assert(seed.configuration.source.kind === "standard");
				expect(projection.standardTemplateBinding).toEqual({
					templateId: seed.configuration.source.templateId,
					imageDigest,
					driver: "pi",
					protocol: "anthropic-messages-v1",
				});
				const injection = runtimeModelInjectionV1(projection);
				const deployment = validateAgentWorkloadDesiredV1(
					state.candidate.deployment,
				);
				const name = deployment.service.name;
				const workload = await client.read<V1StatefulSet>("StatefulSet", name);
				assert(workload?.spec?.template.spec?.containers[0]);
				const container = workload.spec.template.spec.containers[0];
				expect(workload.metadata?.uid).toBe(state.identity.uid);
				expect(workload.metadata?.generation).toBe(state.identity.generation);
				expect(container.image).toBe(
					`${process.env.WORKLOAD_KIND_REPOSITORY}@${imageDigest}`,
				);
				expect(container.command).toBeUndefined();
				expect(container.args).toBeUndefined();
				const selector = container.env?.filter(
					(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
				);
				expect(selector).toEqual([
					{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: "pi" },
				]);
				const modelSecret = await client.read<V1Secret>(
					"Secret",
					injection.secretName,
				);
				assert(modelSecret?.metadata?.uid && modelSecret.data?.configuration);
				expect(modelSecret.immutable).toBe(true);
				const modelBytes = Buffer.from(
					modelSecret.data.configuration,
					"base64",
				);
				expect(modelBytes.toString()).toBe(injection.configuration);
				const configVersion = JSON.parse(injection.configuration).configVersion;
				await eventually(
					() => client.read<V1Pod>("Pod", `${name}-0`),
					(pod) =>
						pod?.status?.conditions?.some(
							(condition) =>
								condition.type === "Ready" && condition.status === "True",
						) ?? false,
				);
				const pod = await client.read<V1Pod>("Pod", `${name}-0`);
				assert(pod?.metadata?.uid);
				const ready = await eventually(
					async () => {
						await activeWorker.tick();
						return readReconciliation();
					},
					(row) =>
						!!row && ["ready", "failed", "rejected"].includes(row.state.phase),
				);
				assert(ready);
				expect(ready.state.phase).toBe("ready");
				expect(ready.state.verified).toEqual(ready.state.candidate);
				expect(ready.state.verifiedRevision).toBe(deployment.workloadRevision);
				expect(ready.state.fence).toBe(deployment.fence);
				expect(ready.state.identity?.uid).toBe(workload.metadata?.uid);
				expect(ready.registeredPodUid).toBe(pod.metadata.uid);
				const passedProbes = probeObservations.filter(
					({ agentId, workloadRevision, outcome }) =>
						agentId === seed.agentId &&
						workloadRevision === deployment.workloadRevision &&
						outcome === "passed",
				);
				const healthProbePasses = passedProbes.filter(
					({ stage }) => stage === "health",
				).length;
				const signedReadinessPasses = passedProbes.filter(
					({ stage }) => stage === "readiness",
				).length;
				expect(healthProbePasses).toBeGreaterThan(0);
				expect(signedReadinessPasses).toBeGreaterThan(0);
				expect(deployment.persistentVolume).toBeNull();
				expect(
					await client.read("PersistentVolumeClaim", `${name}-data`),
				).toBeNull();
				expect(pod.spec?.volumes).toContainEqual({
					name: "data",
					emptyDir: {},
				});
				expect(pod.spec?.containers[0]?.volumeMounts).toContainEqual({
					name: "data",
					mountPath: "/workspace",
				});
				expect(
					pod.metadata.ownerReferences?.some(
						(owner) => owner.uid === workload.metadata?.uid && owner.controller,
					),
				).toBe(true);
				expect(pod.spec?.containers[0]?.command).toBeUndefined();
				expect(pod.spec?.containers[0]?.args).toBeUndefined();
				const imageId = pod.status?.containerStatuses?.find(
					(status) => status.name === "agent",
				)?.imageID;
				expect(imageId?.endsWith(imageDigest)).toBe(true);
				const argv = (
					await kubectl("exec", `${name}-0`, "--", "cat", "/proc/1/cmdline")
				)
					.split("\0")
					.filter(Boolean);
				expect(argv).toEqual([
					"/usr/bin/tini",
					"-s",
					"--",
					"/usr/local/bin/node",
					"--disable-sigusr1",
					"dist/index.mjs",
				]);
				const readyLine = (await kubectl("logs", `${name}-0`))
					.split("\n")
					.find((line) => line.includes('"status":"ready"'));
				assert(readyLine);
				expect(JSON.parse(readyLine)).toMatchObject({
					service: "agent-runtime-host",
					status: "ready",
					configVersion,
				});
				const application = (
					await sql`select approval_revision::text from platform.agent_applications where agent_id = ${seed.agentId}`
				)[0];
				expect(application?.approval_revision).toBe("1");
				const outbox = (
					await sql`select id::text, operation from platform.outbox_items where scope_id = ${seed.agentId}`
				)[0];
				expect(outbox?.operation).toBe("agent.workload.reconcile.v1");
				assert(application && outbox);
				await writeFile(
					join(evidenceDirectory, "configuration-chain.json"),
					`${JSON.stringify(
						{
							schemaVersion: 1,
							sourceCommit,
							imageDigest,
							imageId,
							configVersion,
							kubeconfigExplicit: true,
							kubeContext: process.env.WORKLOAD_KIND_CONTEXT,
							namespace,
							agentId: seed.agentId,
							approvedRevision: application.approval_revision,
							outboxId: outbox.id,
							workerPhase: ready.state.phase,
							verified: ready.state.verified !== null,
							verifiedRevision: ready.state.verifiedRevision,
							fence: ready.state.fence,
							registeredPodUid: ready.registeredPodUid,
							tuple: projection.standardTemplateBinding,
							fingerprint: projection.fingerprint,
							statefulSetUid: workload.metadata?.uid,
							podUid: pod.metadata.uid,
							agentDataPvcAbsent: true,
							modelSecretUid: modelSecret.metadata.uid,
							modelSecretSha256: createHash("sha256")
								.update(modelBytes)
								.digest("hex"),
							argv,
							registryAdmissionAccepted: false,
							nativeDiscoveryExecuted: false,
							businessAcceptance: false,
							deploymentModuleExecuted: false,
							healthProbePasses,
							signedReadinessPasses,
						},
						null,
						2,
					)}\n`,
				);
			} finally {
				try {
					await worker?.stop();
				} finally {
					await sql.end().finally(() => database.stop());
				}
			}
		}, 180_000);

		it("proves GA RBAC, candidate routing, NetworkPolicy, immutable Secrets, PVC reuse, rollback and cleanup", async () => {
			expect(
				await kubectl(
					"auth",
					"can-i",
					"create",
					"statefulsets",
					`--as=system:serviceaccount:${namespace}:${workerAccount}`,
				),
			).toBe("yes");
			await expect(
				kubectl(
					"auth",
					"can-i",
					"create",
					"clusterroles",
					`--as=system:serviceaccount:${namespace}:${workerAccount}`,
				),
			).rejects.toThrow();
			await expect(
				kubectl(
					"auth",
					"can-i",
					"get",
					"secrets",
					"--namespace=default",
					`--as=system:serviceaccount:${namespace}:${workerAccount}`,
				),
			).rejects.toThrow();
			const secretUid = await adapter.applyImmutableSecret(
				a,
				a.secretRefs[0]?.name ?? "",
				"FIXTURE_VALUE",
				new TextEncoder().encode("synthetic-workload-proof"),
			);
			const initialIdentityA = await eventually(
				() => adapter.apply(a),
				(value) => value !== "pending",
			);
			if (!initialIdentityA || initialIdentityA === "pending")
				throw new Error();
			await eventually(
				() => adapter.observe(a, initialIdentityA, "closed", "activation"),
				(value) => value === "healthy",
			);
			await adapter.bindSecretFence(
				a,
				initialIdentityA,
				a.secretRefs[0]?.name ?? "",
				1,
				secretUid,
			);
			await eventually(
				() => adapter.observe(a, initialIdentityA),
				(value) => value === "healthy",
			);
			const url = `http://${a.service.name}:${a.service.port}`;
			await waitForClosedRoute(url);
			const unsafeWorkload = await client.read<V1StatefulSet>(
				"StatefulSet",
				a.service.name,
			);
			const unsafeContainer =
				unsafeWorkload?.spec?.template.spec?.containers[0];
			if (!unsafeWorkload || !unsafeContainer) throw new Error();
			const unsafeIdentity = await client.replace({
				...unsafeWorkload,
				spec: {
					...unsafeWorkload.spec,
					template: {
						...unsafeWorkload.spec?.template,
						spec: {
							...unsafeWorkload.spec?.template.spec,
							containers: [
								{
									...unsafeContainer,
									securityContext: {
										...unsafeContainer.securityContext,
										runAsUser: 0,
									},
								},
							],
						},
					},
				},
			});
			if (!unsafeIdentity.metadata?.uid || !unsafeIdentity.metadata.generation)
				throw new Error();
			await eventually(
				() =>
					client.list<V1Pod>(
						"Pod",
						`agent-infra.agora.io/agent=${a.service.name}`,
					),
				(pods) =>
					pods[0]?.spec?.containers[0]?.securityContext?.runAsUser === 0,
			);
			expect(
				await adapter.observe(a, {
					uid: unsafeIdentity.metadata.uid,
					generation: unsafeIdentity.metadata.generation,
				}),
			).toBe("drifted");
			expect(
				await adapter.switchRoute({
					schemaVersion: 1,
					requestId: `${a.requestId}-unsafe-route`,
					traceId: a.traceId,
					agentId: a.agentId,
					fence: a.fence,
					action: "promote",
					candidateValidated: true,
					candidateRoute: {
						routeRef: a.route.name,
						workloadUid: unsafeIdentity.metadata.uid,
						workloadGeneration: unsafeIdentity.metadata.generation,
						workloadRevision: a.workloadRevision,
					},
				}),
			).toMatchObject({ status: "failed", routedWorkloads: [] });
			await waitForClosedRoute(url);
			const repairedIdentityA = await eventually(
				() => adapter.apply(a),
				(value) => value !== "pending",
			);
			if (!repairedIdentityA || repairedIdentityA === "pending")
				throw new Error();
			await waitForReadyPods();
			await eventually(
				() => adapter.observe(a, repairedIdentityA),
				(value) => value === "healthy",
			);
			await adapter.promote(a, repairedIdentityA);
			expect(await waitForRoute(url, "A")).toMatchObject({
				version: "A",
				marker: "retained",
				secretPresent: true,
			});
			const pvc = await client.read<V1PersistentVolumeClaim>(
				"PersistentVolumeClaim",
				`${a.service.name}-data`,
			);
			const pod = (
				await client.list<V1Pod>(
					"Pod",
					`agent-infra.agora.io/agent=${a.service.name}`,
				)
			)[0];
			expect(pod?.spec?.automountServiceAccountToken).toBe(false);
			await expect(
				kubectl(
					"auth",
					"can-i",
					"get",
					"secrets",
					`--as=system:serviceaccount:${namespace}:${a.serviceAccount.name}`,
				),
			).rejects.toThrow();
			await expect(request("untrusted-probe", url)).rejects.toThrow();
			await expect(
				request("untrusted-probe", `http://${pod?.status?.podIP}:8080`),
			).rejects.toThrow();
			const kubeAddress = await kubectl(
				"get",
				"service",
				"kubernetes",
				"--namespace=default",
				"-o=jsonpath={.spec.clusterIP}",
			);
			await connect("worker-probe", kubeAddress, "443");
			await expect(
				connect(pod?.metadata?.name ?? "", kubeAddress, "443"),
			).rejects.toThrow();
			await expect(
				kubectl(
					"exec",
					pod?.metadata?.name ?? "",
					"--",
					"test",
					"-f",
					"/var/run/secrets/kubernetes.io/serviceaccount/token",
				),
			).rejects.toThrow();
			await adapter.closeAgent(a.agentId, 2, 2);
			await eventually(
				() => adapter.scaleDownAgent(a.agentId, 2, 2),
				(value) => value !== "pending",
			);
			expect(
				await client.list(
					"Pod",
					`agent-infra.agora.io/agent=${a.service.name}`,
				),
			).toHaveLength(0);
			const imageB = process.env.WORKLOAD_KIND_IMAGE_B;
			const b = validateAgentWorkloadDesiredV1({
				...a,
				workloadRevision: 3,
				fence: 3,
				imageDigest: imageB,
				registryAdmission: {
					...a.registryAdmission,
					immutableDigest: imageB,
					policyEvidence: {
						...a.registryAdmission.policyEvidence,
						imageDigest: imageB,
					},
				},
			});
			const identityB = await eventually(
				() => adapter.apply(b),
				(value) => value !== "pending",
			);
			if (!identityB || identityB === "pending") throw new Error();
			await eventually(
				() => adapter.observe(b, identityB),
				(value) => value === "healthy",
			);
			await adapter.promote(b, identityB);
			expect((await waitForRoute(url, "B")).version).toBe("B");
			await expect(adapter.apply(a)).rejects.toThrow();
			const badManifest = {
				...b.runtimeManifest,
				health: { path: "/invalid-health" },
			};
			const c = validateAgentWorkloadDesiredV1({
				...b,
				workloadRevision: 4,
				fence: 4,
				runtimeManifest: badManifest,
				registryAdmission: {
					...b.registryAdmission,
					runtimeManifest: badManifest,
				},
				health: { ...b.health, path: "/invalid-health" },
			});
			await adapter.closeAgent(a.agentId, 4, 4);
			const identityC = await eventually(
				() => adapter.apply(c),
				(value) => value !== "pending",
			);
			if (!identityC || identityC === "pending") throw new Error();
			await expect(adapter.promote(c, identityC)).rejects.toThrow();
			await waitForClosedRoute(url);
			const rollback = { ...b, workloadRevision: 5, fence: 5 };
			const restored = await eventually(
				() => adapter.apply(rollback),
				(value) => value !== "pending",
			);
			if (!restored || restored === "pending") throw new Error();
			await eventually(
				() => adapter.observe(rollback, restored),
				(value) => value === "healthy",
			);
			await adapter.promote(rollback, restored);
			expect(await waitForRoute(url, "B")).toMatchObject({
				version: "B",
				marker: "retained",
				secretPresent: true,
			});
			expect(
				(await client.read("PersistentVolumeClaim", `${a.service.name}-data`))
					?.metadata?.uid,
			).toBe(pvc?.metadata?.uid);
			expect(
				await client.list(
					"Ingress",
					`agent-infra.agora.io/agent=${a.service.name}`,
				),
			).toHaveLength(1);
			await eventually(
				() => adapter.cleanupAgent(a.agentId, 6, 6, true),
				Boolean,
			);
			for (const kind of [
				"Pod",
				"StatefulSet",
				"Service",
				"ServiceAccount",
				"PersistentVolumeClaim",
				"NetworkPolicy",
				"Ingress",
			] as const)
				expect(
					await client.list(
						kind,
						`agent-infra.agora.io/agent=${a.service.name}`,
					),
				).toHaveLength(0);
			expect(
				await client.list(
					"Secret",
					`agent-infra.agora.io/agent=${a.service.name}`,
				),
			).toHaveLength(1);
		}, 900_000);

		it("drives the same Workload through the formal API lifecycle and recovers it", async () => {
			const database = await startPostgresTestDatabase("api-workload-kind");
			const sql = postgres(database.databaseUrl, { onnotice: () => undefined });
			const token = `papi_${"K".repeat(43)}`;
			const appToken = `papi_${"A".repeat(43)}`;
			let worker: ReturnType<typeof createPlatformWorkloadWorkerV1> | undefined;
			let assembly: ReturnType<typeof assemblePlatformApi> | undefined;
			const workerLogs: string[] = [];
			try {
				await migratePlatformDatabase(database);
				const imageDigest = process.env.WORKLOAD_KIND_IMAGE_A;
				if (!imageDigest) throw new Error("WORKLOAD_KIND_IMAGE_A is required");
				const { publicKey } = generateKeyPairSync("ed25519");
				const grantPublicKey = publicKey
					.export({ type: "spki", format: "pem" })
					.toString();
				const tokenName = "api-workload-service-token";
				apply({
					apiVersion: "v1",
					kind: "Secret",
					metadata: { name: tokenName, namespace },
					immutable: true,
					type: "Opaque",
					stringData: { token: randomBytes(32).toString("base64") },
				});
				const tokenSecret = await client.read<V1Secret>("Secret", tokenName);
				if (!tokenSecret?.data?.token)
					throw new Error("Runtime token is missing");
				const seed = await seedStandardWorkloadHostV1(
					database.databaseUrl,
					imageDigest,
				);
				const apiConfiguration = {
					...seed.configuration,
					source: {
						kind: "custom" as const,
						imageDigest,
						admissionRevision: "api-workload-admission",
						interactionMode: "platform-adapter" as const,
						connectionEnabled: false,
					},
					modelConfiguration: null,
					secrets: [],
				};
				await sql`update platform.agent_configuration_revisions
					set configuration=${sql.json(apiConfiguration)}
					where agent_id=${seed.agentId} and revision=1`;
				await sql`delete from platform.secret_records where agent_id=${seed.agentId}`;
				const hash = (value: string) =>
					createHash("sha256").update(value).digest("hex");
				await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision)
					values ('api-workload-application','API Workload','selector-host-owner','app-revision')`;
				await sql`update platform.agent_applications
					set creation_channel='api', creator_principal_type='application',
						creator_principal_id='api-workload-application', approval_revision=null,
						status='creating', service_availability=null
					where agent_id=${seed.agentId}`;
				await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes)
					values ('api-workload-user','user','selector-host-owner',${hash(token)}, '["agent:manage","agent:read"]'::jsonb),
						('api-workload-app','application','api-workload-application',${hash(appToken)}, '["agent:manage","agent:read"]'::jsonb)`;
				await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision)
					values (${seed.agentId},'user','selector-host-owner','manage','user-manage'),
						(${seed.agentId},'application','api-workload-application','manage','app-manage')`;
				// Application management requires an independent availability entry too.
				await sql`insert into platform.agent_availability(agent_id,target_type,target_id)
					values (${seed.agentId},'application','api-workload-application')`;
				const unused = async (): Promise<never> => {
					throw new Error("Unused API dependency");
				};
				const admissions = {
					authorizationAdmission: { authorize: unused },
					imageAdmission: { admitImage: unused },
					modelAdmission: { admitModels: unused },
					secretAdmission: { admitSecrets: unused },
					channelAdmission: { admitChannels: unused },
				};
				const probeRuntime = async () => {
					return { core: "passed" as const, capabilities: {} };
				};
				const fetchViaProbe = async () => new Response(null, { status: 200 });
				const workerClient = {
					...client,
					async read<T extends KubernetesObject>(
						kind: Parameters<typeof client.read>[0],
						name: string,
					) {
						try {
							return await client.read<T>(kind, name);
						} catch (error) {
							workerLogs.push(
								JSON.stringify({
									op: "read",
									kind,
									name,
									code: error instanceof Error ? error.message : String(error),
								}),
							);
							throw error;
						}
					},
					async list<T extends KubernetesObject>(
						kind: Parameters<typeof client.list>[0],
						selector: string,
					) {
						try {
							return await client.list<T>(kind, selector);
						} catch (error) {
							workerLogs.push(
								JSON.stringify({
									op: "list",
									kind,
									selector,
									code: error instanceof Error ? error.message : String(error),
								}),
							);
							throw error;
						}
					},
					async create(object: Parameters<typeof client.create>[0]) {
						try {
							return await client.create(object);
						} catch (error) {
							workerLogs.push(
								JSON.stringify({
									op: "create",
									kind: object.kind,
									name: object.metadata?.name,
									code: error instanceof Error ? error.message : String(error),
								}),
							);
							throw error;
						}
					},
					async replace(object: Parameters<typeof client.replace>[0]) {
						try {
							return await client.replace(object);
						} catch (error) {
							workerLogs.push(
								JSON.stringify({
									op: "replace",
									kind: object.kind,
									name: object.metadata?.name,
									code: error instanceof Error ? error.message : String(error),
								}),
							);
							throw error;
						}
					},
				} as unknown as typeof client;
				worker = createPlatformWorkloadWorkerV1({
					...seed.workerOptions,
					client: workerClient,
					workerId: "api-workload-worker",
					pollIntervalMs: 1,
					policy: {
						...workloadPolicy,
						runtimeAuth: {
							workerId: "api-workload-worker",
							grantKeyId: "api-workload-grant",
							grantIssuer: "api-workload-issuer",
							grantPublicKey,
							serviceTokenSecret: { name: tokenName, key: "token" },
						},
					},
					registry: workloadRegistryFixture({
						schemaVersion: 1,
						interactionMode: "platform-adapter",
						protocol: "acp",
						service: { port: 8080 },
						health: { path: "/healthz" },
						capabilities: {},
					}),
					fetch: fetchViaProbe,
					log: (message) => workerLogs.push(message),
					probeRuntime,
				});
				async function tickUntil(
					predicate: (row: {
						status: string;
						service_availability: string | null;
					}) => boolean,
				) {
					for (let attempt = 0; attempt < 240; attempt++) {
						await worker?.tick();
						const [row] = await sql<
							{ status: string; service_availability: string | null }[]
						>`
							select status, service_availability from platform.agent_applications where agent_id=${seed.agentId}`;
						if (row && predicate(row)) return row;
						const [failed] = await sql<
							{ state: WorkloadReconciliationStateV1 }[]
						>`select state from platform.workload_reconciliations where agent_id=${seed.agentId}`;
						if (failed?.state?.phase === "failed")
							throw new Error(
								`API Workload lifecycle failed early: ${JSON.stringify({ state: failed.state, workerLogs: workerLogs.slice(-8) })}`,
							);
						await setTimeout(500);
					}
					const [state] = await sql<{ state: unknown }[]>`
						select state from platform.workload_reconciliations where agent_id=${seed.agentId}`;
					const [outbox] = await sql<{ status: string; operation: string }[]>`
						select status, operation from platform.outbox_items where scope_id=${seed.agentId}`;
					const statefulSet = await client.read<V1StatefulSet>(
						"StatefulSet",
						workloadResourceNameV1(seed.agentId),
					);
					const pods = await client.list<V1Pod>("Pod", "");
					throw new Error(
						`API Workload lifecycle did not converge: ${JSON.stringify({ state, outbox, statefulSet, pods, workerLogs: workerLogs.slice(-8) })}`,
					);
				}
				await tickUntil(
					(row) =>
						row.status === "available" && row.service_availability === "ready",
				);
				const [initial] = await sql<
					{ workload_revision: number; fence: number }[]
				>`select workload_revision, fence from platform.agent_applications where agent_id=${seed.agentId}`;
				assembly = assemblePlatformApi({
					databaseUrl: database.databaseUrl,
					taskAdmissionPolicy: {
						maximumWaitingTasksPerAgent: 1,
						waitingTimeoutMs: 30_000,
					},
					identity: {
						resolve: async () => null,
						resolveUser: async (userId) => ({
							schemaVersion: 1,
							userId,
							accountStatus: "active",
							organizationIds: [],
							authorizationRevision: "directory-revision",
						}),
						hydrateUsers: async () => [],
					},
					admissions,
					allocateApplicationIds: unused,
					prepareApplicationSecrets: unused,
					prepareConfigurationSecrets: unused,
					presentAgent: unused,
				});
				const api = createPlatformApp(assembly.dependencies);
				const request = (
					command: "stop" | "restart",
					key: string,
					bearer: string,
				) =>
					api.request(`/api/v2/agents/${seed.agentId}/commands`, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${bearer}`,
							"Content-Type": "application/json",
							"Idempotency-Key": key,
						},
						body: JSON.stringify({ schemaVersion: 1, command }),
					});
				const workloadSelector = `agent-infra.agora.io/agent=${workloadResourceNameV1(seed.agentId)}`;
				const stopped = await request("stop", "api-workload-stop", token);
				expect(stopped.status).toBe(202);
				await sql`update platform.workload_reconciliations
					set next_attempt_at=clock_timestamp() where agent_id=${seed.agentId}`;
				await tickUntil(
					(row) =>
						row.status === "stopped" && row.service_availability === null,
				);
				for (let attempt = 0; attempt < 300; attempt++) {
					const stoppedWorkloads = await client.list<V1StatefulSet>(
						"StatefulSet",
						workloadSelector,
					);
					const stoppedPods = await client.list<V1Pod>("Pod", workloadSelector);
					if (
						stoppedWorkloads.every(
							(workload) => workload.spec?.replicas === 0,
						) &&
						stoppedPods.length === 0
					)
						break;
					await worker?.tick();
					await setTimeout(500);
				}
				const [stoppedBaseline] = await sql<
					{ workload_revision: number; fence: number }[]
				>`select workload_revision, fence from platform.agent_applications where agent_id=${seed.agentId}`;
				const stoppedWorkloads = await client.list<V1StatefulSet>(
					"StatefulSet",
					workloadSelector,
				);
				const stoppedPods = await client.list<V1Pod>("Pod", workloadSelector);
				if (
					!stoppedWorkloads.every(
						(workload) => workload.spec?.replicas === 0,
					) ||
					stoppedPods.length !== 0
				) {
					const outbox = await sql`
							select status, operation, payload from platform.outbox_items where scope_id=${seed.agentId} order by created_at`;
					throw new Error(
						`API Workload stop resources did not converge: ${JSON.stringify({ workloads: stoppedWorkloads.map((workload) => ({ name: workload.metadata?.name, replicas: workload.spec?.replicas })), podCount: stoppedPods.length, stoppedBaseline, outbox })}`,
					);
				}
				const restarted = await request(
					"restart",
					"api-workload-restart",
					appToken,
				);
				expect(restarted.status).toBe(202);
				await sql`update platform.workload_reconciliations
					set next_attempt_at=clock_timestamp() where agent_id=${seed.agentId}`;
				await tickUntil(
					(row) =>
						row.status === "available" && row.service_availability === "ready",
				);
				const [recovered] = await sql<
					{ workload_revision: number; fence: number }[]
				>`
					select workload_revision, fence from platform.agent_applications where agent_id=${seed.agentId}`;
				expect(Number(recovered?.workload_revision)).toBeGreaterThan(
					Number(
						stoppedBaseline?.workload_revision ?? initial?.workload_revision,
					),
				);
				expect(Number(recovered?.fence)).toBeGreaterThan(
					Number(stoppedBaseline?.fence ?? initial?.fence),
				);
			} finally {
				await worker?.stop();
				await assembly?.close();
				await sql.end();
				await database.stop();
			}
		}, 900_000);

		it.each(["self-managed", "platform-managed"] as const)(
			"reconciles custom self-managed %s identity through one route and restores B after candidate failures",
			async (identityResponsibility) => {
				const imageA = process.env.WORKLOAD_KIND_IMAGE_A;
				const imageB = process.env.WORKLOAD_KIND_IMAGE_B;
				if (!imageA || !imageB)
					throw new Error(
						"WORKLOAD_KIND_IMAGE_A and WORKLOAD_KIND_IMAGE_B are required",
					);
				const imageC = imageA;
				const database = await startPostgresTestDatabase(
					`custom-kind-${identityResponsibility}`,
				);
				const sql = postgres(database.databaseUrl, {
					onnotice: () => undefined,
				});
				let worker:
					| ReturnType<typeof createPlatformWorkloadWorkerV1>
					| undefined;
				try {
					await migratePlatformDatabase(database);
					const seed = await seedStandardWorkloadHostV1(
						database.databaseUrl,
						imageA,
						`custom-kind-${identityResponsibility}-agent`,
					);
					const customSource = {
						kind: "custom" as const,
						imageDigest: imageA,
						admissionRevision: "custom-kind-a",
						interactionMode: "self-managed" as const,
						identityResponsibility,
						connectionEnabled: false,
					};
					const customConfiguration = {
						...seed.configuration,
						source: customSource,
						modelConfiguration: null,
						secrets: [],
					};
					await sql`update platform.agent_configuration_revisions
						set source_reference=${imageA}, configuration=${sql.json(customConfiguration)}
						where agent_id=${seed.agentId} and revision=1`;
					await sql`delete from platform.secret_records where agent_id=${seed.agentId}`;

					const healthyManifest = {
						schemaVersion: 1 as const,
						interactionMode: "self-managed" as const,
						service: { port: 8080 },
						health: { path: "/healthz" },
					};
					const failedManifest = {
						...healthyManifest,
						health: { path: "/candidate-fail" },
					};
					let failNextAdmission = false;
					const registry = workloadRegistryFixture(healthyManifest);
					registry.admit = async (request, options) => {
						const manifest = failNextAdmission
							? failedManifest
							: healthyManifest;
						failNextAdmission = false;
						return workloadRegistryFixture(manifest).admit(request, options);
					};
					const fetchHealth = async (input: unknown) => {
						const url =
							typeof input === "string"
								? input
								: input instanceof URL
									? input.href
									: (input as { url: string }).url;
						return new Response(null, {
							status: new URL(url).pathname === "/candidate-fail" ? 503 : 200,
						});
					};
					worker = createPlatformWorkloadWorkerV1({
						...seed.workerOptions,
						databaseUrl: database.databaseUrl,
						client,
						workerId: `custom-kind-${identityResponsibility}`,
						pollIntervalMs: 1,
						maximumAttempts: 600,
						policy: workloadPolicy,
						registry,
						fetch: fetchHealth,
						probeRuntime: async () => ({ core: "passed", capabilities: {} }),
					});

					async function tickUntil(
						predicate: (state: WorkloadReconciliationStateV1) => boolean,
						guard?: () => Promise<void>,
					) {
						for (let attempt = 0; attempt < 1200; attempt++) {
							await worker?.tick();
							await guard?.();
							const [row] = await sql<
								{ state: WorkloadReconciliationStateV1 }[]
							>`select state from platform.workload_reconciliations where agent_id=${seed.agentId}`;
							if (row?.state && predicate(row.state)) return row.state;
							await setTimeout(100);
						}
						const [row] = await sql<
							{ state: WorkloadReconciliationStateV1 }[]
						>`select state from platform.workload_reconciliations where agent_id=${seed.agentId}`;
						throw new Error(
							`Custom Agent lifecycle did not converge: ${JSON.stringify(row?.state)}`,
						);
					}
					async function wake() {
						await sql`update platform.workload_reconciliations
							set next_attempt_at=clock_timestamp() where agent_id=${seed.agentId}`;
					}
					async function upgrade(
						revision: number,
						configuration: Record<string, unknown>,
					) {
						await sql`insert into platform.agent_configuration_revisions
							(agent_id, revision, source_reference, configuration, created_at)
							values (${seed.agentId}, ${revision}, ${String((configuration.source as { imageDigest: string }).imageDigest)}, ${sql.json(configuration as unknown as postgres.JSONValue)}, now())`;
						await sql`update platform.agents set current_configuration_revision=${revision}
							where id=${seed.agentId}`;
						await wake();
					}
					function routeExposure() {
						return identityResponsibility === "platform-managed"
							? "platform-auth"
							: "self-managed";
					}
					async function assertSingleRoute(expectedImage: string) {
						const [stateRow] = await sql<
							{ state: WorkloadReconciliationStateV1 }[]
						>`select state from platform.workload_reconciliations where agent_id=${seed.agentId}`;
						const state = stateRow?.state;
						if (!state?.verified)
							throw new Error("Verified custom Agent is missing");
						const verifiedDeployment = validateAgentWorkloadDesiredV1(
							state.verified.deployment,
						);
						expect(state.verified.configuration.source).toMatchObject({
							kind: "custom",
							imageDigest: expectedImage,
							interactionMode: "self-managed",
							identityResponsibility,
						});
						expect(verifiedDeployment.route.exposure).toBe(routeExposure());
						const routes = await client.list<V1Ingress>(
							"Ingress",
							`agent-infra.agora.io/agent=${workloadResourceNameV1(seed.agentId)}`,
						);
						expect(routes).toHaveLength(1);
						const route = routes[0];
						if (!route) throw new Error("Custom Agent route is missing");
						if (identityResponsibility === "platform-managed")
							expect(route.metadata?.annotations).toMatchObject(
								workloadPolicy.platformAuthAnnotations,
							);
						else
							expect(
								route.metadata?.annotations?.[
									"nginx.ingress.kubernetes.io/auth-url"
								],
							).toBeUndefined();
						const service = await client.read<V1Service>(
							"Service",
							workloadResourceNameV1(seed.agentId),
						);
						expect(service?.spec?.type).toBe("ClusterIP");
						const network = await client.read<V1NetworkPolicy>(
							"NetworkPolicy",
							workloadResourceNameV1(seed.agentId),
						);
						const platformPeer = network?.spec?.ingress?.some((rule) =>
							rule._from?.some(
								(peer) =>
									peer.podSelector?.matchLabels?.component === "platform-api",
							),
						);
						expect(platformPeer).toBe(
							identityResponsibility === "platform-managed",
						);
						const routeVersion = expectedImage === imageA ? "A" : "B";
						expect(
							await waitForRoute(
								`http://${verifiedDeployment.service.name}:${verifiedDeployment.service.port}`,
								routeVersion,
							),
						).toMatchObject({ version: routeVersion });
					}
					async function assertNoCandidateRoute() {
						const name = workloadResourceNameV1(seed.agentId);
						const service = await client.read<V1Service>("Service", name);
						if (!service) return;
						const selectedRevision =
							service.spec?.selector?.["agent-infra.agora.io/revision"];
						if (selectedRevision === "closed") return;
						expect(selectedRevision).toBeDefined();
						const routedPods = (
							await client.list<V1Pod>(
								"Pod",
								`agent-infra.agora.io/agent=${name}`,
							)
						).filter(
							(pod) =>
								pod.metadata?.labels?.["agent-infra.agora.io/revision"] ===
								selectedRevision,
						);
						expect(
							routedPods.every(
								(pod) =>
									pod.spec?.containers[0]?.image ===
									`${workloadPolicy.imageRepository}@${imageB}`,
							),
						).toBe(true);
					}

					await tickUntil((state) => state.phase === "ready");
					await assertSingleRoute(imageA);

					const sourceB = {
						...customSource,
						imageDigest: imageB,
						admissionRevision: "custom-kind-b",
					};
					await upgrade(2, {
						...customConfiguration,
						revision: 2,
						source: sourceB,
					});
					const readyB = await tickUntil(
						(state) =>
							state.phase === "ready" &&
							state.verified?.configuration.source.imageDigest === imageB,
					);
					const verifiedB = readyB.verified;
					if (!verifiedB) throw new Error("Verified B deployment is missing");
					await assertSingleRoute(imageB);

					const mismatchSource = {
						kind: "custom" as const,
						imageDigest: imageC,
						admissionRevision: "custom-kind-mismatch",
						interactionMode: "platform-adapter" as const,
						connectionEnabled: false,
					};
					await upgrade(3, {
						...customConfiguration,
						revision: 3,
						source: mismatchSource,
					});
					const rejected = await tickUntil(
						(state) => state.phase === "rejected",
						() => assertNoCandidateRoute(),
					);
					expect(rejected.verified?.configuration.source.imageDigest).toBe(
						imageB,
					);
					await assertSingleRoute(imageB);

					const sourceC = {
						...sourceB,
						imageDigest: imageC,
						admissionRevision: "custom-kind-c",
					};
					failNextAdmission = true;
					await upgrade(4, {
						...customConfiguration,
						revision: 4,
						source: sourceC,
					});
					const rolledBack = await tickUntil(
						(state) =>
							state.phase === "ready" &&
							state.failureCode === "health_check_failed" &&
							state.rollback === true,
						() => assertNoCandidateRoute(),
					);
					expect(rolledBack.verified?.configuration.source.imageDigest).toBe(
						imageB,
					);
					await assertSingleRoute(imageB);
				} finally {
					await worker?.stop();
					await sql.end();
					await database.stop();
				}
			},
			900_000,
		);
	},
);
