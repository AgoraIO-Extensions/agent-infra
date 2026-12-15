import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ordinaryReadbackAudienceV1 } from "@agent-infra/contracts/pilot";
import {
	networkPolicyTemplateDigestsV1,
	type WorkerNetworkMountV1,
	workerNetworkMountFiles,
	workerNetworkMountSetSha256V1,
} from "@agent-infra/platform-core";
import {
	migratePlatformDatabase,
	PostgresConversationExecutionTransactionV1,
} from "@agent-infra/platform-store";
import { getRequestListener } from "@hono/node-server";
import { generateKeyPair, SignJWT } from "jose";
import { expect, it, onTestFinished, vi } from "vitest";
import { readOrdinaryProductionTls } from "../../../deploy/ack/ordinary-production-readback-tls.ts";
import { startPostgresTestDatabase } from "../../../packages/platform-store/src/postgres-test.js";
import {
	createOrdinaryProductionReadbackApp,
	ordinaryProductionReadbackContentType,
	ordinaryProductionReadbackPath,
} from "./ordinary-production-readback.js";

async function overProtectedTls(
	fetchApp: (request: Request) => Response | Promise<Response>,
	encoded: { body: string; headers: { Authorization: string } },
) {
	const directory = mkdtempSync(join(tmpdir(), "worker-mount-tls-"));
	const hostname = "agent-infra-template-publication.agent-infra.svc";
	const keyPath = join(directory, "server.key");
	const certPath = join(directory, "server.crt");
	try {
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				`/CN=${hostname}`,
				"-addext",
				`subjectAltName=DNS:${hostname}`,
				"-keyout",
				keyPath,
				"-out",
				certPath,
			],
			{ stdio: "ignore" },
		);
		const cert = readFileSync(certPath, "utf8");
		const server = createServer(
			{ key: readFileSync(keyPath), cert },
			getRequestListener(async (request) => {
				const url = new URL(ordinaryProductionReadbackPath, request.url);
				return fetchApp(
					new Request(url, {
						method: request.method,
						headers: request.headers,
						body: await request.arrayBuffer(),
					}),
				);
			}),
		);
		try {
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("TLS fixture unavailable");
			return await readOrdinaryProductionTls(
				cert,
				encoded.body,
				encoded.headers.Authorization.slice("Bearer ".length),
				AbortSignal.timeout(5_000),
				{
					port: address.port,
					lookup: (_hostname, _options, done) =>
						done(null, [{ address: "127.0.0.1", family: 4 }], 4),
				},
			);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

async function signReadback(
	input: {
		purpose: string;
		dispatchSha: string;
		run: string;
		attempt: string;
		challenge?: unknown;
	},
	privateKey: Parameters<SignJWT["sign"]>[0],
	overrides = {},
	purpose = input.purpose,
) {
	const body = JSON.stringify(input);
	const digest = createHash("sha256").update(body).digest("hex");
	const token = await new SignJWT({
		repository: "AgoraIO-Extensions/agent-infra",
		repository_id: "1316991471",
		repository_owner_id: "110235789",
		environment: "production",
		ref: "refs/heads/main",
		ref_type: "branch",
		event_name: "workflow_dispatch",
		runner_environment: "self-hosted",
		workflow_ref:
			"AgoraIO-Extensions/agent-infra/.github/workflows/deploy-production.yml@refs/heads/main",
		workflow_sha: input.dispatchSha,
		sha: input.dispatchSha,
		run_id: input.run,
		run_attempt: input.attempt,
		check_run_id: "84001",
		...overrides,
	})
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer("https://token.actions.githubusercontent.com")
		.setSubject(
			"repo:AgoraIO-Extensions@110235789/agent-infra@1316991471:environment:production",
		)
		.setAudience(ordinaryReadbackAudienceV1(purpose, digest))
		.setJti(randomUUID())
		.setIssuedAt()
		.setNotBefore("0s")
		.setExpirationTime("2m")
		.sign(privateKey);
	return {
		method: "POST",
		headers: {
			"Content-Type": ordinaryProductionReadbackContentType,
			Authorization: `Bearer ${token}`,
		},
		body,
	};
}

it("uses signed protected deploy requests once for their actual installation and only returns the fixed gate facts", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => {
		warn.mockRestore();
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const sentinel = "PRIVATE_5709_TEST_DETAIL";
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const installation = {
		namespace: "agent-infra",
		release: "agent-infra",
		namespaceUid: randomUUID(),
		sourceSha: "a".repeat(40),
	};
	const apiPodUid = randomUUID();
	const target = {
		...installation,
		apiPodUid,
		workerReplicas: 1,
		manifestRevision: 123,
	};
	const worker = { uid: randomUUID(), capacitySha256: "a".repeat(64) };
	const readWorkers = vi.fn(async (_namespaceUid: string, revision: number) => {
		if (revision !== 123)
			throw new Error(`ORDINARY_WORKER_CAPACITY_UNAVAILABLE: ${sentinel}`);
		return [worker];
	});
	const verifyNativeBinding = vi.fn<
		NonNullable<
			Parameters<
				typeof createOrdinaryProductionReadbackApp
			>[1]["verifyNativeBinding"]
		>
	>(async () => true);
	const readPlatform = vi.fn(async () => ({
		migrationTime: 100,
		activeExecutions: 3,
	}));
	const readDirectory = vi.fn(async () => 200 as number | null);
	const mount: WorkerNetworkMountV1 = {
		sourceSha: installation.sourceSha,
		manifestRevision: 123,
		containerId: "d".repeat(64),
		assemblySha256: "c".repeat(64),
		files: {
			"configuration.mjs": createHash("sha256")
				.update("synthetic-private-content")
				.digest("hex"),
		},
	};
	const process = {
		uid: worker.uid,
		processId: randomUUID(),
		storeId: randomUUID(),
		mount,
		observedAt: Date.now(),
	};
	const readNetworkMounts = vi.fn(async () => [process]);

	const makeApp = () =>
		createOrdinaryProductionReadbackApp(() => target, {
			readPlatform,
			readDirectory,
			readWorkers,
			readNetworkMounts,
			verifyNativeBinding,
			keys: async () => publicKey,
		});
	const { app } = makeApp();
	const request = {
		schemaVersion: 1,
		purpose: "gate",
		phase: "plan",
		dispatchSha: "b".repeat(40),
		run: "9201",
		attempt: "1",
		registration: randomUUID(),
		target: { ...installation, revision: 125, manifestRevision: 123 },
		candidate: { sourceSha: "c".repeat(40), renderSha256: "d".repeat(64) },
	};
	const encode = async (
		input: unknown,
		overrides = {},
		purpose?: string,
		signer = privateKey,
	) =>
		signReadback(
			input as Parameters<typeof signReadback>[0],
			signer,
			{
				workflow_sha: request.dispatchSha,
				sha: request.dispatchSha,
				run_id: request.run,
				run_attempt: request.attempt,
				...overrides,
			},
			purpose,
		);
	for (const invalid of [
		await encode({ ...request, purpose: "other" }),
		await encode({
			...request,
			target: { ...request.target, namespaceUid: randomUUID() },
		}),
		await encode({ ...request, directoryQuery: sentinel }),
		await encode(request, { ref: "refs/pull/5536/merge" }),
		await encode(request, { run_attempt: "2" }),
	]) {
		const response = await app.request(ordinaryProductionReadbackPath, invalid);
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			schemaVersion: 1,
			code: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
		});
	}
	expect(warn.mock.calls).toEqual(
		[
			"request_invalid",
			"installation_mismatch",
			"request_invalid",
			"jwt_claims",
			"jwt_claims",
		].map((reason) => ["ordinary-production-readback rejected", { reason }]),
	);
	warn.mockClear();
	const { privateKey: otherSigner } = await generateKeyPair("RS256");
	const wrongSignature = await app.request(
		ordinaryProductionReadbackPath,
		await encode(request, { synthetic: sentinel }, undefined, otherSigner),
	);
	expect(wrongSignature.status).toBe(403);
	expect(await wrongSignature.json()).toEqual({
		schemaVersion: 1,
		code: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
	});
	expect(warn.mock.calls).toEqual([
		["ordinary-production-readback rejected", { reason: "jwt_verification" }],
	]);
	expect(verifyNativeBinding).not.toHaveBeenCalled();
	expect(readPlatform).not.toHaveBeenCalled();
	expect(readDirectory).not.toHaveBeenCalled();
	const issueChallenge = async (scope: unknown = request) => {
		const received = await app.request(
			ordinaryProductionReadbackPath,
			await encode(scope),
		);
		expect(received.status).toBe(200);
		const { challenge } = (await received.json()) as {
			challenge: { apiPodUid: string; nonce: string };
		};
		expect(challenge).toMatchObject({ apiPodUid, nonce: expect.any(String) });
		return challenge;
	};
	const challenge = await issueChallenge();
	expect(readPlatform).not.toHaveBeenCalled();
	const admitted = await encode({ ...request, challenge });
	expect(
		(await makeApp().app.request(ordinaryProductionReadbackPath, admitted))
			.status,
	).toBe(403);
	const response = await app.request(ordinaryProductionReadbackPath, admitted);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		schemaVersion: 1,
		requestSha256: createHash("sha256").update(admitted.body).digest("hex"),
		apiPodUid,
		gate: {
			platformMigrationTime: 100,
			directoryMigrationTime: 200,
			activeExecutions: 3,
		},
	});
	warn.mockClear();
	expect(
		(await app.request(ordinaryProductionReadbackPath, admitted)).status,
	).toBe(403);
	expect(
		(
			await app.request(
				ordinaryProductionReadbackPath,
				await encode({ ...request, challenge }),
			)
		).status,
	).toBe(403);
	const priorScope = await issueChallenge();
	const wrongScope = await app.request(
		ordinaryProductionReadbackPath,
		await encode({
			...request,
			registration: randomUUID(),
			challenge: priorScope,
		}),
	);
	expect(wrongScope.status).toBe(403);
	const wrongReplica = await app.request(
		ordinaryProductionReadbackPath,
		await encode({
			...request,
			challenge: { ...priorScope, apiPodUid: randomUUID() },
		}),
	);
	expect(wrongReplica.status).toBe(421);
	expect(await wrongReplica.json()).toEqual({
		schemaVersion: 1,
		code: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
	});
	const expired = await issueChallenge();
	vi.setSystemTime(Date.now() + 45_000);
	const late = await app.request(
		ordinaryProductionReadbackPath,
		await encode({ ...request, challenge: expired }),
	);
	expect(late.status).toBe(403);
	expect(warn.mock.calls).toEqual(
		[
			"jwt_replay",
			"challenge_invalid",
			"challenge_invalid",
			"challenge_invalid",
		].map((reason) => ["ordinary-production-readback rejected", { reason }]),
	);
	readDirectory.mockResolvedValueOnce(null);
	const incomplete = await app.request(
		ordinaryProductionReadbackPath,
		await encode({ ...request, challenge: await issueChallenge() }),
	);
	expect(await incomplete.json()).toMatchObject({
		gate: {
			platformMigrationTime: 100,
			directoryMigrationTime: null,
			activeExecutions: 3,
		},
	});
	const old = {
		...request,
		target: { ...request.target, manifestRevision: 122 },
	};
	const oldProof = await app.request(
		ordinaryProductionReadbackPath,
		await encode({ ...old, challenge: await issueChallenge(old) }),
	);
	expect(oldProof.status).toBe(503);
	expect(await oldProof.json()).toEqual({
		schemaVersion: 1,
		code: "DEPLOY_ORDINARY_READBACK_UNAVAILABLE",
	});
	const { candidate: _candidate, ...verification } = request;
	const wrongWorker = {
		...verification,
		purpose: "verify",
		workerUids: [randomUUID()],
	};
	const wrongProof = await app.request(
		ordinaryProductionReadbackPath,
		await encode({
			...wrongWorker,
			challenge: await issueChallenge(wrongWorker),
		}),
	);
	expect(wrongProof.status).toBe(403);
	const proper = {
		...verification,
		purpose: "verify",
		workerUids: [worker.uid],
	};
	const proof = await app.request(
		ordinaryProductionReadbackPath,
		await encode({ ...proper, challenge: await issueChallenge(proper) }),
	);
	expect(proof.status).toBe(200);
	expect(await proof.json()).toMatchObject({ workers: [worker] });

	// Observe the worker after advancing the clock for the challenge expiry case.
	process.observedAt = Date.now();
	const network = {
		...verification,
		purpose: "network-mounts",
		command: "rollback",
		direction: "rollback",
		deploymentCommit: "a".repeat(40),
		executorTree: "b".repeat(40),
		history: { revision: 126, sha256: "a".repeat(64) },
		recovery: { revision: 122, sha256: "f".repeat(64) },
		liveManifestSha256: "b".repeat(64),
		workerSetSha256: workerNetworkMountSetSha256V1([process]),
		inventorySha256: "e".repeat(64),
	};
	for (const invalid of [
		await encode(network, {}, "gate"),
		await encode({ ...network, paths: ["/etc/passwd"] }),
		await encode({
			...network,
			target: { ...network.target, manifestRevision: 124 },
		}),
	]) {
		expect(
			(await app.request(ordinaryProductionReadbackPath, invalid)).status,
		).toBe(403);
	}
	expect(readNetworkMounts).not.toHaveBeenCalled();
	const bound = await encode({
		...network,
		challenge: await issueChallenge(network),
	});
	const mountProof = await overProtectedTls(app.fetch, bound);
	expect(JSON.parse(mountProof).networkMounts).toEqual({
		observedAt: process.observedAt,
		processesSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
		workerSetSha256: network.workerSetSha256,
	});
	for (const privateValue of [
		process.uid,
		process.storeId,
		process.mount.containerId,
		"synthetic-private-content",
	]) {
		expect(mountProof).not.toContain(privateValue);
	}

	expect(
		(await app.request(ordinaryProductionReadbackPath, bound)).status,
	).toBe(403);
	const apply = { ...network, phase: "apply" };
	const planProcesses = createHash("sha256")
		.update(JSON.stringify([[process.uid, process.processId, process.storeId]]))
		.digest("hex");
	verifyNativeBinding.mockResolvedValueOnce({ processesSha256: planProcesses });
	const unchanged = await encode({
		...apply,
		challenge: await issueChallenge(apply),
	});
	expect(
		(await app.request(ordinaryProductionReadbackPath, unchanged)).status,
	).toBe(200);
	verifyNativeBinding.mockResolvedValueOnce({ processesSha256: planProcesses });
	readNetworkMounts.mockResolvedValueOnce([
		{ ...process, storeId: randomUUID() },
	]);
	const changedProcess = await encode({
		...apply,
		challenge: await issueChallenge(apply),
	});
	expect(
		(await app.request(ordinaryProductionReadbackPath, changedProcess)).status,
	).toBe(403);

	const replacedInstance = {
		...process,
		mount: { ...mount, containerId: "1".repeat(64) },
	};
	readNetworkMounts.mockResolvedValueOnce([replacedInstance]);
	const replaced = await encode({
		...network,
		challenge: await issueChallenge(network),
	});
	expect(
		(await app.request(ordinaryProductionReadbackPath, replaced)).status,
	).toBe(403);
	readNetworkMounts.mockResolvedValueOnce([]);
	const missing = await encode({
		...network,
		challenge: await issueChallenge(network),
	});
	expect(
		(await app.request(ordinaryProductionReadbackPath, missing)).status,
	).toBe(403);
});

it("checks the running Worker and its mounted bytes through the PostgreSQL writer and signed HTTPS gate", async () => {
	const database = await startPostgresTestDatabase("network-mount-gate");
	const directory = mkdtempSync(join(tmpdir(), "worker-network-fixture-"));
	const store = new PostgresConversationExecutionTransactionV1({
		databaseUrl: database.databaseUrl,
	});
	try {
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		const namespace = "agent-infra";
		const namespaceUid = randomUUID();
		const podUid = randomUUID();
		const sourceSha = "a".repeat(40);
		const containerId = "b".repeat(64);
		const networkConfig = {
			routeSelector: { app: "ingress" },
			routeNamespace: "agent-infra",
			workerSelector: { app: "platform-worker" },
			egress: {},
		};
		const files = Object.fromEntries(
			workerNetworkMountFiles.map((file) => [
				file,
				`export const sentinel = 'synthetic-file-content-${file}';\n` +
					(file === "configuration.mjs"
						? `export const network = ${JSON.stringify(networkConfig)};\n`
						: ""),
			]),
		);
		for (const [file, bytes] of Object.entries(files))
			writeFileSync(join(directory, file), bytes);
		const templates = networkPolicyTemplateDigestsV1(networkConfig);
		const assemblySha256 = createHash("sha256")
			.update(JSON.stringify(templates))
			.digest("hex");
		const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
		// This process runs the Worker reader and observation publisher. Only the
		// cgroup bytes are synthetic. PostgreSQL and the files use real I/O.
		const worker = spawn(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`
			import { readFileSync } from "node:fs";
			import { observeAssembledWorkerNetworkMount } from ${JSON.stringify(moduleUrl("../../platform-worker/src/network-mount-observation.ts"))};
			import { startSessionRecoveryWriterObservationV1 } from ${JSON.stringify(moduleUrl("../../../packages/platform-store/src/session-recovery-writer-observations.ts"))};
			import { openPostgresTestClient } from ${JSON.stringify(moduleUrl("../../../packages/platform-store/src/postgres-test.ts"))};
			const config = JSON.parse(process.env.TEST_NETWORK_MOUNT_WORKER);
			const client = openPostgresTestClient({databaseUrl: config.databaseUrl});
			const assembly = await import(new URL("configuration.mjs", config.deployment));
			const stop = startSessionRecoveryWriterObservationV1(client, {
				component: "platform-worker", podUid: config.podUid,
				leaseOwner: crypto.randomUUID(), configurationSha256: config.assemblySha256,
				ordinaryCapacitySha256: config.assemblySha256, ordinaryNamespaceUid: config.namespaceUid,
				readNetworkMount: () => observeAssembledWorkerNetworkMount(
					new URL(config.deployment), config.sourceSha, 125, assembly.network, (path) =>
						path === "/proc/self/cgroup"
							? Buffer.from("9:memory:/kubepods/cri-containerd-" + config.containerId + ".scope\\n0::/\\n")
							: readFileSync(path),
				),
			}, () => ({ accepting: true, continuing: false }));
			process.on("message", async () => { await stop(); await client.end(); process.disconnect(); });
			process.send("ready");
		`,
			],
			{
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				env: {
					PATH: process.env.PATH,
					TEST_NETWORK_MOUNT_WORKER: JSON.stringify({
						databaseUrl: database.databaseUrl,
						podUid,
						namespaceUid,
						sourceSha,
						containerId,
						assemblySha256,
						deployment: pathToFileURL(join(directory, "deployment.mjs")).href,
					}),
				},
			},
		);
		try {
			await new Promise<void>((resolve, reject) => {
				worker.once("message", (message) =>
					message === "ready"
						? resolve()
						: reject(new Error("Worker not ready")),
				);
				worker.once("error", reject);
				worker.once("exit", (code) =>
					reject(new Error(`Worker exited ${code}`)),
				);
			});
			const gateUrl = moduleUrl(
				"../../../deploy/ack/networkpolicy-enforcement.mjs",
			);
			const {
				collectNetworkPolicyObservedV1,
				renderedWorkloadPlacementV1,
				verifyProtectedWorkerMounts,
			} = await import(gateUrl);
			const evidenceUrl = moduleUrl(
				"../../../tests/support/networkpolicy-evidence.mjs",
			);
			const { renderedEnforcementManifest } = await import(evidenceUrl);
			const rendered = renderedWorkloadPlacementV1(
				renderedEnforcementManifest(namespace, {
					architecture: "amd64",
					legacyUnplaced: "reject",
					compute: "acs",
				}),
				namespace,
			);
			const deploymentUid = randomUUID();
			const replicaUid = randomUUID();
			const spec = rendered.worker.spec.template.spec;
			spec.containers[0].env.push({
				name: "AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION",
				value: "125",
			});
			for (const file of workerNetworkMountFiles.slice(1)) {
				spec.containers[0].volumeMounts.push({
					name: "configuration",
					mountPath: "/app/dist/" + file,
					subPath: file,
					readOnly: true,
				});
			}
			const image = spec.containers[0].image;
			const owner = (kind: string, name: string, uid: string) => ({
				kind,
				name,
				uid,
				controller: true,
			});
			const pod = {
				kind: "Pod",
				metadata: {
					name: "worker-fixture",
					uid: podUid,
					namespace,
					creationTimestamp: "2026-01-02T00:00:00Z",
					ownerReferences: [
						owner("ReplicaSet", "worker-fixture-rs", replicaUid),
					],
				},
				spec,
				status: {
					phase: "Running",
					containerStatuses: [
						{
							name: "platform-worker",
							imageID: image,
							containerID: "containerd://" + containerId,
							state: { running: { startedAt: "2026-01-02T00:01:00Z" } },
							restartCount: 0,
						},
					],
				},
			};
			const control = {
				...rendered.worker,
				metadata: { name: "agent-infra-worker", namespace, uid: deploymentUid },
			};
			const replica = {
				kind: "ReplicaSet",
				spec: control.spec,
				metadata: {
					name: "worker-fixture-rs",
					uid: replicaUid,
					namespace,
					ownerReferences: [
						owner("Deployment", control.metadata.name, deploymentUid),
					],
				},
			};
			const secret = {
				metadata: {
					name: "np-gate-worker-config",
					namespace,
					uid: randomUUID(),
					creationTimestamp: "2026-01-01T00:00:00Z",
					resourceVersion: "101",
				},
				immutable: true,
				data: Object.fromEntries(
					Object.entries(files).map(([file, data]) => [
						file,
						Buffer.from(data).toString("base64"),
					]),
				),
			};
			const calls: string[] = [];
			const kube = ([verb, resource, name]: string[]) => {
				calls.push(verb!);
				if (verb !== "get") throw new Error("synthetic RBAC denies pods/exec");
				if (resource === "namespace")
					return JSON.stringify({ metadata: { name, uid: namespaceUid } });
				if (resource === "secret") return JSON.stringify(secret);
				if (resource?.startsWith("validatingadmissionpolic")) return "";
				return JSON.stringify({
					items:
						resource === "pods,deployments,replicasets"
							? [control, replica, pod]
							: [],
				});
			};
			const target = {
				namespace,
				release: namespace,
				namespaceUid,
				revision: 125,
				manifestRevision: 125,
				sourceSha,
			};
			const { privateKey, publicKey } = await generateKeyPair("RS256");
			const apiPodUid = randomUUID();
			const { app } = createOrdinaryProductionReadbackApp(
				() => ({
					namespace,
					release: namespace,
					namespaceUid,
					sourceSha,
					manifestRevision: 125,
					apiPodUid,
					workerReplicas: 1,
				}),
				{
					keys: async () => publicKey,
					verifyNativeBinding: async (scope, job) =>
						scope.purpose === "network-mounts" && job === "84001"
							? true
							: { reason: "native_run_job_mismatch" },
					readPlatform: async () => {
						throw new Error("unexpected migration read");
					},
					readDirectory: async () => {
						throw new Error("unexpected directory read");
					},
					readWorkers: async () => {
						throw new Error("unexpected capacity read");
					},
					readNetworkMounts: (uid, signal) =>
						store.readWorkerNetworkMounts(uid, signal),
				},
			);
			const readApp = async (request: Request) => app.fetch(request);
			const run = async (changeStock = false) =>
				verifyProtectedWorkerMounts({
					namespace,
					rendered,
					templates,
					kubectl: kube,
					resolveWorkerSourceSha: () => sourceSha,
					observed: collectNetworkPolicyObservedV1(
						namespace,
						kube,
						rendered,
						true,
						undefined,
						true,
					),
					readProof: async ({
						inventorySha256,
						workers,
					}: {
						inventorySha256: string;
						workers: Array<{ uid: string; mount: WorkerNetworkMountV1 }>;
					}) => {
						expect(Object.keys(workers[0]!.mount.files).sort()).toEqual(
							[...workerNetworkMountFiles].sort(),
						);
						const scope = {
							schemaVersion: 1,
							purpose: "network-mounts",
							phase: "plan",
							dispatchSha: "c".repeat(40),
							run: "9201",
							attempt: "1",
							registration: randomUUID(),
							target,
							command: "rollback",
							direction: "rollback",
							deploymentCommit: "d".repeat(40),
							executorTree: "e".repeat(40),
							history: { revision: 125, sha256: "a".repeat(64) },
							recovery: { revision: 124, sha256: "b".repeat(64) },
							liveManifestSha256: "a".repeat(64),
							inventorySha256,
							workerSetSha256: workerNetworkMountSetSha256V1(workers),
						};
						const issued = JSON.parse(
							await overProtectedTls(
								readApp,
								await signReadback(scope, privateKey),
							),
						);
						expect(issued.challenge.apiPodUid).toBe(apiPodUid);
						const response = await overProtectedTls(
							readApp,
							await signReadback(
								{ ...scope, challenge: issued.challenge },
								privateKey,
							),
						);
						expect(response).not.toContain("synthetic-file-content");
						expect(response).not.toContain(containerId);
						if (changeStock) secret.metadata.resourceVersion = "102";
						return JSON.parse(response).networkMounts;
					},
				});
			await expect(run()).resolves.toBeUndefined();
			control.spec.replicas = 2;
			await expect(run()).rejects.toMatchObject({
				code: "ACS_WORKER_MOUNT_UNPROVEN",
			});
			control.spec.replicas = 1;
			await expect(run(true)).rejects.toMatchObject({
				code: "ACS_WORKER_MOUNT_UNPROVEN",
			});
			const missing = "worker-network-fields.mjs";
			rmSync(join(directory, missing));
			await expect(run()).rejects.toMatchObject({
				code: "ACS_WORKER_MOUNT_UNPROVEN",
			});
			writeFileSync(join(directory, missing), files[missing]!);
			pod.status.containerStatuses[0]!.containerID =
				"containerd://" + "f".repeat(64);
			await expect(run()).rejects.toMatchObject({
				code: "ACS_WORKER_MOUNT_UNPROVEN",
			});
			expect(calls).toEqual(calls.map(() => "get"));

			// The already-authorized legacy path reads its fixed mounted digest
			// even though the synthetic native status cannot pass a TLS proof.
			let legacyReads = 0;
			const legacyKube = (args: string[]) => {
				if (args[0] === "exec") {
					legacyReads++;
					const fixed = [
						"/app/dist/configuration.mjs",
						"/app/dist/template-publication.mjs",
					];
					expect(args.slice(2)).toEqual([
						"-c",
						"platform-worker",
						"--",
						"sha256sum",
						...fixed,
					]);
					return (
						fixed
							.map((path) => {
								const bytes = readFileSync(
									join(directory, path.split("/").at(-1)!),
								);
								return (
									createHash("sha256").update(bytes).digest("hex") + "  " + path
								);
							})
							.join("\n") + "\n"
					);
				}
				if (args[1] === "pod") return JSON.stringify(pod);
				return kube(args);
			};
			const legacy = collectNetworkPolicyObservedV1(
				namespace,
				legacyKube,
				rendered,
				true,
			);
			expect(legacy.mountFacts).toBeUndefined();
			expect(legacyReads).toBe(1);
		} finally {
			if (worker.connected) {
				const closed = new Promise<void>((resolve) =>
					worker.once("close", () => resolve()),
				);
				worker.send("stop");
				await closed;
			}
		}
	} finally {
		await store.close();
		await database.stop();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
